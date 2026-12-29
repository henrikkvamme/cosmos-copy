// Tests of the routes of the browser extension on the built server: one-time codes, /device, /copy,
// /link and /unlink, an old extension on a migrated file, a vault without Cosmos over MCP, and the
// log. Run it after `npm run build`:  node scripts/smoke-device.mjs
// The video check needs ffmpeg.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { makeToken, startFakeCosmos } from "./fake-cosmos.mjs";
import { authorize, browser, check, freePort, INIT, main, newClient, newId, newKey, rpc, sha, startServer, tokensFor, tool, until } from "./lib.mjs";

const COSMOS_ID = "1711980257";
const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "tasteref-device-"));
const dataDir = join(root, "data");
await mkdir(dataDir, { mode: 0o700 });
const secrets = [];
const secret = (value) => (secrets.push(value), value);

// The site that people copy from.
const picture = (width, height, sigma = 40) => sharp({ create: { width, height, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma } } }).png().toBuffer();
const files = { "/a.png": await picture(300, 200), "/b.png": await picture(300, 200), "/c.png": await picture(300, 200), "/d.png": await picture(300, 200) };
const ffmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);
// Pinterest: a small version in the grid, and an original that not every picture has.
Object.assign(files, { "/474x/aa/one.jpg": await picture(47, 30), "/originals/aa/one.jpg": await picture(300, 190), "/236x/aa/two.jpg": await picture(23, 30), "/736x/aa/two.jpg": await picture(73, 95), "/474x/aa/three.jpg": await picture(47, 31) });
if (ffmpeg) {
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=1:size=640x360:rate=30", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p", join(root, "v.mp4")]);
  files["/v.mp4"] = await readFile(join(root, "v.mp4"));
}
let siteHits = 0;
const site = createServer((req, res) => {
  siteHits += 1;
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/wrong-type") return res.writeHead(200, { "content-type": "text/html" }).end(files["/a.png"]);
  if (path === "/page.png") return res.writeHead(200, { "content-type": "image/png" }).end("<!doctype html><script>alert(1)</script>");
  if (path === "/vector.svg") return res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
  if (path === "/inside") return res.writeHead(302, { location: "http://inside.example/a.png" }).end();
  if (!files[path]) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/octet-stream" }).end(files[path]);
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const fake = await startFakeCosmos();

// A file of version 2, with an old extension on it and no signed-in person.
const oldKey = secret(newKey());
const oldToken = secret(makeToken("henrikkvamme", 2 * 86400, 1));
const at = "2026-11-01T10:00:00.000Z";
await writeFile(
  join(dataDir, "links.json"),
  JSON.stringify({ version: 2, accounts: { [COSMOS_ID]: { username: "henrikkvamme", userId: COSMOS_ID, token: { token: oldToken, exp: Math.floor(Date.now() / 1000) + 2 * 86400 }, devices: [{ keyHash: sha(oldKey), name: "Old browser", linkedAt: at, lastSeen: at }], users: [] } } }),
  { mode: 0o600 },
);

const env = {
  COSMOS_GRAPHQL_URL: fake.url,
  COPY_TEST_HOSTS: JSON.stringify({ "site.example": ["93.184.216.34"], "inside.example": ["10.0.0.8"], "i.pinimg.com": ["93.184.216.35"] }),
  COPY_TEST_PORT: String(site.address().port),
};
let server = await startServer({ dataDir, port: await freePort(), env });
let { base } = server;
const call = async (method, path, { key, body, headers = {} } = {}) => {
  const res = await fetch(base + path, { method, headers: { ...(key ? { "x-device-key": key } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json = {};
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {}
  return { status: res.status, headers: res.headers, saved: res.headers.get("x-saved"), json, bytes };
};
const upload = async (key, meta, body, headers = {}) => {
  const res = await fetch(`${base}/vault/upload`, { method: "POST", headers: { "x-device-key": key, "x-meta": Buffer.from(JSON.stringify(meta)).toString("base64url"), ...headers }, body });
  return { status: res.status, json: await res.json() };
};
const code = async (person) => secret((await person.post("/account/api/device-code", {})).json.code);
const signUp = async (name) => {
  const person = browser(base);
  const res = await person.post("/api/auth/sign-up/email", { email: `${name}@example.com`, password: secret(newKey()), name });
  for (const value of person.jar.values()) secret(value);
  if (res.status !== 200) throw new Error(`sign-up: ${res.status}`);
  return person;
};
const copy = (key, path, more = {}) => call("POST", "/copy", { key, body: { id: newId(), kind: "image", url: `http://site.example${path}`, pageUrl: "https://shop.example/x", pageTitle: "Shop", save: true, ...more } });
const links = async () => JSON.parse(await readFile(join(dataDir, "links.json"), "utf8"));

await main(async () => {
  // ---- The routes of an unmodified old extension, on the migrated file ----
  {
    check("old extension: the file moved to version 3 and a copy is there", (await links()).version === 3 && (await readdir(dataDir)).includes("links.json.v2-copy"));
    const link = await call("POST", "/link", { body: { token: secret(makeToken("henrikkvamme", 3 * 86400, 2)), deviceKey: oldKey, deviceName: "Old browser" } });
    check("old extension: /link with the key in the body renews the token", link.status === 200 && link.json.username === "henrikkvamme" && link.json.tokenUpdated === true && link.json.deviceAdded === false && link.json.mcpPath === "/mcp/henrikkvamme", link.json);
    const saved = await upload(oldKey, { id: newId(), kind: "image", pageUrl: "https://a.example/" }, files["/d.png"], { "x-username": "henrikkvamme" });
    check("old extension: /vault/upload with x-username saves", saved.status === 200 && saved.json.ok, saved);
    check("old extension: a wrong x-username is refused", (await upload(oldKey, { id: newId(), kind: "image" }, files["/a.png"], { "x-username": "someone" })).status === 401);
    const url = `/mcp/henrikkvamme?key=${oldKey}`;
    check("old extension: the key URL works", (await rpc(base, undefined, INIT, url)).status === 200 && /Agent references/.test((await tool(base, undefined, "list_collections", {}, url)).text));
    const start = await call("POST", "/connect/start", { body: { deviceKey: oldKey } });
    secret(String(start.json.url).split("#")[1]);
    const state = await call("POST", "/connect/state", { body: { deviceKey: oldKey } });
    check("old extension: /connect/start and /connect/state work", start.status === 200 && start.json.username === "henrikkvamme" && state.json.connected === false, [start.json.username, state.json]);
    check("a key with no person: GET /device gives 401 not_connected", (await call("GET", "/device", { key: oldKey })).json.code === "not_connected");
    const fresh = await call("POST", "/link", { body: { token: secret(makeToken("henrikkvamme", 86400, 3)), deviceKey: secret(newKey()), deviceName: "Second" } });
    check("old extension: a new browser with a Cosmos login still gets in", fresh.status === 200 && fresh.json.deviceAdded === true, fresh.json);
  }

  // ---- A person with no Cosmos account ----
  const ada = await signUp("ada");
  const key = secret(newKey());
  const me = await ada.get("/account/api/me");
  const owner = Object.entries((await links()).accounts).find(([, account]) => account.users.length)?.[0];
  check("a new person has a vault at once, with no Cosmos", me.json.cosmos === null && me.json.references === 0 && me.json.limitBytes === 1024 ** 3 && /^p_[0-9a-f]{32}$/.test(owner), { me: me.json, owner });

  {
    check("a device code needs a session", (await browser(base).post("/account/api/device-code", {})).status === 401);
    check("a device code needs our origin", (await ada.post("/account/api/device-code", {}, { origin: "https://evil.example" })).status === 403);
    check("a GET gives no device code", (await ada.get("/account/api/device-code")).status === 405);
    const one = await code(ada);
    for (const origin of ["https://evil.example", base, "null"]) {
      const res = await call("POST", "/device", { key, body: { code: one }, headers: { origin } });
      check(`POST /device from a web page (${origin === base ? "our own" : origin}) is refused`, res.status === 403 && res.json.code === "wrong_origin" && !res.headers.get("access-control-allow-origin"), res.json);
    }
    const preflight = await fetch(`${base}/device`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-device-key" } });
    check("  and its CORS question gets no yes", preflight.status === 405 && !preflight.headers.get("access-control-allow-origin"));
    check("POST /device without a good key gives 400", (await call("POST", "/device", { key: "short", body: { code: one } })).status === 400);
    const wrong = await call("POST", "/device", { key, body: { code: newKey(), name: "Brave" } });
    check("a wrong code gives 410 code_expired", wrong.status === 410 && wrong.json.code === "code_expired" && Boolean(wrong.json.error), wrong.json);
    const connected = await call("POST", "/device", { key, body: { code: one, name: "Brave on Mac" }, headers: { origin: "chrome-extension://gdkbjkepnfmnonhgfjmklmmnboiamdad" } });
    check("a code connects the extension, and the answer is the state", connected.status === 200 && connected.json.ok === true && connected.json.email === "ada@example.com" && connected.json.cosmos === null && Array.isArray(connected.json.agents) && connected.json.usedBytes === 0 && connected.json.limitBytes === 1024 ** 3 && connected.json.references === 0, connected.json);
    check("  a repeat from the same browser is fine", (await call("POST", "/device", { key, body: { code: one, name: "Brave on Mac" } })).status === 200);
    const thief = await call("POST", "/device", { key: secret(newKey()), body: { code: one } });
    check("  another browser cannot use the code again", thief.status === 410, thief.json);
    const state = await call("GET", "/device", { key });
    check("GET /device gives the same state", state.status === 200 && JSON.stringify(Object.keys(state.json).sort()) === JSON.stringify(["agents", "cosmos", "email", "limitBytes", "ok", "references", "usedBytes"]), state.json);
    check("GET /device from a web page is refused", (await call("GET", "/device", { key, headers: { origin: "https://evil.example" } })).status === 403);
    check("GET /device with an unknown key gives 401 not_connected", (await call("GET", "/device", { key: newKey() })).json.code === "not_connected");
    check("the account page lists the browser", (await ada.get("/account/api/me")).json.devices?.[0]?.name === "Brave on Mac");
  }

  // ---- POST /copy ----
  {
    const first = await copy(key, "/a.png");
    check("copy: the answer is the original, byte for byte, and it is saved", first.status === 200 && first.bytes.equals(files["/a.png"]) && first.saved === "1" && first.headers.get("content-type") === "image/png", { status: first.status, saved: first.saved, json: first.json });
    check("copy: the browser may not keep it or run it", first.headers.get("cache-control") === "no-store" && first.headers.get("x-content-type-options") === "nosniff" && /sandbox/.test(first.headers.get("content-security-policy")));
    const list = (await ada.get("/account/api/vault")).json;
    check("copy: the vault holds a smaller copy with its page", list.total === 1 && list.items[0].mime === "image/webp" && list.items[0].pageUrl === "https://shop.example/x" && list.usedBytes < files["/a.png"].length, list);
    check("copy: the same picture again says existed", (await copy(key, "/a.png")).saved === "existed" && (await ada.get("/account/api/vault")).json.total === 1);
    const id = newId();
    await copy(key, "/b.png", { id });
    const repeat = await copy(key, "/b.png", { id });
    check("copy: a repeat with the same id is fine", repeat.status === 200 && repeat.saved === "existed", repeat.json);
    const used = await copy(key, "/c.png", { id });
    check("copy: an id of another picture gives 409 id_used", used.status === 409 && used.json.code === "id_used", used.json);
    const unsaved = await copy(key, "/c.png", { save: false });
    check("copy: save false gives the bytes and stores nothing", unsaved.status === 200 && unsaved.saved === "0" && unsaved.bytes.equals(files["/c.png"]) && (await ada.get("/account/api/vault")).json.total === 2);
    const pin = async (path) => (await copy(key, path, { save: false, url: `http://i.pinimg.com${path}` })).bytes;
    check("copy: a small picture of Pinterest gives the original", (await pin("/474x/aa/one.jpg")).equals(files["/originals/aa/one.jpg"]));
    check("copy: with no original, the 736 px version, else the picture itself", (await pin("/236x/aa/two.jpg")).equals(files["/736x/aa/two.jpg"]) && (await pin("/474x/aa/three.jpg")).equals(files["/474x/aa/three.jpg"]));
    const typed = await copy(key, "/wrong-type", { save: false });
    check("copy: the type comes from the bytes, not from the header of the site", typed.status === 200 && typed.headers.get("content-type") === "image/png", typed.json);
    for (const [name, path] of [["HTML with an image type", "/page.png"], ["an SVG", "/vector.svg"], ["a missing file", "/nothing.png"], ["a redirect to a private address", "/inside"]]) {
      const res = await copy(key, path);
      check(`copy: ${name} gives 422 fetch_failed`, res.status === 422 && res.json.code === "fetch_failed", res.json);
    }
    const hits = siteHits;
    for (const url of ["http://inside.example/a.png", "http://127.0.0.1/a.png", "http://169.254.169.254/latest", `${base}/health`, "file:///etc/passwd", "http://nowhere.example/a.png"]) {
      const res = await call("POST", "/copy", { key, body: { id: newId(), kind: "image", url } });
      check(`copy: ${url.replace(base, "the server itself")} gives 422, with no request`, res.status === 422 && res.json.code === "fetch_failed" && siteHits === hits, res.json);
    }
    check("copy: a key that is not connected gives 401", (await copy(newKey(), "/a.png")).json.code === "not_connected");
    check("copy: from a web page gives 403", (await call("POST", "/copy", { key, body: {}, headers: { origin: "https://evil.example" } })).json.code === "wrong_origin");
    check("copy: a GET gives 405", (await call("GET", "/copy", { key })).status === 405);
    check("copy: a bad id gives 400", (await copy(key, "/a.png", { id: "../../x" })).json.code === "bad_request");
    check("copy: no url gives 400", (await call("POST", "/copy", { key, body: { id: newId(), kind: "image" } })).status === 400);
    if (ffmpeg) {
      const video = await copy(key, "/v.mp4", { kind: "video" });
      const frame = await sharp(video.bytes).metadata().catch(() => ({}));
      check("copy: a video gives a JPEG still image and is saved", video.status === 200 && video.saved === "1" && video.headers.get("content-type") === "image/jpeg" && frame.format === "jpeg" && frame.width === 640, { json: video.json, frame });
      const after = await until(async () => (await ada.get("/account/api/vault")).json, (value) => value.items[0].kind === "video", 5000);
      const media = await fetch(base + after.items[0].file, { headers: { range: "bytes=0-99" } });
      check("  and it plays from the vault", media.status === 206 && (await media.arrayBuffer()).byteLength === 100 && media.headers.get("content-type") === "video/mp4");
    } else console.log("skip the video copy: ffmpeg is not installed");
    // The compression jobs keep a file there while they run.
    const left = await until(() => readdir(join(dataDir, "vault", ".tmp")), (files) => files.length === 0, 20_000);
    check("copy: no temporary file stays", left.length === 0, left);
  }
  {
    const saved = await upload(key, { id: newId(), kind: "image", pageUrl: "https://a.example/" }, files["/d.png"]);
    check("upload: works without x-username", saved.status === 200 && saved.json.existed === false, saved);
    check("upload: from a web page gives 403", (await upload(key, { id: newId(), kind: "image" }, files["/d.png"], { origin: "https://evil.example" })).status === 403);
    check("upload: a key of a person is not good with the name of someone else", (await upload(key, { id: newId(), kind: "image" }, files["/d.png"], { "x-username": "henrikkvamme" })).status === 401);
  }

  // ---- MCP for a person with no Cosmos ----
  const clientId = await newClient(ada, "Claude Code");
  let token;
  {
    const step = await authorize(ada, base, clientId);
    const consent = await ada.post("/api/auth/oauth2/consent", { accept: true, oauth_query: step.query });
    const tokens = await tokensFor(base, clientId, consent.json.url, step.verifier);
    token = secret(tokens.access_token);
    secret(tokens.refresh_token);
    const before = (await call("GET", "/device", { key })).json.agents;
    check("agents: an allowed agent that has not called yet has lastSeen null", before.length === 1 && before[0].name === "Claude Code" && before[0].lastSeen === null, before);
    const init = await rpc(base, token, INIT);
    const after = (await call("GET", "/device", { key })).json.agents;
    check("agents: after its first call it has the time", init.status === 200 && Math.abs(Date.parse(after[0].lastSeen) - Date.now()) < 5000, after);
    const { instructions } = init.json.result;
    check("MCP: the instructions name no missing link", /reference vault of the user/.test(instructions) && !/link/i.test(instructions.split("\n")[0]), instructions.slice(0, 300));
    const listed = await tool(base, token, "list_references");
    check("MCP: the saved references are there, with no Cosmos", !listed.isError && /Shop/.test(listed.text), listed.text.slice(0, 300));
    const sheet = await tool(base, token, "contact_sheet", { source: "vault" });
    check("MCP: contact_sheet works with no Cosmos", !sheet.isError && sheet.images > 0, sheet.text.slice(0, 300));
    const found = await tool(base, token, "search_references", { query: "shop" });
    check("MCP: search_references works with no Cosmos", !found.isError, found.text.slice(0, 300));
    for (const [name, args] of [["list_collections", {}], ["save_reference", { id: "900001", collection: "x" }]]) {
      const answer = await tool(base, token, name, args);
      check(`MCP: ${name} says how to connect Cosmos`, answer.isError && /Connect Cosmos/.test(answer.text), answer.text.slice(0, 300));
    }
    const eve = await signUp("eve");
    const theirs = secret(newKey());
    await call("POST", "/device", { key: theirs, body: { code: await code(eve), name: "Eve" } });
    const eveClient = await newClient(eve, "Codex");
    const eveStep = await authorize(eve, base, eveClient);
    const eveTokens = await tokensFor(base, eveClient, (await eve.post("/api/auth/oauth2/consent", { accept: true, oauth_query: eveStep.query })).json.url, eveStep.verifier);
    secret(eveTokens.access_token);
    secret(eveTokens.refresh_token);
    const empty = await tool(base, eveTokens.access_token, "list_references");
    check("MCP: an empty vault says how to fill it", /vault is empty/i.test(empty.text) && !/Shop/.test(empty.text), empty.text.slice(0, 300));
    const state = (await call("GET", "/device", { key: theirs })).json;
    check("another person sees none of the agents and references", state.references === 0 && state.agents.length === 1 && state.agents[0].name === "Codex", state);

    // Eve's browser already has a vault with data, and Ada's page wants to connect it.
    await copy(theirs, "/c.png");
    const moved = await call("POST", "/device", { key: theirs, body: { code: await code(ada), name: "Eve" } });
    const eveAfter = (await eve.get("/account/api/vault")).json;
    check("two people meet: only the browser moves, both keep their vaults", moved.status === 200 && moved.json.email === "ada@example.com" && eveAfter.total === 1 && moved.json.references === (await ada.get("/account/api/vault")).json.total, { moved: moved.json, eve: eveAfter.total });
  }

  // ---- Cosmos on a connected browser ----
  {
    const cosmosToken = secret(makeToken("henrikkvamme", 86400, 7));
    const unknown = await call("POST", "/link", { key: secret(newKey()), body: { token: cosmosToken, deviceName: "x" } });
    check("new extension: /link with a key that is not connected gives 401 and opens no account", unknown.status === 401 && unknown.json.code === "not_connected", unknown.json);
    check("/link from a web page gives 403", (await call("POST", "/link", { body: { token: cosmosToken, deviceKey: key }, headers: { origin: "https://evil.example" } })).status === 403);
    check("/unlink from a web page gives 403", (await call("POST", "/unlink", { body: { deviceKey: key }, headers: { origin: "https://evil.example" } })).status === 403);
    const before = (await call("GET", "/device", { key })).json;
    const linked = await call("POST", "/link", { key, body: { token: cosmosToken, deviceName: "Brave on Mac" } });
    const after = (await call("GET", "/device", { key })).json;
    check("/link with a connected key adds Cosmos to the vault of the person", linked.status === 200 && after.cosmos === "henrikkvamme" && after.references === before.references && after.email === "ada@example.com", { linked: linked.json, after });
    check("  and the old account of that Cosmos login keeps its browsers and vault", (await rpc(base, undefined, INIT, `/mcp/henrikkvamme?key=${oldKey}`)).status === 200 && (await links()).accounts[COSMOS_ID].devices.length === 2);
    check("  and the Cosmos tools work", /Agent references/.test((await tool(base, token, "list_collections")).text));
    const met = await call("POST", "/device", { key: oldKey, body: { code: await code(ada), name: "Old browser" } });
    check("the old browser with its own vault and a person with a vault: 409, nothing changes", met.status === 409 && met.json.code === "other_vault" && (await links()).accounts[COSMOS_ID].devices.length === 2, met.json);

    const gus = await signUp("gus");
    const joined = await call("POST", "/device", { key: oldKey, body: { code: await code(gus), name: "Old browser" } });
    check("a new person with an empty vault gets the vault of their old browser", joined.status === 200 && joined.json.email === "gus@example.com" && joined.json.references === 1 && joined.json.cosmos === "henrikkvamme" && (await links()).accounts[COSMOS_ID].users.length === 1, joined.json);
    check("  and the old key URL still works", (await rpc(base, undefined, INIT, `/mcp/henrikkvamme?key=${oldKey}`)).status === 200);
  }

  // ---- /unlink ----
  {
    const removed = await call("POST", "/unlink", { key, body: { deviceKey: key } });
    const state = await call("GET", "/device", { key });
    check("/unlink ends the key at once, on every route", removed.json.removed === true && state.status === 401 && (await copy(key, "/a.png")).status === 401 && (await upload(key, { id: newId(), kind: "image" }, files["/a.png"])).status === 401, state.json);
    check("  and the vault stays", (await ada.get("/account/api/vault")).json.total >= 3);
    const back = await call("POST", "/device", { key, body: { code: await code(ada), name: "Brave on Mac" } });
    check("  a new code connects the browser again", back.status === 200 && back.json.references >= 3, back.json);
  }

  // ---- A full vault, a low disk and a restart ----
  let logs = server.logs();
  await server.stop();
  const total = (await links()).accounts;
  const adaOwner = Object.values(total).find((account) => account.owner === owner);
  check("the file on disk holds hashes of the keys only", adaOwner.devices.some((device) => device.keyHash === sha(key)) && !JSON.stringify(total).includes(key));
  server = await startServer({ dataDir, port: await freePort(), env: { ...env, VAULT_LIMIT_OVERRIDES: `${owner}=1` } });
  base = server.base;
  {
    const state = (await call("GET", "/device", { key })).json;
    check("after a restart the browser is still connected, with the agents and their time", state.ok === true && Boolean(state.agents.find((agent) => agent.name === "Claude Code")?.lastSeen), state);
    check("VAULT_LIMIT_OVERRIDES sets the limit of this person", state.limitBytes === 1024 ** 2, state);
    if (state.usedBytes < state.limitBytes) {
      for (let index = 0; index < 12; index++) {
        const res = await upload(key, { id: newId(), kind: "image" }, await picture(1000, 1000, 60));
        if (res.status !== 200) break;
      }
    }
    files["/new.png"] = await picture(1000, 1000, 60);
    const full = await upload(key, { id: newId(), kind: "image" }, files["/new.png"]);
    check("a full vault: /vault/upload gives 507 vault_full", full.status === 507 && full.json.code === "vault_full", full);
    const copied = await copy(key, "/new.png");
    check("a full vault: /copy still gives the bytes, with x-saved: full", copied.status === 200 && copied.saved === "full" && copied.bytes.equals(files["/new.png"]), { saved: copied.saved, json: copied.json });
  }
  logs += server.logs();
  await server.stop();
  server = await startServer({ dataDir, port: await freePort(), env: { ...env, VAULT_MIN_FREE_GB: "100000000" } });
  base = server.base;
  {
    const copied = await copy(key, "/new.png");
    check("a low disk: /copy still gives the bytes, with x-saved: 0", copied.status === 200 && copied.saved === "0" && copied.bytes.equals(files["/new.png"]), { saved: copied.saved, json: copied.json });
    const saved = await upload(key, { id: newId(), kind: "image" }, files["/new.png"]);
    check("a low disk: /vault/upload gives 507 server_full", saved.status === 507 && saved.json.code === "server_full" && /server/i.test(saved.json.error), saved);
    check("  one log line says it", server.logs().split("\n").filter((line) => line.includes("vault_disk_low")).length === 1);
  }
  logs += server.logs();
  await server.stop();

  // ---- The log ----
  const leaked = secrets.filter((value) => value && value.length > 15 && logs.includes(value)).length;
  check(`the log holds none of the ${secrets.length} keys, codes, tokens, tickets and cookies`, secrets.length > 25 && leaked === 0, `${leaked} leaked`);
  check("the log holds no address or page of a copy, and no email", !/site\.example|shop\.example|@example\.com|t\d{15}/.test(logs), logs.split("\n").find((line) => /site\.example|shop\.example|@example\.com|t\d{15}/.test(line)));
  check("the log has no error", !/"level":"error"/.test(logs.replace(/.*vault_disk_low.*\n/g, "")), logs.split("\n").filter((line) => line.includes('"level":"error"')).slice(0, 3));
  site.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
}, () => console.log(server.logs().split("\n").filter((line) => line.includes("error")).slice(-10).join("\n")));
