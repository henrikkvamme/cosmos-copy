# cosmos-mcp

A remote, stateless MCP server (Streamable HTTP) for a personal vault of design references. A person
signs in with Google and has a vault at once. The TasteRef browser extension fills it. A Cosmos
(cosmos.so) account is optional. The endpoints:

- **Vault** (`/mcp`): the vault of the signed-in person: the references that the extension saved, the
  design flow, and with a connected Cosmos account also all its collections and saves.
- **Public collection** (`/mcp/<username>/<slug>`): read-only, anonymous, no secret. It never uses
  a linked token.
- **Vault with a device key** (`/mcp/<username>?key=<device key>`): the same vault, for a host with no
  browser. It needs a connected Cosmos account, because the address holds its username.
- **Pages** (`/p/<id>`, `/v/<id>`): the picker and the variants canvas of the design flow. The id in
  the link is the secret.

## Routes

- `POST /mcp/<username>/<slug>`: MCP endpoint for `https://www.cosmos.so/<username>/<slug>`.
- `POST /mcp/<username>?key=<device key>`: the vault. Every request needs a device key that is
  linked to this username. A missing or wrong key gives 401. Many wrong keys from one IP give 429.
- `POST /mcp`: the vault of the signed-in user. The request needs an OAuth access token for the
  resource `PUBLIC_URL/mcp`. Without one the answer is 401 with a `WWW-Authenticate` header that
  names the resource metadata, and an MCP client then starts the sign-in. See "Sign-in".
