// Smoke test for what the vault sees in a picture. Run it after `npm run build`:
//   node scripts/smoke-understand.mjs
// It needs the model (node scripts/get-model.mjs). Without it, only the match on words is checked.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import sharp from "sharp";
import { aroundCosmos } from "../dist/design.js";
import { LOOK_VERSION, Understanding } from "../dist/understand.js";
import { makeToken, startFakeCosmos } from "./fake-cosmos.mjs";
import { check, freePort, main, newId, newKey, SERVER_DIR, until } from "./lib.mjs";

const OWNER = "1711980257";
const MODEL = process.env.MODEL_DIR || join(SERVER_DIR, "model");
const hasModel = existsSync(join(MODEL, "vision.onnx"));
// The machine can be busy: a first question loads 100 MB.
const LONG = 60_000;

const svg = (body, width = 800, height = 600) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`)).png().toBuffer();
const bars = [120, 200, 160, 260, 220, 300, 180].map((h, i) => `<rect x="${230 + i * 70}" y="${520 - h}" width="44" height="${h}" rx="4" fill="#4f7cff"/>`).join("");
const rows = [0, 1, 2, 3, 4, 5].map((i) => `<rect x="24" y="${90 + i * 44}" width="${110 - i * 8}" height="14" rx="7" fill="#c3cbdc"/>`).join("");
const cards = [0, 1, 2].map((i) => `<rect x="${210 + i * 190}" y="30" width="170" height="110" rx="10" fill="#fff" stroke="#e2e6ef"/><rect x="${228 + i * 190}" y="52" width="70" height="10" rx="5" fill="#c3cbdc"/><rect x="${228 + i * 190}" y="80" width="110" height="26" rx="5" fill="#1d2433"/>`).join("");
const PICTURES = {
  logo: await svg('<rect width="800" height="600" fill="#fff"/><g fill="#111"><path d="M400 170a130 130 0 1 0 130 130h-60a70 70 0 1 1-70-70z"/><circle cx="485" cy="215" r="38"/></g>'),
  dashboard: await svg(`<rect width="800" height="600" fill="#f5f7fb"/><rect width="180" height="600" fill="#fff"/>${rows}${cards}<rect x="210" y="170" width="550" height="380" rx="10" fill="#fff" stroke="#e2e6ef"/>${bars}`),
};

let base;
let output = "";
const fake = await startFakeCosmos();
const dataDir = await mkdtemp(join(tmpdir(), "tasteref-understand-"));
const itemsFile = join(dataDir, "vault", OWNER, "items.json");
const items = async () => JSON.parse(await readFile(itemsFile, "utf8")).items;

async function startServer(modelDir, env = {}) {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: SERVER_DIR,
    env: { ...process.env, MCP_STRUCTURED: "1", PORT: String(port), DATA_DIR: dataDir, COSMOS_GRAPHQL_URL: fake.url, TRUST_PROXY: "0", VAULT_MIN_FREE_GB: "0", MODEL_DIR: modelDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  if (!(await until(() => fetch(`${base}/health`).then((r) => r.ok, () => false), Boolean, LONG))) throw new Error("server did not start");
  return async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  };
}

await main(
  async () => {
    const key = newKey();
    const ids = { logo: newId(), dashboard: newId() };
    const connect = async () => {
      const client = new Client({ name: "smoke", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/henrikkvamme?key=${encodeURIComponent(key)}`)));
      return async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        return { ...result, text: result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), ids: (result.structuredContent?.references ?? []).map((r) => String(r.id)).filter((id) => id.startsWith("t")) };
      };
    };
    const checkDigits = (id) => String(98n - ((BigInt(id.slice(1)) * 100n) % 97n)).padStart(2, "0");

    // ---- The order of the two sources ----
    const mixed = aroundCosmos({ sure: ["s1", "s2"], maybe: ["m1", "m2", "m3", "m4", "m5", "m6"] }, 10, 10);
    check("sure matches go before Cosmos, unsure ones after, and the limit holds", mixed.before.join() === "s1,s2" && mixed.after.join() === "m1,m2" && mixed.left === 6, mixed);
    const few = aroundCosmos({ sure: ["s1", "s2"], maybe: ["m1"] }, 2, 10);
    check("a small limit keeps a place for Cosmos and drops the unsure ones", few.before.join() === "s1" && few.after.length === 0 && few.left === 1, few);

    // ---- No model: the vault works as before ----
    let stop = await startServer(join(dataDir, "none"));
    try {
      await fetch(`${base}/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: makeToken("henrikkvamme", 2 * 86400, 1), deviceKey: key, deviceName: "Smoke" }) });
      for (const [name, id] of Object.entries(ids)) {
        const meta = Buffer.from(JSON.stringify({ id, kind: "image", pageUrl: "https://example.com/", pageTitle: "Untitled" })).toString("base64url");
        const saved = await fetch(`${base}/vault/upload`, { method: "POST", headers: { "x-device-key": key, "x-username": "henrikkvamme", "x-meta": meta, "content-type": "application/octet-stream" }, body: PICTURES[name] });
        check(`save the ${name}`, saved.status === 200, await saved.text());
      }
      const call = await connect();
      const none = await call("search_references", { query: "logo" });
      check("no model: a search without a matching word finds nothing, and is no error", !none.isError && none.ids.length === 0, none.text);
      check("no model: the answer asks for descriptions", /2 references from other sites need a description/.test(none.text), none.text);

      // What the agent says with a pasted image is kept, and so is the task.
      const noted = await call("note_references", {
        task: "Identity for a bakery",
        pasted: [`tasteref ${ids.logo}-${checkDigits(ids.logo)}`],
        seen: [{ id: `${ids.logo}-${checkDigits(ids.logo)}`, description: "A black geometric monogram on white.", tags: ["Monogram", "geometric"] }],
      });
      check("note_references takes what the image shows", !noted.isError, noted.text);
      const stored = (await items()).find((item) => item.id === ids.logo);
      check("the description and the tags are stored", stored.description === "A black geometric monogram on white." && stored.tags.includes("monogram"), stored);
      await call("note_references", { task: "Identity for a bakery", pasted: [`tasteref ${ids.logo}-${checkDigits(ids.logo)}`], seen: { id: ids.logo, description: "Another text that must not replace it." } });
      check("a later paste does not replace the description", (await items()).find((item) => item.id === ids.logo).description === stored.description);
      check("a search finds it by the description", (await call("search_references", { query: "geometric monogram" })).ids[0] === ids.logo);
      const byTask = await call("search_references", { query: "bakery" });
      check("a search finds it by the task it was wanted for", byTask.ids.join() === ids.logo, byTask.text);
      // The same file copied again has a second id. A task noted with that id counts too.
      const again = newId();
      const meta = Buffer.from(JSON.stringify({ id: again, kind: "image" })).toString("base64url");
      await fetch(`${base}/vault/upload`, { method: "POST", headers: { "x-device-key": key, "x-username": "henrikkvamme", "x-meta": meta, "content-type": "application/octet-stream" }, body: PICTURES.dashboard });
      await call("note_references", { task: "Warehouse planner", pasted: [`tasteref ${again}-${checkDigits(again)}`] });
      check("a task noted with the id of a second copy finds it", (await call("search_references", { query: "warehouse" })).ids.join() === ids.dashboard);
    } finally {
      await stop();
    }

    // ---- The answer as an agent gets it. Claude Code shows the structured copy and drops the text ----
    stop = await startServer(join(dataDir, "none"), { MCP_STRUCTURED: "" });
    try {
      const call = await connect();
      const found = await call("search_references", { query: "bakery" });
      check("a result has text only", found.structuredContent === undefined && found.text.includes(ids.logo), found);
      check("the text says what it was used for", found.text.includes("bakery") || found.text.includes("monogram"), found.text);
      const noted = await call("note_references", { task: "Identity for a bakery", pasted: [`tasteref ${ids.logo}-${checkDigits(ids.logo)}`] });
      check("the next steps reach the agent", noted.structuredContent === undefined && noted.text.includes("Next steps:"), noted.text);
      const picture = await call("get_reference", { id: ids.logo });
      check("a picture comes with its text", picture.structuredContent === undefined && picture.content.some((c) => c.type === "image") && picture.text.includes(ids.logo), picture.text);

      fake.state.emptySearches = 1;
      const retried = await call("search_references", { query: "shimmer" });
      check("an empty answer of Cosmos is asked again", retried.text.includes("[900014]"), retried.text);
      const nothing = await call("search_references", { query: "zeppelin" });
      check("a search with no result still ends", !nothing.isError && /match "zeppelin"/.test(nothing.text), nothing.text);
    } finally {
      await stop();
    }

    if (!hasModel) return console.log("skip the model checks: run node scripts/get-model.mjs");

    // ---- The model: pictures saved before are looked at after the start ----
    // Only the look can find them now.
    const plain = (await items()).map(({ description: _d, tags: _t, ...item }) => item);
    await writeFile(itemsFile, JSON.stringify({ version: 1, items: plain }));
    stop = await startServer(MODEL);
    try {
      const looked = await until(items, (list) => list.every((item) => item.look), LONG);
      check("older pictures are looked at after a start", looked.every((item) => item.look?.v === LOOK_VERSION), looked.map((item) => item.look));
      // The model gives no kind when it is not sure, so a drawn mark can have none. A wrong one is a fault.
      check("the kinds are right", [undefined, "logo"].includes(looked.find((i) => i.id === ids.logo).look?.kind) && looked.find((i) => i.id === ids.dashboard).look?.kind === "dashboard", looked.map((item) => item.look));
      const call = await connect();
      for (const [query, name] of [["logo", "logo"], ["a brand mark for my new company", "logo"], ["dashboard with charts", "dashboard"], ["admin panel", "dashboard"]]) {
        const found = await call("search_references", { query });
        check(`"${query}" finds the ${name} first`, found.ids[0] === ids[name], found.text);
      }
      const logos = await call("search_references", { query: "logo" });
      check('"logo" does not bring the dashboard', !logos.ids.includes(ids.dashboard), logos.text);
      const boards = await call("search_references", { query: "admin panel" });
      check("the answer names the kind and asks for no description", /looks like: dashboard/.test(boards.text) && !/needs? a description/.test(boards.text), boards.text);
      const sheet = await call("contact_sheet", { source: "vault", query: "logo" });
      check("the contact sheet finds it too", !sheet.isError && sheet.text.includes(ids.logo), sheet.text);

      // A new save is looked at by itself, and a deleted one leaves nothing.
      const id = newId();
      const meta = Buffer.from(JSON.stringify({ id, kind: "image" })).toString("base64url");
      const mirrored = await sharp(PICTURES.logo).flop().png().toBuffer();
      const started = Date.now();
      const saved = await fetch(`${base}/vault/upload`, { method: "POST", headers: { "x-device-key": key, "x-username": "henrikkvamme", "x-meta": meta, "content-type": "application/octet-stream" }, body: mirrored });
      console.log(`     the save took ${Date.now() - started} ms`);
      const fresh = await until(async () => (await items()).find((item) => item.id === id), (item) => item?.look, LONG);
      check("a new save is looked at", saved.status === 200 && fresh.look?.v === LOOK_VERSION, fresh);
      check("a search finds both logos", (await call("search_references", { query: "logo" })).ids.sort().join() === [id, ids.logo].sort().join());
      check("one file per picture says what it shows", (await readdir(join(dataDir, "vault", OWNER, "look"))).length === 3);
    } finally {
      await stop();
    }

    // ---- The process of the model ----
    const events = [];
    const model = new Understanding(MODEL, (fields) => events.push(fields), 2, 300);
    const file = join(dataDir, "logo.png");
    await writeFile(file, PICTURES.logo);
    check("a picture gives 768 numbers", (await model.ofPicture(file)).length === 768);
    const broken = join(dataDir, "broken.png");
    await writeFile(broken, "no picture");
    check("a broken file is an error, not a crash", await model.ofPicture(broken).then(() => false, () => true));
    const first = model.child.pid;
    const lost = model.ofPicture(file).then(() => "answer", (error) => error.message);
    model.child.kill("SIGKILL");
    check("a crash of the process fails the open question", /ended/.test(await lost), await lost);
    check("the next question starts a new process", (await model.ofPicture(file)).length === 768 && model.child.pid !== first);
    check("the process ends when it is idle", await until(() => model.child === undefined, Boolean, 10_000));
    model.stop();
    check("no question after the stop", (await model.ofQuery("logo")) === undefined);
  },
  () => console.log(output.slice(-2500)),
).finally(() => rm(dataDir, { recursive: true, force: true }));
