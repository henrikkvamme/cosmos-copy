// Tests of "Continue with Google and allow <agent>": one click for the sign-in and the permission.
// Also the script that our pages use to connect the extension. Run it after `npm run build`:
//   node scripts/smoke-allow.mjs
// The email sign-in of AUTH_TEST_LOGIN stands for Google.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { authorize, browser, check, freePort, INIT, main, newClient, newKey, REDIRECT, rpc, SERVER_DIR, sleep, startServer, tokensFor } from "./lib.mjs";

const { ALLOW_TTL_MS, AllowChoices, bindRequest } = await import(join(SERVER_DIR, "dist/allow.js"));
const dataDir = await mkdtemp(join(tmpdir(), "tasteref-allow-"));
const server = await startServer({ dataDir, port: await freePort() });
const { base } = server;
const COOKIE = "tasteref-allow";
const PASSWORD = newKey();
const secrets = [PASSWORD];
let people = 0;

const preallow = async (page, query) => {
  const res = await page.post("/account/api/preallow", { oauth_query: query });
  if (page.jar.has(COOKIE)) secrets.push(page.jar.get(COOKIE));
  return res;
};
const allow = (page, query, headers) => page.post("/account/api/allow", { oauth_query: query }, headers);
/** Signs in on /login. Returns the query of the page that comes next. */
async function signIn(page, query, { email, path = "sign-up" } = {}) {
  email ??= `person${++people}@example.com`;
  const res = await page.post(`/api/auth/${path}/email`, { email, password: PASSWORD, name: "Person", oauth_query: query });
  const url = new URL(res.json.url ?? "/none", base);
  return { path: url.pathname, query: url.search.slice(1), email };
}
const clients = async (page) => (await page.get("/account/api/me")).json.clients ?? [];
/** The normal page: the click on Allow. */
const consent = (page, query) => page.post("/api/auth/oauth2/consent", { accept: true, oauth_query: query });

