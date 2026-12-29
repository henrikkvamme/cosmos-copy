// What a picture shows, found by this server itself. A small model turns each saved picture and each
// search into 768 numbers, and the ones that fit are close to each other. So a search for "logo"
// finds the logos, also when nobody wrote a word about them. No picture goes to another company.
//
// The model runs in its own process (understand-worker.ts), which starts on the first question and
// ends after a quiet time. Without the model files the vault still works, with a match on words.

import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KIND_VECTORS } from "./understand-kinds.js";
import type { Answer, Ask } from "./understand-worker.js";

type Log = (fields: Record<string, unknown>) => void;

export const VECTOR_LENGTH = 768;
/** Raise it after a change of the model or the kinds: every picture is then looked at again. */
export const LOOK_VERSION = 2;

const FILES = ["vision.onnx", "text.onnx", "tokenizer.json", "tokenizer_config.json"];
const IDLE_MS = 3 * 60_000;
/** A person or an agent waits for a search. After this time it uses words only. */
const TEXT_TIMEOUT_MS = 8_000;
const PICTURE_TIMEOUT_MS = 60_000;
const MAX_KEPT_QUERIES = 300;

/**
 * The kinds that a picture can be labelled with, and the words that people use for them. The model
 * compares a picture with the prompts, see scripts/understand-kinds.mjs.
 */
export const KINDS: Record<string, { prompts: string[]; words: string }> = {
  logo: { prompts: ["a logo", "a brand mark", "a minimal logo on a plain background", "a wordmark"], words: "logo logos logotype logotypes wordmark wordmarks brand mark marks" },
  "app icon": { prompts: ["an app icon", "a rounded square app icon"], words: "app icon icons" },
  "web page": { prompts: ["a website landing page", "a web page"], words: "web page pages website websites site landing homepage" },
  "mobile app screen": { prompts: ["a mobile app screen", "a phone showing an app"], words: "mobile app screen screens phone ios android" },
  dashboard: { prompts: ["a dashboard with charts and tables", "an admin panel"], words: "dashboard dashboards admin panel" },
  poster: { prompts: ["a poster", "a typographic poster"], words: "poster posters" },
  interior: { prompts: ["an interior design photo of a room"], words: "interior interiors room" },
  packaging: { prompts: ["product packaging"], words: "packaging package packages" },
  illustration: { prompts: ["an illustration", "a drawing"], words: "illustration illustrations drawing drawings" },
  typeface: { prompts: ["a typeface specimen", "letters of a font"], words: "typeface typefaces font fonts typography" },
  "portrait photo": { prompts: ["a portrait photograph of a person"], words: "portrait portraits photo photos photography" },
};
/** The best kind must fit, and must be better than the second one, or the picture gets no label. */
const KIND_MIN = 0.03;
const KIND_GAP = 0.02;

/** How well a picture must fit a search to be in the result. Measured on 110 pictures of 11 kinds. */
export const LOOK_MIN = 0.045;
/** From here a fit is right in about 6 of 7 cases. Below it, in about half of them. */
export const LOOK_SURE = 0.065;
/** With no good fit, the closest ones are still worth a look, down to this. */
export const LOOK_CLOSEST = 0.025;

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

/** The vector in one byte per number. The numbers are small, so the largest one sets the scale. */
export function packVector(vector: Float32Array): Buffer {
  const top = vector.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
  return Buffer.from(Int8Array.from(vector, (value) => Math.round((value / top) * 127)).buffer);
}

export function unpackVector(bytes: Uint8Array): Float32Array | undefined {
  if (bytes.length !== VECTOR_LENGTH) return undefined;
  const whole = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  const length = Math.hypot(...whole);
  return length ? Float32Array.from(whole, (value) => value / length) : undefined;
}

export function average(vectors: Float32Array[]): Float32Array {
  const sum = new Float32Array(VECTOR_LENGTH);
  for (const vector of vectors) for (let i = 0; i < VECTOR_LENGTH; i++) sum[i]! += vector[i]!;
  const length = Math.hypot(...sum) || 1;
  return sum.map((value) => value / length);
}

