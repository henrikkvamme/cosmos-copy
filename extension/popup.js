import { COSMOS_ACCESS, DEFAULT_SETTINGS, SERVER } from "./defaults.js";
import { write, writeJob } from "./write.js";

const NEW = "__new__";
const $ = (id) => document.getElementById(id);
const ask = async (message) => {
  const res = await chrome.runtime.sendMessage(message);
  if (!res?.ok) throw Object.assign(new Error(res?.error ?? "No answer from the extension"), { code: res?.code });
  return res;
};
const status = (text, isError = false) => {
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
};

async function settings() {
  const { settings: stored } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...stored };
}
async function saveSettings(patch) {
  await chrome.storage.local.set({ settings: { ...(await settings()), ...patch } });
}

// ---- Tray: the references of the last copy ----

const X_ICON = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2 2 8"/></svg>';

function renderTray(items) {
  const grid = $("grid");
  grid.replaceChildren(
    ...items.map((item) => {
      const cell = document.createElement("div");
      cell.className = "thumb";
      const link = document.createElement("a");
      if (item.pageUrl) link.href = item.pageUrl;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.title = item.pageUrl ?? "";
      const media = document.createElement("img");
      media.src = item.thumb;
      media.alt = "";
      link.append(media);
      cell.append(link);
      if (item.kind === "video") cell.insertAdjacentHTML("beforeend", '<span class="play"></span>');
      const remove = document.createElement("button");
      remove.className = "remove";
      remove.title = "Remove from the copied picture";
      remove.setAttribute("aria-label", "Remove from the copied picture");
      remove.innerHTML = X_ICON;
      remove.onclick = async () => {
        try {
          const { items: left, data, text } = await ask({ type: "popup:remove", part: item.part });
          renderTray(left);
          if (data) await write(data, text);
          else await navigator.clipboard.writeText("");
        } catch (err) {
          trayError(err.message);
        }
      };
      cell.append(remove);
      return cell;
    }),
  );
  $("empty").hidden = items.length > 0;
  $("count").classList.remove("error");
  $("count").textContent = items.length > 1 ? `Your last copy: ${items.length} in one picture` : items.length ? "Your last copy" : "";
}

function trayError(text) {
  $("count").textContent = text;
  $("count").classList.add("error");
}

async function loadTray() {
  try {
    renderTray((await ask({ type: "popup:batch" })).items);
  } catch (err) {
    $("grid").replaceChildren();
    trayError(err.message);
  }
}

// ---- Settings ----

function showCurrent(current) {
  $("open").href = `https://www.cosmos.so/${current.username}/${current.slug}`;
  $("open").hidden = false;
}

function showSignIn(show) {
  for (const el of document.querySelectorAll(".signed-out")) el.hidden = !show;
}

