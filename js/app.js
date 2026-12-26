import { createTranslator, applyDomTranslations } from './i18n.js';
import {
  getAllScans,
  getScan,
  putScan,
  deleteScan,
  getPagesByScan,
  putPage,
  putPages,
  deletePage,
  getSignatures,
  putSignature,
  clearAllData
} from './db.js';
import {
  FILTER_LIST,
  loadImageFromBlob,
  canvasToBlob,
  fullQuad,
  findDocumentQuad,
  computeBlurScore,
  quadDistance,
  renderPageToCanvas,
  hydrateAnnotations,
  drawAnnotations,
  combineTwoPagesToA4
} from './image-proc.js?v=19';
import { buildPdf } from './pdf-writer.js';
import { buildZip } from './zip-writer.js';
import { recognizeTextFromCanvas } from './ocr.js';
import { importFilesToBlobs } from './importers.js?v=4';

const SETTINGS_KEY = 'web_doc_scanner_settings_v1';

const defaultSettings = {
  lang: 'vi',
  defaultFilter: 'document'
};

function loadSettings() {
  try {
    return { ...defaultSettings, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...defaultSettings };
  }
}

function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function formatScanDefaultName() {
  const d = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `Scan ${d.getDate()} ${months[d.getMonth()]} ${hh}.${mm}`;
}

function formatDateShort(ts, lang) {
  const d = new Date(ts);
  return d.toLocaleDateString(lang === 'vi' ? 'vi-VN' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sanitizeFilename(name) {
  return (name || 'scan').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'scan';
}

// App State
const state = {
  settings: loadSettings(),
  t: null,
  scans: [],
  currentScan: null,
  pages: [],
  currentPageId: null,
  selectMode: false,
  selectedIds: new Set(),
  thumbUrls: new Map(), // pageId -> objectURL
  activeView: 'home',
  retakePageId: null,
  exportTargetPages: null,
  exportCancelRequested: false,
  readyFiles: [], // Array<{ blob, name }>
  undoTimer: null,
  pendingUndo: null,
  // Camera
  cameraStream: null,
  cameraAuto: true,
  cameraRaf: null,
  cameraLastQuad: null,
  cameraStableSince: 0,
  cameraCooldownUntil: 0,
  cameraCapturedIds: [],
  cameraPendingBlurPage: null,
  cameraTargetScanId: null,
  // Crop editor
  cropPage: null,
  cropImg: null,
  cropQuad: null,
  cropDragIdx: -1,
  cropRect: null,
  // Filter editor
  filterPage: null,
  filterValue: 'document',
  filterContrast: 0,
  filterBaseCanvas: null,
  filterBatchMode: false,
  // Annotation editor
  annPage: null,
  annItems: [],
  annTool: 'pen',
  annColor: '#C9302C',
  annSize: 'medium',
  annSelectedId: null,
  annDrawing: null,
  annDragOffset: null,
  annPendingTextPos: null,
  // Signature pad
  sigPadDrawing: false,
  // Import preview state
  pendingImport: null // { items, targetScanId, selectedIdx, filter, contrast, autoCrop, thumbUrls, cache }
};

state.t = createTranslator(state.settings.lang);

const $ = (id) => document.getElementById(id);

function showView(name) {
  state.activeView = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $(`view-${name}`).classList.add('active');
  if (name !== 'camera') stopCamera();
}

function showToast(msg, { actionLabel = null, onAction = null, duration = 4000 } = {}) {
  const toast = $('toast');
  const msgEl = $('toast-msg');
  const actEl = $('toast-action');
  msgEl.textContent = msg;
  clearTimeout(state.undoTimer);
  if (actionLabel && onAction) {
    actEl.textContent = actionLabel;
    actEl.classList.remove('hidden');
    actEl.onclick = async () => {
      actEl.classList.add('hidden');
      toast.classList.add('hidden');
      await onAction();
    };
  } else {
    actEl.classList.add('hidden');
    actEl.onclick = null;
  }
  toast.classList.remove('hidden');
  state.undoTimer = setTimeout(() => {
    toast.classList.add('hidden');
  }, duration);
}

function openDialog(id) {
  const dlg = $(id);
  if (dlg && !dlg.open) dlg.showModal();
}

function closeDialog(id) {
  const dlg = $(id);
  if (dlg && dlg.open) dlg.close();
}

function showConfirm({ title = 'Xác nhận', message = '', confirmLabel = 'Xóa', cancelLabel = 'Hủy', danger = true } = {}) {
  return new Promise((resolve) => {
    const dlg = $('dlg-confirm');
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('btn-confirm-cancel').textContent = cancelLabel;
    const okBtn = $('btn-confirm-ok');
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
    $('confirm-icon').classList.toggle('danger', danger);

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      dlg.removeEventListener('close', onClose);
      closeDialog('dlg-confirm');
      resolve(val);
    };
    const onClose = () => finish(false);
    $('btn-confirm-ok').onclick = () => finish(true);
    $('btn-confirm-cancel').onclick = () => finish(false);
    dlg.addEventListener('close', onClose);
    openDialog('dlg-confirm');
  });
}

function showPrompt({ title = 'Nhập tên', value = '', confirmLabel = 'Lưu', cancelLabel = 'Hủy' } = {}) {
  return new Promise((resolve) => {
    const dlg = $('dlg-prompt');
    const input = $('prompt-input');
    $('prompt-title').textContent = title;
    $('btn-prompt-ok').textContent = confirmLabel;
    $('btn-prompt-cancel').textContent = cancelLabel;
    input.value = value;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      dlg.removeEventListener('close', onClose);
      input.onkeydown = null;
      closeDialog('dlg-prompt');
      resolve(val);
    };
    const onClose = () => finish(null);
    $('btn-prompt-ok').onclick = () => finish(input.value.trim() || null);
    $('btn-prompt-cancel').onclick = () => finish(null);
    $('btn-prompt-close').onclick = () => finish(null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(input.value.trim() || null);
      }
    };
    dlg.addEventListener('close', onClose);
    openDialog('dlg-prompt');
    setTimeout(() => { input.focus(); input.select(); }, 30);
  });
}

async function confirmDeleteScan(scan) {
  return showConfirm({
    title: 'Xóa bản quét này?',
    message: `"${scan.title}" sẽ bị xóa khỏi thiết bị và không thể hoàn tác.`,
    confirmLabel: state.t('delete'),
    cancelLabel: state.t('cancel'),
    danger: true
  });
}

function openScanMoreSheet(scan) {
  $('scan-more-title').textContent = scan.title;
  $('act-scan-rename').onclick = async () => {
    closeDialog('dlg-scan-more');
    const nextName = await showPrompt({
      title: state.t('renamePrompt'),
      value: scan.title,
      confirmLabel: state.t('save'),
      cancelLabel: state.t('cancel')
    });
    if (nextName) {
      scan.title = nextName;
      scan.updatedAt = Date.now();
      await putScan(scan);
      await refreshHome();
    }
  };
  $('act-scan-export').onclick = async () => {
    closeDialog('dlg-scan-more');
    await openScan(scan.id);
    openExportDialog(state.pages);
  };
  $('act-scan-delete').onclick = async () => {
    closeDialog('dlg-scan-more');
    if (await confirmDeleteScan(scan)) {
      await deleteScan(scan.id);
      showToast(state.t('scanDeleted'));
      await refreshHome();
    }
  };
  openDialog('dlg-scan-more');
}

// Thumbnail URL cache
async function getPageThumbUrl(page) {
  if (state.thumbUrls.has(page.id)) return state.thumbUrls.get(page.id);
  const blob = page.previewBlob || page.originalBlob;
  const url = URL.createObjectURL(blob);
  state.thumbUrls.set(page.id, url);
  return url;
}

function invalidateThumb(pageId) {
  if (state.thumbUrls.has(pageId)) {
    URL.revokeObjectURL(state.thumbUrls.get(pageId));
    state.thumbUrls.delete(pageId);
  }
}

async function processPagePreview(page, { maxDim = 1400 } = {}) {
  const canvas = await renderPageToCanvas(page, { maxDim, includeAnnotations: true });
  const blob = await canvasToBlob(canvas, 'image/jpeg', 0.86);
  page.previewBlob = blob;
  page.width = canvas.width;
  page.height = canvas.height;
  invalidateThumb(page.id);
  await putPage(page);
  return page;
}

// ============================================================
// HOME VIEW
// ============================================================
async function refreshHome() {
  state.scans = await getAllScans();
  renderHomeList();
}

