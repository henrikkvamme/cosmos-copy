<img src="docs/brand/tasteref-mark.svg" width="64" height="64" alt="">

# TasteRef

Show agents what you like, from any site.

TasteRef is a browser extension and a hosted MCP server for sharing design references with AI
agents. Press Option+Shift+C (Alt+C on Windows and Linux) on any web page to copy the image or video
under your cursor, then paste it into Claude Code, Codex or another agent. Each copy is saved to your vault, and your agent
reads the vault through the MCP server: it searches your references, shows a picker page, designs
from your choices and shows variants on a canvas page. Cosmos (cosmos.so) is an optional extra.

## Parts

| Part | Path | What it does |
| --- | --- | --- |
| Extension | `extension/` | Extension for Chrome, Brave or Ardia. It copies the image or video under the cursor to the clipboard, with an ID strip, and saves it to the vault. |
| MCP server | `server/` | MCP server over streamable HTTP, hosted at `https://tasteref.henrikkvamme.no`. The vault at `/mcp/<username>?key=<device key>` reads all your collections, searches all of Cosmos, saves references and runs the design flow (picker, contact sheets, canvas). A public collection is also open without login at `/mcp/<username>/<collection-slug>`. |

## Install the extension

1. Add [TasteRef](https://chromewebstore.google.com/detail/tasteref/eledonkjkggoioohjinafjplenedpich)
   from the Chrome Web Store.
2. The welcome page opens. Sign in there, or set up your agent: its login also connects the extension.
3. To change a shortcut, open `chrome://extensions/shortcuts`.

The shortcuts below are for macOS. On Windows and Linux they are Alt+C and Alt+A, because Chrome uses
Alt+Shift+C and Alt+Shift+A itself there. An extension that suggests a key of Chrome gets no shortcut at all.

To run your own copy of the code, open `chrome://extensions`, turn on Developer mode, click "Load
unpacked" and select `extension/`. In Ardia, open Settings, turn on "Show advanced settings", open
Extensions and use "Load unpacked extension". Its ID is always `gdkbjkepnfmnonhgfjmklmmnboiamdad`, because
`manifest.json` has a `key`. Turn off the version from the store first, or both answer the shortcut.

## Use it

- Hover an image or video and press Option+Shift+C. A toast confirms the copy. Paste it in your agent.
- The picture has a thin dark strip at the bottom with a label such as
  `tasteref t482019377215604-42 · call note_references`: the ID, two check digits, and the name of the
  tool that the agent calls. The clipboard also holds the label as text, for an app that takes no picture.
- A video pastes as a still frame with its strip. The agent reads the video from the vault.
- Option+Shift+A adds one more reference. Chrome takes one picture at a time, so all of them become one
  picture, and each part has its own strip. A plain copy starts again. The extension cannot see that
  you copied something else in between, so start a new set with Option+Shift+C.
- Click the extension icon to see the references of the last copy, or to take one out.
- The gear opens the settings: how much of the vault is used, the vault, your account, and Cosmos.

Before you sign in, and in a private window, the copy is what the screen shows, with no strip, and
nothing goes to the server.

### Cosmos

"Connect Cosmos" in the settings asks for access to cosmos.so. Then `C` copies the element under the
cursor, or the open element page, and `Shift+C` adds it. The copy is also liked and saved to a
collection. The strip has the ID of the element, such as `cosmos 1850854004-65 · call note_references`.
In a text field, `C` types a letter as usual. The extension sends your Cosmos login (the
`csms_accessToken` cookie) to the server on startup, every 6 hours and when Cosmos renews it, so that
your agents can read your collections. It lasts 7 days: visit cosmos.so now and then to keep it fresh.

## How a copy works

1. The extension takes the pixels of the element from the screen, before it shows anything itself.
2. It asks the server for the original (`POST /copy`). When that takes more than 4 seconds or fails,
   the pixels from the screen go on the clipboard and to the vault.
3. It draws the strip. The long edge of the result is at most 2576 px.
4. The page writes it to the clipboard. An `http:` page cannot, so a frame of the extension does it. A
   page with `Permissions-Policy: clipboard-write=()` blocks both, so the popup opens for a moment.

A page of our server can send the extension two messages: `{type: "status"}` gives
`{ok, version, connected, device, lastCopyAt, shortcut}` (`lastCopyAt` in milliseconds or null), and
`{type: "connect", code}` gives `{ok, device}` or `{ok: false, error, code}`.

## Test the extension

```
nix shell nixpkgs#xvfb nixpkgs#openbox nixpkgs#xclip nixpkgs#xdotool nixpkgs#ffmpeg-headless \
  -c node scripts/extension-test/run.mjs
```

It starts Chromium with the extension on private displays, against a fake server, and checks what is on
the clipboard. It takes about a minute. `OUT=<folder>` keeps the pictures.

## Your vault

When your browser is connected, TasteRef saves every copy from sites other than Cosmos to your vault. You can switch this off in the extension popup. TasteRef never saves copies from private windows.

Each copied image gets a thin strip with an ID so your agent knows which reference it is. The server looks at each saved picture with a small model that runs on the server itself, so a search for "logo" finds your logos and no picture goes to an AI company. When you paste a picture, your agent also writes down what it shows and what you wanted it for.

Limits are 25 MB per image (JPEG, PNG, WebP, GIF, AVIF), 50 MB per video (MP4, WebM, MOV), 5000 references, and 5 GB in total. View and delete references at https://tasteref.henrikkvamme.no/vault. Deleting your account deletes your vault.

When you save a reference to your vault, TasteRef stores the file, the page address and title, the image alt text, and the time of the copy. Only you and the agents you connect can read your vault. Each file link uses a secret address. You can delete any reference at https://tasteref.henrikkvamme.no/vault. Deleting your account deletes your vault.

## Connect agents

Paste the prompt in [docs/setup-prompt.md](docs/setup-prompt.md) into Claude Code or Codex. It adds the
server `https://tasteref.henrikkvamme.no/mcp` and starts the sign-in. The URL holds no secret. The
account page (`/account` on the server) lists the apps with access and removes them.

Vault tools: `list_collections`, `list_references`, `search_references`, `get_reference`,
`search_cosmos`, `save_reference`, and the design flow tools `contact_sheet`, `start_picks`,
`wait_for_picks`, `show_variants`, `note_references`, `note_result` and `clear_pick_history`.

"Disconnect this browser" in the settings of the extension revokes the key of that browser. To remove
everything, click "Delete account" on the account page.

The server keeps the links in `DATA_DIR/links.json` and the sign-ins in `DATA_DIR/auth.db` (mode
600), on the `cosmos-mcp-data` volume in Dokploy. The pick sessions, canvas boards, screenshots
and the pick history are on the same volume. `server/README.md` has the details.

## Design from references

Ask an agent to design something, such as "a web dashboard for energy trading". The server
instructions tell it the flow:

1. The agent looks at contact sheets: your earlier picks, your vault and all of Cosmos. A contact
   sheet is one image of up to 30 numbered thumbnails.
2. It chooses up to 60 candidates and calls `start_picks`. It gives you a picker link.
3. On the picker, click the references the result should look like. Hold Space over a tile to see
   it at full size. "More like these" adds up to 12 similar elements from Cosmos. Click Done.
   The agent gets the picks at once: you do not tell it that you are done.
4. The agent proposes at most 3 variants, one line each. Change the plan in words, or let it run.
5. It builds each variant against the references, with three rounds of side-by-side comparison.
6. It calls `show_variants`, uploads a screenshot of each variant and gives you a canvas link. The
   canvas shows each variant beside the references it takes from. Drag to pan, pinch or Ctrl+scroll
   to zoom, and press `0` or click Fit to see all.

You can also skip the picker: paste copied references into the chat. The agent reads the label on
each strip and calls `note_references`. The pasted references are then your picks for the task, and
the agent continues at step 4. When you say later that you do not want a reference, or did not like
what came of it, the agent marks it as passed.

Picker and canvas links hold a random id that cannot be guessed. Anyone with the link can open the
page, so keep it private. A picker link expires after 7 days, a canvas link after 30 days.

The server keeps a pick history per user: the task, the picked and passed elements and the time.
The next task starts from it. Ask the agent to clear it ("forget my picks"), for one task or all.
Unlinking a browser does not clear it.

## Notes

- Cosmos has no public API. The extension uses the persisted GraphQL queries of the Cosmos web app, with the browser's Cosmos session. The hashes are in `extension/cosmos.js`. If Cosmos changes them, liking and saving fail with a clear error, and the copy still works.
- Cosmos has no API that lists your liked elements. The collection is the store.
