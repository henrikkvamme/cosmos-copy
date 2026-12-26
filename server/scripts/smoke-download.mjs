// Tests of the download from an address that a user gave (src/download.ts). Run it after `npm run build`:
//   node scripts/smoke-download.mjs
// No request leaves this computer: the test resolves the names, and each connection to a checked
// public address goes to a server on the loopback interface.

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, main, SERVER_DIR } from "./lib.mjs";

const { Downloader, DownloadError, isPublicAddress } = await import(join(SERVER_DIR, "dist/download.js"));
const dir = await mkdtemp(join(tmpdir(), "tasteref-download-"));
const PUBLIC = "93.184.216.34";

const requests = [];
const site = createServer((req, res) => {
  requests.push({ host: req.headers.host, url: req.url, headers: req.headers });
  const url = new URL(req.url, "http://x");
  const to = url.searchParams.get("to");
  if (to) return res.writeHead(302, { location: to }).end();
  if (url.pathname === "/loop") return res.writeHead(302, { location: `/loop?n=${Number(url.searchParams.get("n") ?? 0) + 1}` }).end();
  if (url.pathname === "/hops") {
    const left = Number(url.searchParams.get("n"));
    return left ? res.writeHead(301, { location: `/hops?n=${left - 1}` }).end() : res.end("arrived");
  }
  if (url.pathname === "/big") return res.writeHead(200, { "content-length": "2000" }).end(Buffer.alloc(2000));
  if (url.pathname === "/big-unnamed") {
    res.writeHead(200);
    res.write(Buffer.alloc(900));
    return res.end(Buffer.alloc(900));
  }
  if (url.pathname === "/slow") return res.writeHead(200).write("x");
  if (url.pathname === "/silent") return;
  if (url.pathname === "/cut") {
    res.writeHead(200, { "content-length": "100" });
    res.write("abc");
    return setTimeout(() => res.destroy(), 20);
  }
  if (url.pathname === "/packed") return res.writeHead(200, { "content-encoding": "gzip" }).end("x");
  if (url.pathname === "/missing") return res.writeHead(404).end("no");
  res.end("bytes");
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const { port } = site.address();

const names = {
  "good.example": [PUBLIC],
  "six.example": ["2606:2800:220:1::1"],
  "private.example": ["10.0.0.5"],
  "mixed.example": [PUBLIC, "127.0.0.1"],
  "mapped.example": ["::ffff:127.0.0.1"],
  "metadata.example": ["169.254.169.254"],
  "self.example": ["198.41.0.4"],
  "none.example": [],
};
let dialled = [];
let asked = [];
const options = {
  resolve: async (host) => {
    asked.push(host);
    if (!names[host]) throw new Error("ENOTFOUND");
    return names[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  },
  dial: (address, to) => {
    dialled.push(`${address.address} ${to}`);
    return { address: { address: "127.0.0.1", family: 4 }, port };
  },
  ownHost: "self.example",
  timeoutMs: 600,
};
const loader = new Downloader(options);
let files = 0;
async function load(url, max = 1000, page, from = loader) {
  dialled = [];
  asked = [];
  const target = join(dir, String(++files));
  try {
    await from.toFile(url, target, max, page);
    return { text: await readFile(target, "utf8") };
  } catch (error) {
    return { error, known: error instanceof DownloadError, left: (await readdir(dir)).includes(String(files)) };
  }
}
const refused = (result) => Boolean(result.error) && result.known && !result.left && dialled.length === 0;

await main(async () => {
  // ---- Addresses ----
  const bad = {
    loopback: ["127.0.0.1", "127.255.0.1", "::1"],
    private: ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "fc00::1", "fd12:3456::1"],
    "link local and metadata": ["169.254.1.1", "169.254.169.254", "fe80::1", "fe80::1%eth0", "fd00:ec2::254"],
    "carrier NAT and Tailscale": ["100.64.0.1", "100.100.100.200", "100.127.255.255", "fd7a:115c:a1e0::1"],
    "IPv4 inside IPv6": ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:4136:e378::1"],
    "other special ranges": ["0.0.0.0", "192.0.2.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "ff02::1", "2001:db8::1", "not-an-address", ""],
  };
  for (const [name, list] of Object.entries(bad)) check(`address: ${name} is refused`, list.every((address) => !isPublicAddress(address)), list.filter(isPublicAddress));
  const good = [PUBLIC, "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001::1"];
  check("address: public ones pass", good.every(isPublicAddress), good.filter((address) => !isPublicAddress(address)));

  // ---- URLs: no connection may start ----
  const urls = {
    "a loopback literal": "http://127.0.0.1/",
    "localhost with an IPv6 literal": "http://[::1]/",
    "an IPv4-mapped literal": "http://[::ffff:127.0.0.1]/",
    "an IPv4-mapped literal in hex": "http://[::ffff:a9fe:a9fe]/",
    "a decimal address": "http://2130706433/",
    "a hex address": "http://0x7f.1/",
    "an octal address": "http://0177.0.0.1/",
    "a short address": "http://127.1/",
    "the metadata address": "http://169.254.169.254/latest/meta-data/",
    "a name with a private address": "http://private.example/",
    "a name with a public and a private address": "http://mixed.example/",
    "a name with a mapped address": "http://mapped.example/",
    "a name of the metadata address": "https://metadata.example/",
    "the server itself": "https://self.example/account",
    "the address of the server itself": "http://198.41.0.4/",
    "a name with no address": "http://none.example/",
    "an unknown name": "http://unknown.example/",
    "another port": "http://good.example:8080/",
    "an SSH port": "http://good.example:22/",
    "a file URL": "file:///etc/passwd",
    "an ftp URL": "ftp://good.example/x",
    "a data URL": "data:image/png;base64,AAAA",
    "a URL with a user name": "http://user:pass@good.example/",
    "no URL": "nothing",
    "a very long URL": `http://good.example/${"a".repeat(5000)}`,
  };
  for (const [name, url] of Object.entries(urls)) {
    const result = await load(url);
    check(`refused before a connection: ${name}`, refused(result), { error: result.error?.message, dialled });
  }

  // ---- The checked address is the one that is used ----
  {
    const result = await load("http://good.example:443/x");
    check("port 443 is allowed", result.text === "bytes" && dialled.join() === `${PUBLIC} 443`, { result, dialled });
    let turn = 0;
    const rebinding = new Downloader({ ...options, ownHost: undefined, resolve: async () => [{ address: turn++ ? "127.0.0.1" : PUBLIC, family: 4 }] });
    const pinned = await load("http://rebind.example/", 1000, undefined, rebinding);
    check("DNS rebinding: one question, and the connection goes to the checked address", pinned.text === "bytes" && turn === 1 && dialled.join() === `${PUBLIC} 80`, { turn, dialled });
    const second = await load("http://rebind.example/", 1000, undefined, rebinding);
    check("DNS rebinding: the next download checks again and is refused", refused(second), second);
    turn = 0;
    const redirected = await load("http://rebind.example/?to=http://rebind.example/secret", 1000, undefined, rebinding);
    check("DNS rebinding: a redirect to the same name checks again", redirected.known && dialled.length === 1, { redirected, dialled });
    const six = await load("http://six.example/");
    check("an IPv6 site works", six.text === "bytes" && dialled[0].startsWith("2606:"), dialled);
    check("the site sees its own name", requests.at(-1).host === "six.example", requests.at(-1).host);
  }
  {
    let pinnedTo;
    const listener = createServer((_req, res) => res.end("pinned"));
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const direct = new Downloader({ ...options, dial: (address, to) => ((pinnedTo = `${address.address} ${to}`), { address: { address: "127.0.0.1", family: 4 }, port: listener.address().port }) });
    const result = await load("http://good.example/", 1000, undefined, direct);
    listener.close();
    check("the socket goes to the address that it is given, not to the name", result.text === "pinned" && pinnedTo === `${PUBLIC} 80`, { result, pinnedTo });
  }

  // ---- Redirects ----
  for (const [name, to] of Object.entries({
    "to a loopback address": "http://127.0.0.1/admin",
    "to a private name": "http://private.example/",
    "to the metadata address": "http://169.254.169.254/",
    "to another port": "http://good.example:6379/",
    "to a file": "file:///etc/passwd",
    "to the server itself": "https://self.example/",
  })) {
    const result = await load(`http://good.example/?to=${encodeURIComponent(to)}`);
    check(`redirect ${name}: refused`, result.known && dialled.length === 1 && !result.left, { error: result.error?.message, dialled });
  }
  check("3 redirects work", (await load("http://good.example/hops?n=3")).text === "arrived" && dialled.length === 4, dialled);
  check("4 redirects do not", /redirects/.test((await load("http://good.example/hops?n=4")).error?.message) && dialled.length === 4, dialled);
  check("a redirect loop ends", /redirects/.test((await load("http://good.example/loop")).error?.message));

  // ---- Size, time and answers ----
  for (const [name, path, text] of [
    ["a file that says it is too large", "/big", /too large/],
    ["a file that is too large and does not say it", "/big-unnamed", /too large/],
    ["a download that never ends", "/slow", /too long/],
    ["a site that never answers", "/silent", /too long/],
    ["a cut-off download", "/cut", /could not be reached/],
    ["a packed answer", "/packed", /packed/],
    ["HTTP 404", "/missing", /404/],
  ]) {
    const result = await load(`http://good.example${path}`);
    check(`${name}: refused, and no file stays`, result.known && !result.left && text.test(result.error.message), { error: result.error?.message, left: result.left });
  }
  {
    const result = await load("http://good.example/x.png", 1000, "https://shop.example/private/page?token=1");
    const { headers } = requests.at(-1);
    check("the site sees the origin of the page only, and no cookie", result.text === "bytes" && headers.referer === "https://shop.example/" && !headers.cookie && !headers.authorization, headers);
    const never = new Downloader({ ...options, resolve: () => new Promise(() => undefined) });
    check("a DNS question with no answer ends", /too long/.test((await load("http://good.example/", 1000, undefined, never)).error?.message));
  }
  site.closeAllConnections();
  site.close();
  await rm(dir, { recursive: true, force: true });
});
