/**
 * engine/auto_crop.js
 * Auto-Rapi Foto (Partisi 7): Waterpass (luruskan kemiringan) + Auto Crop.
 * - Deteksi kemiringan horizon/tepi (gradien Sobel -> histogram orientasi garis)
 * - Rotasi koreksi ke bidang terbesar (largest inscribed rectangle, rasio terjaga)
 * - Auto-trim tepi polos (letterbox/bingkai seragam)
 * Semua fungsi murni berbasis buffer dapat diuji di Node.js tanpa DOM.
 */

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const DEG2RAD = Math.PI / 180;

/** State default geometri untuk kontrak AppState. */
export const DEFAULT_GEOMETRY_STATE = {
  straighten: false,
  angle: 0,
  autoTrim: false
};

/**
 * Apakah tahap geometri perlu dijalankan (ada perubahan nyata).
 * @param {{straighten?:boolean,angle?:number,autoTrim?:boolean}} geometry
 */
export function isGeometryActive(geometry) {
  if (!geometry) return false;
  if (geometry.autoTrim) return true;
  return Boolean(geometry.straighten) && Math.abs(Number(geometry.angle) || 0) > 0.05;
}

/**
 * Konversi buffer RGBA (0..255) menjadi grayscale Float32 (0..1).
 * @param {Uint8ClampedArray | Uint8Array | number[]} rgbaData
 */
export function toGrayscale(rgbaData, width, height) {
  const gray = new Float32Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
    gray[i] = (0.2126 * rgbaData[p] + 0.7152 * rgbaData[p + 1] + 0.0722 * rgbaData[p + 2]) / 255;
  }
  return gray;
}

/**
 * Perkecil resolusi grayscale dengan box filter (untuk deteksi cepat).
 */
export function downscaleGray(gray, width, height, maxDim) {
  const scale = Math.min(1, maxDim / Math.max(width, height));
  if (scale >= 1) return { gray, width, height };

  const nw = Math.max(1, Math.round(width * scale));
  const nh = Math.max(1, Math.round(height * scale));
  const out = new Float32Array(nw * nh);
  const xr = width / nw;
  const yr = height / nh;

  for (let y = 0; y < nh; y += 1) {
    const sy0 = Math.floor(y * yr);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.ceil((y + 1) * yr)));
    for (let x = 0; x < nw; x += 1) {
      const sx0 = Math.floor(x * xr);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.ceil((x + 1) * xr)));
      let sum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        const row = sy * width;
        for (let sx = sx0; sx < sx1; sx += 1) {
          sum += gray[row + sx];
          count += 1;
        }
      }
      out[y * nw + x] = count ? sum / count : 0;
    }
  }
  return { gray: out, width: nw, height: nh };
}

/**
 * Deteksi kemiringan dominan (dalam derajat) dari citra grayscale.
 * Nilai positif = konten miring searah jarum jam; koreksi = nilai negatifnya.
 * @param {Float32Array} gray
 * @param {{maxAngle?:number,binSize?:number,magnitudeThreshold?:number}} [opts]
 * @returns {number} deviasi derajat pada rentang (-maxAngle..maxAngle)
 */
export function detectSkewAngle(gray, width, height, opts = {}) {
  const maxAngle = opts.maxAngle ?? 15;
  const binSize = opts.binSize ?? 0.25;
  const magThreshold = opts.magnitudeThreshold ?? 0.08;

  const binCount = Math.round((2 * maxAngle) / binSize) + 1;
  const hist = new Float64Array(binCount);

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const tl = gray[i - width - 1];
      const t = gray[i - width];
      const tr = gray[i - width + 1];
      const l = gray[i - 1];
      const r = gray[i + 1];
      const bl = gray[i + width - 1];
      const b = gray[i + width];
      const br = gray[i + width + 1];

      const gx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const gy = (bl + 2 * b + br) - (tl + 2 * t + tr);
      const mag = Math.hypot(gx, gy);
      if (mag < magThreshold) continue;

      // Orientasi garis = orientasi gradien + 90°, dipetakan ke deviasi dari kelipatan 90°
      let line = Math.atan2(gy, gx) + Math.PI / 2;
      let dev = line % (Math.PI / 2);
      if (dev > Math.PI / 4) dev -= Math.PI / 2;
      if (dev < -Math.PI / 4) dev += Math.PI / 2;

      const deg = dev / DEG2RAD;
      if (Math.abs(deg) > maxAngle) continue;

      const bin = Math.round((deg + maxAngle) / binSize);
      if (bin >= 0 && bin < binCount) hist[bin] += mag;
    }
  }

  // Penghalusan histogram ringan agar tahan noise
  const smoothed = new Float64Array(binCount);
  for (let i = 0; i < binCount; i += 1) {
    let sum = 0;
    let wsum = 0;
    for (let k = -2; k <= 2; k += 1) {
      const j = i + k;
      if (j < 0 || j >= binCount) continue;
      const w = 3 - Math.abs(k);
      sum += hist[j] * w;
      wsum += w;
    }
    smoothed[i] = sum / wsum;
  }

  let peakBin = -1;
  let peakVal = 0;
  for (let i = 0; i < binCount; i += 1) {
    if (smoothed[i] > peakVal) {
      peakVal = smoothed[i];
      peakBin = i;
    }
  }
  if (peakBin < 0 || peakVal <= 0) return 0;

  // Interpolasi parabola untuk sub-bin
  const y0 = smoothed[Math.max(0, peakBin - 1)];
  const y1 = smoothed[peakBin];
  const y2 = smoothed[Math.min(binCount - 1, peakBin + 1)];
  const denom = y0 - 2 * y1 + y2;
  const offset = Math.abs(denom) > 1e-9 ? clamp(0.5 * (y0 - y2) / denom, -0.5, 0.5) : 0;

  const deg = (peakBin + offset) * binSize - maxAngle;
  return deg;
}

