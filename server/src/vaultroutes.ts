// HTTP routes of the own vault.
//
//   POST /vault/upload               the extension sends one copied file (header x-device-key). An old
//                                    extension also sends x-username, and both must then match.
//   GET  /vault/f/<owner>/<fileKey>  the file. The key in the link is the secret.
//   GET  /vault/t/<owner>/<fileKey>.jpg  its still image

import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fromWebPage, NOT_CONNECTED } from "./deviceroutes.js";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, SMALL_LONG_EDGE, OwnVault, parseUploadMeta, VaultError, type OwnItem, type UploadMeta } from "./ownvault.js";
import { RateLimiter } from "./ratelimit.js";
import type { Account, LinkStore } from "./store.js";

type Log = (fields: Record<string, unknown>) => void;

const MAX_META_CHARS = 16 * 1024;
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

/** Headers for stored files: they come from other sites, so a browser must never run them as a page of this origin. */
const FILE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "private, max-age=31536000, immutable",
};

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(value));
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

/** Passes at most `limit` bytes, then fails. */
function cap(limit: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.byteLength;
      done(total > limit ? new VaultError(413, `The file is larger than ${limit / 1024 / 1024} MB.`, "too_large") : null, chunk);
    },
  });
}

export class VaultRoutes {
  /** Uploads per account. */
  private readonly uploads = new RateLimiter(Number(process.env.UPLOAD_RATE_LIMIT ?? 300), 60 * 60_000);

  constructor(
    private readonly vault: OwnVault,
    private readonly store: LinkStore,
    private readonly keyFailures: RateLimiter,
    private readonly log: Log,
  ) {}

  /** True when the path belongs to these routes and the response was sent. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string, ip: string): Promise<boolean> {
    if (path === "/vault/upload") {
      if (req.method !== "POST") json(res, 405, { error: "Method not allowed. Use POST." }, { allow: "POST" });
      else await this.upload(req, res, ip);
      return true;
    }
    const match = /^\/vault\/(f|t)\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{43})(\.jpg)?$/.exec(path);
    if (!match) return false;
    const [, type, owner, fileKey, suffix] = match;
    if ((type === "t") !== (suffix === ".jpg")) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      json(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
      return true;
    }
    let item = await this.vault.byKey(owner!, fileKey!).catch(() => undefined);
    if (!item) {
      json(res, 404, { error: "Not found." });
      return true;
    }
    if (type === "t") {
      // A grid asks for a small width and gets the small still image.
      const width = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("w") ?? 0);
      const small = width > 0 && width <= SMALL_LONG_EDGE;
      await this.send(req, res, small ? this.vault.smallThumbPath(owner!, item) : this.vault.thumbPath(owner!, item), "image/jpeg", true);
      return true;
    }
    // A job can replace the file with its smaller copy between the look and the read: look again.
    if (!(await stat(this.vault.mediaPath(owner!, item)).then(() => true, () => false))) item = (await this.vault.byKey(owner!, fileKey!).catch(() => undefined)) ?? item;
    await this.send(req, res, this.vault.mediaPath(owner!, item), item.mime, true, `tasteref-${item.id}.${item.ext}`, item);
    return true;
  }

  private account(req: IncomingMessage, ip: string): Account | undefined | "blocked" {
    if (this.keyFailures.blocked(ip)) return "blocked";
    const account = this.accountNow(req);
    if (!account) this.keyFailures.hit(ip);
    return account;
  }

  /** The account of the key in the request. Only an old extension names the Cosmos user too. */
  private accountNow(req: IncomingMessage): Account | undefined {
    const username = req.headers["x-username"];
    const key = header(req, "x-device-key");
    if (!key || key.length > 256) return undefined;
    if (username === undefined) return this.store.accountOfKey(key, this.log)?.account;
    return typeof username === "string" && USERNAME_PATTERN.test(username) ? this.store.authenticate(username, key, this.log) : undefined;
  }

