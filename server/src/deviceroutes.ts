// The routes of the browser extension. Each call has the header x-device-key.
//
//   POST /device {code, name}  connects a browser: adds its key to the vault of the person who made the code
//   GET  /device               the state of that vault for the extension
//   POST /copy                 downloads a picture for the clipboard, and saves it
//
// A web page can never call them: a request with the origin of a web page is refused, and no route
// answers a CORS question. The extension has host access to this server, so it needs none.
//
// Errors are {error, code}. Never log a device key, a code or the address of a copy.

import { randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Auth } from "./auth.js";
import { DownloadError, type Downloader } from "./download.js";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, parseUploadMeta, VaultError, type CheckedFile, type OwnVault, type UploadMeta } from "./ownvault.js";
import { RateLimiter } from "./ratelimit.js";
import { OtherVaultError, TooManyDevicesError, type Account, type LinkStore } from "./store.js";

type Log = (fields: Record<string, unknown>) => void;

export const DEVICE_KEY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_COPIES = 6;
const MAX_COPIES_PER_KEY = 3;
const HOUR = 60 * 60_000;

export const NOT_CONNECTED = { error: "This browser is not connected. Sign in on the TasteRef site to connect it.", code: "not_connected" };

/** True for a request from a web page. The extension sends its own origin, and a helper program sends none. */
export function fromWebPage(req: IncomingMessage): boolean {
  const { origin } = req.headers;
  return origin !== undefined && !/^(chrome|moz|safari-web)-extension:\/\/[A-Za-z0-9-]+$/.test(origin);
}

export function deviceKey(req: IncomingMessage): string | undefined {
  const value = req.headers["x-device-key"];
  return typeof value === "string" && DEVICE_KEY_PATTERN.test(value) ? value : undefined;
}

export function deviceName(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "";
}

export class DeviceRoutes {
  private readonly states = new RateLimiter(Number(process.env.DEVICE_RATE_LIMIT ?? 1000), 15 * 60_000);
  private readonly copiesOfKey = new RateLimiter(Number(process.env.COPY_RATE_LIMIT ?? 300), HOUR);
  private readonly copiesOfIp = new RateLimiter(Number(process.env.COPY_IP_RATE_LIMIT ?? 600), HOUR);
  private readonly running = new Map<string, number>();
  private copies = 0;

  constructor(
    private readonly store: LinkStore,
    private readonly vault: OwnVault,
    private readonly auth: () => Auth | undefined,
    private readonly downloader: Downloader,
    private readonly connects: RateLimiter,
    private readonly keyFailures: RateLimiter,
    private readonly log: Log,
  ) {}