const kindVectors = Object.entries(KIND_VECTORS).map(([kind, text]) => [kind, unpackVector(Buffer.from(text, "base64"))!] as const);

/** The kind of a picture, or undefined when the model is not sure. */
export function kindOf(vector: Float32Array): string | undefined {
  const [best, second] = kindVectors.map(([kind, of]) => ({ kind, fit: dot(of, vector) })).sort((a, b) => b.fit - a.fit);
  return best && best.fit >= KIND_MIN && best.fit - (second?.fit ?? 0) >= KIND_GAP ? best.kind : undefined;
}

export class Understanding {
  /** False when the model files are not there. */
  readonly ready: boolean;
  private child: ChildProcess | undefined;
  private readonly asked = new Map<number, (answer: Answer) => void>();
  private readonly queries = new Map<string, Float32Array>();
  private next = 0;
  private idle: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly dir: string,
    private readonly log: Log,
    private readonly threads = 2,
    private readonly idleMs = IDLE_MS,
  ) {
    this.ready = FILES.every((file) => existsSync(join(dir, file)));
  }

  /** The vector of a picture file. Throws when the model cannot read it. */
  ofPicture(file: string): Promise<Float32Array> {
    return this.ask({ picture: file }, PICTURE_TIMEOUT_MS);
  }

  /** The vector of a search, or undefined when there is no answer in time. */
  async ofQuery(query: string): Promise<Float32Array | undefined> {
    const words = query.trim().toLowerCase();
    if (!this.ready || !words) return undefined;
    let vector = this.queries.get(words);
    if (!vector) {
      try {
        // Two ways to say it give a better result than one.
        vector = average(await Promise.all([words, `a picture of ${words}`].map((text) => this.ask({ text }, TEXT_TIMEOUT_MS))));
      } catch (error) {
        this.log({ level: "error", event: "understand_query_failed", error: (error as Error).message });
        return undefined;
      }
    }
    // The newest use is last. The oldest one goes first.
    this.queries.delete(words);
    this.queries.set(words, vector);
    if (this.queries.size > MAX_KEPT_QUERIES) this.queries.delete(this.queries.keys().next().value!);
    return vector;
  }

  stop(): void {
    this.stopped = true;
    this.end();
  }

  private end(): void {
    clearTimeout(this.idle);
    const child = this.child;
    // First forget it, so the next question starts a new process.
    this.child = undefined;
    child?.kill();
    for (const [n, finish] of [...this.asked]) finish({ n, error: "the model process ended" });
  }

  private ask(what: { text: string } | { picture: string }, timeout: number): Promise<Float32Array> {
    if (!this.ready || this.stopped) return Promise.reject(new Error("the model is not here"));
    clearTimeout(this.idle);
    const child = (this.child ??= this.start());
    const n = ++this.next;
    return new Promise<Float32Array>((resolve, reject) => {
      const timer = setTimeout(() => finish({ n, error: "no answer in time" }), timeout);
      const finish = (answer: Answer) => {
        clearTimeout(timer);
        this.asked.delete(n);
        if (this.asked.size === 0) this.idle = setTimeout(() => this.end(), this.idleMs).unref();
        if ("vector" in answer) resolve(answer.vector);
        else reject(new Error(answer.error));
      };
      this.asked.set(n, finish);
      child.send({ n, ...what } satisfies Ask, (error) => error && this.asked.get(n)?.({ n, error: error.message }));
    });
  }

  private start(): ChildProcess {
    // The process gets no secret of the server: only what it needs to run.
    const child = fork(fileURLToPath(new URL("./understand-worker.js", import.meta.url)), [this.dir, String(this.threads)], {
      serialization: "advanced",
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("message", (answer: Answer) => this.asked.get(answer.n)?.(answer));
    const gone = (reason: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const [n, finish] of [...this.asked]) finish({ n, error: reason });
    };
    child.on("error", (error) => gone(error.message));
    child.on("exit", (code, signal) => gone(`the model process ended (${signal ?? code})`));
    // It must not keep the server running.
    child.unref();
    child.channel?.unref();
    return child;
  }
}
