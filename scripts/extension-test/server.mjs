// The fake side of the tests: our server as the contract in docs/plan-v6-extension-only.md says it,
// and the web pages with pictures. The browser reaches it under the real host names.
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";

export const CODE = "one-time-code";
const LIMIT = 1024 ** 3;

export async function startServer({ tls, assets }) {
  const state = {
    requests: [], // each call to our server: { method, path, key, body }
    devices: new Map(), // key -> name
    copy: "ok", // ok | failed | slow | full
    connections: new Set(),
    cosmos: "ok", // ok | refused | broken: what the API of Cosmos does with a login
    cosmosCalls: [], // each call to the API of Cosmos: { field, variables, authorization }
  };
  const page = (body) => `<!doctype html><title>Test page</title><style>body{margin:0;background:#fff}img,video{display:block}</style>${body}`;
  const picture = (name, style) => `<img id="${name}" alt="A test picture" src="https://images.test/${name}.png" style="${style}">`;
  const pages = {
    "/plain": page(picture("one", "width:600px;height:400px") + picture("two", "width:300px;height:450px")),
    "/big": page(picture("big", "width:600px;height:300px")),
    "/cut": page(`<div style="width:300px;height:200px;overflow:hidden;margin:40px">${picture("one", "width:600px;height:400px")}</div>`),
    "/video": page('<video id="video" src="https://images.test/clip.webm" muted autoplay loop style="width:640px;height:360px"></video>'),
    "/e/1850854004": `<!doctype html><title>Element</title><script type="application/ld+json">{"@type":"ImageObject","contentUrl":"https://cdn.cosmos.so/one.png"}</script>${picture("one", "width:600px;height:400px")}`,
    // A grid of the Cosmos web app: the card is a button, and only this attribute has the id.
    "/explore": page(`<div data-elt-id="1850854004"><button type="button" style="border:0;padding:0">${picture("one", "width:600px;height:400px")}</button></div>`),
    "/welcome": page("<h1>Welcome</h1>"),
  };

  async function ours(req, res, path) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const key = req.headers["x-device-key"];
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (path === "/welcome") return res.writeHead(200, { "content-type": "text/html" }).end(pages["/welcome"]);
    if (path === "/favicon.ico") return res.writeHead(404).end();
    const body = req.headers["content-type"] === "application/json" ? JSON.parse(raw) : undefined;
    state.requests.push({ method: req.method, path, key, body, bytes: raw.length, meta: req.headers["x-meta"] && JSON.parse(Buffer.from(req.headers["x-meta"], "base64url")) });
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(key ?? "")) return json(401, { error: "No key.", code: "not_connected" });
    if (path === "/device" && req.method === "POST") {
      if (body.code !== CODE) return json(400, { error: "This code is used or too old.", code: "bad_code" });
      state.devices.set(key, body.name);
      return json(200, { ok: true });
    }
    if (!state.devices.has(key)) return json(401, { error: "Connect this browser first.", code: "not_connected" });
    if (path === "/device") {
      return json(200, { ok: true, email: "test@example.com", cosmos: null, agents: [{ name: "Claude Code", lastSeen: "2026-12-26T12:00:00Z" }], references: 3, usedBytes: 700 * 1024 ** 2, limitBytes: LIMIT });
    }
    if (path === "/copy") {
      if (!/^t\d{15}$/.test(body.id)) return json(400, { error: "Bad id.", code: "bad_id" });
      if (state.copy === "slow") await new Promise((resolve) => setTimeout(resolve, 9000));
      const name = new URL(body.url).pathname.slice(1);
      if (state.copy === "failed" || !assets[name]) return json(422, { error: "The site refused the download.", code: "fetch_failed" });
      const video = body.kind === "video";
      const saved = !body.save ? "0" : state.copy === "full" ? "full" : "1";
      return res.writeHead(200, { "content-type": video ? "image/jpeg" : "image/png", "x-saved": saved }).end(video ? assets["still.jpg"] : assets[name]);
    }
    if (path === "/vault/upload") return json(200, { ok: true, existed: false });
    if (path === "/link") return json(200, { username: "tester" });
    if (path === "/unlink") return state.devices.delete(key), json(200, { ok: true });
    json(404, { error: "Not found." });
  }

  // The API of Cosmos, as the real one answers since December 2026: only with the token, and a call
  // from the extension needs the CORS answer.
  async function cosmosApi(req, res) {
    const headers = { "content-type": "application/json", "access-control-allow-origin": req.headers.origin ?? "*", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") return res.writeHead(200, headers).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { query, variables } = JSON.parse(Buffer.concat(chunks));
    const field = ["editElementsConnectionsToClusters", "userClusters", "isLikedBy", "create(", "like(", "cluster(", "me {"].find((name) => query.includes(name));
    const authorization = req.headers.authorization;
    state.cosmosCalls.push({ field, variables, authorization });
    if (state.cosmos === "broken") return res.writeHead(200, { ...headers, "content-type": "text/html" }).end("<!doctype html><title>Cosmos</title>");
    if (state.cosmos === "refused" || !authorization?.startsWith("Bearer ")) {
      return res.writeHead(401, headers).end(JSON.stringify({ errors: [{ message: "You are unauthenticated. Sign in first.", extensions: { code: "AUTHENTICATION" } }] }));
    }
    const cluster = (id, name, isPrivate = false) => ({ id, name, slug: name.toLowerCase().replace(/ /g, "-"), isPrivate, owner: { username: "tester" } });
    const more = Boolean(variables.pageCursor);
    const data = {
      "me {": { me: { id: 7, username: "tester" } },
      "cluster(": { cluster: cluster(11, "Agent references") },
      userClusters: { userClusters: { items: more ? [cluster(13, "Second page")] : [cluster(11, "Agent references"), cluster(12, "Type", true)], meta: { nextPageCursor: more ? null : "next" } } },
      isLikedBy: { elementView: { element: { id: 1850854004, isLikedBy: false } } },
      "like(": { element: { like: { success: true } } },
      editElementsConnectionsToClusters: { element: { editElementsConnectionsToClusters: { success: true } } },
    }[field];
    res.writeHead(200, headers).end(JSON.stringify(data ? { data } : { errors: [{ message: `The fake Cosmos has no ${field}`, extensions: { code: "FAKE" } }] }));
  }

  function handle(req, res) {
    const host = req.headers.host.split(":")[0];
    const path = new URL(req.url, "http://x").pathname;
    if (host === "tasteref.henrikkvamme.no") return void ours(req, res, path).catch(() => res.destroy());
    if (host === "images.test" || host === "cdn.cosmos.so") {
      const file = assets[path.slice(1)];
      const type = path.endsWith(".webm") ? "video/webm" : "image/png";
      // As on the web: no CORS for pictures, but the CDN of Cosmos has it.
      return res.writeHead(file ? 200 : 404, { "content-type": type, ...(host === "cdn.cosmos.so" ? { "access-control-allow-origin": "*" } : {}) }).end(file);
    }
    if (host === "api.cosmos.so") return void cosmosApi(req, res).catch(() => res.destroy());
    const headers = { "content-type": "text/html" };
    if (host === "csp.test") headers["content-security-policy"] = "default-src 'none'; img-src *; style-src 'unsafe-inline'";
    if (host === "policy.test") headers["permissions-policy"] = "clipboard-write=()";
    res.writeHead(pages[path] ? 200 : 404, headers).end(pages[path]);
  }

  const servers = [createHttps(tls, handle), createHttp(handle)];
  await Promise.all(servers.map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
  return {
    state,
    ports: { https: servers[0].address().port, http: servers[1].address().port },
    calls: (path) => state.requests.filter((r) => r.path === path),
    close: () => servers.forEach((server) => (server.close(), server.closeAllConnections())),
  };
}
