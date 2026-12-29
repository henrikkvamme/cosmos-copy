// Downloads a picture or a video from an address that a user gave (POST /copy).
//
// The address is not trusted, so the server must never reach its own network with it:
//   - http and https on ports 80 and 443 only, and no user name in the address
//   - the host name is resolved once, every address must be public, and the connection goes to one of
//     these addresses. A name that gives another address a moment later changes nothing.
//   - each redirect is checked in the same way, at most 3
//   - a size limit and one time limit for all of it
// The caller checks the bytes. The content type of the answer means nothing here.

import { lookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;
const MAX_URL = 4_096;
const USER_AGENT = "Mozilla/5.0 (compatible; TasteRef)";

export interface Address {
  address: string;
  family: 4 | 6;
}

export interface DownloadOptions {
  /** Resolves a host name to all its addresses. */
  resolve?: (host: string) => Promise<Address[]>;
  /** Tests only: where a connection to a checked address really goes. */
  dial?: (address: Address, port: number) => { address: Address; port: number };
  /** The host name of this server. Its own address is refused too, because other private services can listen there. */
  ownHost?: string;
  timeoutMs?: number;
}

/** Why there is no file. The text never holds what a private address answered. */
export class DownloadError extends Error {}

const BLOCKED_V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT, also Tailscale
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link local, also cloud metadata
  ["172.16.0.0", 12], // private, also Docker
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) BLOCKED_V4.addSubnet(net, bits, "ipv4");

/** Only the global unicast range is allowed. So loopback, link local, unique local, IPv4-mapped and NAT64 addresses are all out. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const BLOCKED_V6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23], // special use, also Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4: holds an IPv4 address
  ["3fff::", 20],
] as const) BLOCKED_V6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
  if (family === 6) return !address.includes("%") && GLOBAL_V6.check(address, "ipv6") && !BLOCKED_V6.check(address, "ipv6");
  return false;
}

function resolveAll(host: string): Promise<Address[]> {
  return lookup(host, { all: true, verbatim: true }) as Promise<Address[]>;
}

/** Passes at most `limit` bytes, then fails. */
function cap(limit: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.byteLength;
      done(total > limit ? new DownloadError("the file is too large") : null, chunk);
    },
  });
}

/** Rejects when the time is over, for a step that takes no signal (a DNS question). */
function within<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DownloadError("it took too long"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    step.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Time for one try at a larger version. The extension waits 4 seconds in all. */
const LARGER_TIMEOUT_MS = 1_500;

/**
 * The addresses of larger versions of a picture, best first. Grids on these sites show small ones:
 * 236 to 736 px wide on Pinterest and 400 px on Cosmos. Not every picture on Pinterest has an original.
 */
export function largerVersions(raw: string): string[] {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return [];
  }
  if (url.hostname === "i.pinimg.com") {
    const [, size, rest] = /^\/(\d+)x(?:\d+)?(?:_RS)?\/(.+)$/.exec(url.pathname) ?? [];
    if (!rest) return [];
    return ["originals", ...(Number(size) < 736 ? ["736x"] : [])].map((version) => `${url.origin}/${version}/${rest}`);
  }
  if (url.hostname === "cdn.cosmos.so" && url.searchParams.has("w")) return [`${url.origin}${url.pathname}`];
  return [];
}

export class Downloader {
  private readonly resolve: (host: string) => Promise<Address[]>;

  constructor(private readonly options: DownloadOptions = {}) {
    this.resolve = options.resolve ?? resolveAll;
  }

