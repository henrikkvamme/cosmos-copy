// Tests of what the vault stores: smaller copies, the background jobs, the limit of a person and the
// disk guard. No server. Run it after `npm run build`:  node scripts/smoke-compress.mjs
// The video checks need ffmpeg.

import { crc32 } from "node:zlib";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { check, main, newId, SERVER_DIR, sleep, until } from "./lib.mjs";

const { OwnVault } = await import(join(SERVER_DIR, "dist/ownvault.js"));
const { DiskGuard } = await import(join(SERVER_DIR, "dist/limits.js"));
const run = promisify(execFile);
const MB = 1024 * 1024;
const root = await mkdtemp(join(tmpdir(), "tasteref-compress-"));
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

let files = 0;
function newVault({ dir, limit = 1024 * MB, free = async () => 2 ** 50, overrides = new Map() } = {}) {
  dir ??= join(root, `vault-${++files}`);
  const lines = [];
  const log = (line) => lines.push(line);
  const vault = new OwnVault(dir, log, { defaultBytes: limit, overrides, minFreeBytes: MB }, new DiskGuard(dir, MB, log, free));
  return { vault, dir, lines };
}
async function put({ vault }, bytes, { kind = "image", id = newId(), owner = "p_1", ...meta } = {}) {
  const file = join(await vault.tempDir(), String(++files));
  await writeFile(file, bytes);
  return vault.add(owner, { id, kind, ...meta }, file);
}
const stored = async ({ vault }, id, owner = "p_1") => vault.get(owner, id);
const bytesOf = async ({ vault }, item, owner = "p_1") => readFile(vault.mediaPath(owner, item));
const done = (box, id, owner) => until(() => stored(box, id, owner), (item) => item?.pending === undefined, 40_000);
const mediaOf = ({ dir }, owner = "p_1") => readdir(join(dir, "vault", owner, "media")).catch(() => []);
const noise = (width, height) => sharp({ create: { width, height, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 }, background: "#000" } });

const pngChunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4), sum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};
function pngChunks(png) {
  const chunks = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) chunks.push({ type: png.toString("latin1", at + 4, at + 8), data: png.subarray(at + 8, at + 8 + png.readUInt32BE(at)) });
  return chunks;
}

/** An animation: one colour per frame, with noise so that it has a size. */
async function animation(format, width = 200, height = 120, frames = 5) {
  const parts = await Promise.all(Array.from({ length: frames }, () => noise(width, height).png().toBuffer()));
  const joined = sharp(parts, { join: { animated: true } });
  return format === "gif" ? joined.gif({ delay: Array(frames).fill(90) }).toBuffer() : joined.webp({ lossless: true, delay: Array(frames).fill(90) }).toBuffer();
}

