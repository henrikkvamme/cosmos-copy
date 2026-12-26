// Smoke test for sign-in. Run it after `npm run build`:  node scripts/smoke-auth.mjs
//
// It starts a fake Cosmos and the built server with AUTH_TEST_LOGIN=1 (sign-in with email and
// password, on loopback only) on a data directory in the old format (links.json version 1, pick
// data under the username). It checks the move to version 3, the OAuth flow of an MCP client, the
// link of an old extension's Cosmos account to a signed-in user, and what is deleted when.
// scripts/smoke-device.mjs has the flow of the new extension.

import sharp from "sharp";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeToken, startFakeCosmos } from "./fake-cosmos.mjs";
import { freePort } from "./lib.mjs";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const COSMOS_ID = "1711980257";
const REDIRECT = "http://127.0.0.1:9911/callback";

let failures = 0;
let passes = 0;
function check(name, condition, detail) {
  if (condition) {
    passes += 1;
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail !== undefined ? `\n     ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 800)}` : ""}`);
  }
}

const secrets = [];
function secret(value) {
  secrets.push(value);
  return value;
}
const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const exists = (path) => stat(path).then(() => true, () => false);

const fake = await startFakeCosmos();
const dataDir = await mkdtemp(join(tmpdir(), "cosmos-mcp-auth-"));
const port = await freePort();
const base = `http://localhost:${port}`;
let child;
let output = "";

async function startServer() {
  child = spawn(process.execPath, ["dist/index.js"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      DATA_DIR: dataDir,
      PUBLIC_URL: base,
      AUTH_TEST_LOGIN: "1",
      BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
      COSMOS_GRAPHQL_URL: fake.url,
      TRUST_PROXY: "0",
      CONNECT_RATE_LIMIT: "200",
      VAULT_MIN_FREE_GB: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start:\n${output}`);
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

/** A browser of one person: it keeps the cookies. */
function browser() {
  let cookie = "";
  const keep = (lines) => {
    for (const line of lines) {
      const [pair] = line.split(";");
      const name = pair.split("=")[0];
      cookie = cookie.split("; ").filter((part) => part && !part.startsWith(`${name}=`)).concat(pair).join("; ");
    }
  };
  return {
    async post(path, body, headers = {}) {
      const res = await fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: base, cookie, ...headers }, body: JSON.stringify(body) });
      keep(res.headers.getSetCookie());
      const text = await res.text();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, json };
    },
    /** A page navigation. fetch cannot set Sec-Fetch-Mode, and the authorize endpoint redirects only for a navigation. */
    get(path) {
      return new Promise((resolve, reject) => {
        httpRequest(new URL(path, base), { headers: { cookie, accept: "text/html", "sec-fetch-mode": "navigate" } }, (res) => {
          keep(res.headers["set-cookie"] ?? []);
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => {
            let json = {};
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, location: res.headers.location ?? null, json, text });
          });
        })
          .on("error", reject)
          .end();
      });
    },
  };
}

async function rpc(token, body, path = "/mcp") {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text.startsWith("event:") || text.startsWith("data:") ? text.split("\n").find((line) => line.startsWith("data:")).slice(5) : text);
  } catch {}
  return { status: res.status, json, challenge: res.headers.get("www-authenticate") };
}
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } };
const callTool = (name, args = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

/** Signs a new person up and takes an MCP client through the OAuth flow. */
async function signInClient(email) {
  const page = browser();
  const reg = await page.post("/api/auth/oauth2/register", { client_name: "Smoke client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  const clientId = reg.json.client_id;
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "openid profile email offline_access",
    resource: `${base}/mcp`,
  });
  const authorize = await page.get(`/api/auth/oauth2/authorize?${query}`);
  const loginUrl = new URL(authorize.location ?? "/", base);
  const signUp = await page.post("/api/auth/sign-up/email", { email, password: secret(randomBytes(12).toString("base64url")), name: "Ada Test", oauth_query: loginUrl.search.slice(1) });
  const consentUrl = new URL(signUp.json.url ?? "/", base);
  const consent = await page.post("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) });
  const callback = new URL(consent.json.url ?? "http://none");
  const code = secret(callback.searchParams.get("code") ?? "no-code");
  const tokenRes = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
  });
  const tokens = await tokenRes.json();
  if (tokens.access_token) secret(tokens.access_token);
  if (tokens.refresh_token) secret(tokens.refresh_token);
  return { page, clientId, loginPath: loginUrl.pathname, consentPath: consentUrl.pathname, callback, tokens, tokenStatus: tokenRes.status };
}

const readStore = async () => JSON.parse(await readFile(join(dataDir, "links.json"), "utf8"));
const historyFile = (owner) => join(dataDir, "history", `${owner}.json`);
const imageDir = (owner) => join(dataDir, "history-images", owner);

try {
  // The data of the server before sign-in existed: one account under its username.
  const keyA = secret(randomBytes(32).toString("base64url"));
  const cosmosToken = secret(makeToken("henrikkvamme", 2 * 86400, 1));
  const tokenExp = JSON.parse(Buffer.from(cosmosToken.split(".")[1], "base64url").toString("utf8")).exp;
  const oldHistory = JSON.stringify({ version: 1, entries: [{ task: "old task", at: "2026-11-01T10:00:00.000Z", picked: [{ id: "900001", thumb: "https://cdn.cosmos.so/x" }], passed: [] }] });
  await writeFile(
    join(dataDir, "links.json"),
    JSON.stringify({
      version: 1,
      accounts: { henrikkvamme: { username: "henrikkvamme", userId: COSMOS_ID, token: { token: cosmosToken, exp: tokenExp }, devices: [{ keyHash: sha(keyA), name: "Old browser", linkedAt: "2026-11-01T10:00:00.000Z", lastSeen: "2026-11-01T10:00:00.000Z" }] } },
    }),
    { mode: 0o600 },
  );
  await mkdir(join(dataDir, "history"), { recursive: true });
  await writeFile(historyFile("henrikkvamme"), oldHistory, { mode: 0o600 });
  await mkdir(imageDir("henrikkvamme"), { recursive: true });
  await writeFile(join(imageDir("henrikkvamme"), "old.jpg"), "image");

  await startServer();

  // Version 1 to version 3.
  {
    const stored = await readStore();
    const account = stored.accounts[COSMOS_ID];
    check("migration: links.json is version 3, and the old account keeps the Cosmos user id as its owner id", stored.version === 3 && account?.owner === COSMOS_ID && account.cosmos?.id === COSMOS_ID && account.cosmos.username === "henrikkvamme" && !stored.accounts.henrikkvamme, Object.keys(stored.accounts));
    check("migration: the device and the token are kept, no user is linked", account?.devices.length === 1 && account.token?.exp === tokenExp && Array.isArray(account.users) && account.users.length === 0, account && { devices: account.devices.length, users: account.users });
    check("migration: the username map is gone after the move", stored.legacy === undefined, stored.legacy);
    check("migration: links.json keeps mode 600", ((await stat(join(dataDir, "links.json"))).mode & 0o777) === 0o600);
    check("migration: the history file moved to the user id", (await exists(historyFile(COSMOS_ID))) && !(await exists(historyFile("henrikkvamme"))) && (await readFile(historyFile(COSMOS_ID), "utf8")) === oldHistory);
    check("migration: the history images moved to the user id", (await exists(join(imageDir(COSMOS_ID), "old.jpg"))) && !(await exists(imageDir("henrikkvamme"))));
    const keyPath = `/mcp/henrikkvamme?key=${encodeURIComponent(keyA)}`;
    check("migration: the old key URL still works", (await rpc(undefined, INIT, keyPath)).status === 200);
    const history = await rpc(undefined, callTool("contact_sheet", { source: "history" }), keyPath);
    check("migration: the key URL reads the moved history", JSON.stringify(history.json).includes("old task"), history.json);
  }

  // What an MCP client finds before sign-in.
  {
    const none = await rpc(undefined, INIT);
    check("/mcp with no token gives 401 and names the resource metadata", none.status === 401 && String(none.challenge).includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`), { status: none.status, challenge: none.challenge });
    const bad = await rpc("not-a-token", INIT);
    check("/mcp with a bad token gives 401", bad.status === 401, bad.status);
    const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    check("resource metadata names the resource and the issuer", resource.resource === `${base}/mcp` && resource.authorization_servers?.[0] === `${base}/api/auth`, resource);
    const server = await (await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`)).json();
    check(
      "server metadata: PKCE S256 and client id metadata documents",
      server.issuer === `${base}/api/auth` && server.code_challenge_methods_supported?.includes("S256") && server.client_id_metadata_document_supported === true,
      { issuer: server.issuer, pkce: server.code_challenge_methods_supported, cimd: server.client_id_metadata_document_supported },
    );
    check("/mcp GET gives 405", (await fetch(`${base}/mcp`)).status === 405);
  }

  // The pages.
  for (const path of ["/login", "/consent", "/account", "/connect", "/privacy"]) {
    const res = await fetch(base + path);
    const csp = res.headers.get("content-security-policy") ?? "";
    check(`page ${path}: 200 with a strict content security policy`, res.status === 200 && csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'") && res.headers.get("cache-control") === "no-store", { status: res.status, csp });
  }

  // The OAuth flow of an MCP client, for a person with no linked Cosmos account.
  const ada = await signInClient(`ada-${Date.now()}@example.com`);
  {
    check("oauth: authorize sends the browser to /login, then to /consent", ada.loginPath === "/login" && ada.consentPath === "/consent", { login: ada.loginPath, consent: ada.consentPath });
    check("oauth: consent returns a code to the redirect URI with the issuer", ada.callback.origin + ada.callback.pathname === REDIRECT && ada.callback.searchParams.get("state") === "s1" && ada.callback.searchParams.get("iss") === `${base}/api/auth`, ada.callback.origin + ada.callback.pathname);
    check("oauth: the token endpoint gives an access token of 10 minutes and a refresh token", ada.tokenStatus === 200 && ada.tokens.expires_in === 600 && Boolean(ada.tokens.refresh_token), { status: ada.tokenStatus, expires: ada.tokens.expires_in });
    const init = await rpc(ada.tokens.access_token, INIT);
    check("no Cosmos: initialize works and the instructions do not ask for Cosmos", init.status === 200 && String(init.json.result?.instructions).includes("reference vault of the user") && !String(init.json.result?.instructions).includes("so the tools cannot work"), init.json);
    const list = await rpc(ada.tokens.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    check("no Cosmos: the tool list is the full list", (list.json.result?.tools ?? []).some((tool) => tool.name === "note_references"), list.json);
    const call = await rpc(ada.tokens.access_token, callTool("list_collections"));
    check("no Cosmos: a Cosmos tool says how to connect it", call.json.result?.isError === true && JSON.stringify(call.json).includes("Connect Cosmos"), call.json);
    const reused = await fetch(`${base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: ada.callback.searchParams.get("code"), redirect_uri: REDIRECT, client_id: ada.clientId, code_verifier: "x".repeat(43), resource: `${base}/mcp` }),
    });
    check("oauth: a code cannot be used twice", reused.status >= 400, reused.status);
  }

  // Link the Cosmos account of the browser (device key A) to Ada.
  let ticket;
  {
    const state = async (key) => fetch(`${base}/connect/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceKey: key }) });
    check("connect state: an unknown device gives 404", (await state(randomBytes(32).toString("base64url"))).status === 404);
    check("connect state: not connected yet", (await (await state(keyA)).json()).connected === false);
    const start = async (key) => {
      const res = await fetch(`${base}/connect/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceKey: key }) });
      return { status: res.status, json: await res.json() };
    };
    check("connect start: an unknown device gives 404", (await start(randomBytes(32).toString("base64url"))).status === 404);
    const started = await start(keyA);
    ticket = secret(String(started.json.url).split("#")[1] ?? "");
    check("connect start: returns the connect URL with the ticket in the fragment", started.status === 200 && String(started.json.url).startsWith(`${base}/connect#`) && /^[A-Za-z0-9_-]{43}$/.test(ticket) && started.json.username === "henrikkvamme", started.status);

    const anonymous = await browser().post("/account/api/connect", { ticket });
    check("connect: no session gives 401", anonymous.status === 401, anonymous);
    const foreign = await ada.page.post("/account/api/connect", { ticket, confirm: true }, { origin: "https://evil.example" });
    check("connect: another origin gives 403", foreign.status === 403, foreign);
    const form = await fetch(`${base}/account/api/connect`, { method: "POST", headers: { "content-type": "text/plain", origin: base }, body: JSON.stringify({ ticket, confirm: true }) });
    check("connect: a body that is not JSON is refused", form.status === 400 || form.status === 401, form.status);
    const peek = await ada.page.post("/account/api/connect", { ticket });
    check("connect: the page sees the Cosmos username before it confirms", peek.status === 200 && peek.json.username === "henrikkvamme" && peek.json.current === null, peek);
    check("connect: a look does not link", (await readStore()).accounts[COSMOS_ID].users.length === 0);
    const confirmed = await ada.page.post("/account/api/connect", { ticket, confirm: true });
    check("connect: confirm links the account", confirmed.status === 200 && confirmed.json.username === "henrikkvamme", confirmed);
    const again = await ada.page.post("/account/api/connect", { ticket, confirm: true });
    check("connect: a ticket works once", again.status === 410, again);
    const stored = await readStore();
    check("connect: links.json has the user on the account", stored.accounts[COSMOS_ID].users.length === 1 && !JSON.stringify(stored).includes(ticket), stored.accounts[COSMOS_ID].users.length);
    check("connect state: connected", (await (await state(keyA)).json()).connected === true);

    const me = await ada.page.get("/account/api/me");
    check("account: shows the Cosmos account and the allowed client", me.json.cosmos?.username === "henrikkvamme" && me.json.clients?.length === 1 && me.json.clients[0].clientId === ada.clientId && me.json.mcpUrl === `${base}/mcp`, me.json);
    const collections = await rpc(ada.tokens.access_token, callTool("list_collections"));
    check("linked: the same access token now reads the vault", collections.json.result?.isError !== true && JSON.stringify(collections.json).includes("Agent references"), collections.json);
    const history = await rpc(ada.tokens.access_token, callTool("contact_sheet", { source: "history" }));
    check("linked: the sign-in reads the same history as the key URL", JSON.stringify(history.json).includes("old task"), history.json);
  }

  // ---- The vault page ----
  {
    const anonymous = browser();
    check("vault page: no session gives 401 from the list", (await anonymous.get("/account/api/vault")).status === 401);
    check("vault page: no session cannot delete", (await anonymous.post("/account/api/vault/delete", { id: "t000000000000001" })).status === 401);
    const bob = await signInClient(`bob-${Date.now()}@example.com`);
    const none = await bob.page.get("/account/api/vault");
    check("vault page: a new person has an empty vault with a limit", none.status === 200 && none.json.linked === true && none.json.items.length === 0 && none.json.usedBytes === 0 && none.json.limitBytes === 1024 ** 3, none.json);

    const ids = ["t000000000000001", "t000000000000002", "t000000000000003"];
    for (const [index, id] of ids.entries()) {
      const body = await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 40 * index, g: 90, b: 200 } } }).png().toBuffer();
      const meta = Buffer.from(JSON.stringify({ id, kind: "image", pageUrl: `https://example.com/page-${index}`, pageTitle: `Page ${index}` })).toString("base64url");
      const saved = await fetch(`${base}/vault/upload`, { method: "POST", headers: { "x-device-key": keyA, "x-username": "henrikkvamme", "x-meta": meta, "content-type": "application/octet-stream" }, body });
      if (saved.status !== 200) check(`vault page: test upload ${id}`, false, await saved.text());
    }
    const page = await fetch(`${base}/vault`);
    const csp = page.headers.get("content-security-policy") ?? "";
    check("vault page: the page is served with media-src 'self' and no inline script", page.status === 200 && csp.includes("media-src 'self'") && !/script-src[^;]*unsafe-inline/.test(csp) && (await page.text()).includes("/assets/vault.js"), csp);
    check("vault page: its script is served", (await fetch(`${base}/assets/vault.js`)).status === 200);
    const list = await ada.page.get("/account/api/vault");
    const got = list.json.items ?? [];
    check("vault page: the list is newest first with the source site", list.status === 200 && list.json.linked === true && list.json.total === 3 && got.map((item) => item.id).join() === [...ids].reverse().join() && got[0].site === "example.com" && got[0].pageUrl === "https://example.com/page-2", list.json);
    check("vault page: the links of an item are relative and work", got[0]?.thumb?.startsWith("/vault/t/") && got[0].file.startsWith("/vault/f/") && (await fetch(base + got[0].thumb)).status === 200 && (await fetch(base + got[0].file)).status === 200, got[0]);
    const rest = await ada.page.get(`/account/api/vault?after=${Date.parse(got[0].savedAt)}.${ids[2]}`);
    const gone = await ada.page.get(`/account/api/vault?after=${Date.parse(got[1].savedAt)}.t999999999999999`);
    check("vault page: a cursor of a deleted item keeps its position", gone.json.items?.map((item) => item.id).join() === ids[0], gone.json.items?.map((item) => item.id));
    check("vault page: after=<id> gives the items after it", rest.json.items?.map((item) => item.id).join() === [ids[1], ids[0]].join() && rest.json.next === null, rest.json);
    check("vault page: another person sees none of it", (await bob.page.get("/account/api/vault")).json.total === 0);
    check("vault page: another person cannot delete it", (await bob.page.post("/account/api/vault/delete", { id: ids[0] })).status === 404);
    check("vault page: delete from another origin gives 403", (await ada.page.post("/account/api/vault/delete", { id: ids[0] }, { origin: "https://evil.example" })).status === 403);
    check("vault page: a bad id gives 404", (await ada.page.post("/account/api/vault/delete", { id: "../x" })).status === 404);
    const removed = await ada.page.post("/account/api/vault/delete", { id: ids[0] });
    const after = await ada.page.get("/account/api/vault");
    check("vault page: delete removes the item and its file", removed.status === 200 && after.json.total === 2 && !after.json.items.some((item) => item.id === ids[0]) && (await fetch(base + got[2].file)).status === 404, { removed, total: after.json.total });
  }

  // A second person cannot take the account without a ticket, and sees nothing of it.
  const eve = await signInClient(`eve-${Date.now()}@example.com`);
  {
    const call = await rpc(eve.tokens.access_token, callTool("list_collections"));
    check("another person: no Cosmos, and none of the collections", call.json.result?.isError === true, call.json);
    const used = await eve.page.post("/account/api/connect", { ticket, confirm: true });
    check("another person: the used ticket gives nothing", used.status === 410, used);
    const revoke = await eve.page.post("/account/api/revoke", { clientId: ada.clientId });
    const me = await ada.page.get("/account/api/me");
    check("another person: cannot remove the client of someone else", revoke.status === 200 && me.json.clients?.length === 1, me.json.clients);
  }

  // A ticket ends when its device is removed. The account stays while a user is linked.
  {
    const res = await fetch(`${base}/connect/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceKey: keyA }) });
    const pending = secret(String((await res.json()).url).split("#")[1]);
    const unlinked = await fetch(`${base}/unlink`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceKey: keyA }) });
    check("device unlink: accepted", unlinked.status === 200, unlinked.status);
    const peek = await eve.page.post("/account/api/connect", { ticket: pending });
    check("device unlink: its open ticket is dead", peek.status === 410, peek);
    const stored = await readStore();
    check("device unlink: the account stays, because a user is linked", stored.accounts[COSMOS_ID]?.devices.length === 0 && stored.accounts[COSMOS_ID].users.length === 1, stored.accounts[COSMOS_ID]);
    check("device unlink: the history stays", await exists(historyFile(COSMOS_ID)));
    check("device unlink: the key URL is dead", (await rpc(undefined, INIT, `/mcp/henrikkvamme?key=${encodeURIComponent(keyA)}`)).status === 401);
  }

  // Remove a client.
  {
    const revoke = await ada.page.post("/account/api/revoke", { clientId: ada.clientId });
    const me = await ada.page.get("/account/api/me");
    check("revoke: the client is gone from the account", revoke.status === 200 && me.json.clients?.length === 0, me.json.clients);
    const refresh = await fetch(`${base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: ada.tokens.refresh_token, client_id: ada.clientId, resource: `${base}/mcp` }),
    });
    check("revoke: the refresh token is dead", refresh.status >= 400, refresh.status);
  }

  // Delete the account of the last user: with no device left, all data of the Cosmos account goes.
  {
    const wrongOrigin = await ada.page.post("/account/api/unlink", {}, { origin: "https://evil.example" });
    check("unlink: another origin gives 403", wrongOrigin.status === 403, wrongOrigin);
    const deleted = await ada.page.post("/api/auth/delete-user", {});
    check("delete account: accepted", deleted.status === 200, deleted);
    let stored = await readStore();
    for (let attempt = 0; attempt < 30 && stored.accounts[COSMOS_ID]; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      stored = await readStore();
    }
    check("delete account: the Cosmos account with no device and no user is deleted, token included", !stored.accounts[COSMOS_ID] && !JSON.stringify(stored).includes(cosmosToken), Object.keys(stored.accounts));
    for (let attempt = 0; attempt < 30 && ((await exists(historyFile(COSMOS_ID))) || (await exists(imageDir(COSMOS_ID)))); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
    check("delete account: the history and its images are deleted", !(await exists(historyFile(COSMOS_ID))) && !(await exists(imageDir(COSMOS_ID))));
    const me = await ada.page.get("/account/api/me");
    check("delete account: the session is over", me.json.user === null, me.json);
    const call = await rpc(ada.tokens.access_token, callTool("list_collections"));
    check("delete account: a token that is still valid gives 401", call.status === 401, { status: call.status, json: call.json });
  }

  // The move from version 1 was cut off after links.json was written: the next start takes it up.
  {
    const { LinkStore } = await import(join(SERVER_DIR, "dist/store.js"));
    const { PickStore } = await import(join(SERVER_DIR, "dist/picks.js"));
    const dir = await mkdtemp(join(tmpdir(), "cosmos-mcp-resume-"));
    const quiet = () => undefined;
    await writeFile(join(dir, "links.json"), JSON.stringify({ version: 2, legacy: { olduser: "77" }, accounts: { 77: { username: "olduser", userId: "77", devices: [{ keyHash: sha("k"), name: "B", linkedAt: "2026-11-01T10:00:00.000Z", lastSeen: "2026-11-01T10:00:00.000Z" }], users: [] } } }), { mode: 0o600 });
    await mkdir(join(dir, "history"), { recursive: true });
    // The history and one image already exist under the user id, from after the failed move.
    const entry = (task) => ({ task, at: "2026-11-01T10:00:00.000Z", picked: [], passed: [] });
    await writeFile(join(dir, "history", "olduser.json"), JSON.stringify({ version: 1, entries: [entry("old")] }));
    await writeFile(join(dir, "history", "77.json"), JSON.stringify({ version: 1, entries: [entry("new")] }));
    await mkdir(join(dir, "history-images", "olduser"), { recursive: true });
    await mkdir(join(dir, "history-images", "77"), { recursive: true });
    await writeFile(join(dir, "history-images", "olduser", "old.webp"), "o");
    await writeFile(join(dir, "history-images", "77", "new.webp"), "n");
    await writeFile(join(dir, "picks.json"), JSON.stringify({ version: 1, sessions: {}, boards: { abc: { username: "olduser", createdAt: new Date().toISOString(), task: "t", variants: [] } } }));
    const links = new LinkStore(dir);
    await links.load(quiet);
    const picks = new PickStore(dir);
    const complete = await picks.load(quiet, links.legacyOwners);
    if (complete) await links.finishMigration();
    const after = JSON.parse(await readFile(join(dir, "links.json"), "utf8"));
    const board = JSON.parse(await readFile(join(dir, "picks.json"), "utf8")).boards.abc;
    check("resume: a cut-off move is finished at the next start", complete && (await exists(join(dir, "history", "77.json"))) && !(await exists(join(dir, "history", "olduser.json"))) && after.legacy === undefined, { complete, legacy: after.legacy });
    const merged = JSON.parse(await readFile(join(dir, "history", "77.json"), "utf8")).entries.map((e) => e.task);
    check("resume: old history and images go into the data that is already under the user id", JSON.stringify(merged) === '["new","old"]' && (await exists(join(dir, "history-images", "77", "old.webp"))) && (await exists(join(dir, "history-images", "77", "new.webp"))) && !(await exists(join(dir, "history-images", "olduser"))), merged);
    check("resume: a board of the username gets the user id as owner", board?.owner === "77" && board.username === undefined, board);

    // A device links to an account that the clean-up of the same call deleted.
    const moved = new LinkStore(dir);
    await moved.load(quiet);
    const token = { token: "a.b.c", exp: Math.floor(Date.now() / 1000) + 86400 };
    await moved.link({ username: "first", userId: "1", token, deviceKey: "d".repeat(43), deviceName: "D" });
    moved.unlink("d".repeat(43));
    const relinked = await moved.link({ username: "first", userId: "1", token, deviceKey: "d".repeat(43), deviceName: "D" });
    check("link: a device can link to an account that was just deleted", moved.account("1") === relinked.account && moved.authenticate("first", "d".repeat(43), quiet) === relinked.account);

    // Two confirms for one user, and the first write fails: the second link stays the only one.
    await moved.link({ username: "second", userId: "2", token, deviceKey: "e".repeat(43), deviceName: "E" });
    await moved.save();
    const first = moved.startConnect("d".repeat(43)).ticket;
    const second = moved.startConnect("e".repeat(43)).ticket;
    const realWrite = moved.writeFile.bind(moved);
    let fail = true;
    moved.writeFile = () => (fail ? ((fail = false), Promise.reject(new Error("disk full"))) : realWrite());
    const results = await Promise.allSettled([moved.confirmConnect(first, "u1"), moved.confirmConnect(second, "u1")]);
    check(
      "connect: a failed write does not undo a later confirm",
      results[0].status === "rejected" && results[1].status === "fulfilled" && moved.accountOfUser("u1")?.owner === "2" && moved.account("1").users.length === 0,
      { results: results.map((r) => r.status), on: moved.accountOfUser("u1")?.owner },
    );
    await rm(dir, { recursive: true, force: true });
  }

  // Logs.
  {
    await stopServer();
    const leaked = secrets.filter((value) => value && output.includes(value));
    check("server logs hold no token, code, ticket, password or device key", leaked.length === 0, `${leaked.length} secrets found in the log`);
    check("server logs hold no query string of the OAuth endpoints", !output.includes("code_challenge=") && !output.includes("?key="));
  }
} catch (error) {
  failures += 1;
  console.log(`FAIL unexpected error: ${error instanceof Error ? error.stack : error}`);
} finally {
  await stopServer();
  await fake.close();
  await rm(dataDir, { recursive: true, force: true });
}

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) {
  console.log("\nServer log:\n" + output);
  process.exitCode = 1;
}