async function renderHomeList() {
  const query = ($('home-search').value || '').trim().toLowerCase();
  const listEl = $('scans-list');
  listEl.innerHTML = '';

  const filtered = [];
  for (const scan of state.scans) {
    if (!query) {
      filtered.push(scan);
      continue;
    }
    const nameMatch = (scan.title || '').toLowerCase().includes(query);
    const textMatch = (scan.searchText || '').toLowerCase().includes(query);
    if (nameMatch || textMatch) filtered.push(scan);
  }

  $('scans-count').textContent = state.scans.length ? `${state.scans.length}` : '';
  $('btn-scans-clear-all').classList.toggle('hidden', state.scans.length === 0);

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.scans.length ? state.t('noSearchMatch') : state.t('noScansYet');
    listEl.appendChild(empty);
    return;
  }

  for (const scan of filtered) {
    const row = document.createElement('div');
    row.className = 'scan-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;

    const thumb = document.createElement('img');
    thumb.className = 'scan-row-thumb';
    thumb.alt = '';
    if (scan.coverBlob) {
      const url = URL.createObjectURL(scan.coverBlob);
      thumb.src = url;
      thumb.onload = () => URL.revokeObjectURL(url);
    }

    const info = document.createElement('div');
    info.className = 'scan-row-info';
    const title = document.createElement('div');
    title.className = 'scan-row-title';
    title.textContent = scan.title;
    const meta = document.createElement('div');
    meta.className = 'scan-row-meta';
    const metaText = document.createElement('span');
    metaText.textContent = `${state.t('pagesLabel', scan.pageCount || 0)}, ${formatDateShort(scan.updatedAt, state.settings.lang)}`;
    meta.appendChild(metaText);
    if (scan.exportedAt) {
      const doneBadge = document.createElement('span');
      doneBadge.className = 'scan-exported-badge';
      doneBadge.textContent = '✓ Đã tải';
      meta.appendChild(doneBadge);
    }
    info.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'scan-row-actions';

    const delBtn = document.createElement('button');
    delBtn.className = 'pill-btn pill-sm pill-danger';
    delBtn.type = 'button';
    delBtn.textContent = state.t('delete');
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      if (await confirmDeleteScan(scan)) {
        await deleteScan(scan.id);
        showToast(state.t('scanDeleted'));
        await refreshHome();
      }
    };
    actions.appendChild(delBtn);

    const moreBtn = document.createElement('button');
    moreBtn.className = 'pill-btn pill-sm';
    moreBtn.type = 'button';
    moreBtn.textContent = state.t('more');
    moreBtn.onclick = (e) => {
      e.stopPropagation();
      openScanMoreSheet(scan);
    };
    actions.appendChild(moreBtn);

    row.append(thumb, info, actions);
    row.onclick = () => openScan(scan.id);
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') openScan(scan.id); };
    listEl.appendChild(row);
  }
}

async function syncScanMetadata(scanId) {
  const scan = await getScan(scanId);
  if (!scan) return null;
  const pages = await getPagesByScan(scanId);
  scan.pageCount = pages.length;
  scan.updatedAt = Date.now();
  scan.coverBlob = pages[0] ? (pages[0].previewBlob || pages[0].originalBlob) : null;
  scan.searchText = pages.map((p) => p.ocrText || '').join('\n').trim();
  await putScan(scan);
  if (state.currentScan && state.currentScan.id === scanId) {
    state.currentScan = scan;
    state.pages = pages;
  }
  return scan;
}

async function ensureNewScan() {
  const scan = {
    id: uid(),
    title: formatScanDefaultName(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pageCount: 0,
    coverBlob: null,
    searchText: ''
  };
  await putScan(scan);
  return scan;
}

async function openScan(scanId) {
  const scan = await getScan(scanId);
  if (!scan) return;
  state.currentScan = scan;
  state.pages = await getPagesByScan(scanId);
  state.selectMode = false;
  state.selectedIds.clear();
  renderGridView();
  showView('grid');
}

// ============================================================
// IMPORTING FILES
// ============================================================
// ============================================================
// LOADING OVERLAY & IMPORT PREVIEW
// ============================================================
const LOADING_TIPS_VI = [
  'Ảnh được xử lý trực tiếp trên máy bạn, không tải lên máy chủ.',
  'Bạn có thể chỉnh lại 4 góc cắt và bộ lọc ở bước xem trước.',
  'Dùng bộ lọc Document hoặc Trắng đen để xóa bóng điện thoại.',
  'Giữ yên camera trên tờ giấy để tự động chụp nhiều bài liên tục.'
];
let loadingTipTimer = null;

function showLoading(title, status = '', pct = 10) {
  $('loading-title').textContent = title || 'Đang xử lý...';
  $('loading-status').textContent = status || 'Vui lòng chờ trong giây lát...';
  $('loading-progress-fill').style.width = `${Math.max(6, Math.min(100, Math.round(pct)))}%`;
  let tipIdx = 0;
  $('loading-tip').textContent = LOADING_TIPS_VI[0];
  clearInterval(loadingTipTimer);
  loadingTipTimer = setInterval(() => {
    tipIdx = (tipIdx + 1) % LOADING_TIPS_VI.length;
    $('loading-tip').textContent = LOADING_TIPS_VI[tipIdx];
  }, 2400);
  $('loading-overlay').classList.remove('hidden');
}

function updateLoading(status, pct) {
  if (status) $('loading-status').textContent = status;
  if (typeof pct === 'number') {
    $('loading-progress-fill').style.width = `${Math.max(6, Math.min(100, Math.round(pct)))}%`;
  }
}

function hideLoading() {
  clearInterval(loadingTipTimer);
  loadingTipTimer = null;
  $('loading-overlay').classList.add('hidden');
}

async function handleFilesImport(fileList, targetScanId = null) {
  if (!fileList || !fileList.length) return;
  const totalFiles = fileList.length;
  showLoading(
    totalFiles > 1 ? `Đang tải ${totalFiles} file...` : 'Đang mở ảnh của bạn...',
    'Đang chuẩn bị dữ liệu...',
    15
  );

  // Yield one frame so the loading screen paints immediately
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  let items = [];
  try {
    items = await importFilesToBlobs(
      fileList,
      (name, err) => {
        showToast(`${name}: ${err.message || 'Import error'}`, { duration: 5000 });
      },
      (msg) => {
        updateLoading(msg, 45);
      }
    );
  } finally {
    hideLoading();
  }

  if (!items.length) return;

  // Replace single page flow (direct)
  if (state.retakePageId && state.currentPageId && items[0]) {
    showLoading('Đang thay thế trang...', 'Đang tự dò mép & làm sạch ảnh...', 55);
    const page = state.pages.find((p) => p.id === state.retakePageId);
    state.retakePageId = null;
    try {
      if (page) {
        page.originalBlob = items[0].blob;
        page.quad = fullQuad();
        if (!items[0].isAlreadyFlat) {
          const img = await loadImageFromBlob(page.originalBlob);
          const det = findDocumentQuad(img);
          page.quad = det.quad;
          page.needsReview = det.confidence < 0.6;
        }
        await processPagePreview(page);
        await syncScanMetadata(page.scanId);
        await openSinglePage(page.id);
      }
    } finally {
      hideLoading();
    }
    return;
  }

  await openImportPreviewModal(items, targetScanId);
}

function cleanupPendingImport() {
  if (!state.pendingImport) return;
  state.pendingImport.thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  state.pendingImport = null;
}

async function openImportPreviewModal(items, targetScanId = null) {
  cleanupPendingImport();
  const effectiveTarget = targetScanId || (state.activeView === 'grid' && state.currentScan ? state.currentScan.id : null);
  const initialFilter = items[0].isAlreadyFlat ? 'original' : state.settings.defaultFilter;
  const thumbUrls = items.map((it) => URL.createObjectURL(it.blob));

  const initialPaperSize = items[0].isAlreadyFlat ? 'auto' : 'auto';
  state.pendingImport = {
    items,
    targetScanId: effectiveTarget,
    selectedIdx: 0,
    filter: initialFilter,
    paperSize: initialPaperSize,
    contrast: 0,
    autoCrop: !items[0].isAlreadyFlat,
    editCorners: false,
    dragIdx: -1,
    thumbUrls,
    cache: new Map() // idx -> { img, det, quad, baseCropped, baseFull }
  };

  $('import-preview-title').textContent = `Xem trước & tùy chọn (${items.length} trang)`;
  $('btn-import-apply').textContent = items.length > 1
    ? `Áp dụng cho tất cả (${items.length} trang)`
    : 'Thêm & xử lý';
  $('import-name-row').classList.toggle('hidden', Boolean(effectiveTarget));
  $('import-scan-name').value = formatScanDefaultName();
  $('import-contrast').value = '0';
  $('import-contrast-val').textContent = '0';
  $('import-auto-crop').checked = state.pendingImport.autoCrop;
  $('btn-import-edit-corners').textContent = '✂ Chỉnh 4 góc';
  $('btn-import-edit-corners').classList.remove('active');
  $('btn-import-reset-corners').classList.add('hidden');
  $('btn-import-full-corners').classList.add('hidden');
  $('import-filter-group').querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === initialFilter);
  });
  $('import-paper-group').querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.paper === initialPaperSize);
  });

  const thumbsWrap = $('import-preview-thumbs');
  thumbsWrap.innerHTML = '';
  thumbsWrap.classList.toggle('hidden', items.length <= 1);
  items.forEach((_, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `import-thumb-btn${idx === 0 ? ' active' : ''}`;
    const img = document.createElement('img');
    img.src = thumbUrls[idx];
    img.alt = `Page ${idx + 1}`;
    btn.appendChild(img);
    btn.onclick = () => {
      if (!state.pendingImport) return;
      state.pendingImport.selectedIdx = idx;
      thumbsWrap.querySelectorAll('.import-thumb-btn').forEach((el, i) => el.classList.toggle('active', i === idx));
      renderImportPreviewCanvas();
    };
    thumbsWrap.appendChild(btn);
  });

  openDialog('dlg-import-preview');
  await renderImportPreviewCanvas();
}