const size = (bytes) => (bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

async function loadAccount() {
  const { connected, device, link, pending, cosmos } = await ask({ type: "popup:account" });
  showSignIn(!connected && !pending);
  $("email").hidden = !device?.email;
  $("email").textContent = device?.email ?? "";
  $("vault").hidden = !device;
  if (device) {
    $("usage").textContent = `${size(device.usedBytes)} of ${size(device.limitBytes)}`;
    $("meter").value = device.limitBytes ? Math.min(1, device.usedBytes / device.limitBytes) : 0;
  }
  $("open-vault").parentElement.hidden = !connected;
  if (connected && !device) status("The server does not answer. Copies still work.", true);

  // A disconnect that the server has not confirmed must end before anything else.
  $("disconnect").hidden = !(connected || pending);
  $("disconnect").textContent = pending ? "Try to disconnect again" : "Disconnect this browser";
  if (pending) status("The disconnect is not finished.", true);
  $("disconnect").onclick = async () => {
    if (!pending && !confirm("New copies are then not saved to your vault. Disconnect this browser?")) return;
    try {
      await ask({ type: "popup:disconnect" });
      status("Disconnected.");
    } catch (err) {
      status(err.message, true);
    }
    loadAccount().catch((err) => status(err.message, true));
  };

  $("cosmos-off").hidden = cosmos;
  $("cosmos-on").hidden = !cosmos;
  $("renew").hidden = !(cosmos && connected && link?.reason === "signed-out");
  return cosmos;
}

async function loadCosmos() {
  try {
    const { collections, current } = await ask({ type: "popup:collections" });
    fillCollections(collections, current);
    showCurrent(current);
    $("cosmos-controls").hidden = false;
  } catch (err) {
    settingsLoaded = false;
    if (err.code === "cosmos_signed_out") {
      $("cosmos-controls").hidden = true;
      $("renew").hidden = false;
      return;
    }
    status(`Could not reach Cosmos: ${err.message}`, true);
  }
}

function fillCollections(collections, current) {
  const select = $("collection");
  const list = collections.some((c) => c.id === current.id) ? collections : [current, ...collections];
  select.replaceChildren(
    ...list.map((c) => new Option(c.isPrivate ? `${c.name} (private)` : c.name, String(c.id))),
    new Option("New collection…", NEW),
  );
  select.value = String(current.id);
  select.disabled = false;
  select.onchange = async () => {
    if (select.value === NEW) {
      $("new-form").hidden = false;
      $("new-name").focus();
      return;
    }
    $("new-form").hidden = true;
    const picked = list.find((c) => String(c.id) === select.value);
    const res = await ask({ type: "popup:set-collection", collection: picked });
    showCurrent(res.current);
    status(`New copies are saved to ${res.current.name}.`);
  };
  $("new-form").onsubmit = async (event) => {
    event.preventDefault();
    const name = $("new-name").value.trim();
    if (!name) return;
    status("Creating the collection…");
    try {
      const res = await ask({ type: "popup:set-collection", name });
      $("new-form").hidden = true;
      $("new-name").value = "";
      fillCollections([res.current, ...list.filter((c) => c.id !== res.current.id)], res.current);
      showCurrent(res.current);
      status(`New copies are saved to ${res.current.name}.`);
    } catch (err) {
      status(err.message, true);
    }
  };
}

let settingsLoaded = false;
async function loadSettings() {
  if (settingsLoaded) return;
  settingsLoaded = true;
  const prefs = await settings();
  $("like").checked = prefs.likeOnCopy;
  $("like").onchange = () => saveSettings({ likeOnCopy: $("like").checked });
  $("save-other").checked = prefs.saveOtherSites;
  $("save-other").onchange = () => saveSettings({ saveOtherSites: $("save-other").checked });
  // The browser asks here, in the click. The worker does the rest when the permission lands, because
  // the question of the browser can close the popup.
  $("connect-cosmos").onclick = async () => {
    if (!(await chrome.permissions.request(COSMOS_ACCESS))) return;
    await loadAccount();
    loadCosmos();
  };
  try {
    if (await loadAccount()) await loadCosmos();
  } catch (err) {
    settingsLoaded = false;
    status(err.message, true);
  }
}

function show(view) {
  document.body.dataset.view = view;
  $("title").textContent = view === "settings" ? "Settings" : "TasteRef";
  if (view === "settings") loadSettings();
}

async function init() {
  // The page of a copy can forbid the clipboard. The worker then opens the popup for the write.
  if (await writeJob("popup")) {
    await loadTray();
    setTimeout(() => window.close(), 900);
    return;
  }
  $("gear").onclick = () => show("settings");
  $("back").onclick = () => show("tray");
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.dataset.view === "settings") {
      e.preventDefault();
      show("tray");
    }
  });

  for (const [id, path] of [["open-welcome", "/welcome"], ["open-vault", "/vault"], ["open-account", "/account"]]) $(id).href = `${SERVER}${path}`;
  for (const link of document.querySelectorAll(".sign-in")) link.href = `${SERVER}/welcome`;
  // No request to the server for this: only the settings ask it.
  const { account, unlinkPending } = await chrome.storage.local.get(["account", "unlinkPending"]);
  showSignIn(!account && !unlinkPending);

  const commands = await chrome.commands.getAll();
  const shortcut = commands.find((c) => c.name === "copy-reference")?.shortcut || "";
  $("empty-add").textContent = commands.find((c) => c.name === "add-reference")?.shortcut || "the add shortcut";
  $("shortcut").textContent = shortcut || "Set shortcut";
  $("empty-shortcut").textContent = shortcut || "the shortcut";
  $("shortcut").onclick = () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" });

  loadTray();
}

init();
