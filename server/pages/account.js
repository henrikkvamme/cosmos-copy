// Sign-in, consent, account, connect and privacy: one script, one view per path.
(() => {
  const view = document.getElementById("view");
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const TICKET_KEY = "cosmos-copy-ticket";

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (value !== false && value !== undefined) node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
    return node;
  }

  function show(...children) {
    const brand = el("div", { class: "brand" }, el("img", { src: "/assets/favicon.svg", alt: "" }), "TasteRef");
    view.replaceChildren(brand, ...children.flat().filter(Boolean));
  }

  function foot() {
    return el("p", { class: "foot" }, el("a", { href: "/privacy" }, "What this server stores"));
  }

  async function api(url, body) {
    const res = await fetch(url, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let data = {};
    try {
      data = await res.json();
    } catch {
      // An empty body.
    }
    return { ok: res.ok, status: res.status, data };
  }

  /** Runs a click handler once at a time and shows a failure under the buttons. */
  function action(button, run) {
    return async () => {
      if (button.disabled) return;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      view.querySelector(".error")?.remove();
      try {
        await run();
      } catch (error) {
        view.append(el("p", { class: "error" }, error instanceof Error ? error.message : "It did not work. Try again."));
      }
      button.disabled = false;
      button.removeAttribute("aria-busy");
    };
  }

  function button(label, kind, run) {
    const node = el("button", { class: `btn ${kind}`, type: "button" }, label);
    node.addEventListener("click", action(node, run));
    return node;
  }

  /** The signed query that Better Auth put on this page. It continues the OAuth flow after the step. */
  let oauthQuery = new URLSearchParams(location.search).has("sig") ? location.search.slice(1) : undefined;

  /**
   * After a sign-in that did not work, Google sends the person to /login?error=<code>. The page then
   * shows the step from before again, with the request of the agent when there was one.
   */
  const LOGIN_KEY = "tasteref-login";
  const failed = path === "/login" ? new URLSearchParams(location.search).get("error") : null;
  if (failed) {
    const before = sessionStorage.getItem(LOGIN_KEY) ?? "";
    history.replaceState(null, "", `/login${before && `?${before}`}`);
    oauthQuery = before || undefined;
  }
  const failure = () => failed && el("p", { class: "error", role: "alert" }, failed === "access_denied" ? "The Google sign-in was cancelled." : "The Google sign-in did not work. Try again.");

  /** The browser goes on to the page of the agent after the grant, so the extension gets this long to connect. */
  const EXTENSION_WAIT_MS = 2000;
  const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

  async function googleSignIn(callbackURL) {
    const { ok, data } = await api("/api/auth/sign-in/social", { provider: "google", callbackURL, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) });
    if (!ok || !data.url) throw new Error("Could not start the Google sign-in. Try again.");
    sessionStorage.setItem(LOGIN_KEY, oauthQuery ?? "");
    location.assign(data.url);
  }

  /** Who asks for access. The name is what the app says, so its host stands next to it. */
  function agentFacts(agent) {
    return [
      el("section", {}, el("h2", {}, "The app says it is"), el("code", {}, agent.host ?? agent.clientId), el("h2", {}, "It gets the answer at"), el("code", {}, agent.redirectUri)),
      el("p", { class: "foot" }, "The name is what the app says about itself. Allow it only when you started this sign-in yourself."),
    ];
  }
  const ACCESS = "It will be able to read and change your vault: see your saved references and your pick history, save references, and delete pick history.";
  const expiredRequest = () => show(el("h1", {}, "Start again from the app"), el("p", {}, "This request has expired. Go back to the app and connect it again."), foot());

  // ---- /login ----
  async function login() {
    document.title = "Sign in";
    // A signed-in person has nothing to do here, unless an app waits for the sign-in.
    if (!oauthQuery && (await api("/account/api/me")).data.user) return location.replace(sessionStorage.getItem(TICKET_KEY) ? "/connect" : "/account");
    if (oauthQuery) {
      const { ok, status, data: agent } = await api("/account/api/request", { oauth_query: oauthQuery });
      if (status === 410) return expiredRequest();
      if (!ok) throw new Error("no answer");
      document.title = `Allow ${agent.name}`;
      return show(
        el("h1", {}, `Allow ${agent.name}?`),
        el("p", {}, ACCESS),
        el(
          "div",
          { class: "actions" },
          button(`Continue with Google and allow ${agent.name}`, "primary wide", async () => {
            // The server keeps this choice for this one request. Without it, the next page asks.
            await api("/account/api/preallow", { oauth_query: oauthQuery });
            await googleSignIn("/account");
          }),
        ),
        failure(),
        ...agentFacts(agent),
        foot(),
      );
    }
    show(
      el("h1", {}, "Sign in"),
      el("p", {}, "Sign in to open your vault."),
      el("div", { class: "actions" }, button("Continue with Google", "primary wide", () => googleSignIn(sessionStorage.getItem(TICKET_KEY) ? "/connect" : "/account"))),
      failure(),
      foot(),
    );
  }

  // ---- /consent ----
  async function consent() {
    document.title = "Allow access";
    const me = await api("/account/api/me");
    if (!me.data.user) return location.replace(`/login${location.search}`);
    if (!oauthQuery) return expiredRequest();
    const connecting = TasteRefExtension.connect(me.data.user.email);
    // This page is gone after this: the app shows its own page.
    const leave = async (url) => {
      await within(connecting, EXTENSION_WAIT_MS);
      location.assign(url);
    };
    // The click on "Continue with Google and allow" on /login, when it was for this request.
    const allowed = await api("/account/api/allow", { oauth_query: oauthQuery });
    if (allowed.ok) {
      show(el("h1", {}, "Allowed"), el("p", {}, "Going back to the app."));
      return leave(allowed.data.url);
    }
    const { ok, status, data: agent } = await api("/account/api/request", { oauth_query: oauthQuery });
    if (status === 410) return expiredRequest();
    if (!ok) throw new Error("no answer");
    const decide = async (accept) => {
      const { ok, data } = await api("/api/auth/oauth2/consent", { accept, oauth_query: oauthQuery });
      const next = data.url || data.redirect_uri || data.redirectURI;
      if (!ok || !next) throw new Error("The request has expired. Start the sign-in again from the app.");
      await leave(next);
    };
    document.title = `Allow ${agent.name}`;
    show(
      el("h1", {}, `Allow ${agent.name}?`),
      el("p", {}, ACCESS, " It acts as ", el("strong", {}, me.data.user.email), "."),
      el("div", { class: "actions" }, button("Allow", "primary", () => decide(true)), button("Deny", "", () => decide(false))),
      ...agentFacts(agent),
    );
  }

  // ---- /account ----
  async function account() {
    document.title = "Account";
    const { data } = await api("/account/api/me");
    if (!data.user) return location.replace("/login");
    const reload = () => account();
    const extension = el("p", {}, "Looking for the extension in this browser.");
    const size = (bytes) => (bytes >= 1024 ** 3 ? `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
    const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
    const cosmos = data.cosmos
      ? el(
          "div",
          { class: "line" },
          el("span", { class: "what" }, `@${data.cosmos.username}`, el("small", {}, data.cosmos.token ? "The extension connects it again while it has access to cosmos.so" : "The Cosmos login has expired. Open cosmos.so in this browser.")),
          button("Unlink", "", async () => {
            const res = await api("/account/api/unlink", {});
            if (!res.ok) throw new Error(res.data.error || "Could not unlink.");
            await reload();
          }),
        )
      : el("p", {}, "Not connected, and not needed for your vault. To use your Cosmos collections too, open the TasteRef extension and click ", el("strong", {}, "Connect Cosmos"), ".");
    const clients = data.clients.length
      ? data.clients.map((client) =>
          el(
            "div",
            { class: "line" },
            el("span", { class: "what" }, client.name, el("small", {}, client.lastSeen ? `Last used ${day.format(new Date(client.lastSeen))}` : "Not used yet")),
            button("Remove", "", async () => {
              const res = await api("/account/api/revoke", { clientId: client.clientId });
              if (!res.ok) throw new Error(res.data.error || "Could not remove it.");
              await reload();
            }),
          ),
        )
      : el("p", {}, "No app has access yet.");
    show(
      el("h1", {}, "Account"),
      el("p", {}, "Signed in as ", el("strong", {}, data.user.email), "."),
      el(
        "section",
        {},
        el("h2", {}, "Vault"),
        el(
          "div",
          { class: "line" },
          el("span", { class: "what" }, `${data.references} ${data.references === 1 ? "reference" : "references"}`, el("small", {}, `${size(data.usedBytes)} of ${size(data.limitBytes)} used`)),
          el("a", { class: "btn", href: "/vault" }, "Open"),
        ),
        extension,
      ),
      el("section", {}, el("h2", {}, "Cosmos"), cosmos),
      el("section", {}, el("h2", {}, "Add to an agent"), el("p", {}, "Give this URL to Claude Code, Codex or another MCP client. It holds no secret: the app asks you to sign in."), el("code", {}, data.mcpUrl)),
      el("section", {}, el("h2", {}, "Apps with access"), clients, data.clients.length ? el("p", { class: "foot" }, `A removed app can still read for up to ${data.tokenMinutes} minutes.`) : null),
      el(
        "div",
        { class: "actions" },
        button("Sign out", "", async () => {
          await api("/api/auth/sign-out", {});
          location.replace("/login");
        }),
        button("Delete account", "danger", async () => {
          if (!confirm("Delete your account? Your sign-in, your connected browsers and the access of all apps are removed. Your vault and your pick history are deleted, unless a browser that you linked with Cosmos alone still uses them.")) return;
          const res = await api("/api/auth/delete-user", {});
          if (!res.ok) throw new Error(res.status === 400 || res.status === 403 ? "Sign out, sign in again, and then delete the account. This check protects the account." : "Could not delete the account.");
          location.replace("/login");
        }),
      ),
      foot(),
    );
    const showExtension = (found) => {
      if (found.state === "connected") return extension.replaceChildren("This browser is connected.");
      if (found.state === "failed") return extension.replaceChildren(found.error);
      if (found.state === "none") return extension.replaceChildren("No TasteRef extension in this browser. It fills your vault with what you copy.");
      const move = button("Use this account", "", async () => showExtension(await TasteRefExtension.connect(data.user.email, { move: true })));
      extension.replaceChildren(el("span", { class: "line" }, el("span", { class: "what" }, "This browser saves to another account", el("small", {}, found.email)), move));
    };
    showExtension(await TasteRefExtension.connect(data.user.email));
  }

  // ---- /connect ----
  async function connect() {
    document.title = "Connect Cosmos";
    // The ticket comes in the fragment. Keep it for this tab only and take it out of the URL.
    if (/^#[A-Za-z0-9_-]{43}$/.test(location.hash)) {
      sessionStorage.setItem(TICKET_KEY, location.hash.slice(1));
      history.replaceState(null, "", "/connect");
    }
    const ticket = sessionStorage.getItem(TICKET_KEY);
    const expired = () => {
      sessionStorage.removeItem(TICKET_KEY);
      show(el("h1", {}, "Start again from the extension"), el("p", {}, "This link has expired or was used. Open the TasteRef extension and start again."), foot());
    };
    if (!ticket) return expired();
    const me = await api("/account/api/me");
    if (!me.data.user) return location.replace("/login");
    const peek = await api("/account/api/connect", { ticket });
    if (!peek.ok) return expired();
    show(
      el("h1", {}, "Connect Cosmos"),
      el("p", {}, "Link the Cosmos account ", el("strong", {}, `@${peek.data.username}`), " to ", el("strong", {}, peek.data.email), "? Apps that you allow can then read its saved references and save to it."),
      peek.data.current && peek.data.current !== peek.data.username ? el("p", {}, `This replaces the link to @${peek.data.current}.`) : null,
      el(
        "div",
        { class: "actions" },
        button("Link", "primary", async () => {
          const res = await api("/account/api/connect", { ticket, confirm: true });
          if (res.status === 410) return expired();
          if (!res.ok) throw new Error(res.data.error || "Could not link.");
          sessionStorage.removeItem(TICKET_KEY);
          location.replace("/account");
        }),
        button("Cancel", "", async () => {
          sessionStorage.removeItem(TICKET_KEY);
          location.replace("/account");
        }),
      ),
    );
  }

  // ---- /privacy ----
  function privacy() {
    document.title = "What this server stores";
    show(
      el("h1", {}, "What this server stores"),
      el(
        "ul",
        {},
        el("li", {}, "Your Google name, email address and picture link, to sign you in."),
        el("li", {}, "Your Cosmos login token, when you connect Cosmos in the extension. With it the server reads your saved references and saves to your collections for the apps you allow. It expires after at most 7 days and the extension renews it."),
        el("li", {}, "Your pick history: which references you picked, passed and pasted per task, and the style records of your projects with one screenshot each. It also keeps a list of the last 30 pictures you copied, so your agent knows which one you pasted."),
        el("li", {}, "Your vault: a smaller copy of the pictures and videos you copy, with the page address and title, the image alt text and the time of the copy. To get the original, the server loads it from its address. A small AI model on this server looks at each picture, so that a search finds it by what it shows. For this the picture goes to no other company. Only you and the agents you connect can read your vault. Each file link uses a secret address. You can delete any reference in ", el("a", { href: "/vault" }, "your vault"), "."),
        el("li", {}, "The browsers you connected and the apps you allowed, with their access tokens and the time they were last used."),
      ),
      el("p", {}, "TasteRef uses this data only to save your references and to give them to you and to the agents you connect. It is not sold, not used for ads or to train models, and not shared with anyone else. People do not read it, except when you ask for help, for security, or when the law requires it. The request log holds paths, status codes and times, and no tokens."),
      el("p", {}, "The extension reads a page only when you press its shortcut there. After you connect Cosmos, it is also active on cosmos.so, for the C key and your Cosmos login. In a private window, or before you sign in, it sends nothing to the server."),
      el("p", {}, "The use of information received from Google APIs adheres to the ", el("a", { href: "https://developer.chrome.com/docs/webstore/program-policies/limited-use" }, "Chrome Web Store User Data Policy"), ", including the Limited Use requirements."),
      el("p", {}, "To remove everything: disconnect the browser in the extension, then delete your account on the ", el("a", { href: "/account" }, "account page"), ". Questions: ", el("a", { href: "https://github.com/henrikkvamme/cosmos-copy/issues" }, "open an issue"), "."),
    );
  }

  const pages = { "/login": login, "/consent": consent, "/account": account, "/connect": connect, "/privacy": privacy };
  Promise.resolve((pages[path] ?? login)()).catch(() => show(el("h1", {}, "Something went wrong"), el("p", {}, "Reload the page.")));
})();
