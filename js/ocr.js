/**
 * Lazy-loaded OCR using Tesseract.js (English + Vietnamese).
 * Loaded only when the user invokes "Copy the text" or "Searchable text" PDF export.
 */

let tesseractPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (window.Tesseract) return resolve(window.Tesseract);
      existing.addEventListener('load', () => resolve(window.Tesseract));
      existing.addEventListener('error', reject);
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.crossOrigin = 'anonymous';
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => reject(new Error('Could not load OCR engine. Check your internet connection.'));
    document.head.appendChild(s);
  });
}

async function getTesseract() {
  if (window.Tesseract) return window.Tesseract;
  if (!tesseractPromise) {
    tesseractPromise = loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js');
  }
  return tesseractPromise;
}

export async function recognizeTextFromCanvas(canvas, { lang = 'eng+vie', onProgress = () => {} } = {}) {
  const Tesseract = await getTesseract();
  const worker = await Tesseract.createWorker(lang, 1, {
    logger: (m) => {
      if (typeof m.progress === 'number') {
        onProgress(m.progress, m.status || '');
      }
    }
  });
  try {
    const { data } = await worker.recognize(canvas);
    return (data.text || '').trim();
  } finally {
    await worker.terminate();
  }
}
