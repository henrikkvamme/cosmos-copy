// Tests the extension in Chromium against a fake server. It checks what is on the clipboard.
//
//   nix shell nixpkgs#xvfb nixpkgs#openbox nixpkgs#xclip nixpkgs#xdotool nixpkgs#ffmpeg-headless \
//     -c node scripts/extension-test/run.mjs [name of a group ...]
//
// It also needs chromium, openssl, git and ImageMagick. Each group has its own browser, display and
// server, so the groups run at the same time. OUT=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Browser, EXTENSION_ID, sleep, until } from "./browser.mjs";
import { CODE, startServer } from "./server.mjs";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXTENSION = join(ROOT, "extension");
const BEFORE_V4 = "d5ba858"; // the last commit with version 3.7
const VERSION = JSON.parse(await readFile(join(EXTENSION, "manifest.json"), "utf8")).version;
const AT_ONCE = 4;
const work = await mkdtemp(join(tmpdir(), "tasteref-test-"));
const out = process.env.OUT ?? join(work, "out");
await mkdir(out, { recursive: true });

// ---- Pictures ----

const RED = [220, 40, 40], GREEN = [30, 160, 70], BLUE = [40, 80, 220], YELLOW = [240, 200, 40], PINK = [230, 60, 180], TEAL = [20, 150, 160];
const rgb = (color) => `rgb(${color})`;
const file = (name) => join(work, name);

async function makeAssets() {
  // Four colours, so a wrong crop shows in the corners.
  const four = (name, w, h, [a, b, c, d]) =>
    exec("magick", ["-size", `${w}x${h}`, `xc:${rgb(a)}`, "-fill", rgb(b), "-draw", `rectangle ${w / 2},0 ${w},${h / 2 - 1}`, "-fill", rgb(c), "-draw", `rectangle 0,${h / 2} ${w / 2 - 1},${h}`, "-fill", rgb(d), "-draw", `rectangle ${w / 2},${h / 2} ${w},${h}`, file(name)]);
  await Promise.all([
    four("one.png", 1200, 800, [RED, GREEN, BLUE, YELLOW]),
    four("two.png", 600, 900, [PINK, TEAL, TEAL, PINK]),
    four("big.png", 6000, 3000, [RED, GREEN, BLUE, YELLOW]),
    four("still.jpg", 1280, 720, [TEAL, TEAL, TEAL, TEAL]),
    exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x1496a0:s=640x360:r=10:d=2", "-c:v", "libvpx", file("clip.webm")]),
    exec("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=test", "-keyout", file("key.pem"), "-out", file("cert.pem")]),
  ]);
  const names = ["one.png", "two.png", "big.png", "still.jpg", "clip.webm"];
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(file(name))])));
}

/** Decodes a PNG: { width, height, at(x, y) }. */
async function decode(png) {
  const child = spawn("magick", ["png:-", "-depth", "8", "rgba:-"], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.end(png);
  const chunks = [];
  for await (const chunk of child.stdout) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  return { width, height, at: (x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)] };
}
const near = (actual, expected, what) => assert(actual.every((v, i) => Math.abs(v - expected[i]) <= 12), `${what}: ${actual} is not ${expected}`);

/** The four colours in the corners of a part of the picture. The edges must show no lime frame. */
function corners(picture, [a, b, c, d], box = { x: 0, y: 0, width: picture.width, height: picture.height }) {
  const { x, y, width, height } = box;
  near(picture.at(x + 3, y + 3), a, "top left");
  near(picture.at(x + width - 4, y + 3), b, "top right");
  near(picture.at(x + 3, y + height - 4), c, "bottom left");
  near(picture.at(x + width - 4, y + height - 4), d, "bottom right");
}
/** The strip under a picture: dark, with light text. */
function hasStrip(picture, y) {
  near(picture.at(1, y + 1), [13, 13, 14], "strip");
  let light = 0;
  for (let x = 0; x < Math.min(picture.width, 420); x++) for (let row = y; row < picture.height; row++) if (picture.at(x, row)[0] > 150) light += 1;
  assert(light > 100, `the strip has no text (${light} light pixels)`);
}
const LABEL = /^tasteref t(\d{15})-(\d\d) · call note_references$/;
function ownLabel(text) {
  const [, digits, check] = LABEL.exec(text) ?? assert.fail(`not a label: ${text}`);
  // The rule of an IBAN: the number with its check digits is 1 modulo 97.
  assert.equal(BigInt(digits + check) % 97n, 1n, "check digits");
  return `t${digits}`;
}

