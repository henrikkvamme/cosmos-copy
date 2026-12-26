// This browser's connection to the vault on the server, and the optional link to Cosmos.
//
// Each browser is a device with its own key. A page of our server hands over a one-time code after
// the sign-in, and the extension connects its key with it. The page never sees the key.
//
// With "Connect Cosmos", the extension also relays the csms_accessToken cookie, so that agents can
// read the person's Cosmos collections. The server checks the cookie with Cosmos.
import { COSMOS_ACCESS, SERVER } from "./defaults.js";

const COOKIE = { url: "https://www.cosmos.so", name: "csms_accessToken" };
const REFRESH_MINUTES = 6 * 60;
const RETRY_MINUTES = [1, 5, 30];
const TIMEOUT_MS = 10_000;

const local = (key) => chrome.storage.local.get(key).then((stored) => stored[key]);

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function browserName() {
  const brands = (navigator.userAgentData?.brands ?? []).map(({ brand }) => brand);
  const name = brands.find((brand) => brand !== "Chromium" && !/not.*brand/i.test(brand)) ?? "Chromium";
  return `${name.replace(/^Google /, "")} on ${navigator.userAgentData?.platform || "a computer"}`;
}

let creating;
async function device() {
  // Two first calls at the same time must not make two keys.
  creating ??= (async () => {
    const stored = await local("device");
    if (stored?.key) return stored;
    const created = { key: randomKey(), name: `${browserName()} (${new Date().toISOString().slice(0, 10)})` };
    await chrome.storage.local.set({ device: created });
    return created;
  })().finally(() => (creating = undefined));
  return creating;
}

export class ServerError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A call with this browser's key. Throws a ServerError with the text and the code of the server. */
export async function call(path, { headers, signal, ...init } = {}) {
  const { key } = await device();
  // No redirect: it would carry the key to another address.
  const res = await fetch(`${SERVER}${path}`, { ...init, redirect: "error", signal: signal ?? AbortSignal.timeout(TIMEOUT_MS), headers: { ...headers, "x-device-key": key } });
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && body.code === "not_connected") await chrome.storage.local.remove("account");
  throw new ServerError(body.error ?? `The server answered HTTP ${res.status}`, res.status, body.code);
}
export const post = (path, body, signal) =>
  call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });

/** True when a person has connected this browser. Asks no server. */
export async function isConnected() {
  return Boolean(await local("account")) && !(await local("unlinkPending"));
}

/** The server's state of this browser, or null when it is not connected or the server does not answer. */
export async function readDevice() {
  if (!(await local("device"))?.key || (await local("unlinkPending"))) return null;
  try {
    const state = await (await call("/device")).json();
    await chrome.storage.local.set({ account: { email: state.email, at: Date.now() } });
    return state;
  } catch (err) {
    if (err.code !== "not_connected") console.warn("TasteRef: no answer about this browser:", err);
    return null;
  }
}

/** Connects this browser to the vault of the person who made the code. A second time changes nothing. */
export async function connect(code) {
  // An older key that waits for its removal must never come back to life.
  if (await local("unlinkPending")) await disconnect();
  await post("/device", { code, name: (await device()).name });
  await chrome.storage.local.set({ account: { at: Date.now() } });
  const state = await readDevice();
  relay("connected");
  return state;
}

/**
 * Removes this browser from the vault. New relays are blocked first and a running one ends before
 * the key goes away, so a late relay cannot make the old key valid again. Until the server confirms,
 * "unlinkPending" stays, and the browser counts as not connected.
 */
export async function disconnect() {
  await chrome.storage.local.set({ unlinkPending: true });
  await chrome.alarms.clear("link-retry");
  await running?.catch(() => {});
  const { key } = await device();
  await post("/unlink", { deviceKey: key }).catch((err) => {
    throw new Error(`The server did not confirm (${err.message}). Try again.`);
  });
  await chrome.storage.local.remove(["device", "account", "link", "linkRetry", "linkDisabled", "unlinkPending"]);
}

// ---- Cosmos ----

export const cosmosGranted = () => chrome.permissions.contains(COSMOS_ACCESS);