await main(async () => {
  // ---- Pictures ----
  const large = await noise(3000, 1500).png().toBuffer();
  await Promise.all([
    (async () => {
      const box = newVault();
      const id = newId();
      const { item, existed } = await put(box, large, { id });
      const info = await sharp(await bytesOf(box, item)).metadata();
      check("a large PNG becomes a WebP with a long edge of 2048", !existed && item.mime === "image/webp" && item.ext === "webp" && info.format === "webp" && info.width === 2048 && info.height === 1024 && item.width === 2048 && item.pending === undefined, { item, info });
      check("  smaller, and the list has the stored size", item.bytes < large.length && (await bytesOf(box, item)).length === item.bytes && (await box.vault.usage("p_1")).usedBytes === item.bytes, item);
      const again = await put(box, large);
      check("  the same original copied again is found by its hash", again.existed && again.item.id === id && (await mediaOf(box)).length === 1);
      const temp = await readdir(join(box.dir, "vault", ".tmp"));
      check("  no temporary file stays", temp.length === 0, temp);
    })(),
    (async () => {
      const box = newVault();
      const mask = Buffer.from('<svg width="800" height="600"><circle cx="400" cy="300" r="200" fill="#e33"/></svg>');
      const { item } = await put(box, await sharp(mask).png({ compressionLevel: 0 }).toBuffer());
      const { data, info } = await sharp(await bytesOf(box, item)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const alpha = (x, y) => data[(y * info.width + x) * 4 + 3];
      check("a transparent PNG stays transparent", item.mime === "image/webp" && alpha(2, 2) === 0 && alpha(400, 300) === 255, { mime: item.mime, corner: alpha(2, 2) });
    })(),
    (async () => {
      const box = newVault();
      const [first, second] = await Promise.all([0, 1].map(async () => pngChunks(await noise(300, 200).png().toBuffer())));
      const of = (chunks, type) => Buffer.concat(chunks.filter((chunk) => chunk.type === type).map((chunk) => chunk.data));
      const number = (...values) => Buffer.concat(values.map((value) => ((bytes) => (bytes.writeUInt32BE(value), bytes))(Buffer.alloc(4))));
      const control = (sequence) => pngChunk("fcTL", Buffer.concat([number(sequence, 300, 200, 0, 0), Buffer.from([0, 9, 0, 100, 0, 0])]));
      const moving = Buffer.concat([
        Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), pngChunk("IHDR", of(first, "IHDR")), pngChunk("acTL", number(2, 0)),
        control(0), pngChunk("IDAT", of(first, "IDAT")), control(1), pngChunk("fdAT", Buffer.concat([number(2), of(second, "IDAT")])), pngChunk("IEND", Buffer.alloc(0)),
      ]);
      const { item } = await put(box, moving);
      check("an animated PNG is kept as it is: a smaller copy would be a still picture", item.mime === "image/png" && item.pending === undefined && (await bytesOf(box, item)).equals(moving), item);
    })(),
    (async () => {
      const box = newVault();
      const small = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#456" } }).webp({ quality: 10 }).toBuffer();
      const { item } = await put(box, small);
      check("an already small file is kept byte for byte", item.bytes === small.length && (await bytesOf(box, item)).equals(small), { small: small.length, item });
      const turned = await sharp({ create: { width: 900, height: 300, channels: 3, background: "#456" } }).withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer();
      const portrait = (await put(box, turned)).item;
      check("a photo that is turned by EXIF keeps its look", portrait.width === 300 && portrait.height === 900, portrait);
    })(),
    ...["gif", "webp"].map(async (format) => {
      const box = newVault();
      const bytes = await animation(format);
      const id = newId();
      const { item } = await put(box, bytes, { id });
      const first = await bytesOf(box, item);
      check(`an animated ${format} is there at once, as the original`, item.pending !== undefined && first.equals(bytes) && item.mime === `image/${format}`, item);
      const after = await done(box, id);
      const info = await sharp(await bytesOf(box, after)).metadata();
      check(`  then it is an animated WebP with all frames and the right size`, after.mime === "image/webp" && info.pages === 5 && after.width === 200 && after.height === 120 && after.bytes < bytes.length && (await mediaOf(box)).length === 1, { after, pages: info.pages });
    }),
    (async () => {
      const box = newVault();
      const id = newId();
      const { item } = await put(box, await animation("gif"), { id });
      const sheet = await box.vault.thumbPath("p_1", item);
      check("an animation has a still image", (await sharp(sheet).metadata()).format === "jpeg");
      await done(box, id);
    })(),
  ]);

  // ---- The limit ----
  {
    const one = (await put(newVault(), await noise(700, 700).png().toBuffer())).item.bytes;
    const box = newVault({ limit: Math.floor(one * 3.5) });
    const pictures = await Promise.all(Array.from({ length: 8 }, () => noise(700, 700).png().toBuffer()));
    const results = await Promise.all(pictures.map((bytes) => outcome(put(box, bytes))));
    const usage = await box.vault.usage("p_1");
    const refused = results.filter((result) => result.error);
    check("8 saves at the same time stay under the limit", usage.references === 3 && usage.usedBytes <= usage.limitBytes && refused.length === 5, { usage, refused: refused.length });
    check("  the others get 507 vault_full", refused.every(({ error }) => error.status === 507 && error.code === "vault_full"), refused.map(({ error }) => error.code ?? error.message));
    check("  and leave no file", (await mediaOf(box)).length === 3 && (await readdir(join(box.dir, "vault", ".tmp"))).length === 0);
    const known = await put(box, pictures[results.findIndex((result) => result.value)]);
    check("a file that is there already does not need space", known.existed);
    check("the limit is per person", !(await outcome(put(box, pictures[0], { owner: "p_2" }))).error);
    check("a delete makes room", (await box.vault.remove("p_1", known.item.id)) && !(await outcome(put(box, pictures[7]))).error);
    const special = newVault({ limit: 1, overrides: new Map([["p_9", 100 * MB]]) });
    check("an override changes the limit of one person", (await special.vault.usage("p_9")).limitBytes === 100 * MB && !(await outcome(put(special, pictures[0], { owner: "p_9" }))).error && (await outcome(put(special, pictures[0]))).error?.code === "vault_full");
  }

  // ---- The disk ----
  {
    let free = 2 * MB;
    const box = newVault({ free: async () => free });
    await put(box, await noise(100, 100).png().toBuffer());
    free = MB / 2;
    const low = await outcome(put(box, await noise(100, 100).png().toBuffer()));
    const lowAgain = await outcome(put(box, await noise(100, 100).png().toBuffer()));
    check("too little free disk: 507 server_full, and nothing is stored", low.error?.status === 507 && low.error.code === "server_full" && lowAgain.error && (await mediaOf(box)).length === 1, low.error?.message);
    check("  one log line says it", box.lines.filter((line) => line.event === "vault_disk_low").length === 1, box.lines);
    free = 2 * MB;
    check("  with free space it saves again", !(await outcome(put(box, await noise(100, 100).png().toBuffer()))).error);
  }

  // ---- Videos ----
  const ffmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);
  if (!ffmpeg) return console.log("skip video checks: ffmpeg is not installed");
  const clip = join(root, "clip.mp4");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=1.5:size=1600x901:rate=60", "-f", "lavfi", "-i", "sine=duration=1.5", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv444p", "-c:a", "aac", clip]);
  const video = await readFile(clip);
  const probe = async (file) => JSON.parse((await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file])).stdout);
  /** An ffmpeg that waits before the job of a video, and says how it was started. */
  const slow = join(root, "slow-ffmpeg");
  const real = (await run("sh", ["-c", "command -v ffmpeg"])).stdout.trim();
  await writeFile(slow, `#!/bin/sh\ncase "$*" in *libx264*) echo "$(ps -o ni= -p $$) $*" >> "${root}/starts"; sleep "\${SLOW:-1}";; esac\nexec "${real}" "$@"\n`);
  await chmod(slow, 0o755);

  {
    const box = newVault({ limit: video.length - 1000 });
    const id = newId();
    const { item } = await put(box, video, { id, kind: "video" });
    check("a video is there at once, as the original", item.pending !== undefined && (await bytesOf(box, item)).equals(video) && item.width === 1600, item);
    check("  also when only its smaller copy fits under the limit", video.length > box.vault.limitOf("p_1"));
    const during = await outcome(put(box, await noise(100, 100).png().toBuffer()));
    check("  the original counts until the job ends", during.error?.code === "vault_full", during);
    const after = await done(box, id);
    const { streams, format } = await probe(box.vault.mediaPath("p_1", after));
    const [stream] = streams;
    check("  then it is H.264 with a long edge of 1280, 30 frames a second and no sound", after.mime === "video/mp4" && streams.length === 1 && stream.codec_name === "h264" && stream.pix_fmt === "yuv420p" && stream.width === 1280 && stream.height === 720 && stream.r_frame_rate === "30/1", { codec: stream.codec_name, width: stream.width, height: stream.height, rate: stream.r_frame_rate, streams: streams.length });
    check("  the length stays", Math.abs(Number(format.duration) - 1.5) < 0.1, format.duration);
    const head = await readFile(box.vault.mediaPath("p_1", after));
    check("  it starts to play before it is loaded (faststart)", head.indexOf("moov") < head.indexOf("mdat"));
    check("  the list has the new size and only one file is left", after.bytes === head.length && after.bytes < video.length && after.width === 1280 && after.height === 720 && (await mediaOf(box)).length === 1, after);
    const again = await put(box, video, { kind: "video" });
    check("  a second copy of the original after that is found", again.existed && again.item.id === id && (await mediaOf(box)).length === 1);
    check("  and there is room again", !(await outcome(put(box, await noise(100, 100).png().toBuffer()))).error);
  }
  {
    const box = newVault();
    const tiny = join(root, "tiny.mp4");
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:duration=1:size=64x64:rate=10", "-c:v", "libx264", "-crf", "51", "-preset", "veryslow", "-pix_fmt", "yuv420p", tiny]);
    const bytes = await readFile(tiny);
    const id = newId();
    await put(box, bytes, { id, kind: "video" });
    const after = await done(box, id);
    check("an already small video never gets larger", after.bytes <= bytes.length && (await mediaOf(box)).length === 1, { before: bytes.length, after: after.bytes });
  }
  {
    // A job that fails.
    const box = newVault();
    const failing = join(root, "failing-ffmpeg");
    await writeFile(failing, `#!/bin/sh\ncase "$*" in *libx264*) echo broken >&2; exit 1;; esac\nexec "${real}" "$@"\n`);
    await chmod(failing, 0o755);
    box.vault.ffmpeg = failing;
    const id = newId();
    await put(box, video, { id, kind: "video" });
    const after = await done(box, id);
    check("a job that fails keeps the original", after.pending === undefined && after.mime === "video/mp4" && (await bytesOf(box, after)).equals(video) && box.lines.some((line) => line.event === "vault_compress_failed"), after);
  }
  {
    // A delete while the job runs, then two jobs at once.
    const box = newVault();
    box.vault.ffmpeg = slow;
    const id = newId();
    await put(box, video, { id, kind: "video" });
    await until(() => stat(join(root, "starts")).then(() => true, () => false));
    check("delete while the job runs: works at once", await box.vault.remove("p_1", id));
    await sleep(300);
    check("  no file comes back", (await mediaOf(box)).length === 0 && (await readdir(join(box.dir, "vault", ".tmp"))).length === 0 && (await box.vault.usage("p_1")).references === 0, { media: await mediaOf(box), temp: await readdir(join(box.dir, "vault", ".tmp")) });
    const start = await readFile(join(root, "starts"), "utf8");
    check("the job has a low priority and 2 threads", Number(start.trim().split(/\s+/)[0]) >= 10 && start.includes("-threads 2") && start.includes("-filter_threads 2"), start.slice(0, 200));
    await rm(join(root, "starts"));
    const ids = [newId(), newId()];
    await put(box, video, { id: ids[0], kind: "video" });
    await put(box, video, { id: ids[1], kind: "video", owner: "p_2" });
    await until(() => stat(join(root, "starts")).then(() => true, () => false));
    await sleep(400);
    check("one video job at a time, over all people", (await readFile(join(root, "starts"), "utf8")).trim().split("\n").length === 1);
    await Promise.all([done(box, ids[0]), done(box, ids[1], "p_2")]);
    check("  and the next one runs after it", (await readFile(join(root, "starts"), "utf8")).trim().split("\n").length === 2 && (await stored(box, ids[1], "p_2")).bytes < video.length);
  }
  {
    // A restart in the middle of a job.
    const box = newVault();
    await rm(join(root, "starts"), { force: true });
    box.vault.ffmpeg = slow;
    const id = newId();
    await put(box, video, { id, kind: "video" });
    await until(() => stat(join(root, "starts")).then(() => true, () => false));
    // What a crash leaves: the list and the files as they are now, with the job open.
    const crashed = join(root, "crashed");
    await mkdir(join(crashed, "vault", "p_1", "media"), { recursive: true });
    await copyFile(join(box.dir, "vault", "p_1", "items.json"), join(crashed, "vault", "p_1", "items.json"));
    await copyFile(join(box.dir, "vault", "p_1", "media", `${id}.mp4`), join(crashed, "vault", "p_1", "media", `${id}.mp4`));
    box.vault.stopJobs();
    await sleep(300);
    const stopped = await stored(box, id);
    check("a normal stop keeps the original and the open job", stopped.pending === 0 && (await bytesOf(box, stopped)).equals(video), stopped);
    for (const [name, dir, starts] of [["a stop", box.dir, 0], ["a crash", crashed, 1]]) {
      const next = newVault({ dir });
      const before = await stored(next, id);
      const found = await next.vault.resumeJobs();
      const after = await done(next, id);
      check(`after ${name}, the next start finishes the job`, before.pending === starts && found === 1 && after.pending === undefined && after.bytes < video.length && after.file === `${id}.small.mp4` && (await mediaOf(next)).length === 1, { before: before.pending, found, after });
    }
    // A job that ends the server each time.
    const cursed = join(root, "cursed");
    await mkdir(join(cursed, "vault", "p_1", "media"), { recursive: true });
    const list = JSON.parse(await readFile(join(crashed, "vault", "p_1", "items.json"), "utf8"));
    list.items = [{ ...list.items[0], file: undefined, ext: "mp4", pending: 3 }];
    await writeFile(join(cursed, "vault", "p_1", "items.json"), JSON.stringify(list));
    await copyFile(clip, join(cursed, "vault", "p_1", "media", `${id}.mp4`));
    const last = newVault({ dir: cursed });
    await last.vault.resumeJobs();
    const kept = await done(last, id);
    check("a job that started 3 times and never ended is given up, with the original", kept.pending === undefined && (await bytesOf(last, kept)).equals(video), kept);
  }
  await rm(root, { recursive: true, force: true });
});
