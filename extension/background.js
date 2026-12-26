import { batchItems, pictureOf, saveBatch, updateItem } from "./batch.js";
import { handleClipboardMessage, writeClipboard } from "./clipboard.js";
import { cosmos } from "./cosmos.js";
import { DEFAULT_SETTINGS, SERVER } from "./defaults.js";
import { call, connect, cosmosGranted, disconnect, isConnected, post, readDevice, relay, startLinking } from "./link.js";
import { compose, crop, dataUrl, idLabel, MAX_PARTS, thumbnail } from "./picture.js";

// The clipboard does not wait longer than this for the original: then the pixels from the screen go
// on it. Without such pixels there is nothing else to give, so the original gets more time.
const ORIGINAL_MS = 4000;
const ONLY_ORIGINAL_MS = 20_000;

startLinking();
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.tabs.create({ url: `${SERVER}/welcome` });
});

async function settings() {
  const { settings: stored } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...stored };
}
async function saveSettings(patch) {
  await chrome.storage.local.set({ settings: { ...(await settings()), ...patch } });
}

// The collection copies are saved to. The popup stores the picked one; the first time, the
// default name is looked up (or created) once.
async function target() {
  const prefs = await settings();
  if (prefs.target?.id) return prefs.target;
  const found = await cosmos.collection(prefs.collection);
  await saveSettings({ target: found });
  return found;
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "copy-reference") copyReference(tab);
  if (command === "add-reference") copyReference(tab, undefined, true);
});

async function shortcut() {
  return (await chrome.commands.getAll()).find((command) => command.name === "copy-reference")?.shortcut ?? "";
}

async function activeTab(tab) {
  if (tab?.id) return tab;
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  return current;
}

async function askTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // No content script yet (another site, or the tab was open before install).
    await addContentScript(tabId);
    return chrome.tabs.sendMessage(tabId, message).catch(() => {
      throw new Error("TasteRef was updated. Reload the page to copy.");
    });
  }
}

