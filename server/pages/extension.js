// Our signed-in pages and the TasteRef browser extension.
//
// A page of this origin can send messages to the extension ("externally_connectable"). A connect gives
// the extension a one-time code, and the extension uses it with a key that no page ever sees.
//
//   window.TasteRefExtension.status()         the state of the extension, undefined when none answers
//   window.TasteRefExtension.connect(email)   connects a browser that is not connected. Never throws.
//       -> {state: "none"}                    no extension answers
//          {state: "connected", device}       connected, now or before
//          {state: "other", email}            connected to the vault of another account. Nothing changed.
//          {state: "failed", error, code}
//       connect(email, {move: true}) also moves a browser of another account to this one.
(() => {
  /** The ids of the extension: from the Chrome Web Store, and loaded unpacked. Keep equal to welcome.js. */
  const IDS = ["eledonkjkggoioohjinafjplenedpich", "gdkbjkepnfmnonhgfjmklmmnboiamdad"];
  const STATUS_MS = 1500;
  const CONNECT_MS = 10_000;

  /** Undefined when this extension is not there or does not answer in time. */
  function send(id, message, ms) {
    return new Promise((resolve) => {
      const runtime = globalThis.chrome?.runtime;
      if (!runtime?.sendMessage) return resolve(undefined);
      const timer = setTimeout(resolve, ms);
      const done = (answer) => {
        void runtime.lastError; // Reading it keeps "no such extension" out of the console.
        clearTimeout(timer);
        resolve(answer);
      };
      try {
        runtime.sendMessage(id, message, done);
      } catch {
        done();
      }
    });
  }

  async function find() {
    const answers = await Promise.all(IDS.map(async (id) => ({ id, status: await send(id, { type: "status" }, STATUS_MS) })));
    return answers.find(({ status }) => status?.ok);
  }

  async function connect(email, { move = false } = {}) {
    try {
      const found = await find();
      if (!found) return { state: "none" };
      const { connected, device } = found.status;
      if (connected && device?.email === email) return { state: "connected", device };
      if (connected && device?.email && !move) return { state: "other", email: device.email };
      const res = await fetch("/account/api/device-code", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) return { state: "failed", error: "The server gave no code. Reload the page to try again." };
      const { code } = await res.json();
      const answer = await send(found.id, { type: "connect", code }, CONNECT_MS);
      if (answer?.ok) return { state: "connected", device: answer.device };
      return { state: "failed", error: answer?.error ?? "The extension did not answer. Reload the page to try again.", code: answer?.code };
    } catch {
      return { state: "failed", error: "The server did not answer. Reload the page to try again." };
    }
  }

  globalThis.TasteRefExtension = { status: async () => (await find())?.status, connect };
})();
