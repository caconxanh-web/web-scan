/**
 * File importer supporting standard images (JPG/PNG/WebP), HEIC (via lazy heic2any),
 * and multi-page PDF documents (via lazy pdf.js).
 */

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.crossOrigin = 'anonymous';
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

async function importPdfAsBlobs(file) {
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js');
  const pdfjs = window.pdfjsLib;
  if (!pdfjs) throw new Error('PDF reader unavailable offline.');
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: arrayBuffer }).promise;
  const blobs = [];

  for (let p = 1; p <= pdf.numPages; p++) {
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

async function importHeicAsBlob(file) {
  await loadScript('https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js');
  if (!window.heic2any) throw new Error('HEIC converter unavailable offline.');
  const converted = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
  const out = Array.isArray(converted) ? converted[0] : converted;
  return { blob: out, isAlreadyFlat: false };
}

/**
 * Takes a FileList or Array<File> and returns Array<{ blob: Blob, isAlreadyFlat: boolean }>.
 */
export async function importFilesToBlobs(fileList, onError = () => {}) {
  const results = [];
  for (const file of Array.from(fileList)) {
    const name = (file.name || '').toLowerCase();
    const type = (file.type || '').toLowerCase();
    try {
      if (type === 'application/pdf' || name.endsWith('.pdf')) {
        const pdfBlobs = await importPdfAsBlobs(file);
        results.push(...pdfBlobs);
      } else if (type.includes('heic') || type.includes('heif') || name.endsWith('.heic') || name.endsWith('.heif')) {
        results.push(await importHeicAsBlob(file));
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
