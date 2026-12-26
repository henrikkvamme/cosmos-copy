// The accounts: who may use which vault, and the Cosmos login that belongs to it.
//
// An account is keyed by its owner id, the owner key of all its data (vault, picks, history).
//   - A person who signs in with Google gets an owner id "p_<32 hex>". Only that person's session can
//     let a browser in, with a one-time code (connectDevice).
//   - An account from before that, or one that a browser made with a Cosmos login alone, has the
//     Cosmos user id (digits) as its owner id. A Cosmos login for that id opens it, as before.
// So an owner id of one kind never looks like one of the other kind. Lower case only: picks.ts
// lower-cases the owner in its file names.
//
// The Cosmos account is a part of an account and never its identity. Two accounts can link the same
// Cosmos account, and neither gets into the vault of the other through it.
//
// The data is one JSON file (DATA_DIR/links.json, mode 600). The process keeps it in memory and
// writes the whole file again after each change: to a temporary file first, then a rename, so a
// crash never leaves half a file. Device keys are stored only as SHA-256 hashes.
//
// Never log a token, a device key, a ticket or a code.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

export interface Device {
  /** SHA-256 of the device key, hex. */
  keyHash: string;
  name: string;
  linkedAt: string;
  lastSeen: string;
  /** The signed-in user who connected this browser with a code. Not set for a browser that came in with a Cosmos login. */
  user?: string;
}

export interface CosmosLink {
  /** The Cosmos user id. Cosmos lets a person change the username, so the username is never an identity. */
  id: string;
  /** The present username. Display and the key route only. */
  username: string;
}

/** When an MCP client last used the vault for a user. */
export interface AgentSeen {
  user: string;
  client: string;
  lastSeen: string;
}

export interface LinkedToken {
  token: string;
  /** Expiry of the token (the JWT "exp"), in seconds since 1970. */
  exp: number;
}

export interface Account {
  /** The owner key of the data of this account. */
  owner: string;
  cosmos?: CosmosLink;
  /** The login token of `cosmos`. */
  token?: LinkedToken;
  devices: Device[];
  /** The signed-in users (Better Auth user ids) of this account. */
  users: string[];
  agents?: AgentSeen[];
  /**
   * The last browser of this account moved to another Cosmos account, and the vault holds references.
   * The account stays until a browser with its Cosmos login comes back.
   */
  kept?: true;
}

interface FileData {
  version: 3;
  /** Key: the owner id. */
  accounts: Record<string, Account>;
  /**
   * Username (lower case) to owner id of the accounts of a version 1 file, while their pick
   * data has not moved to the owner id yet. It stays in the file until the move is complete, so a
   * crash or a failed move is taken up again at the next start.
   */
  legacy?: Record<string, string>;
}

/** An account in a file of version 1 or 2: the Cosmos account was its identity. */
interface OldAccount {
  username: string;
  userId: string;
  token?: LinkedToken;
  devices: Device[];
  users?: string[];
}

/** A connect ticket: the right to link the account of one device to the user who confirms. */
interface Ticket {
  keyHash: string;
  owner: string;
  expires: number;
}

/** A device code: the right to connect one browser to the vault of the user who made it. */
interface DeviceCode {
  userId: string;
  expires: number;
  /** The browser that used it. The same browser may ask again, because its first answer can get lost. */
  usedBy?: string;
}

const TICKET_TTL_MS = 10 * 60_000;
const MAX_TICKETS = 1_000;
export const DEVICE_CODE_TTL_MS = 60_000;
const MAX_CODES = 2_000;
/** The copy of a links.json of an older version holds Cosmos tokens. It goes after this time. */
const OLD_COPY_DAYS = 30;

export const MAX_DEVICES = 20;
/** A token that expires within this margin counts as expired. */
const EXPIRY_MARGIN_S = 60;
/** Write lastSeen at most this often, so each MCP request does not write the file. */
const LAST_SEEN_INTERVAL_MS = 60 * 60_000;
const DUMMY_HASH = createHash("sha256").update("no-device").digest("hex");