await main(async () => {
  const maker = browser(base);
  const other = "http://127.0.0.1:9922/callback";
  const clientId = await newClient(maker, "Claude\u202e  Code\n", [REDIRECT, other]);
  const secondClient = await newClient(maker, "Codex", [REDIRECT]);

  // ---- The good way ----
  {
    const page = browser(base);
    const login = await authorize(page, base, clientId);
    const facts = await page.post("/account/api/request", { oauth_query: login.query });
    check("/login gets the name of the agent, with no control characters, and its address", login.path === "/login" && facts.status === 200 && facts.json.name === "Claude Code" && facts.json.redirectUri === REDIRECT, facts.json);
    const chosen = await preallow(page, login.query);
    const set = chosen.set.join();
    check("the click sets an HttpOnly SameSite cookie for 10 minutes, and gives the page nothing", chosen.status === 200 && JSON.stringify(chosen.json) === '{"ok":true}' && /HttpOnly/i.test(set) && /SameSite=Lax/i.test(set) && /Max-Age=600/i.test(set) && /Path=\//.test(set), chosen);
    const next = await signIn(page, login.query);
    check("the sign-in leads to /consent", next.path === "/consent", next.path);
    const done = await allow(page, next.query);
    const callback = new URL(done.json.url ?? "http://none");
    check("the permission follows with no second click", done.status === 200 && callback.origin + callback.pathname === REDIRECT && callback.searchParams.get("state") === "s1" && callback.searchParams.has("code"), done);
    check("  the cookie is gone", !page.jar.has(COOKIE));
    const tokens = await tokensFor(base, clientId, done.json.url, login.verifier);
    secrets.push(tokens.access_token, tokens.refresh_token, callback.searchParams.get("code"));
    check("  the agent gets a token that works", (await rpc(base, tokens.access_token, INIT)).status === 200, tokens.error);
    check("  the agent is on the account page", (await clients(page)).length === 1);
  }

  // ---- A GET, another site, no session ----
  {
    const page = browser(base);
    const login = await authorize(page, base, clientId);
    const gets = await Promise.all(["preallow", "allow", "request"].map((name) => page.get(`/account/api/${name}?oauth_query=${encodeURIComponent(login.query)}`)));
    check("a GET never keeps a choice and never grants", gets.every(({ status }) => status === 405) && !page.jar.has(COOKIE), gets.map(({ status }) => status));
    const foreign = await page.post("/account/api/preallow", { oauth_query: login.query }, { origin: "https://evil.example" });
    const none = await page.post("/account/api/preallow", { oauth_query: login.query }, { origin: "null" });
    check("another site cannot make the choice", foreign.status === 403 && none.status === 403 && !page.jar.has(COOKIE));
    const typed = await page.post("/account/api/preallow", JSON.stringify({ oauth_query: login.query }), { "content-type": "text/plain" });
    check("a form of another type cannot make the choice", typed.status !== 200 && !page.jar.has(COOKIE), typed.status);
    await preallow(page, login.query);
    const cookie = page.jar.get(COOKIE);
    const next = await signIn(page, login.query);
    const opened = await page.get(`/consent?${next.query}`);
    check("opening /consent grants nothing by itself", opened.status === 200 && (await clients(page)).length === 0);
    const foreignUse = await allow(page, next.query, { origin: "https://evil.example" });
    check("another site cannot use the choice", foreignUse.status === 403 && (await clients(page)).length === 0);
    const anonymous = browser(base);
    anonymous.jar.set(COOKIE, cookie);
    const stolen = await allow(anonymous, next.query);
    check("without a session the choice gives nothing", stolen.status === 409 && !stolen.json.url, stolen);
    check("  and it is used up", (await allow(page, next.query)).status === 409 && (await clients(page)).length === 0);
    const normal = await consent(page, next.query);
    check("  the Allow button still works after that", normal.status === 200 && new URL(normal.json.url).searchParams.has("code"), normal);
  }

  // ---- Each difference in the request ----
  {
    const change = {
      client: [secondClient, {}],
      "redirect URI": [clientId, { redirect_uri: other }],
      scope: [clientId, { scope: "openid offline_access" }],
      resource: [clientId, { resource: `${base}/mcp/` }],
      "request, with no resource": [clientId, { resource: undefined }],
      "PKCE challenge": [clientId, { code_challenge: newKey() }],
      state: [clientId, { state: "s2" }],
    };
    await Promise.all(
      Object.entries(change).map(async ([name, [client, more]]) => {
        const page = browser(base);
        const shown = await authorize(page, base, clientId, { code_challenge: "A".repeat(43) });
        // The same request again, so that only the named part is different.
        const changed = await authorize(page, base, client, { code_challenge: "A".repeat(43), ...more });
        if (changed.path !== "/login") return check(`another ${name}: the authorization server refuses it`, !changed.query.includes("sig=") && name === "resource", changed.path);
        await preallow(page, shown.query);
        const next = await signIn(page, changed.query);
        const answer = await allow(page, next.query);
        check(`another ${name}: no grant, the page asks`, next.path === "/consent" && answer.status === 409 && answer.json.code === "ask" && !answer.json.url && (await clients(page)).length === 0, { next: next.path, answer });
        check(`  and the choice is used up`, !page.jar.has(COOKIE));
      }),
    );
    const page = browser(base);
    const shown = await authorize(page, base, clientId, { code_challenge: "A".repeat(43) });
    const same = await authorize(page, base, clientId, { code_challenge: "A".repeat(43) });
    await preallow(page, shown.query);
    check("the control: the same request is allowed", (await allow(page, (await signIn(page, same.query)).query)).status === 200);
    const base64 = "client_id=a&redirect_uri=b&scope=c&resource=d&code_challenge=e&state=f";
    const hash = (query) => bindRequest(query).toString("hex");
    check("the hash changes with each part, also with resource", ["client_id", "redirect_uri", "scope", "resource", "code_challenge", "state"].every((name) => hash(base64) !== hash(base64.replace(new RegExp(`${name}=.`), `${name}=z`)) && hash(base64) !== hash(base64.replace(new RegExp(`&?${name}=.`), ""))));
    check("  with a parameter that is there twice, and with an unknown one", hash(base64) !== hash(`${base64}&resource=x`) && hash(base64) !== hash(`${base64}&new=x`));
    check("  not with the signature and its time", hash(base64) === hash(`${base64}&sig=x&exp=1&ba_iat=2`));
  }

  // ---- A changed or old query ----
  {
    const page = browser(base);
    const login = await authorize(page, base, clientId);
    const forged = login.query.replace("state=s1", "state=s9");
    check("a query with a wrong signature is refused at the first step", (await preallow(page, forged)).status === 410 && !page.jar.has(COOKIE));
    await preallow(page, login.query);
    const next = await signIn(page, login.query);
    const tampered = await allow(page, next.query.replace("state=s1", "state=s9"));
    check("a query with a wrong signature grants nothing", tampered.status === 409 && (await clients(page)).length === 0, tampered);
  }

  // ---- Another browser, a replay, an old session ----
  {
    const page = browser(base);
    const login = await authorize(page, base, clientId);
    await preallow(page, login.query);
    const cookie = page.jar.get(COOKIE);
    const victim = browser(base);
    const theirs = await signIn(victim, login.query);
    check("another browser without the cookie: the page asks", (await allow(victim, theirs.query)).status === 409 && (await clients(victim)).length === 0);
    victim.jar.set(COOKIE, newKey());
    check("a made-up cookie: the page asks", (await allow(victim, theirs.query)).status === 409);
    const next = await signIn(page, login.query);
    const [a, b] = await Promise.all([allow(page, next.query), allow(page, next.query)]);
    check("two uses at once: one grant", [a.status, b.status].sort().join() === "200,409", [a.status, b.status]);
    page.jar.set(COOKIE, cookie);
    const replay = await allow(page, next.query);
    check("a replay of the cookie gives nothing", replay.status === 409 && !replay.json.url, replay);
  }
  {
    const page = browser(base);
    const { email } = await signIn(page, undefined);
    await sleep(20);
    // An attacker opens /login of a signed-in person and makes the click: the session is older.
    const login = await authorize(page, base, clientId);
    check("a signed-in person goes straight to /consent", login.path === "/consent", login.path);
    await preallow(page, login.query);
    const old = await allow(page, login.query);
    check("a session from before the click: the page asks", old.status === 409 && (await clients(page)).length === 0, old);
    check("  Allow works with one click", (await consent(page, login.query)).status === 200 && (await clients(page)).length === 1);
    // prompt=login asks a signed-in person to sign in again.
    const again = browser(base);
    const forced = await authorize(again, base, secondClient, { prompt: "login" });
    await preallow(again, forced.query);
    const next = await signIn(again, forced.query, { email, path: "sign-in" });
    const answer = await allow(again, next.query);
    check("prompt=login: the sign-in answers it, and the choice counts", next.path === "/consent" && answer.status === 200, { path: next.path, answer });
  }

  // ---- Time ----
  {
    let now = 1_000_000;
    const choices = new AllowChoices(() => now);
    const query = "client_id=a&state=b";
    const make = () => choices.keep(query);
    const fresh = make();
    const late = make();
    now += ALLOW_TTL_MS - 1;
    check("a choice counts for 10 minutes", ALLOW_TTL_MS === 600_000 && choices.use(fresh, query, now) === true);
    now += 1;
    check("  and not longer", choices.use(late, query, now) === false);
    const first = make();
    for (let index = 0; index < 2_000; index++) make();
    check("a flood of choices cannot fill the memory", choices.use(first, query, now) === false && choices.choices.size <= 2_000);
  }

  // ---- The script that connects the extension ----
  {
    const source = await readFile(join(SERVER_DIR, "pages/extension.js"), "utf8");
    const [STORE, UNPACKED] = ["eledonkjkggoioohjinafjplenedpich", "gdkbjkepnfmnonhgfjmklmmnboiamdad"];
    const load = ({ status, connect, fetchOk = true, chrome = true, installed = UNPACKED }) => {
      const sent = [];
      const fetched = [];
      const sandbox = {
        setTimeout: (run, ms) => setTimeout(run, ms / 20),
        clearTimeout,
        fetch: async (url, options) => (fetched.push([url, options.method]), { ok: fetchOk, json: async () => ({ code: "the-code" }) }),
        ...(chrome
          ? {
              chrome: {
                runtime: {
                  sendMessage(id, message, done) {
                    sent.push({ id, message });
                    const answer = id !== installed ? undefined : message.type === "status" ? status : connect;
                    if (answer === "throw") throw new Error("no");
                    if (answer !== "silent") setTimeout(() => done(answer), 1);
                  },
                },
              },
            }
          : {}),
      };
      runInContext(source, createContext(sandbox));
      return { page: sandbox.TasteRefExtension, sent, fetched };
    };
    const off = { ok: true, version: "5", connected: false, device: null };
    const on = { ...off, connected: true, device: { email: "a@x.example" } };
    for (const [name, installed] of Object.entries({ "from the store": STORE, unpacked: UNPACKED })) {
      const good = load({ installed, status: off, connect: { ok: true, device: { email: "a@x.example" } } });
      const answer = await good.page.connect("a@x.example");
      const connects = good.sent.filter(({ message }) => message.type === "connect");
      check(`extension.js: a browser that is not connected gets a code (${name})`, answer.state === "connected" && connects.length === 1 && connects[0].id === installed && JSON.stringify(connects[0].message) === '{"type":"connect","code":"the-code"}' && good.fetched.join() === "/account/api/device-code,POST", { answer, sent: good.sent });
    }
    for (const [name, setup] of Object.entries({ "another browser than Chrome": { chrome: false }, "no such extension": { status: undefined }, "no answer": { status: "silent" }, "a call that fails": { status: "throw" } })) {
      const box = load(setup);
      check(`extension.js: ${name}: nothing happens, and no code is made`, (await box.page.connect("a@x.example")).state === "none" && box.fetched.length === 0);
    }
    const same = load({ status: on });
    check("extension.js: a browser that is connected stays as it is", (await same.page.connect("a@x.example")).state === "connected" && same.fetched.length === 0);
    const theirs = load({ status: on, connect: { ok: true } });
    check("extension.js: the browser of another account does not move by itself", (await theirs.page.connect("b@x.example")).state === "other" && theirs.fetched.length === 0);
    check("  only when the person asks for it", (await theirs.page.connect("b@x.example", { move: true })).state === "connected" && theirs.fetched.length === 1);
    const refused = load({ status: off, connect: { ok: false, error: "Two vaults", code: "other_vault" } });
    const failed = await refused.page.connect("a@x.example");
    check("extension.js: a refusal comes with its text", failed.state === "failed" && failed.error === "Two vaults" && failed.code === "other_vault", failed);
    const script = await fetch(`${base}/assets/extension.js`);
    const pages = await Promise.all(["/login", "/consent", "/account", "/vault"].map(async (path) => (await fetch(base + path)).text()));
    check("the signed-in pages load it", script.status === 200 && pages.every((page) => page.includes("/assets/extension.js")));
    const account = await readFile(join(SERVER_DIR, "pages/account.js"), "utf8");
    check("the extension gets at most 2 seconds before the way back to the agent", /EXTENSION_WAIT_MS = 2000/.test(account) && /await within\(connecting, EXTENSION_WAIT_MS\);\s+location\.assign\(url\)/.test(account));
  }

  const logs = server.logs();
  check("the log holds no cookie, code, token or request", !secrets.some((value) => value && logs.includes(value)) && !/oauth_query|code_challenge|person\d+@/.test(logs));
  check("the log has no error", !/"level":"error"/.test(logs), logs.split("\n").filter((line) => line.includes('"level":"error"')).slice(0, 3));
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
}, () => console.log(server.logs().split("\n").filter((line) => /error/i.test(line)).slice(-10).join("\n")));
