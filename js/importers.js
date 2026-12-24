/**
 * File importer supporting standard images (JPG/PNG/WebP), iPhone HEIC/HEIF
 * (native decoding first for Safari/iOS/macOS offline support, with heic2any
 * CDN fallback for Chrome/Firefox/Edge/Android), and multi-page PDF documents.
 */

const scriptCache = new Map();

function loadScript(src) {
  if (scriptCache.has(src)) return scriptCache.get(src);
  const p = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing && existing.dataset.loaded === '1') return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.crossOrigin = 'anonymous';
    s.onload = () => {
      s.dataset.loaded = '1';
      resolve();
    };
    s.onerror = () => {
      scriptCache.delete(src);
      s.remove();
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(s);
  });
  scriptCache.set(src, p);
  return p;
}

async function loadScriptWithFallback(urls) {
  let lastErr = null;
  for (const url of urls) {
    try {
      await loadScript(url);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to load converter library.');
}

/**
 * Detect HEIC/HEIF by extension, MIME type, or ISO BMFF magic bytes ("ftyp" + brand).
 */
async function isHeicFile(file) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type.includes('heic') || type.includes('heif') || name.endsWith('.heic') || name.endsWith('.heif')) {
    return true;
  }
  if (file.size >= 12) {
    try {
      const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      const box = String.fromCharCode(header[4], header[5], header[6], header[7]);
      if (box === 'ftyp') {
        const brand = String.fromCharCode(header[8], header[9], header[10], header[11]).toLowerCase();
        if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heis', 'hevm'].includes(brand)) {
          return true;
        }
      }
    } catch {
      // Ignore read errors and fall through
    }
  }
  return false;
}

/**
 * Try decoding HEIC/HEIF natively (succeeds offline on Safari / iOS / macOS).
 */
async function tryNativeImageToJpeg(file) {
  let source = null;
  let w = 0;
  let h = 0;
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      source = bmp;
      w = bmp.width;
      h = bmp.height;
    } else {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        source = img;
        w = img.naturalWidth;
        h = img.naturalHeight;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    if (!w || !h) return null;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, w, h);
    if (typeof source.close === 'function') source.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    return blob || null;
  } catch {
    if (source && typeof source.close === 'function') source.close();
    return null;
  }
}

async function importPdfAsBlobs(file, onProgress) {
  onProgress?.(`PDF: ${file.name}`);
  await loadScriptWithFallback([
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js'
  ]);
  const pdfjs = window.pdfjsLib;
  if (!pdfjs) throw new Error('PDF reader unavailable offline.');
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: arrayBuffer }).promise;
  const blobs = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    onProgress?.(`PDF ${p}/${pdf.numPages}: ${file.name}`);
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 2.0 });
    const canvas = document.createElement('canvas');
    canvas.width = vp.width;
    canvas.height = vp.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (blob) blobs.push({ blob, isAlreadyFlat: true });
  }
  return blobs;
}

async function importHeicAsBlob(file, onProgress) {
  // 1. Try native decoding first (fast & offline on iPhone/iPad/Mac Safari)
  const nativeBlob = await tryNativeImageToJpeg(file);
  if (nativeBlob) {
    return { blob: nativeBlob, isAlreadyFlat: false };
  }

  // Normalize to a clean Blob so decoders don't trip on odd MIME metadata
  const cleanBlob = new Blob([await file.arrayBuffer()], { type: 'image/heic' });
  const errors = [];

  // 2. Prefer modern `heic-to` (latest libheif, supports iOS 17/18/19 HEIC files)
  onProgress?.(`HEIC → JPG: ${file.name}`);
  try {
    await loadScriptWithFallback([
      'https://cdn.jsdelivr.net/npm/heic-to@1.6.7/dist/iife/heic-to.js',
      'https://unpkg.com/heic-to@1.6.7/dist/iife/heic-to.js'
    ]);
    const converter = window.HeicTo?.heicTo || window.heicTo;
    if (typeof converter === 'function') {
      const converted = await converter({
        blob: cleanBlob,
        type: 'image/jpeg',
        quality: 0.92
      });
      if (converted) return { blob: converted, isAlreadyFlat: false };
    } else {
      errors.push('heic-to global not found');
    }
  } catch (err) {
    console.warn('heic-to decode failed, trying heic2any fallback:', err);
    errors.push(`heic-to: ${err?.message || err}`);
  }

  // 3. Secondary fallback: heic2any@0.0.4
  try {
    await loadScriptWithFallback([
      'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js',
      'https://unpkg.com/heic2any@0.0.4/dist/heic2any.min.js'
    ]);
    if (window.heic2any) {
      const converted = await window.heic2any({
        blob: cleanBlob,
        toType: 'image/jpeg',
        quality: 0.92
      });
      const out = Array.isArray(converted) ? converted[0] : converted;
      if (out) return { blob: out, isAlreadyFlat: false };
    } else {
      errors.push('heic2any global not found');
    }
  } catch (err) {
    console.warn('heic2any fallback failed:', err);
    errors.push(`heic2any: ${err?.message || err}`);
  }

  throw new Error(
    `Không giải mã được HEIC (${errors.join(' | ')}). Bạn hãy thử mở bằng Safari hoặc chuyển sang JPG.`
  );
}

/**
 * Takes a FileList or Array<File> and returns Array<{ blob: Blob, isAlreadyFlat: boolean }>.
 */
export async function importFilesToBlobs(fileList, onError = () => {}, onProgress = () => {}) {
  const results = [];
  for (const file of Array.from(fileList)) {
    const name = (file.name || '').toLowerCase();
    const type = (file.type || '').toLowerCase();
    try {
      if (type === 'application/pdf' || name.endsWith('.pdf')) {
        const pdfBlobs = await importPdfAsBlobs(file, onProgress);
        results.push(...pdfBlobs);
      } else if (await isHeicFile(file)) {
        results.push(await importHeicAsBlob(file, onProgress));
      } else if (type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(name)) {
        results.push({ blob: file, isAlreadyFlat: false });
      }
    } catch (err) {
      console.error('Import failed for', file.name, err);
      onError(file.name, err);
    }
  }
  return results;
}
