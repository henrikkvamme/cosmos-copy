import prompt from "./setup-prompt.js";

const STORE_URL = "";
// From the Chrome Web Store, and loaded unpacked. Keep equal to extension.js.
const EXTENSION_IDS = ["eledonkjkggoioohjinafjplenedpich", "gdkbjkepnfmnonhgfjmklmmnboiamdad"];
const product = document.querySelector("h1").textContent;
const main = document.querySelector("main");
const view = document.querySelector("#view");
const mac = /Mac/.test(navigator.userAgentData?.platform || navigator.platform);
const mobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (mac && navigator.maxTouchPoints > 1);

let checking = false;
let misses = 0;
let paused = false;
let current;
let previousCopy;
let pasteUntil = 0;

// The Google-only path returns to the same page, with no second sign-in button.
if (new URLSearchParams(location.search).has("without-agent")) {
  localStorage.setItem("welcome.withoutAgent", "yes");
  history.replaceState(null, "", "/welcome");
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, run) {
  const button = el("button", label, "pill primary");
  button.onclick = run;
  return button;
}

// Don't replace a focused control, re-announce a step or reload the sample on every poll.
function show(state, render, detail = "") {
  const key = state + detail;
  if (current === key) return;
  current = key;
  main.dataset.state = state;
  const template = document.getElementById(state);
  view.replaceChildren(...(template ? [template.content.cloneNode(true)] : []));
  render();
}

function failure(message, retry = refresh) {
  paused = true;
  show("error", () => {
    view.append(el("h1", message), action("Try again", () => {
      paused = false;
      misses = 0;
      retry();
    }));
  }, message);
}

function install() {
  if (mobile) {
    show("phone", () => {
      const link = el("a", "Email the link", "pill primary");
      link.href = "mailto:?subject=TasteRef&body=" + encodeURIComponent(new URL("/welcome", location.origin));
      view.append(el("h1", product), el("p", "Open this link in Chrome on your computer."), link);
    });
    return;
  }
  show("install", () => {
    view.append(el("h1", product));
    if (STORE_URL) {
      const link = el("a", "Add to Chrome", "pill primary");
      link.href = STORE_URL;
      view.append(link);
    } else {
      // A page can't tell "not installed" from a version before 4, which takes no messages from us.
      const link = el("a", "Sign in", "pill primary");
      link.href = "/account";
      view.append(el("p", "TasteRef is coming to the Chrome Web Store."), link,
        el("p", "Already have it? Reload TasteRef on your browser’s extensions page.", "hint"));
    }
  });
}

async function api(path, body) {
  const response = await fetch(path, {
    signal: AbortSignal.timeout(10000),
    ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error("Request failed");
  return response.json();
}

async function signIn() {
  paused = true;
  try {
    const { url } = await api("/api/auth/sign-in/social", { provider: "google", callbackURL: "/welcome?without-agent=1" });
    if (!url) throw new Error("No sign-in URL");
    location.assign(url);
  } catch {
    failure("Couldn’t start Google sign-in.", signIn);
  }
}

// When clipboard permission is blocked, leave the actual text selected for a native copy.
async function copy(text, label, onCopied) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const field = el("textarea", text);
    field.readOnly = true;
    field.setAttribute("aria-label", label);
    field.oncopy = () => setTimeout(onCopied, 0);
    show("manual", () => {
      view.append(el("h1", "Copy the selected text."), el("p", mac ? "Press Command + C." : "Press Ctrl + C."), field);
      field.focus();
      field.select();
    });
    return;
  }
  onCopied();
}

function setup(connected) {
  const copied = sessionStorage.getItem("welcome.copied");
  show("setup", () => {
    view.querySelector("h1").textContent = product;
    const button = view.querySelector("#copy");
    if (copied) {
      view.querySelector("#instruction").textContent = "Paste the setup into Claude\u00a0Code, Codex or another agent.";
      button.querySelector("span").textContent = "Copied";
      button.querySelector("rect").remove();
      button.querySelector("path").setAttribute("d", "M3 8l3 3 7-7");
      button.setAttribute("aria-label", "Copied. Copy setup again");
    }
    button.onclick = () => copy(prompt, "Setup prompt", () => {
      sessionStorage.setItem("welcome.copied", "yes");
      setup(connected);
      view.querySelector("#copy").focus({ preventScroll: true });
    });
    const skip = view.querySelector("#skip");
    if (connected) {
      skip.textContent = "Continue without an agent";
      skip.onclick = () => {
        localStorage.setItem("welcome.withoutAgent", "yes");
        refresh();
      };
    } else {
      skip.onclick = signIn;
    }
  }, String(connected) + copied);
}