  /** Checks an address and returns it with the one IP address that the connection must use. */
  private async checked(raw: string, signal: AbortSignal): Promise<{ url: URL; address: Address; port: number }> {
    let url: URL;
    try {
      if (raw.length > MAX_URL) throw new Error("too long");
      url = new URL(raw);
    } catch {
      throw new DownloadError("the address is not valid");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new DownloadError("only http and https addresses work");
    if (url.username || url.password) throw new DownloadError("the address holds a user name");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (port !== 80 && port !== 443) throw new DownloadError("only ports 80 and 443 work");

    // The URL parser has already made one form of each way to write an IPv4 address (hex, octal, one number).
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const literal = isIP(host);
    const addresses = literal
      ? [{ address: host, family: literal as 4 | 6 }]
      : await within(this.resolve(host), signal).catch((error: unknown) => {
          throw error instanceof DownloadError ? error : new DownloadError("the host was not found");
        });
    if (addresses.length === 0) throw new DownloadError("the host was not found");
    if (!addresses.every(({ address }) => isPublicAddress(address))) throw new DownloadError("the host is not public");
    const own = await this.ownAddresses(signal);
    if (addresses.some(({ address }) => own.has(address))) throw new DownloadError("the host is this server");
    return { url, address: addresses.find(({ family }) => family === 4) ?? addresses[0]!, port };
  }

  private async ownAddresses(signal: AbortSignal): Promise<Set<string>> {
    const host = this.options.ownHost;
    if (!host) return new Set();
    const found = await within(this.resolve(host), signal).catch(() => [] as Address[]);
    return new Set(found.map(({ address }) => address));
  }

  private open(target: { url: URL; address: Address; port: number }, referer: string | undefined, signal: AbortSignal): Promise<IncomingMessage> {
    const { url } = target;
    const to = this.options.dial?.(target.address, target.port) ?? { address: target.address, port: target.port };
    return new Promise((resolve, reject) => {
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({
        // The checked address itself: no second DNS question. Host and the TLS name stay those of the URL.
        host: to.address.address,
        family: to.address.family,
        port: to.port,
        servername: isIP(url.hostname.replace(/^\[|\]$/g, "")) ? "" : url.hostname,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        signal,
        headers: {
          host: url.host,
          "user-agent": USER_AGENT,
          accept: "image/avif,image/webp,image/*,video/*;q=0.9,*/*;q=0.5",
          "accept-encoding": "identity",
          ...(referer ? { referer } : {}),
        },
      });
      request.on("response", resolve);
      request.on("error", reject);
      request.end();
    });
  }

  /** Writes the largest version of the file at `url` to `target`. Throws DownloadError, and then leaves no file. */
  async toFile(raw: string, target: string, maxBytes: number, pageUrl?: string): Promise<void> {
    for (const larger of largerVersions(raw)) {
      const done = await this.fetch(larger, target, maxBytes, pageUrl, LARGER_TIMEOUT_MS).then(() => true, () => false);
      if (done) return;
    }
    await this.fetch(raw, target, maxBytes, pageUrl, this.options.timeoutMs ?? TIMEOUT_MS);
  }

  private async fetch(raw: string, target: string, maxBytes: number, pageUrl: string | undefined, timeoutMs: number): Promise<void> {
    const signal = AbortSignal.timeout(timeoutMs);
    let referer: string | undefined;
    try {
      // The origin only, as a browser sends it to another site. Some image hosts ask for it.
      const page = pageUrl ? new URL(pageUrl) : undefined;
      if (page && /^https?:$/.test(page.protocol)) referer = `${page.origin}/`;
    } catch {
      referer = undefined;
    }
    try {
      let address = raw;
      for (let redirects = 0; ; redirects++) {
        const checked = await this.checked(address, signal);
        const response = await this.open(checked, referer, signal);
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.destroy();
          if (redirects >= MAX_REDIRECTS) throw new DownloadError("too many redirects");
          try {
            address = new URL(response.headers.location, checked.url).toString();
          } catch {
            throw new DownloadError("the address is not valid");
          }
          continue;
        }
        try {
          if (status !== 200) throw new DownloadError(`the site answered HTTP ${status}`);
          const encoding = response.headers["content-encoding"];
          if (encoding && encoding !== "identity") throw new DownloadError("the site sent a packed file");
          if (Number(response.headers["content-length"] ?? 0) > maxBytes) throw new DownloadError("the file is too large");
          await pipeline(response, cap(maxBytes), createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
          return;
        } finally {
          response.destroy();
        }
      }
    } catch (error) {
      await unlink(target).catch(() => undefined);
      if (error instanceof DownloadError) throw error;
      throw new DownloadError(signal.aborted ? "it took too long" : "the site could not be reached");
    }
  }
}
