/**
 * Pure-JS client-side document image processing:
 * - Automatic paper 4-corner detection
 * - Perspective homography warp
 * - Adaptive shadow removal & document filters
 * - Rotation, blur variance check, frame stability check
 * - Two-up A4 page composition (e.g. front & back of ID card)
 */

export const FILTER_LIST = [
  { id: 'document', label: 'Document' },
  { id: 'original', label: 'Original' },
  { id: 'vivid', label: 'Vivid' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'bw', label: 'Black & white' },
  { id: 'whiteboard', label: 'Whiteboard' },
  { id: 'photo', label: 'Photo' }
];

export function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.88) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export function fullQuad() {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 }
  ];
}

/**
 * Downscale a source (Image | Video | Canvas) into a small working canvas.
 */
function sampleToCanvas(source, maxDim = 240) {
  const sw = source.videoWidth || source.naturalWidth || source.width;
  const sh = source.videoHeight || source.naturalHeight || source.height;
  if (!sw || !sh) return null;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.max(16, Math.round(sw * scale));
  const h = Math.max(16, Math.round(sh * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  return { canvas: c, ctx, w, h };
}

/**
 * Compute grayscale luminance array.
 */
function toGray(imageData) {
  const d = imageData.data;
  const n = imageData.width * imageData.height;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    gray[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  }
  return gray;
}

/**
 * Compute Otsu's optimal global threshold for a Float32Array signal (0..255).
 */
function otsuThreshold(values) {
  const hist = new Uint32Array(256);
  const n = values.length;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, Math.min(255, Math.round(values[i])));
    hist[v]++;
  }
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumBg = 0;
  let wBg = 0;
  let maxVar = -1;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wBg += hist[t];
    if (wBg === 0) continue;
    const wFg = n - wBg;
    if (wFg === 0) break;
    sumBg += t * hist[t];
    const mBg = sumBg / wBg;
    const mFg = (sumAll - sumBg) / wFg;
    const variance = wBg * wFg * (mBg - mFg) * (mBg - mFg);
    if (variance > maxVar) {
      maxVar = variance;
      bestT = t;
    }
  }
  return bestT;
}

/**
 * Validate that a normalized quad is convex and has sane interior angles (45..135 deg).
 */
function isSaneQuad(quad) {
  if (!quad || quad.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) % 4];
    const cur = quad[i];
    const next = quad[(i + 1) % 4];
    const ax = prev.x - cur.x, ay = prev.y - cur.y;
    const bx = next.x - cur.x, by = next.y - cur.y;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 0.08 || lb < 0.08) return false;
    const cross = ax * by - ay * bx;
    const curSign = cross >= 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (curSign !== sign) return false;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    const deg = (Math.acos(cos) * 180) / Math.PI;
    if (deg < 45 || deg > 135) return false;
  }
  return true;
}

/**
 * Measure average image gradient strength along the 4 edges of a candidate quad.
 * Higher score means the quad lines truly snap onto sharp paper-to-desk boundaries.
 */
function scoreQuadEdges(gradMag, w, h, quad) {
  let sum = 0;
  let count = 0;
  const steps = 20;
  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    for (let s = 2; s < steps - 1; s++) {
      const t = s / steps;
      const x = Math.round((a.x + (b.x - a.x) * t) * (w - 1));
      const y = Math.round((a.y + (b.y - a.y) * t) * (h - 1));
      if (x >= 1 && x < w - 1 && y >= 1 && y < h - 1) {
        sum += gradMag[y * w + x];
        count++;
      }
    }
  }
  return count ? sum / count : 0;
}

/**
 * Detect 4 solid black square corner fiducial markers (standard Vietnamese OMR
 * answer sheet "PHIẾU TRẢ LỜI TRẮC NGHIỆM"). Preserves a small outward padding
 * so all 4 black corner squares remain fully visible in the straightened scan
 * (required by grading software such as TNMaker, ZipGrade, Azota).
 */
export function findFiducialMarkersQuad(source) {
  const sample = sampleToCanvas(source, 360);
  if (!sample) return null;
  const { ctx, w, h } = sample;
  const gray = toGray(ctx.getImageData(0, 0, w, h));
  const n = w * h;

  // Estimate dark ink threshold adaptively
  const sorted = Array.from(gray).sort((a, b) => a - b);
  const p05 = sorted[Math.floor(n * 0.05)] || 30;
  const p50 = sorted[Math.floor(n * 0.5)] || 180;
  if (p50 - p05 < 55) return null;
  // Try 2 adaptive dark thresholds so shadowed or slightly bright photos still lock all 4 squares
  const thresholds = [
    Math.min(120, p05 + (p50 - p05) * 0.34),
    Math.min(140, p05 + (p50 - p05) * 0.46)
  ];

  for (const darkT of thresholds) {
    const res = findFiducialFromThreshold(gray, w, h, n, darkT);
    if (res) return res;
  }
  return null;
}

