// Makes the ZIP for the Chrome Web Store from extension/ as it is in the last commit:
//   node scripts/store-package.mjs [folder]      (needs git and zip)
// The store refuses "key" in the manifest: it gives the extension its own id.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), "tasteref-store-"));
execFileSync("tar", ["x", "-C", work], { input: execFileSync("git", ["archive", "HEAD", "extension"], { cwd: root, maxBuffer: 1e8 }) });
const folder = join(work, "extension");
const { key, ...manifest } = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
if (!key) throw new Error("manifest.json has no key. An unpacked extension then gets another id.");
writeFileSync(join(folder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
const file = join(resolve(process.argv[2] ?? "."), `tasteref-${manifest.version}.zip`);
rmSync(file, { force: true });
execFileSync("zip", ["-qrX", file, "."], { cwd: folder });
rmSync(work, { recursive: true });
console.log(file);
