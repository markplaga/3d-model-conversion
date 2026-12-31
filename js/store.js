// Asset library in IndexedDB. Nothing leaves the browser.
let db;
const open = () => db ??= new Promise((ok, no) => {
  const r = indexedDB.open('markplaga-3d-model-conversion', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('assets', { keyPath: 'id' }); r.result.createObjectStore('versions', { keyPath: 'id' }).createIndex('asset', 'asset'); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function run(stores, mode, f) {
  const d = await open();
  return new Promise((ok, no) => { const t = d.transaction(stores, mode); let out; const q = f(...stores.map(s => t.objectStore(s))); if (q) q.onsuccess = () => { out = q.result; }; t.oncomplete = () => ok(out); t.onerror = t.onabort = () => no(t.error); });
}
export const listAssets = async () => (await run(['assets'], 'readonly', a => a.getAll())).sort((a, b) => b.updated - a.updated);
export const getAsset = id => run(['assets'], 'readonly', a => a.get(id));
export const putAsset = x => run(['assets'], 'readwrite', a => { a.put(x); });
export const listVersions = async id => (await run(['versions'], 'readonly', v => v.index('asset').getAll(id))).sort((a, b) => b.time - a.time);
export const getVersion = id => run(['versions'], 'readonly', v => v.get(id));
const KEEP = 12;
export async function addVersion(asset, version) {
  const old = (await listVersions(asset.id)).slice(KEEP - 1);
  await run(['assets', 'versions'], 'readwrite', (a, v) => { old.forEach(o => v.delete(o.id)); v.put(version); a.put(asset); });
}
export async function deleteAsset(id) {
  const vs = await listVersions(id);
  await run(['assets', 'versions'], 'readwrite', (a, v) => { a.delete(id); vs.forEach(x => v.delete(x.id)); });
}