// The shortcut gives the right to the page, but on a busy computer Chrome can still refuse it for a
// moment: "Cannot access contents of the page". Without a second try, the press does nothing.
const RETRY_MS = [50, 100, 200, 400, 800];
async function addContentScript(tabId) {
  for (const wait of [...RETRY_MS, 0]) {
    try {
      return await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    } catch (err) {
      const refused = /^Cannot access contents of/.test(err?.message);
      if (!refused || !wait) throw new Error("This page does not allow a copy.", { cause: err });
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

// An error on a page that has no toast, such as chrome://settings or the Web Store: a mark on the icon.
const BADGE_MS = 6000;
async function badge(tabId, title) {
  const set = (text, title) => Promise.all([chrome.action.setBadgeText({ tabId, text }), chrome.action.setTitle({ tabId, title })]).catch(() => {});
  await set("!", title);
  setTimeout(() => set("", "TasteRef"), BADGE_MS);
}

// `copy` is the number that the content script gave the copy: its toast shows the picture of that
// copy. `link` is { text, path } of a page on our server.
function toast(tabId, text, { isError = false, copy, link } = {}) {
  const href = link && `${SERVER}${link.path}`;
  chrome.tabs.sendMessage(tabId, { type: "cosmos-copy:toast", text, isError, copy, link: link && { text: link.text, href } }).catch(() => isError && badge(tabId, text));
}
const SIGN_IN = { text: "Sign in", path: "/welcome" };
const OPEN_VAULT = { text: "Open vault", path: "/vault" };

// The id of a reference from another site: "t" and 15 digits.
function ownId() {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return `t${String((BigInt(high) * 2n ** 32n + BigInt(low)) % 10n ** 15n).padStart(15, "0")}`;
}

// ---- The pixels from the screen ----

// The browser allows two captures a second, so a fast second press waits for its turn.
let captures = Promise.resolve();
function capture(tab) {
  const shot = captures.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        // The person can change the tab at the same moment: the capture then shows another page.
        return (await chrome.tabs.get(tab.id)).active ? data : null;
      } catch (err) {
        if (attempt >= 4 || !String(err).includes("MAX_CAPTURE")) {
          console.warn("TasteRef: no pixels from the screen:", err);
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  });
  captures = shot;
  return shot;
}

async function screenPixels(tab, found) {
  if (!found.area) return null;
  const data = await capture(tab);
  return data && crop(data, found.area, found.viewport).catch((err) => (console.warn("TasteRef: crop failed:", err), null));
}

// ---- The original ----

/** The original through our server, which can also save it. A video gives a still frame. */
async function original(tab, media, id, save, signal) {
  const res = await post("/copy", { id, kind: media.kind, url: media.url, pageUrl: media.pageUrl, pageTitle: tab.title, alt: media.alt, save }, signal);
  const blob = await res.blob();
  (await createImageBitmap(blob)).close(); // Fails here when the browser cannot read it.
  return { blob, saved: res.headers.get("x-saved") };
}

// The server also answers 507 when its own disk is full ("server_full"). That is not the person's vault.
const isFull = (err) => err.code === "vault_full";

async function upload(tab, media, id, blob) {
  const meta = { id, kind: "image", pageUrl: media.pageUrl, pageTitle: tab.title, alt: media.alt, sourceUrl: media.url };
  const raw = String.fromCharCode(...new TextEncoder().encode(JSON.stringify(meta)));
  const encoded = btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await call("/vault/upload", {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-meta": encoded },
    body: blob,
    signal: AbortSignal.timeout(120_000),
  });
}

/**
 * Gets the picture of a copy: { blob, label, saved, status }. `saved` is true, false or a promise of
 * it for an upload that still runs. `status` says why it is not in the vault.
 */
async function getPicture(tab, found, screen, prefs) {
  const elementId = found.elementId;
  const media = found.media;
  // A private window: the pixels from the screen, and nothing goes to our server.
  if (tab.incognito || !(await isConnected())) {
    const blob = screen ?? (elementId && !tab.incognito ? await fromCosmos(elementId) : null);
    if (!blob) throw new Error(tab.incognito ? `In a private window, copy with ${(await shortcut()) || "the shortcut"}.` : "Could not read the picture from the screen.");
    return { blob, status: tab.incognito ? "private" : "signed-out" };
  }

  const save = !elementId && prefs.saveOtherSites;
  const id = ownId();
  const limit = AbortSignal.timeout(screen ? ORIGINAL_MS : ONLY_ORIGINAL_MS);
  let lost;
  try {
    const source = elementId ? { ...media, ...(await limited(cosmos.media(elementId), limit)) } : media;
    if (!source.url) throw new Error("The picture has no address of its own");
    const { blob, saved } = await original(tab, source, id, save, limit);
    if (elementId) return { blob, label: idLabel(elementId) };
    if (!save) return { blob };
    if (saved === "full") return { blob, saved: false, status: "full" };
    if (saved === "0") return { blob, saved: false, status: "The server did not save it" };
    return { blob, saved: true, label: idLabel(id) };
  } catch (err) {
    lost = err;
    console.warn("TasteRef: no original:", err);
  }
  const blob = screen ?? (elementId ? await fromCosmos(elementId) : null);
  if (!blob) throw lost;
  if (elementId) return { blob, label: idLabel(elementId) };
  // The key is not connected any more: the same as before the sign-in.
  if (!(await isConnected())) return { blob, status: "signed-out" };
  if (!save) return { blob };
  if (isFull(lost)) return { blob, saved: false, status: "full" };
  return { blob, label: idLabel(id), upload: () => upload(tab, media, id, blob) };
}

const limited = (promise, signal) =>
  Promise.race([promise, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);

// C on cosmos.so is a key of the page, not a shortcut of the browser, so it gives no right to the
// pixels of the screen. The picture of the element then comes from the CDN of Cosmos.
async function fromCosmos(elementId) {
  const { kind, url, thumb } = await cosmos.media(elementId);
  const address = kind === "video" ? thumb : url;
  const res = address && (await fetch(address, { signal: AbortSignal.timeout(ONLY_ORIGINAL_MS) }));
  if (!res?.ok) throw new Error("Could not read the picture from Cosmos.");
  return res.blob();
}

// ---- The clipboard ----

// One clipboard change at a time. A copy takes its place when the key press arrives, before the
// downloads: C on one element and Shift+C on the next always land in the order of the presses.
let clipboardQueue = Promise.resolve();
function reserveClipboard() {
  let release;
  const turn = clipboardQueue;
  const done = new Promise((resolve) => (release = resolve));
  clipboardQueue = turn.then(() => done);
  return { turn, release };
}

/** The clipboard picture and its text for these items. Items whose picture is gone are left out. */
async function render(items, added) {
  const parts = [];
  for (const item of items) {
    const blob = item.part === added?.item.part ? added.blob : await pictureOf(item);
    if (blob) parts.push({ item, blob, label: item.label });
  }
  return {
    items: parts.map(({ item }) => item),
    blob: parts.length ? await compose(parts) : null,
    // An app that takes no picture, such as a plain terminal, pastes the IDs.
    text: parts.map(({ label }) => label).filter(Boolean).join("\n"),
  };
}

/** Puts the picture on the clipboard, alone or with the ones of the last copy. Returns the number of pictures. */
async function putOnClipboard(tab, added, add) {
  // The same reference again takes the place of the first one.
  const before = add ? (await batchItems()).filter((item) => item.part !== added.item.part && !(added.item.key && item.key === added.item.key)) : [];
  if (before.length >= MAX_PARTS) throw new Error(`One picture holds at most ${MAX_PARTS} references.`);
  const { items, blob, text } = await render([...before, added.item], added);
  const via = await writeClipboard(tab, blob, text);
  await saveBatch(items, added);
  if (!tab.incognito) await chrome.storage.local.set({ lastCopyAt: Date.now() });
  await chrome.storage.session.set({ lastWrite: via });
  return items.length;
}

function removeFromClipboard(part) {
  const slot = reserveClipboard();
  return slot.turn
    .then(async () => {
      const { items, blob, text } = await render((await batchItems()).filter((item) => item.part !== part));
      await saveBatch(items);
      return { items, data: blob && (await dataUrl(blob)), text };
    })
    .finally(slot.release);
}

// Likes the element and saves it to the collection. Returns what worked.
async function keep(elementId, prefs) {
  const done = [];
  const failed = [];
  if (prefs.likeOnCopy) {
    await cosmos.like(elementId).then(() => done.push("liked"), (err) => failed.push(`like: ${err.message}`));
  }
  if (prefs.saveOnCopy) {
    try {
      const collection = await target();
      await cosmos.save(elementId, collection.id);
      done.push(`saved to ${collection.name}`);
    } catch (err) {
      failed.push(`save: ${err.message}`);
    }
  }
  return { done, failed };
}

// ---- One copy ----

// A lookup that never ends must not hold the queue. After the limit the copy fails, and the
// late answer is dropped, because the copy step is never reached.
const LOOKUP_MS = 20_000;
function withLimit(promise, what) {
  let timer;
  const limit = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took too long`)), LOOKUP_MS)));
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Copies that run now, by their key: a second press on the same picture waits for the first one, and
// does not save it twice.
const running = new Map();

/** The reference of this copy as { item, blob }: from the last copy when it is still there, else new. */
async function reference(tab, found, screen, prefs, key) {
  if (key && !tab.incognito && (await isConnected())) {
    const item = (await batchItems()).find((other) => other.key === key && other.label && other.saved !== false);
    const blob = item && (await pictureOf(item));
    if (blob) return { item, blob };
  }
  const { blob, label, saved, status, upload } = await getPicture(tab, found, screen, prefs);
  const item = {
    part: crypto.randomUUID(),
    key,
    kind: found.media.kind,
    label: label ?? undefined,
    saved,
    pageUrl: tab.incognito ? undefined : found.media.pageUrl,
    thumb: await thumbnail(blob),
    incognito: tab.incognito,
  };
  return { item, blob, status, upload };
}

// `found` is the target the content script already found (plain "c" on cosmos.so).
async function copyReference(tab, found, add = false) {
  const slot = reserveClipboard();
  let settled;
  let key;
  try {
    tab = await withLimit(activeTab(tab), "The tab lookup");
    if (!tab?.id) return;
    found ??= await withLimit(askTab(tab.id, { type: "cosmos-copy:target" }), "The page");
    if (found.demo) return; // the page shows its own demo
    if (found.error) throw new Error(found.error);

    // First the pixels from the screen, then the frame and the toast: they must not be in the picture.
    const screen = await screenPixels(tab, found);
    chrome.tabs.sendMessage(tab.id, { type: "cosmos-copy:mark", copy: found.copy }).catch(() => {});
    toast(tab.id, "Copying…", { copy: found.copy });

    // Without "Connect Cosmos", and in a private window, an element there is a picture like any other.
    if (found.elementId && (tab.incognito || !(await cosmosGranted()))) found = { ...found, elementId: undefined };
    const elementId = found.elementId;
    const pageUrl = found.pageUrl ?? tab.url;
    found = { ...found, media: { ...found.media, kind: found.media?.kind ?? "image", pageUrl } };
    const prefs = await settings();

    const source = elementId ? `cosmos:${elementId}` : found.media.url;
    key = source && `${tab.incognito ? "private" : "normal"} ${source}`;
    const again = key && running.get(key);
    settled = again || Promise.withResolvers();
    if (key && !again) running.set(key, settled);

    // Copy and keep at the same time: the clipboard does not wait for Cosmos.
    const keeping = elementId ? keep(elementId, prefs) : { done: [], failed: [] };
    const result = again ? await again.promise : await reference(tab, found, screen, prefs, key);
    if (!again) settled.resolve(result);
    await slot.turn;
    const count = await putOnClipboard(tab, result, add);
    if (key && !again) running.delete(key);
    slot.release();

    const { status } = result;
    const batch = count > 1 ? ` ${count} pictures in one.` : "";
    const say = (text, options) => toast(tab.id, text, { copy: found.copy, ...options });
    if (status === "signed-out") say(`Copied.${batch} Not saved to your vault.`, { link: SIGN_IN });
    else if (status === "full") say(`Copied.${batch} Not saved: your vault is full.`, { link: OPEN_VAULT });
    else if (status === "private") say(`Copied.${batch} Private window: not saved.`);
    else if (status) say(`Copied.${batch} Not saved to your vault (${status}).`, { isError: true });
    else {
      const kept = await keeping;
      say(`Copied ${found.media.kind}.${batch}${kept.done.length ? ` ${kept.done.join(" and ").replace(/^./, (c) => c.toUpperCase())}.` : ""}`);
    }

    const { failed } = await keeping;
    if (failed.length) {
      console.warn("TasteRef:", failed);
      setTimeout(() => toast(tab.id, `Copied, but Cosmos failed (${failed.join("; ")})`, { isError: true }), 2600);
    }
    if (result.upload && !again) {
      await result.upload().then(
        () => updateItem(result.item.part, { saved: true }),
        async (err) => {
          console.warn("TasteRef: vault save failed:", err);
          await updateItem(result.item.part, { saved: false });
          const full = isFull(err);
          toast(tab.id, full ? "Copied. Not saved: your vault is full." : `Copied, not saved to your vault (${err.message})`, full ? { link: OPEN_VAULT } : { isError: true });
        },
      );
    }
  } catch (err) {
    if (key && running.get(key) === settled) {
      running.delete(key);
      settled.promise.catch(() => {});
      settled.reject(err);
    }
    if (tab?.id) toast(tab.id, `TasteRef: ${String(err?.message ?? err)}`, { isError: true });
    console.error("TasteRef", err);
  } finally {
    slot.release(); // Also when a lookup failed before the copy.
  }
}

// ---- Messages ----

const popupHandlers = {
  async "popup:batch"() {
    return { items: await batchItems() };
  },
  // The popup writes the new picture itself: it has the focus.
  async "popup:remove"({ part }) {
    return removeFromClipboard(part);
  },
  async "popup:account"() {
    const connected = await isConnected();
    const device = connected ? await readDevice() : null;
    const { link, unlinkPending } = await chrome.storage.local.get(["link", "unlinkPending"]);
    return { connected: connected && (device !== null || (await isConnected())), device, link, pending: Boolean(unlinkPending), cosmos: await cosmosGranted() };
  },
  async "popup:collections"() {
    const [collections, current] = await Promise.all([cosmos.collections(), target()]);
    return { collections, current };
  },
  async "popup:disconnect"() {
    await disconnect();
    return {};
  },
  async "popup:relay"() {
    await relay("popup");
    return {};
  },
  async "popup:set-collection"({ collection, name }) {
    const picked = collection ?? (await cosmos.collection(name));
    await saveSettings({ target: picked, collection: picked.name });
    return { current: picked };
  },
};

function answer(promise, reply) {
  promise.then(
    (result) => reply({ ok: true, ...result }),
    (err) => reply({ ok: false, error: String(err?.message ?? err), code: err?.code }),
  );
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // "c" or Shift+"c" on cosmos.so: the content script found a Cosmos element under the cursor.
  if (msg?.type === "cosmos-copy:copy" && sender.tab?.id && /^\d+$/.test(String(msg.target?.elementId ?? ""))) {
    copyReference(sender.tab, { ...msg.target, elementId: String(msg.target.elementId) }, msg.add === true);
    return false;
  }
  // The rest comes from the pages of the extension only, not from a content script.
  if (!sender.url?.startsWith(`${location.protocol}//`)) return false;
  if (handleClipboardMessage(msg, reply)) return false;
  const handler = popupHandlers[msg?.type];
  return handler ? answer(handler(msg), reply) : false;
});

// Messages from a page of our server. They never carry the device key.
//   {type: "status"}        -> {version, connected, device, lastCopyAt, shortcut}
//   {type: "connect", code} -> {ok, device} or {ok: false, error, code}
const pageHandlers = {
  async status() {
    const [device, { lastCopyAt }] = await Promise.all([readDevice(), chrome.storage.local.get("lastCopyAt")]);
    return {
      version: chrome.runtime.getManifest().version,
      connected: await isConnected(),
      device,
      lastCopyAt: lastCopyAt ?? null, // milliseconds
      shortcut: await shortcut(),
    };
  },
  async connect({ code }) {
    if (typeof code !== "string" || !code || code.length > 256) throw new Error("The code is not valid.");
    return { device: await connect(code) };
  },
};

chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  // The manifest allows our server only. A frame of it in another page, or another extension, is refused.
  if (sender.origin !== SERVER || sender.frameId !== 0 || !Object.hasOwn(pageHandlers, msg?.type)) return false;
  return answer(pageHandlers[msg.type](msg), reply);
});