async function renderImportPreviewCanvas() {
  const pi = state.pendingImport;
  if (!pi) return;
  const idx = pi.selectedIdx;
  const item = pi.items[idx];
  const { warpPerspective, applyFilter, frameCanvasToPaper } = await import('./image-proc.js?v=19');

  let cached = pi.cache.get(idx);
  if (!cached) {
    const img = await loadImageFromBlob(item.blob);
    const det = item.isAlreadyFlat ? { quad: fullQuad(), confidence: 1 } : findDocumentQuad(img);
    const quad = det.quad.map((p) => ({ ...p }));
    const baseCropped = warpPerspective(img, quad, 900);
    const baseFull = warpPerspective(img, fullQuad(), 900);
    cached = { img, det, quad, baseCropped, baseFull, customEdited: false };
    pi.cache.set(idx, cached);
  }

  $('import-omr-badge').classList.toggle('hidden', cached.det?.mode !== 'omr');
  const out = $('import-preview-canvas');

  // Corner-editing mode: draw original photo + 4 draggable handles
  if (pi.editCorners) {
    const img = cached.img;
    const maxW = 500;
    const maxH = Math.max(220, Math.round(window.innerHeight * 0.42));
    const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1.5);
    out.width = Math.round(img.naturalWidth * scale);
    out.height = Math.round(img.naturalHeight * scale);
    out.style.cursor = 'crosshair';
    const ctx = out.getContext('2d');
    ctx.drawImage(img, 0, 0, out.width, out.height);

    const pts = cached.quad.map((p) => ({ x: p.x * out.width, y: p.y * out.height }));
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.38)';
    ctx.beginPath();
    ctx.rect(0, 0, out.width, out.height);
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 3; i >= 0; i--) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.strokeStyle = '#FFD84D';
    ctx.lineWidth = 3;
    ctx.stroke();

    pts.forEach((p) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 12, 0, Math.PI * 2);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#D9531E';
      ctx.stroke();
    });
    ctx.restore();
    return;
  }

  out.style.cursor = 'default';
  const base = pi.autoCrop ? cached.baseCropped : cached.baseFull;
  const work = document.createElement('canvas');
  work.width = base.width;
  work.height = base.height;
  work.getContext('2d').drawImage(base, 0, 0);
  applyFilter(work, pi.filter, pi.contrast);

  const framed = pi.paperSize && pi.paperSize !== 'auto'
    ? frameCanvasToPaper(work, pi.paperSize, 900)
    : work;

  out.width = framed.width;
  out.height = framed.height;
  out.getContext('2d').drawImage(framed, 0, 0);
}

async function commitPendingImport() {
  const pi = state.pendingImport;
  if (!pi) return;
  const scanName = ($('import-scan-name').value || '').trim() || formatScanDefaultName();
  const { items, targetScanId, filter, paperSize, contrast, autoCrop, cache } = pi;
  closeDialog('dlg-import-preview');

  showLoading('Đang tạo bản quét...', `Đang xử lý 0 / ${items.length} trang`, 8);
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  try {
    let scanId = targetScanId;
    if (!scanId) {
      const scan = await ensureNewScan();
      scan.title = scanName;
      await putScan(scan);
      scanId = scan.id;
    }

    const existing = await getPagesByScan(scanId);
    let nextOrder = existing.length ? Math.max(...existing.map((p) => p.order)) + 1 : 0;

    for (let i = 0; i < items.length; i++) {
      updateLoading(`Đang xử lý ${i + 1} / ${items.length} trang...`, ((i + 0.3) / items.length) * 95);
      await new Promise((r) => setTimeout(r, 0));

      const item = items[i];
      let quad = fullQuad();
      let needsReview = false;
      const cachedItem = cache.get(i);
      if (cachedItem?.customEdited) {
        quad = cachedItem.quad;
        needsReview = false;
      } else if (autoCrop && !item.isAlreadyFlat) {
        const det = cachedItem?.det || findDocumentQuad(await loadImageFromBlob(item.blob));
        quad = cachedItem?.quad || det.quad;
        needsReview = det.confidence < 0.62;
      }

      const page = {
        id: uid(),
        scanId,
        order: nextOrder++,
        originalBlob: item.blob,
        previewBlob: item.blob,
        quad,
        filter,
        paperSize: paperSize || 'auto',
        contrast,
        rotation: 0,
        needsReview,
        annotations: [],
        ocrText: '',
        createdAt: Date.now()
      };
      await processPagePreview(page);
    }

    updateLoading('Hoàn tất!', 100);
    await syncScanMetadata(scanId);
    cleanupPendingImport();
    await openScan(scanId);
  } catch (err) {
    console.error('Commit import failed', err);
    showToast(err.message || 'Lỗi xử lý ảnh', { duration: 5000 });
  } finally {
    hideLoading();
  }
}

// ============================================================
// GRID VIEW
// ============================================================
let dragPageId = null;

function renderGridView() {
  if (!state.currentScan) return;
  $('grid-title-input').value = state.currentScan.title || '';

  const reviewCount = state.pages.filter((p) => p.needsReview).length;
  const checkBtn = $('btn-grid-check-crops');
  if (reviewCount > 0) {
    checkBtn.textContent = state.t('checkCrops', reviewCount);
    checkBtn.classList.remove('hidden');
  } else {
    checkBtn.classList.add('hidden');
  }

  const selBtn = $('btn-grid-select');
  selBtn.textContent = state.selectMode ? state.t('doneSelect') : state.t('select');
  selBtn.classList.toggle('active', state.selectMode);

  $('grid-meta').textContent = state.selectMode
    ? state.t('selectedCount', state.selectedIds.size)
    : state.t('pagesReorderHint', state.pages.length);

  $('grid-footer-normal').classList.toggle('hidden', state.selectMode);
  $('grid-footer-select').classList.toggle('hidden', !state.selectMode);

  const grid = $('pages-grid');
  grid.innerHTML = '';

  state.pages.forEach((page, idx) => {
    const card = document.createElement('div');
    card.className = 'page-card';
    card.dataset.pageId = page.id;
    card.draggable = !state.selectMode;
    if (state.selectedIds.has(page.id)) card.classList.add('selected');

    const imgWrap = document.createElement('div');
    imgWrap.className = 'page-card-img-wrap';
    const img = document.createElement('img');
    img.alt = `Page ${idx + 1}`;
    img.loading = 'lazy';
    getPageThumbUrl(page).then((url) => { img.src = url; });
    imgWrap.appendChild(img);

    if (page.needsReview) {
      const badge = document.createElement('span');
      badge.className = 'page-check-badge';
      badge.textContent = state.t('checkBadge');
      imgWrap.appendChild(badge);
    }

    if (state.selectMode) {
      const circle = document.createElement('span');
      circle.className = 'page-select-circle';
      circle.textContent = state.selectedIds.has(page.id) ? '✓' : '';
      imgWrap.appendChild(circle);
    }

    const num = document.createElement('span');
    num.className = 'page-card-num';
    num.textContent = String(idx + 1);

    card.append(imgWrap, num);

    card.onclick = () => {
      if (state.selectMode) {
        if (state.selectedIds.has(page.id)) state.selectedIds.delete(page.id);
        else state.selectedIds.add(page.id);
        renderGridView();
      } else {
        openSinglePage(page.id);
      }
    };

    // Drag & drop reorder
    card.addEventListener('dragstart', (e) => {
      if (state.selectMode) return e.preventDefault();
      dragPageId = page.id;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => {
      dragPageId = null;
      document.querySelectorAll('.page-card').forEach((c) => c.classList.remove('dragging', 'drag-target'));
    });
    card.addEventListener('dragover', (e) => {
      if (!dragPageId || dragPageId === page.id) return;
      e.preventDefault();
      card.classList.add('drag-target');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drag-target'));
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      card.classList.remove('drag-target');
      if (!dragPageId || dragPageId === page.id) return;
      const fromIdx = state.pages.findIndex((p) => p.id === dragPageId);
      const toIdx = state.pages.findIndex((p) => p.id === page.id);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = state.pages.splice(fromIdx, 1);
      state.pages.splice(toIdx, 0, moved);
      state.pages.forEach((p, i) => { p.order = i; });
      await putPages(state.pages);
      await syncScanMetadata(state.currentScan.id);
      renderGridView();
    });

    grid.appendChild(card);
  });
}

async function deletePagesWithUndo(ids) {
  const removed = state.pages.filter((p) => ids.includes(p.id));
  if (!removed.length) return;
  for (const p of removed) await deletePage(p.id);
  state.pages = state.pages.filter((p) => !ids.includes(p.id));
  state.pages.forEach((p, i) => { p.order = i; });
  await putPages(state.pages);
  state.selectedIds.clear();
  await syncScanMetadata(state.currentScan.id);
  if (state.activeView === 'grid') renderGridView();
  else showView('grid'), renderGridView();

  showToast(state.t('deletedPages', removed.length), {
    actionLabel: state.t('undo'),
    duration: 6000,
    onAction: async () => {
      for (const p of removed) await putPage(p);
      state.pages = await getPagesByScan(state.currentScan.id);
      state.pages.forEach((p, i) => { p.order = i; });
      await putPages(state.pages);
      await syncScanMetadata(state.currentScan.id);
      renderGridView();
    }
  });
}

// ============================================================
// SINGLE PAGE VIEW
// ============================================================
async function openSinglePage(pageId) {
  const page = state.pages.find((p) => p.id === pageId);
  if (!page) return;
  state.currentPageId = pageId;
  const idx = state.pages.findIndex((p) => p.id === pageId);
  $('page-counter').textContent = `${idx + 1} / ${state.pages.length}`;
  $('btn-page-prev').disabled = idx <= 0;
  $('btn-page-next').disabled = idx >= state.pages.length - 1;
  const url = await getPageThumbUrl(page);
  $('page-preview-img').src = url;
  showView('page');
}

// ============================================================
// CAMERA VIEW (Auto Edge Detect + Auto Capture + Blur Warning)
// ============================================================
async function startCamera(targetScanId = null, retakePageId = null) {
  state.cameraTargetScanId = targetScanId;
  state.retakePageId = retakePageId;
  state.cameraCapturedIds = [];
  state.cameraPendingBlurPage = null;
  state.cameraLastQuad = null;
  state.cameraStableSince = 0;
  state.cameraCooldownUntil = Date.now() + 800;

  $('camera-done-label').textContent = state.t('doneCount', 0);
  $('camera-auto-label').textContent = state.cameraAuto ? state.t('autoOn') : state.t('autoOff');
  $('camera-status').textContent = state.t('camPoint');
  $('camera-blur-banner').classList.add('hidden');
  $('camera-last-thumb').classList.add('hidden');

  showView('camera');

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false
    });
    state.cameraStream = stream;
    const video = $('camera-video');
    video.srcObject = stream;
    await video.play();
    loopCameraDetection();
  } catch (err) {
    console.error('Camera error', err);
    showToast(state.t('camError'), { duration: 5000 });
    showView(state.currentScan ? 'grid' : 'home');
  }
}