  private json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }).end(JSON.stringify(value));
  }

  private tooMany(res: ServerResponse): void {
    this.json(res, 429, { error: "Too many requests. Try again later.", code: "rate_limited" }, { "retry-after": "900" });
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).byteLength;
      if (total > MAX_BODY_BYTES) return undefined;
      chunks.push(chunk as Buffer);
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** True when the path belongs to these routes and the response was sent. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string, ip: string): Promise<boolean> {
    if (path !== "/device" && path !== "/copy") return false;
    const allowed = path === "/copy" ? ["POST"] : ["GET", "POST"];
    if (!allowed.includes(req.method ?? "")) this.json(res, 405, { error: "Method not allowed.", code: "bad_method" }, { allow: allowed.join(", ") });
    else if (fromWebPage(req)) this.json(res, 403, { error: "Only the TasteRef extension can use this address.", code: "wrong_origin" });
    else if (path === "/copy") await this.copy(req, res, ip);
    else if (req.method === "POST") await this.connect(req, res, ip);
    else await this.state(req, res, ip);
    return true;
  }

  private async state(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (!this.states.hit(ip)) return this.tooMany(res);
    const key = deviceKey(req);
    const found = key ? this.store.accountOfKey(key, this.log) : undefined;
    const state = found?.user ? await this.describe(found.account, found.user) : undefined;
    this.json(res, state ? 200 : 401, state ?? NOT_CONNECTED);
  }

  private async describe(account: Account, user: string): Promise<Record<string, unknown> | undefined> {
    const auth = this.auth();
    const email = await auth?.email(user);
    if (!auth || !email) return undefined;
    const grants = await auth.grants(user);
    return {
      ok: true,
      email,
      cosmos: account.cosmos?.username ?? null,
      // null: the person allowed the agent, and it has not called yet.
      agents: grants.map(({ name, clientId }) => ({ name, lastSeen: this.store.agentSeen(account.owner, user, clientId) ?? null })),
      ...(await this.vault.usage(account.owner)),
    };
  }

  private async connect(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (!this.connects.hit(ip)) return this.tooMany(res);
    const key = deviceKey(req);
    if (!key) return this.json(res, 400, { error: "x-device-key must be 32 to 128 characters of A-Z, a-z, 0-9, - and _.", code: "bad_request" });
    const body = await this.body(req);
    if (!body) return this.json(res, 400, { error: "The body must be a JSON object.", code: "bad_request" });
    const expired = () => this.json(res, 410, { error: "The code has expired or was used. Reload the TasteRef page to try again.", code: "code_expired" });
    if (typeof body.code !== "string" || !CODE_PATTERN.test(body.code)) return expired();
    let account: Account | undefined;
    try {
      account = await this.store.connectDevice(body.code, key, deviceName(body.name) || "Unnamed browser");
    } catch (error) {
      if (error instanceof OtherVaultError) return this.json(res, 409, { error: error.message, code: "other_vault" });
      if (error instanceof TooManyDevicesError) return this.json(res, 409, { error: error.message, code: "too_many_devices" });
      this.log({ level: "error", event: "store_write_failed", error: (error as Error).message });
      return this.json(res, 503, { error: "The server could not store the connection. Try again.", code: "unavailable" });
    }
    if (!account) return expired();
    this.log({ event: "device_connected", devices: account.devices.length });
    const user = this.store.accountOfKey(key, this.log)?.user;
    const state = user ? await this.describe(account, user) : undefined;
    this.json(res, state ? 200 : 401, state ?? NOT_CONNECTED);
  }

  private async copy(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (this.keyFailures.blocked(ip)) return this.tooMany(res);
    const key = deviceKey(req);
    const account = key ? this.store.accountOfKey(key, this.log)?.account : undefined;
    if (!key || !account) {
      this.keyFailures.hit(ip);
      return this.json(res, 401, NOT_CONNECTED);
    }
    if (!this.copiesOfIp.hit(ip) || !this.copiesOfKey.hit(key)) return this.tooMany(res);

    const body = await this.body(req);
    let meta: UploadMeta;
    try {
      if (!body || typeof body.url !== "string") throw new VaultError(400, "url is missing.");
      meta = parseUploadMeta({ ...body, sourceUrl: body.url });
    } catch (error) {
      return this.json(res, 400, { error: error instanceof VaultError ? error.message : "The request is not valid.", code: "bad_request" });
    }
    // An element of Cosmos is not saved here, so this is the only trace of the copy. It does not wait
    // for the download: the extension can stop waiting and copy the pixels of the screen.
    const element = typeof body!.elementId === "string" && /^\d{1,19}$/.test(body!.elementId) ? body!.elementId : undefined;
    if (element) await this.vault.noteCopy(account.owner, element, () => this.store.accountOfKey(key, this.log)?.account.owner === account.owner);
    const mine = this.running.get(key) ?? 0;
    if (this.copies >= MAX_COPIES || mine >= MAX_COPIES_PER_KEY) return this.json(res, 503, { error: "The server is busy. Try again in a moment.", code: "busy" });
    this.copies += 1;
    this.running.set(key, mine + 1);
    try {
      await this.fetchAndSave(res, { key, owner: account.owner, meta, url: body!.url as string, save: body!.save !== false });
    } finally {
      this.copies -= 1;
      const left = this.running.get(key)! - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
    }
  }

  private async fetchAndSave(res: ServerResponse, copy: { key: string; owner: string; meta: UploadMeta; url: string; save: boolean }): Promise<void> {
    const { key, owner, meta } = copy;
    const started = Date.now();
    // The extension stopped waiting and sends the pixels of the screen for this id: save nothing after that.
    let left = false;
    res.on("close", () => (left = !res.writableFinished));
    const file = join(await this.vault.tempDir(), randomBytes(12).toString("hex"));
    let checked: CheckedFile | undefined;
    try {
      let bytes: Buffer;
      try {
        await this.downloader.toFile(copy.url, file, meta.kind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES, meta.pageUrl);
        checked = await this.vault.check(meta.kind, file);
        bytes = await readFile(checked.frame ?? file);
      } catch (error) {
        if (error instanceof VaultError && error.code === "busy") return this.json(res, error.status, { error: error.message, code: error.code });
        if (!(error instanceof DownloadError) && !(error instanceof VaultError)) this.log({ level: "error", event: "copy_failed", error: (error as Error).message.slice(0, 200) });
        const reason = error instanceof DownloadError ? error.message : error instanceof VaultError ? "it is not a picture or video that the vault keeps" : "the server had a problem";
        this.log({ event: "copy_refused", kind: meta.kind, reason: error instanceof DownloadError ? "download" : "type", ms: Date.now() - started });
        return this.json(res, 422, { error: `The server could not get the original: ${reason}.`, code: "fetch_failed" });
      }

      let saved = "0";
      if (copy.save) {
        try {
          const { existed } = await this.vault.add(owner, meta, file, () => !left && this.store.accountOfKey(key, this.log)?.account.owner === owner, checked);
          saved = existed ? "existed" : "1";
        } catch (error) {
          const code = error instanceof VaultError ? error.code : undefined;
          if (code === "not_connected") return left ? undefined : this.json(res, 401, NOT_CONNECTED);
          if (code === "id_used") return this.json(res, 409, { error: (error as Error).message, code });
          if (code === "vault_full") saved = "full";
          else if (code !== "busy" && code !== "server_full") this.log({ level: "error", event: "vault_save_failed", error: (error as Error).message.slice(0, 200) });
        }
      }
      this.log({ event: "copied", kind: meta.kind, bytes: bytes.byteLength, saved, ms: Date.now() - started });
      if (left) return;
      res
        .writeHead(200, {
          "content-type": checked.frame ? "image/jpeg" : checked.type.mime,
          "content-length": String(bytes.byteLength),
          "x-saved": saved,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "cross-origin-resource-policy": "same-origin",
        })
        .end(bytes);
    } finally {
      await unlink(file).catch(() => undefined);
      if (checked?.frame) await unlink(checked.frame).catch(() => undefined);
    }
  }
}
