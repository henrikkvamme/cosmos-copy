# TasteRef

`README.md` says what each part does: the browser extension (`extension/`), the native helper
(`host/`) and the MCP server with the landing page (`server/`).

- Never commit `key.pem` or a device key.
- Server checks: `npm run typecheck` and `npm run smoke` in `server/`.
- Deploy: a push to `main` deploys the server. With build path `/server`, the Docker context path is
  `server`.
- The root URL answers plain text unless the request accepts HTML. Check the landing page with
  `curl -H 'Accept: text/html'`.
- cosmos.so answers 403 to the default curl user agent. The extension writes through its GraphQL
  persisted queries, with the browser's own session.
- Media inside `data-tasteref="demo"` is not copied. The extension sends the page a
  `tasteref:shortcut` event instead, which the landing films use.
- After a change in `extension/`, run `scripts/extension-test/run.mjs` (the command is in `README.md`).
- Test the extension on the real Cosmos over raw CDP in a desktop browser. Target the worker `<extension id>/background.js`
  and keep one Cosmos tab open.