function keys(shortcut) {
  // Chrome can return Mac glyphs together, or a plus-separated string.
  const names = { "⌥": "Option", "⇧": "Shift", "⌘": "Command", "⌃": "Control", Alt: mac ? "Option" : "Alt" };
  return shortcut.split(/\s*\+\s*|([⌥⇧⌘⌃])/).filter(Boolean).map(key => names[key] || key);
}

function practice(shortcut) {
  if (!shortcut) {
    show("shortcut", () => {
      const address = "chrome://extensions/shortcuts";
      // Web pages can't open a chrome:// URL directly.
      view.append(el("h1", "Set a copy shortcut."), el("p", "Open Chrome’s shortcuts and choose a key combination for TasteRef."),
        action("Copy shortcuts address", () => copy(address, "Chrome shortcuts address", () => {
          show("address", () => view.append(el("h1", "Address copied."), el("p", "Paste it into a new tab and set the TasteRef copy shortcut.")));
        })));
    });
    return;
  }
  show("practice", () => {
    const caps = view.querySelector(".keys");
    const labels = keys(shortcut);
    caps.append(el("span", labels.join(" plus "), "vh"));
    for (const key of labels) {
      const cap = el("kbd", key);
      cap.setAttribute("aria-hidden", "true");
      caps.append(cap);
    }
    const image = view.querySelector(".sample");
    image.onerror = () => {
      if (image.isConnected) failure("Couldn’t load the picture.");
    };
    image.src = "/assets/landing/ref-interior.webp";
  }, shortcut);
}

const size = bytes => bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`;

function connected({ device, shortcut, lastCopyAt }) {
  if (!device) throw new Error("No answer about the vault");
  const agent = device.agents.length > 0;
  if (agent) localStorage.removeItem("welcome.withoutAgent");
  if (!agent && !localStorage.getItem("welcome.withoutAgent")) {
    if (current !== "manual") setup(true);
    return;
  }
  sessionStorage.removeItem("welcome.copied");

  // A copy made while signed out should not skip the sample after sign-in.
  if (!lastCopyAt || String(lastCopyAt) === localStorage.getItem("welcome.beforeSignIn")) {
    previousCopy = lastCopyAt;
    if ((current === "address" || current === "manual") && !shortcut) return;
    return practice(shortcut);
  }
  // The extension reports the copy. A paste in another app is private, so let the hint expire.
  if (previousCopy !== undefined && lastCopyAt !== previousCopy && main.dataset.state !== "done") {
    pasteUntil = Date.now() + 12000;
  }
  previousCopy = lastCopyAt;
  if (Date.now() < pasteUntil) {
    show("paste", () => view.append(el("h1", agent ? "Paste it into your agent." : "Paste it wherever you like.")));
    return;
  }
  show("done", () => {
    view.querySelector("#usage").textContent = `${size(device.usedBytes)} of ${size(device.limitBytes)} used`;
  }, String(device.usedBytes) + "/" + device.limitBytes);
}

async function send(id, message) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(id, message),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timeout")), 12000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function refresh() {
  if (checking || paused || document.hidden) return;
  checking = true;
  try {
    if (!window.chrome?.runtime?.sendMessage) return install();
    for (const id of EXTENSION_IDS) {
      let status;
      try {
        status = await send(id, { type: "status" });
      } catch (error) {
        if (error.message.includes("Receiving end does not exist")) continue;
        throw error;
      }
      if (!status || status.ok === false) throw new Error("Status failed");
      if (!status.connected) {
        if (status.lastCopyAt) localStorage.setItem("welcome.beforeSignIn", status.lastCopyAt);
        const { user } = await api("/account/api/me");
        if (paused) return;
        if (!user) {
          misses = 0;
          if (current !== "manual") setup(false);
          return;
        }
        const { code } = await api("/account/api/device-code", {});
        if (!code) throw new Error("Missing code");
        const result = await send(id, { type: "connect", code });
        // This browser has an older vault of its own, or the person has too many browsers. Another try does not change that.
        if (["other_vault", "too_many_devices"].includes(result?.code)) return failure(result.error);
        if (!result?.ok) throw new Error("Connection failed");
        status.device = result.device;
      }
      if (!paused) connected(status);
      misses = 0;
      return;
    }
    install();
  } catch {
    // The page waits for minutes while the agent works: one lost request must not replace it.
    if (!paused && ++misses >= 3) failure("Couldn’t connect to TasteRef.");
  } finally {
    checking = false;
  }
}

window.addEventListener("focus", refresh);
document.addEventListener("visibilitychange", refresh);
setInterval(refresh, 2000);
refresh();