function findFiducialFromThreshold(gray, w, h, n, darkT) {
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (gray[i] <= darkT) mask[i] = 1;
  }

  // BFS connected components for solid square black markers
  const visited = new Uint8Array(n);
  const stack = [];
  const minArea = Math.max(16, Math.round(n * 0.00028));
  const maxArea = Math.round(n * 0.025);
  const markers = [];

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const start = y * w + x;
      if (!mask[start] || visited[start]) continue;
      let count = 0;
      let sumX = 0, sumY = 0;
      let minX = x, maxX = x, minY = y, maxY = y;
      stack.push(start);
      visited[start] = 1;

      while (stack.length) {
        const cur = stack.pop();
        count++;
        const cx = cur % w;
        const cy = (cur / w) | 0;
        sumX += cx;
        sumY += cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const nbs = [cur - 1, cur + 1, cur - w, cur + w];
        if (cx > 0 && mask[nbs[0]] && !visited[nbs[0]]) { visited[nbs[0]] = 1; stack.push(nbs[0]); }
        if (cx < w - 1 && mask[nbs[1]] && !visited[nbs[1]]) { visited[nbs[1]] = 1; stack.push(nbs[1]); }
        if (cy > 0 && mask[nbs[2]] && !visited[nbs[2]]) { visited[nbs[2]] = 1; stack.push(nbs[2]); }
        if (cy < h - 1 && mask[nbs[3]] && !visited[nbs[3]]) { visited[nbs[3]] = 1; stack.push(nbs[3]); }
      }

      if (count < minArea || count > maxArea) continue;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const aspect = bw / Math.max(1, bh);
      // Allow slight tilt/perspective foreshortening on phone photos
      if (aspect < 0.5 || aspect > 1.95) continue;
      const solidity = count / (bw * bh);
      if (solidity < 0.56) continue;

      markers.push({
        cx: (sumX / count) / w,
        cy: (sumY / count) / h,
        area: count,
        bw: bw / w,
        bh: bh / h
      });
    }
  }

  if (markers.length < 4) return null;

  // Pick the outermost large solid square in each of the 4 quadrants
  const pickCorner = (fnX, fnY) => {
    const cands = markers.filter((m) => fnX(m.cx) && fnY(m.cy));
    if (!cands.length) return null;
    cands.sort((a, b) => {
      const distA = Math.hypot(a.cx - 0.5, a.cy - 0.5);
      const distB = Math.hypot(b.cx - 0.5, b.cy - 0.5);
      const scoreA = distA * 1.45 + Math.sqrt(a.area) * 0.024;
      const scoreB = distB * 1.45 + Math.sqrt(b.area) * 0.024;
      return scoreB - scoreA;
    });
    return cands[0];
  };

  const tl = pickCorner((x) => x < 0.45, (y) => y < 0.45);
  const tr = pickCorner((x) => x > 0.55, (y) => y < 0.45);
  const br = pickCorner((x) => x > 0.55, (y) => y > 0.55);
  const bl = pickCorner((x) => x < 0.45, (y) => y > 0.55);
  if (!tl || !tr || !br || !bl) return null;

  // Ensure the 4 chosen corner markers belong to the same printed fiducial set
  const areas = [tl.area, tr.area, br.area, bl.area].sort((a, b) => a - b);
  if (areas[3] / Math.max(1, areas[0]) > 3.8) return null;

  // Bilinear edge-vector extrapolation: adds an IDENTICAL uniform margin around
  // the 4 sub-pixel centroids in true sheet space (zero shear, zero trapezoid skew!).
  const vTop = { x: tr.cx - tl.cx, y: tr.cy - tl.cy };
  const vBot = { x: br.cx - bl.cx, y: br.cy - bl.cy };
  const vLeft = { x: bl.cx - tl.cx, y: bl.cy - tl.cy };
  const vRight = { x: br.cx - tr.cx, y: br.cy - tr.cy };
  const len = (v) => Math.max(0.1, Math.hypot(v.x, v.y));
  const avgMarkerW = (tl.bw + tr.bw + br.bw + bl.bw) * 0.25;
  const avgMarkerH = (tl.bh + tr.bh + br.bh + bl.bh) * 0.25;
  const m = Math.max(avgMarkerW, avgMarkerH) * 1.15;

  const mxTop = m / len(vTop);
  const mxBot = m / len(vBot);
  const myLeft = m / len(vLeft);
  const myRight = m / len(vRight);

  const quad = [
    { x: tl.cx - vTop.x * mxTop - vLeft.x * myLeft, y: tl.cy - vTop.y * mxTop - vLeft.y * myLeft },
    { x: tr.cx + vTop.x * mxTop - vRight.x * myRight, y: tr.cy + vTop.y * mxTop - vRight.y * myRight },
    { x: br.cx + vBot.x * mxBot + vRight.x * myRight, y: br.cy + vBot.y * mxBot + vRight.y * myRight },
    { x: bl.cx - vBot.x * mxBot + vLeft.x * myLeft, y: bl.cy - vBot.y * mxBot + vLeft.y * myLeft }
  ];

  if (!isSaneQuad(quad)) return null;
  const qArea = quadArea(quad);
  if (qArea < 0.24) return null;

  return { quad, confidence: 0.99, mode: 'omr' };
}

/**
 * Smart multi-cue document quad detector:
 * 1. First checks for 4 black corner fiducial squares (Vietnamese OMR answer sheets).
 * 2. Otherwise evaluates BOTH paper-whiteness (luminance - saturation) AND pure
 *    luminance using Otsu thresholding, morphological opening, robust 2-pass line
 *    fitting, angle validation, and gradient edge scoring.
 */
