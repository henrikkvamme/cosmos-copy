// The process that runs the picture model, see understand.ts. It has its own process for two reasons:
// a fault in the model code does not end the server, and its memory is free again when it ends.
//
// The model is SigLIP: one half turns a picture into 768 numbers, the other half turns a text into
// 768 numbers, and the two are close when the text fits the picture. Each half loads on first use.

import { readFile } from "node:fs/promises";
import { setPriority } from "node:os";
import { join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";
import sharp from "sharp";
import { MAX_PIXELS } from "./compress.js";

export type Ask = { n: number; text: string } | { n: number; picture: string };
export type Answer = { n: number; vector: Float32Array } | { n: number; error: string };

const SIDE = 224;
const TEXT_TOKENS = 64;
/** The end mark of a text, and also the filler after it. */
const END_TOKEN = 1;

const dir = process.argv[2]!;
const threads = Number(process.argv[3]) || 2;

function lazy<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= load());
}

const session = (file: string) => InferenceSession.create(join(dir, file), { intraOpNumThreads: threads, interOpNumThreads: 1, enableCpuMemArena: false });
const vision = lazy(() => session("vision.onnx"));
const text = lazy(() => session("text.onnx"));
const tokenizer = lazy(async () => {
  const [json, config] = await Promise.all(["tokenizer.json", "tokenizer_config.json"].map(async (file) => JSON.parse(await readFile(join(dir, file), "utf8"))));
  return new Tokenizer(json, config);
});

function unit(data: Float32Array): Float32Array {
  const length = Math.hypot(...data);
  return data.map((value) => value / length);
}

async function ofPicture(file: string): Promise<Float32Array> {
  const pixels = await sharp(file, { limitInputPixels: MAX_PIXELS })
    .resize(SIDE, SIDE, { fit: "fill", kernel: "cubic" })
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer();
  const size = SIDE * SIDE;
  const input = new Float32Array(3 * size);
  for (let i = 0; i < size; i++) for (let c = 0; c < 3; c++) input[c * size + i] = pixels[i * 3 + c]! / 127.5 - 1;
  const out = await (await vision()).run({ pixel_values: new Tensor("float32", input, [1, 3, SIDE, SIDE]) });
  return unit(out.pooler_output!.data as Float32Array);
}

async function ofText(words: string): Promise<Float32Array> {
  const ids = (await tokenizer()).encode(words, { add_special_tokens: false }).ids.slice(0, TEXT_TOKENS - 1);
  const input = new BigInt64Array(TEXT_TOKENS).fill(BigInt(END_TOKEN));
  ids.forEach((id, index) => (input[index] = BigInt(id)));
  const out = await (await text()).run({ input_ids: new Tensor("int64", input, [1, TEXT_TOKENS]) });
  return unit(out.pooler_output!.data as Float32Array);
}

// Work for people who wait goes before this.
try {
  setPriority(5);
} catch {
  // Not allowed here: the work runs with the normal priority.
}

process.on("message", (ask: Ask) => {
  ("text" in ask ? ofText(ask.text) : ofPicture(ask.picture)).then(
    (vector) => process.send!({ n: ask.n, vector } satisfies Answer),
    (error: unknown) => process.send!({ n: ask.n, error: String((error as Error)?.message ?? error).slice(0, 200) } satisfies Answer),
  );
});
// The server is gone.
process.on("disconnect", () => process.exit(0));
