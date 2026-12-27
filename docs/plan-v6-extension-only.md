# Plan v6: only an extension

Agreed with Henrik on 2026-12-26. It replaces `plan-v5-local.md`. There is no Mac app and no native
helper. The vault stays on Henrik's hosted server. Sign-in is mandatory, and each person has a limit.

## All that the user does

1. Clicks "Add to Chrome" in the Chrome Web Store. The welcome page opens, with one button.
2. Clicks "Copy setup" and pastes it into their agent. The agent adds the server and opens the browser.
3. Clicks "Continue with Google" on that page. This one click signs in, allows the agent and connects
   the extension. The page then shows a sample picture.
4. Hovers the picture, presses Option+Shift+C and pastes.

A second agent needs only the paste and one "Allow". A person who wants no agent yet can sign in from a
small link on the welcome page.

Anything that adds a step for the user is a bug in this plan. Cosmos is an optional extra.

## Decisions

- **Vault:** on the hosted server, one for each signed-in person. All their browsers and agents use it.
- **Sign-in:** mandatory, with Google. There are no vaults without an account.
- **Limit:** 1 GB for each person (`VAULT_LIMIT_MB`, default 1024). `VAULT_LIMIT_OVERRIDES` can give one
  owner another limit, and Henrik's present vault must keep the limit it has. When the vault is full,
  the copy still lands on the clipboard. The toast says that it was not saved and links to `/vault`.
  The welcome page, the popup and `/vault` show how much is used.
- **Video:** the paste is a still frame with the ID strip. The agent reads the video from the vault.
- **Compression:** the vault stores a small version by default, not the original. The clipboard still
  gets the picture at good quality. See "Compression".
- **Several copies:** they paste as one combined picture, because Chrome takes one clipboard item.

## Facts tested (2026-12-26, Chromium 158 on Linux, throwaway extension)

Permissions: `activeTab`, `scripting`, `clipboardWrite`, and host access to our server only.

- The worker and the page cannot fetch a picture from another host without CORS. Our server can.
- `chrome.tabs.captureVisibleTab` works after the shortcut, through `activeTab`.
- `navigator.clipboard.write` in the injected script works on a normal page and on a page with a
  strict CSP. On an `http:` page it needs an extension frame with `allow="clipboard-write"`.
- A page with `Permissions-Policy: clipboard-write=()` blocks both. `chrome.action.openPopup()` and a
  write from the popup work there.
- One clipboard item can hold `image/png` and `text/plain`. A terminal that cannot paste a picture
  can then paste the text.

Not tested yet: macOS, Brave, Ardia, and the paste into Claude Code, Codex and chat apps. An app that
prefers text over the picture is a reason to change the text part.

## Contract between the extension and the server

Every call sends the header `x-device-key` (32 to 128 characters of `A-Za-z0-9_-`, made by the
extension). Errors are `{ "error": "<text for the user>", "code": "<code>" }`. The server answers the
extension origin only where a route needs it, and a web page can never call these routes.

| Route | Use |
| --- | --- |
| `POST /device` `{ "code", "name" }` | Connects a browser: adds its key to the vault of the person who made the code. Idempotent. |
| `GET /device` | The state for the extension and the welcome page: `{ ok, email, cosmos: username or null, agents: [{ name, lastSeen }], references, usedBytes, limitBytes }`. 401 `not_connected` for a key with no person. |
| `POST /copy` `{ "id", "kind", "url", "pageUrl", "pageTitle", "alt", "save" }` | The server downloads `url`. It answers with the original bytes for an image, and with a JPEG still frame for a video. `x-saved: 1`, `0` or `existed`. With `save: false` it stores nothing. A full vault gives the bytes with `x-saved: full`. 422 `fetch_failed` means that the extension must send the pixels itself. |
| `POST /vault/upload` | As today (`x-meta`, raw bytes), but `x-username` is no longer needed. Used for a picture from the screen. |
| `POST /account/api/device-code` | From our page, with the session: a one-time code (32 random bytes, 60 seconds) that the page hands to the extension. |
| `POST /link`, `POST /unlink` | Cosmos. For a connected key, `/link` adds Cosmos to that person's vault. |

