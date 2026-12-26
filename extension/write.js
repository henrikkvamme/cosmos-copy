// The clipboard write in a page of the extension: the frame and the popup use it.
export async function write(data, text) {
  const types = { "image/png": await (await fetch(data)).blob() };
  if (text) types["text/plain"] = new Blob([text], { type: "text/plain" });
  await navigator.clipboard.write([new ClipboardItem(types)]);
}

/** Does the write that waits in the worker. Returns false when there is none. */
export async function writeJob(token) {
  const job = await chrome.runtime.sendMessage({ type: "clip:get", token }).catch(() => null);
  if (!job) return false;
  const result = await write(job.data, job.text).then(
    () => "ok",
    (err) => String(err?.message ?? err),
  );
  await chrome.runtime.sendMessage({ type: "clip:done", token, result }).catch(() => {});
  return true;
}
