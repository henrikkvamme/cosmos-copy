// The pages of a signed-in person and their JSON endpoints.
//
//   GET  /login, /consent          steps of the OAuth flow (Better Auth sends the browser here)
//   GET  /account                  the account: email, the vault, the Cosmos account, the MCP clients
//   GET  /connect                  confirm the link of a Cosmos account (the ticket is in the URL fragment)
//   GET  /privacy                  what the server stores
//   POST /connect/start            {deviceKey} from the extension: returns a connect ticket
//   POST /connect/state            {deviceKey} from the extension: is a signed-in user linked?
//   GET  /account/api/me           the state for the pages
//   POST /account/api/device-code  a one-time code that the page gives to the extension (deviceroutes.ts)
//   POST /account/api/request      {oauth_query}: who asks for access. No session needed.
//   POST /account/api/preallow     {oauth_query}: the click on "Continue with Google and allow" (allow.ts)
//   POST /account/api/allow        {oauth_query}: uses that click after the sign-in, else 409
//   POST /account/api/connect      {ticket, confirm?}: show or confirm the link of an old extension
//   POST /account/api/unlink       remove the Cosmos account. The vault stays.
//   POST /account/api/revoke       {clientId}: end the grant of one MCP client
//   GET  /vault                    the references saved from other sites, as a grid
//   GET  /account/api/vault        ?after=<id>: one page of those references, newest first
//   POST /account/api/vault/delete {id}: delete one of them
//
// The cookie endpoints take JSON only and check the Origin header, so another site cannot call them.
// Never log a ticket, a code, an authorization request or a device key.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ALLOW_TTL_MS, AllowChoices } from "./allow.js";
import { ACCESS_TOKEN_SECONDS, type Auth, type SignedInUser } from "./auth.js";
import { DEVICE_KEY_PATTERN } from "./deviceroutes.js";
import { RateLimiter } from "./ratelimit.js";
import { DEVICE_CODE_TTL_MS, OtherVaultError, type Account, type LinkStore } from "./store.js";
import { fileUrl, OWN_ID_PATTERN, thumbUrl, type OwnVault } from "./ownvault.js";

type Log = (fields: Record<string, unknown>) => void;

const PAGES_DIR = fileURLToPath(new URL("../pages/", import.meta.url));
const VAULT_PAGE_SIZE = 60;
/** An authorization request has long parameters. */
const MAX_BODY_BYTES = 16 * 1024;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};
/** The vault page also plays the saved videos. */
const VAULT_HEADERS = { ...SECURITY_HEADERS, "content-security-policy": SECURITY_HEADERS["content-security-policy"]!.replace("img-src 'self';", "img-src 'self'; media-src 'self';") };

/** The pages: path, file in pages/ and headers. A new page, such as /welcome, is one more line here. */
const PAGES: [path: string, file: string, headers: Record<string, string>][] = [
  ...["/login", "/consent", "/account", "/connect", "/privacy"].map((path): [string, string, Record<string, string>] => [path, "account.html", SECURITY_HEADERS]),
  ["/vault", "vault.html", VAULT_HEADERS],
];
/** The files that the pages load from /assets/, next to those of pages.ts. */
const ASSETS: [file: string, type: string][] = [
  ["account.js", "text/javascript; charset=utf-8"],
  ["extension.js", "text/javascript; charset=utf-8"],
  ["vault.js", "text/javascript; charset=utf-8"],
];

export class AccountPages {
  private readonly pages = new Map(PAGES.map(([path, file, headers]) => [path, { body: readFileSync(PAGES_DIR + file), headers: { "content-type": "text/html; charset=utf-8", ...headers } }]));
  private readonly assets = new Map(ASSETS.map(([file, type]) => [`/assets/${file}`, { body: readFileSync(PAGES_DIR + file), type }]));
  private readonly choices = new AllowChoices();
  /** Questions about an authorization request, per IP. They need no session. */
  private readonly requests = new RateLimiter(Number(process.env.ALLOW_RATE_LIMIT ?? 120), 15 * 60_000);
  /** Device codes, per user. */
  private readonly codes = new RateLimiter(Number(process.env.DEVICE_CODE_RATE_LIMIT ?? 200), 15 * 60_000);
  /** __Host- ties the cookie to this host and to https. A loopback test server has no https. */
  private readonly allowCookie: string;

