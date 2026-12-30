// From the repository root, with the dependencies in server/ installed:
// CHROMIUM=$(which chromium) node docs/store/render.mjs
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const server = createRequire(new URL("../../server/package.json", import.meta.url));
const { chromium } = server("playwright-core");
const sharp = server("sharp");
const here = import.meta.dirname;
const pages = here + "/../../server/pages";
const extension = here + "/../../extension";
// The store pictures use parts of the landing page before its redesign, so take it from that commit.
const old = mkdtempSync(tmpdir() + "/tasteref-landing-");
execFileSync("tar", ["x", "-C", old], {
  input: execFileSync("git", ["archive", "7a26657", "server/pages/landing"], { cwd: here + "/../..", maxBuffer: 1e9 }),
});
const landing = old + "/server/pages/landing";
const origin = "https://tasteref.henrikkvamme.no";

// Local sample data for the real vault page. Count and size come from the files.
const names = ["editorial-pink", "interior", "glass-blue"];
const items = await Promise.all(names.map(async name => {
  const thumb = "/assets/landing/ref-" + name + ".webp";
  const { width, height, size } = await sharp(await readFile(landing + thumb.slice(15))).metadata();
  return {
    id: name, thumb, width, height, size, kind: "image",
    pageUrl: "https://github.com/henrikkvamme/cosmos-copy/blob/main/server/pages" + thumb.slice(7),
    site: "github.com", savedAt: `2026-12-${26 - 3 * names.indexOf(name)}T12:00Z`,
  };
}));
const vault = {
  items, total: items.length, usedBytes: items.reduce((sum, item) => sum + item.size, 0),
  limitBytes: 1024 ** 3, // Default in server/src/limits.ts
};

// Intercept all requests. No running server, sign-in or installed extension needed.
async function local(route) {
  const { pathname } = new URL(route.request().url());
  if (pathname === "/account/api/vault") return route.fulfill({ json: vault });
  if (pathname === "/account/api/me") return route.fulfill({ json: {} });
  if (pathname === "/favicon.ico") return route.fulfill({ status: 204 });
  if (pathname.startsWith("/assets/landing/")) return route.fulfill({ path: landing + pathname.slice(15) });
  if (pathname.startsWith("/assets/")) return route.fulfill({ path: pages + pathname.slice(7) });
  const path = {
    "/": here + "/store.html",
    "/landing": landing + "/index.html",
    "/vault": pages + "/vault.html",
    "/welcome": pages + "/welcome.html",
    "/content.js": extension + "/content.js",
  }[pathname];
  return path ? route.fulfill({ path }) : route.abort();
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const name of ["01-copy", "02-paste", "03-vault", "04-connect", "promo"]) {
    const view = name.split("-").at(-1);
    const [width, height] = view === "promo" ? [440, 280] : [1280, 800];
    const page = await browser.newPage({ viewport: { width, height }, locale: "en-US", reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("requestfailed", r => errors.push(r.url()));
    await page.route("**/*", local);
    await page.addInitScript(() => {
      // Reply as a connected browser that has not set up its first agent yet.
      window.chrome.runtime = {
        sendMessage: async () => ({ connected: true, device: { agents: [] } }),
        onMessage: { addListener: fn => window.messageFromWorker = fn },
      };
    });
    await page.goto(origin + "/?" + view);
    await page.evaluate(() => window.ready);
    if (view === "copy") {
      const cursor = await page.locator(".cursor").boundingBox();
      await page.addScriptTag({ url: "/content.js" });
      await page.mouse.move(cursor.x + 16, cursor.y + 10);
      await page.evaluate(async () => {
        // Use the extension's target detection, preview, outline and success toast.
        const send = (type, options = {}, reply) => window.messageFromWorker({ type: "cosmos-copy:" + type, ...options }, {}, reply);
        const { copy, media } = await new Promise(resolve => send("target", {}, resolve));
        if (media.url !== document.querySelector(".focus img").src) throw Error("Wrong image under cursor");
        send("mark", { copy });
        send("toast", { copy, text: `Copied ${media.kind}.` });
        for (const animation of document.getAnimations()) {
          animation.pause();
          animation.currentTime = 100;
        }
      });
    }
    // Check text that can outgrow its container when the page or system fonts change.
    for (const frame of page.frames()) {
      const clipped = await frame.evaluate(() => {
        const elements = document.querySelectorAll("h1, .agent, .attachment, .say, .wall, .cursor, .ref, time, figcaption a, #view > *, #cosmos-copy-toast");
        return [...elements].filter(el => {
          const box = el.getBoundingClientRect();
          if (!box.width) return false;
          const parent = el.closest(".panel")?.getBoundingClientRect() ?? { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
          return box.left < parent.left || box.top < parent.top || box.right > parent.right || box.bottom > parent.bottom ||
            (el.clientWidth && el.scrollWidth > el.clientWidth + 1);
        }).map(el => el.tagName + "." + el.className);
      });
      assert.deepEqual(clipped, [], view + " clipped " + clipped);
    }
    assert.deepEqual(errors, []);
    const png = await page.screenshot();
    const info = await sharp(png).removeAlpha().png({ compressionLevel: 9 }).toFile(here + "/" + name + ".png");
    assert.deepEqual([info.width, info.height, info.channels], [width, height, 3]);
    console.log(name, info.width, info.height, "RGB");
    await page.close();
  }
} finally {
  await browser.close();
  rmSync(old, { recursive: true });
}