export function findDocumentQuad(source) {
  // Priority 1: Exact 4-square OMR fiducial marker lock
  const omr = findFiducialMarkersQuad(source);
  if (omr) return omr;

  const sample = sampleToCanvas(source, 240);
  if (!sample) return { quad: fullQuad(), confidence: 0 };
  const { ctx, w, h } = sample;
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const n = w * h;

  const gray = new Float32Array(n);
  const whiteness = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    const r = d[j], g = d[j + 1], b = d[j + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    gray[i] = lum;
    whiteness[i] = Math.max(0, Math.min(255, lum - sat * 0.6));
  }

  // Compute simple Sobel-like gradient magnitude for edge scoring
  const gradMag = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const gx = gray[i + 1] - gray[i - 1];
      const gy = gray[i + w] - gray[i - w];
      gradMag[i] = Math.min(255, Math.hypot(gx, gy));
    }
  }

  const candWhite = detectQuadFromSignal(whiteness, gradMag, w, h);
  const candGray = detectQuadFromSignal(gray, gradMag, w, h);

  let best = { quad: fullQuad(), confidence: 0.42, score: 0 };
  if (candWhite && candWhite.score > best.score) best = candWhite;
  if (candGray && candGray.score > best.score) best = candGray;

  return { quad: best.quad, confidence: best.confidence };
}

function detectQuadFromSignal(signal, gradMag, w, h) {
  const n = w * h;
  const otsuT = otsuThreshold(signal);

  // Also estimate border median so very tight/full-frame crops stay reliable
  const borderSamples = [];
  for (let x = 0; x < w; x += 2) {
    borderSamples.push(signal[x], signal[(h - 1) * w + x]);
  }
  for (let y = 0; y < h; y += 2) {
    borderSamples.push(signal[y * w], signal[y * w + (w - 1)]);
  }
  borderSamples.sort((a, b) => a - b);
  const borderMed = borderSamples[Math.floor(borderSamples.length * 0.5)] || 100;

  const sorted = Array.from(signal).sort((a, b) => a - b);
  const p85 = sorted[Math.floor(sorted.length * 0.85)] || 200;
  const contrast = p85 - borderMed;
  if (contrast < 18) return null;

  const hybridT = borderMed + contrast * 0.46;
  const thresh = Math.max(otsuT * 0.92, hybridT * 0.55 + otsuT * 0.45);

  const mask = new Uint8Array(n);
  let brightCount = 0;
  for (let i = 0; i < n; i++) {
    if (signal[i] >= thresh) {
      mask[i] = 1;
      brightCount++;
    }
  }

  const fillRatio = brightCount / n;
  if (fillRatio < 0.08 || fillRatio > 0.95) return null;

  // Morphological opening (3x3 erode -> dilate) to break edge noise and desk speckles
  const eroded = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (mask[i] && mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w] &&
          mask[i - w - 1] && mask[i - w + 1] && mask[i + w - 1] && mask[i + w + 1]) {
        eroded[i] = 1;
      }
    }
  }
  const cleanMask = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (eroded[i] || eroded[i - 1] || eroded[i + 1] || eroded[i - w] || eroded[i + w] ||
          eroded[i - w - 1] || eroded[i - w + 1] || eroded[i + w - 1] || eroded[i + w + 1]) {
        cleanMask[i] = 1;
      }
    }
  }

  // Keep largest 4-connected component (BFS) to ignore small specular glares
  const visited = new Uint8Array(w * h);
  let bestPixels = [];
  const stack = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (!cleanMask[idx] || visited[idx]) continue;
      const comp = [];
      stack.push(idx);
      visited[idx] = 1;
      while (stack.length) {
        const cur = stack.pop();
        comp.push(cur);
        const cx = cur % w;
        const cy = (cur / w) | 0;
        const nbs = [cur - 1, cur + 1, cur - w, cur + w];
        if (cx > 0 && cleanMask[nbs[0]] && !visited[nbs[0]]) { visited[nbs[0]] = 1; stack.push(nbs[0]); }
        if (cx < w - 1 && cleanMask[nbs[1]] && !visited[nbs[1]]) { visited[nbs[1]] = 1; stack.push(nbs[1]); }
        if (cy > 0 && cleanMask[nbs[2]] && !visited[nbs[2]]) { visited[nbs[2]] = 1; stack.push(nbs[2]); }
        if (cy < h - 1 && cleanMask[nbs[3]] && !visited[nbs[3]]) { visited[nbs[3]] = 1; stack.push(nbs[3]); }
      }
      if (comp.length > bestPixels.length) bestPixels = comp;
    }
  }

  if (bestPixels.length < w * h * 0.07) {
    return null;
  }

  // Build binary mask of ONLY the winning paper component
  const paper = new Uint8Array(w * h);
  let minX = w, maxX = 0, minY = h, maxY = 0;
  for (let i = 0; i < bestPixels.length; i++) {
    const idx = bestPixels[i];
    paper[idx] = 1;
    const x = idx % w;
    const y = (idx / w) | 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  // Robust straight-line fit along each of the 4 sides (ignores bent/noisy corners)
  const fitHorizontalEdge = (isTop) => {
    const pts = [];
    const spanX = maxX - minX;
    const x0 = Math.round(minX + spanX * 0.14);
    const x1 = Math.round(maxX - spanX * 0.14);
    for (let x = x0; x <= x1; x++) {
      if (isTop) {
        for (let y = minY; y <= maxY; y++) {
          if (paper[y * w + x]) { pts.push({ x, y }); break; }
        }
      } else {
        for (let y = maxY; y >= minY; y--) {
          if (paper[y * w + x]) { pts.push({ x, y }); break; }
        }
      }
    }
    return robustLineYX(pts);
  };

  const fitVerticalEdge = (isLeft) => {
    const pts = [];
    const spanY = maxY - minY;
    const y0 = Math.round(minY + spanY * 0.14);
    const y1 = Math.round(maxY - spanY * 0.14);
    for (let y = y0; y <= y1; y++) {
      if (isLeft) {
        for (let x = minX; x <= maxX; x++) {
          if (paper[y * w + x]) { pts.push({ x, y }); break; }
        }
      } else {
        for (let x = maxX; x >= minX; x--) {
          if (paper[y * w + x]) { pts.push({ x, y }); break; }
        }
      }
    }
    return robustLineXY(pts);
  };

  const topLine = fitHorizontalEdge(true);    // y = a*x + b
  const botLine = fitHorizontalEdge(false);   // y = a*x + b
  const leftLine = fitVerticalEdge(true);     // x = c*y + d
  const rightLine = fitVerticalEdge(false);   // x = c*y + d

  let quad;
  if (topLine && botLine && leftLine && rightLine) {
    const intersectHV = (hL, vL) => {
      const denom = 1 - hL.a * vL.c;
      if (Math.abs(denom) < 1e-4) return null;
      const y = (hL.a * vL.d + hL.b) / denom;
      const x = vL.c * y + vL.d;
      return { x, y };
    };
    const tl = intersectHV(topLine, leftLine);
    const tr = intersectHV(topLine, rightLine);
    const br = intersectHV(botLine, rightLine);
    const bl = intersectHV(botLine, leftLine);
    if (tl && tr && br && bl) {
      quad = [tl, tr, br, bl].map((p) => ({ x: clamp01(p.x / w), y: clamp01(p.y / h) }));
    }
  }

  // Fallback to extreme projections if line fitting failed
  if (!quad) {
    let tl = { x: minX, y: minY }, br = { x: maxX, y: maxY }, tr = { x: maxX, y: minY }, bl = { x: minX, y: maxY };
    let minSum = Infinity, maxSum = -Infinity, minDiff = Infinity, maxDiff = -Infinity;
    for (let i = 0; i < bestPixels.length; i++) {
      const idx = bestPixels[i];
      const x = idx % w;
      const y = (idx / w) | 0;
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) { minSum = sum; tl = { x, y }; }
      if (sum > maxSum) { maxSum = sum; br = { x, y }; }
      if (diff > maxDiff) { maxDiff = diff; tr = { x, y }; }
      if (diff < minDiff) { minDiff = diff; bl = { x, y }; }
    }
    quad = [tl, tr, br, bl].map((p) => ({ x: clamp01(p.x / w), y: clamp01(p.y / h) }));
  }

  // Gentle inward pull (0.7%) for edges sitting inside the frame to trim dark border hairlines
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  quad = quad.map((p) => ({
    x: p.x > 0.015 && p.x < 0.985 ? clamp01(p.x + (cx - p.x) * 0.014) : p.x,
    y: p.y > 0.015 && p.y < 0.985 ? clamp01(p.y + (cy - p.y) * 0.014) : p.y
  }));

  if (!isSaneQuad(quad)) return null;

  const qArea = quadArea(quad);
  const compRatio = bestPixels.length / n;
  const rectangularity = qArea > 0 ? compRatio / qArea : 0;
  if (qArea < 0.1 || qArea > 0.98 || rectangularity < 0.58 || rectangularity > 1.25) return null;

  const edgeSupport = scoreQuadEdges(gradMag, w, h, quad);
  const rectScore = Math.max(0, 1 - Math.abs(1 - rectangularity) * 1.4);
  const score = rectScore * 0.55 + Math.min(1, edgeSupport / 48) * 0.35 + Math.min(1, contrast / 100) * 0.1;
  const confidence = Math.max(0.45, Math.min(0.97, 0.45 + score * 0.55));

  return { quad, confidence, score };
}