// The JWT's expiry, read without checking the signature (the server checks it with Cosmos).
function tokenExpiry(token) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.exp * 1000;
  } catch {
    return 0;
  }
}

const setLink = (state) => chrome.storage.local.set({ link: { ...state, at: Date.now() } });

let running = null;
export function relay(reason) {
  // One relay at a time; a cookie change during a relay waits for the next trigger.
  running ??= (async () => {
    try {
      if (!(await isConnected()) || !(await cosmosGranted())) return;
      const cookie = await chrome.cookies.get(COOKIE);
      const exp = cookie ? tokenExpiry(cookie.value) : 0;
      if (!cookie || exp <= Date.now()) return await setLink({ ok: false, reason: "signed-out" });
      const { key, name } = await device();
      const body = await (await post("/link", { token: cookie.value, deviceKey: key, deviceName: name })).json();
      await setLink({ ok: true, username: body.username, tokenExp: exp });
      await chrome.alarms.clear("link-retry");
      await chrome.storage.local.remove("linkRetry");
    } catch (err) {
      if (err.code === "not_connected") return;
      // Cosmos refused the token, or it expired: only a fresh sign-in or visit can fix it.
      if (err.status === 400 || err.status === 401) return await setLink({ ok: false, reason: "signed-out" });
      // Not allowed on this server: retrying does not help.
      if (err.status === 403 || err.status === 409) return await setLink({ ok: false, reason: "refused", error: err.message });
      // A network or server error: retry with backoff, then fall back to the 6-hour refresh.
      const tries = (await local("linkRetry")) ?? 0;
      if (tries < RETRY_MINUTES.length) {
        chrome.alarms.create("link-retry", { delayInMinutes: RETRY_MINUTES[tries] });
        await chrome.storage.local.set({ linkRetry: tries + 1 });
      }
      await setLink({ ok: false, reason: "error", error: String(err?.message ?? err) });
      console.warn("TasteRef link failed", reason, err);
    } finally {
      running = null;
    }
  })();
  return running;
}

// The C key on cosmos.so needs the content script on each page there. The browser drops registered
// scripts when the extension is updated, so this runs again after each update.
let syncing = Promise.resolve();
export function syncCosmos() {
  syncing = syncing.then(async () => {
    const script = { id: "cosmos", matches: COSMOS_ACCESS.origins, js: ["content.js"], runAt: "document_start" };
    const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [script.id] })).length > 0;
    const granted = await cosmosGranted();
    if (granted && !registered) {
      await chrome.scripting.registerContentScripts([script]);
      // C also works in the Cosmos tabs that are open now.
      for (const tab of await chrome.tabs.query({ url: COSMOS_ACCESS.origins })) {
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
      }
    }
    if (!granted && registered) await chrome.scripting.unregisterContentScripts({ ids: [script.id] });
  }).catch((err) => console.error("TasteRef: Cosmos setup failed", err));
  return syncing;
}

// The cookies API exists only with the permission. Cosmos renews the cookie when the person visits
// the site; the new token goes to the server at once.
let watching = false;
function watchCookie() {
  if (watching || !chrome.cookies) return;
  watching = true;
  chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
    if (!removed && cookie.name === COOKIE.name && cookie.domain.endsWith("cosmos.so")) relay("cookie");
  });
}

/** Called at the top level of the worker, so that each event wakes it. */
export function startLinking() {
  const refresh = async (reason) => {
    await syncCosmos();
    if (await local("unlinkPending")) await disconnect().catch(() => {});
    // A browser from before 4.0 has a key and no "account": this asks the server once.
    else await readDevice();
    await relay(reason);
  };
  chrome.runtime.onInstalled.addListener(() => refresh("installed"));
  chrome.runtime.onStartup.addListener(() => refresh("startup"));
  chrome.permissions.onAdded.addListener(async () => {
    watchCookie();
    await syncCosmos();
    await relay("permission");
  });
  chrome.permissions.onRemoved.addListener(syncCosmos);
  chrome.alarms.get("link-refresh").then((alarm) => {
    if (!alarm) chrome.alarms.create("link-refresh", { periodInMinutes: REFRESH_MINUTES });
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "link-refresh" || alarm.name === "link-retry") relay(alarm.name);
  });
  watchCookie();
}
