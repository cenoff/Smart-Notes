import { requestUrl } from "obsidian";

/**
 * Model files live in IndexedDB rather than the vault: they are tens of megabytes and the vault
 * (iCloud today) would otherwise push them to every device.
 */
const DB_NAME = "smart-ink-models";
const STORE = "blobs";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export const getCached = (key: string): Promise<ArrayBuffer | undefined> => tx("readonly", (s) => s.get(key));
export const putCached = (key: string, data: ArrayBuffer): Promise<IDBValidKey> => tx("readwrite", (s) => s.put(data, key));
export const clearCached = (): Promise<undefined> => tx("readwrite", (s) => s.clear());

type Write = (line: string) => void;

/** Cached download. `fetch` streams (so progress can be logged); `requestUrl` is the fallback. */
export async function download(key: string, url: string, log: Write): Promise<ArrayBuffer> {
  const hit = await getCached(key);
  if (hit) {
    log(`model cache hit: ${key} (${(hit.byteLength / 1048576).toFixed(1)} MB)`);
    return hit;
  }
  log(`downloading ${key} …`);
  const t0 = performance.now();
  let buf: ArrayBuffer;
  try {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let got = 0;
    let nextMark = 0.25;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (total && got / total >= nextMark) {
        log(`  ${key}: ${Math.round((got / total) * 100)}%`);
        nextMark += 0.25;
      }
    }
    const merged = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) {
      merged.set(c, o);
      o += c.length;
    }
    buf = merged.buffer;
  } catch (err) {
    log(`  fetch failed (${String(err)}), trying requestUrl`);
    buf = (await requestUrl({ url })).arrayBuffer;
  }
  try {
    await putCached(key, buf);
  } catch (err) {
    log(`  cache write failed for ${key} (${String(err)}); using the download this once`);
  }
  log(`downloaded ${key}: ${(buf.byteLength / 1048576).toFixed(1)} MB in ${Math.round(performance.now() - t0)} ms`);
  return buf;
}