/**
 * Robust 2-pass IRLS-style linear fit y = a*x + b that rejects corner/shadow outliers.
 */
function robustLineYX(pts) {
  if (pts.length < 8) return null;
  const fit = (arr) => {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    const n = arr.length;
    for (let i = 0; i < n; i++) { sx += arr[i].x; sy += arr[i].y; sxx += arr[i].x * arr[i].x; sxy += arr[i].x * arr[i].y; }
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-6) return null;
    const a = (n * sxy - sx * sy) / denom;
    const b = (sy - a * sx) / n;
    return { a, b };
  };
  let line = fit(pts);
  if (!line) return null;
  const residuals = pts.map((p) => ({ p, r: Math.abs(p.y - (line.a * p.x + line.b)) })).sort((u, v) => u.r - v.r);
  const keep = residuals.slice(0, Math.max(8, Math.floor(residuals.length * 0.72))).map((o) => o.p);
  return fit(keep) || line;
}

/**
 * Robust 2-pass linear fit x = c*y + d that rejects corner/shadow outliers.
 */
function robustLineXY(pts) {
  if (pts.length < 8) return null;
  const swapped = pts.map((p) => ({ x: p.y, y: p.x }));
  const line = robustLineYX(swapped);
  return line ? { c: line.a, d: line.b } : null;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

export function quadArea(q) {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    a += q[i].x * q[j].y - q[j].x * q[i].y;
  }
  return Math.abs(a) * 0.5;
}

/**
 * Compute Laplacian variance (sharpness measure).
 * Higher is sharper; below ~90 is generally blurry for documents.
 */
