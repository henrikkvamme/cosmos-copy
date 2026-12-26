// Shared parts of the smoke tests.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

export const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
export const REDIRECT = "http://127.0.0.1:9911/callback";
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const newKey = () => randomBytes(32).toString("base64url");
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const newId = () => `t${String(BigInt(`0x${randomBytes(8).toString("hex")}`) % 10n ** 15n).padStart(15, "0")}`;

/** A port that is free now. Test files run at the same time. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

let passes = 0;
let failures = 0;
export function check(name, condition, detail) {
  if (condition) {
    passes += 1;
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail !== undefined ? `\n     ${(typeof detail === "string" ? detail : (JSON.stringify(detail) ?? String(detail))).slice(0, 900)}` : ""}`);
  }
}

/** Runs the tests of a file, prints the count and sets the exit code. */
export async function main(run, onFailure = () => undefined) {
  try {
    await run();
  } catch (error) {
    failures += 1;
    console.log(`FAIL the test stopped: ${error?.stack ?? error}`);
  }
  if (failures) onFailure();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

/** Waits until the value of `read` passes, at most `ms`. Returns the last value. */
export async function until(read, passed = Boolean, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (passed(value) || Date.now() > end) return value;
    await sleep(40);
  }
}

/** The built server on a data directory. `logs()` gives all output. */
export async function startServer({ dataDir, port, env = {} }) {
  const base = `http://localhost:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      DATA_DIR: dataDir,
      PUBLIC_URL: base,
      AUTH_TEST_LOGIN: "1",
      BETTER_AUTH_SECRET: "smoke-secret-that-stays-the-same-over-a-restart",
      TRUST_PROXY: "0",
      VAULT_MIN_FREE_GB: "0",
      CONNECT_RATE_LIMIT: "500",
      LINK_RATE_LIMIT: "500",
      KEY_FAILURE_LIMIT: "500",
      ALLOW_RATE_LIMIT: "500",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const up = await until(() => fetch(`${base}/health`).then((res) => res.ok, () => false));
  if (!up) throw new Error(`the server did not start:\n${output}`);
  return {
    base,
    logs: () => output,
    async stop(signal = "SIGTERM") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill(signal);
      await exited;
    },
  };
}

/** A browser of one person: it keeps the cookies. */
export function browser(base) {
  const jar = new Map();
  const keep = (lines) => {
    for (const line of lines) {
      const [pair, ...attributes] = line.split(";");
      const at = pair.indexOf("=");
      if (attributes.some((part) => /^\s*max-age=0$/i.test(part))) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
  };
  const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  return {
    jar,
    async post(path, body, headers = {}) {
      const res = await fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", origin: base, cookie: cookie(), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
      const set = res.headers.getSetCookie();
      keep(set);
      const text = await res.text();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, json, set };
    },
    /** A page navigation. fetch cannot set Sec-Fetch-Mode, and the authorize endpoint redirects only for a navigation. */
    get(path) {
      return new Promise((resolve, reject) => {
        httpRequest(new URL(path, base), { headers: { cookie: cookie(), accept: "text/html", "sec-fetch-mode": "navigate" } }, (res) => {
          keep(res.headers["set-cookie"] ?? []);
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => {
            let json = {};
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, location: res.headers.location ?? null, json, text });
          });
        })
          .on("error", reject)
          .end();
      });
    },
  };
}

/** Registers an MCP client. */
export async function newClient(page, name = "Smoke client", redirects = [REDIRECT]) {
  const reg = await page.post("/api/auth/oauth2/register", { client_name: name, redirect_uris: redirects, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  return reg.json.client_id;
}

/** Opens the authorize endpoint. Returns the page that the browser lands on, with its signed query. */
export async function authorize(page, base, clientId, change = {}) {
  const verifier = newKey();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "openid profile email offline_access",
    resource: `${base}/mcp`,
    ...change,
  });
  for (const [name, value] of Object.entries(change)) if (value === undefined) query.delete(name);
  const res = await page.get(`/api/auth/oauth2/authorize?${query}`);
  const url = new URL(res.location ?? "/none", base);
  return { path: url.pathname, query: url.search.slice(1), verifier, url };
}

export async function tokensFor(base, clientId, callback, verifier) {
  const res = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(callback).searchParams.get("code") ?? "none", redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
  });
  return res.json();
}

export const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } };
export async function rpc(base, token, body, path = "/mcp") {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
export async function tool(base, token, name, args = {}, path = "/mcp") {
  const { json } = await rpc(base, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, path);
  const content = json.result?.content ?? [];
  return { isError: json.result?.isError === true, text: content.filter((part) => part.type === "text").map((part) => part.text).join("\n"), data: json.result?.structuredContent, images: content.filter((part) => part.type === "image").length };
}
