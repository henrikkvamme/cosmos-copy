// Tests of the account store and the disk rules, with no server. Run it after `npm run build`:
//   node scripts/smoke-store.mjs
// Migration of links.json, one-time codes, and what happens when two accounts meet.

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, main, newKey, SERVER_DIR, sha } from "./lib.mjs";

const { LinkStore, MAX_DEVICES, newOwnerId, OtherVaultError, TooManyDevicesError, UnknownDeviceError } = await import(join(SERVER_DIR, "dist/store.js"));
const { DiskGuard, readLimits } = await import(join(SERVER_DIR, "dist/limits.js"));
const { PickStore } = await import(join(SERVER_DIR, "dist/picks.js"));

const root = await mkdtemp(join(tmpdir(), "tasteref-store-"));
let count = 0;
const newDir = async () => {
  const dir = join(root, String(++count));
  await mkdir(dir, { mode: 0o700 });
  return dir;
};
const events = [];
const log = (fields) => events.push(fields);
const quiet = () => undefined;
const token = (exp = Math.floor(Date.now() / 1000) + 86_400, text = "a.b.c") => ({ token: text, exp });
const readLinks = async (dir) => JSON.parse(await readFile(join(dir, "links.json"), "utf8"));
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

/** A store with a fake vault: `full` holds the owners that have references. */
async function newStore(dir) {
  const store = new LinkStore(dir ?? (await newDir()));
  await store.load(quiet);
  const full = new Set();
  const deleted = [];
  store.whenEmpty = async (owner, step) => {
    await new Promise((resolve) => setImmediate(resolve));
    return full.has(owner) ? false : step();
  };
  store.onAccountDeleted = (owner) => deleted.push(owner);
  return { store, full, deleted };
}
const connect = (store, user, key, name = "Browser") => store.connectDevice(store.createDeviceCode(user), key, name);
const link = async (store, id, key, more = {}) => {
  const result = await store.link({ username: `user${id}`, userId: String(id), token: token(), deviceKey: key, deviceName: "Old", ...more });
  await store.save();
  return result.account;
};