export function computeBlurScore(source) {
  const sample = sampleToCanvas(source, 320);
  if (!sample) return 999;
  const { ctx, w, h } = sample;
  const gray = toGray(ctx.getImageData(0, 0, w, h));
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const lap = -4 * gray[i] + gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (!count) return 999;
  const mean = sum / count;
  return sumSq / count - mean * mean;
}

/**
 * Measure average corner movement between two normalized quads (0..1).
 */
export function quadDistance(a, b) {
  if (!a || !b) return 1;
  let d = 0;
  for (let i = 0; i < 4; i++) {
    d += Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
  }
  return d / 4;
}

/**
 * Solve 8x8 linear system Ax = b with partial pivoting.
 */
function solve8x8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function getPerspectiveTransform(srcPts, dstPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const sx = srcPts[i].x, sy = srcPts[i].y;
    const dx = dstPts[i].x, dy = dstPts[i].y;
    A.push([dx, dy, 1, 0, 0, 0, -dx * sx, -dy * sx]);
    b.push(sx);
    A.push([0, 0, 0, dx, dy, 1, -dx * sy, -dy * sy]);
    b.push(sy);
  }
  const h = solve8x8(A, b);
  return h ? [...h, 1] : null;
}

/**
 * Warp a quadrilateral region from image into a straightened rectangular canvas.
 */
export function warpPerspective(img, quad, maxDim = 1600) {
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const srcPts = quad.map((p) => ({ x: p.x * sw, y: p.y * sh }));

  const wTop = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
  const wBot = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
  const hLeft = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
  const hRight = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

  let dstW = Math.max(100, Math.round(Math.max(wTop, wBot)));
  let dstH = Math.max(100, Math.round(Math.max(hLeft, hRight)));
  const scale = Math.min(1, maxDim / Math.max(dstW, dstH));
  dstW = Math.round(dstW * scale);
  dstH = Math.round(dstH * scale);

  // Fast path if full quad (no warp needed)
  const isFull =
    Math.abs(quad[0].x) < 0.005 && Math.abs(quad[0].y) < 0.005 &&
    Math.abs(quad[1].x - 1) < 0.005 && Math.abs(quad[1].y) < 0.005 &&
    Math.abs(quad[2].x - 1) < 0.005 && Math.abs(quad[2].y - 1) < 0.005 &&
    Math.abs(quad[3].x) < 0.005 && Math.abs(quad[3].y - 1) < 0.005;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });

  if (isFull) {
    outCtx.drawImage(img, 0, 0, dstW, dstH);
    return outCanvas;
  }

  // Draw source onto a working canvas capped reasonably for speed
  const srcScale = Math.min(1, 2000 / Math.max(sw, sh));
  const cW = Math.round(sw * srcScale);
  const cH = Math.round(sh * srcScale);
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = cW;
  srcCanvas.height = cH;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  srcCtx.drawImage(img, 0, 0, cW, cH);
  const srcData = srcCtx.getImageData(0, 0, cW, cH).data;

  const scaledSrc = quad.map((p) => ({ x: p.x * (cW - 1), y: p.y * (cH - 1) }));
  const dstPts = [
    { x: 0, y: 0 },
    { x: dstW - 1, y: 0 },
    { x: dstW - 1, y: dstH - 1 },
    { x: 0, y: dstH - 1 }
  ];
  const H = getPerspectiveTransform(scaledSrc, dstPts);
  if (!H) {
    outCtx.drawImage(img, 0, 0, dstW, dstH);
    return outCanvas;
  }

  const outImg = outCtx.createImageData(dstW, dstH);
  const dst = outImg.data;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = H;

  for (let y = 0; y < dstH; y++) {
    const rowOff = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const denom = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / denom;
      const sy = (h3 * x + h4 * y + h5) / denom;
      const ix = sx | 0;
      const iy = sy | 0;
      const di = rowOff + x * 4;
      if (ix >= 0 && iy >= 0 && ix < cW - 1 && iy < cH - 1) {
        const fx = sx - ix;
        const fy = sy - iy;
        const i00 = (iy * cW + ix) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + cW * 4;
        const i11 = i01 + 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        dst[di] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
        dst[di + 1] = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
        dst[di + 2] = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
        dst[di + 3] = 255;
      } else {
        dst[di] = 255;
        dst[di + 1] = 255;
        dst[di + 2] = 255;
        dst[di + 3] = 255;
      }
    }
  }
  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * Compute an edge-preserving per-channel (R, G, B) illumination map.
 * Uses a fine grid + tight local maximum + bilateral smoothing so SHARP
 * hand/phone shadow edges are preserved in the illumination estimate and
 * completely removed when normalizing R/bgR, G/bgG, B/bgB.
 */
