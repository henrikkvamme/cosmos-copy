// Runs all smoke tests, three files at a time. Run it after `npm run build`:  node scripts/smoke-all.mjs
// It prints the failures and one line per file. Give file names to run only those.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { SERVER_DIR } from "./lib.mjs";

const AT_ONCE = 3;
const all = ["smoke-compress", "smoke", "smoke-device", "smoke-vault", "smoke-auth", "smoke-allow", "smoke-download", "smoke-store", "smoke-understand"];
const names = process.argv.slice(2).length ? process.argv.slice(2).map((name) => name.replace(/^.*\/|\.mjs$/g, "")) : all;
const queue = [...names];
let failed = 0;

function run(name) {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(process.execPath, [`scripts/${name}.mjs`], { cwd: SERVER_DIR, stdio: ["ignore", "pipe", "pipe"], env: name === "smoke-understand" ? process.env : { ...process.env, MODEL_DIR: "none" } });
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const lines = output.trimEnd().split("\n");
      console.log(`${code === 0 ? "ok  " : "FAIL"} ${name}: ${lines.at(-1)} (${Math.round((Date.now() - started) / 1000)} s)`);
      if (code !== 0) {
        failed += 1;
        console.log(lines.filter((line) => !line.startsWith("ok ")).slice(-60).join("\n"));
      } else for (const line of lines.filter((text) => text.startsWith("skip"))) console.log(`     ${line}`);
      resolve();
    });
  });
}

await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let name = queue.shift(); name; name = queue.shift()) await run(name);
}));
console.log(failed ? `\n${failed} of ${names.length} files failed` : `\nall ${names.length} files passed`);
process.exit(failed ? 1 : 0);