// ---- Steps ----

const send = (page, message) => page.run(`new Promise((ok) => chrome.runtime.sendMessage("${EXTENSION_ID}", ${JSON.stringify(message)}, (a) => ok(a ?? { none: chrome.runtime.lastError?.message })))`);

async function signIn(browser) {
  const page = await browser.open("https://tasteref.henrikkvamme.no/welcome");
  const answer = await send(page, { type: "connect", code: CODE });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.device.email, "test@example.com");
  page.close();
}
const toastText = (page) => page.run(`document.getElementById("cosmos-copy-toast")?.textContent ?? ""`);
const toastLink = (page) => page.run(`document.querySelector("#cosmos-copy-toast a")?.href ?? ""`);
const via = (browser) => browser.worker(`chrome.storage.session.get("lastWrite").then((s) => s.lastWrite)`);

async function press(browser, page, selector, keys = "alt+c") {
  await browser.clearClipboard();
  await browser.hover(page, selector);
  await browser.key(keys);
  const copied = await browser.clipboard();
  return { ...copied, picture: await decode(copied.png) };
}

// ---- The groups. The cases of one group share a browser and its clipboard. ----

const groups = {
  async pages(browser, server, test) {
    await signIn(browser);
    await test("a normal page: the original with its strip", async () => {
      const page = await browser.open("https://plain.test/plain");
      const { picture, text, png } = await press(browser, page, "#one");
      const id = ownLabel(text);
      const [call] = server.calls("/copy");
      assert.deepEqual({ ...call.body, id }, { id: call.body.id, kind: "image", url: "https://images.test/one.png", pageUrl: "https://plain.test/plain", pageTitle: "Test page", alt: "A test picture", save: true });
      assert.equal(id, call.body.id);
      assert.deepEqual([picture.width, picture.height], [1200, 821]);
      corners(picture, [RED, GREEN, BLUE, YELLOW], { x: 0, y: 0, width: 1200, height: 800 });
      hasStrip(picture, 800);
      assert.equal(await via(browser), "page");
      await writeFile(join(out, "strip.png"), png);
      await until("the toast", async () => (await toastText(page)).startsWith("Copied image."));
      await sleep(150);
      await browser.screenshot(join(out, "toast.png"));
    });
    await test("the same picture again: on the clipboard again, not saved again", async () => {
      const page = await browser.open("https://plain.test/plain");
      const { text } = await press(browser, page, "#one");
      assert.equal(ownLabel(text), server.calls("/copy")[0].body.id);
      assert.equal(server.calls("/copy").length, 1);
    });
    await test("add: two pictures in one, each with its strip", async () => {
      const page = await browser.open("https://plain.test/plain");
      await press(browser, page, "#one");
      const { picture, text, png } = await press(browser, page, "#two", "alt+a");
      const ids = text.split("\n").map(ownLabel);
      assert.deepEqual(ids, server.calls("/copy").map((call) => call.body.id));
      assert.equal(ids.length, 2);
      await writeFile(join(out, "combined.png"), png);
      corners(picture, [RED, GREEN, BLUE, YELLOW], { x: 24, y: 24, width: 1200, height: 800 });
      corners(picture, [PINK, TEAL, TEAL, PINK], { x: 1248, y: 24, width: 600, height: 900 });
    });
    await test("the popup shows both and removes one", async () => {
      const page = await browser.open("https://plain.test/plain");
      await browser.clearClipboard();
      await browser.worker("chrome.action.openPopup()");
      const popup = await browser.attach((t) => t.url.endsWith("/popup.html"));
      await until("two thumbnails", () => popup.run(`document.querySelectorAll(".thumb img").length === 2`));
      await sleep(200);
      await browser.screenshot(join(out, "popup.png"));
      await popup.run(`document.querySelector(".thumb .remove").click()`);
      const { text, png } = await browser.clipboard();
      assert.equal(ownLabel(text), server.calls("/copy")[1].body.id);
      assert.equal((await decode(png)).height, 921);
      await popup.run(`document.getElementById("gear").click()`);
      await until("the use of the vault", () => popup.run(`document.getElementById("usage").textContent === "700 MB of 1 GB"`));
      assert.deepEqual(await popup.run(`[document.getElementById("email").textContent, document.getElementById("open-account").href, document.getElementById("open-vault").href, [...document.querySelectorAll(".sign-in")].some((a) => a.checkVisibility())]`), ["test@example.com", "https://tasteref.henrikkvamme.no/account", "https://tasteref.henrikkvamme.no/vault", false]);
      await sleep(200);
      await browser.screenshot(join(out, "settings.png"));
      popup.close();
      page.close();
    });
  },

  async clipboards(browser, server, test) {
    await signIn(browser);
    for (const [name, url, way] of [
      ["a strict CSP", "https://csp.test/plain", "page"],
      ["an http: page", "http://plain.test/plain", "frame"],
      ["Permissions-Policy: clipboard-write=()", "https://policy.test/plain", "popup"],
    ]) {
      await test(`${name}: through the ${way}`, async () => {
        server.state.requests.length = 0;
        // A new batch for each page, or the second copy would come from the first.
        await browser.worker("chrome.storage.session.clear()");
        const page = await browser.open(url);
        const { picture, text } = await press(browser, page, "#one");
        assert.equal(ownLabel(text), server.calls("/copy")[0].body.id);
        assert.deepEqual([picture.width, picture.height], [1200, 821]);
        await until("the way", async () => (await via(browser)) !== undefined);
        assert.equal(await via(browser), way);
        assert.equal(await page.run(`document.querySelectorAll("iframe").length`), 0, "the frame stays in the page");
        page.close();
      });
    }
  },

  async fallback(browser, server, test) {
    await signIn(browser);
    await test("the browser refuses the page for a moment: one press is enough", async () => {
      const page = await browser.open("https://plain.test/plain");
      await browser.worker(`(() => {
        const real = chrome.scripting.executeScript;
        globalThis.refused = 0;
        chrome.scripting.executeScript = (options) => {
          if (!options.files || refused === 3) return real.call(chrome.scripting, options);
          refused += 1;
          return Promise.reject(new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host."));
        };
      })()`);
      const { text } = await press(browser, page, "#one");
      assert.equal(ownLabel(text), server.calls("/copy")[0].body.id);
      assert.equal(await browser.worker("refused"), 3);
      server.state.requests.length = 0; // The next test looks at its own copy.
      page.close();
    });
    await test("a page that no extension can read: a mark on the icon", async () => {
      const page = await browser.open("chrome://version");
      await browser.hover(page, "body");
      await browser.key("alt+c");
      const mark = `chrome.tabs.query({ active: true }).then(async ([{ id: tabId }]) => [await chrome.action.getBadgeText({ tabId }), await chrome.action.getTitle({ tabId })])`;
      await until("the mark", async () => (await browser.worker(mark))[0] === "!");
      assert.equal((await browser.worker(mark))[1], "TasteRef: This page does not allow a copy.");
      await until("no mark", async () => (await browser.worker(mark))[0] === "");
      assert.equal((await browser.worker(mark))[1], "TasteRef");
      page.close();
    });
    await test("a video: a still frame with a strip", async () => {
      const page = await browser.open("https://plain.test/video");
      const { picture, text } = await press(browser, page, "#video");
      assert.equal(server.calls("/copy")[0].body.kind, "video");
      assert.equal(ownLabel(text), server.calls("/copy")[0].body.id);
      assert.deepEqual([picture.width, picture.height], [1280, 741]);
      near(picture.at(600, 300), TEAL, "the still frame");
      hasStrip(picture, 720);
    });
    await test("a very large picture: smaller, at most 2576 px with its strip", async () => {
      const page = await browser.open("https://plain.test/big");
      const { picture } = await press(browser, page, "#big");
      assert.deepEqual([picture.width, picture.height], [2576, 1288 + 42]);
      corners(picture, [RED, GREEN, BLUE, YELLOW], { x: 0, y: 0, width: 2576, height: 1288 });
      hasStrip(picture, 1288);
    });
    await test("a failed download: the pixels from the screen, also in the vault", async () => {
      server.state.copy = "failed";
      const page = await browser.open("https://plain.test/plain");
      const { picture, text } = await press(browser, page, "#one");
      assert.deepEqual([picture.width, picture.height], [600, 421]);
      corners(picture, [RED, GREEN, BLUE, YELLOW], { x: 0, y: 0, width: 600, height: 400 });
      hasStrip(picture, 400);
      const [upload] = await until("the upload", () => server.calls("/vault/upload").length && server.calls("/vault/upload"));
      assert.equal(upload.meta.id, ownLabel(text));
      assert.equal(upload.meta.kind, "image");
      assert.equal(upload.meta.sourceUrl, "https://images.test/one.png");
    });
    await test("an add right after a copy: no frame and no toast in the pixels", async () => {
      const page = await browser.open("https://plain.test/plain");
      await browser.hover(page, "#two");
      await browser.key("alt+c");
      const { picture, text } = await (async () => {
        await sleep(150);
        await browser.clearClipboard();
        await browser.hover(page, "#one");
        await browser.key("alt+a");
        await until("both", async () => String(await browser.x("xclip", "-selection", "clipboard", "-o", "-t", "UTF8_STRING").catch(() => "")).includes("\n"));
        const copied = await browser.clipboard();
        return { ...copied, picture: await decode(copied.png) };
      })();
      assert.equal(text.split("\n").length, 2);
      corners(picture, [PINK, TEAL, TEAL, PINK], { x: 24, y: 24, width: 300, height: 450 });
    });
  },

  async limits(browser, server, test) {
    await signIn(browser);
    await test("a slow server: the pixels from the screen after 4 seconds", async () => {
      server.state.copy = "slow";
      const page = await browser.open("https://plain.test/plain");
      const { picture, text, ms } = await press(browser, page, "#one");
      assert(ms > 3000 && ms < 6000, `${ms} ms`);
      assert.equal(picture.height, 421);
      const [upload] = await until("the upload", () => server.calls("/vault/upload").length && server.calls("/vault/upload"));
      assert.equal(upload.meta.id, ownLabel(text));
    });
    await test("a full vault: the copy lands, and the toast says that it was not saved", async () => {
      server.state.copy = "full";
      const page = await browser.open("https://plain.test/plain");
      const { picture, text } = await press(browser, page, "#two");
      assert.deepEqual([picture.width, picture.height, text], [600, 900, ""]);
      await until("the link", async () => (await toastLink(page)) === "https://tasteref.henrikkvamme.no/vault");
      assert.match(await toastText(page), /vault is full/);
    });
  },

  async signedOut(browser, server, test) {
    await test("the install opens /welcome", async () => {
      await until("the welcome page", async () => (await browser.targets()).some((t) => t.url === "https://tasteref.henrikkvamme.no/welcome"));
    });
    await test("not signed in: the pixels, no strip, no request, a link to /welcome", async () => {
      const page = await browser.open("https://plain.test/cut");
      const { picture, text } = await press(browser, page, "#one");
      // The parent cuts the picture: 300 x 200 CSS pixels, twice that on this dense screen.
      assert.deepEqual([picture.width, picture.height, text], [600, 400, ""]);
      corners(picture, [RED, RED, RED, RED]);
      await until("the link", async () => (await toastLink(page)) === "https://tasteref.henrikkvamme.no/welcome");
      assert.deepEqual(server.state.requests, []);
      await browser.worker("chrome.action.openPopup()");
      const popup = await browser.attach((t) => t.url.endsWith("/popup.html"));
      await until("the sign-in button", () => popup.run(`[...document.querySelectorAll(".sign-in")].filter((a) => a.checkVisibility()).map((a) => a.href).join() === "https://tasteref.henrikkvamme.no/welcome"`));
      await sleep(200);
      await browser.screenshot(join(out, "signed-out.png"));
      await popup.run("window.close()").catch(() => {});
      popup.close();
      assert.deepEqual(server.state.requests, []);
      // With a page zoom.
      await browser.key("ctrl+minus");
      await until("the zoom", () => page.run("devicePixelRatio < 2"));
      await sleep(300);
      const zoomed = (await press(browser, page, "#one")).picture;
      const ratio = await page.run("devicePixelRatio");
      assert(Math.abs(zoomed.width - 300 * ratio) <= 2 && Math.abs(zoomed.height - 200 * ratio) <= 2, `${zoomed.width}x${zoomed.height} at ${ratio}`);
      corners(zoomed, [RED, RED, RED, RED]);
      await browser.key("ctrl+0");
      page.close();
    });
    await test("messages: only a page of our server gets an answer", async () => {
      const other = await browser.open("https://plain.test/plain");
      assert.equal(await other.run("typeof chrome === 'undefined' || !chrome.runtime?.sendMessage"), true);
      const ours = await browser.open("https://tasteref.henrikkvamme.no/welcome");
      const before = await send(ours, { type: "status" });
      assert.deepEqual({ ...before, lastCopyAt: typeof before.lastCopyAt }, { ok: true, version: VERSION, connected: false, device: null, lastCopyAt: "number", shortcut: "Alt+C" });
      assert.match((await send(ours, { type: "connect", code: "wrong" })).error, /used or too old/);
      await signIn(browser);
      const after = await send(ours, { type: "status" });
      assert.equal(after.connected, true);
      assert.equal(after.device.limitBytes, 1024 ** 3);
      const { device } = await browser.worker(`chrome.storage.local.get("device")`);
      assert(!JSON.stringify([before, after]).includes(device.key), "the page got the key");
    });
    await test("a private window: the pixels, no strip, no request", async () => {
      server.state.requests.length = 0;
      const known = new Set((await browser.targets()).map((t) => t.id));
      await browser.key("ctrl+shift+n");
      const target = await until("the window", async () => (await browser.targets()).find((t) => t.type === "page" && !known.has(t.id)));
      const page = await browser.attach((t) => t.id === target.id);
      await page.send("Page.navigate", { url: "https://plain.test/plain" });
      await until("the page", () => page.run(`document.images.length === 2 && [...document.images].every((i) => i.complete && i.naturalWidth)`).catch(() => false));
      const { text, picture } = await press(browser, page, "#one");
      assert.equal(text, "");
      assert.equal(picture.width, 1200); // 600 CSS pixels on the dense screen
      await until("the toast", async () => /Private window: not saved/.test(await toastText(page)));
      assert.deepEqual(server.state.requests, []);
      const stored = await browser.worker(`new Promise((ok) => { const r = indexedDB.open("tasteref", 1); r.onsuccess = () => { const q = r.result.transaction("parts").objectStore("parts").count(); q.onsuccess = () => ok(q.result); }; })`);
      assert.equal(stored, 0, "a private picture is on the disk");
    });
  },

  // A person who updates from 3.7 has the Cosmos permissions, and a key that the server knows.
  async update(browser, server, test, { swap }) {
    await test("the update from 3.7 keeps the connection and C on cosmos.so", async () => {
      const key = "k".repeat(43);
      server.state.devices.set(key, "Old browser");
      await browser.worker(`chrome.storage.local.set({ device: { key: "${key}", name: "Old browser" } })`);
      await sleep(300);
      await swap();
      await until("the connection", async () => (await browser.worker(`chrome.storage.local.get("account").then((s) => s.account?.email)`)) === "test@example.com");
      assert.equal((await browser.targets()).some((t) => t.url.endsWith("/welcome")), false, "an update opens no page");
      assert.equal(await browser.worker(`chrome.commands.getAll().then((all) => all.map((c) => c.shortcut).join())`), ",Alt+A,Alt+C", "the update sets the shortcuts");
      assert.equal(await browser.worker(`chrome.permissions.contains({ permissions: ["cookies"], origins: ["https://www.cosmos.so/*"] })`), true, "the permissions are gone");
      await until("the script", () => browser.worker(`chrome.scripting.getRegisteredContentScripts().then((s) => s.length === 1)`));
      const page = await browser.open("https://www.cosmos.so/e/1850854004");
      server.state.requests.length = 0;
      const { picture, text } = await press(browser, page, "#one", "c");
      assert.equal(text, "cosmos 1850854004-65 · call note_references");
      assert.deepEqual([picture.width, picture.height], [1200, 821]);
      assert.equal(server.calls("/copy")[0].body.save, false);
    });
    const loginToCosmos = (seconds) =>
      browser.worker(`chrome.cookies.set({ url: "https://www.cosmos.so", name: "csms_accessToken", secure: true, httpOnly: true, expirationDate: Date.now() / 1000 + 3600,
        value: ["{}", JSON.stringify({ exp: Math.floor(Date.now() / 1000) + ${seconds} }), "s"].map((part) => btoa(part).replace(/=+$/, "")).join(".") }).then((cookie) => cookie.value)`);
    const cosmosSettings = async (picture, check) => {
      server.state.cosmosCalls.length = 0;
      const page = await browser.open("https://plain.test/plain");
      await browser.worker("chrome.action.openPopup()");
      const popup = await browser.attach((t) => t.url.endsWith("/popup.html"));
      await until("the gear", () => popup.run(`!!document.getElementById("gear").onclick`));
      await popup.run(`document.getElementById("gear").click()`);
      const seen = () => popup.run(`({ hint: document.querySelector("#renew a").checkVisibility(), controls: document.getElementById("like").checkVisibility(), status: document.getElementById("status").textContent, collections: [...document.getElementById("collection").options].map((o) => o.text) })`);
      await until(picture, async () => check(await seen()));
      await sleep(300);
      const state = await seen();
      await browser.screenshot(join(out, `${picture}.png`));
      await popup.run("window.close()").catch(() => {});
      popup.close();
      page.close();
      return state;
    };
    await test("no login on cosmos.so: the settings say so, and it is not an error", async () => {
      const none = await cosmosSettings("cosmos-signed-out", (s) => s.hint);
      assert.deepEqual([none.status, none.controls, server.state.cosmosCalls.length], ["", false, 0]);
      await loginToCosmos(-60);
      const ended = await cosmosSettings("cosmos-login-ended", (s) => s.hint);
      assert.deepEqual([ended.status, ended.controls, server.state.cosmosCalls.length], ["", false, 0]);
      await loginToCosmos(600);
      server.state.cosmos = "refused";
      const refused = await cosmosSettings("cosmos-login-refused", (s) => s.hint);
      assert.deepEqual([refused.status, refused.controls], ["", false]);
      assert.ok(server.state.cosmosCalls.length > 0);
    });
    await test("an answer of Cosmos that we cannot read is an error, not a missing login", async () => {
      await loginToCosmos(700);
      server.state.cosmos = "broken";
      const { hint, status } = await cosmosSettings("cosmos-broken", (s) => s.status);
      assert.equal(status, "Could not reach Cosmos: Cosmos API: HTTP 200 with no data");
      assert.equal(hint, false);
    });
    await test("with a login on cosmos.so: the collections, and C likes and saves there", async () => {
      server.state.cosmos = "ok";
      const token = await loginToCosmos(800);
      const { hint, status, collections } = await cosmosSettings("cosmos-signed-in", (s) => s.collections.length > 1);
      assert.deepEqual([hint, status], [false, ""]);
      assert.deepEqual(collections, ["Agent references", "Type (private)", "Second page", "New collection…"]);
      assert.ok(server.state.cosmosCalls.every((call) => call.authorization === `Bearer ${token}`), "a call has no token");
      await browser.worker("chrome.storage.session.clear()");
      server.state.cosmosCalls.length = 0;
      const page = await browser.open("https://www.cosmos.so/e/1850854004");
      await press(browser, page, "#one", "c");
      const save = await until("the save", () => server.state.cosmosCalls.find((call) => call.field === "editElementsConnectionsToClusters"));
      assert.deepEqual(save.variables, { userId: 7, elementIds: [1850854004], clusterIds: [11] });
      const like = server.state.cosmosCalls.find((call) => call.field === "like(");
      assert.deepEqual(like.variables.input, { elementId: 1850854004, userId: 7, userInteractionSource: "ELEMENT_VIEW" });
      await until("the toast", async () => /saved to Agent references/.test(await toastText(page)));
      await sleep(300);
      await browser.screenshot(join(out, "cosmos-copy.png"));
    });
    await test("C on a card in a grid of cosmos.so", async () => {
      await browser.worker("chrome.storage.session.clear()");
      server.state.cosmosCalls.length = 0;
      const page = await browser.open("https://www.cosmos.so/explore");
      const { text } = await press(browser, page, "#one", "c");
      assert.equal(text, "cosmos 1850854004-65 · call note_references");
      await until("the save", () => server.state.cosmosCalls.some((call) => call.field === "editElementsConnectionsToClusters"));
    });
    await test("C on cosmos.so when our server has no picture: from the CDN of Cosmos", async () => {
      server.state.copy = "failed";
      await browser.worker("chrome.storage.session.clear()");
      const page = await browser.open("https://www.cosmos.so/e/1850854004");
      const { picture, text } = await press(browser, page, "#one", "c");
      assert.equal(text, "cosmos 1850854004-65 · call note_references");
      assert.equal(picture.height, 821);
      assert.equal(server.calls("/vault/upload").length, 0);
    });
  },
};
const options = { signedOut: { args: ["--force-device-scale-factor=2"], incognito: true }, update: { old: true } };