  private async upload(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (fromWebPage(req)) return json(res, 403, { error: "Only the TasteRef extension can use this address.", code: "wrong_origin" }, { connection: "close" });
    const account = this.account(req, ip);
    if (account === "blocked") return json(res, 429, { error: "Too many requests with a wrong key. Try again later.", code: "rate_limited" }, { "retry-after": "900" });
    if (!account) return json(res, 401, NOT_CONNECTED);
    if (!this.uploads.hit(account.owner)) return json(res, 429, { error: "Too many saves. Try again later.", code: "rate_limited" }, { "retry-after": "900" });

    let meta: UploadMeta;
    try {
      const raw = header(req, "x-meta");
      if (!raw || raw.length > MAX_META_CHARS) throw new VaultError(400, "x-meta is missing or too long.");
      meta = parseUploadMeta(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    } catch (error) {
      return json(res, 400, { error: error instanceof VaultError ? error.message : "x-meta must be base64url JSON.", code: "bad_request" });
    }
    const limit = meta.kind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    const declared = Number(header(req, "content-length") || 0);
    if (declared > limit) return json(res, 413, { error: `The file is larger than ${limit / 1024 / 1024} MB.`, code: "too_large" }, { connection: "close" });
    try {
      // Before the bytes come in, because they are written to the same disk.
      await this.vault.needRoom();
    } catch (error) {
      if (!(error instanceof VaultError)) throw error;
      return json(res, error.status, { error: error.message, code: error.code }, { connection: "close" });
    }

    const temporary = join(await this.vault.tempDir(), randomBytes(12).toString("hex"));
    try {
      await pipeline(req, cap(limit), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      if (res.headersSent || res.destroyed) return;
      if (error instanceof VaultError) return json(res, error.status, { error: error.message, code: error.code }, { connection: "close" });
      return json(res, 400, { error: "The upload did not finish.", code: "bad_request" }, { connection: "close" });
    }
    try {
      const { item, existed } = await this.vault.add(account.owner, meta, temporary, () => this.accountNow(req)?.owner === account.owner);
      this.log({ event: "vault_saved", kind: item.kind, bytes: item.bytes, existed });
      json(res, 200, { ok: true, id: item.id, existed });
    } catch (error) {
      if (error instanceof VaultError) return json(res, error.status, { error: error.message, code: error.code });
      this.log({ level: "error", event: "vault_save_failed", error: (error as Error).message.slice(0, 200) });
      json(res, 500, { error: "The server could not store the file.", code: "unavailable" });
    }
  }

  /** Sends a file, with one byte range when the client asks for it (a video player does). */
  private async send(req: IncomingMessage, res: ServerResponse, file: string, mime: string, inline: boolean, name?: string, item?: OwnItem): Promise<void> {
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return json(res, 404, { error: "Not found." });
    }
    const headers: Record<string, string> = {
      ...FILE_HEADERS,
      "content-type": mime,
      "accept-ranges": "bytes",
      "content-disposition": `${inline ? "inline" : "attachment"}${name ? `; filename="${name}"` : ""}`,
    };
    // The link stays the same when a smaller copy replaces the file. So a player must not join parts of
    // two files, and nobody may keep the file before that.
    const etag = item && `"${item.id}-${size}"`;
    if (etag) headers.etag = etag;
    if (item?.pending !== undefined) headers["cache-control"] = "private, no-store";
    const ifRange = header(req, "if-range");
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(header(req, "range"));
    if (range && (range[1] || range[2]) && (!ifRange || ifRange === etag)) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else {
        start = Math.max(size - Number(range[2]), 0);
      }
      if (!(start <= end) || start >= size) {
        res.writeHead(416, { ...FILE_HEADERS, "content-range": `bytes */${size}` }).end();
        return;
      }
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["content-length"] = String(end - start + 1);
    res.writeHead(status, headers);
    if (req.method === "HEAD" || size === 0) return void res.end();
    await pipeline(createReadStream(file, { start, end }), res).catch(() => undefined);
  }
}

export type { OwnItem };