function estimateBackground(canvas, maxGrid = 136) {
  const aspect = canvas.width / Math.max(1, canvas.height);
  const bw = Math.max(24, Math.min(maxGrid, Math.round(aspect >= 1 ? maxGrid : maxGrid * aspect)));
  const bh = Math.max(24, Math.min(maxGrid, Math.round(aspect >= 1 ? maxGrid / aspect : maxGrid)));
  const tmp = document.createElement('canvas');
  tmp.width = bw;
  tmp.height = bh;
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.drawImage(canvas, 0, 0, bw, bh);
  const small = tctx.getImageData(0, 0, bw, bh);
  const sd = small.data;

  // Step 1: Tight 3x3 local max (steps over text/lines without crossing sharp shadow edges)
  const dilR = new Float32Array(bw * bh);
  const dilG = new Float32Array(bw * bh);
  const dilB = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let mR = 0, mG = 0, mB = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.max(0, Math.min(bh - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(bw - 1, x + dx));
          const j = (ny * bw + nx) * 4;
          if (sd[j] > mR) mR = sd[j];
          if (sd[j + 1] > mG) mG = sd[j + 1];
          if (sd[j + 2] > mB) mB = sd[j + 2];
        }
      }
      const idx = y * bw + x;
      dilR[idx] = Math.max(40, mR);
      dilG[idx] = Math.max(40, mG);
      dilB[idx] = Math.max(40, mB);
    }
  }

  // Step 2: Edge-preserving bilateral filter on the illumination map.
  // Smooths flat paper inside AND outside shadows WITHOUT bleeding across sharp shadow steps.
  const outR = new Float32Array(bw * bh);
  const outG = new Float32Array(bw * bh);
  const outB = new Float32Array(bw * bh);
  const rangeInv = 1 / (2 * 18 * 18); // sigma_r = 18 preserves shadow edges cleanly
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const ci = y * bw + x;
      const cR = dilR[ci];
      const cG = dilG[ci];
      const cB = dilB[ci];
      let sR = 0, sG = 0, sB = 0, wSum = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = Math.max(0, Math.min(bh - 1, y + dy));
        for (let dx = -2; dx <= 2; dx++) {
          const nx = Math.max(0, Math.min(bw - 1, x + dx));
          const ni = ny * bw + nx;
          const dR = dilR[ni] - cR;
          const dG = dilG[ni] - cG;
          const dB = dilB[ni] - cB;
          const dist2 = dR * dR + dG * dG + dB * dB;
          const wt = Math.exp(-dist2 * rangeInv);
          sR += dilR[ni] * wt;
          sG += dilG[ni] * wt;
          sB += dilB[ni] * wt;
          wSum += wt;
        }
      }
      outR[ci] = sR / wSum;
      outG[ci] = sG / wSum;
      outB[ci] = sB / wSum;
    }
  }

  for (let i = 0; i < bw * bh; i++) {
    const j = i * 4;
    sd[j] = Math.round(outR[i]);
    sd[j + 1] = Math.round(outG[i]);
    sd[j + 2] = Math.round(outB[i]);
    sd[j + 3] = 255;
  }
  tctx.putImageData(small, 0, 0);

  // Upscale smoothly back to full canvas size
  const bg = document.createElement('canvas');
  bg.width = canvas.width;
  bg.height = canvas.height;
  const bctx = bg.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingEnabled = true;
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
  return bctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

/**
 * Lightweight 3x3 unsharp mask to make handwriting and printed text crisp.
 */
function sharpenImageData(data, w, h, amount = 0.42) {
  const src = new Uint8ClampedArray(data);
  const stride = w * 4;
  for (let y = 1; y < h - 1; y++) {
    const row = y * stride;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x * 4;
      // Skip pure white background pixels for speed & zero noise
      if (src[i] >= 250 && src[i + 1] >= 250 && src[i + 2] >= 250) continue;
      for (let c = 0; c < 3; c++) {
        const idx = i + c;
        const center = src[idx];
        const avg = (src[idx - 4] + src[idx + 4] + src[idx - stride] + src[idx + stride]) * 0.25;
        data[idx] = clampByte(center + (center - avg) * amount);
      }
    }
  }
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Apply scanner filter and contrast (-50..60) directly onto a canvas.
 */
