// A Chromium with the extension on its own X display, driven like a person does it: a real mouse and
// real keys (the shortcut gives the extension its right to the tab only then).
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const EXTENSION_ID = "gdkbjkepnfmnonhgfjmklmmnboiamdad";
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timeout: ${what}`);
    await sleep(80);
  }
}

/** One CDP connection to one target. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("No CDP connection"));
  });
  let last = 0;
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  socket.onclose = () => waiting.forEach((resolve) => resolve({ error: { message: "The target closed" } }));
  const send = async (method, params = {}) => {
    const id = ++last;
    const answer = new Promise((resolve) => waiting.set(id, resolve));
    socket.send(JSON.stringify({ id, method, params }));
    const { result, error } = await Promise.race([answer, sleep(15_000).then(() => ({ error: { message: `${method} timed out` } }))]);
    if (error) throw new Error(error.message);
    return result;
  };
  return {
    send,
    close: () => socket.close(),
    async run(expression) {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
  };
}

export class Browser {
  /** `ports` are the ports of the fake server: { https, http }. */
  static async start({ extension, ports, args, profile }) {
    const browser = new Browser();
    browser.children = [];
    browser.profile = profile ?? (await mkdtemp(join(tmpdir(), "tasteref-profile-")));
    const xvfb = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x1000x24", "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
    browser.children.push(xvfb);
    const number = await new Promise((resolve, reject) => {
      xvfb.stdio[3].once("data", (data) => resolve(String(data).trim()));
      xvfb.once("error", reject);
      xvfb.once("exit", () => reject(new Error("Xvfb ended")));
    });
    browser.env = { ...process.env, DISPLAY: `:${number}` };
    delete browser.env.WAYLAND_DISPLAY;
    browser.children.push(spawn("openbox", [], { env: browser.env, stdio: "ignore" }));
    await browser.launch({ extension, ports, args });
    return browser;
  }

  async launch({ extension, ports, args = ["--force-device-scale-factor=1"] }) {
    await rm(join(this.profile, "DevToolsActivePort"), { force: true });
    this.chromium = spawn(
      process.env.CHROMIUM ?? "chromium",
      [
        `--user-data-dir=${this.profile}`,
        `--load-extension=${extension}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--ozone-platform=x11",
        "--password-store=basic",
        "--ignore-certificate-errors",
        "--test-type",
        "--window-position=0,0",
        "--window-size=1280,1000",
        `--host-resolver-rules=MAP *:443 127.0.0.1:${ports.https}, MAP *:80 127.0.0.1:${ports.http}`,
        ...args,
        "about:blank",
      ],
      { env: this.env, stdio: "ignore" },
    );
    this.children.push(this.chromium);
    this.port = await until("Chromium starts", async () => (await readFile(join(this.profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0], 20_000);
  }

  async targets() {
    return (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
  }
  async attach(match) {
    const target = await until(`a target for ${match}`, async () => (await this.targets()).find(match));
    return connect(target.webSocketDebuggerUrl);
  }
  /** Runs code in the worker of the extension. Attaches each time, because the worker can restart. */
  async worker(expression) {
    // A worker that ends just now gives no answer: the next look finds the new one.
    const worker = await until("the worker", async () => {
      const found = await this.attach((t) => t.type === "service_worker" && t.url.includes(EXTENSION_ID));
      const ready = found.run("typeof chrome !== 'undefined' && !!chrome.storage").catch(() => false);
      if (await Promise.race([ready, sleep(1000)])) return found;
      found.close();
    });
    try {
      return await worker.run(expression);
    } finally {
      worker.close();
    }
  }

  /** Opens a new tab in front and returns its CDP connection. */
  async open(url) {
    const target = await (await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
    const page = await connect(target.webSocketDebuggerUrl);
    await until(`${url} loads`, () => page.run(`document.readyState === "complete" && location.href !== "about:blank" && [...document.images].every((i) => i.complete)`).catch(() => false));
    await page.send("Page.bringToFront");
    return page;
  }

  /** Checks that the browser gave the extension its own shortcuts: Chrome silently refuses the keys that it uses itself. */
  async prepare({ incognito = false, old = false } = {}) {
    const page = await this.open("chrome://extensions/shortcuts");
    // Without it, an unpacked extension is off after a restart of the extension or the browser.
    await page.run("chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })");
    // This one restarts the extension, so it goes before the check.
    if (incognito) {
      await page.run(`chrome.developerPrivate.updateExtensionConfiguration({ extensionId: "${EXTENSION_ID}", incognitoAccess: true })`);
      await until("the extension is on", () => page.run(`chrome.developerPrivate.getExtensionInfo("${EXTENSION_ID}").then((i) => i.state === "ENABLED")`));
    }
    const keys = await page.run(`chrome.developerPrivate.getExtensionInfo("${EXTENSION_ID}").then((i) => i.commands.map((c) => c.name + " " + c.keybinding).sort().join())`);
    // Version 3.7 suggested keys of Chrome, so it has none on Linux.
    if (!old && keys !== "_execute_action ,add-reference Alt+A,copy-reference Alt+C") throw new Error(`The shortcuts are not set: ${keys}`);
    page.close();
  }

  /** The reload button of chrome://extensions. A new start of the browser keeps the old worker of an unpacked extension. */
  async reload() {
    const page = await this.open("chrome://extensions");
    await page.run(`chrome.developerPrivate.reload("${EXTENSION_ID}", { failQuietly: false })`);
    page.close();
  }

  async x(command, ...args) {
    return (await exec(command, args, { env: this.env, encoding: "buffer", maxBuffer: 2 ** 28, timeout: 5000 })).stdout;
  }
  key(keys) {
    return this.x("xdotool", "key", keys);
  }
  /** Moves the real mouse over an element of the page. */
  async hover(page, selector) {
    const [x, y] = await page.run(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      const left = Math.max(r.left, 0), right = Math.min(r.right, innerWidth), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
      const zoom = innerWidth / outerWidth;
      return [(screenX + (left + right) / 2 / zoom) , (screenY + outerHeight - innerHeight / zoom + (top + bottom) / 2 / zoom)].map((v) => v * (devicePixelRatio * zoom));
    })()`);
    await this.x("xdotool", "mousemove", String(Math.round(x) - 4), String(Math.round(y)));
    await sleep(60);
    await this.x("xdotool", "mousemove", String(Math.round(x)), String(Math.round(y)));
    await sleep(120);
  }

  clearClipboard() {
    return new Promise((resolve, reject) => {
      const child = spawn("xclip", ["-selection", "clipboard", "-i"], { env: this.env, stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", reject).on("exit", resolve);
      child.stdin.end("CLEARED");
    });
  }
  /** Waits for a picture on the clipboard: { png, others, ms }. `others`: what it holds beside the picture. */
  async clipboard(ms = 20_000) {
    const start = Date.now();
    const targets = await until("a picture on the clipboard", async () => {
      const list = String(await this.x("xclip", "-selection", "clipboard", "-o", "-t", "TARGETS").catch(() => ""));
      return list.includes("image/png") && list;
    }, ms);
    const waited = Date.now() - start;
    const png = await this.x("xclip", "-selection", "clipboard", "-o", "-t", "image/png");
    const others = targets.split("\n").filter((target) => /text|string|html/i.test(target));
    return { png, others, ms: waited };
  }

  screenshot(file) {
    return this.x("magick", "import", "-window", "root", file);
  }

  async quit() {
    const { chromium } = this;
    const closed = new Promise((resolve) => chromium.once("exit", resolve));
    const version = await (await fetch(`http://127.0.0.1:${this.port}/json/version`)).json();
    const cdp = await connect(version.webSocketDebuggerUrl);
    await cdp.send("Browser.close").catch(() => {});
    await Promise.race([closed, sleep(5000).then(() => chromium.kill("SIGKILL"))]);
  }
  async stop() {
    await this.quit().catch(() => {});
    for (const child of this.children.reverse()) child.kill();
    await sleep(100);
    await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
