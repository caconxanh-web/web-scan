/**
 * Pure-JS PDF 1.4 writer with zero dependencies.
 * Embeds JPEG images directly using DCTDecode (fast, compact, works offline).
 * Supports page sizes ('same', 'a4', 'letter') and optional invisible text layer.
 */

function escapePdfAscii(str) {
  // Replace non-ASCII chars for Helvetica base-14 safety while keeping readable ASCII words
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function concatUint8(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * pages: Array<{ jpegBytes: Uint8Array, width: number, height: number, text?: string }>
 * options: { pageSize: 'same' | 'a4' | 'letter' }
 */
export function buildPdf(pages, { pageSize = 'same' } = {}) {
  const enc = new TextEncoder();
  const chunks = [];
  const offsets = [0]; // index 0 unused
  let pos = 0;

  const pushStr = (s) => {
    const b = enc.encode(s);
    chunks.push(b);
    pos += b.length;
  };
  const pushBytes = (b) => {
    chunks.push(b);
    pos += b.length;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const n = pages.length;
  // Object IDs:
  // 1: Catalog
  // 2: Pages
  // 3: Font (Helvetica)
  // Per page i (0..n-1): imgId, contentId, pageId
  const catalogId = 1;
  const pagesId = 2;
  const fontId = 3;
  const pageIds = [];
  const objects = [];

  for (let i = 0; i < n; i++) {
    const base = 4 + i * 3;
    const imgId = base;
    const contentId = base + 1;
    const pageId = base + 2;
    pageIds.push(pageId);

    const p = pages[i];
    let pw, ph;
    if (pageSize === 'a4') {
      const landscape = p.width > p.height;
      pw = landscape ? 841.89 : 595.28;
      ph = landscape ? 595.28 : 841.89;
    } else if (pageSize === 'letter') {
      const landscape = p.width > p.height;
      pw = landscape ? 792 : 612;
      ph = landscape ? 612 : 792;
    } else {
      // Scale longest side roughly to A4 points (~842pt)
      const scale = 842 / Math.max(p.width, p.height);
      pw = +(p.width * scale).toFixed(2);
      ph = +(p.height * scale).toFixed(2);
    }

    // Fit image centered inside page box
    const margin = pageSize === 'same' ? 0 : 12;
    const availW = pw - margin * 2;
    const availH = ph - margin * 2;
    const fit = Math.min(availW / p.width, availH / p.height);
    const dw = +(p.width * fit).toFixed(2);
    const dh = +(p.height * fit).toFixed(2);
    const dx = +((pw - dw) / 2).toFixed(2);
    const dy = +((ph - dh) / 2).toFixed(2);

    let stream = `q\n${dw} 0 0 ${dh} ${dx} ${dy} cm\n/Im0 Do\nQ\n`;
    if (p.text && p.text.trim()) {
      const lines = p.text.split(/\r?\n/).slice(0, 120);
      const step = Math.max(9, Math.min(14, (dh - 20) / Math.max(lines.length, 1)));
      stream += 'BT\n3 Tr\n/F1 10 Tf\n';
      let y = ph - 20;
      for (const line of lines) {
        if (y < 10) break;
        const clean = escapePdfAscii(line).trim();
        if (clean) {
          stream += `1 0 0 1 18 ${y.toFixed(1)} Tm (${clean}) Tj\n`;
        }
        y -= step;
      }
      stream += 'ET\n';
    }
    const streamBytes = enc.encode(stream);

    objects.push({
      id: imgId,
      write: () => {
        pushStr(
          `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`
        );
        pushBytes(p.jpegBytes);
        pushStr('\nendstream\nendobj\n');
      }
    });

    objects.push({
      id: contentId,
      write: () => {
        pushStr(`${contentId} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`);
        pushBytes(streamBytes);
        pushStr('\nendstream\nendobj\n');
      }
    });

    objects.push({
      id: pageId,
      write: () => {
        pushStr(
          `${pageId} 0 obj\n<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${imgId} 0 R >> /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
        );
      }
    });
  }

  // Write object 1: Catalog
  offsets[catalogId] = pos;
  pushStr(`${catalogId} 0 obj\n<< /Type /Catalog /Pages ${pagesId} 0 R >>\nendobj\n`);

  // Write object 2: Pages
  offsets[pagesId] = pos;
  pushStr(`${pagesId} 0 obj\n<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>\nendobj\n`);

  // Write object 3: Font
  offsets[fontId] = pos;
  pushStr(`${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);

  // Write page objects
  for (const obj of objects) {
    offsets[obj.id] = pos;
    obj.write();
  }

  // Xref table
  const xrefStart = pos;
  const totalObjs = 3 + objects.length + 1;
  pushStr(`xref\n0 ${totalObjs}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < totalObjs; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${totalObjs} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);

  return new Blob([concatUint8(chunks)], { type: 'application/pdf' });
}
