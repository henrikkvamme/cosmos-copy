// The whole way of a new person, with the real extension, the real server and the real pages:
// install, /welcome, the agent's sign-in, the first copy, and the agent that reads it.
// Only two things are fake: Google (the email sign-in of AUTH_TEST_LOGIN) and the agent.
//
//   (cd server && npm run build)
//   nix shell nixpkgs#xvfb nixpkgs#openbox nixpkgs#xclip nixpkgs#xdotool nixpkgs#ffmpeg-headless \
//     -c node scripts/extension-test/whole.mjs
//
// OUT=<folder> keeps a screenshot of each step.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttp, request } from "node:http";
import { createServer as createHttps } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browser as cookies, freePort, INIT, newClient, rpc, startServer, tokensFor, tool } from "../../server/scripts/lib.mjs";
import { Browser, EXTENSION_ID, sleep, until } from "./browser.mjs";

const SITE = "https://tasteref.henrikkvamme.no";
const EXTENSION = fileURLToPath(new URL("../../extension", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "tasteref-whole-"));
const out = process.env.OUT;
if (out) await mkdir(out, { recursive: true });
const file = (name) => join(work, name);
execFileSync("magick", ["-size", "3000x2000", "plasma:red-blue", "-depth", "8", file("one.png")]);
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=test", "-keyout", file("key.pem"), "-out", file("cert.pem")], { stdio: "ignore" });
const picture = await readFile(file("one.png"));

let base;
let callback; // the address that the agent got
/** Our host name in front of the real server, which runs on a loopback address. */
async function front(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = Buffer.concat(chunks);
  let path = req.url;
  let back;
  if (path === "/api/auth/sign-in/social") {
    const { callbackURL, oauth_query } = JSON.parse(body);
    back = callbackURL;
    path = "/api/auth/sign-up/email";
    body = Buffer.from(JSON.stringify({ email: "ada@example.com", password: "only-for-this-test-run", name: "Ada", oauth_query }));
  }
  const headers = { ...req.headers, host: new URL(base).host, "content-length": body.length };
  if (headers.origin === SITE) headers.origin = base;
  delete headers["accept-encoding"];
  const inner = request(base + path, { method: req.method, headers }, async (answer) => {
    const parts = [];
    for await (const part of answer) parts.push(part);
    let data = Buffer.concat(parts);
    const own = { ...answer.headers };
    if (own.location) own.location = own.location.replace(base, SITE);
    if (own["content-type"]?.includes("json")) {
      if (back) data = Buffer.from(JSON.stringify({ url: SITE + back, ...JSON.parse(data) }));
      data = Buffer.from(data.toString().replaceAll(base, SITE));
    }
    delete own["transfer-encoding"];
    res.writeHead(answer.statusCode, { ...own, "content-length": data.length }).end(req.method === "HEAD" ? undefined : data);
  });
  inner.on("error", () => res.destroy());
  inner.end(body);
}
function web(req, res) {
  if (req.headers.host?.startsWith("tasteref.")) return void front(req, res).catch(() => res.destroy());
  if (req.url.startsWith("/callback")) {
    callback = `http://127.0.0.1:9911${req.url}`;
    return res.writeHead(200, { "content-type": "text/html" }).end("<title>Agent</title>You can close this page.");
  }
  if (req.url === "/one.png") return res.writeHead(200, { "content-type": "image/png" }).end(picture);
  res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><title>Some site</title><body style="margin:0"><img id="one" alt="Plasma" src="http://images.test/one.png" style="width:600px;height:400px">');
}
const tls = { key: await readFile(file("key.pem")), cert: await readFile(file("cert.pem")) };
const servers = [createHttps(tls, web), createHttp(web), createHttp(web)];
await Promise.all(servers.map((server, i) => new Promise((resolve, reject) => server.on("error", reject).listen(i === 2 ? 9911 : 0, "127.0.0.1", resolve))));
const ports = { https: servers[0].address().port, http: servers[1].address().port };

