// Writes a picture and its ID text to the clipboard. A worker has no clipboard, so a page does it:
// 1. the page itself; 2. a frame of the extension in the page, for http: pages; 3. the popup, for a
// page that forbids the clipboard to all its frames (Permissions-Policy: clipboard-write=()).
import { dataUrl } from "./picture.js";

// A large picture on a slow computer takes some seconds. A page that refuses answers at once.
const LIMIT_MS = 15_000;
const within = (promise, what) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(`${what} took too long`), LIMIT_MS))]).catch((err) => String(err?.message ?? err));

// Writes that wait for the frame or the popup: token -> { data, text, done }.
const waiting = new Map();

/** Messages from clip.js and popup.js. Returns true when the message was one of them. */
export function handleClipboardMessage(msg, reply) {
  if (msg?.type === "clip:get") {
    const job = waiting.get(msg.token);
    reply(job ? { data: job.data, text: job.text } : null);
    return true;
  }
  if (msg?.type === "clip:done") {
    waiting.get(msg.token)?.done(msg.result);
    return true;
  }
  return false;
}

async function handOver(token, job, start, what) {
  const written = new Promise((resolve) => waiting.set(token, { ...job, done: resolve }));
  try {
    const started = await start();
    return started === "ok" ? await within(written, what) : started;
  } catch (err) {
    return String(err?.message ?? err);
  } finally {
    waiting.delete(token);
  }
}

// Runs in the page.
async function writeInPage(data, text) {
  try {
    const raw = atob(data.slice(data.indexOf(",") + 1));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const types = { "image/png": new Blob([bytes], { type: "image/png" }) };
    if (text) types["text/plain"] = new Blob([text], { type: "text/plain" });
    await navigator.clipboard.write([new ClipboardItem(types)]);
    return "ok";
  } catch (err) {
    return String(err?.message ?? err);
  }
}
function addFrame(src, id) {
  return new Promise((resolve) => {
    const focused = document.activeElement;
    const frame = document.createElement("iframe");
    frame.id = id;
    // The star: the address of the frame changes for each session, and a plain "clipboard-write" does not cover that.
    frame.allow = "clipboard-write *";
    frame.src = src;
    frame.style.cssText = "position:fixed!important;left:0!important;top:0!important;width:1px!important;height:1px!important;opacity:0!important;border:0!important";
    frame.onload = () => {
      frame.focus();
      resolve("ok");
    };
    // The frame removes itself through this event, and the page gets its focus back.
    frame.addEventListener("tasteref:remove", () => {
      frame.remove();
      focused?.focus?.({ preventScroll: true });
    });
    document.documentElement.append(frame);
    setTimeout(() => resolve("The frame did not load"), 2000);
  });
}
function removeFrame(id) {
  document.getElementById(id)?.dispatchEvent(new Event("tasteref:remove"));
}

/** Returns the way that worked: "page", "frame" or "popup". */
export async function writeClipboard(tab, blob, text) {
  const data = await dataUrl(blob);
  const run = (func, ...args) =>
    chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args }).then(([result]) => result?.result ?? "No answer from the page");

  // An http: page has no clipboard. Ask first: the picture is large, and sending it there takes time.
  const able = await within(run(() => Boolean(navigator.clipboard)), "The page");
  const page = able === true ? await within(run(writeInPage, data, text), "The page") : "The page has no clipboard";
  if (page === "ok") return "page";

  const token = crypto.randomUUID();
  const id = `tasteref-${token}`;
  const frame = await handOver(token, { data, text }, () => run(addFrame, `${chrome.runtime.getURL("clip.html")}#${token}`, id), "The frame");
  await run(removeFrame, id).catch(() => {});
  if (frame === "ok") return "frame";

  const popup = await handOver("popup", { data, text }, () => chrome.action.openPopup({ windowId: tab.windowId }).then(() => "ok"), "The popup");
  if (popup === "ok") return "popup";
  console.warn("TasteRef clipboard:", { page, frame, popup });
  throw new Error("The browser did not allow the copy. Click the page and try again.");
}
