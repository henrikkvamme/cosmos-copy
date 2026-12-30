// The own vault: references that the user copied on sites other than Cosmos. The server keeps the
// file, a still image and what the page said about it. An agent writes the description later.
//
// Layout, per owner (the owner id of the account, see store.ts):
//   DATA_DIR/vault/<owner>/items.json      the list, newest first
//   DATA_DIR/vault/<owner>/media/<id>.<ext> the stored file
//   DATA_DIR/vault/<owner>/thumb/<id>.jpg   a still image, long edge at most 1568 px
//   DATA_DIR/vault/<owner>/look/<id>        what the picture shows, 768 bytes, see understand.ts
//
// The stored file is a smaller copy of what the user copied, see compress.ts, or the original when
// that is smaller. A picture is made smaller before the save answers. A video and an animated picture
// are stored as they are, with "pending" in the list, and one job at a time replaces them later.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { compressPicture, compressVideo, MAX_PIXELS } from "./compress.js";
import type { Reference } from "./cosmos.js";
import type { DiskGuard, VaultLimits } from "./limits.js";
import { writeFileAtomic } from "./store.js";
import { dot, KINDS, kindOf, LOOK_CLOSEST, LOOK_MIN, LOOK_SURE, LOOK_VERSION, packVector, unpackVector, type Understanding } from "./understand.js";

export const OWN_ID_PATTERN = /^t\d{15}$/;
export const OWNER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const FILE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The link to a still image of the own vault, on any origin of this server. */
export const OWN_THUMB_URL = /^https?:\/\/[^/]+\/vault\/t\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{43}\.jpg(?:\?[^#]*)?$/;

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_ITEMS = 5_000;
const THUMB_LONG_EDGE = 1568;
/** A second, small still image for grids. */
export const SMALL_LONG_EDGE = 640;
const FFMPEG_TIMEOUT_MS = 20_000;
/** A job that ends the server each time must not run for ever. */
const MAX_JOB_STARTS = 3;
const MAX_TEXT = 300;
const MAX_URL = 2_000;
const MAX_DESCRIPTION = 600;
const MAX_TAGS = 20;
const MAX_TAG = 40;

type Log = (fields: Record<string, unknown>) => void;

/** The file types the vault keeps. The type comes from the bytes, never from the sender. */
const IMAGE_TYPES: Record<string, { ext: string; mime: string }> = {
  jpeg: { ext: "jpg", mime: "image/jpeg" },
  png: { ext: "png", mime: "image/png" },
  webp: { ext: "webp", mime: "image/webp" },
  gif: { ext: "gif", mime: "image/gif" },
  avif: { ext: "avif", mime: "image/avif" },
};
const VIDEO_TYPES: Record<string, { ext: string; mime: string }> = {
  mp4: { ext: "mp4", mime: "video/mp4" },
  webm: { ext: "webm", mime: "video/webm" },
  mov: { ext: "mov", mime: "video/quicktime" },
};

const MAX_WORKING = 2;
const MAX_WAITING = 16;
// The copy ids of one file. Older extensions put them on the picture, so every one stays valid.
const MAX_ALIASES = 5000;

export interface OwnItem {
  id: string;
  kind: "image" | "video";
  ext: string;
  mime: string;
  /** The size of the stored file. */
  bytes: number;
  /** The hash of the original file, also when a smaller copy is stored: the same file copied twice is found. */
  sha256: string;
  width?: number;
  height?: number;
  /** The page the user was on. */
  pageUrl?: string;
  pageTitle?: string;
  /** The host name of the page, such as "dribbble.com". */
  site?: string;
  alt?: string;
  /** The address of the media file on that site. */
  sourceUrl?: string;
  savedAt: string;
  /** The secret in the links to the file and its still image. */
  fileKey: string;
  /** Written by an agent that looked at the image. */
  description?: string;
  tags?: string[];
  /** This server looked at the picture (or the still image of the video): the version of the model, and the kind when it is sure, such as "logo". */
  look?: { v: number; kind?: string };
  /** Ids of later copies of the same bytes. */
  aliases?: string[];
  /** The name of the stored file in media/, when it is not `<id>.<ext>`. */
  file?: string;
  /** The original is stored and waits for its smaller copy. The number of times that the job started. */
  pending?: number;
}

/** What the bytes of a file say about it. */
export interface CheckedFile {
  type: { ext: string; mime: string };
  sha256: string;
  width: number;
  height: number;
  animated: boolean;
  /** An animation that a smaller copy would stop, so the original is kept. */
  keep?: true;
  /** A video: its still frame, a JPEG file next to the file. The caller of check() deletes it. */
  frame?: string;
}

/** The result of a search, each list best first. */
export interface OwnMatches {
  sure: OwnItem[];
  maybe: OwnItem[];
}

/** One copy with the extension: a reference of this vault, or an element of Cosmos. */
export interface Copy {
  id: string;
  at: string;
}

const MAX_COPIED = 30;

export interface Usage {
  references: number;
  usedBytes: number;
  limitBytes: number;
}

interface ItemsFile {
  version: 1;
  items: OwnItem[];
}

export interface UploadMeta {
  id: string;
  kind: "image" | "video";
  pageUrl?: string;
  pageTitle?: string;
  alt?: string;
  sourceUrl?: string;
}

export class VaultError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = "bad_file",
  ) {
    super(message);
  }
}