function stopCamera() {
  if (state.cameraRaf) cancelAnimationFrame(state.cameraRaf);
  state.cameraRaf = null;
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
}

let lastDetectAt = 0;
function loopCameraDetection() {
  const video = $('camera-video');
  const overlay = $('camera-overlay');
  const ctx = overlay.getContext('2d');

  const tick = (now) => {
    if (state.activeView !== 'camera') return;
    if (overlay.width !== overlay.clientWidth || overlay.height !== overlay.clientHeight) {
      overlay.width = overlay.clientWidth;
      overlay.height = overlay.clientHeight;
    }

    if (video.readyState >= 2 && now - lastDetectAt > 180) {
      lastDetectAt = now;
      const det = findDocumentQuad(video);
      ctx.clearRect(0, 0, overlay.width, overlay.height);

      if (det.confidence >= 0.52) {
        ctx.save();
        ctx.beginPath();
        det.quad.forEach((p, i) => {
          const x = p.x * overlay.width;
          const y = p.y * overlay.height;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.fillStyle = 'rgba(255, 216, 77, 0.18)';
        ctx.strokeStyle = '#FFD84D';
        ctx.lineWidth = 4;
        ctx.fill();
        ctx.stroke();
        ctx.restore();

        if (state.cameraAuto && Date.now() > state.cameraCooldownUntil && !state.cameraPendingBlurPage) {
          const dist = quadDistance(det.quad, state.cameraLastQuad);
          state.cameraLastQuad = det.quad;
          if (dist < 0.035) {
            if (!state.cameraStableSince) state.cameraStableSince = now;
            const held = now - state.cameraStableSince;
            $('camera-status').textContent = state.t('camHoldStill');
            if (held > 950) {
              state.cameraStableSince = 0;
              captureCameraFrame(det.quad);
            }
          } else {
            state.cameraStableSince = 0;
            $('camera-status').textContent = state.t('camHoldStill');
          }
        }
      } else {
        state.cameraStableSince = 0;
        if (Date.now() > state.cameraCooldownUntil) {
          $('camera-status').textContent = state.t('camPoint');
        }
      }
    }
    state.cameraRaf = requestAnimationFrame(tick);
  };
  state.cameraRaf = requestAnimationFrame(tick);
}

async function captureCameraFrame(detectedQuad = null) {
  const video = $('camera-video');
  if (!video.videoWidth) return;

  // Flash feedback
  const flash = $('camera-flash');
  flash.classList.add('flash');
  setTimeout(() => flash.classList.remove('flash'), 160);

  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);

  const blurScore = computeBlurScore(c);
  const blob = await canvasToBlob(c, 'image/jpeg', 0.92);
  const det = detectedQuad ? { quad: detectedQuad, confidence: 0.78 } : findDocumentQuad(c);
  if (det.mode === 'omr') {
    $('camera-status').textContent = '✓ Đã bắt 4 góc phiếu (OMR)';
  }

  // If retaking a single page
  if (state.retakePageId) {
    const page = state.pages.find((p) => p.id === state.retakePageId);
    state.retakePageId = null;
    if (page) {
      page.originalBlob = blob;
      page.quad = det.quad;
      page.needsReview = det.confidence < 0.6;
      await processPagePreview(page);
      await syncScanMetadata(page.scanId);
      stopCamera();
      await openSinglePage(page.id);
      return;
    }
  }

  let scanId = state.cameraTargetScanId;
  if (!scanId) {
    const scan = await ensureNewScan();
    scanId = scan.id;
    state.cameraTargetScanId = scanId;
    state.currentScan = scan;
  }

  const existing = await getPagesByScan(scanId);
  const page = {
    id: uid(),
    scanId,
    order: existing.length,
    originalBlob: blob,
    previewBlob: blob,
    quad: det.quad,
    filter: state.settings.defaultFilter,
    contrast: 0,
    rotation: 0,
    needsReview: det.confidence < 0.6,
    annotations: [],
    ocrText: '',
    createdAt: Date.now()
  };

  await putPage(page);
  await processPagePreview(page);
  state.cameraCapturedIds.push(page.id);

  // Update last thumb
  const thumb = $('camera-last-thumb');
  thumb.src = await getPageThumbUrl(page);
  thumb.classList.remove('hidden');
  $('camera-done-label').textContent = state.t('doneCount', state.cameraCapturedIds.length);
  state.cameraCooldownUntil = Date.now() + 1400;

  if (blurScore < 75) {
    state.cameraPendingBlurPage = page;
    $('camera-blur-banner').classList.remove('hidden');
  } else {
    $('camera-status').textContent = state.t('camSavedNext');
  }
}

// ============================================================
// CROP / 4-CORNER EDITOR
// ============================================================
async function openCropEditor(page) {
  state.cropPage = page;
  state.cropImg = await loadImageFromBlob(page.originalBlob);
  state.cropQuad = (page.quad || fullQuad()).map((p) => ({ ...p }));
  showView('crop');
  requestAnimationFrame(drawCropCanvas);
}

function drawCropCanvas() {
  const canvas = $('crop-canvas');
  const stage = $('crop-stage');
  const img = state.cropImg;
  if (!img) return;
  const maxW = Math.max(200, stage.clientWidth - 32);
  const maxH = Math.max(200, stage.clientHeight - 100);
  const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1.5);
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  // Dim outside quad
  const pts = state.cropQuad.map((p) => ({ x: p.x * canvas.width, y: p.y * canvas.height }));
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.42)';
  ctx.beginPath();
  ctx.rect(0, 0, canvas.width, canvas.height);
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 3; i >= 0; i--) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.fill('evenodd');
  ctx.restore();

  // Quad outline
  ctx.save();
  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.closePath();
  ctx.strokeStyle = '#FFD84D';
  ctx.lineWidth = 3.5;
  ctx.stroke();

  // Handles
  pts.forEach((p) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#D9531E';
    ctx.stroke();
  });
  ctx.restore();
}

function getCanvasPointer(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
  };
}

// ============================================================
// FILTER EDITOR
// ============================================================
async function openFilterEditor(page, batchMode = false) {
  state.filterPage = page;
  state.filterBatchMode = batchMode;
  state.filterValue = page.filter || 'document';
  state.filterContrast = page.contrast || 0;
  $('filter-contrast').value = String(state.filterContrast);
  $('filter-contrast-val').textContent = String(state.filterContrast);

  const img = await loadImageFromBlob(page.originalBlob);
  // Pre-warp once into a preview base canvas for super responsive slider updates
  const { warpPerspective, rotateCanvas } = await import('./image-proc.js?v=19');
  let base = warpPerspective(img, page.quad || fullQuad(), 900);
  base = rotateCanvas(base, page.rotation || 0);
  state.filterBaseCanvas = base;

  renderFilterStrip();
  renderFilterPreview();
  showView('filter');
}

async function renderFilterStrip() {
  const strip = $('filter-strip');
  strip.innerHTML = '';
  const { applyFilter } = await import('./image-proc.js?v=19');
  for (const f of FILTER_LIST) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `filter-chip${state.filterValue === f.id ? ' active' : ''}`;
    const c = document.createElement('canvas');
    c.width = 110;
    c.height = 80;
    const ctx = c.getContext('2d');
    ctx.drawImage(state.filterBaseCanvas, 0, 0, c.width, c.height);
    applyFilter(c, f.id, 0);
    const label = document.createElement('span');
    label.textContent = f.label;
    chip.append(c, label);
    chip.onclick = () => {
      state.filterValue = f.id;
      document.querySelectorAll('.filter-chip').forEach((el) => el.classList.remove('active'));
      chip.classList.add('active');
      renderFilterPreview();
    };
    strip.appendChild(chip);
  }
}

async function renderFilterPreview() {
  const out = $('filter-preview-canvas');
  const base = state.filterBaseCanvas;
  if (!base) return;
  out.width = base.width;
  out.height = base.height;
  out.getContext('2d').drawImage(base, 0, 0);
  const { applyFilter } = await import('./image-proc.js?v=19');
  applyFilter(out, state.filterValue, state.filterContrast);
}

// ============================================================
// ANNOTATION EDITOR
// ============================================================
const PEN_COLORS = ['#C9302C', '#1C1C1A', '#1D5FD6', '#1F7A4C', '#FFD84D'];
const HIGHLIGHT_COLORS = ['#FFE066', '#8CE99A', '#74C0FC', '#FFA8A8'];

