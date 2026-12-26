// Makes the smaller copy of a reference that the vault keeps.
//
//   Pictures: WebP, long edge at most 2048 px, quality 80. An animated picture stays animated.
//   Videos:   MP4 (H.264), long edge at most 1280 px, at most 30 frames a second, CRF 28, no sound.
//
// The caller keeps the original when the copy is not smaller.

import { spawn } from "node:child_process";
import { constants, setPriority } from "node:os";
import sharp from "sharp";

export const PICTURE_LONG_EDGE = 2048;
export const VIDEO_LONG_EDGE = 1280;
const PICTURE_QUALITY = 80;
const VIDEO_TIMEOUT_MS = 15 * 60_000;
const ANIMATION_TIMEOUT_S = 120;
export const MAX_PIXELS = 120_000_000;

export interface Picture {
  data: Buffer;
  width: number;
  height: number;
}

export async function compressPicture(file: string, animated: boolean): Promise<Picture> {
  let image = sharp(file, { limitInputPixels: MAX_PIXELS, animated });
  // An animation has no EXIF turn, and sharp cannot turn one.
  if (!animated) image = image.rotate();
  const { data, info } = await image
    .resize({ width: PICTURE_LONG_EDGE, height: PICTURE_LONG_EDGE, fit: "inside", withoutEnlargement: true })
    .webp({ quality: PICTURE_QUALITY })
    .timeout({ seconds: animated ? ANIMATION_TIMEOUT_S : 30 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.pageHeight ?? info.height };
}

/**
 * Runs ffmpeg at the lowest priority. The file comes from another site: ffmpeg reads this one local
 * file with the demuxer of its type, so a playlist or a reference to another file fails.
 */
export function compressVideo(ffmpeg: string, input: { file: string; ext: string }, output: string, threads: number, signal: AbortSignal): Promise<void> {
  const long = VIDEO_LONG_EDGE;
  // Even sizes only: H.264 with yuv420p needs them.
  const side = (axis: string) => `max(2,trunc(min(1,${long}/max(iw,ih))*${axis}/2)*2)`;
  const args = [
    ...["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-threads", String(threads), "-f", input.ext === "webm" ? "matroska" : "mov", "-i", input.file],
    ...["-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"],
    ...["-vf", `fps=fps='min(30,source_fps)',scale=w='${side("iw")}':h='${side("ih")}'`, "-filter_threads", String(threads)],
    ...["-c:v", "libx264", "-crf", "28", "-preset", "medium", "-pix_fmt", "yuv420p", "-threads", String(threads), "-movflags", "+faststart", "-f", "mp4", output],
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], signal, killSignal: "SIGKILL", timeout: VIDEO_TIMEOUT_MS });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString("utf8")).slice(-500)));
    child.on("spawn", () => {
      try {
        setPriority(child.pid!, constants.priority.PRIORITY_LOW);
      } catch {
        // The process has already ended.
      }
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ended with ${code ?? "a signal"}: ${errors.trim()}`))));
  });
}