function cleanText(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_URL) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the upload description that the extension sent. Throws on a wrong shape. */
export function parseUploadMeta(raw: unknown): UploadMeta {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof value.id !== "string" || !OWN_ID_PATTERN.test(value.id)) throw new VaultError(400, "id must be t and 15 digits.");
  if (value.kind !== "image" && value.kind !== "video") throw new VaultError(400, "kind must be image or video.");
  return {
    id: value.id,
    kind: value.kind,
    pageUrl: cleanUrl(value.pageUrl),
    pageTitle: cleanText(value.pageTitle),
    alt: cleanText(value.alt),
    sourceUrl: cleanUrl(value.sourceUrl),
  };
}

function run(command: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error) => (error ? reject(error) : resolve()));
  });
}

/** The container type of a video, from its first bytes. */
function videoType(head: Buffer): { ext: string; mime: string } | undefined {
  if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp") {
    return head.toString("latin1", 8, 10) === "qt" ? VIDEO_TYPES.mov : VIDEO_TYPES.mp4;
  }
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return VIDEO_TYPES.webm;
  return undefined;
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file, { start: 0, end: bytes - 1 })) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** True for an animated PNG: it has an "acTL" chunk before the picture data. sharp sees only its first frame. */
async function isAnimatedPng(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(8);
    // Chunks that can stand before the picture data are few. A colour profile can be large, so jump from one to the next.
    for (let at = 8, chunks = 0; chunks < 200; chunks++) {
      if ((await handle.read(head, 0, 8, at)).bytesRead < 8) return false;
      const type = head.toString("latin1", 4, 8);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
      at += head.readUInt32BE(0) + 12;
    }
    return false;
  } finally {
    await handle.close();
  }
}

