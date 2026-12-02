import { clusterBoxesIntoRows, extractCounterFromLines, extractSerialFromLines } from './ocrParsers.js';

let tesseractWorkerPromise = null;
let zxingModulePromise = null;

async function getOcrWorker() {
  if (tesseractWorkerPromise) return tesseractWorkerPromise;
  tesseractWorkerPromise = (async () => {
    if (navigator.onLine === false) return null;
    const mod = await import('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js');
    const createWorker = mod.createWorker || mod.default?.createWorker;
    if (!createWorker) return null;
    const worker = await createWorker('rus+eng', 1, {
      logger: () => {}
    });
    return worker;
  })().catch(() => {
    tesseractWorkerPromise = null;
    return null;
  });
  return tesseractWorkerPromise;
}

export async function getZxingBrowser() {
  if (zxingModulePromise) return zxingModulePromise;
  zxingModulePromise = import('https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm').catch(() => {
    zxingModulePromise = null;
    return null;
  });
  return zxingModulePromise;
}

function loadImageFromFileOrBlob(fileOrBlob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(fileOrBlob);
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

function canvasToJpegBlob(canvas, quality = 0.84) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
  });
}

/**
 * Generates 3 variants from a raw image file/blob:
 * - SCAN_BW: illumination-normalized adaptive B&W scan (similar to Android DOCUMENT_SCAN_BW)
 * - COLOR: clarity-boosted color image
 * - ORIGINAL: resized clean JPEG
 */
export async function processCapturedDocument(fileOrBlob, maxDim = 1600) {
  const img = await loadImageFromFileOrBlob(fileOrBlob);
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));

  // Base original canvas
  const origCanvas = document.createElement('canvas');
  origCanvas.width = w;
  origCanvas.height = h;
  const origCtx = origCanvas.getContext('2d');
  origCtx.drawImage(img, 0, 0, w, h);

  // Color enhanced canvas
  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = w;
  colorCanvas.height = h;
  const colorCtx = colorCanvas.getContext('2d');
  colorCtx.filter = 'contrast(1.16) saturate(1.06) brightness(1.04)';
  colorCtx.drawImage(origCanvas, 0, 0);
  colorCtx.filter = 'none';

  // B&W Scan illumination-flattened canvas
  const bwCanvas = document.createElement('canvas');
  bwCanvas.width = w;
  bwCanvas.height = h;
  const bwCtx = bwCanvas.getContext('2d');
  bwCtx.drawImage(origCanvas, 0, 0);

  // Estimate local paper background using downscaled blur canvas
  const bgW = Math.max(16, Math.round(w / 24));
  const bgH = Math.max(16, Math.round(h / 24));
  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = bgW;
  smallCanvas.height = bgH;
  const smallCtx = smallCanvas.getContext('2d');
  smallCtx.drawImage(origCanvas, 0, 0, bgW, bgH);

  const bgUpCanvas = document.createElement('canvas');
  bgUpCanvas.width = w;
  bgUpCanvas.height = h;
  const bgUpCtx = bgUpCanvas.getContext('2d');
  bgUpCtx.imageSmoothingEnabled = true;
  bgUpCtx.drawImage(smallCanvas, 0, 0, w, h);

  const srcData = bwCtx.getImageData(0, 0, w, h);
  const bgData = bgUpCtx.getImageData(0, 0, w, h);
  const px = srcData.data;
  const bgPx = bgData.data;

  const whiteClip = 220;
  const blackKnee = 135;

  for (let i = 0; i < px.length; i += 4) {
    const luma = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const bgLuma = Math.max(40, 0.299 * bgPx[i] + 0.587 * bgPx[i + 1] + 0.114 * bgPx[i + 2]);
    let norm = Math.min(255, (luma / bgLuma) * 238);
    if (norm >= whiteClip) {
      norm = 255;
    } else if (norm < blackKnee) {
      norm = Math.max(0, (norm / blackKnee) * 110);
    } else {
      norm = 110 + ((norm - blackKnee) / (whiteClip - blackKnee)) * 145;
    }
    const v = Math.round(Math.max(0, Math.min(255, norm)));
    px[i] = v;
    px[i + 1] = v;
    px[i + 2] = v;
  }
  bwCtx.putImageData(srcData, 0, 0);

  const [bwBlob, colorBlob, origBlob] = await Promise.all([
    canvasToJpegBlob(bwCanvas, 0.84),
    canvasToJpegBlob(colorCanvas, 0.84),
    canvasToJpegBlob(origCanvas, 0.85)
  ]);

  return {
    width: w,
    height: h,
    variants: {
      SCAN_BW: bwBlob,
      COLOR: colorBlob,
      ORIGINAL: origBlob
    }
  };
}

export async function runAvrOcrAnalysis(blob) {
  const worker = await getOcrWorker();
  if (!worker) return { counter: null, serial: null, offline: true };
  try {
    const result = await worker.recognize(blob);
    const words = (result?.data?.words || []).map((w) => ({
      text: w.text,
      left: w.bbox?.x0 ?? 0,
      top: w.bbox?.y0 ?? 0,
      right: w.bbox?.x1 ?? 0,
      bottom: w.bbox?.y1 ?? 0
    }));
    const clusteredLines = clusterBoxesIntoRows(words);
    const rawLines = (result?.data?.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const lines = clusteredLines.length > 0 ? clusteredLines : rawLines;
    const counter = extractCounterFromLines(lines) || extractCounterFromLines(rawLines);
    const serial = extractSerialFromLines(lines) || extractSerialFromLines(rawLines);
    return { counter, serial, lines, offline: false };
  } catch {
    return { counter: null, serial: null, offline: false };
  }
}

export async function recognizeCounterInCropRect(blob, normRect) {
  const img = await loadImageFromFileOrBlob(blob);
  const sx = Math.max(0, Math.round(normRect.x * img.naturalWidth));
  const sy = Math.max(0, Math.round(normRect.y * img.naturalHeight));
  const sw = Math.max(20, Math.round(normRect.w * img.naturalWidth));
  const sh = Math.max(20, Math.round(normRect.h * img.naturalHeight));

  const scale = 2.5;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * scale);
  c.height = Math.round(sh * scale);
  const ctx = c.getContext('2d');
  ctx.filter = 'grayscale(1) contrast(1.4)';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);

  const cropBlob = await canvasToJpegBlob(c, 0.92);
  const worker = await getOcrWorker();
  if (!worker) return null;
  try {
    const res = await worker.recognize(cropBlob);
    const text = String(res?.data?.text || '').trim();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const structured = extractCounterFromLines(lines);
    if (structured) return structured.value;
    const digitsMatches = [...text.matchAll(/\b(\d{1,3}(?:[\s.]\d{3})+|\d{1,9})\b/g)];
    if (digitsMatches.length > 0) {
      const nums = digitsMatches
        .map((m) => m[1].replace(/\D+/g, ''))
        .filter((d) => d.length >= 1 && d.length <= 9);
      if (nums.length > 0) {
        return nums.sort((a, b) => Number(b) - Number(a))[0];
      }
    }
    return null;
  } catch {
    return null;
  }
}
