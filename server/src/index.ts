// HTTP entry point. Stateless MCP over Streamable HTTP: each POST gets a new server and transport.
//
//   POST /mcp/:username/:slug   MCP endpoint for the public Cosmos collection cosmos.so/<username>/<slug>.
//                               Anonymous. It never uses a linked token.
//   POST /mcp                   The vault of the signed-in user (OAuth, see auth.ts). No secret in the URL.
//   POST /mcp/:username?key=…   The vault of a linked Cosmos account, with a device key. For old setups.
//   /api/auth/*, /.well-known/* Sign-in with Google and OAuth for MCP clients (auth.ts).
//   /login, /account, …         The pages of a signed-in person (account.ts).
//   /device, POST /copy         The browser extension (deviceroutes.ts), with the header x-device-key.
//   POST /link                  {token, deviceName}: connect Cosmos and relay its token.
//   POST /unlink                Remove a browser.
//                               The device key is in the header, or in "deviceKey" from an old extension.
//   /p/<id>, /v/<id>, /u/<id>   Picker page, variants canvas and screenshot upload (see pages.ts).
//   GET  /health                "ok"
//   GET  /                      usage
//
// Never log a token, a device key, a page id or the body of /link and /unlink.

import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AccountPages } from "./account.js";
import { createAuth, type Auth } from "./auth.js";
import { CosmosError, getCollection, JWT_PATTERN, SLUG_PATTERN, USERNAME_PATTERN, type Collection } from "./cosmos.js";
import { DeviceRoutes, DEVICE_KEY_PATTERN, fromWebPage, NOT_CONNECTED } from "./deviceroutes.js";
import { Downloader, type DownloadOptions } from "./download.js";
import { setLocalSource } from "./image.js";
import { DiskGuard, readLimits } from "./limits.js";
import { buildInstructions, buildServer } from "./mcp.js";
import { OwnVault } from "./ownvault.js";
import { Landing } from "./landing.js";
import { Pages } from "./pages.js";
import { PickStore } from "./picks.js";
import { clientIp, RateLimiter } from "./ratelimit.js";
import { isExpired, jwtExpiry, LinkStore, TooManyDevicesError, UnknownDeviceError, type Account } from "./store.js";
import { Understanding } from "./understand.js";
import { buildVaultServer, fetchMe } from "./vault.js";
import { VaultRoutes } from "./vaultroutes.js";