/**
 * Sudut koreksi (derajat) yang harus diterapkan via ctx.rotate untuk meluruskan foto.
 * @returns {number}
 */
export function skewCorrectionAngle(gray, width, height, opts) {
  return -detectSkewAngle(gray, width, height, opts);
}

/**
 * Kotak terbesar yang muat di dalam persegi panjang yang dirotasi,
 * dengan rasio aspek tetap sama (agar bentuk foto tidak berubah setelah dirapikan).
 * Turunan: dengan setengah-sisi (a=w/2, b=h/2) dan skala k (0..1),
 * syarat sudut masuk penuh: k*(a·cosθ + b·sinθ) ≤ a dan k*(a·sinθ + b·cosθ) ≤ b.
 */
export function rotatedRectWithMaxArea(w, h, angleRad) {
  if (w <= 0 || h <= 0) return { w: 0, h: 0 };

  const sinA = Math.abs(Math.sin(angleRad));
  const cosA = Math.abs(Math.cos(angleRad));
  const a = w / 2;
  const b = h / 2;

  const k1 = a / (a * cosA + b * sinA);
  const k2 = b / (a * sinA + b * cosA);
  const k = clamp(Math.min(k1, k2), 0, 1);

  return {
    w: clamp(k * w, 1, w),
    h: clamp(k * h, 1, h)
  };
}

/**
 * Deteksi batas konten (buang tepi polos/letterbox).
 * @param {Float32Array} gray
 * @returns {{x:number,y:number,w:number,h:number}}
 */
