// Docker builds from server/ alone. Ship the fenced prompt, never the surrounding notes.
// To update after editing docs/setup-prompt.md, run node scripts/setup-prompt.mjs --write.
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const doc = readFileSync(new URL("../../docs/setup-prompt.md", import.meta.url), "utf8");
const blocks = [...doc.matchAll(/^```text\r?\n([\s\S]+?)\r?\n```\s*$/gm)];
assert.equal(blocks.length, 1, "Expected exactly one setup prompt");
const path = new URL("../pages/setup-prompt.js", import.meta.url);
const js = "// Generated from docs/setup-prompt.md by scripts/setup-prompt.mjs.\n" +
  "export default " + JSON.stringify(blocks[0][1].replaceAll("\r\n", "\n")) + ";\n";
if (process.argv.includes("--write")) writeFileSync(path, js);
assert.ok(readFileSync(path, "utf8") === js, "Setup prompt changed. Run node scripts/setup-prompt.mjs --write");
console.log("ok   welcome prompt matches docs/setup-prompt.md");