async function openAnnotationEditor(page) {
  state.annPage = page;
  state.annItems = await hydrateAnnotations(
    (page.annotations || []).map((a) => ({ ...a, points: a.points ? [...a.points] : undefined }))
  );
  state.annSelectedId = null;
  state.annTool = 'pen';
  state.annColor = '#C9302C';
  state.annSize = 'medium';

  const baseCanvas = await renderPageToCanvas(page, { maxDim: 1200, includeAnnotations: false });
  const baseEl = $('ann-base-canvas');
  const drawEl = $('ann-draw-canvas');
  baseEl.width = baseCanvas.width;
  baseEl.height = baseCanvas.height;
  baseEl.getContext('2d').drawImage(baseCanvas, 0, 0);
  drawEl.width = baseCanvas.width;
  drawEl.height = baseCanvas.height;

  renderAnnToolbar();
  redrawAnnotations();
  showView('annotate');
}

function renderAnnToolbar() {
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === state.annTool);
  });
  const hintMap = {
    pen: 'annHintPen',
    highlight: 'annHintHighlight',
    text: 'annHintText',
    sign: 'annHintSign',
    blackout: 'annHintBlackout',
    move: 'annHintMove'
  };
  $('ann-hint').textContent = state.t(hintMap[state.annTool] || 'annHintPen');

  const colors = state.annTool === 'highlight' ? HIGHLIGHT_COLORS : PEN_COLORS;
  if (!colors.includes(state.annColor)) state.annColor = colors[0];
  const colorWrap = $('ann-colors');
  colorWrap.innerHTML = '';
  if (['pen', 'highlight', 'text'].includes(state.annTool)) {
    colors.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `color-dot${state.annColor === hex ? ' active' : ''}`;
      btn.style.background = hex;
      btn.onclick = () => {
        state.annColor = hex;
        renderAnnToolbar();
      };
      colorWrap.appendChild(btn);
    });
  }

  $('ann-sizes').classList.toggle('hidden', !['pen', 'highlight'].includes(state.annTool));
  $('btn-ann-delete-selected').classList.toggle('hidden', !state.annSelectedId);
}

function redrawAnnotations() {
  const c = $('ann-draw-canvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  drawAnnotations(ctx, c.width, c.height, state.annItems, state.annSelectedId);
}

function getStrokeWidthNorm() {
  if (state.annTool === 'highlight') {
    return state.annSize === 'thin' ? 0.024 : state.annSize === 'thick' ? 0.055 : 0.038;
  }
  return state.annSize === 'thin' ? 0.004 : state.annSize === 'thick' ? 0.014 : 0.007;
}

function hitTestAnnotation(pt) {
  for (let i = state.annItems.length - 1; i >= 0; i--) {
    const a = state.annItems[i];
    if (a.type === 'blackout' || a.type === 'signature') {
      if (pt.x >= a.x && pt.x <= a.x + a.w && pt.y >= a.y && pt.y <= a.y + a.h) return a;
    } else if (a.type === 'text') {
      if (pt.x >= a.x - 0.02 && pt.x <= a.x + 0.35 && pt.y >= a.y - 0.01 && pt.y <= a.y + 0.12) return a;
    }
  }
  return null;
}

async function openSignatureModal() {
  const pad = $('sig-pad-canvas');
  pad.getContext('2d').clearRect(0, 0, pad.width, pad.height);
  const sigs = await getSignatures();
  const wrap = $('saved-sigs-wrap');
  const list = $('saved-sigs-list');
  list.innerHTML = '';
  if (sigs.length) {
    wrap.classList.remove('hidden');
    sigs.forEach((sig) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'saved-sig-item';
      const img = document.createElement('img');
      img.src = sig.dataUrl;
      btn.appendChild(img);
      btn.onclick = async () => {
        await addSignatureToAnnotation(sig.dataUrl);
        closeDialog('dlg-signature');
      };
      list.appendChild(btn);
    });
  } else {
    wrap.classList.add('hidden');
  }
  openDialog('dlg-signature');
}

async function addSignatureToAnnotation(dataUrl) {
  const imgEl = await new Promise((resolve) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.src = dataUrl;
  });
  const ratio = imgEl.naturalHeight / Math.max(imgEl.naturalWidth, 1);
  const w = 0.28;
  const h = Math.min(0.25, w * ratio);
  const item = {
    id: uid(),
    type: 'signature',
    dataUrl,
    imgEl,
    x: 0.55,
    y: 0.68,
    w,
    h
  };
  state.annItems.push(item);
  state.annSelectedId = item.id;
  state.annTool = 'move';
  renderAnnToolbar();
  redrawAnnotations();
}

// ============================================================
// OCR MODAL
// ============================================================
async function openOcrModal(page, forceRerun = false) {
  openDialog('dlg-ocr');
  const progWrap = $('ocr-progress-wrap');
  const bar = $('ocr-progress-bar');
  const status = $('ocr-status');
  const ta = $('ocr-textarea');
  $('btn-ocr-copy').textContent = state.t('copy');

  if (page.ocrText && !forceRerun) {
    progWrap.classList.add('hidden');
    ta.value = page.ocrText;
    return;
  }

  progWrap.classList.remove('hidden');
  bar.style.width = '5%';
  status.textContent = state.t('ocrLoading');
  ta.value = '';

  try {
    const canvas = await renderPageToCanvas(page, { maxDim: 1600, includeAnnotations: false });
    const text = await recognizeTextFromCanvas(canvas, {
      lang: 'eng+vie',
      onProgress: (p) => {
        bar.style.width = `${Math.max(8, Math.round(p * 100))}%`;
      }
    });
    page.ocrText = text;
    await putPage(page);
    await syncScanMetadata(page.scanId);
    ta.value = text;
    progWrap.classList.add('hidden');
  } catch (err) {
    status.textContent = err.message || 'OCR failed';
  }
}

// ============================================================
// EXPORT FLOW (PDF / Pictures ZIP / Text + Share API)
// ============================================================
function openExportDialog(targetPages) {
  state.exportTargetPages = targetPages;
  $('export-title').textContent = state.t('exportTitleN', targetPages.length);
  $('export-name').value = state.currentScan ? state.currentScan.title : formatScanDefaultName();
  openDialog('dlg-export');
}

function getActiveSeg(groupId, attr) {
  const btn = $(groupId).querySelector('.seg-btn.active');
  return btn ? btn.dataset[attr] : null;
}

async function runExport() {
  const pages = state.exportTargetPages || [];
  if (!pages.length) return;
  const baseName = sanitizeFilename($('export-name').value);
  const format = getActiveSeg('export-format-group', 'format') || 'pdf';
  const quality = getActiveSeg('export-quality-group', 'quality') || 'best';
  const pageSize = getActiveSeg('export-size-group', 'size') || 'same';
  const searchable = $('export-searchable').checked;
  const splitSize = parseInt($('export-split').value, 10) || 0;

  closeDialog('dlg-export');
  openDialog('dlg-export-progress');
  state.exportCancelRequested = false;

  const fill = $('export-progress-fill');
  const label = $('export-progress-label');
  const setProg = (pct, msg) => {
    fill.style.width = `${Math.min(100, Math.round(pct))}%`;
    if (msg) label.textContent = msg;
  };

  const maxDim = quality === 'best' ? 1800 : quality === 'medium' ? 1280 : 900;
  const jpegQ = quality === 'best' ? 0.88 : quality === 'medium' ? 0.72 : 0.52;

  try {
    state.readyFiles = [];
    if (format === 'text') {
      const texts = [];
      for (let i = 0; i < pages.length; i++) {
        if (state.exportCancelRequested) return closeDialog('dlg-export-progress');
        setProg(((i + 0.5) / pages.length) * 100, `${i + 1} / ${pages.length}`);
        let txt = pages[i].ocrText;
        if (!txt) {
          const canvas = await renderPageToCanvas(pages[i], { maxDim: 1400, includeAnnotations: false });
          txt = await recognizeTextFromCanvas(canvas, { lang: 'eng+vie' });
          pages[i].ocrText = txt;
          await putPage(pages[i]);
        }
        texts.push(`--- Page ${i + 1} ---\n${txt}`);
      }
      const blob = new Blob([texts.join('\n\n')], { type: 'text/plain;charset=utf-8' });
      state.readyFiles.push({ blob, name: `${baseName}.txt` });
    } else if (format === 'pictures') {
      const zipEntries = [];
      for (let i = 0; i < pages.length; i++) {
        if (state.exportCancelRequested) return closeDialog('dlg-export-progress');
        setProg(((i + 1) / pages.length) * 95, `${i + 1} / ${pages.length}`);
        const canvas = await renderPageToCanvas(pages[i], { maxDim, includeAnnotations: true });
        const blob = await canvasToBlob(canvas, 'image/jpeg', jpegQ);
        if (pages.length === 1) {
          state.readyFiles.push({ blob, name: `${baseName}.jpg` });
        } else {
          zipEntries.push({
            name: `${baseName}-${String(i + 1).padStart(2, '0')}.jpg`,
            bytes: new Uint8Array(await blob.arrayBuffer())
          });
        }
      }
      if (zipEntries.length) {
        state.readyFiles.push({ blob: buildZip(zipEntries), name: `${baseName}.zip` });
      }
    } else {
      // PDF export (with optional split)
      const rendered = [];
      for (let i = 0; i < pages.length; i++) {
        if (state.exportCancelRequested) return closeDialog('dlg-export-progress');
        setProg(((i + 0.5) / pages.length) * 90, `${i + 1} / ${pages.length}`);
        const canvas = await renderPageToCanvas(pages[i], { maxDim, includeAnnotations: true });
        const blob = await canvasToBlob(canvas, 'image/jpeg', jpegQ);
        const jpegBytes = new Uint8Array(await blob.arrayBuffer());
        let text = pages[i].ocrText || '';
        if (searchable && !text) {
          try {
            text = await recognizeTextFromCanvas(canvas, { lang: 'eng+vie' });
            pages[i].ocrText = text;
            await putPage(pages[i]);
          } catch {
            text = '';
          }
        }
        rendered.push({ jpegBytes, width: canvas.width, height: canvas.height, text: searchable ? text : '' });
      }

      if (splitSize > 0 && rendered.length > splitSize) {
        let part = 1;
        for (let i = 0; i < rendered.length; i += splitSize) {
          const slice = rendered.slice(i, i + splitSize);
          const pdfBlob = buildPdf(slice, { pageSize });
          state.readyFiles.push({ blob: pdfBlob, name: `${baseName} (part ${part++}).pdf` });
        }
      } else {
        const pdfBlob = buildPdf(rendered, { pageSize });
        state.readyFiles.push({ blob: pdfBlob, name: `${baseName}.pdf` });
      }
    }

    setProg(100);
    closeDialog('dlg-export-progress');
    const summary = state.readyFiles.map((f) => `${f.name} (${formatBytes(f.blob.size)})`).join('\n');
    $('export-ready-info').textContent = summary;
    $('export-ready-info').style.whiteSpace = 'pre-line';
    const canShare = typeof navigator.canShare === 'function' && state.readyFiles.length > 0;
    $('btn-ready-share').classList.toggle('hidden', !canShare);
    openDialog('dlg-export-ready');
  } catch (err) {
    closeDialog('dlg-export-progress');
    showToast(err.message || 'Export error', { duration: 5000 });
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ============================================================
// EVENT WIRING
// ============================================================
function bindSegGroup(groupId, onChange = () => {}) {
  const group = $(groupId);
  group.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      group.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      onChange(btn);
    });
  });
}

