# The setup prompt

The welcome page copies the text in the block below. The person pastes it into Claude Code or Codex
before they are signed in: the login opens our page, and one click there does the rest.

```text
Set up TasteRef, my design references, as an MCP server. Run all commands yourself. I only click in the browser that opens.

1. Add the server and sign in. Give the login 5 minutes, and wait for it. If "tasteref" exists, remove it first.
   Claude Code:
   claude mcp add --transport http --scope user tasteref https://tasteref.henrikkvamme.no/mcp
   Then the login. It needs a terminal, which "script" gives it:
   macOS: script -q /dev/null claude mcp login tasteref
   Linux: script -qec "claude mcp login tasteref" /dev/null
   Codex, outside the sandbox (this also starts the login):
   codex mcp add tasteref --url https://tasteref.henrikkvamme.no/mcp
2. Check with "claude mcp list" or "codex mcp list" that tasteref is connected or signed in.
3. Codex only: add this line to ~/.codex/AGENTS.md:
   Before you design a page or UI, call `contact_sheet` of the `tasteref` MCP server with source `history`. When I paste a picture for it, call it with source `copied` first, and record the ones I pasted with `note_references`, before you answer.
4. Do not ask me to restart. Pictures paste into this chat now, and the tasteref tools load the next time you start. Until then, use a pasted picture as it is. End with this one line: Hover a picture, press Option+Shift+C (Alt+C on Windows and Linux), paste it here.
```

## Why it is like this

Tested on 2026-12-26 on Linux with Claude Code 2.1.358 and Codex 0.180.0, against a throwaway MCP
server with OAuth and a fake model.

- `codex mcp add --url` finds the OAuth support and starts the login itself.
- `claude mcp login` stops with "this isn't an interactive terminal" in the shell of an agent. With
  `script` it opens the browser and waits. The macOS form of `script` is not tested.
- A running session of Claude Code (headless and interactive) and of `codex exec` did not get the new
  tools. The prompt does not ask for a restart: the first paste is a picture and needs no tools. The
  tools are there in the next session.
- Codex does not give the agent the instructions of the server, so it needs the line in step 3.
