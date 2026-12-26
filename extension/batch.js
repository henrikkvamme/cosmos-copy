// The references of the last copy: the popup shows them, and an add makes a new picture from them.
// The list is in session storage, which ends with the browser. The pictures are too large for it, so
// they are in IndexedDB. A picture from a private window must not go to the disk: it stays in
// session storage, and an add starts again when it does not fit there.
import { dataUrl } from "./picture.js";

const open = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open("tasteref", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("parts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function parts(mode, run) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("parts", mode);
      const request = run(transaction.objectStore("parts"));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

const memoryKey = (part) => `part:${part}`;

/** The items of the last copy: [{ part, key, kind, label, pageUrl, thumb, incognito }]. */
export async function batchItems() {
  return (await chrome.storage.session.get("batch")).batch?.items ?? [];
}

/** The picture of an item, or null when it is gone. */
export async function pictureOf(item) {
  if (item.incognito) {
    const stored = (await chrome.storage.session.get(memoryKey(item.part)))[memoryKey(item.part)];
    return stored ? (await fetch(stored)).blob() : null;
  }
  return (await parts("readonly", (store) => store.get(item.part)).catch(() => null)) ?? null;
}

/** Stores the items. `added` is { item, blob } of a new one. Pictures that no item uses are removed. */
export async function saveBatch(items, added) {
  if (added?.item.incognito) {
    await chrome.storage.session.set({ [memoryKey(added.item.part)]: await dataUrl(added.blob) }).catch(() => {});
  } else if (added) {
    await parts("readwrite", (store) => store.put(added.blob, added.item.part));
  }
  await chrome.storage.session.set({ batch: { items } });
  const used = new Set(items.map((item) => item.part));
  const kept = await parts("readonly", (store) => store.getAllKeys());
  await parts("readwrite", (store) => void kept.filter((part) => !used.has(part)).forEach((part) => store.delete(part)));
  const inMemory = Object.keys(await chrome.storage.session.get(null)).filter((key) => key.startsWith("part:") && !used.has(key.slice(5)));
  if (inMemory.length) await chrome.storage.session.remove(inMemory);
}

/** Changes one item, for example when its save to the vault has ended. */
export async function updateItem(part, patch) {
  const items = await batchItems();
  if (items.some((item) => item.part === part)) {
    await chrome.storage.session.set({ batch: { items: items.map((item) => (item.part === part ? { ...item, ...patch } : item)) } });
  }
}