let failed = false;
let step = "start";
const ok = (text) => console.log(`ok   ${(step = text)}`);
let server, chrome;
try {
  server = await startServer({ dataDir: file("data"), port: await freePort(), env: { COPY_TEST_HOSTS: JSON.stringify({ "images.test": ["93.184.216.34"] }), COPY_TEST_PORT: String(ports.http) } });
  base = server.base;
  chrome = await Browser.start({ extension: EXTENSION, ports });
  const shot = async (name) => out && (await sleep(400), await chrome.screenshot(join(out, `${name}.png`)));
  const state = (page, name) => until(`/welcome shows ${name}`, () => page.run(`document.querySelector("main")?.dataset.state === "${name}"`).catch(() => false), 15_000);
  const click = async (page, selector) => {
    await chrome.hover(page, selector);
    await chrome.x("xdotool", "click", "1");
  };

  const welcome = await chrome.attach((t) => t.type === "page" && t.url === `${SITE}/welcome`);
  ok("the install opens /welcome");
  await chrome.prepare();
  await welcome.send("Page.bringToFront");
  await state(welcome, "setup");
  await sleep(500);
  await click(welcome, "#copy");
  await until("the setup text", async () => String(await chrome.x("xclip", "-selection", "clipboard", "-o").catch(() => "")).includes("Set up TasteRef"));
  await shot("1-setup");
  ok("one click copies the setup prompt");

  const clientId = await newClient(cookies(base), "Claude Code");
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:9911/callback", state: "s1", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "openid profile email offline_access", resource: `${base}/mcp` });
  const login = await chrome.open(`${SITE}/api/auth/oauth2/authorize?${query}`);
  await until("the sign-in button", () => login.run(`document.querySelector("button.primary")?.textContent === "Continue with Google and allow Claude Code"`));
  await shot("2-allow");
  await click(login, "button.primary");
  await until("the agent gets its answer", () => callback, 15_000);
  const token = (await tokensFor(base, clientId, callback, verifier)).access_token;
  assert.equal((await rpc(base, token, INIT)).status, 200);
  ok("one click signs in and allows the agent");
  const account = await chrome.worker(`chrome.storage.local.get("account").then((s) => s.account?.email)`);
  assert.equal(account, "ada@example.com");
  ok("the same click connected the extension, before the way back to the agent");

  login.close();
  await welcome.send("Page.bringToFront");
  await state(welcome, "practice");
  await until("the sample picture", () => welcome.run(`document.querySelector(".sample")?.naturalWidth > 0`));
  await shot("3-practice");
  const copy = async (page, selector) => {
    await chrome.clearClipboard();
    await chrome.hover(page, selector);
    await chrome.key("alt+c");
    return { width: (await chrome.clipboard()).png.readUInt32BE(16) };
  };
  const first = await copy(welcome, ".sample");
  await state(welcome, "paste");
  await shot("4-paste");
  ok(`the sample picture is on the clipboard (${first.width} px wide)`);
  /** The agent finds the newest copy, notes it and reads it. */
  const inVault = async (known = []) => {
    let sheet;
    const id = await until("the copy in the list of the agent", async () => {
      sheet = await tool(base, token, "contact_sheet", { source: "copied" });
      const newest = /^1\. \[(t\d{15})\]/m.exec(sheet.text)?.[1];
      return !known.includes(newest) && newest;
    }).catch((error) => {
      throw new Error(`${error.message}: ${sheet?.text}`);
    });
    assert.equal(sheet.images, 1);
    const noted = await tool(base, token, "note_references", { task: "Test", pasted: [id] });
    assert(!noted.isError, noted.text);
    const answer = await tool(base, token, "get_reference", { id });
    assert(!answer.isError && answer.images > 0, answer.text);
    return id;
  };
  const firstId = await inVault();
  ok("the agent finds it among the last copies and reads it from the vault");

  const page = await chrome.open("http://plain.test/");
  const second = await copy(page, "#one");
  assert.equal(second.width, 2576, "the original through our server, not the pixels of the screen");
  await inVault([firstId]);
  const { usedBytes, references } = await chrome.worker(`chrome.storage.local.get("device").then((s) => fetch("${SITE}/device", { headers: { "x-device-key": s.device.key } })).then((r) => r.json())`);
  assert.equal(references, 2);
  assert(usedBytes < picture.length / 4, `${usedBytes} bytes stored, the picture alone has ${picture.length}`);
  ok(`a picture of another site: the original on the clipboard, a small version in the vault (${picture.length} -> ${usedBytes} bytes, both pictures)`);

  page.close();
  await welcome.send("Page.bringToFront");
  await state(welcome, "done");
  await shot("5-done");
  ok("/welcome is done");
  assert(!/error|exception/i.test(server.logs().split("\n").filter((line) => !line.includes('"status":4')).join("\n")), server.logs().slice(-3000));
  ok("no error in the server log");
} catch (error) {
  failed = true;
  console.log(`FAIL after "${step}": ${error.stack}`);
  if (chrome) await chrome.screenshot(join(out ?? tmpdir(), "whole-failed.png")).catch(() => {});
  if (server) console.log(server.logs().split("\n").slice(-15).join("\n"));
} finally {
  await chrome?.stop();
  await server?.stop();
  for (const s of servers) s.close(), s.closeAllConnections();
  await rm(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