export function detectContentBounds(gray, width, height, opts = {}) {
  const tolerance = opts.tolerance ?? 0.03;

  const colVar = new Float64Array(width);
  const rowVar = new Float64Array(height);

  for (let x = 0; x < width; x += 1) {
    let mean = 0;
    for (let y = 0; y < height; y += 1) mean += gray[y * width + x];
    mean /= height;
    let v = 0;
    for (let y = 0; y < height; y += 1) {
      const d = gray[y * width + x] - mean;
      v += d * d;
    }
    colVar[x] = Math.sqrt(v / height);
  }
  for (let y = 0; y < height; y += 1) {
    let mean = 0;
    for (let x = 0; x < width; x += 1) mean += gray[y * width + x];
    mean /= width;
    let v = 0;
    for (let x = 0; x < width; x += 1) {
      const d = gray[y * width + x] - mean;
      v += d * d;
    }
    rowVar[y] = Math.sqrt(v / width);
  }

  let left = 0;
  while (left < width - 1 && colVar[left] < tolerance) left += 1;
  let right = width - 1;
  while (right > left && colVar[right] < tolerance) right -= 1;
  let top = 0;
  while (top < height - 1 && rowVar[top] < tolerance) top += 1;
  let bottom = height - 1;
  while (bottom > top && rowVar[bottom] < tolerance) bottom -= 1;

  return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

/**
 * Menghitung layout output geometri (dalam koordinat piksel sumber).
 * @param {number} W lebar sumber
 * @param {number} H tinggi sumber
 * @param {{straighten?:boolean,angle?:number,autoTrim?:boolean}} geometry
 * @param {{x:number,y:number,w:number,h:number}|null} trimBounds hasil detectContentBounds pada resolusi sumber
 * @returns {{x:number,y:number,w:number,h:number,angleRad:number}}
 */
export function computeGeometryLayout(W, H, geometry, trimBounds = null) {
  const angleDeg = geometry?.straighten ? Number(geometry.angle) || 0 : 0;
  const angleRad = angleDeg * DEG2RAD;

  let regionX = 0;
  let regionY = 0;
  let regionW = W;
  let regionH = H;
  if (trimBounds && trimBounds.w > 8 && trimBounds.h > 8) {
    regionX = trimBounds.x;
    regionY = trimBounds.y;
    regionW = trimBounds.w;
    regionH = trimBounds.h;
  }

  const inner = rotatedRectWithMaxArea(regionW, regionH, angleRad);
  return {
    x: regionX + (regionW - inner.w) / 2,
    y: regionY + (regionH - inner.h) / 2,
    w: inner.w,
    h: inner.h,
    angleRad
  };
}

/* ==========================================================================
   Wrapper DOM / Canvas
   ========================================================================== */

/**
 * Ekstrak grayscale dari gambar (downsampled) untuk analisa cepat.
 */
export function extractGray(imageSource, maxDim = 640) {
  const w0 = imageSource.naturalWidth || imageSource.width;
  const h0 = imageSource.naturalHeight || imageSource.height;
  const scale = Math.min(1, maxDim / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(imageSource, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  return { gray: toGrayscale(data, w, h), width: w, height: h };
}

/**
 * Analisa foto & kembalikan sudut koreksi waterpass (derajat).
 * @returns {Promise<{ angle:number, detected:number }>}
 */
export async function analyzeStraightenAngle(imageSource) {
  const { gray, width, height } = extractGray(imageSource, 640);
  const detected = detectSkewAngle(gray, width, height, { maxAngle: 15 });
  return { angle: -detected, detected };
}

/**
 * Deteksi batas konten pada resolusi sumber untuk auto-trim.
 * @returns {{x:number,y:number,w:number,h:number}|null}
 */
export function analyzeTrimBounds(imageSource) {
  const w0 = imageSource.naturalWidth || imageSource.width;
  const h0 = imageSource.naturalHeight || imageSource.height;
  const { gray, width, height } = extractGray(imageSource, 480);
  const bounds = detectContentBounds(gray, width, height);
  const sx = w0 / width;
  const sy = h0 / height;
  const result = {
    x: Math.round(bounds.x * sx),
    y: Math.round(bounds.y * sy),
    w: Math.round(bounds.w * sx),
    h: Math.round(bounds.h * sy)
  };
  // Abaikan jika hampir seluruh gambar terpakai (tidak ada tepi polos)
  const ratio = (result.w * result.h) / (w0 * h0);
  return ratio > 0.985 ? null : result;
}

/**
 * Render sumber yang sudah dirapikan (rotasi + crop) ke canvas baru.
 * @returns {{canvas: HTMLCanvasElement, width:number, height:number}}
 */
export function renderGeometrySource(source, W, H, layout, scale) {
  const outW = Math.max(1, Math.round(layout.w * scale));
  const outH = Math.max(1, Math.round(layout.h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');

  const cx = W / 2;
  const cy = H / 2;

  ctx.save();
  // Pindahkan titik (layout.x, layout.y) ke sudut kiri-atas output dalam koordinat rotasi
  ctx.translate(scale * (cx - layout.x), scale * (cy - layout.y));
  ctx.rotate(layout.angleRad);
  ctx.scale(scale, scale);
  ctx.drawImage(source, -cx, -cy, W, H);
  ctx.restore();

  return { canvas, width: outW, height: outH };
}

/**
 * Siapkan sumber geometri penuh (analisa trim + layout + render) siap dipakai pipeline.
 * @returns {Promise<{canvas:HTMLCanvasElement,width:number,height:number}>}
 */
export async function prepareGeometrySource(source, W, H, geometry, maxDimension = 1440) {
  const straighten = Boolean(geometry?.straighten) && Math.abs(Number(geometry.angle) || 0) > 0.05;
  const trimBounds = geometry?.autoTrim ? analyzeTrimBounds(source) : null;
  const layout = computeGeometryLayout(W, H, { straighten, angle: geometry?.angle || 0 }, trimBounds);

  const scale = maxDimension > 0 && Math.max(layout.w, layout.h) > maxDimension
    ? maxDimension / Math.max(layout.w, layout.h)
    : 1;

  return renderGeometrySource(source, W, H, layout, scale);
}
