// Writes src/understand-kinds.ts: the vector of each kind in KINDS. Run it after a change to the
// prompts or the model:  npm run build && node scripts/understand-kinds.mjs && npm run build

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { average, KINDS, packVector, Understanding } from "../dist/understand.js";
import { SERVER_DIR } from "./lib.mjs";

const model = new Understanding(process.env.MODEL_DIR || join(SERVER_DIR, "model"), console.error);
if (!model.ready) throw new Error("No model. Run: node scripts/get-model.mjs");
// ask() is private in TypeScript only: the limit for a person who waits does not fit a cold start here.
const lines = [];
for (const [kind, { prompts }] of Object.entries(KINDS)) {
  const vectors = [];
  for (const text of prompts) vectors.push(await model.ask({ text }, 60_000));
  lines.push(`  ${JSON.stringify(kind)}: "${packVector(average(vectors)).toString("base64")}",`);
}
writeFileSync(
  join(SERVER_DIR, "src/understand-kinds.ts"),
  `// Written by scripts/understand-kinds.mjs. Do not change it by hand.\n\nexport const KIND_VECTORS: Record<string, string> = {\n${lines.join("\n")}\n};\n`,
);
model.stop();
