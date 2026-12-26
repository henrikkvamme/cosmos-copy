# Plan v6: only an extension

Agreed with Henrik on 2026-12-26. It replaces `plan-v5-local.md`. There is no Mac app and no native
helper. The vault stays on the hosted server, and a new user needs no account.

## All that the user does

1. Clicks "Add to Chrome" in the Chrome Web Store. The welcome page opens.
2. Clicks "Copy setup", pastes it into their agent, and clicks "Allow" in the browser.
3. Hovers a picture, presses Option+Shift+C and pastes.

Anything that adds a step for the user is a bug in this plan. Google and Cosmos are optional extras.

## Decisions

- **Vault:** on the hosted server. A new browser gets its own vault without an account.
- **Video:** the paste is a still frame with the ID strip. The agent reads the video from the vault.
- **Google sign-in:** optional, later, to keep a vault and to use it from a second browser.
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
| `POST /device` `{ "name" }` | Makes a vault for a new key. Idempotent. Answers `{ ok, cosmos: username or null, agents: [{ name, lastSeen }], references: number }`. The welcome page reads its state from it, through the extension. |
| `POST /copy` `{ "id", "kind", "url", "pageUrl", "pageTitle", "alt", "save" }` | The server downloads `url`. It answers with the original bytes for an image, and with a JPEG still frame for a video. `x-saved: 1`, `0` or `existed`. With `save: false` it stores nothing. 422 `fetch_failed` means that the extension must send the pixels itself. |
| `POST /vault/upload` | As today (`x-meta`, raw bytes), but `x-username` is no longer needed. Used for a picture from the screen. |
| `POST /device/ticket` | A one-time ticket (32 random bytes, 60 seconds) that signs this browser in to its own vault on our pages. |
| `POST /account/api/device` `{ "ticket" }` | From our page only: changes the ticket into a session. |
| `POST /link`, `POST /unlink` | Cosmos. For a key that already has a vault, `/link` adds Cosmos to that vault. |

The id is `t` and 15 digits, made by the extension, as today.

### Download on the server

`url` comes from a user, so the server must not reach private networks: http and https only, ports 80
and 443, every resolved address checked and pinned, each redirect checked again (at most 3), the
size limits of the vault, and a timeout of 15 seconds. The bytes must be an allowed image or video.
Limit per key and per IP.

### Sign-in without an account

The agent opens `/login` in the browser. The page asks the extension for a ticket
(`externally_connectable`, our origin only), gets a session for a user without an email, and goes on to
`/consent`. The person sees one page and one button: Allow. The Allow click stays: without it, any
client could take the vault. When the extension is not in this browser, the page says so, gives the
link to open in the right browser, and offers Google.

An owner is no longer a Cosmos user id. Existing accounts keep their owner id, their vault, their
devices and their grants. A new owner gets an id that can never look like a Cosmos id.

A vault with no copy, no Cosmos and no agent is deleted 30 days after its last use.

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
- A private window: pixels from the screen only. No request to the server and no strip.
- Option+Shift+A and Shift+C add to one combined picture, each part with its own strip.

## Steps

1. Server: vault without an account, `/device`, `/copy`, tickets, sign-in and migration.
2. Extension: copy without the helper, `externally_connectable`.
3. Test on Henrik's Mac: Brave and Ardia, paste into Claude Code, Codex and a chat app.
4. `/welcome`: the page that checks itself, and `/privacy` for the new facts.
5. Store listing and submission. Then the landing page Install section, together with its thread.
6. Remove `host/` and `install.sh` when the store version is live.
