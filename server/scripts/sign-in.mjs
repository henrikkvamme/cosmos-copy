// The sign-in with Google in a real browser, with the real server and pages. Only Google is fake: its
// page is one link back to us, and fake-google.mjs gives its answers to the server.
//   CHROMIUM=$(which chromium) npm run test:sign-in
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { check, freePort, main, SERVER_DIR, startServer } from "./lib.mjs";

const AGENT = "http://127.0.0.1:9911/callback";
const dataDir = await mkdtemp(join(tmpdir(), "tasteref-sign-in-"));
const env = { GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test", NODE_OPTIONS: `--import ${join(SERVER_DIR, "scripts/fake-google.mjs")}` };
const server = await startServer({ dataDir, port: await freePort(), env });
const { base } = server;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });

/** A browser of its own. `person` is the Google account that the fake page uses, or null for "Cancel". */
async function person(name) {
  const context = await browser.newContext();
  await context.route("https://accounts.google.com/**", (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const back = new URL(asked.get("redirect_uri"));
    back.search = new URLSearchParams({ state: asked.get("state"), ...(name ? { code: name } : { error: "access_denied" }) });
    return route.fulfill({ contentType: "text/html", body: `<a id="back" href="${back.href.replaceAll("&", "&amp;")}">Go on</a>` });
  });
  await context.route(`${AGENT}**`, (route) => route.fulfill({ contentType: "text/html", body: "Agent" }));
  return context;
}
const text = (page) => page.innerText("body").then((value) => value.replace(/\s+/g, " "));
const arrives = (page, url) => page.waitForURL(url, { timeout: 8000 }).then(() => true, () => false);

await main(async () => {
  const { client_id } = await (
    await fetch(`${base}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [AGENT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const authorize = (extra) =>
    `${base}/api/auth/oauth2/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: AGENT, state: "s1", code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"), code_challenge_method: "S256", resource: `${base}/mcp`, ...extra })}`;
  const viaGoogle = async (page, url) => {
    await page.goto(url);
    await page.locator("button.primary").click();
    await page.locator("#back").click();
  };

  const ada = await person("ada");
  const account = await ada.newPage();
  await viaGoogle(account, `${base}/login`);
  check("no agent: the sign-in ends on the account page", await arrives(account, `${base}/account`));
  await account.getByText("ada@example.com").waitFor({ timeout: 5000 }).catch(() => undefined);
  check("  and the person is signed in", (await text(account)).includes("Signed in as ada@example.com"), await text(account));

  for (const [name, extra] of [["Claude Code", {}], ["Codex", { scope: "openid profile email offline_access" }]]) {
    const context = await person(name.replace(" ", ""));
    const page = await context.newPage();
    await viaGoogle(page, authorize(extra));
    check(`the request of ${name}, a new person: one click, and the agent gets its code`, (await arrives(page, `${AGENT}**`)) && new URL(page.url()).searchParams.has("code"), await text(page));
    await context.clearCookies();
    const again = await context.newPage();
    await viaGoogle(again, authorize(extra));
    check("  the same person later: one click again", (await arrives(again, `${AGENT}**`)) && new URL(again.url()).searchParams.has("code"), await text(again));
    await context.close();
  }

  const asked = await ada.newPage();
  await asked.goto(authorize());
  await asked.getByRole("button", { name: /^Allow/ }).click();
  check("a signed-in person allows an agent without Google", await arrives(asked, `${AGENT}**`), await text(asked));

  const cancels = await person(null);
  for (const [name, url, label] of [["no agent", `${base}/login`, "Continue with Google"], ["an agent", authorize(), "Continue with Google and allow Claude Code"]]) {
    const page = await cancels.newPage();
    await viaGoogle(page, url);
    await page.getByRole("alert").waitFor({ timeout: 5000 }).catch(() => undefined);
    const seen = await text(page);
    check(`Cancel at Google, ${name}: our page says so and offers it again`, new URL(page.url()).pathname === "/login" && seen.includes("The Google sign-in was cancelled.") && seen.includes(label), [page.url().slice(0, 60), seen.slice(0, 300)]);
    await page.locator("button.primary").click();
    check("  and the button works", await page.locator("#back").waitFor({ timeout: 5000 }).then(() => true, () => false));
  }
  const lost = await cancels.newPage();
  await lost.goto(`${base}/api/auth/callback/google?state=old&code=x`);
  await lost.getByRole("alert").waitFor({ timeout: 5000 }).catch(() => undefined);
  check("an old answer of Google: our page offers the sign-in", new URL(lost.url()).pathname === "/login" && (await text(lost)).includes("did not work. Try again."), [new URL(lost.url()).pathname, await text(lost)]);
  if (process.env.SHOTS) for (const [name, page] of [["cancelled", lost], ["privacy", await cancels.newPage()]]) {
    if (name === "privacy") await page.goto(`${base}/privacy`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
  }
  await browser.close();
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
}, () => console.log(server.logs().slice(-3000)));