export function hashKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function isExpired(token: LinkedToken): boolean {
  return token.exp - EXPIRY_MARGIN_S <= nowSeconds();
}

export class TooManyDevicesError extends Error {
  constructor() {
    super(`This account has ${MAX_DEVICES} connected browsers. Disconnect one first.`);
  }
}

/** The key belongs to no account, and the caller wanted one that does. */
export class UnknownDeviceError extends Error {}

/** Two accounts meet and each holds data of its own. Nothing was changed. */
export class OtherVaultError extends Error {}

/** A new owner id. It never looks like a Cosmos user id (digits) and is longer than a username can be. */
export function newOwnerId(): string {
  return `p_${randomBytes(16).toString("hex")}`;
}

function fromOldAccount({ username, userId, token, devices, users }: OldAccount): Account {
  if (typeof username !== "string" || typeof userId !== "string" || !userId || !Array.isArray(devices)) throw new Error("bad account");
  return { owner: userId, cosmos: { id: userId, username }, ...(token ? { token } : {}), devices, users: Array.isArray(users) ? users : [] };
}

export interface LinkResult {
  account: Account;
  deviceAdded: boolean;
  tokenUpdated: boolean;
}

export class LinkStore {
  readonly file: string;
  /** False when the data directory cannot be written. /link then answers 503. */
  writable = false;
  private data: FileData = { version: 3, accounts: {} };
  private writes: Promise<void> = Promise.resolve();
  private turns: Promise<void> = Promise.resolve();
  /** Set when links.json is there but could not be read, or not copied before its first change: it must not be overwritten then. */
  private locked = false;
  /** Connect tickets by the SHA-256 hash of the ticket. In memory only: a restart ends them. */
  private readonly tickets = new Map<string, Ticket>();
  /** Device codes by the SHA-256 hash of the code. In memory only. */
  private readonly codes = new Map<string, DeviceCode>();
  /** Accounts of new users that are not on disk yet. */
  private readonly creating = new Map<string, Promise<Account>>();
  /**
   * Username (lower case) to owner id for the accounts of a version 1 file. The pick data of
   * such an account was stored under the username and must move to the owner id.
   */
  legacyOwners = new Map<string, string>();
  /** Accounts that were deleted in memory. Their other data goes after the next write of the file. */
  private readonly dropped: string[] = [];
  /** Called with the owner id of each account whose deletion is on disk, so its other data can go. */
  onAccountDeleted: (owner: string) => void = () => undefined;
  /**
   * Runs the step when the owner has no references and no picks, with no save of that owner between
   * the check and the step. Returns what the step returned, or false when the owner has data.
   */
  whenEmpty: (owner: string, step: () => boolean) => Promise<boolean> = async (_owner, step) => step();

  constructor(readonly dir: string) {
    this.file = join(dir, "links.json");
  }