// ---- Run ----

const started = Date.now();
const assets = await makeAssets();
const tls = { key: await readFile(file("key.pem")), cert: await readFile(file("cert.pem")) };
let failures = 0;
let passes = 0;

async function runGroup(name) {
  const { args, incognito = false, old } = options[name] ?? {};
  const server = await startServer({ tls, assets });
  let extension = EXTENSION;
  if (old) {
    extension = file("old");
    await mkdir(extension);
    await exec("sh", ["-c", `git -C "$1" archive ${BEFORE_V4} extension | tar -x -C "$2" --strip-components=1`, "sh", ROOT, extension]);
  }
  let browser;
  const test = async (title, run) => {
    const start = Date.now();
    try {
      await run();
      passes += 1;
      console.log(`ok   ${title} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL ${title}\n     ${error.stack?.split("\n").slice(0, 6).join("\n     ")}`);
      await browser.screenshot(join(out, `failed-${name}.png`)).catch(() => {});
    }
  };
  try {
    browser = await Browser.start({ extension, ports: server.ports, args });
    await browser.prepare({ incognito, old });
    const swap = async () => {
      await rm(extension, { recursive: true });
      await cp(EXTENSION, extension, { recursive: true });
      await browser.reload();
    };
    await groups[name](browser, server, test, { swap });
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.stack}`);
    await browser?.screenshot(join(out, `failed-${name}.png`)).catch(() => {});
  } finally {
    await browser?.stop();
    server.close();
  }
}

// The label rule, with the example of the README.
globalThis.OffscreenCanvas = class { getContext() { return {}; } };
const { idLabel } = await import(join(EXTENSION, "picture.js"));
assert.equal(idLabel("1850854004"), "cosmos 1850854004-65 · call note_references");
assert.equal(idLabel("t12"), null);

const queue = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(groups);
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let name; (name = queue.shift()); ) await runGroup(name);
}));
if (!process.env.OUT && failures) console.log(`Screenshots of the failures: ${out}`);
if (process.env.OUT || !failures) await rm(work, { recursive: true, force: true });
console.log(`${passes} passed, ${failures} failed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failures ? 1 : 0);
