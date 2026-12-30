// npm run test:welcome (set CHROMIUM to a system browser or install with npx playwright-core install chromium).
// Set SHOTS to a directory to keep the screenshots. No Google account or extension required.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { Landing } from "../dist/landing.js";
import { Pages } from "../dist/pages.js";
import prompt from "../pages/setup-prompt.js";

const shots = process.env.SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const pages = new Pages();
const landing = new Landing();
let signedIn = false;
let codes = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, url).pathname;
  function json(data) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  }
  if (path === "/account/api/me") return json({ user: signedIn ? { email: "tester@example.org" } : null });
  if (path === "/account/api/device-code") {
    assert.equal(req.method, "POST");
    assert.equal(req.headers["content-type"], "application/json");
    assert.ok(signedIn);
    return json({ code: "once-" + ++codes });
  }
  if (path === "/api/auth/sign-in/social") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { provider, callbackURL } = JSON.parse(body);
    assert.equal(provider, "google");
    signedIn = true;
    return json({ url: callbackURL });
  }
  if (landing.handle(req, res, path) || await pages.handle(req, res, path, "127.0.0.1")) return;
  res.writeHead(404).end();
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/welcome`;
const errors = [];

async function run(width, height) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(10000);
  if (width === 1280) await page.clock.install();
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  if (process.env.PROBE) await page.addInitScript({ path: process.env.PROBE });
  // Half of the sizes have the extension from the store, half the unpacked one.
  await page.addInitScript(installed => {
    window.fake = JSON.parse(localStorage.fake || "null");
    window.chrome.runtime = {
      async sendMessage(id, message) {
        if (!fake || id !== installed) throw Error("Receiving end does not exist.");
        if (message.type === "status") return { version: "4", ...fake, device: fake.connected ? fake.device : null };
        if (message.type !== "connect" || !/^once-\d+$/.test(message.code) || fake.fail) return { ok: false };
        fake.connected = true;
        localStorage.fake = JSON.stringify(fake);
        return { ok: true, device: fake.device };
      },
    };
  }, width < 1000 ? "eledonkjkggoioohjinafjplenedpich" : "gdkbjkepnfmnonhgfjmklmmnboiamdad");
  const state = async (name, file = name) => {
    await page.locator(`[data-state="${name}"]`).waitFor();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(img => img.decode()));
    });
    const layout = await page.evaluate(() => {
      const target = document.querySelector("#view .pill, .sample, #view a");
      return {
        fits: document.documentElement.scrollWidth <= innerWidth && (!target || target.getBoundingClientRect().bottom <= innerHeight),
        clipped: window.__probe?.clipped("main").filter(s => !s.includes(".vh")) ?? [],
        covered: target && window.__probe ? __probe.covered("#view .pill, .sample, #view a").hidden : "0/9",
      };
    });
    // The class came from the landing page once, and went away there.
    assert.ok(await page.evaluate(() => [...document.querySelectorAll(".vh")].every((node) => node.offsetWidth <= 1)), `${width} ${file}: text for a screen reader is visible`);
    assert.deepEqual(layout, { fits: true, clipped: [], covered: "0/9" }, `${width} ${file}: ${JSON.stringify(layout)}`);
    // The page once borrowed the styles of the landing page, and a redesign there made the text here black on black.
    const [light, sheets] = await page.evaluate(() => [Number(/\d+/.exec(getComputedStyle(document.querySelector("h1")).color)), [...document.styleSheets].map((sheet) => new URL(sheet.href).pathname)]);
    assert.ok(light > 200, `${width} ${file}: the heading is dark on dark`);
    assert.deepEqual(sheets, ["/assets/welcome.css"]);
    if (shots) await page.screenshot({ path: join(shots, `${width}-${file}.png`), animations: "disabled" });
    console.log("ok  ", width, file);
  };
  const change = data => page.evaluate(patch => {
    window.fake = { ...window.fake, ...patch };
    localStorage.fake = JSON.stringify(fake);
    dispatchEvent(new Event("focus"));
  }, data);
  signedIn = false;
  codes = 0;
  const response = await page.goto(url);
  assert.match(response.headers()["content-security-policy"], /default-src 'none'.*script-src 'self'.*style-src 'self'.*connect-src 'self'/);
  await state("install");
  assert.match(await page.getByText("Add to Chrome").getAttribute("href"), /^https:\/\/chromewebstore\.google\.com\/detail\/tasteref\/eledonkjkggoioohjinafjplenedpich$/);
  const device = { agents: [{ name: "Codex" }], usedBytes: 2400000, limitBytes: 1024 ** 3 };
  await change({ device, connected: false, lastCopyAt: null, shortcut: "Alt+C" });
  await state("setup");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "copy");
  await page.evaluate(() => window.__probe?.mark("header, main"));
  await page.keyboard.press("Enter");
  await page.getByText("Copied", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), prompt);
  assert.deepEqual(await page.evaluate(() => window.__probe?.moved().moved || []), []);
  await state("setup", "copied");
  await page.reload();
  await page.getByText("Copied", { exact: true }).waitFor();
  signedIn = true;
  if (width !== 1280) await change({});
  await state("practice"); // 1280 waits for the real two-second poll
  assert.equal(codes, 1);
  assert.deepEqual(await page.locator("kbd").allTextContents(), ["Alt", "C"]);
  assert.ok(await page.locator(".sample").evaluate(img => !img.closest('[data-tasteref="demo"]')));
  await page.locator(".sample").hover();
  await page.reload();
  await state("practice", "reload");
  await change({ lastCopyAt: Date.now() });
  await state("paste");
  if (width === 1280) {
    await page.clock.fastForward(14000);
    await page.locator('[data-state="done"]').waitFor();
  }
  await page.reload();
  await state("done");
  assert.equal(codes, 1);
  if (width === 1280) {
    await change({ device: null });
    await state("error", "vault-error");
    await change({ device, lastCopyAt: null, shortcut: "" });
    await page.getByText("Try again").click();
    await state("shortcut");
    await page.getByText("Copy shortcuts address").click();
    await state("address");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "chrome://extensions/shortcuts");
    await change({ shortcut: "⌥⇧C" });
    await page.getByText("Option", { exact: true }).waitFor();
    await state("practice", "mac");
    await change({ shortcut: "Ctrl+Shift+Y" });
    await page.getByText("Y", { exact: true }).waitFor();
    await change({ connected: false, fail: true });
    await state("error");
    await change({ fail: false, device: { ...device, agents: [] } });
    await page.getByText("Try again").click();
    await state("setup", "no-agent");
    await change({ device });
    await page.locator(".sample").waitFor();
    signedIn = false;
    await change({ connected: false, device: { ...device, agents: [] }, lastCopyAt: 12345 });
    await page.getByText("Sign in with Google without an agent").click();
    await state("practice", "without-agent");
    await page.evaluate(() => {
      localStorage.clear();
      navigator.clipboard.writeText = async () => { throw Error("Blocked"); };
    });
    signedIn = false;
    await change({ connected: false });
    await page.locator("#copy").click();
    await state("manual");
    assert.equal(await page.locator("textarea").inputValue(), prompt);
    await page.keyboard.press("Control+c");
    await page.getByText("Copied", { exact: true }).waitFor();
  }
  if (width === 390 || width === 1280) {
    await page.evaluate(() => localStorage.clear());
    if (width === 1280) {
      await page.addInitScript(() => {
        if (location.search === "?loading") window.chrome.runtime.sendMessage = () => new Promise(() => {});
      });
      await page.goto(url + "?loading");
      await state("loading");
      await page.goto(url);
    }
    await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "iPhone" }));
    await page.reload();
    await state("phone");
    assert.match(await page.locator("#view a").getAttribute("href"), /^mailto:.*welcome$/);
  }
  await page.close();
}

try {
  for (const [width, height] of [[1280, 800], [390, 844], [768, 1024], [1920, 1080]]) await run(width, height);
  assert.deepEqual(errors, []);
  console.log("ok   no console or page errors");
} finally {
  await browser.close();
  server.close();
}