async function makeThumb(input: string | Buffer, target: string, longEdge = THUMB_LONG_EDGE): Promise<void> {
  const data = await sharp(input, { limitInputPixels: MAX_PIXELS, animated: false })
    .rotate()
    .resize({ width: longEdge, height: longEdge, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer();
  await writeFileAtomic(target, data);
}

function usedBytes(items: OwnItem[]): number {
  return items.reduce((sum, item) => sum + item.bytes, 0);
}

function siteOf(pageUrl: string | undefined): string | undefined {
  try {
    return pageUrl ? new URL(pageUrl).hostname.replace(/^www\./, "") : undefined;
  } catch {
    return undefined;
  }
}

export function sizeText(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${Math.round(mb)} MB`;
}

export class OwnVault {
  private readonly root: string;
  private readonly files = new Map<string, ItemsFile>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private working = 0;
  private readonly waiting: Array<() => void> = [];
  /** False when ffmpeg is missing: videos are then refused. */
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  /** The number of threads of the one job that makes a video smaller. */
  ffmpegThreads = Math.min(Math.max(Math.trunc(Number(process.env.VAULT_FFMPEG_THREADS ?? 2)) || 2, 1), 64);
  private readonly jobs: { owner: string; id: string }[] = [];
  private job: { owner: string; id: string; stop: AbortController } | undefined;
  private stopped = false;
  private readonly toLook: { owner: string; id: string }[] = [];
  private looking = false;
  /** What the pictures of an owner show, read from look/ on the first search. */
  private readonly looks = new Map<string, Map<string, Float32Array>>();

  constructor(
    dataDir: string,
    private readonly log: Log,
    private readonly limits: VaultLimits,
    private readonly disk: DiskGuard,
    private readonly understanding?: Understanding,
  ) {
    this.root = join(dataDir, "vault");
  }

  private dir(owner: string): string {
    if (!OWNER_PATTERN.test(owner)) throw new VaultError(400, "Unknown owner.");
    return join(this.root, owner);
  }

  mediaPath(owner: string, item: OwnItem): string {
    return join(this.dir(owner), "media", item.file ?? `${item.id}.${item.ext}`);
  }

  thumbPath(owner: string, item: OwnItem): string {
    return join(this.dir(owner), "thumb", `${item.id}.jpg`);
  }

  smallThumbPath(owner: string, item: OwnItem): string {
    return join(this.dir(owner), "thumb", `${item.id}.s.jpg`);
  }

  private lookPath(owner: string, id: string): string {
    return join(this.dir(owner), "look", id);
  }

  /** A directory for uploads in progress, on the same volume as the vault so a rename is atomic. */
  async tempDir(): Promise<string> {
    const dir = join(this.root, ".tmp");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Removes uploads that a crash left behind. */
  async cleanTemp(): Promise<void> {
    await rm(join(this.root, ".tmp"), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Runs the steps of one owner one after the other. */
  private queue<T>(owner: string, step: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(owner) ?? Promise.resolve();
    const next = previous.then(step, step);
    const tail = next.catch(() => undefined);
    this.queues.set(owner, tail);
    void tail.then(() => {
      if (this.queues.get(owner) === tail) this.queues.delete(owner);
    });
    return next;
  }

  private async load(owner: string): Promise<ItemsFile> {
    const cached = this.files.get(owner);
    if (cached) return cached;
    let file: ItemsFile = { version: 1, items: [] };
    try {
      const parsed = JSON.parse(await readFile(join(this.dir(owner), "items.json"), "utf8")) as ItemsFile;
      if (parsed?.version === 1 && Array.isArray(parsed.items)) file = parsed;
    } catch (error) {
      // A missing file is an empty vault. Any other failure must not turn into "empty" and then a write.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // A save can have finished while this read the file: its list is the newer one.
    const newer = this.files.get(owner);
    if (newer) return newer;
    this.files.set(owner, file);
    return file;
  }

  private async write(owner: string, file: ItemsFile): Promise<void> {
    await mkdir(this.dir(owner), { recursive: true, mode: 0o700 });
    await writeFileAtomic(join(this.dir(owner), "items.json"), JSON.stringify(file));
  }

  /** The items of an owner, newest first. The array is a copy. */
  async list(owner: string): Promise<OwnItem[]> {
    return [...(await this.load(owner)).items];
  }

  async get(owner: string, id: string): Promise<OwnItem | undefined> {
    return (await this.load(owner)).items.find((item) => item.id === id || item.aliases?.includes(id));
  }

  /** The last copies, newest first. A pasted picture has no name, so an agent finds it here by looking. */
  async copies(owner: string): Promise<Copy[]> {
    try {
      const copies = JSON.parse(await readFile(join(this.dir(owner), "copied.json"), "utf8")) as Copy[];
      return Array.isArray(copies) ? copies : [];
    } catch {
      return [];
    }
  }

  /** Puts a copy at the front of the list. It must never stop the copy itself. */
  noteCopy(owner: string, id: string, stillOwner: () => boolean = () => true): Promise<void> {
    return this.queue(owner, async () => {
      if (!stillOwner()) return;
      const copies = [{ id, at: new Date().toISOString() }, ...(await this.copies(owner)).filter((copy) => copy.id !== id)];
      await mkdir(this.dir(owner), { recursive: true, mode: 0o700 });
      await writeFileAtomic(join(this.dir(owner), "copied.json"), JSON.stringify(copies.slice(0, MAX_COPIED)));
    }).catch((error: unknown) => this.log({ level: "error", event: "copy_note_failed", error: (error as Error).message.slice(0, 200) }));
  }

  async byKey(owner: string, fileKey: string): Promise<OwnItem | undefined> {
    if (!OWNER_PATTERN.test(owner) || !FILE_KEY_PATTERN.test(fileKey)) return undefined;
    return (await this.load(owner)).items.find((item) => item.fileKey === fileKey);
  }

  limitOf(owner: string): number {
    return this.limits.overrides.get(owner) ?? this.limits.defaultBytes;
  }

  async usage(owner: string): Promise<Usage> {
    const { items } = await this.load(owner);
    return { references: items.length, usedBytes: usedBytes(items), limitBytes: this.limitOf(owner) };
  }

  /** Runs the step in the queue of the owner when the vault holds nothing, so no save can come between. */
  whenEmpty(owner: string, step: () => boolean): Promise<boolean> {
    return this.queue(owner, async () => ((await this.load(owner)).items.length === 0 ? step() : false));
  }

  /** Throws when nothing may be saved now, because the disk of the server is almost full. */
  async needRoom(): Promise<void> {
    if (!(await this.disk.hasRoom())) throw new VaultError(507, "The server has too little free disk space, so it saves nothing now. Your vault is not the reason. Try again later.", "server_full");
  }

  /** Decoding costs memory and CPU: a few at a time, and a short line. */
  private async inSlot<T>(step: () => Promise<T>): Promise<T> {
    if (this.working >= MAX_WORKING) {
      if (this.waiting.length >= MAX_WAITING) throw new VaultError(503, "The server is busy. Try again in a moment.", "busy");
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else this.working += 1;
    try {
      return await step();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.working -= 1;
    }
  }

  /** Reads the type and the size of a file from its bytes, and the still frame of a video. Throws when the vault does not keep such a file. */
  check(kind: "image" | "video", file: string): Promise<CheckedFile> {
    return this.inSlot(() => this.inspect(kind, file));
  }

  private async inspect(kind: "image" | "video", file: string): Promise<CheckedFile> {
    const { size } = await stat(file);
    const limit = kind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (size === 0) throw new VaultError(400, "The file is empty.");
    if (size > limit) throw new VaultError(413, `The file is larger than ${limit / 1024 / 1024} MB.`, "too_large");
    const sha256 = await hashFile(file);

    if (kind === "image") {
      const info = await sharp(file, { limitInputPixels: MAX_PIXELS }).metadata().catch(() => undefined);
      const type = info?.format ? IMAGE_TYPES[info.format === "heif" && info.compression === "av1" ? "avif" : info.format] : undefined;
      if (!type || !info?.width || !info.height) throw new VaultError(415, "The file is not an image that the vault keeps (JPEG, PNG, WebP, GIF, AVIF).");
      const turned = (info.orientation ?? 1) >= 5;
      return { type, sha256, width: turned ? info.height : info.width, height: turned ? info.width : info.height, animated: (info.pages ?? 1) > 1, ...(info.format === "png" && (await isAnimatedPng(file)) ? { keep: true } : {}) };
    }

    const type = videoType(await readHead(file, 16));
    if (!type) throw new VaultError(415, "The file is not a video that the vault keeps (MP4, WebM, MOV).");
    // The file comes from another site. ffmpeg reads this one local file with the demuxer of its
    // type, and no network or second input: a playlist or a reference to another file fails.
    const threads = ["-threads", String(this.ffmpegThreads)];
    const input = ["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", ...threads, "-f", type.ext === "webm" ? "matroska" : "mov"];
    const output = ["-map", "0:v:0", "-frames:v", "1", "-q:v", "3", ...threads, "-f", "image2"];
    const frame = `${file}.frame.jpg`;
    try {
      // The first frame at or after 0.5 s, else the first frame of a shorter clip.
      await run(this.ffmpeg, [...input, "-ss", "0.5", "-i", file, ...output, frame], FFMPEG_TIMEOUT_MS)
        .then(() => stat(frame))
        .catch(() => run(this.ffmpeg, [...input, "-i", file, ...output, frame], FFMPEG_TIMEOUT_MS));
      const info = await sharp(frame, { limitInputPixels: MAX_PIXELS }).metadata();
      return { type, sha256, width: info.width, height: info.height, animated: false, frame };
    } catch (error) {
      await unlink(frame).catch(() => undefined);
      this.log({ level: "error", event: "vault_poster_failed", error: (error as Error).message.slice(0, 200) });
      throw new VaultError(415, "The server could not read a frame of the video.");
    }
  }

  /**
   * Takes a finished upload (a temporary file) into the vault. The temporary file is always gone
   * after the call. The same bytes a second time return the item that exists.
   *
   * The limit counts what is stored. A picture has its final size here. A video and an animated
   * picture get smaller later, so they are taken while the vault is not full, and the original counts
   * until then. The vault can so go over its limit by one such file, and never by more.
   *
   * `checked`: the result of check() for this file, when the caller has it. Its frame stays.
   */
  async add(owner: string, meta: UploadMeta, temporary: string, stillOwner: () => boolean = () => true, checked?: CheckedFile): Promise<{ item: OwnItem; existed: boolean }> {
    const files = { thumb: `${temporary}.thumb`, small: `${temporary}.small`, packed: `${temporary}.packed` };
    let own: CheckedFile | undefined;
    try {
      await this.needRoom();
      const added = await this.inSlot(async () => {
        // The slow work runs before the queue, so one large file does not hold the other saves.
        const info = checked ?? (own = await this.inspect(meta.kind, temporary));
        const known = await this.known(owner, meta, info.sha256, stillOwner);
        if (known) return known;
        await this.needPlace(owner);
        await makeThumb(info.frame ?? temporary, files.thumb);
        await makeThumb(files.thumb, files.small, SMALL_LONG_EDGE);

        const item: OwnItem = {
          id: meta.id,
          kind: meta.kind,
          ext: info.type.ext,
          mime: info.type.mime,
          bytes: (await stat(temporary)).size,
          sha256: info.sha256,
          width: info.width,
          height: info.height,
          pageUrl: meta.pageUrl,
          pageTitle: meta.pageTitle,
          site: siteOf(meta.pageUrl),
          alt: meta.alt,
          sourceUrl: meta.sourceUrl,
          savedAt: "",
          fileKey: randomBytes(32).toString("base64url"),
        };
        let media = temporary;
        if (meta.kind === "video" || info.animated) {
          item.pending = 0;
        } else if (!info.keep) {
          const packed = await compressPicture(temporary, false).catch((error: unknown) => {
            this.log({ level: "error", event: "vault_compress_failed", kind: item.kind, error: (error as Error).message.slice(0, 200) });
            return undefined;
          });
          if (packed && packed.data.byteLength < item.bytes) {
            await writeFile(files.packed, packed.data, { mode: 0o600 });
            media = files.packed;
            Object.assign(item, { ...IMAGE_TYPES.webp, bytes: packed.data.byteLength, width: packed.width, height: packed.height });
          }
        }
        return await this.queue(owner, () => this.commit(owner, meta, item, { ...files, media }, stillOwner));
      });
      await this.noteCopy(owner, added.item.id, stillOwner);
      return added;
    } finally {
      for (const file of [temporary, files.thumb, files.small, files.packed, own?.frame]) if (file) await unlink(file).catch(() => undefined);
    }
  }

  /** The item that already has these bytes or this copy. Adds the new id to it. Runs before the slow work and again in commit(). */
  private known(owner: string, meta: UploadMeta, sha256: string, stillOwner: () => boolean): Promise<{ item: OwnItem; existed: true } | undefined> {
    return this.queue(owner, () => this.findKnown(owner, meta, sha256, stillOwner));
  }

  private async findKnown(owner: string, meta: UploadMeta, sha256: string, stillOwner: () => boolean): Promise<{ item: OwnItem; existed: true } | undefined> {
    // The upload took time. The browser can be unlinked and the account deleted since the key check.
    if (!stillOwner()) throw new VaultError(401, "This browser is not connected any more.", "not_connected");
    const file = await this.load(owner);
    const holder = file.items.find((item) => item.id === meta.id || item.aliases?.includes(meta.id));
    const same = file.items.find((item) => item.sha256 === sha256);
    if (holder && holder === same) return { item: same, existed: true };
    // The extension stopped waiting for /copy and sent the pixels of the screen for the same copy: the original is here.
    if (holder && holder.id === meta.id && meta.sourceUrl && holder.sourceUrl === meta.sourceUrl) return { item: holder, existed: true };
    if (holder) throw new VaultError(409, "A reference with this id exists.", "id_used");
    if (!same) return undefined;
    // The extension knows this copy by the new id: keep it as a second name of the item.
    // An id never stops working: at the limit the save is refused.
    if ((same.aliases?.length ?? 0) >= MAX_ALIASES) throw new VaultError(507, "This file is saved too many times.", "vault_full");
    const named: OwnItem = { ...same, aliases: [...(same.aliases ?? []), meta.id] };
    const next: ItemsFile = { version: 1, items: file.items.map((item) => (item === same ? named : item)) };
    await this.write(owner, next);
    this.files.set(owner, next);
    return { item: named, existed: true };
  }

  /** Throws when the vault is full. `bytes`: the size of a file that has its final size. */
  private async needPlace(owner: string, bytes = 0): Promise<void> {
    const { items } = await this.load(owner);
    if (items.length >= MAX_ITEMS) throw new VaultError(507, `The vault is full (${MAX_ITEMS} references). Delete some on the vault page.`, "vault_full");
    const used = usedBytes(items);
    const limit = this.limitOf(owner);
    if (used >= limit || used + bytes > limit) throw new VaultError(507, `The vault is full (${sizeText(limit)}). Delete some references on the vault page.`, "vault_full");
  }

  /** In the queue of the owner: the checks that must see each earlier save, and then the write. */
  private async commit(
    owner: string,
    meta: UploadMeta,
    item: OwnItem,
    files: { thumb: string; small: string; media: string },
    stillOwner: () => boolean,
  ): Promise<{ item: OwnItem; existed: boolean }> {
    const known = await this.findKnown(owner, meta, item.sha256, stillOwner);
    if (known) return known;
    await this.needPlace(owner, item.pending === undefined ? item.bytes : 0);
    const file = await this.load(owner);
    item.savedAt = new Date().toISOString();
    await mkdir(join(this.dir(owner), "media"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.dir(owner), "thumb"), { recursive: true, mode: 0o700 });
    await rename(files.thumb, this.thumbPath(owner, item));
    await rename(files.small, this.smallThumbPath(owner, item));
    await rename(files.media, this.mediaPath(owner, item));
    // The list is written last: files without an entry are harmless, an entry without files is not.
    const next: ItemsFile = { version: 1, items: [item, ...file.items] };
    try {
      await this.write(owner, next);
    } catch (error) {
      await unlink(this.thumbPath(owner, item)).catch(() => undefined);
      await unlink(this.smallThumbPath(owner, item)).catch(() => undefined);
      await unlink(this.mediaPath(owner, item)).catch(() => undefined);
      throw error;
    }
    this.files.set(owner, next);
    if (item.pending !== undefined) this.startJob(owner, item.id);
    this.startLook(owner, item.id);
    return { item, existed: false };
  }

  // ---- What the pictures show. One picture at a time, after the save has answered ----

  /** Looks at the pictures that nobody looked at yet: saved before this existed, or cut off by a restart. */
  async resumeLooks(): Promise<number> {
    if (!this.understanding?.ready) return 0;
    let found = 0;
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !OWNER_PATTERN.test(entry.name)) continue;
      const file = await this.load(entry.name).catch(() => undefined);
      for (const item of file?.items ?? []) {
        if (item.look?.v === LOOK_VERSION) continue;
        found += 1;
        this.startLook(entry.name, item.id);
      }
    }
    return found;
  }

  private startLook(owner: string, id: string): void {
    if (!this.understanding?.ready) return;
    this.toLook.push({ owner, id });
    if (!this.looking) void this.runLooks();
  }

  private async runLooks(): Promise<void> {
    this.looking = true;
    for (let next = this.toLook.shift(); next && !this.stopped; next = this.toLook.shift()) {
      // A picture that fails is tried again after the next start of the server. The words still find it.
      await this.look(next.owner, next.id).catch((error: unknown) => {
        if (!this.stopped) this.log({ level: "error", event: "vault_look_failed", error: (error as Error).message.slice(0, 200) });
      });
    }
    this.looking = false;
  }

  private async look(owner: string, id: string): Promise<void> {
    const seen = await this.get(owner, id);
    if (!seen || seen.look?.v === LOOK_VERSION) return;
    const packed = packVector(await this.understanding!.ofPicture(this.thumbPath(owner, seen)));
    const vector = unpackVector(packed)!;
    const kind = kindOf(vector);
    await this.queue(owner, async () => {
      const file = await this.load(owner);
      // It can be deleted since.
      if (!file.items.some((item) => item.id === id)) return;
      await mkdir(join(this.dir(owner), "look"), { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.lookPath(owner, id), packed);
      const next: ItemsFile = { version: 1, items: file.items.map((item) => (item.id === id ? { ...item, look: { v: LOOK_VERSION, ...(kind ? { kind } : {}) } } : item)) };
      await this.write(owner, next);
      this.files.set(owner, next);
      this.looks.get(owner)?.set(id, vector);
    });
  }

  private async looksOf(owner: string, items: OwnItem[]): Promise<Map<string, Float32Array>> {
    let looks = this.looks.get(owner);
    if (!looks) this.looks.set(owner, (looks = new Map()));
    const missing = items.filter((item) => item.look?.v === LOOK_VERSION && !looks.has(item.id));
    for (let at = 0; at < missing.length; at += 64) {
      await Promise.all(
        missing.slice(at, at + 64).map(async (item) => {
          const vector = await readFile(this.lookPath(owner, item.id)).then(unpackVector, () => undefined);
          if (vector) looks.set(item.id, vector);
        }),
      );
    }
    return looks;
  }

  /**
   * The items that fit a search, best first: by what the picture shows, and by the words of its
   * description, its page and the tasks it was used for (`tasks`, words per id). `sure`: the words
   * match or the picture fits well. `maybe`: the picture fits a little, and about half are wrong.
   */
  async search(owner: string, query: string, tasks: Map<string, string> = new Map()): Promise<OwnMatches> {
    const items = await this.list(owner);
    if (items.length === 0) return { sure: [], maybe: [] };
    const wanted = await this.understanding?.ofQuery(query);
    const looks = wanted ? await this.looksOf(owner, items) : undefined;
    const found = items.map((item) => {
      const vector = looks?.get(item.id);
      const words = matchWords(item, query, tasks.size ? [item.id, ...(item.aliases ?? [])].map((id) => tasks.get(id) ?? "").join(" ") : "");
      return { item, words: words.score, fit: (wanted && vector ? dot(wanted, vector) : 0) + WORDS_WEIGHT * words.share };
    });
    found.sort((a, b) => b.fit - a.fit || b.words - a.words);
    const isSure = (entry: (typeof found)[number]) => entry.words > 0 || entry.fit >= LOOK_SURE;
    const sure = found.filter(isSure);
    const rest = wanted ? found.filter((entry) => !isSure(entry)) : [];
    let maybe = rest.filter((entry) => entry.fit >= LOOK_MIN);
    if (sure.length + maybe.length === 0) maybe = rest.filter((entry) => entry.fit >= LOOK_CLOSEST).slice(0, 5);
    return { sure: sure.map((entry) => entry.item), maybe: maybe.map((entry) => entry.item) };
  }

  // ---- The jobs that make videos and animated pictures smaller, one at a time ----

  /** Takes up the jobs that a restart cut off. */
  async resumeJobs(): Promise<number> {
    let found = 0;
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !OWNER_PATTERN.test(entry.name)) continue;
      const file = await this.load(entry.name).catch(() => undefined);
      for (const item of [...(file?.items ?? [])].reverse()) {
        if (item.pending === undefined) continue;
        found += 1;
        this.startJob(entry.name, item.id);
      }
    }
    return found;
  }

  /** Ends the running job. A later start of the server takes it up again. */
  stopJobs(): void {
    this.stopped = true;
    this.job?.stop.abort();
  }

  private startJob(owner: string, id: string): void {
    this.jobs.push({ owner, id });
    if (!this.job && !this.stopped) void this.runJobs();
  }

  private async runJobs(): Promise<void> {
    for (let next = this.jobs.shift(); next && !this.stopped; next = this.jobs.shift()) {
      this.job = { ...next, stop: new AbortController() };
      await this.runJob(this.job).catch((error: unknown) => this.log({ level: "error", event: "vault_job_failed", error: (error as Error).message.slice(0, 200) }));
      this.job = undefined;
    }
  }

  /** Changes one item in the queue of the owner. Does nothing when the item is gone or has no open job. */
  private changePending(owner: string, id: string, change: (item: OwnItem) => Promise<OwnItem>): Promise<OwnItem | undefined> {
    return this.queue(owner, async () => {
      const file = await this.load(owner);
      const item = file.items.find((entry) => entry.id === id);
      if (item?.pending === undefined) return undefined;
      const changed = await change(item);
      const next: ItemsFile = { version: 1, items: file.items.map((entry) => (entry === item ? changed : entry)) };
      await this.write(owner, next);
      this.files.set(owner, next);
      return changed;
    });
  }

  private async runJob({ owner, id, stop }: { owner: string; id: string; stop: AbortController }): Promise<void> {
    const done = ({ pending: _pending, ...item }: OwnItem): OwnItem => item;
    let giveUp = false;
    const item = await this.changePending(owner, id, async (current) => {
      giveUp = current.pending! >= MAX_JOB_STARTS;
      return giveUp ? done(current) : { ...current, pending: current.pending! + 1 };
    });
    if (!item || giveUp) return;
    const output = join(await this.tempDir(), `${randomBytes(12).toString("hex")}.job`);
    try {
      const source = this.mediaPath(owner, item);
      let size = { width: item.width, height: item.height };
      if (item.kind === "video") {
        await compressVideo(this.ffmpeg, { file: source, ext: item.ext }, output, this.ffmpegThreads, stop.signal);
        size = await this.videoSize(output);
      } else {
        const packed = await compressPicture(source, true);
        await writeFile(output, packed.data, { mode: 0o600 });
        size = { width: packed.width, height: packed.height };
      }
      const { size: bytes } = await stat(output);
      if (bytes === 0) throw new Error("the copy is empty");
      const type = item.kind === "video" ? VIDEO_TYPES.mp4! : IMAGE_TYPES.webp!;
      const stored = await this.changePending(owner, id, async (current) => {
        if (bytes >= current.bytes) return done(current);
        const smaller: OwnItem = { ...done(current), ...type, ...size, bytes, file: `${id}.small.${type.ext}` };
        // Another name than the original: the list always names a whole file, also after a crash here.
        await rename(output, this.mediaPath(owner, smaller));
        return smaller;
      });
      if (!stored) return;
      if (stored.file) await unlink(source).catch(() => undefined);
      this.log({ event: "vault_compressed", kind: item.kind, from: item.bytes, to: stored.bytes });
    } catch (error) {
      if (this.stopped) {
        // The end of the server is not a failure of the job.
        await this.changePending(owner, id, async (current) => ({ ...current, pending: Math.max(current.pending! - 1, 0) }));
        return;
      }
      // The original stays. Nothing to change when the item was deleted.
      const kept = await this.changePending(owner, id, async (current) => done(current));
      if (kept) this.log({ level: "error", event: "vault_compress_failed", kind: item.kind, error: (error as Error).message.slice(0, 200) });
    } finally {
      await unlink(output).catch(() => undefined);
    }
  }

  /** The size of a video that this server made. */
  private async videoSize(file: string): Promise<{ width: number; height: number }> {
    const frame = `${file}.jpg`;
    try {
      await run(this.ffmpeg, ["-v", "error", "-nostdin", "-y", "-f", "mov", "-i", file, "-frames:v", "1", "-f", "image2", frame], FFMPEG_TIMEOUT_MS);
      const { width, height } = await sharp(frame).metadata();
      return { width, height };
    } finally {
      await unlink(frame).catch(() => undefined);
    }
  }

  /** Stores the description that an agent wrote. False when the item does not exist, or has one and `onlyNew` is set. */
  describe(owner: string, id: string, description: string, tags: string[], onlyNew = false): Promise<boolean> {
    return this.queue(owner, async () => {
      const file = await this.load(owner);
      const index = file.items.findIndex((item) => item.id === id || item.aliases?.includes(id));
      const text = cleanText(description, MAX_DESCRIPTION);
      if (index < 0 || !text || (onlyNew && file.items[index]!.description)) return false;
      const cleanTags = [...new Set(tags.map((tag) => cleanText(tag, MAX_TAG)?.toLowerCase()).filter((tag): tag is string => Boolean(tag)))].slice(0, MAX_TAGS);
      const items = [...file.items];
      items[index] = { ...items[index]!, description: text, tags: cleanTags };
      const next: ItemsFile = { version: 1, items };
      await this.write(owner, next);
      this.files.set(owner, next);
      return true;
    });
  }

  /** Deletes one item and its files. False when it does not exist. */
  remove(owner: string, id: string): Promise<boolean> {
    return this.queue(owner, async () => {
      const file = await this.load(owner);
      const item = file.items.find((entry) => entry.id === id);
      if (!item) return false;
      const next: ItemsFile = { version: 1, items: file.items.filter((entry) => entry !== item) };
      await this.write(owner, next);
      this.files.set(owner, next);
      if (this.job?.owner === owner && this.job.id === id) this.job.stop.abort();
      await unlink(this.mediaPath(owner, item)).catch(() => undefined);
      await unlink(this.thumbPath(owner, item)).catch(() => undefined);
      await unlink(this.smallThumbPath(owner, item)).catch(() => undefined);
      await unlink(this.lookPath(owner, item.id)).catch(() => undefined);
      this.looks.get(owner)?.delete(item.id);
      return true;
    });
  }

  /** Deletes all of an owner's vault. */
  deleteOwner(owner: string): Promise<void> {
    if (!OWNER_PATTERN.test(owner)) return Promise.resolve();
    return this.queue(owner, async () => {
      this.files.delete(owner);
      this.looks.delete(owner);
      if (this.job?.owner === owner) this.job.stop.abort();
      await rm(this.dir(owner), { recursive: true, force: true }).catch((error: unknown) =>
        this.log({ level: "error", event: "vault_delete_failed", error: (error as Error).message }),
      );
      this.files.delete(owner);
    });
  }

  /** The bytes of the still image of an item, for the image loader. */
  async thumbOfUrl(url: string): Promise<Buffer | undefined> {
    const match = /\/vault\/t\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{43})\.jpg(?:[?#]|$)/.exec(url);
    if (!match) return undefined;
    const item = await this.byKey(match[1]!, match[2]!);
    return item ? readFile(this.thumbPath(match[1]!, item)) : undefined;
  }
}

/** The link to the still image of an item. */
export function thumbUrl(baseUrl: string, owner: string, item: OwnItem): string {
  return `${baseUrl}/vault/t/${owner}/${item.fileKey}.jpg`;
}

/** The link to the file of an item. */
export function fileUrl(baseUrl: string, owner: string, item: OwnItem): string {
  return `${baseUrl}/vault/f/${owner}/${item.fileKey}`;
}

/** An own item in the shape that the tools use for every reference. */
export function toReference(baseUrl: string, owner: string, item: OwnItem): Reference {
  return {
    id: item.id,
    kind: item.kind,
    title: item.pageTitle,
    description: item.description ?? ([item.alt, item.look?.kind && `(looks like: ${item.look.kind})`].filter(Boolean).join(" ") || undefined),
    sourceUrl: item.pageUrl,
    pageUrl: item.pageUrl ?? fileUrl(baseUrl, owner, item),
    mediaUrl: fileUrl(baseUrl, owner, item),
    thumbnailUrl: thumbUrl(baseUrl, owner, item),
    width: item.width,
    height: item.height,
    savedAt: item.savedAt,
    createdAt: item.savedAt,
  };
}

/** How much the words count against the fit of the picture, which is about 0.1 for a very good one. */
const WORDS_WEIGHT = 0.05;
const FILLER = new Set("a an and app at by for from in is it like my new of on or our that the this to we with you your".split(" "));

/**
 * How well the words of an item match a query. score 0: no match by words alone. share: the part of
 * the query that the description, the tags, the tasks and the kind hold. The kind is a guess of the
 * model, so it moves an item up, but it is no match by itself.
 */
export function matchWords(item: OwnItem, query: string, tasks = ""): { score: number; share: number } {
  const all = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 1);
  const real = all.filter((token) => !FILLER.has(token));
  const tokens = real.length ? real : all;
  if (tokens.length === 0) return { score: 0, share: 0 };
  const kind = (item.look?.kind && KINDS[item.look.kind]?.words) || "";
  const strong = [item.description, ...(item.tags ?? []), tasks].filter(Boolean).join(" ").toLowerCase();
  const weak = [item.pageTitle, item.alt, item.site].filter(Boolean).join(" ").toLowerCase();
  let score = 0;
  let hits = 0;
  let strongHits = 0;
  for (const token of tokens) {
    const inStrong = strong.includes(token);
    const inWeak = weak.includes(token);
    if (inStrong || inWeak) hits += 1;
    if (inStrong || kind.includes(token)) strongHits += 1;
    score += (inStrong ? 2 : 0) + (inWeak ? 1 : 0);
  }
  // More than half of the words must match, so one common word does not bring in everything.
  return { score: hits * 2 > tokens.length ? score : 0, share: strongHits / tokens.length };
}
