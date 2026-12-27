# Chrome Web Store listing

The text of the listing and of the privacy form. Keep it equal to what the extension does and to
`/privacy`. The item is `eledonkjkggoioohjinafjplenedpich`. The package comes from `node scripts/store-package.mjs`, the pictures are in this folder.

## Store listing

- **Name and summary:** from `extension/manifest.json`.
- **Category:** Developer Tools
- **Language:** English
- **Homepage:** https://tasteref.henrikkvamme.no
- **Support:** https://github.com/henrikkvamme/cosmos-copy/issues
- **Mature content:** no

### Description

```text
Teach your agent your taste.

See something you like on the web? Hover over the picture, press Option+Shift+C (Alt+C on Windows and Linux) and paste it into Claude Code, Codex or another AI agent as a design reference.

HOW IT WORKS
1. Hover over any image or video and press the shortcut.
2. Paste it into your agent. A video pastes as a still frame.
3. The reference is also saved to your private vault, so your agent can find it again when it designs for you.

WHAT YOU GET
• The picture on your clipboard, in the best quality the site offers
• A small ID strip under each picture, so your agent knows which reference it is
• Several references in one paste, with Option+Shift+A (Alt+A on Windows and Linux)
• A vault you can look through, and delete from, at any time
• A connection to your agent (MCP), set up with one prompt and one click

WHAT IT SAVES
Sign in with Google to get a vault. When you press the shortcut, TasteRef saves the picture or video under the cursor with the address and title of the page, the alt text and the time. It reads a page only when you press the shortcut there. Without a sign-in, and in private windows, a copy goes only to your clipboard.

COSMOS (OPTIONAL)
If you use cosmos.so, you can connect it in the settings. The C key then copies the element under the cursor there and saves it to a collection of yours, and your agent can search your collections. TasteRef uses your Cosmos login for this. TasteRef is not made by Cosmos.

TasteRef is free and open source: https://github.com/henrikkvamme/cosmos-copy
```

## Privacy

- **Privacy policy:** https://tasteref.henrikkvamme.no/privacy
- **Remote code:** no

### Single purpose

```text
Copy the image or video under the cursor as a design reference for the user's AI agent, and save it to the user's own vault of references.
```

### Permissions

| Permission | Why |
| --- | --- |
| `activeTab` | When the user presses the shortcut, the extension finds the image or video under the cursor in that tab and takes its pixels from a capture of the visible tab when the original file cannot be loaded. |
| `scripting` | Adds the script that finds the picture under the cursor and shows the "Copied" message, in the tab where the user pressed the shortcut. After the user connects Cosmos, it also runs the C key on cosmos.so. |
| `clipboardWrite` | Puts the picture and its reference ID on the clipboard. This is the main function. |
| `storage` | Keeps the settings, the connection to the user's vault and the references of the last copy, so that the user can add to them. |
| `alarms` | Renews the connection to the vault, and tries again later when the server did not answer. |
| `cookies` (optional) | Asked for only when the user clicks "Connect Cosmos". Reads the Cosmos login on cosmos.so, so that the user's own collections can be read and saved to. |
| `https://tasteref.henrikkvamme.no/*` | The TasteRef server: it stores the vault, and its welcome page connects the extension after the sign-in. |
| `https://www.cosmos.so/*` (optional) | Asked for only when the user clicks "Connect Cosmos". For the C key on cosmos.so and the user's collections. |

### Data

Collected: personally identifiable information (the email address of the account), authentication
information (the key of the vault, and the Cosmos login when connected), web history (the address and
title of a page where the user copies something, and the time; no other pages), website content (the
picture or video that the user copies, and its alt text).

Not collected: health, financial, personal communications, location, user activity.

All three statements hold: no sale to third parties, no use beyond the single purpose, no use for
credit or lending.

## Distribution

Free, public, all regions.

## Test instructions

At most 500 characters.

```text
No test account needed: sign in with any Google account.
1. After install, the welcome page opens. Click "Sign in with Google without an agent" and sign in.
2. Hover over the sample picture and press Alt+C (Option+Shift+C on macOS). A message says "Copied image".
3. Paste into any app that takes pictures.
4. Open https://tasteref.henrikkvamme.no/vault to see the saved reference.
On another site, hover over any image and use the same shortcut. Connecting an AI agent and Cosmos is optional.
```