export function applyFilter(canvas, filter = 'document', contrast = 0) {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  const needBg = filter === 'document' || filter === 'bw' || filter === 'whiteboard' || filter === 'grayscale';
  const bg = needBg ? estimateBackground(canvas, filter === 'whiteboard' ? 96 : 136) : null;

  const cFactor = Math.pow((contrast + 100) / 100, 1.8);
  // Preserve fine printed details (thin empty OMR circles, grid borders, pencil notes)
  // while keeping filled bubbles jet-black and background paper crisp pure white.
  const docWhitePt = Math.max(195, Math.min(250, 236 - contrast * 0.45));
  const docBlackPt = Math.max(0, Math.min(68, 16 + contrast * 0.25));
  const docSpan = Math.max(1, docWhitePt - docBlackPt);

  for (let i = 0; i < d.length; i += 4) {
    let r = d[i];
    let g = d[i + 1];
    let b = d[i + 2];

    if (filter === 'document') {
      // Per-channel shadow & color-cast removal (neutralizes yellow/warm/cool light)
      r = Math.min(255, (r * 255) / Math.max(45, bg[i]));
      g = Math.min(255, (g * 255) / Math.max(45, bg[i + 1]));
      b = Math.min(255, (b * 255) / Math.max(45, bg[i + 2]));

      // Levels stretch: snap paper background cleanly to pure #FFFFFF
      r = Math.max(0, Math.min(1, (r - docBlackPt) / docSpan));
      g = Math.max(0, Math.min(1, (g - docBlackPt) / docSpan));
      b = Math.max(0, Math.min(1, (b - docBlackPt) / docSpan));

      // Stronger ink gamma deepens thin outlines, empty circles, and jet-black filled bubbles
      r = Math.pow(r, 1.95) * 255;
      g = Math.pow(g, 1.95) * 255;
      b = Math.pow(b, 1.95) * 255;

      // Mild saturation boost so blue/red pen ink pops while white stays pure white
      const avg = (r + g + b) / 3;
      if (avg < 248) {
        r = clampByte(avg + (r - avg) * 1.22);
        g = clampByte(avg + (g - avg) * 1.22);
        b = clampByte(avg + (b - avg) * 1.22);
      } else {
        r = g = b = 255;
      }
    } else if (filter === 'whiteboard') {
      r = Math.min(255, (r * 255) / Math.max(45, bg[i]));
      g = Math.min(255, (g * 255) / Math.max(45, bg[i + 1]));
      b = Math.min(255, (b * 255) / Math.max(45, bg[i + 2]));
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum > 192) {
        r = 255; g = 255; b = 255;
      } else {
        r = clampByte((r - 128) * 1.42 + 124);
        g = clampByte((g - 128) * 1.42 + 124);
        b = clampByte((b - 128) * 1.42 + 124);
      }
    } else if (filter === 'vivid') {
      r = clampByte((r - 128) * 1.24 + 132);
      g = clampByte((g - 128) * 1.24 + 132);
      b = clampByte((b - 128) * 1.24 + 132);
      const avg = (r + g + b) / 3;
      r = clampByte(avg + (r - avg) * 1.32);
      g = clampByte(avg + (g - avg) * 1.32);
      b = clampByte(avg + (b - avg) * 1.32);
    } else if (filter === 'grayscale') {
      // Shadow-free grayscale scan
      const nr = Math.min(255, (r * 255) / Math.max(45, bg[i]));
      const ng = Math.min(255, (g * 255) / Math.max(45, bg[i + 1]));
      const nb = Math.min(255, (b * 255) / Math.max(45, bg[i + 2]));
      const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
      const stretched = Math.max(0, Math.min(1, (lum - docBlackPt) / docSpan));
      r = g = b = clampByte(Math.pow(stretched, 1.85) * 255);
    } else if (filter === 'bw') {
      // Crisp anti-aliased B&W preserving thin empty circles & table lines
      const nr = Math.min(255, (r * 255) / Math.max(45, bg[i]));
      const ng = Math.min(255, (g * 255) / Math.max(45, bg[i + 1]));
      const nb = Math.min(255, (b * 255) / Math.max(45, bg[i + 2]));
      const lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
      const hi = Math.max(175, Math.min(246, 228 - contrast * 0.45));
      const lo = Math.max(85, hi - 56);
      if (lum >= hi) {
        r = g = b = 255;
      } else if (lum <= lo) {
        r = g = b = 10;
      } else {
        const t = (lum - lo) / (hi - lo);
        r = g = b = clampByte(Math.pow(t, 1.28) * 255);
      }
    } else if (filter === 'photo') {
      r = clampByte((r - 128) * 1.06 + 130);
      g = clampByte((g - 128) * 1.06 + 130);
      b = clampByte((b - 128) * 1.06 + 130);
    }

    if (contrast !== 0 && filter !== 'bw' && filter !== 'document' && filter !== 'grayscale') {
      r = clampByte((r - 128) * cFactor + 128);
      g = clampByte((g - 128) * cFactor + 128);
      b = clampByte((b - 128) * cFactor + 128);
    }

    d[i] = r;
    d[i + 1] = g;
    d[i + 2] = b;
  }

  // Subtle unsharp mask for razor-sharp scanned text & fine OMR circles
  if ((filter === 'document' || filter === 'whiteboard' || filter === 'grayscale') && w > 240 && h > 240) {
    sharpenImageData(d, w, h, filter === 'document' ? 0.62 : 0.42);
  }

  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

export function rotateCanvas(canvas, degrees = 0) {
  const norm = ((degrees % 360) + 360) % 360;
  if (norm === 0) return canvas;
  const out = document.createElement('canvas');
  if (norm === 90 || norm === 270) {
    out.width = canvas.height;
    out.height = canvas.width;
  } else {
    out.width = canvas.width;
    out.height = canvas.height;
  }
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((norm * Math.PI) / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}

/**
 * Render annotations onto a canvas (coordinates stored normalized 0..1).
 */
export function drawAnnotations(ctx, w, h, annotations = [], selectedId = null) {
  ctx.save();
  for (const ann of annotations) {
    ctx.save();
    if (ann.type === 'pen' || ann.type === 'highlight') {
      const pts = ann.points || [];
      if (pts.length > 1) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, pts[0].y * h);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = ann.color;
        ctx.globalAlpha = ann.type === 'highlight' ? 0.38 : 1;
        ctx.lineWidth = (ann.size || 0.006) * w;
        ctx.stroke();
      }
    } else if (ann.type === 'blackout') {
      ctx.fillStyle = '#111111';
      const x = ann.x * w, y = ann.y * h, bw = ann.w * w, bh = ann.h * h;
      ctx.fillRect(x, y, bw, bh);
      if (ann.id === selectedId) drawSelectionBox(ctx, x, y, bw, bh);
    } else if (ann.type === 'text') {
      const fontSize = Math.max(14, Math.round((ann.fontSize || 0.032) * w));
      ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
      const lines = wrapText(ctx, ann.text || '', Math.max(120, w * 0.65));
      const lineH = fontSize * 1.28;
      const boxW = Math.max(...lines.map((l) => ctx.measureText(l).width), 40) + 16;
      const boxH = lines.length * lineH + 12;
      const x = ann.x * w;
      const y = ann.y * h;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.strokeStyle = ann.color || '#C9302C';
      ctx.lineWidth = 2;
      roundRect(ctx, x, y, boxW, boxH, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = ann.color || '#C9302C';
      ctx.textBaseline = 'top';
      lines.forEach((line, idx) => ctx.fillText(line, x + 8, y + 6 + idx * lineH));
      if (ann.id === selectedId) drawSelectionBox(ctx, x, y, boxW, boxH);
    } else if (ann.type === 'signature' && ann.imgEl) {
      const x = ann.x * w, y = ann.y * h, sw = ann.w * w, sh = ann.h * h;
      ctx.drawImage(ann.imgEl, x, y, sw, sh);
      if (ann.id === selectedId) drawSelectionBox(ctx, x, y, sw, sh);
    }
    ctx.restore();
  }
  ctx.restore();
}

