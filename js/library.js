// «Мои файлы»: хранит открытые модели в IndexedDB на устройстве. Без лимитов по количеству.

const DB = 'orbita3d';
const STORE = 'files';

function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const s = r.result.createObjectStore(STORE, { keyPath: 'id' });
      s.createIndex('added', 'added');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode);
    const s = t.objectStore(STORE);
    const out = fn(s);
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
  });
}

/** Сохраняет набор файлов (главный + текстуры) как одну запись. */
export async function saveEntry({ name, kind, files, thumb }) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const size = files.reduce((s, f) => s + f.size, 0);
  // Храним как Blob с именем — File не везде сериализуется одинаково.
  const stored = files.map((f) => ({ name: f.name, type: f.type, blob: f }));
  await tx('readwrite', (s) => s.put({ id, name, kind, size, files: stored, thumb, fav: false, added: Date.now(), opened: Date.now() }));
  return id;
}

export async function listEntries() {
  const all = await tx('readonly', (s) => s.getAll());
  return (all || []).sort((a, b) => (b.fav - a.fav) || (b.opened - a.opened));
}

export async function getEntry(id) {
  return tx('readonly', (s) => s.get(id));
}

export async function updateEntry(id, patch) {
  const e = await getEntry(id);
  if (!e) return;
  Object.assign(e, patch);
  await tx('readwrite', (s) => s.put(e));
}

export async function deleteEntry(id) {
  await tx('readwrite', (s) => s.delete(id));
}

export function entryFiles(e) {
  return e.files.map((f) => new File([f.blob], f.name, { type: f.type }));
}

export async function storageInfo() {
  if (!navigator.storage?.estimate) return null;
  const { usage, quota } = await navigator.storage.estimate();
  return { usage, quota };
}

export async function requestPersist() {
  try { return await navigator.storage?.persist?.(); } catch { return false; }
}

export function formatBytes(b) {
  if (b < 1024) return `${b} Б`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)} КБ`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} МБ`;
  return `${(b / 1024 ** 3).toFixed(2)} ГБ`;
}