const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = 1024 * 1024;
/** The time to receive one request. A copied video of 50 MB must fit on a slow line. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const INSTRUCTIONS_WAIT_MS = 2_500;
const MAX_LINK_BODY_BYTES = 16 * 1024;
const DATA_DIR = process.env.DATA_DIR || "/data";
/** Optional: a comma-separated list of the Cosmos usernames that may link. Empty allows all. */
const ALLOWED_USERS = new Set(
  (process.env.LINK_ALLOWED_USERS ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
);

const store = new LinkStore(DATA_DIR);
const picks = new PickStore(DATA_DIR);
/** The public origin for the links in tool results. Without it, the request's host is used. */
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
/** /link and /unlink calls per IP. */
const linkLimiter = new RateLimiter(Number(process.env.LINK_RATE_LIMIT ?? 30), 15 * 60_000);
/** Vault requests with a missing or wrong key, per IP. Over the limit, the IP gets 429. */
const keyFailureLimiter = new RateLimiter(Number(process.env.KEY_FAILURE_LIMIT ?? 20), 15 * 60_000);

/** MCP requests of one signed-in user. */
const userLimiter = new RateLimiter(Number(process.env.USER_RATE_LIMIT ?? 600), 15 * 60_000);
/** /connect/start, the connect endpoint and POST /device, per IP. */
const connectLimiter = new RateLimiter(Number(process.env.CONNECT_RATE_LIMIT ?? 30), 15 * 60_000);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * Tests only: sign-in with email and password. It needs a loopback PUBLIC_URL and a process that is
 * not in production mode, and the server then listens on the loopback interface only.
 */
const TEST_LOGIN = process.env.AUTH_TEST_LOGIN === "1";
if (TEST_LOGIN && (process.env.NODE_ENV === "production" || !PUBLIC_URL || !LOOPBACK_HOSTS.has(new URL(PUBLIC_URL).hostname))) {
  throw new Error("AUTH_TEST_LOGIN needs a loopback PUBLIC_URL and a process that is not in production mode.");
}

/**
 * Tests only, with the same guard: host names that POST /copy resolves to given addresses, and the
 * loopback port that stands for each public address after the address check.
 */
function downloadOptions(): DownloadOptions {
  const ownHost = PUBLIC_URL ? new URL(PUBLIC_URL).hostname : undefined;
  if (!TEST_LOGIN || !process.env.COPY_TEST_PORT) return { ownHost };
  const hosts = JSON.parse(process.env.COPY_TEST_HOSTS ?? "{}") as Record<string, string[]>;
  const port = Number(process.env.COPY_TEST_PORT);
  return {
    resolve: async (host) => (hosts[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    dial: () => ({ address: { address: "127.0.0.1", family: 4 }, port }),
  };
}

let auth: Auth | undefined;
let accountPages: AccountPages | undefined;

const USAGE = `cosmos-mcp: a read-only MCP server for public Cosmos (cosmos.so) collections.

MCP endpoint (Streamable HTTP, stateless, no login):
  POST /mcp/<username>/<slug>     for the collection https://www.cosmos.so/<username>/<slug>
  Tools: search_references, list_references, get_reference.

Your own vault (sign in with Google; the TasteRef browser extension fills it):
  POST /mcp
  Account page: GET /account
  Tools: list_collections, list_references, search_references, get_reference, search_cosmos, save_reference,
  describe_references, contact_sheet, start_picks, wait_for_picks, show_variants, note_references, note_result,
  clear_pick_history.

The same vault with a device key of a linked Cosmos account, for old setups:
  POST /mcp/<username>?key=<deviceKey>

Add it to Claude Code:
  claude mcp add --transport http cosmos https://<this-host>/mcp/<username>/<slug>

Health: GET /health
`;

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

const pages = new Pages(picks, log);
const landing = new Landing();
/** The references that people copied. */
const limits = readLimits(process.env, log);
const understanding = new Understanding(process.env.MODEL_DIR || fileURLToPath(new URL("../model", import.meta.url)), log);
if (!understanding.ready) log({ event: "understand_off", reason: "no model files: run scripts/get-model.mjs" });
const ownVault = new OwnVault(DATA_DIR, log, limits, new DiskGuard(DATA_DIR, limits.minFreeBytes, log), understanding);
setLocalSource((url) => ownVault.thumbOfUrl(url));
const vaultRoutes = new VaultRoutes(ownVault, store, keyFailureLimiter, log);
const deviceRoutes = new DeviceRoutes(store, ownVault, () => auth, new Downloader(downloadOptions()), connectLimiter, keyFailureLimiter, log);

/** The origin of this server as the client sees it, for links in tool results. */
function baseUrl(req: IncomingMessage): string {
  if (PUBLIC_URL) return PUBLIC_URL;
  const forwarded = process.env.TRUST_PROXY !== "0" ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() : "";
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : "http";
  const host = /^[A-Za-z0-9.-]+(:\d+)?$/.test(req.headers.host ?? "") ? req.headers.host : `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function sendText(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...headers }).end(text);
}

function sendRpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).byteLength;
    if (total > maxBytes) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function rpcMethods(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.map((message) => {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } };
    if (typeof method !== "string") return "response";
    return method === "tools/call" && typeof params?.name === "string" ? `tools/call:${params.name}` : method;
  });
}

async function readRpcBody(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
  try {
    return { body: await readJson(req) };
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "too large";
    sendRpcError(res, tooLarge ? 413 : 400, -32700, tooLarge ? "Request body is too large." : "Parse error: the body is not JSON.");
    return undefined;
  }
}

async function serve(req: IncomingMessage, res: ServerResponse, server: McpServer, body: unknown): Promise<void> {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function handleMcp(req: IncomingMessage, res: ServerResponse, username: string, slug: string): Promise<string[]> {
  const read = await readRpcBody(req, res);
  if (!read) return [];
  const { body } = read;
  const methods = rpcMethods(body);

  // The instructions name the collection. Do not let a slow Cosmos delay the initialize reply.
  let collection: Collection | undefined;
  if (methods.includes("initialize")) {
    collection = await Promise.race([
      getCollection(username, slug).catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), INSTRUCTIONS_WAIT_MS).unref()),
    ]);
  }

  await serve(req, res, buildServer(username, slug, buildInstructions(username, slug, collection)), body);
  return methods;
}

/** The tools of one account. */
function vaultServer(account: Account, req: IncomingMessage): McpServer {
  const { owner, cosmos } = account;
  return buildVaultServer({
    owner,
    cosmos: cosmos && { ...cosmos },
    token: () => store.token(owner, log)?.token,
    dropToken: (token) => store.dropToken(owner, token, log),
    own: ownVault,
    picks,
    baseUrl: baseUrl(req),
    log,
  });
}

/** The vault with a device key. Every request needs a key of this username, because its reads use the account token. */
async function handleVault(req: IncomingMessage, res: ServerResponse, username: string, key: string | null, ip: string): Promise<string[]> {
  if (keyFailureLimiter.blocked(ip)) {
    sendRpcError(res, 429, -32000, "Too many requests with a wrong key. Try again later.", { "retry-after": "900" });
    return [];
  }
  const account = key && key.length <= 256 ? store.authenticate(username, key, log) : undefined;
  if (!account) {
    keyFailureLimiter.hit(ip);
    sendRpcError(
      res,
      401,
      -32001,
      "Missing or wrong key. Use the MCP URL from the TasteRef extension: /mcp/<username>?key=<device key>.",
    );
    return [];
  }
  const read = await readRpcBody(req, res);
  if (!read) return [];
  await serve(req, res, vaultServer(account, req), read.body);
  return rpcMethods(read.body);
}

/** The vault of the signed-in user. The bearer token names the user, and the store names the account. */
async function handleSignedIn(req: IncomingMessage, res: ServerResponse): Promise<string[]> {
  if (!auth) {
    sendRpcError(res, 503, -32000, "Sign-in is not set up on this server. Use the MCP URL with the device key from the TasteRef extension.");
    return [];
  }
  const checked = await auth.bearer(req);
  if (!("userId" in checked)) {
    res.writeHead(checked.status, checked.headers).end(checked.body);
    return [];
  }
  // The token is checked without the database, so it can outlive its user. A deleted user gets nothing.
  if (!(await auth.exists(checked.userId))) {
    sendRpcError(res, 401, -32000, "This account was deleted. Sign in again.", { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"` });
    return [];
  }
  if (!userLimiter.hit(checked.userId)) {
    sendRpcError(res, 429, -32000, "Too many requests. Try again later.", { "retry-after": "900" });
    return [];
  }
  const read = await readRpcBody(req, res);
  if (!read) return [];
  const methods = rpcMethods(read.body);
  let account: Account;
  try {
    // A new person has a vault from the first request on.
    account = await store.personAccount(checked.userId);
  } catch (error) {
    log({ level: "error", event: "store_write_failed", error: (error as Error).message });
    sendRpcError(res, 503, -32000, "The server cannot store your account now. Try again later.", { "retry-after": "60" });
    return [];
  }
  store.sawAgent(account.owner, checked.userId, checked.clientId, log);
  await serve(req, res, vaultServer(account, req), read.body);
  return methods;
}