function drawSelectionBox(ctx, x, y, w, h) {
  ctx.save();
  ctx.strokeStyle = '#FFD84D';
  ctx.lineWidth = 3;
  ctx.setLineDash([8, 5]);
  ctx.strokeRect(x - 4, y - 4, w + 8, h + 8);
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapText(ctx, text, maxWidth) {
  const paragraphs = String(text).split('\n');
  const lines = [];
  for (const para of paragraphs) {
    const words = para.split(' ');
    let cur = '';
    for (const word of words) {
      const test = cur ? `${cur} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && cur) {
        lines.push(cur);
        cur = word;
      } else {
        cur = test;
      }
    }
    lines.push(cur);
  }
  return lines;
}

export const PAPER_SIZES = {
  auto: null,
  'a4-portrait': { w: 1240, h: 1754 },
  'a4-landscape': { w: 1754, h: 1240 },
  'a5-portrait': { w: 874, h: 1240 },
  letter: { w: 1275, h: 1650 }
};

/**
 * Place a processed scan canvas cleanly centered inside a white paper frame
 * (A4 portrait/landscape, A5, Letter) with balanced white margins.
 */
export function frameCanvasToPaper(canvas, paperSize = 'auto', maxDim = 1600, marginRatio = 0.035) {
  const spec = PAPER_SIZES[paperSize];
  if (!spec) return canvas;
  const scaleOut = Math.min(1, maxDim / Math.max(spec.w, spec.h));
  const pw = Math.round(spec.w * scaleOut);
  const ph = Math.round(spec.h * scaleOut);
  const out = document.createElement('canvas');
  out.width = pw;
  out.height = ph;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, pw, ph);

  const pad = Math.round(Math.min(pw, ph) * marginRatio);
  const availW = pw - pad * 2;
  const availH = ph - pad * 2;
  const fit = Math.min(availW / canvas.width, availH / canvas.height);
  const dw = Math.round(canvas.width * fit);
  const dh = Math.round(canvas.height * fit);
  const dx = Math.round((pw - dw) / 2);
  const dy = Math.round((ph - dh) / 2);
  ctx.drawImage(canvas, dx, dy, dw, dh);
  return out;
}

/**
 * Full pipeline: take a page record, warp -> filter -> rotate -> paper frame -> draw annotations -> return canvas.
 */
export async function renderPageToCanvas(page, { maxDim = 1600, includeAnnotations = true } = {}) {
  const img = await loadImageFromBlob(page.originalBlob);
  let canvas = warpPerspective(img, page.quad || fullQuad(), maxDim);
  canvas = applyFilter(canvas, page.filter || 'document', page.contrast || 0);
  canvas = rotateCanvas(canvas, page.rotation || 0);
  if (page.paperSize && page.paperSize !== 'auto') {
    canvas = frameCanvasToPaper(canvas, page.paperSize, maxDim);
  }

  if (includeAnnotations && page.annotations && page.annotations.length > 0) {
    const hydrated = await hydrateAnnotations(page.annotations);
    const ctx = canvas.getContext('2d');
    drawAnnotations(ctx, canvas.width, canvas.height, hydrated, null);
  }
  return canvas;
}

export async function hydrateAnnotations(annotations = []) {
  return Promise.all(
    annotations.map(async (ann) => {
      if (ann.type === 'signature' && ann.dataUrl && !ann.imgEl) {
        const imgEl = await new Promise((resolve) => {
          const i = new Image();
          i.onload = () => resolve(i);
          i.onerror = () => resolve(null);
          i.src = ann.dataUrl;
        });
        return { ...ann, imgEl };
      }
      return ann;
    })
  );
}

/**
 * Combine two scanned pages (e.g. front & back of ID card) onto a single A4 portrait canvas.
 */
export async function combineTwoPagesToA4(pageA, pageB) {
  const A4_W = 1240;
  const A4_H = 1754;
  const c = document.createElement('canvas');
  c.width = A4_W;
  c.height = A4_H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, A4_W, A4_H);

  const ca = await renderPageToCanvas(pageA, { maxDim: 1100 });
  const cb = await renderPageToCanvas(pageB, { maxDim: 1100 });

  const pad = 90;
  const slotW = A4_W - pad * 2;
  const slotH = (A4_H - pad * 3) / 2;

  const drawCentered = (src, topY) => {
    const scale = Math.min(slotW / src.width, slotH / src.height);
    const dw = src.width * scale;
    const dh = src.height * scale;
    const dx = (A4_W - dw) / 2;
    const dy = topY + (slotH - dh) / 2;
    ctx.drawImage(src, dx, dy, dw, dh);
  };

  drawCentered(ca, pad);
  drawCentered(cb, pad * 2 + slotH);
  return canvasToBlob(c, 'image/jpeg', 0.92);
}