  async load(log: (fields: Record<string, unknown>) => void): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await access(this.dir, constants.W_OK);
      this.writable = true;
    } catch (error) {
      log({ level: "error", event: "store_unwritable", dir: this.dir, error: (error as Error).message });
    }
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // The accounts are in that file. A write from this empty state would delete them all.
        this.locked = true;
        this.writable = false;
        log({ level: "error", event: "store_unreadable", error: (error as Error).message });
      }
      return;
    }
    let version: number;
    try {
      const parsed = JSON.parse(text) as { version?: unknown; accounts?: Record<string, Account | OldAccount>; legacy?: Record<string, string> };
      if ((parsed?.version !== 1 && parsed?.version !== 2 && parsed?.version !== 3) || typeof parsed.accounts !== "object" || parsed.accounts === null) {
        throw new Error("unknown format");
      }
      version = parsed.version;
      const accounts: Record<string, Account> = {};
      for (const stored of Object.values(parsed.accounts)) {
        const account = version === 3 ? (stored as Account) : fromOldAccount(stored as OldAccount);
        if (typeof account.owner !== "string" || !account.owner || !Array.isArray(account.devices) || !Array.isArray(account.users)) throw new Error("bad account");
        if (accounts[account.owner]) throw new Error("two accounts with one owner id");
        accounts[account.owner] = account;
        // Version 1 kept the pick data under the username.
        if (version === 1) this.legacyOwners.set(account.cosmos!.username.toLowerCase(), account.owner);
      }
      if (version > 1 && parsed.legacy && typeof parsed.legacy === "object") {
        for (const [name, owner] of Object.entries(parsed.legacy)) if (typeof owner === "string") this.legacyOwners.set(name, owner);
      }
      this.data = { version: 3, accounts, ...(this.legacyOwners.size ? { legacy: Object.fromEntries(this.legacyOwners) } : {}) };
      log({ event: "store_loaded", accounts: Object.keys(accounts).length, version });
    } catch (error) {
      // A broken file only means that the devices must link again. Keep it aside for a look.
      const aside = `${this.file}.broken-${Date.now()}`;
      log({ level: "error", event: "store_broken", movedTo: aside, error: (error as Error).message });
      await rename(this.file, aside).catch(() => undefined);
      return;
    }
    await this.dropOldCopies(log);
    if (version === 3 || !this.writable) return;
    // The first write of the new version comes after a copy of the old file, never before it.
    try {
      const copy = await this.keepOldCopy(version);
      log({ event: "store_migrated", from: version, copy: basename(copy) });
    } catch (error) {
      this.locked = true;
      this.writable = false;
      log({ level: "error", event: "store_copy_failed", error: (error as Error).message });
      return;
    }
    await this.save();
  }

  /** Copies links.json of an older version, mode 600, and never over an earlier copy. */
  private async keepOldCopy(version: number): Promise<string> {
    let copy = `${this.file}.v${version}-copy`;
    if (await stat(copy).then(() => true, () => false)) copy = `${copy}-${Date.now()}`;
    await copyFile(this.file, copy, constants.COPYFILE_EXCL);
    await chmod(copy, 0o600);
    const handle = await open(copy, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    return copy;
  }

  private async dropOldCopies(log: (fields: Record<string, unknown>) => void): Promise<void> {
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (!/^links\.json\.v\d+-copy(-\d+)?$/.test(name)) continue;
      const path = join(this.dir, name);
      const age = Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now());
      if (age < OLD_COPY_DAYS * 86_400_000) continue;
      await unlink(path).catch(() => undefined);
      log({ event: "store_old_copy_removed" });
    }
  }

  /** The pick data of the version 1 accounts has moved: forget the usernames they were stored under. */
  async finishMigration(): Promise<void> {
    if (!this.data.legacy) return;
    delete this.data.legacy;
    this.legacyOwners.clear();
    await this.save();
  }

  /** Writes the current data. Writes run one after the other. */
  save(): Promise<void> {
    const run = this.writes.then(() => this.writeFile());
    this.writes = run.catch(() => undefined);
    return run;
  }

  private async writeFile(): Promise<void> {
    if (this.locked) throw new Error("links.json could not be read or copied, so it is not overwritten");
    const text = JSON.stringify(this.data, null, 2) + "\n";
    const dropped = this.dropped.splice(0);
    try {
      await writeFileAtomic(this.file, text);
    } catch (error) {
      this.dropped.unshift(...dropped);
      throw error;
    }
    // The file no longer has these accounts, so their other data can go. Before the write a
    // restart would bring the account back, and its data must then still be there.
    for (const owner of dropped) if (!this.data.accounts[owner]) this.onAccountDeleted(owner);
  }

  /** The signed-in users of all accounts. */
  linkedUsers(): string[] {
    return [...new Set(Object.values(this.data.accounts).flatMap((account) => account.users))];
  }

  private saveInBackground(log: (fields: Record<string, unknown>) => void): void {
    this.save().catch((error: unknown) => log({ level: "error", event: "store_write_failed", error: (error as Error).message }));
  }

  /** The account with this owner id. */
  account(owner: string): Account | undefined {
    return this.data.accounts[owner];
  }

  /** The account of a signed-in user. */
  accountOfUser(authUserId: string): Account | undefined {
    return Object.values(this.data.accounts).find((account) => account.users.includes(authUserId));
  }

  /**
   * The account of a signed-in user. A new user gets one here, and it is on disk before this returns:
   * an owner id that a restart forgets would take the saved references with it.
   */
  personAccount(authUserId: string): Promise<Account> {
    const pending = this.creating.get(authUserId);
    if (pending) return pending;
    const existing = this.accountOfUser(authUserId);
    if (existing) return Promise.resolve(existing);
    const account: Account = { owner: newOwnerId(), devices: [], users: [authUserId] };
    this.data.accounts[account.owner] = account;
    const run = this.save()
      .then(
        () => account,
        (error: unknown) => {
          if (this.data.accounts[account.owner] === account) delete this.data.accounts[account.owner];
          throw error;
        },
      )
      .finally(() => this.creating.delete(authUserId));
    this.creating.set(authUserId, run);
    return run;
  }

  private find(keyHash: string): { account: Account; device: Device } | undefined {
    let found: { account: Account; device: Device } | undefined;
    for (const account of Object.values(this.data.accounts)) {
      for (const device of account.devices) if (sameHash(device.keyHash, keyHash) && !found) found = { account, device };
    }
    return found;
  }

  private seen(device: Device, log: (fields: Record<string, unknown>) => void): void {
    if (Date.now() - Date.parse(device.lastSeen) <= LAST_SEEN_INTERVAL_MS) return;
    device.lastSeen = new Date().toISOString();
    this.saveInBackground(log);
  }

  /** The account of a device key, and the signed-in person of that browser when there is one. */
  accountOfKey(key: string, log: (fields: Record<string, unknown>) => void): { account: Account; user?: string } | undefined {
    const found = this.find(hashKey(key));
    if (!found) return undefined;
    this.seen(found.device, log);
    return { account: found.account, user: found.device.user ?? found.account.users[0] };
  }

  /**
   * Checks a device key for the vault of one Cosmos username. The check takes about the same time for
   * a wrong key, an unknown username and a good key.
   */
  authenticate(username: string, key: string, log: (fields: Record<string, unknown>) => void): Account | undefined {
    const keyHash = hashKey(key);
    const name = username.toLowerCase();
    let account: Account | undefined;
    let found: Device | undefined;
    let compared = false;
    // A device key belongs to one account. The username in the URL must be the present username of that account.
    for (const candidate of Object.values(this.data.accounts)) {
      if (candidate.cosmos?.username.toLowerCase() !== name) continue;
      for (const device of candidate.devices) {
        compared = true;
        if (sameHash(device.keyHash, keyHash) && !found) {
          found = device;
          account = candidate;
        }
      }
    }
    if (!compared) sameHash(DUMMY_HASH, keyHash);
    if (!account || !found) return undefined;
    this.seen(found, log);
    return account;
  }

  /** The token of an account. An expired token is deleted here. */
  token(owner: string, log: (fields: Record<string, unknown>) => void): LinkedToken | undefined {
    const account = this.account(owner);
    if (!account?.token) return undefined;
    if (isExpired(account.token)) {
      delete account.token;
      log({ event: "token_expired", username: account.cosmos?.username });
      this.saveInBackground(log);
      return undefined;
    }
    return account.token;
  }

  /** Deletes a token that Cosmos refused, unless a newer token replaced it in the meantime. */
  dropToken(owner: string, token: string, log: (fields: Record<string, unknown>) => void): void {
    const account = this.account(owner);
    if (account?.token?.token !== token) return;
    delete account.token;
    log({ event: "token_refused", username: account.cosmos?.username });
    this.saveInBackground(log);
  }

  /** Steps that move browsers and people between accounts run one after the other. */
  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const run = this.turns.then(step);
    this.turns = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Sets the Cosmos account and its token. A stored token of the same account stays when it expires later. */
  private setCosmos(account: Account, cosmos: CosmosLink, token: LinkedToken): boolean {
    if (account.cosmos?.id !== cosmos.id) delete account.token;
    account.cosmos = cosmos;
    const stored = account.token;
    const updated = !stored || isExpired(stored) || token.exp > stored.exp;
    if (updated) account.token = { token: token.token, exp: token.exp };
    return updated;
  }

  /**
   * Links a Cosmos account. Call only after Cosmos accepted the token.
   *
   * A browser that a signed-in person connected with a code adds Cosmos to that person's account.
   * Any other browser opens the account of the Cosmos user id itself. A device key belongs to one
   * account: it is removed from any other. Save after it.
   *
   * `connectedOnly`: a key that no account has throws UnknownDeviceError, so a late call cannot bring
   * a removed browser back.
   */
  link(input: { username: string; userId: string; token: LinkedToken; deviceKey: string; deviceName: string; connectedOnly?: boolean }): Promise<LinkResult> {
    return this.inTurn(() => this.linkOne(input));
  }

  private async linkOne(input: { username: string; userId: string; token: LinkedToken; deviceKey: string; deviceName: string; connectedOnly?: boolean }): Promise<LinkResult> {
    const keyHash = hashKey(input.deviceKey);
    const now = new Date().toISOString();
    const cosmos: CosmosLink = { id: input.userId, username: input.username };

    let found = this.find(keyHash);
    if (!found && input.connectedOnly) throw new UnknownDeviceError("This browser is not connected.");
    const user = found?.device.user;
    if (found && user) {
      const mine = found.account;
      const older = this.account(input.userId);
      // The Cosmos login proves that this person owns the older account, which no person has yet. When
      // the new account is still empty, the person moves to the older vault. Otherwise both stay.
      if (older && this.canJoin(user, mine, older)) {
        await this.whenEmpty(mine.owner, () => this.canJoin(user, mine, older) && this.movePerson(user, mine, older));
        this.dropEmptyAccounts();
      }
      found = this.find(keyHash);
    }
    if (found?.device.user) {
      found.device.name = input.deviceName;
      found.device.lastSeen = now;
      const tokenUpdated = this.setCosmos(found.account, cosmos, input.token);
      return { account: found.account, deviceAdded: false, tokenUpdated };
    }

    // A browser with a Cosmos login alone: the account of that Cosmos user id.
    const key = input.userId;
    const isFull = () => {
      const target = this.account(key);
      return target && target.devices.length >= MAX_DEVICES && !target.devices.some((device) => sameHash(device.keyHash, keyHash));
    };
    if (isFull()) throw new TooManyDevicesError();
    const before = found?.account;
    if (before && before.owner !== key && before.users.length === 0 && before.devices.length === 1) {
      const empty = await this.whenEmpty(before.owner, () => true);
      if (isFull()) throw new TooManyDevicesError();
      if (!empty) {
        before.kept = true;
        delete before.token;
      }
    }

    this.removeDeviceEverywhere(keyHash, key);
    // Read again: the clean-up above deletes an account with no device and no user, and this one can be that.
    let account = this.data.accounts[key];
    if (!account) {
      account = { owner: key, devices: [], users: [] };
      this.data.accounts[key] = account;
      // It is back, so its data must stay.
      const pending = this.dropped.indexOf(key);
      if (pending >= 0) this.dropped.splice(pending, 1);
    }
    delete account.kept;
    const existing = account.devices.find((device) => sameHash(device.keyHash, keyHash));
    if (existing) {
      existing.name = input.deviceName;
      existing.lastSeen = now;
    } else {
      account.devices.push({ keyHash, name: input.deviceName, linkedAt: now, lastSeen: now });
    }
    const tokenUpdated = this.setCosmos(account, cosmos, input.token);
    return { account, deviceAdded: !existing, tokenUpdated };
  }

  /** Removes one device. An account with no devices and no users is deleted, with its token. */
  unlink(deviceKey: string): boolean {
    return this.removeDeviceEverywhere(hashKey(deviceKey));
  }

  /** Removes the Cosmos account and its token from the account of a user. The vault stays. Save after it. */
  unlinkCosmos(authUserId: string): boolean {
    const account = this.accountOfUser(authUserId);
    if (!account?.cosmos) return false;
    delete account.cosmos;
    delete account.token;
    return true;
  }

  // ---- Signed-in users ----

  /** Notes that an MCP client used the vault for a user. The file is written at most once an hour per client. */
  sawAgent(owner: string, user: string, client: string, log: (fields: Record<string, unknown>) => void): void {
    const account = this.account(owner);
    if (!account || !client) return;
    account.agents ??= [];
    const agent = account.agents.find((entry) => entry.user === user && entry.client === client);
    const now = new Date();
    const stale = !agent || now.getTime() - Date.parse(agent.lastSeen) > LAST_SEEN_INTERVAL_MS;
    // The time in memory is exact. The one on disk is at most an hour old.
    if (agent) this.recent.set(`${user} ${client}`, now.toISOString());
    else account.agents.push({ user, client, lastSeen: now.toISOString() });
    if (!stale) return;
    if (agent) agent.lastSeen = now.toISOString();
    this.saveInBackground(log);
  }

  private readonly recent = new Map<string, string>();

  agentSeen(owner: string, user: string, client: string): string | undefined {
    const stored = this.account(owner)?.agents?.find((entry) => entry.user === user && entry.client === client)?.lastSeen;
    return stored && (this.recent.get(`${user} ${client}`) ?? stored);
  }

  /** The user removed a client. Save after it. */
  forgetAgent(user: string, client: string): void {
    this.recent.delete(`${user} ${client}`);
    for (const account of Object.values(this.data.accounts)) {
      if (account.agents) account.agents = account.agents.filter((entry) => entry.user !== user || entry.client !== client);
    }
  }

  /** True when the account of a device key has a signed-in user. Undefined when no account has that device. */
  connected(deviceKey: string): boolean | undefined {
    const account = this.find(hashKey(deviceKey))?.account;
    return account ? account.users.length > 0 : undefined;
  }

  /** Makes a one-time code that connects one browser to the vault of the user. Only its hash is kept. */
  createDeviceCode(authUserId: string): string {
    const now = Date.now();
    for (const [hash, code] of this.codes) if (code.expires <= now) this.codes.delete(hash);
    while (this.codes.size >= MAX_CODES) this.codes.delete(this.codes.keys().next().value!);
    const code = randomBytes(32).toString("base64url");
    this.codes.set(hashKey(code), { userId: authUserId, expires: now + DEVICE_CODE_TTL_MS });
    return code;
  }

  /**
   * Uses a device code: the browser with this key joins the vault of the person who made the code.
   * Undefined when the code is unknown, expired or used by another browser.
   *
   * The key can belong to an older account:
   *   - One with no signed-in user (it came in with a Cosmos login alone). When the person's own
   *     account is still empty, the person moves to the older account and its vault. When the older
   *     account is empty, the browser and the Cosmos link come over. When both hold data, nothing
   *     changes and this throws OtherVaultError.
   *   - One of another signed-in person. Only the browser moves. That vault stays with its person.
   */
  connectDevice(code: string, deviceKey: string, name: string): Promise<Account | undefined> {
    return this.inTurn(() => this.connectOne(code, hashKey(deviceKey), name));
  }

  private async connectOne(code: string, keyHash: string, name: string): Promise<Account | undefined> {
    const entry = this.codes.get(hashKey(code));
    if (!entry || entry.expires <= Date.now()) return undefined;
    const user = entry.userId;
    if (entry.usedBy !== undefined) {
      const found = sameHash(entry.usedBy, keyHash) ? this.find(keyHash) : undefined;
      return found?.account.users.includes(user) ? found.account : undefined;
    }
    entry.usedBy = keyHash;

    const mine = await this.personAccount(user);
    const found = this.find(keyHash);
    let target = mine;
    if (!found) {
      this.addDevice(mine, { keyHash, name, linkedAt: new Date().toISOString(), lastSeen: "" });
    } else if (found.account !== mine) {
      const older = found.account;
      const move = (): boolean => {
        const device = older.devices.find((candidate) => sameHash(candidate.keyHash, keyHash));
        if (!device) return false;
        this.addDevice(mine, device);
        older.devices = older.devices.filter((candidate) => candidate !== device);
        return true;
      };
      if (older.users.length > 0) {
        move();
      } else if (this.canJoin(user, mine, older) && (await this.whenEmpty(mine.owner, () => this.canJoin(user, mine, older) && this.movePerson(user, mine, older)))) {
        target = older;
      } else {
        if (mine.devices.length >= MAX_DEVICES) throw new TooManyDevicesError();
        const moved = await this.whenEmpty(older.owner, () => {
          if (older.users.length > 0 || !move()) return false;
          if (!mine.cosmos && older.cosmos) {
            mine.cosmos = older.cosmos;
            if (older.token) mine.token = older.token;
          }
          return true;
        });
        if (!moved) {
          throw new OtherVaultError(
            `This browser already has a vault with saved references${older.cosmos ? ` (Cosmos @${older.cosmos.username})` : ""}, and so does your account. ` +
              "Nothing was changed. Sign in with a Google account that has no saved references yet to keep this browser's vault, or disconnect the browser in the extension first to use your account's vault here.",
          );
        }
      }
    }
    const device = target.devices.find((candidate) => sameHash(candidate.keyHash, keyHash));
    // The browser was unlinked while this ran.
    if (!device) return undefined;
    device.user = user;
    device.name = name;
    device.lastSeen = new Date().toISOString();
    for (const [hash, ticket] of this.tickets) if (sameHash(ticket.keyHash, keyHash) && ticket.owner !== target.owner) this.tickets.delete(hash);
    await this.save();
    // Only after the write: an account that lost its last browser and has no user goes.
    if (this.dropEmptyAccounts()) await this.save();
    return target;
  }

  private addDevice(account: Account, device: Device): void {
    if (account.devices.length >= MAX_DEVICES) throw new TooManyDevicesError();
    account.devices.push(device);
    delete account.kept;
  }

  /** True when a person with a new account can move to an older account that has no person. */
  private canJoin(user: string, mine: Account, older: Account): boolean {
    return (
      mine !== older &&
      this.data.accounts[mine.owner] === mine &&
      this.data.accounts[older.owner] === older &&
      !mine.cosmos &&
      mine.users.length === 1 &&
      mine.users[0] === user &&
      older.users.length === 0 &&
      older.devices.length + mine.devices.length <= MAX_DEVICES
    );
  }

  /** Moves a user from one account to another, with the browsers that the user connected and the times of the agents. */
  private movePerson(user: string, from: Account, to: Account): true {
    from.users = from.users.filter((id) => id !== user);
    if (!to.users.includes(user)) to.users.push(user);
    to.devices.push(...from.devices.filter((device) => device.user === user));
    from.devices = from.devices.filter((device) => device.user !== user);
    const agents = (from.agents ?? []).filter((agent) => agent.user === user);
    if (agents.length) {
      to.agents = [...(to.agents ?? []), ...agents];
      from.agents = from.agents!.filter((agent) => agent.user !== user);
    }
    delete to.kept;
    return true;
  }

  /**
   * Makes a connect ticket for the account of a device key. The ticket is returned once, and
   * only its hash is kept. Undefined when no account with a Cosmos link has that device.
   */
  startConnect(deviceKey: string): { ticket: string; username: string } | undefined {
    const keyHash = hashKey(deviceKey);
    const account = this.find(keyHash)?.account;
    if (!account?.cosmos) return undefined;
    const now = Date.now();
    for (const [hash, ticket] of this.tickets) if (ticket.expires <= now) this.tickets.delete(hash);
    while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value!);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(hashKey(ticket), { keyHash, owner: account.owner, expires: now + TICKET_TTL_MS });
    return { ticket, username: account.cosmos.username };
  }

  /** The account a ticket would link, while the ticket is valid and its device is still on that account. */
  peekConnect(ticket: string): Account | undefined {
    const stored = this.tickets.get(hashKey(ticket));
    if (!stored || stored.expires <= Date.now()) return undefined;
    const account = this.account(stored.owner);
    return account?.devices.some((device) => sameHash(device.keyHash, stored.keyHash)) ? account : undefined;
  }

  /**
   * Uses a ticket: the user moves to its account, and the file is written. The ticket ends here also
   * when the write fails, and the move is then taken back.
   *
   * Throws OtherVaultError, with nothing changed, when the account has another person, or when the
   * user would leave a vault behind that nobody can open after that.
   */
  confirmConnect(ticket: string, authUserId: string): Promise<Account | undefined> {
    // One at a time: a failed write takes its change back, and that must not undo a later confirm.
    return this.inTurn(() => this.confirmOne(ticket, authUserId));
  }

  private async confirmOne(ticket: string, user: string): Promise<Account | undefined> {
    const account = this.peekConnect(ticket);
    this.tickets.delete(hashKey(ticket));
    if (!account) return undefined;
    if (account.users.includes(user)) return account;
    if (account.users.length > 0) throw new OtherVaultError("The vault of this browser belongs to another Google account. Nothing was changed.");
    const old = this.accountOfUser(user);
    if (old) {
      const goes = () => old.users.every((id) => id === user) && old.devices.every((device) => device.user === user);
      const move = () => account.users.length === 0 && this.movePerson(user, old, account);
      const moved = goes() ? await this.whenEmpty(old.owner, move) : move();
      if (!moved) {
        throw new OtherVaultError("Your account already has a vault with saved references, and so can this browser. Nothing was changed. Use another Google account for this browser, or delete the references in your vault first.");
      }
    } else {
      account.users.push(user);
    }
    try {
      await this.save();
    } catch (error) {
      if (old) {
        this.data.accounts[old.owner] = old;
        const pending = this.dropped.indexOf(old.owner);
        if (pending >= 0) this.dropped.splice(pending, 1);
        this.movePerson(user, account, old);
      } else {
        account.users = account.users.filter((id) => id !== user);
      }
      throw error;
    }
    // Only after the write: an account that lost its last user and has no device goes.
    if (this.dropEmptyAccounts()) await this.save();
    return account;
  }

  /**
   * A user was deleted: removes the user, the browsers that the user connected and the open codes.
   * True when something changed. Save after it.
   */
  unbindUser(authUserId: string): boolean {
    let changed = false;
    for (const [hash, code] of this.codes) if (code.userId === authUserId) this.codes.delete(hash);
    for (const account of Object.values(this.data.accounts)) {
      if (!account.users.includes(authUserId)) continue;
      account.users = account.users.filter((id) => id !== authUserId);
      account.devices = account.devices.filter((device) => device.user !== authUserId);
      if (account.agents) account.agents = account.agents.filter((agent) => agent.user !== authUserId);
      changed = true;
    }
    this.dropEmptyAccounts();
    return changed;
  }

  /** Deletes each account with no devices and no users, with its token. */
  private dropEmptyAccounts(): boolean {
    let dropped = false;
    for (const [key, account] of Object.entries(this.data.accounts)) {
      if (account.devices.length > 0 || account.users.length > 0 || account.kept) continue;
      delete this.data.accounts[key];
      for (const [hash, ticket] of this.tickets) if (ticket.owner === key) this.tickets.delete(hash);
      dropped = true;
      this.dropped.push(key);
    }
    return dropped;
  }

  private removeDeviceEverywhere(keyHash: string, exceptAccount?: string): boolean {
    let removed = false;
    for (const [key, account] of Object.entries(this.data.accounts)) {
      if (key === exceptAccount) continue;
      const before = account.devices.length;
      account.devices = account.devices.filter((device) => !sameHash(device.keyHash, keyHash));
      if (account.devices.length === before) continue;
      removed = true;
    }
    // A ticket of a removed or moved device ends with it (peekConnect also checks the device).
    for (const [hash, ticket] of this.tickets) if (sameHash(ticket.keyHash, keyHash) && ticket.owner !== exceptAccount) this.tickets.delete(hash);
    this.dropEmptyAccounts();
    return removed;
  }
}

/** Writes a file with mode 600: to a temporary file first, then a rename, so a crash never leaves half a file. */
export async function writeFileAtomic(file: string, data: string | Buffer): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Reads "exp" from a JWT without checking its signature. Cosmos checks the token itself. */
export function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const exp = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : undefined;
  } catch {
    return undefined;
  }
}