function readField(body: unknown, name: string): unknown {
  return body && typeof body === "object" ? (body as Record<string, unknown>)[name] : undefined;
}

/** The device key of /link and /unlink. The extension sends it in the header since version 4, and before that in the body. */
function linkKey(req: IncomingMessage, body: unknown): string | undefined {
  const key = req.headers["x-device-key"] ?? readField(body, "deviceKey");
  return typeof key === "string" && DEVICE_KEY_PATTERN.test(key) ? key : undefined;
}

async function handleLink(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
  if (!linkLimiter.hit(ip)) return sendJson(res, 429, { error: "Too many link requests. Try again later.", code: "rate_limited" }, { "retry-after": "900" });
  if (!store.writable) return sendJson(res, 503, { error: "The server cannot store links now.", code: "unavailable" });
  let body: unknown;
  try {
    body = await readJson(req, MAX_LINK_BODY_BYTES);
  } catch {
    return sendJson(res, 400, { error: "The body must be JSON, at most 16 KB." });
  }
  const token = readField(body, "token");
  const deviceKey = linkKey(req, body);
  const rawName = readField(body, "deviceName");
  if (typeof token !== "string" || token.length < 20 || token.length > 8192) {
    return sendJson(res, 400, { error: "token must be the Cosmos access token (a string)." });
  }
  if (!deviceKey) {
    return sendJson(res, 400, { error: "deviceKey must be 32 to 128 characters of A-Z, a-z, 0-9, - and _." });
  }
  const deviceName = typeof rawName === "string" ? rawName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "";
  // Only an old extension may open an account with a Cosmos login alone. A new one connects first.
  const connectedOnly = req.headers["x-device-key"] !== undefined;
  if (connectedOnly && !store.accountOfKey(deviceKey, log)) return sendJson(res, 401, NOT_CONNECTED);
  if (!JWT_PATTERN.test(token)) return sendJson(res, 400, { error: "token is not a Cosmos access token (a JWT)." });
  const exp = jwtExpiry(token);
  if (exp === undefined) return sendJson(res, 400, { error: "token is not a Cosmos access token (a JWT with exp)." });
  if (isExpired({ token, exp })) return sendJson(res, 400, { error: "token has expired. Visit cosmos.so to renew it." });

  let me: { id: string; username: string };
  try {
    me = await fetchMe(token);
  } catch (error) {
    if (error instanceof CosmosError && error.code === "auth") {
      log({ event: "link_refused", reason: "cosmos_refused_token" });
      return sendJson(res, 401, { error: "Cosmos does not accept the token.", code: "cosmos_refused" });
    }
    log({ level: "error", event: "link_failed", code: error instanceof CosmosError ? error.code : "unknown" });
    return sendJson(res, 502, { error: "Could not check the token with Cosmos. Try again later.", code: "unavailable" });
  }
  if (ALLOWED_USERS.size > 0 && !ALLOWED_USERS.has(me.username.toLowerCase())) {
    log({ event: "link_refused", reason: "user_not_allowed" });
    return sendJson(res, 403, { error: "This server does not link that Cosmos account.", code: "not_allowed" });
  }

  let result;
  try {
    result = await store.link({ username: me.username, userId: me.id, token: { token, exp }, deviceKey, deviceName: deviceName || "Unnamed device", connectedOnly });
  } catch (error) {
    if (error instanceof TooManyDevicesError) return sendJson(res, 409, { error: error.message, code: "too_many_devices" });
    // The browser was removed while Cosmos answered.
    if (error instanceof UnknownDeviceError) return sendJson(res, 401, NOT_CONNECTED);
    throw error;
  }
  try {
    await store.save();
  } catch (error) {
    log({ level: "error", event: "store_write_failed", error: error instanceof Error ? error.message : String(error) });
    return sendJson(res, 503, { error: "The server could not store the link.", code: "unavailable" });
  }
  const stored = result.account.token;
  log({
    event: "linked",
    username: me.username,
    devices: result.account.devices.length,
    deviceAdded: result.deviceAdded,
    tokenUpdated: result.tokenUpdated,
  });
  sendJson(res, 200, {
    ok: true,
    username: me.username,
    userId: me.id,
    deviceName: deviceName || "Unnamed device",
    deviceAdded: result.deviceAdded,
    tokenUpdated: result.tokenUpdated,
    tokenExpiresAt: stored ? new Date(stored.exp * 1000).toISOString() : null,
    mcpPath: `/mcp/${me.username}`,
  });
}