await main(async () => {
  // ---- Migration ----
  const at = "2026-11-01T10:00:00.000Z";
  const exp = Math.floor(Date.now() / 1000) + 86_400;
  const oldAccount = (id, name, more = {}) => ({ username: name, userId: id, token: { token: `tok-${id}`, exp }, devices: [{ keyHash: sha(`key-${id}`.padEnd(40, "x")), name: "Brave", linkedAt: at, lastSeen: at }], ...more });
  const files = {
    1: { version: 1, accounts: { ada: oldAccount("11", "Ada"), bob: oldAccount("22", "bob") } },
    2: { version: 2, accounts: { 11: oldAccount("11", "Ada", { users: ["user-ada"] }), 22: oldAccount("22", "bob", { users: [] }) } },
  };
  for (const version of [1, 2]) {
    const dir = await newDir();
    const before = JSON.stringify(files[version]);
    await writeFile(join(dir, "links.json"), before, { mode: 0o644 });
    const store = new LinkStore(dir);
    await store.load(log);
    const after = await readLinks(dir);
    const ada = after.accounts["11"];
    check(`v${version}: the file is version 3 and keeps the owner ids`, after.version === 3 && Object.keys(after.accounts).join() === "11,22" && ada.owner === "11", Object.keys(after.accounts));
    check(`v${version}: device, token and Cosmos link stay`, ada.devices.length === 1 && ada.devices[0].name === "Brave" && ada.devices[0].linkedAt === at && ada.token.token === "tok-11" && ada.cosmos.id === "11" && ada.cosmos.username === "Ada", ada);
    check(`v${version}: the signed-in user stays`, JSON.stringify(ada.users) === JSON.stringify(version === 2 ? ["user-ada"] : []), ada.users);
    const copy = join(dir, `links.json.v${version}-copy`);
    check(`v${version}: a copy of the old file is there, mode 600`, (await readFile(copy, "utf8")) === before && ((await stat(copy)).mode & 0o777) === 0o600);
    check(`v${version}: the old key and username still open the vault`, store.authenticate("ada", "key-11".padEnd(40, "x"), quiet)?.owner === "11" && !store.authenticate("bob", "key-11".padEnd(40, "x"), quiet));
    check(`v${version}: pick data under a username must move only from version 1`, store.legacyOwners.size === (version === 1 ? 2 : 0));
    if (version === 2) check("v2: the signed-in user keeps the account", (await store.personAccount("user-ada")).owner === "11");
    // authenticate() writes "last seen" in the background. Let it finish before the second start.
    await store.save();
    const settled = await readLinks(dir);
    const again = new LinkStore(dir);
    await again.load(quiet);
    await again.save();
    check(`v${version}: a second start changes nothing and makes no second copy`, JSON.stringify((await readLinks(dir)).accounts) === JSON.stringify(settled.accounts) && (await readdir(dir)).filter((name) => name.includes("copy")).length === 1);

    // A rollback put the old file back: the first copy stays.
    await writeFile(join(dir, "links.json"), JSON.stringify({ ...files[version], accounts: {} }));
    await new LinkStore(dir).load(quiet);
    check(`v${version}: a second migration does not write over the first copy`, (await readFile(copy, "utf8")) === before && (await readdir(dir)).filter((name) => name.includes("copy")).length === 2);
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(copy, old, old);
    await new LinkStore(dir).load(quiet);
    check(`v${version}: a copy goes after 30 days, because it holds tokens`, (await readdir(dir)).filter((name) => name.includes("copy")).length === 1);
  }
  {
    // The old file cannot be copied, so it must not be changed.
    const dir = await newDir();
    const before = JSON.stringify(files[2]);
    await writeFile(join(dir, "links.json"), before);
    await chmod(join(dir, "links.json"), 0o600);
    const store = new LinkStore(dir);
    store.keepOldCopy = () => Promise.reject(new Error("no space"));
    await store.load(log);
    const saved = await outcome(store.save());
    check("no copy possible: the old file stays as it is and nothing is written", saved.error && !store.writable && (await readFile(join(dir, "links.json"), "utf8")) === before);
    check("no copy possible: the old accounts still work", store.authenticate("ada", "key-11".padEnd(40, "x"), quiet)?.owner === "11");
  }
  {
    // links.json is there and cannot be read. root reads any file, so a directory stands for it.
    const dir = await newDir();
    await mkdir(join(dir, "links.json"));
    const store = new LinkStore(dir);
    await store.load(log);
    store.dropped.push("11");
    let deleted = 0;
    store.onAccountDeleted = () => (deleted += 1);
    const saved = await outcome(store.personAccount("ada"));
    check("a links.json that cannot be read is never written over", saved.error && !store.writable && deleted === 0 && (await stat(join(dir, "links.json"))).isDirectory());
    const file = join(await newDir(), "links.json");
    await writeFile(file, JSON.stringify(files[2]));
    await chmod(file, 0o000);
    if (process.getuid?.() !== 0) {
      const locked = new LinkStore(join(file, ".."));
      await locked.load(log);
      const refused = await outcome(locked.personAccount("ada"));
      await chmod(file, 0o600);
      check("  also with no right to read it", refused.error && (await readFile(file, "utf8")) === JSON.stringify(files[2]));
    }
  }
  check("an owner id of a person is never like a Cosmos user id", /^p_[0-9a-f]{32}$/.test(newOwnerId()) && newOwnerId() !== newOwnerId());

  // ---- A person with no Cosmos ----
  {
    const { store } = await newStore();
    const [a, b] = await Promise.all([store.personAccount("ada"), store.personAccount("ada")]);
    check("a new person gets one account, also for two requests at once", a === b && /^p_/.test(a.owner) && Object.keys((await readLinks(store.dir)).accounts).length === 1);
    const failing = (await newStore()).store;
    failing.writeFile = () => Promise.reject(new Error("disk full"));
    const failed = await outcome(failing.personAccount("ada"));
    check("an account that is not on disk is not given out", failed.error && !failing.accountOfUser("ada"));
  }

  // ---- One-time codes ----
  {
    const { store } = await newStore();
    const key = newKey();
    const code = store.createDeviceCode("ada");
    check("a code is 32 random bytes", /^[A-Za-z0-9_-]{43}$/.test(code) && code !== store.createDeviceCode("ada"));
    const account = await store.connectDevice(code, key, "Brave");
    check("a code connects the browser to the person who made it", account.users[0] === "ada" && store.accountOfKey(key, quiet)?.user === "ada");
    check("the same browser may repeat the call", (await store.connectDevice(code, key, "Brave")) === account && account.devices.length === 1);
    check("another browser cannot use the code", (await store.connectDevice(code, newKey(), "Evil")) === undefined && account.devices.length === 1);
    store.unlink(key);
    check("a used code does not bring a removed browser back", (await store.connectDevice(code, key, "Brave")) === undefined && !store.accountOfKey(key, quiet));
    check("an unknown code gives nothing", (await store.connectDevice(newKey(), key, "Brave")) === undefined);
    const late = store.createDeviceCode("ada");
    const now = Date.now;
    Date.now = () => now() + 60_001;
    const expired = await store.connectDevice(late, key, "Brave");
    Date.now = now;
    check("a code ends after 60 seconds", expired === undefined);
    const race = store.createDeviceCode("ada");
    const results = await Promise.all([store.connectDevice(race, newKey(), "1"), store.connectDevice(race, newKey(), "2")]);
    check("two browsers at once: one wins", results.filter(Boolean).length === 1);
    const stored = await readFile(store.file, "utf8");
    check("links.json holds no code and no key", ![code, late, race, key].some((secret) => stored.includes(secret)));
    const gone = store.createDeviceCode("ada");
    store.unbindUser("ada");
    check("a deleted person's code is dead", (await store.connectDevice(gone, key, "Brave")) === undefined);
    const many = (await newStore()).store;
    for (let index = 0; index < MAX_DEVICES; index++) await connect(many, "eve", newKey());
    check(`browser ${MAX_DEVICES + 1} is refused`, (await outcome(connect(many, "eve", newKey()))).error instanceof TooManyDevicesError);
  }

  // ---- Cosmos on a connected browser ----
  {
    const { store } = await newStore();
    const key = newKey();
    const mine = await connect(store, "ada", key);
    const linked = await link(store, 11, key, { connectedOnly: true });
    check("/link of a connected key adds Cosmos to that person's vault", linked === mine && mine.cosmos.id === "11" && !store.account("11"));
    const other = newKey();
    const theirs = await connect(store, "eve", other);
    await link(store, 11, other, { connectedOnly: true });
    check("the same Cosmos account in two vaults: neither gets into the other", theirs.cosmos.id === "11" && theirs.owner !== mine.owner && store.accountOfKey(other, quiet).account === theirs && store.accountOfKey(key, quiet).account === mine);
    check("a key opens only its own vault, also with the shared username", store.authenticate("user11", key, quiet) === mine && store.authenticate("user11", other, quiet) === theirs);
    const oldBrowser = newKey();
    const old = await link(store, 11, oldBrowser);
    check("a Cosmos login alone never opens a person's vault", old.owner === "11" && old !== mine && old !== theirs && old.users.length === 0);
    const late = await outcome(link(store, 11, newKey(), { connectedOnly: true }));
    check("a late /link cannot bring a removed browser back", late.error instanceof UnknownDeviceError);
    store.unlinkCosmos("ada");
    check("unlink Cosmos: the vault and the browser stay, the token goes", !mine.cosmos && !mine.token && mine.devices.length === 1);
  }

  // ---- Two accounts meet: an older Cosmos vault, and a person ----
  {
    const { store, full, deleted } = await newStore();
    const key = newKey();
    const older = await link(store, 11, key);
    full.add("11");
    const fresh = (await store.personAccount("ada")).owner;
    const result = await connect(store, "ada", key);
    check("new empty account + older vault: the person gets the older vault", result.owner === "11" && older.users.join() === "ada" && store.accountOfUser("ada") === older && older.devices.length === 1 && older.token);
    check("  and the empty account goes", !store.account(fresh) && deleted.join() === fresh && Object.keys((await readLinks(store.dir)).accounts).join() === "11", deleted);
    check("  and the old key URL still works", store.authenticate("user11", key, quiet) === older);
  }
  {
    const { store, full, deleted } = await newStore();
    const key = newKey();
    const second = newKey();
    const older = await link(store, 11, key);
    await link(store, 11, second);
    full.add("11");
    const mine = await store.personAccount("ada");
    full.add(mine.owner);
    const before = JSON.stringify([older, mine]);
    const result = await outcome(connect(store, "ada", key));
    check("both hold references: refused, and nothing changed", result.error instanceof OtherVaultError && JSON.stringify([older, mine]) === before && deleted.length === 0, result.error?.message);
    check("  and the text names the choices", /Nothing was changed/.test(result.error?.message) && /disconnect/i.test(result.error?.message));
    store.unlink(key);
    check("  after a disconnect the browser can join the person's vault", (await connect(store, "ada", key)) === mine && older.devices.length === 1 && deleted.length === 0);
  }
  {
    const { store, full, deleted } = await newStore();
    const key = newKey();
    await link(store, 11, key);
    const mine = await store.personAccount("ada");
    full.add(mine.owner);
    const result = await connect(store, "ada", key);
    check("older account is empty: its browser and Cosmos link come over", result === mine && mine.cosmos.id === "11" && mine.token && mine.devices.length === 1 && deleted.join() === "11", deleted);
  }
  {
    const { store, full, deleted } = await newStore();
    const key = newKey();
    const bobs = await connect(store, "bob", key);
    full.add(bobs.owner);
    const result = await connect(store, "ada", key);
    check("a browser of another person: only the browser moves", result.users.join() === "ada" && result.owner !== bobs.owner && bobs.devices.length === 0 && store.accountOfUser("bob") === bobs && deleted.length === 0);
    check("  and nobody gets the other vault", !bobs.users.includes("ada") && !result.users.includes("bob"));
  }
  {
    // The new extension connected first, and then its Cosmos login proves the older vault.
    const { store, full, deleted } = await newStore();
    const older = await link(store, 11, newKey());
    full.add("11");
    const key = newKey();
    const mine = await connect(store, "ada", key);
    const linked = await link(store, 11, key, { connectedOnly: true });
    check("/link of an empty new account joins the older vault of that Cosmos login", linked === older && older.users.join() === "ada" && store.accountOfKey(key, quiet).account === older && deleted.join() === mine.owner, deleted);
  }
  {
    const { store, full, deleted } = await newStore();
    const older = await link(store, 11, newKey());
    full.add("11");
    const key = newKey();
    const mine = await connect(store, "ada", key);
    full.add(mine.owner);
    await link(store, 11, key, { connectedOnly: true });
    check("/link when both hold references: both vaults stay, Cosmos is added", mine.cosmos.id === "11" && older.users.length === 0 && older.devices.length === 1 && deleted.length === 0);
    const taken = newKey();
    const eves = await connect(store, "eve", taken);
    older.users.push("ada2");
    await link(store, 11, taken, { connectedOnly: true });
    check("/link never opens an older vault that has a person", store.accountOfUser("eve") === eves && !older.users.includes("eve") && eves.cosmos.id === "11");
  }
  {
    // The page of an old extension: /connect.
    const { store, full } = await newStore();
    const key = newKey();
    const older = await link(store, 11, key);
    full.add("11");
    const taken = store.startConnect(key).ticket;
    const mine = await store.personAccount("ada");
    full.add(mine.owner);
    const refused = await outcome(store.confirmConnect(taken, "ada"));
    check("old /connect: refused when the person would leave a vault behind", refused.error instanceof OtherVaultError && older.users.length === 0 && store.accountOfUser("ada") === mine);
    full.delete(mine.owner);
    check("old /connect: works for an empty account", (await store.confirmConnect(store.startConnect(key).ticket, "ada")) === older && older.users.join() === "ada");
    const second = await outcome(store.confirmConnect(store.startConnect(key).ticket, "eve"));
    check("old /connect: a vault with a person takes no second one", second.error instanceof OtherVaultError && older.users.join() === "ada");
  }
  {
    // One old browser signs in to another Cosmos account.
    const { store, full, deleted } = await newStore();
    const key = newKey();
    await link(store, 11, key);
    full.add("11");
    await link(store, 22, key);
    check("another Cosmos login in the last browser: the first vault is kept, with no token", store.account("11")?.kept === true && !store.account("11").token && deleted.length === 0 && store.accountOfKey(key, quiet).account.owner === "22");
    const back = await link(store, 11, key);
    check("  and comes back with its login", back.owner === "11" && !back.kept && deleted.join() === "22", deleted);
    store.unlink(key);
    await store.save();
    check("  an explicit disconnect of the last browser still deletes it", !store.account("11") && deleted.join() === "22,11", deleted);
  }

  // ---- Agents ----
  {
    const dir = await newDir();
    const { store } = await newStore(dir);
    const { owner } = await store.personAccount("ada");
    check("an agent that never called has no time", store.agentSeen(owner, "ada", "client") === undefined);
    store.sawAgent(owner, "ada", "client", quiet);
    await store.save();
    const again = (await newStore(dir)).store;
    check("the time of an agent is there after a restart", Math.abs(Date.now() - Date.parse(again.agentSeen(owner, "ada", "client"))) < 5000 && again.agentSeen(owner, "eve", "client") === undefined);
    again.forgetAgent("ada", "client");
    check("a removed agent has no time", again.agentSeen(owner, "ada", "client") === undefined);
  }

  // ---- Limits and the disk ----
  {
    const lines = [];
    const limits = readLimits({ VAULT_LIMIT_OVERRIDES: "11=5120, p_ab:10,typo" }, (line) => lines.push(line));
    check("limits: default 1024 MB, 20 GB free, overrides per owner", limits.defaultBytes === 1024 ** 3 && limits.minFreeBytes === 20 * 1024 ** 3 && limits.overrides.get("11") === 5 * 1024 ** 3 && limits.overrides.get("p_ab") === 10 * 1024 ** 2 && limits.overrides.size === 2);
    check("limits: a typing error is in the log", lines.length === 1 && lines[0].event === "vault_limit_override_ignored");
    let free = 30 * 1024 ** 3;
    const seen = [];
    const guard = new DiskGuard("/", 20 * 1024 ** 3, (line) => seen.push(line), async () => free);
    const room = [await guard.hasRoom()];
    free = 19 * 1024 ** 3;
    room.push(await guard.hasRoom(), await guard.hasRoom(), await guard.hasRoom());
    free = 21 * 1024 ** 3;
    room.push(await guard.hasRoom());
    check("disk: refuses under the minimum and takes again above it", room.join() === "true,false,false,false,true", room);
    check("disk: one log line per change", seen.map((line) => line.event).join() === "vault_disk_low,vault_disk_ok", seen);
    check("disk: the real number of this disk can be read", (await new DiskGuard(root, 1, quiet).hasRoom()) === true && (await new DiskGuard(root, 2 ** 60, quiet).hasRoom()) === false);
  }
  {
    const dir = await newDir();
    const picks = new PickStore(dir);
    await picks.load(quiet, new Map());
    check("picks: an owner with nothing has no data", (await picks.hasData("p_1")) === false);
    await mkdir(join(dir, "history"), { recursive: true });
    await writeFile(join(dir, "history", "p_2.json"), "{broken");
    check("picks: a history that cannot be read does not count as empty", Boolean((await outcome(picks.hasData("p_2"))).error));
    await picks.addHistory("p_3", { task: "t", at: new Date().toISOString(), picked: [], passed: [] });
    check("picks: a history counts", (await picks.hasData("p_3")) === true);
  }
  await rm(root, { recursive: true, force: true });
});
