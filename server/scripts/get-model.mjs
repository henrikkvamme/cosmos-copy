// Downloads the picture model of the vault (SigLIP by Google, Apache 2.0, 213 MB) and checks each file.
//   node scripts/get-model.mjs [directory]      default: server/model
// The server works without it: a search of the vault then matches words only.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FROM = "https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/4649052661e53c7000355844105f8a1792088239";
const FILES = [
  ["vision.onnx", "onnx/vision_model_quantized.onnx", "ef14a954f3d57e1806666432bd9785004c1dc27100aa260eee0cb0f10a5de058"],
  ["text.onnx", "onnx/text_model_quantized.onnx", "ad0329b1f35acc66d8953ff2559ce358da8eb0a7011794cf951523d63a4dbce2"],
  ["tokenizer.json", "tokenizer.json", "4a17c975210be5ab4c36b47d8dae4eefb866dbfb1e676e394aad85dc30a3ae08"],
  ["tokenizer_config.json", "tokenizer_config.json", "9a38d3c6b5e26fe5dcc607eda95e38d78d30d9291835bb9e8116e8174c1d4ba2"],
];

const dir = process.argv[2] ?? fileURLToPath(new URL("../model", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
await mkdir(dir, { recursive: true });

async function get([name, path, sha256]) {
  const file = join(dir, name);
  if ((await readFile(file).then(hash, () => undefined)) === sha256) return console.log(`${name}: here`);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${FROM}/${path}`, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (hash(bytes) !== sha256) throw new Error("the file is not the expected one");
      await writeFile(`${file}.part`, bytes);
      await rename(`${file}.part`, file);
      return console.log(`${name}: ${(bytes.length / 1e6).toFixed(1)} MB`);
    } catch (error) {
      if (attempt === 3) throw new Error(`${name}: ${error.message}`);
    }
  }
}

await Promise.all(FILES.map(get));