function initEvents() {
  // Dialog close buttons
  document.querySelectorAll('[data-close-dlg]').forEach((btn) => {
    btn.addEventListener('click', () => closeDialog(btn.dataset.closeDlg));
  });

  // Home buttons
  $('btn-home-tools').onclick = () => openDialog('dlg-tools');
  $('btn-home-settings').onclick = () => {
    $('settings-lang-group').querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.lang === state.settings.lang);
    });
    $('settings-default-filter').value = state.settings.defaultFilter;
    openDialog('dlg-settings');
  };
  $('btn-scan-camera').onclick = (e) => { e.stopPropagation(); startCamera(null, null); };
  $('btn-choose-pictures').onclick = (e) => { e.stopPropagation(); $('file-input').click(); };
  $('home-dropzone').onclick = () => $('file-input').click();
  $('home-search').addEventListener('input', renderHomeList);
  $('btn-scans-clear-all').onclick = async () => {
    const ok = await showConfirm({
      title: 'Xóa toàn bộ bản quét?',
      message: state.t('confirmClearAll'),
      confirmLabel: 'Xóa hết',
      cancelLabel: state.t('cancel'),
      danger: true
    });
    if (!ok) return;
    await clearAllData();
    state.scans = [];
    state.currentScan = null;
    state.pages = [];
    showToast(state.t('scanDeleted'));
    await refreshHome();
  };

  $('file-input').addEventListener('change', async (e) => {
    await handleFilesImport(e.target.files);
    e.target.value = '';
  });

  $('replace-file-input').addEventListener('change', async (e) => {
    if (state.currentPageId && e.target.files?.length) {
      state.retakePageId = state.currentPageId;
      await handleFilesImport([e.target.files[0]]);
    }
    e.target.value = '';
  });

  // Drag & drop files anywhere on window
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragDepth++;
      $('home-dropzone').classList.add('drag-over');
      if (state.activeView !== 'camera') $('global-drop-overlay').classList.remove('hidden');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      $('home-dropzone').classList.remove('drag-over');
      $('global-drop-overlay').classList.add('hidden');
    }
  });
  window.addEventListener('drop', async (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      dragDepth = 0;
      $('home-dropzone').classList.remove('drag-over');
      $('global-drop-overlay').classList.add('hidden');
      await handleFilesImport(e.dataTransfer.files);
    }
  });

  // Settings
  bindSegGroup('settings-lang-group', (btn) => {
    state.settings.lang = btn.dataset.lang;
    saveSettings(state.settings);
    state.t = createTranslator(state.settings.lang);
    applyDomTranslations(state.settings.lang);
    renderHomeList();
    if (state.activeView === 'grid') renderGridView();
  });
  $('settings-default-filter').addEventListener('change', (e) => {
    state.settings.defaultFilter = e.target.value;
    saveSettings(state.settings);
  });
  $('btn-clear-all-data').onclick = async () => {
    const ok = await showConfirm({
      title: 'Xóa toàn bộ dữ liệu?',
      message: state.t('confirmClearAll'),
      confirmLabel: 'Xóa hết',
      cancelLabel: state.t('cancel'),
      danger: true
    });
    if (!ok) return;
    await clearAllData();
    state.scans = [];
    state.currentScan = null;
    state.pages = [];
    closeDialog('dlg-settings');
    await refreshHome();
    showView('home');
  };

  // Camera
  $('btn-camera-close').onclick = () => {
    stopCamera();
    if (state.cameraTargetScanId) openScan(state.cameraTargetScanId);
    else showView('home');
  };
  $('btn-camera-auto').onclick = () => {
    state.cameraAuto = !state.cameraAuto;
    $('camera-auto-label').textContent = state.cameraAuto ? state.t('autoOn') : state.t('autoOff');
  };
  $('btn-camera-shutter').onclick = () => captureCameraFrame(null);
  $('btn-camera-done').onclick = async () => {
    stopCamera();
    if (state.cameraTargetScanId) {
      await syncScanMetadata(state.cameraTargetScanId);
      await openScan(state.cameraTargetScanId);
    } else {
      showView('home');
    }
  };
  $('btn-camera-last').onclick = async () => {
    if (state.cameraTargetScanId && state.cameraCapturedIds.length) {
      stopCamera();
      await syncScanMetadata(state.cameraTargetScanId);
      await openScan(state.cameraTargetScanId);
    }
  };
  $('btn-blur-keep').onclick = () => {
    state.cameraPendingBlurPage = null;
    $('camera-blur-banner').classList.add('hidden');
    $('camera-status').textContent = state.t('camSavedNext');
  };
  $('btn-blur-retake').onclick = async () => {
    const p = state.cameraPendingBlurPage;
    state.cameraPendingBlurPage = null;
    $('camera-blur-banner').classList.add('hidden');
    if (p) {
      await deletePage(p.id);
      state.cameraCapturedIds = state.cameraCapturedIds.filter((id) => id !== p.id);
      $('camera-done-label').textContent = state.t('doneCount', state.cameraCapturedIds.length);
    }
    state.cameraCooldownUntil = Date.now() + 500;
  };

  // Grid view
  $('btn-grid-back').onclick = async () => {
    await refreshHome();
    showView('home');
  };
  $('grid-title-input').addEventListener('change', async (e) => {
    if (!state.currentScan) return;
    state.currentScan.title = e.target.value.trim() || formatScanDefaultName();
    state.currentScan.updatedAt = Date.now();
    await putScan(state.currentScan);
  });
  $('btn-grid-select').onclick = () => {
    state.selectMode = !state.selectMode;
    if (!state.selectMode) state.selectedIds.clear();
    renderGridView();
  };
  $('btn-grid-check-crops').onclick = () => {
    const p = state.pages.find((pg) => pg.needsReview);
    if (p) openCropEditor(p);
  };
  $('btn-grid-export').onclick = () => openExportDialog(state.pages);
  $('btn-grid-camera').onclick = () => startCamera(state.currentScan?.id || null, null);
  $('btn-grid-add').onclick = () => $('file-input').click();

  // Selection mode actions
  $('btn-sel-rotate').onclick = async () => {
    const sel = state.pages.filter((p) => state.selectedIds.has(p.id));
    if (!sel.length) return showToast(state.t('selectAtLeastOne'));
    for (const p of sel) {
      p.rotation = ((p.rotation || 0) + 90) % 360;
      await processPagePreview(p);
    }
    await syncScanMetadata(state.currentScan.id);
    renderGridView();
  };
  $('btn-sel-filter').onclick = () => {
    const sel = state.pages.filter((p) => state.selectedIds.has(p.id));
    if (!sel.length) return showToast(state.t('selectAtLeastOne'));
    openFilterEditor(sel[0], true);
  };
  $('btn-sel-move').onclick = () => {
    if (!state.selectedIds.size) return showToast(state.t('selectAtLeastOne'));
    $('move-position').max = String(state.pages.length);
    $('move-position').value = '1';
    openDialog('dlg-move-pages');
  };
  $('btn-move-confirm').onclick = async () => {
    const targetPos = Math.max(1, Math.min(state.pages.length, parseInt($('move-position').value, 10) || 1)) - 1;
    const selected = state.pages.filter((p) => state.selectedIds.has(p.id));
    const rest = state.pages.filter((p) => !state.selectedIds.has(p.id));
    rest.splice(Math.min(targetPos, rest.length), 0, ...selected);
    rest.forEach((p, i) => { p.order = i; });
    state.pages = rest;
    await putPages(state.pages);
    closeDialog('dlg-move-pages');
    renderGridView();
  };
  $('btn-sel-combine').onclick = async () => {
    const sel = state.pages.filter((p) => state.selectedIds.has(p.id));
    if (sel.length !== 2) return showToast(state.t('selectTwoToCombine'));
    const combinedBlob = await combineTwoPagesToA4(sel[0], sel[1]);
    const newPage = {
      id: uid(),
      scanId: state.currentScan.id,
      order: state.pages.length,
      originalBlob: combinedBlob,
      previewBlob: combinedBlob,
      quad: fullQuad(),
      filter: 'original',
      contrast: 0,
      rotation: 0,
      needsReview: false,
      annotations: [],
      ocrText: '',
      createdAt: Date.now()
    };
    await putPage(newPage);
    state.selectMode = false;
    state.selectedIds.clear();
    await syncScanMetadata(state.currentScan.id);
    renderGridView();
    showToast(state.t('combinedAdded'));
  };
  $('btn-sel-delete').onclick = () => {
    if (!state.selectedIds.size) return showToast(state.t('selectAtLeastOne'));
    deletePagesWithUndo(Array.from(state.selectedIds));
  };

  // Single page view
  $('btn-page-back').onclick = async () => {
    await syncScanMetadata(state.currentScan.id);
    renderGridView();
    showView('grid');
  };
  $('btn-page-prev').onclick = () => {
    const idx = state.pages.findIndex((p) => p.id === state.currentPageId);
    if (idx > 0) openSinglePage(state.pages[idx - 1].id);
  };
  $('btn-page-next').onclick = () => {
    const idx = state.pages.findIndex((p) => p.id === state.currentPageId);
    if (idx < state.pages.length - 1) openSinglePage(state.pages[idx + 1].id);
  };
  $('btn-page-crop').onclick = () => {
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openCropEditor(p);
  };
  $('btn-page-filter').onclick = () => {
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openFilterEditor(p, false);
  };
  $('btn-page-rotate').onclick = async () => {
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (!p) return;
    p.rotation = ((p.rotation || 0) + 90) % 360;
    await processPagePreview(p);
    await syncScanMetadata(p.scanId);
    openSinglePage(p.id);
  };
  $('btn-page-delete').onclick = () => {
    if (state.currentPageId) deletePagesWithUndo([state.currentPageId]);
  };
  $('btn-page-more').onclick = () => {
    const idx = state.pages.findIndex((p) => p.id === state.currentPageId);
    $('dlg-more-page-title').textContent = `Trang ${idx + 1}`;
    openDialog('dlg-more-page');
  };

  // More page sheet actions
  $('act-page-annotate').onclick = () => {
    closeDialog('dlg-more-page');
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openAnnotationEditor(p);
  };
  $('act-page-ocr').onclick = () => {
    closeDialog('dlg-more-page');
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openOcrModal(p);
  };
  $('act-page-export').onclick = () => {
    closeDialog('dlg-more-page');
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openExportDialog([p]);
  };
  $('act-page-retake').onclick = () => {
    closeDialog('dlg-more-page');
    startCamera(state.currentScan?.id, state.currentPageId);
  };
  $('act-page-replace').onclick = () => {
    closeDialog('dlg-more-page');
    $('replace-file-input').click();
  };
  $('act-page-copy').onclick = async () => {
    closeDialog('dlg-more-page');
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (!p) return;
    const copy = {
      ...p,
      id: uid(),
      order: state.pages.length,
      annotations: (p.annotations || []).map((a) => ({ ...a, id: uid() })),
      createdAt: Date.now()
    };
    await putPage(copy);
    await syncScanMetadata(p.scanId);
    renderGridView();
    showView('grid');
    showToast(state.t('pageDuplicated'));
  };

  // Crop canvas pointer events
  const cropCanvas = $('crop-canvas');
  cropCanvas.addEventListener('pointerdown', (e) => {
    const pt = getCanvasPointer(cropCanvas, e);
    let bestIdx = -1;
    let bestDist = 0.08;
    state.cropQuad.forEach((p, i) => {
      const d = Math.hypot(p.x - pt.x, p.y - pt.y);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    });
    if (bestIdx >= 0) {
      state.cropDragIdx = bestIdx;
      cropCanvas.setPointerCapture(e.pointerId);
    }
  });
  cropCanvas.addEventListener('pointermove', (e) => {
    if (state.cropDragIdx < 0) return;
    const pt = getCanvasPointer(cropCanvas, e);
    state.cropQuad[state.cropDragIdx] = pt;
    drawCropCanvas();
  });
  cropCanvas.addEventListener('pointerup', () => { state.cropDragIdx = -1; });
  $('btn-crop-find').onclick = () => {
    if (!state.cropImg) return;
    state.cropQuad = findDocumentQuad(state.cropImg).quad;
    drawCropCanvas();
  };
  $('btn-crop-whole').onclick = () => {
    state.cropQuad = fullQuad();
    drawCropCanvas();
  };
  $('btn-crop-cancel').onclick = () => {
    if (state.currentPageId) openSinglePage(state.currentPageId);
    else showView('grid');
  };
  $('btn-crop-done').onclick = async () => {
    const p = state.cropPage;
    if (!p) return;
    p.quad = state.cropQuad;
    p.needsReview = false;
    await processPagePreview(p);
    await syncScanMetadata(p.scanId);
    renderGridView();
    showView('grid');
  };

  // Filter editor
  $('filter-contrast').addEventListener('input', (e) => {
    state.filterContrast = parseInt(e.target.value, 10) || 0;
    $('filter-contrast-val').textContent = String(state.filterContrast);
    renderFilterPreview();
  });
  $('btn-filter-cancel').onclick = () => {
    if (state.currentPageId) openSinglePage(state.currentPageId);
    else showView('grid');
  };
  $('btn-filter-done').onclick = async () => {
    const targets = state.filterBatchMode
      ? state.pages.filter((p) => state.selectedIds.has(p.id))
      : [state.filterPage];
    for (const p of targets) {
      if (!p) continue;
      p.filter = state.filterValue;
      p.contrast = state.filterContrast;
      await processPagePreview(p);
    }
    await syncScanMetadata(state.currentScan.id);
    if (state.filterBatchMode) {
      renderGridView();
      showView('grid');
    } else {
      await openSinglePage(state.filterPage.id);
    }
  };
  $('btn-filter-all').onclick = async () => {
    for (const p of state.pages) {
      p.filter = state.filterValue;
      p.contrast = state.filterContrast;
      await processPagePreview(p);
    }
    await syncScanMetadata(state.currentScan.id);
    showToast(state.t('appliedAll'));
    renderGridView();
    showView('grid');
  };

  // Annotation editor
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.annTool = btn.dataset.tool;
      state.annSelectedId = null;
      if (state.annTool === 'sign') openSignatureModal();
      renderAnnToolbar();
      redrawAnnotations();
    });
  });
  document.querySelectorAll('.size-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.annSize = btn.dataset.size;
      document.querySelectorAll('.size-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  $('btn-ann-undo').onclick = () => {
    state.annItems.pop();
    state.annSelectedId = null;
    renderAnnToolbar();
    redrawAnnotations();
  };
  $('btn-ann-delete-selected').onclick = () => {
    state.annItems = state.annItems.filter((a) => a.id !== state.annSelectedId);
    state.annSelectedId = null;
    renderAnnToolbar();
    redrawAnnotations();
  };
  $('btn-ann-cancel').onclick = () => openSinglePage(state.annPage.id);
  $('btn-ann-save').onclick = async () => {
    const p = state.annPage;
    // Strip transient HTMLImageElement before saving to IndexedDB
    p.annotations = state.annItems.map(({ imgEl, ...rest }) => rest);
    await processPagePreview(p);
    await syncScanMetadata(p.scanId);
    showToast(state.t('savedToast'));
    await openSinglePage(p.id);
  };

  const annCanvas = $('ann-draw-canvas');
  annCanvas.addEventListener('pointerdown', (e) => {
    const pt = getCanvasPointer(annCanvas, e);
    if (state.annTool === 'pen' || state.annTool === 'highlight') {
      const item = {
        id: uid(),
        type: state.annTool,
        color: state.annColor,
        size: getStrokeWidthNorm(),
        points: [pt]
      };
      state.annItems.push(item);
      state.annDrawing = item;
      annCanvas.setPointerCapture(e.pointerId);
      redrawAnnotations();
    } else if (state.annTool === 'blackout') {
      const item = { id: uid(), type: 'blackout', x: pt.x, y: pt.y, w: 0.01, h: 0.01 };
      state.annItems.push(item);
      state.annDrawing = item;
      annCanvas.setPointerCapture(e.pointerId);
      redrawAnnotations();
    } else if (state.annTool === 'text') {
      state.annPendingTextPos = pt;
      $('add-text-input').value = '';
      openDialog('dlg-add-text');
    } else if (state.annTool === 'move') {
      const hit = hitTestAnnotation(pt);
      state.annSelectedId = hit ? hit.id : null;
      if (hit) {
        state.annDragOffset = { dx: pt.x - hit.x, dy: pt.y - hit.y };
        annCanvas.setPointerCapture(e.pointerId);
      }
      renderAnnToolbar();
      redrawAnnotations();
    }
  });
  annCanvas.addEventListener('pointermove', (e) => {
    const pt = getCanvasPointer(annCanvas, e);
    if (state.annDrawing) {
      if (state.annDrawing.type === 'pen' || state.annDrawing.type === 'highlight') {
        state.annDrawing.points.push(pt);
      } else if (state.annDrawing.type === 'blackout') {
        state.annDrawing.w = Math.max(0.01, pt.x - state.annDrawing.x);
        state.annDrawing.h = Math.max(0.01, pt.y - state.annDrawing.y);
      }
      redrawAnnotations();
    } else if (state.annTool === 'move' && state.annSelectedId && state.annDragOffset) {
      const item = state.annItems.find((a) => a.id === state.annSelectedId);
      if (item) {
        item.x = Math.max(0, Math.min(0.95, pt.x - state.annDragOffset.dx));
        item.y = Math.max(0, Math.min(0.95, pt.y - state.annDragOffset.dy));
        redrawAnnotations();
      }
    }
  });
  annCanvas.addEventListener('pointerup', () => {
    state.annDrawing = null;
    state.annDragOffset = null;
  });

  $('btn-add-text-confirm').onclick = () => {
    const txt = ($('add-text-input').value || '').trim();
    if (txt && state.annPendingTextPos) {
      const item = {
        id: uid(),
        type: 'text',
        text: txt,
        color: state.annColor,
        fontSize: 0.03,
        x: Math.min(0.75, state.annPendingTextPos.x),
        y: Math.min(0.9, state.annPendingTextPos.y)
      };
      state.annItems.push(item);
      state.annSelectedId = item.id;
      state.annTool = 'move';
      renderAnnToolbar();
      redrawAnnotations();
    }
    closeDialog('dlg-add-text');
  };

  // Signature pad
  const sigPad = $('sig-pad-canvas');
  const sigCtx = sigPad.getContext('2d');
  sigPad.addEventListener('pointerdown', (e) => {
    state.sigPadDrawing = true;
    const r = sigPad.getBoundingClientRect();
    sigCtx.beginPath();
    sigCtx.moveTo(((e.clientX - r.left) / r.width) * sigPad.width, ((e.clientY - r.top) / r.height) * sigPad.height);
    sigPad.setPointerCapture(e.pointerId);
  });
  sigPad.addEventListener('pointermove', (e) => {
    if (!state.sigPadDrawing) return;
    const r = sigPad.getBoundingClientRect();
    sigCtx.lineWidth = 4;
    sigCtx.lineCap = 'round';
    sigCtx.lineJoin = 'round';
    sigCtx.strokeStyle = '#111111';
    sigCtx.lineTo(((e.clientX - r.left) / r.width) * sigPad.width, ((e.clientY - r.top) / r.height) * sigPad.height);
    sigCtx.stroke();
  });
  sigPad.addEventListener('pointerup', () => { state.sigPadDrawing = false; });
  $('btn-sig-clear').onclick = () => sigCtx.clearRect(0, 0, sigPad.width, sigPad.height);
  $('btn-sig-save').onclick = async () => {
    const dataUrl = sigPad.toDataURL('image/png');
    await putSignature({ id: uid(), dataUrl, createdAt: Date.now() });
    await addSignatureToAnnotation(dataUrl);
    closeDialog('dlg-signature');
  };

  // OCR modal
  $('btn-ocr-rerun').onclick = () => {
    const p = state.pages.find((pg) => pg.id === state.currentPageId);
    if (p) openOcrModal(p, true);
  };
  $('btn-ocr-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('ocr-textarea').value);
      $('btn-ocr-copy').textContent = state.t('copied');
      setTimeout(() => { $('btn-ocr-copy').textContent = state.t('copy'); }, 1800);
    } catch {
      $('ocr-textarea').select();
      document.execCommand('copy');
    }
  };

  // Export modal
  bindSegGroup('export-format-group', (btn) => {
    $('export-pdf-only').classList.toggle('hidden', btn.dataset.format !== 'pdf');
  });
  bindSegGroup('export-quality-group');
  bindSegGroup('export-size-group');
  $('btn-export-create').onclick = runExport;
  $('btn-export-cancel').onclick = () => { state.exportCancelRequested = true; };
  const markCurrentScanExported = async () => {
    if (!state.currentScan) return;
    state.currentScan.exportedAt = Date.now();
    await putScan(state.currentScan);
  };
  $('btn-ready-save').onclick = async () => {
    state.readyFiles.forEach((f) => downloadBlob(f.blob, f.name));
    await markCurrentScanExported();
    showToast('Đã tải về. Bạn có thể bấm Xóa để dọn gọn.');
  };
  $('btn-ready-share').onclick = async () => {
    try {
      const files = state.readyFiles.map((f) => new File([f.blob], f.name, { type: f.blob.type }));
      if (navigator.canShare && navigator.canShare({ files })) {
        await navigator.share({ files, title: state.currentScan?.title || 'Scan' });
      } else {
        state.readyFiles.forEach((f) => downloadBlob(f.blob, f.name));
      }
      await markCurrentScanExported();
    } catch (err) {
      if (err?.name !== 'AbortError') showToast(err.message || 'Share failed');
    }
  };
  $('btn-ready-delete').onclick = async () => {
    if (!state.currentScan) return closeDialog('dlg-export-ready');
    if (!(await confirmDeleteScan(state.currentScan))) return;
    const id = state.currentScan.id;
    closeDialog('dlg-export-ready');
    await deleteScan(id);
    state.currentScan = null;
    state.pages = [];
    showToast(state.t('scanDeleted'));
    await refreshHome();
    showView('home');
  };

  // Import preview modal
  bindSegGroup('import-filter-group', (btn) => {
    if (!state.pendingImport) return;
    state.pendingImport.filter = btn.dataset.filter;
    renderImportPreviewCanvas();
  });
  bindSegGroup('import-paper-group', (btn) => {
    if (!state.pendingImport) return;
    state.pendingImport.paperSize = btn.dataset.paper;
    renderImportPreviewCanvas();
  });
  $('import-contrast').addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10) || 0;
    $('import-contrast-val').textContent = String(val);
    if (state.pendingImport) {
      state.pendingImport.contrast = val;
      renderImportPreviewCanvas();
    }
  });
  $('import-auto-crop').addEventListener('change', (e) => {
    if (state.pendingImport) {
      state.pendingImport.autoCrop = e.target.checked;
      renderImportPreviewCanvas();
    }
  });
  // Import preview corner editing controls
  const importCanvas = $('import-preview-canvas');
  const toggleImportCornerUI = (editing) => {
    const btn = $('btn-import-edit-corners');
    btn.textContent = editing ? '✓ Xong cắt góc' : '✂ Chỉnh 4 góc';
    btn.classList.toggle('active', editing);
    $('btn-import-reset-corners').classList.toggle('hidden', !editing);
    $('btn-import-full-corners').classList.toggle('hidden', !editing);
  };
  $('btn-import-edit-corners').onclick = async () => {
    const pi = state.pendingImport;
    if (!pi) return;
    if (pi.editCorners) {
      // Finish editing: rebuild cropped base canvas from adjusted quad
      const cached = pi.cache.get(pi.selectedIdx);
      if (cached) {
        const { warpPerspective } = await import('./image-proc.js?v=19');
        cached.baseCropped = warpPerspective(cached.img, cached.quad, 900);
        cached.customEdited = true;
        pi.autoCrop = true;
        $('import-auto-crop').checked = true;
      }
      pi.editCorners = false;
    } else {
      pi.editCorners = true;
    }
    toggleImportCornerUI(pi.editCorners);
    renderImportPreviewCanvas();
  };
  $('btn-import-reset-corners').onclick = () => {
    const pi = state.pendingImport;
    const cached = pi?.cache.get(pi.selectedIdx);
    if (!cached) return;
    cached.quad = findDocumentQuad(cached.img).quad.map((p) => ({ ...p }));
    renderImportPreviewCanvas();
  };
  $('btn-import-full-corners').onclick = () => {
    const pi = state.pendingImport;
    const cached = pi?.cache.get(pi.selectedIdx);
    if (!cached) return;
    cached.quad = fullQuad();
    renderImportPreviewCanvas();
  };
  importCanvas.addEventListener('pointerdown', (e) => {
    const pi = state.pendingImport;
    if (!pi || !pi.editCorners) return;
    const cached = pi.cache.get(pi.selectedIdx);
    if (!cached) return;
    const pt = getCanvasPointer(importCanvas, e);
    let bestIdx = -1;
    let bestDist = 0.09;
    cached.quad.forEach((p, i) => {
      const d = Math.hypot(p.x - pt.x, p.y - pt.y);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    });
    if (bestIdx >= 0) {
      pi.dragIdx = bestIdx;
      importCanvas.setPointerCapture(e.pointerId);
    }
  });
  importCanvas.addEventListener('pointermove', (e) => {
    const pi = state.pendingImport;
    if (!pi || !pi.editCorners || pi.dragIdx < 0) return;
    const cached = pi.cache.get(pi.selectedIdx);
    if (!cached) return;
    cached.quad[pi.dragIdx] = getCanvasPointer(importCanvas, e);
    cached.customEdited = true;
    renderImportPreviewCanvas();
  });
  importCanvas.addEventListener('pointerup', () => {
    if (state.pendingImport) state.pendingImport.dragIdx = -1;
  });

  const cancelImportPreview = () => {
    closeDialog('dlg-import-preview');
    cleanupPendingImport();
  };
  $('btn-import-cancel').onclick = cancelImportPreview;
  $('btn-import-preview-close').onclick = cancelImportPreview;
  $('btn-import-apply').onclick = commitPendingImport;
}

// Service Worker registration for offline support
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// Boot
applyDomTranslations(state.settings.lang);
initEvents();
refreshHome();