  constructor(
    private readonly auth: Auth,
    private readonly store: LinkStore,
    private readonly publicUrl: string,
    private readonly limiter: RateLimiter,
    private readonly log: Log,
    private readonly vault: OwnVault,
  ) {
    this.allowCookie = publicUrl.startsWith("https:") ? "__Host-tasteref-allow" : "tasteref-allow";
  }

  private json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }).end(JSON.stringify(value));
  }

  private setAllowCookie(value: string, seconds: number): Record<string, string> {
    return { "set-cookie": `${this.allowCookie}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${this.publicUrl.startsWith("https:") ? "; Secure" : ""}` };
  }

  private readAllowCookie(req: IncomingMessage): string | undefined {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [name, value] = part.trim().split("=");
      if (name === this.allowCookie) return value;
    }
    return undefined;
  }

  /** The steps of the OAuth flow on our pages. */
  private async oauthStep(req: IncomingMessage, res: ServerResponse, name: string, ip: string): Promise<void> {
    if (req.method !== "POST") return this.json(res, 405, { error: "Method not allowed. Use POST." }, { allow: "POST" });
    if (req.headers.origin !== this.publicUrl) return this.json(res, 403, { error: "Wrong origin." });
    if (!this.requests.hit(ip)) return this.json(res, 429, { error: "Too many requests. Try again later." });
    const query = (await this.body(req))?.oauth_query;
    // The choice ends at its first use, also when that use fails.
    const cookie = this.readAllowCookie(req);
    const user = name === "allow" ? await this.auth.user(req) : undefined;
    const allowed = name === "allow" && this.choices.use(cookie, typeof query === "string" ? query : "", user?.signedInAt ?? 0);
    const request = typeof query === "string" ? await this.auth.request(query) : undefined;

    if (name === "allow") {
      const clear = this.setAllowCookie("", 0);
      const url = allowed && user && request ? await this.auth.allow(req, query as string) : undefined;
      if (!url) return this.json(res, 409, { error: "Click Allow to go on.", code: "ask" }, clear);
      this.log({ event: "agent_allowed", oneClick: true });
      return this.json(res, 200, { url }, clear);
    }
    if (!request) return this.json(res, 410, { error: "The request has expired. Start again from the app.", code: "expired" });
    if (name === "preallow") return this.json(res, 200, { ok: true }, this.setAllowCookie(this.choices.keep(query as string), ALLOW_TTL_MS / 1000));
    this.json(res, 200, request);
  }

  /** The account of a signed-in person. A new person gets one here. Undefined when it cannot be stored now. */
  private accountOf(user: SignedInUser): Promise<Account | undefined> {
    return this.store.personAccount(user.id).catch((error: unknown) => {
      this.log({ level: "error", event: "store_write_failed", error: (error as Error).message });
      return undefined;
    });
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).byteLength;
      if (total > MAX_BODY_BYTES) return undefined;
      chunks.push(chunk as Buffer);
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** A write with the session cookie: from this origin only. */
  private async signedIn(req: IncomingMessage, res: ServerResponse): Promise<SignedInUser | undefined> {
    if (req.method === "POST" && req.headers.origin !== this.publicUrl) {
      this.json(res, 403, { error: "Wrong origin." });
      return undefined;
    }
    const user = await this.auth.user(req);
    if (!user) this.json(res, 401, { error: "Not signed in." });
    return user;
  }

  /** Handles the request when the path is one of this class. Returns false for other paths. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string, ip: string): Promise<boolean> {
    const page = this.pages.get(path);
    if (page) {
      if (req.method !== "GET" && req.method !== "HEAD") return this.json(res, 405, { error: "Method not allowed." }), true;
      res.writeHead(200, page.headers).end(page.body);
      return true;
    }
    const asset = this.assets.get(path);
    if (asset) {
      res.writeHead(200, { "content-type": asset.type, "cache-control": "no-cache", "x-content-type-options": "nosniff" }).end(asset.body);
      return true;
    }

    if (path === "/connect/start") {
      if (req.method !== "POST") return this.json(res, 405, { error: "Method not allowed. Use POST." }), true;
      if (!this.limiter.hit(ip)) return this.json(res, 429, { error: "Too many requests. Try again later." }), true;
      const deviceKey = (await this.body(req))?.deviceKey;
      const started = typeof deviceKey === "string" && DEVICE_KEY_PATTERN.test(deviceKey) ? this.store.startConnect(deviceKey) : undefined;
      if (!started) return this.json(res, 404, { error: "This browser is not linked to a Cosmos account. Open cosmos.so and sign in first." }), true;
      this.log({ event: "connect_started" });
      // The ticket goes in the fragment: a fragment is not sent to a server and is not in a log.
      this.json(res, 200, { ok: true, username: started.username, url: `${this.publicUrl}/connect#${started.ticket}` });
      return true;
    }

    if (path === "/connect/state") {
      if (req.method !== "POST") return this.json(res, 405, { error: "Method not allowed. Use POST." }), true;
      if (!this.limiter.hit(ip)) return this.json(res, 429, { error: "Too many requests. Try again later." }), true;
      const deviceKey = (await this.body(req))?.deviceKey;
      const connected = typeof deviceKey === "string" && DEVICE_KEY_PATTERN.test(deviceKey) ? this.store.connected(deviceKey) : undefined;
      if (connected === undefined) return this.json(res, 404, { error: "This browser is not linked to a Cosmos account." }), true;
      this.json(res, 200, { ok: true, connected });
      return true;
    }

    if (!path.startsWith("/account/api/")) return false;
    const name = path.slice("/account/api/".length);

    if (name === "request" || name === "preallow" || name === "allow") return await this.oauthStep(req, res, name, ip), true;

    if (name === "me") {
      if (req.method !== "GET") return this.json(res, 405, { error: "Method not allowed." }), true;
      const user = await this.auth.user(req);
      if (!user) return this.json(res, 200, { user: null }), true;
      const account = await this.accountOf(user);
      if (!account) return this.json(res, 503, { error: "The server cannot store your account now. Try again later." }), true;
      this.json(res, 200, {
        user: { email: user.email, name: user.name },
        cosmos: account.cosmos ? { username: account.cosmos.username, token: Boolean(account.token), devices: account.devices.length } : null,
        // The browsers with the extension that save to this vault.
        devices: account.devices.map(({ name: device, lastSeen }) => ({ name: device, lastSeen })),
        ...(await this.vault.usage(account.owner)),
        clients: (await this.auth.grants(user.id)).map((grant) => ({ ...grant, lastSeen: this.store.agentSeen(account.owner, user.id, grant.clientId) ?? null })),
        mcpUrl: this.auth.resource,
        tokenMinutes: ACCESS_TOKEN_SECONDS / 60,
      });
      return true;
    }

    if (name === "vault") {
      if (req.method !== "GET") return this.json(res, 405, { error: "Method not allowed." }), true;
      const user = await this.auth.user(req);
      if (!user) return this.json(res, 401, { error: "Not signed in." }), true;
      const owner = (await this.accountOf(user))?.owner;
      if (!owner) return this.json(res, 503, { error: "The server cannot store your account now. Try again later." }), true;
      const { usedBytes, limitBytes } = await this.vault.usage(owner);
      const all = await this.vault.list(owner);
      const after = new URL(req.url ?? "/", "http://localhost").searchParams.get("after");
      // The cursor is the time and the id of the last item shown. When that item is deleted,
      // the time still gives the position.
      const cursor = /^(\d{1,16})\.(t\d{15})$/.exec(after ?? "");
      const found = cursor ? all.findIndex((item) => item.id === cursor[2]) : -1;
      const older = cursor && found < 0 ? all.findIndex((item) => Date.parse(item.savedAt) < Number(cursor[1])) : -1;
      const start = !cursor ? 0 : found >= 0 ? found + 1 : older >= 0 ? older : all.length;
      const page = all.slice(start, start + VAULT_PAGE_SIZE);
      this.json(res, 200, {
        linked: true,
        total: all.length,
        usedBytes,
        limitBytes,
        next: start + page.length < all.length ? `${Date.parse(page[page.length - 1]!.savedAt)}.${page[page.length - 1]!.id}` : null,
        // Relative links: the page is on this origin.
        items: page.map((item) => ({
          id: item.id,
          kind: item.kind,
          mime: item.mime,
          width: item.width,
          height: item.height,
          site: item.site,
          pageUrl: item.pageUrl,
          pageTitle: item.pageTitle,
          description: item.description,
          savedAt: item.savedAt,
          thumb: thumbUrl("", owner, item),
          file: fileUrl("", owner, item),
        })),
      });
      return true;
    }

    if (req.method !== "POST") return this.json(res, 405, { error: "Method not allowed. Use POST." }), true;
    const user = await this.signedIn(req, res);
    if (!user) return true;
    const body = await this.body(req);
    if (!body) return this.json(res, 400, { error: "The body must be a JSON object." }), true;

    if (name === "device-code") {
      if (!this.codes.hit(user.id)) return this.json(res, 429, { error: "Too many requests. Try again later." }), true;
      return this.json(res, 200, { code: this.store.createDeviceCode(user.id), expiresIn: DEVICE_CODE_TTL_MS / 1000 }), true;
    }

    if (name === "connect") {
      const ticket = body.ticket;
      if (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket)) return this.json(res, 400, { error: "No ticket." }), true;
      if (!this.limiter.hit(ip)) return this.json(res, 429, { error: "Too many requests. Try again later." }), true;
      if (body.confirm !== true) {
        const account = this.store.peekConnect(ticket);
        if (!account?.cosmos) return this.json(res, 410, { error: "expired" }), true;
        return this.json(res, 200, { username: account.cosmos.username, email: user.email, current: this.store.accountOfUser(user.id)?.cosmos?.username ?? null }), true;
      }
      let account;
      try {
        account = await this.store.confirmConnect(ticket, user.id);
      } catch (error) {
        if (error instanceof OtherVaultError) return this.json(res, 409, { error: error.message, code: "other_vault" }), true;
        this.log({ level: "error", event: "store_write_failed", error: error instanceof Error ? error.message : String(error) });
        return this.json(res, 503, { error: "The server could not store the link. Start again from the extension." }), true;
      }
      if (!account) return this.json(res, 410, { error: "expired" }), true;
      this.log({ event: "connected", users: account.users.length });
      return this.json(res, 200, { ok: true, username: account.cosmos?.username ?? null }), true;
    }

    if (name === "unlink") {
      const changed = this.store.unlinkCosmos(user.id);
      try {
        await this.store.save();
      } catch (error) {
        this.log({ level: "error", event: "store_write_failed", error: error instanceof Error ? error.message : String(error) });
        return this.json(res, 503, { error: "The server could not store the change." }), true;
      }
      this.log({ event: "cosmos_unlinked", changed });
      return this.json(res, 200, { ok: true }), true;
    }

    if (name === "vault/delete") {
      const owner = this.store.accountOfUser(user.id)?.owner;
      const id = body.id;
      if (!owner || typeof id !== "string" || !OWN_ID_PATTERN.test(id)) return this.json(res, 404, { error: "Not found." }), true;
      const removed = await this.vault.remove(owner, id);
      if (removed) this.log({ event: "vault_removed" });
      return this.json(res, removed ? 200 : 404, removed ? { ok: true } : { error: "Not found." }), true;
    }

    if (name === "revoke") {
      const clientId = body.clientId;
      if (typeof clientId !== "string" || clientId.length > 2048) return this.json(res, 400, { error: "No client." }), true;
      await this.auth.revoke(user.id, clientId);
      this.store.forgetAgent(user.id, clientId);
      await this.store.save().catch((error: unknown) => this.log({ level: "error", event: "store_write_failed", error: (error as Error).message }));
      this.log({ event: "grant_revoked" });
      return this.json(res, 200, { ok: true }), true;
    }

    return this.json(res, 404, { error: "Not found." }), true;
  }
}
