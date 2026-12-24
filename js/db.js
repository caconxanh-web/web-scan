const DB_NAME = 'web_doc_scanner_db';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('scans')) {
        db.createObjectStore('scans', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pages')) {
        const store = db.createObjectStore('pages', { keyPath: 'id' });
        store.createIndex('scanId', 'scanId', { unique: false });
      }
      if (!db.objectStoreNames.contains('signatures')) {
        db.createObjectStore('signatures', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllScans() {
  const db = await openDB();
  const tx = db.transaction('scans', 'readonly');
  const rows = await reqPromise(tx.objectStore('scans').getAll());
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getScan(id) {
  const db = await openDB();
  const tx = db.transaction('scans', 'readonly');
  return reqPromise(tx.objectStore('scans').get(id));
}

export async function putScan(scan) {
  const db = await openDB();
  const tx = db.transaction('scans', 'readwrite');
  tx.objectStore('scans').put(scan);
  await txDone(tx);
  return scan;
}

export async function deleteScan(scanId) {
  const db = await openDB();
  const pages = await getPagesByScan(scanId);
  const tx = db.transaction(['scans', 'pages'], 'readwrite');
  tx.objectStore('scans').delete(scanId);
  const ps = tx.objectStore('pages');
  for (const p of pages) ps.delete(p.id);
  await txDone(tx);
}

export async function getPagesByScan(scanId) {
  const db = await openDB();
  const tx = db.transaction('pages', 'readonly');
  const idx = tx.objectStore('pages').index('scanId');
  const rows = await reqPromise(idx.getAll(scanId));
  return rows.sort((a, b) => a.order - b.order);
}

export async function getPage(id) {
  const db = await openDB();
  const tx = db.transaction('pages', 'readonly');
  return reqPromise(tx.objectStore('pages').get(id));
}

export async function putPage(page) {
  const db = await openDB();
  const tx = db.transaction('pages', 'readwrite');
  tx.objectStore('pages').put(page);
  await txDone(tx);
  return page;
}

export async function putPages(pages) {
  const db = await openDB();
  const tx = db.transaction('pages', 'readwrite');
  const store = tx.objectStore('pages');
  for (const p of pages) store.put(p);
  await txDone(tx);
}

export async function deletePage(id) {
  const db = await openDB();
  const tx = db.transaction('pages', 'readwrite');
  tx.objectStore('pages').delete(id);
  await txDone(tx);
}

export async function getSignatures() {
  const db = await openDB();
  const tx = db.transaction('signatures', 'readonly');
  const rows = await reqPromise(tx.objectStore('signatures').getAll());
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function putSignature(sig) {
  const db = await openDB();
  const tx = db.transaction('signatures', 'readwrite');
  tx.objectStore('signatures').put(sig);
  await txDone(tx);
  return sig;
}

export async function clearAllData() {
  const db = await openDB();
  const tx = db.transaction(['scans', 'pages', 'signatures'], 'readwrite');
  tx.objectStore('scans').clear();
  tx.objectStore('pages').clear();
  tx.objectStore('signatures').clear();
  await txDone(tx);
}