- `/api/auth/*`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`:
  Better Auth. Google sign-in, sessions and the OAuth endpoints.
- `GET /login`, `/consent`, `/account`, `/connect`, `/privacy`: the pages of a signed-in person.
  `/account/api/*` are their JSON endpoints.
- `POST /connect/start` `{deviceKey}`: the extension asks for a connect ticket. `POST /connect/state`
  `{deviceKey}` tells if a signed-in user is linked.
- `POST /account/api/device-code`: a one-time code for the extension. See "The extension".
- `POST /account/api/request`, `/preallow`, `/allow` with `{oauth_query}`: the steps of the one-click
  permission. See "One click for the sign-in and the permission".
- `POST /device`, `GET /device`, `POST /copy`: the extension. See "The extension".
- `POST /link` with `{token, deviceName}`: connect Cosmos. See "Cosmos".
- `POST /unlink`: remove a browser. Its key ends at once. Gives `{ok, removed}`.
- `GET /p/<id>`: the picker page. `GET`/`PUT /p/<id>/state` reads the session and saves
  `{picked, hidden}`. `POST /p/<id>/more` adds up to 12 similar elements ("More like these", at
  most 5 rounds). `POST /p/<id>/done` stores the picks, writes the history entry and wakes the
  waiting `wait_for_picks` calls. Done is idempotent; after Done, the other writes give 409.
- `GET /v/<id>`: the canvas page. `GET /v/<id>/state` gives the board, `GET /v/<id>/img/<n>` the
  screenshot of variant n.
- `PUT /u/<upload id>/<n>`: upload the screenshot of variant n (PNG, JPEG or WebP, at most 15 MB),
  such as `curl -sS --fail -T shot.png <url>`. The upload id is a second secret, so the canvas link
  cannot upload. A new upload replaces the old one.
- `POST /vault/upload` with the raw file as body and the headers `x-device-key` and `x-meta` (base64url
  JSON `{id, kind, pageUrl, pageTitle, alt, sourceUrl}`): saves one file. Gives `{ok, id, existed}`. An
  old extension also sends `x-username`, which must then match. Accepts JPEG, PNG, WebP, GIF and AVIF
  images up to 25 MB, and MP4, WebM and MOV videos up to 50 MB. Errors: 400 `bad_request`, 401
  `not_connected`, 409 `id_used`, 413 `too_large`, 415 `bad_file`, 429 `rate_limited`, 503 `busy`, 507
  `vault_full` (the limit of this person) or `server_full` (the disk of the server).
- `GET /vault/f/<owner>/<fileKey>`: return the stored file. The `<fileKey>` in the URL acts as the secret. Supports one byte range.
- `GET /vault/t/<owner>/<fileKey>.jpg`: return the still image for the file. Pass `?w=` up to `640` for a smaller width.
- `GET /vault`: show the saved references page for the signed-in user.
- `GET /account/api/vault?after=<id>`: list saved references for the signed-in user in pages of 60.
- `POST /account/api/vault/delete` with `{id}`: delete one saved reference.
- `GET /assets/<file>`: the page scripts and the style sheet.
- `GET /health`: `ok`.
- `GET /`: the landing page when the `Accept` header asks for `text/html`, or plain usage text for other clients. Search engines may index only this page. All other pages send `noindex`.
- `GET /assets/landing/<file>`: the style sheet, script, and images of the landing page from `pages/landing/`.

`GET` and `DELETE` on an MCP endpoint return 405, because the server keeps no session.

## Tools

Public collection:

- `search_references { query?, kind?, limit? }`: word match over description, title, author and source URL.
- `list_references { limit?, cursor? }`: newest saved first, in pages.
- `get_reference { id }`: metadata and the image (for a video: its thumbnail and the MP4 URL).

Vault:

- `list_collections { limit?, cursor? }`: the account's collections and subcollections, private ones marked.
- `list_references { collection?, cursor?, limit? }`: newest saved first, from all collections or one.
  An element in more than one collection shows once, with its collections. At most 5,000 elements.
- `search_references { query?, collection?, kind?, cursor?, limit? }`: Cosmos ranks the account's
  saved elements by meaning (`searchElements` with `filters.userId`). With a collection, only its
  elements. An empty query lists the newest saves.
- `get_reference { id }`: as above. A private element of the account is read with the token.
- `search_cosmos { query, kind?, cursor?, limit? }`: all of Cosmos, anonymous.
- `save_reference { id, collection }`: adds an element to an existing collection (name, slug or id).
  It never makes a collection.

Vault, design flow (the server instructions give the agent the order):

- `contact_sheet { source, query?, collection?, count?, cursor? }`: one JPEG of up to 30 numbered
  thumbnails, with the ids in the text. `source` is `vault` (with `query` and `collection` as in
  `search_references`), `cosmos` (`query` required) or `history` (earlier tasks, picks framed in
  blue, passed ones dimmed, 3 tasks per call). `count` is at most 60 (two sheets).
- `start_picks { task, candidates }`: 1 to 60 element ids. Makes a pick session and returns the
  picker link.
- `wait_for_picks { session }`: waits up to 50 seconds for Done, and answers within 58 seconds. Before Done it answers "Not done
  yet" and the agent calls it again. After Done it returns the picks with their images and the next
  steps. The agent never asks Henrik to say that he is done.
- `show_variants { task, variants: [{ name, takes: [{ id, what? }] }] }`: 1 to 6 variants. Returns
  the canvas link and one upload command per variant.
- `note_result { canvas, variant, project, deviations, took? }`: records the design Henrik accepts.
  It saves a style record with the task in the pick history: the project, the references of the
  variant with what the design took from each, the deviations, and the top of the final screenshot
  (1280 px wide, at most 2000 px high). Task picks that the accepted variant does not take from
  move to passed, marked not used. A reference that the variant takes from becomes a pick again. A
  call for the same canvas replaces its record, and leaves records of other canvases unchanged.
  `contact_sheet { source: "history", project }` gives the records of one project.
- `contact_sheet { source: "copied" }`: the last 30 copies made with the extension, with their ids.
  `POST /copy` and `POST /vault/upload` keep them in `vault/<owner>/copied.json`. For an
  element of Cosmos, the extension sends `elementId`. Extensions before 4.1 drew the id in a strip
  under the picture instead: `note_references` still reads that label.
- `note_references { task, project?, pasted?, used?, rejected? }`: records references for a task.
  The agent calls it on its own, without asking Henrik. `pasted` holds the ids of
  images Henrik pasted into the chat, which the agent finds with `contact_sheet { source: "copied" }`.
  They become the picks of the task in the pick history, and the result gives the same next steps
  as `wait_for_picks`. `used` holds `[{ id, why, liked, how, changed? }]`: why Henrik chose the reference,
  which parts he likes, how the design uses it, and what changed. `rejected` moves references to
  passed. Each item is an id, a file name, or `{ id, because, reason? }`. `because` is
  `disliked` (he does not want it), `result` (he did not like what came of it), or `unused` (not
  used in the end). A plain value counts as `disliked`. A passed reference keeps its use note.
  `contact_sheet` history, `search_references`, `list_references`, and `get_reference` show this
  context with each reference, so the next design task reads it. A call updates the newest history
  entry of the same task when it is younger than 7 days; otherwise it adds a new entry.
- `clear_pick_history { task? }`: deletes the pick history of one task, or all of it.
- `describe_references` with `{ references: [{ id, description, tags? }] }`: store a description and optional tags for references from other sites that have no description. The agent inspects the references first. `note_references` takes the same in `seen`, for an image that the user pasted, and never replaces a description. `search_references` ranks these references by what the picture shows (see [What a picture shows](#what-a-picture-shows)) and by the words in the description, tags, page title, site, alt text and the tasks the user chose them for.

Without a connected Cosmos account, the tools work on the saved references, and a tool that needs
Cosmos says how to connect it. When the Cosmos token is missing, expired or refused, a tool that needs
it says "Visit cosmos.so in Brave to renew the link."

## The extension

The extension makes a random key once (32 to 128 characters of `A-Za-z0-9_-`) and sends it as
`x-device-key` with each call. An error is `{error, code}`: `error` is a text for the person. The server
sends no CORS headers, and it refuses each of these calls with 403 `wrong_origin` when the `Origin`
header names a web page, our own pages too. So a page can only hand a code to the extension.

- `POST /device {code, name}` connects the browser to the vault of the person who made the code, and
  gives the same answer as `GET /device`. A page of ours gets the code from
  `POST /account/api/device-code` with the session cookie, and `pages/extension.js` sends it to the
  extension. A code is 32 random bytes, lasts 60 seconds, is kept in memory as a hash and connects one
  browser. That browser may repeat the call while the code lasts. Errors: 410 `code_expired`, 409
  `other_vault` (see "Two accounts that meet") or `too_many_devices` (20).
- `GET /device` gives `{ok, email, cosmos, agents: [{name, lastSeen}], references, usedBytes,
  limitBytes}`. `cosmos` is the username or null. `lastSeen` is null until the agent has made its first
  MCP call. After a restart it can be up to an hour behind. 401 `not_connected` for a key with no person.
- `POST /copy {id, kind, url, pageUrl, pageTitle, alt, save}` downloads `url`. It answers with the
  original bytes of an image, or a JPEG still image of a video. `x-saved` is `1`, `existed`, `full` (the
  vault is full), or `0` (`save` was false, or the server could not save it, such as on a low disk). 422
  `fetch_failed` means that the extension must send the pixels itself.

The download reaches only public addresses: http and https, ports 80 and 443, no user name in the URL,
and not this server. The server resolves the name once, checks every address, and connects to the
address that it checked. It checks each redirect in the same way (at most 3), and stops after 15 seconds
or at the size limit. The type comes from the bytes, never from the header of the site.

### Two accounts that meet

A browser can already belong to an older account that was made with a Cosmos login alone. When its
person signs in and connects it:

| The older account | The vault of the person | Result |
| --- | --- | --- |
| has data, no person | empty | The person gets the older account: vault, history, browsers, Cosmos. |
| empty, no person | any | The browser and the Cosmos account come to the vault of the person. |
| has data, no person | has data | 409 `other_vault`. Nothing changes. |
| has another person | any | Only the browser moves. Both keep their vaults. |

`/link` with a connected key adds Cosmos to the vault of the person. More than one vault may use the same
Cosmos account, and that never opens one vault to another.

## Cosmos

`POST /link` with JSON `{token, deviceName}` and the header `x-device-key`. The key must be connected,
otherwise the answer is 401 `not_connected`. An old extension sends `deviceKey` in the body instead. It
may open an account with the Cosmos login alone, as before.

- `token`: the `csms_accessToken` cookie of www.cosmos.so (a JWT, valid 7 days).
- `deviceName`: such as "Brave on leela". At most 100 characters.

The server calls `{ me { id username } }` on Cosmos with the token. An account holds one token and a list
of browsers:

- A device key belongs to one account. A known key updates its name and `lastSeen`.
- The token replaces the stored one only when its `exp` is later, so an old device cannot replace a
  newer token.
- `POST /unlink` removes a browser. With no browser and no person left, the account, its token, its vault
  and its pick data are deleted. When the last browser of an account without a person moves to another
  Cosmos login instead, an account with data stays, without its token.
- An expired token is deleted when it is read. A token that Cosmos refuses is deleted too. The
  devices stay, and the next relay links again.

Answers: 200 `{ok, username, userId, deviceName, deviceAdded, tokenUpdated, tokenExpiresAt, mcpPath}`,
400 for a bad body or an expired token, 401 `cosmos_refused` when Cosmos refuses the token, 403 when the username is
not in `LINK_ALLOWED_USERS`, 409 at 20 devices, 429 over the rate limit, 502 when Cosmos cannot be
reached, 503 when the data directory cannot be written.

## Sign-in

A person signs in with Google (Better Auth). An MCP client gets access with OAuth 2.1: it reads the
401 answer of `POST /mcp`, finds the authorization server, sends the person to `/login` and
`/consent`, and gets an access token for the resource `PUBLIC_URL/mcp`.

- Clients name themselves with a Client ID Metadata Document (Claude Code and Codex do). Open
  dynamic client registration is off, so nobody can add client records from the internet.
- An access token lasts 10 minutes and is checked without the database. A refresh token gets the
  next one. `/account` lists the clients, and "Remove" deletes the consent and the tokens of one
  client. Its last access token then works for at most 10 more minutes.
- A sign-in is a Better Auth user. An account of this server has an owner id, the persons, the browsers
  and, when connected, the Cosmos account with its token. A new owner id is `p_` and 32 hex characters.
  An account from before that keeps its id, which is its Cosmos user id.
- An old extension has no codes. It calls `POST /connect/start` with its device key and opens
  `/connect#<ticket>`. The ticket is in the URL fragment, so no server and no log gets it. The
  page shows the Cosmos username and the Google email, and "Link" confirms. A ticket lasts 10
  minutes, works once, is kept in memory as a hash, and dies when its device is removed.
- An account is deleted when it has no browser and no person. Its token, vault, pick sessions, boards,
  screenshots, history and history images go with it. "Delete account" on `/account` deletes the user,
  the sessions and the grants, and removes the person and the browsers that they connected.
- The device key route (`/mcp/<username>?key=`) stays for a host with no browser.
- `AUTH_TEST_LOGIN=1` turns on sign-in with email and password, and open client registration, for
  the smoke test. The server refuses to start with it in production mode or with a `PUBLIC_URL`
  that is not loopback, and it then listens on 127.0.0.1 only.

### One click for the sign-in and the permission

`/login` names the agent, its host and its redirect address, and has one button: "Continue with Google
and allow <agent>". The click calls `/account/api/preallow`, and `/consent` uses it after the sign-in
with `/account/api/allow`. In every case that does not fit, `/consent` shows Allow and Deny. The click
counts only:

- for the exact authorization request: a hash of all its parameters (client, redirect URI, scope,
  resource, PKCE challenge, state and any other), after a check of the signature of Better Auth,
- in the browser with the cookie (random, HttpOnly, SameSite=Lax, `__Host-` and Secure on https),
- once, also when the use fails, and for 10 minutes. It is in memory only, so a restart ends it,
- for a sign-in that is newer than the click.

The three endpoints take a POST with JSON from our own origin only. The grant goes through the normal
consent endpoint with all its checks.

### Pages

The table `PAGES` in `src/account.ts` lists the pages and `ASSETS` their files. A new page, such as
`/welcome`, is one line in each. A page that loads `/assets/extension.js` connects the extension with
`TasteRefExtension.connect(email)`. The ids of the extension are in that file, in one list.

## Security

- The server holds a bearer token that can act as the account on all of Cosmos, not only through
  these tools. Anyone who controls the server or its volume controls the Cosmos account until the
  token expires (at most 7 days; the relay keeps renewing it).
- Device keys are stored as SHA-256 hashes and compared in constant time. The MCP URL holds the key:
  anyone with the URL can read the vault and save to it. Unlink the device to stop that key.
- The server never logs a token, a device key, a one-time code, a cookie, a query string, the address of
  a copy or the body of a request.
- Vault results are never cached. Only public data (public collections, public elements, images)
  is cached in memory.
- `/link` and `/unlink`: 30 requests per IP in 15 minutes. Vault requests with a wrong key: 20 per
  IP in 15 minutes, then 429.
- Picker, canvas and upload links hold 32 random bytes (base64url). The server stores only their
  SHA-256 hash. An unknown id gives 404; 30 unknown ids per IP in 15 minutes give 429. The request
  log shows these paths as `/p/:id`, `/v/:id` and `/u/:id`.
- The pages send a strict Content-Security-Policy (scripts and styles from this server only, images
  from this server and `cdn.cosmos.so`), `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`
  and `Cache-Control: no-store`. Page writes need `Content-Type: application/json`, so a form on
  another site cannot post them.
- Uploads are decoded and stored again as WebP, at most 2880 x 12000 px. A file that is not an
  image gives 400. An image over 50 megapixels gives 413 before it is decoded. Uploads decode one
  at a time, and with 4 waiting the next one gets 503.

## Configuration

| Variable | Default | Use |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. |
| `DATA_DIR` | `/data` | Directory of `links.json`, `auth.db` and the pick data. It must be writable by the server user. |
| `LINK_ALLOWED_USERS` | empty (all) | Comma-separated Cosmos usernames that may link, such as `henrikkvamme`. Leave it empty when anyone may sign up. |
| `TRUST_PROXY` | on | The client IP is the last `X-Forwarded-For` entry (set by the Dokploy proxy). Set `0` when the server is reachable without a proxy. |
| `VAULT_LIMIT_MB` | `1024` | Storage of one person, in MB. |
| `VAULT_LIMIT_OVERRIDES` | empty | Other limits: `<owner id>=<MB>`, separated by commas. |
| `VAULT_MIN_FREE_GB` | `20` | Nothing is saved while the disk of `DATA_DIR` has less free. `/copy` still answers with the picture. The log says `vault_disk_low` once. |
| `VAULT_FFMPEG_THREADS` | `2` | Threads of the one video job. |
| `MODEL_DIR` | `model` next to `dist` | The picture model. `node scripts/get-model.mjs` gets it (213 MB); the Docker image has it. Without it, search matches words only. |
| `MCP_STRUCTURED` | empty | `1` adds the structured copy to the tool results, for the tests. Claude Code shows an agent only that copy and drops the text, which holds more. |
| `FFMPEG_PATH` | `ffmpeg` | The ffmpeg program. The Docker image has it. |
| `UPLOAD_RATE_LIMIT` | `300` | `/vault/upload` requests of one account in an hour. |
| `COPY_RATE_LIMIT` | `300` | `/copy` requests of one browser in an hour. |
| `COPY_IP_RATE_LIMIT` | `600` | `/copy` requests per IP in an hour. |
| `DEVICE_RATE_LIMIT` | `1000` | `GET /device` requests per IP in 15 minutes. |
| `DEVICE_CODE_RATE_LIMIT` | `200` | One-time codes of one person in 15 minutes. |
| `ALLOW_RATE_LIMIT` | `120` | Requests to the one-click endpoints per IP in 15 minutes. |
| `LINK_RATE_LIMIT` | `30` | `/link` and `/unlink` requests per IP in 15 minutes. |
| `KEY_FAILURE_LIMIT` | `20` | Vault requests with a wrong key per IP in 15 minutes. |
| `PUBLIC_URL` | from the request | The public origin: the base of picker and canvas links, and the OAuth issuer and resource. Sign-in needs it, such as `https://tasteref.henrikkvamme.no`. Without it, the server uses the `Host` header and, behind the proxy, `X-Forwarded-Proto`. |
| `BETTER_AUTH_SECRET` | none | Secret of Better Auth (32 random bytes or more). Sign-in is off without it. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | none | The Google OAuth client. Its redirect URI is `PUBLIC_URL/api/auth/callback/google`. Sign-in is off without them, and `POST /mcp` answers 503. |
| `USER_RATE_LIMIT` | `600` | MCP requests of one signed-in user in 15 minutes. |
| `CONNECT_RATE_LIMIT` | `30` | `POST /device`, `/connect/start`, `/connect/state` and connect requests per IP in 15 minutes. |
| `PICK_WAIT_MS` | `50000` | How long one `wait_for_picks` call waits. Keep it under the 60-second tool timeout of agents. |
| `PAGE_GUESS_LIMIT` | `30` | Unknown page or upload ids per IP in 15 minutes. |
| `COSMOS_GRAPHQL_URL` | `https://api.cosmos.so/graphql` | For tests only: a fake Cosmos. |
| `COPY_TEST_HOSTS`, `COPY_TEST_PORT` | empty | For tests only, and ignored without `AUTH_TEST_LOGIN=1`: names and a loopback port for `/copy`. |

## Storage

`DATA_DIR/links.json` holds the accounts. The server writes it to a temporary file with mode
600 and renames it, so a crash never leaves half a file. A file that cannot be read is moved aside
as `links.json.broken-<time>`.

`DATA_DIR/vault/<owner id>/` holds `items.json` (mode 600), the files in `media/` and their still images.
Deleting an account removes its directory. An account holds at most 5000 references.

The vault keeps a smaller copy, and the hash of the original, so the same file copied twice is found:

- A picture becomes a WebP with a long edge of at most 2048 px and quality 80. An animation stays an
  animation, and a transparent picture stays transparent. When the original is smaller, it stays.
- A video becomes an H.264 MP4 with a long edge of at most 1280 px, at most 30 frames a second, CRF 28
  and no sound. When the original is smaller, it stays.
- The save of a video or an animation answers at once with the original stored. One job at a time then
  replaces it, with low priority. A job that fails keeps the original. A restart takes open jobs up
  again, and gives a job up after 3 starts that did not end.
- Files from before this are not changed.

`usedBytes` counts what is stored, still images not included. A picture must fit in the limit with its
smaller copy. A video or an animation is accepted while the vault is not full, and its original counts
until its job ends. So a person can be over the limit by one such file for a short time, and nothing else
is saved before there is room.

The design flow keeps its data in the same directory, written the same way:

- `picks.json`: pick sessions and canvas boards, keyed by the hash of their id. A session expires 7
  days after its last change, a board 30 days after it was made. At most 20 sessions and 30 boards
  per user: a new one drops the oldest.
- `boards/<board hash>/<n>.webp`: the uploaded screenshots.
- `history/<owner id>.json`: the pick history, newest task first. Per task: the task, the time,
  the picked elements and up to 300 passed ones. At most 100 tasks, each kept 12 months.
  `clear_pick_history` deletes it. Unlinking a device does not, while a device or a user is left.
- `auth.db` (SQLite): the users, sessions, OAuth clients, grants and signing keys of Better Auth.

A `links.json` of version 1 or 2 is saved as version 3 at the start. Each account keeps its owner id (the
Cosmos user id), browsers, persons, token, vault and history. In version 1 the key was the username, so
the history file and image folder move to the owner id. Before the first write, the server copies the old
file to `links.json.v<1|2>-copy` (mode 600). When it cannot make the copy, it does not touch the old file,
and nothing can connect until the next start. The copy holds Cosmos tokens, so it is deleted after 30
days. To go back to an older server, stop the server and put the copy back as `links.json`. What
connected after the update is then gone from the list. No vault file is deleted by that, but an older
server does not find the smaller copy of a video that was saved after the update (`<id>.small.mp4`).

In Dokploy, mount a **named volume** at `/data` (Advanced, Volumes). A new named volume takes the
owner of `/data` in the image (user `node`). A bind mount needs a host directory owned by uid 1000.
Do not add this volume to backups: it holds the tokens. Losing it loses the pick history, the
sign-ins and the grants: each person must link and sign in again. When `/data` is not writable, the server still serves the public endpoint and logs
`store_unwritable`, and `/link` answers 503.

## What a picture shows

After a save has answered, the server looks at the picture (of a video: its still image) with SigLIP, a
small open model that runs here. No picture goes to another company. It stores 768 bytes per picture in
`vault/<owner id>/look/` and, when the model is sure, a kind such as `logo` or `web page` in `items.json`.
A search becomes numbers of the same sort, and the closest pictures come first. At a start the server
looks at the pictures that it has not looked at yet.

The model runs in its own process (`src/understand-worker.ts`), which starts on the first question, takes
up to about 600 MB of memory and ends after 3 quiet minutes. On 110 test pictures of 11 kinds, 81 got the right
kind, 2 a wrong one and 27 none. A picture without a kind is still found.

Cosmos gives no scores, so in a search over both, the sure matches go before the Cosmos results and the
unsure ones after them.

After a change to the kinds in `src/understand.ts`, run `node scripts/understand-kinds.mjs`. After that, or
a change of the model, raise `LOOK_VERSION`: the server then looks at every picture again.

## Run

```sh
npm ci
npm run build
PORT=3000 DATA_DIR=./data npm start
claude mcp add --transport http cosmos http://localhost:3000/mcp/<username>/<slug>
```

Docker (the build context is this directory):

```sh
docker build -t cosmos-mcp .
docker run --rm -p 3000:3000 -v cosmos-mcp-data:/data cosmos-mcp
```

## Smoke test

```sh
npm run smoke
```

It runs the files in `scripts/`, three at a time, in about a minute. `node scripts/smoke-all.mjs
smoke-device` runs one of them after a build. The video checks need `ffmpeg` and are skipped without it.

| File | Covers |
| --- | --- |
| `smoke` | The public endpoint, the Cosmos tools and the design flow. |
| `smoke-auth` | The OAuth flow, an old extension's connect ticket, what is deleted when. |
| `smoke-vault` | The saved references: upload, files, search, notes. |
| `smoke-store` | The move from version 1 and 2, one-time codes, two accounts that meet, limits. |
| `smoke-device` | `/device`, `/copy`, `/link`, `/unlink`, the vault without Cosmos, a full vault, a low disk, the log. |
| `smoke-download` | The addresses that `/copy` may reach, DNS rebinding, redirects. |
| `smoke-compress` | Smaller copies, video jobs, restarts, the limit with saves at the same time. |
| `smoke-understand` | What the vault sees in a picture, search by it, and the process of the model. Without the model it checks the words only. |
| `smoke-allow` | The one-click permission and each way to misuse it, `pages/extension.js`. |

The tests start a fake Cosmos (`scripts/fake-cosmos.mjs`) and the built server with `COSMOS_GRAPHQL_URL`
pointing at it. Requests with a token get mock data. Requests without a token go through the fake to the
real Cosmos API, so the public endpoint, `search_cosmos` and `get_reference` are tested against the real
API. That needs network access to cosmos.so.

## How it reads Cosmos

- The server sends its own GraphQL query text to `https://api.cosmos.so/graphql`, with the user
  agent `cosmos-mcp/0.1`. It does not use the persisted-query hashes of the Cosmos web app, so a
  Cosmos web deploy does not break it. A change of the Cosmos schema does: the tool result then
  shows the Cosmos error, such as `Cannot query field 'x' on type 'Y'`. The queries are in
  `src/cosmos.ts` and `src/vault.ts`.
- Vault calls send `Authorization: Bearer <token>`. A cookie header does not work.
- `clusterConnections` lists a collection in pages of 100, newest saved first. The vault reads it by
  collection id, so private collections work.
- `userClusters(userId)` lists the collections (it needs the token). The save uses the
  `editElementsConnectionsToClusters` mutation of the Cosmos web app.
- For an element that is not in the collection, `elementView` gives the data. If that fails, the
  server reads the JSON-LD block of `https://www.cosmos.so/e/<id>`.
- Images come from `https://cdn.cosmos.so`.
- For Cosmos, the server fetches only `api.cosmos.so`, `www.cosmos.so` and `cdn.cosmos.so`.
- "More like these" uses `similarElementsV2(elementIds: [<id>])`, anonymously. It takes one id, so
  the server asks once per pick and takes the results round robin.
- Memory caches (public data only): a collection for 60 seconds (the last good copy for one hour
  when Cosmos fails), a single element for one hour, a downscaled image for 24 hours (64 MB in total).