async function handleUnlink(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
  if (!linkLimiter.hit(ip)) return sendJson(res, 429, { error: "Too many requests. Try again later.", code: "rate_limited" }, { "retry-after": "900" });
  let body: unknown;
  try {
    body = await readJson(req, MAX_LINK_BODY_BYTES);
  } catch {
    return sendJson(res, 400, { error: "The body must be JSON, at most 16 KB." });
  }
  const deviceKey = linkKey(req, body);
  if (!deviceKey) {
    return sendJson(res, 400, { error: "deviceKey must be 32 to 128 characters of A-Z, a-z, 0-9, - and _." });
  }
  const removed = store.unlink(deviceKey);
  // Save also when the key is already gone from memory: an earlier unlink may have failed to write,
  // and a restart would bring the key back.
  try {
    await store.save();
  } catch (error) {
    log({ level: "error", event: "store_write_failed", error: error instanceof Error ? error.message : String(error) });
    return sendJson(res, 503, { error: "The server could not store the change.", code: "unavailable" });
  }
  log({ event: "unlinked", removed });
  sendJson(res, 200, { ok: true, removed });
}

const httpServer = createServer((req, res) => {
  const started = Date.now();
  // Log only the path: the query string of a vault request holds the device key.
  let path: string;
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
    path = url.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return sendText(res, 400, "Bad request URL.\n");
  }
  let methods: string[] = [];

  res.on("finish", () => {
    if (path === "/health") return;
    log({ method: req.method, path: Pages.logPath(path), status: res.statusCode, ms: Date.now() - started, ...(methods.length ? { rpc: methods } : {}) });
  });

  void (async () => {
    if (path === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "Method not allowed.\n", { allow: "GET" });
      return sendText(res, 200, "ok");
    }
    if (path === "/") {
      if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "Method not allowed.\n", { allow: "GET" });
      if (Landing.wantsHtml(req)) return landing.page(res);
      return sendText(res, 200, USAGE, { vary: "accept" });
    }
    if (landing.handle(req, res, path)) return;
    if (path === "/link" || path === "/unlink") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed. Use POST." }, { allow: "POST" });
      if (fromWebPage(req)) return sendJson(res, 403, { error: "Only the TasteRef extension can use this address.", code: "wrong_origin" });
      const ip = clientIp(req);
      return path === "/link" ? handleLink(req, res, ip) : handleUnlink(req, res, ip);
    }
    if (await deviceRoutes.handle(req, res, path, clientIp(req))) return;
    if (auth?.owns(path)) return auth.handle(req, res);
    if (accountPages && (await accountPages.handle(req, res, path, clientIp(req)))) return;
    if (await pages.handle(req, res, path, clientIp(req))) return;
    if (await vaultRoutes.handle(req, res, path, clientIp(req))) return;
    if (path === "/mcp") {
      if (req.method !== "POST") return sendRpcError(res, 405, -32000, "Method not allowed. Use POST.", { allow: "POST" });
      methods = await handleSignedIn(req, res);
      return;
    }
    const vaultMatch = /^\/mcp\/([^/]+)$/.exec(path);
    if (vaultMatch) {
      if (req.method !== "POST") return sendRpcError(res, 405, -32000, "Method not allowed. Use POST.", { allow: "POST" });
      const [, username = ""] = vaultMatch;
      if (!USERNAME_PATTERN.test(username)) {
        return sendRpcError(res, 400, -32602, "Not a valid Cosmos username. Use /mcp/<username>?key=<device key>.");
      }
      methods = await handleVault(req, res, username, url.searchParams.get("key"), clientIp(req));
      return;
    }
    const match = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(path);
    if (!match) return sendText(res, 404, "Not found. See GET / for usage.\n");
    if (req.method !== "POST") {
      // Stateless mode: no SSE stream to open and no session to delete.
      return sendRpcError(res, 405, -32000, "Method not allowed. Use POST.", { allow: "POST" });
    }
    const [, username = "", slug = ""] = match;
    if (!USERNAME_PATTERN.test(username) || !SLUG_PATTERN.test(slug)) {
      return sendRpcError(
        res,
        400,
        -32602,
        "Not a valid Cosmos collection. Use /mcp/<username>/<slug> with the names from https://www.cosmos.so/<username>/<slug>.",
      );
    }
    methods = await handleMcp(req, res, username, slug);
  })().catch((error: unknown) => {
    log({ level: "error", path: Pages.logPath(path), error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    if (!res.headersSent) sendRpcError(res, 500, -32603, "Internal server error.");
    else res.end();
  });
});

httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
httpServer.headersTimeout = 15_000;
httpServer.setTimeout(REQUEST_TIMEOUT_MS + 5_000);

// An account with no device and no user is deleted. Its picker links, canvases and history go with it.
store.onAccountDeleted = (owner) => {
  void picks.deleteOwner(owner, log);
  void ownVault.deleteOwner(owner);
};
store.whenEmpty = async (owner, step) => !(await picks.hasData(owner)) && ownVault.whenEmpty(owner, () => !picks.holds(owner) && step());
await ownVault.cleanTemp();
await store.load(log);
// The usernames of a version 1 file stay in links.json until their pick data has moved.
if (await picks.load(log, store.legacyOwners)) {
  await store.finishMigration().catch((error: unknown) => log({ level: "error", event: "store_write_failed", error: (error as Error).message }));
}

await ownVault.resumeJobs().then((found) => found && log({ event: "vault_jobs_resumed", jobs: found }));
await ownVault.resumeLooks().then((found) => found && log({ event: "vault_looks_started", pictures: found }));

const authEnv = { secret: process.env.BETTER_AUTH_SECRET ?? "", id: process.env.GOOGLE_CLIENT_ID ?? "", key: process.env.GOOGLE_CLIENT_SECRET ?? "" };
if (PUBLIC_URL && authEnv.secret && ((authEnv.id && authEnv.key) || TEST_LOGIN)) {
  auth = await createAuth(
    {
      publicUrl: PUBLIC_URL,
      secret: authEnv.secret,
      googleClientId: authEnv.id,
      googleClientSecret: authEnv.key,
      dataDir: DATA_DIR,
      testLogin: TEST_LOGIN,
      onUserDeleted: async (userId) => {
        if (store.unbindUser(userId)) await store.save();
        log({ event: "user_deleted" });
      },
    },
    log,
  );
  // A user that was deleted while the link file could not be written is still in the file.
  // But an auth.db with no user at all is a lost or a new database, not a sign that all people left: keep their vaults.
  let stale = 0;
  const known = store.linkedUsers();
  if (known.length && !(await auth.hasUsers())) log({ level: "error", event: "stale_users_kept", reason: "auth.db has no users", users: known.length });
  else for (const userId of known) if (!(await auth.exists(userId)) && store.unbindUser(userId)) stale++;
  if (stale) {
    await store.save().catch((error: unknown) => log({ level: "error", event: "store_write_failed", error: (error as Error).message }));
    log({ event: "stale_users_removed", users: stale });
  }
  accountPages = new AccountPages(auth, store, PUBLIC_URL, connectLimiter, log, ownVault);
  log({ event: "auth_ready", testLogin: TEST_LOGIN });
} else {
  log({ event: "auth_off", reason: "PUBLIC_URL, BETTER_AUTH_SECRET, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set" });
}
setInterval(() => void picks.prune(log), 60 * 60_000).unref();
httpServer.listen(PORT, TEST_LOGIN ? "127.0.0.1" : "0.0.0.0", () => log({ event: "listening", port: PORT, dataDir: DATA_DIR, linkStore: store.writable ? "writable" : "unwritable" }));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log({ event: "shutdown", signal });
    ownVault.stopJobs();
    understanding.stop();
    httpServer.close(() => process.exit(0));
    httpServer.closeAllConnections();
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}