The id is `t` and 15 digits, made by the extension, as today.

### Download on the server

`url` comes from a user, so the server must not reach private networks: http and https only, ports 80
and 443, every resolved address checked and pinned, each redirect checked again (at most 3), the
size limits of the vault, and a timeout of 15 seconds. The bytes must be an allowed image or video.
Limit per key and per IP.

### Sign-in

After the sign-in, `/welcome` makes a code and sends it to the extension (`externally_connectable`, our
origin only). The extension calls `POST /device` with its own key. The page never sees the key. Only our
own origin can hand over a code, and the extension checks the sender, so another site cannot connect a
browser to its own vault.

The agent opens `/login`. The page names the agent and the host of its client id, and says what it may
do: read and change the vault.

- **Not signed in:** one button, "Continue with Google and allow <agent>". The server keeps that choice
  for this one authorization request, this browser and 10 minutes, and grants the consent after the
  sign-in. A changed request, another browser or a second use shows the normal Allow page.
- **Signed in:** one button, "Allow".

A grant always needs a click on our own page that names the agent. Without that, any client could take
the vault. Each signed-in page of ours, also the one after the grant, connects the extension with a
code when the extension is there and not connected.

A copy before the sign-in still works on the clipboard, without the ID strip, and the toast links to
`/welcome`.

Cosmos is no longer needed for a vault, and `NOT_LINKED` goes away: a person with no Cosmos account gets
the vault tools, and the Cosmos tools say how to connect it.

An owner is no longer a Cosmos user id. Existing accounts keep their owner id, their vault, their
devices and their grants. A new owner gets an id that can never look like a Cosmos id.

### Compression

- **Pictures:** WebP, long edge at most 2048 px, quality 80. Keep the original bytes when they are
  smaller. Animated pictures stay animated.
- **Videos:** MP4 (H.264), long edge at most 1280 px, at most 30 frames a second, CRF 28, no sound,
  `faststart`. Keep the original when it is smaller. The save answers at once with the original stored,
  and one job at a time with low priority replaces it. A restart picks up unfinished jobs.
- The hash of the original stays in the index, so the same file copied twice is still found.
- `usedBytes` counts what is stored. Files that are in a vault today stay as they are.

## Extension

- No `nativeMessaging`. New: `clipboardWrite`. `cosmos.so` and `cookies` become optional permissions
  that a "Connect Cosmos" button asks for, so the install warning stays short.
- On the first install it opens `/welcome`.
- One copy: take the pixels from the screen first (before the lime frame and the toast), ask the server
  for the original, and use the original when it comes within 4 seconds. Otherwise use the pixels from
  the screen and save those. The clipboard never waits longer than that.
- The ID strip is drawn in the worker with `OffscreenCanvas`, with the same label and check digits as
  `host/main.swift` does today.
- The clipboard gets the PNG and a short text with the same ID. The write goes to the page, then to an
  extension frame, then to the popup.
- Before the sign-in, and in a private window: pixels from the screen only. No request to the server and no strip.
- Option+Shift+A and Shift+C add to one combined picture, each part with its own strip.

## Steps

1. Server: a vault without Cosmos, `/device`, `/copy`, the limit, codes and migration.
2. Extension: copy without the helper, `externally_connectable`.
3. Test on Henrik's Mac: Brave and Ardia, paste into Claude Code, Codex and a chat app.
4. `/welcome`: the page that checks itself, and `/privacy` for the new facts.
5. Store listing and submission. Then the landing page Install section, together with its thread.
6. Done 2026-12-27: `host/` and `install.sh` are gone, as the store version is live.
