/**
 * engine/pose_arranger.js
 * Rapikan Pose (Wajah & Tangan) — merapikan *posisi/pose* subjek tanpa mengubah struktur wajah.
 * Pendekatan murni geometris (non-destruktif): putar (rotate) agar sumbu subjek tegak,
 * lalu bingkai ulang (framing) dengan crop berpusat pada subjek. TIDAK ada deformasi/warp,
 * sehingga bentuk wajah & tangan tetap utuh 100%.
 *
 * Deteksi subjek memakai mask kulit multi-ruang dari skin_processor.js:
 * - Pusat massa (centroid) area kulit -> titik fokus bingkai (wajah + tangan).
 * - Orientasi sumbu utama (momen inersia) -> sudut putar agar subjek tegak.
 *
 * Fungsi murni berbasis buffer dapat diuji di Node.js tanpa DOM.
 */

import { computeSkinMask } from './skin_processor.js';
import { rotatedRectWithMaxArea, renderGeometrySource } from './auto_crop.js';

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const DEG2RAD = Math.PI / 180;

/** State default pose untuk kontrak AppState. */
export const DEFAULT_POSE_STATE = {
  align: false,
  angle: 0,
  focusX: 0.5,
  focusY: 0.5
};

/** Batas sudut koreksi agar tidak pernah membalik/miringkan wajah secara berlebihan. */
export const POSE_MAX_ANGLE = 12;

/**
 * Apakah tahap Rapikan Pose perlu dijalankan (ada perubahan nyata).
 * @param {{align?:boolean,angle?:number,focusX?:number,focusY?:number}} pose
 */
export function isPoseActive(pose) {
  if (!pose || !pose.align) return false;
  const angle = Math.abs(Number(pose.angle) || 0);
  const offX = Math.abs((Number(pose.focusX) || 0.5) - 0.5);
  const offY = Math.abs((Number(pose.focusY) || 0.5) - 0.5);
  return angle > 0.05 || offX > 0.02 || offY > 0.02;
}

/**
 * Deteksi sudut tegak & titik fokus subjek dari buffer RGBA (0..255).
 * Menggunakan momen area kulit (tangan + wajah + lengan) agar tetap "instan".
 * @param {Uint8ClampedArray | Uint8Array | number[]} rgbaData
 * @param {number} width
 * @param {number} height
 * @param {{minCoverage?:number, maskFloor?:number}} [opts]
 * @returns {{angle:number, focusX:number, focusY:number, coverage:number}}
 */
export function detectPoseFromRgba(rgbaData, width, height, opts = {}) {
  const minCoverage = opts.minCoverage ?? 0.012;
  const maskFloor = opts.maskFloor ?? 0.25;

  const total = width * height;
  let m00 = 0;
  let m10 = 0;
  let m01 = 0;

  for (let y = 0, p = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, p += 4) {
      const r = rgbaData[p] / 255;
      const g = rgbaData[p + 1] / 255;
      const b = rgbaData[p + 2] / 255;
      const w = computeSkinMask(r, g, b);
      if (w <= maskFloor) continue;
      m00 += w;
      m10 += w * x;
      m01 += w * y;
    }
  }

  const coverage = total > 0 ? m00 / total : 0;
  if (m00 <= 1e-6 || coverage < minCoverage) {
    return { angle: 0, focusX: 0.5, focusY: 0.5, coverage };
  }

  const cx = m10 / m00;
  const cy = m01 / m00;

  // Momen pusat orde dua -> orientasi sumbu utama (momen inersia).
  let mu20 = 0;
  let mu02 = 0;
  let mu11 = 0;
  for (let y = 0, p = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, p += 4) {
      const r = rgbaData[p] / 255;
      const g = rgbaData[p + 1] / 255;
      const b = rgbaData[p + 2] / 255;
      const w = computeSkinMask(r, g, b);
      if (w <= maskFloor) continue;
      const dx = x - cx;
      const dy = y - cy;
      mu20 += w * dx * dx;
      mu02 += w * dy * dy;
      mu11 += w * dx * dy;
    }
  }

  let angle = 0;
  if (mu20 + mu02 > 1e-6) {
    // Sudut sumbu utama terhadap sumbu-X.
    const axis = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);
    // Koreksi agar sumbu utama menjadi tegak (dekat 90°), dibungkus ke (-45°, 45°].
    let delta = (Math.PI / 2 - axis) % Math.PI;
    if (delta > Math.PI / 2) delta -= Math.PI;
    if (delta <= -Math.PI / 2) delta += Math.PI;
    if (delta > Math.PI / 4) delta -= Math.PI / 2;
    if (delta <= -Math.PI / 4) delta += Math.PI / 2;
    angle = clamp(delta / DEG2RAD, -POSE_MAX_ANGLE, POSE_MAX_ANGLE);
  }

  return {
    angle,
    focusX: clamp(cx / width, 0, 1),
    focusY: clamp(cy / height, 0, 1),
    coverage
  };
}

/**
 * Skala terbesar (0..1] agar persegi panjang W×H (rasio terjaga) yang berpusat di F
 * tetap muat sepenuhnya di dalam bingkai sumber saat diputar sebesar angleRad.
 */
function fitScaleForCenter(W, H, angleRad, F) {
  const r = -angleRad;
  const cosR = Math.cos(r);
  const sinR = Math.sin(r);

  const fits = (k) => {
    const hw = (k * W) / 2;
    const hh = (k * H) / 2;
    for (let sx = -1; sx <= 1; sx += 2) {
      for (let sy = -1; sy <= 1; sy += 2) {
        const lx = sx * hw;
        const ly = sy * hh;
        const px = F.x + lx * cosR - ly * sinR;
        const py = F.y + lx * sinR + ly * cosR;
        if (px < -0.5 || px > W + 0.5 || py < -0.5 || py > H + 0.5) return false;
      }
    }
    return true;
  };

  if (fits(1)) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 48; i += 1) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * Hitung layout output pose (rotasi + crop berpusat subjek) dalam koordinat piksel sumber.
 * @returns {{x:number,y:number,w:number,h:number,angleRad:number}}
 */
export function computePoseLayout(W, H, pose) {
  const align = Boolean(pose?.align);
  const angleRad = align ? (Number(pose?.angle) || 0) * DEG2RAD : 0;

  const centered = rotatedRectWithMaxArea(W, H, angleRad);
  const fx = clamp(Number(pose?.focusX) ?? 0.5, 0, 1);
  const fy = clamp(Number(pose?.focusY) ?? 0.5, 0, 1);

  const F = { x: fx * W, y: fy * H };
  const C = { x: W / 2, y: H / 2 };

  const centeredScale = W > 0 ? centered.w / W : 1;
  const maxScale = Math.min(centeredScale, fitScaleForCenter(W, H, angleRad, F));

  const w = clamp(maxScale * W, 1, W);
  const h = clamp(maxScale * H, 1, H);

  // Geser crop agar titik fokus subjek berada tepat di tengah output.
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const dxs = F.x - C.x;
  const dys = F.y - C.y;
  const rx = dxs * cosA - dys * sinA;
  const ry = dxs * sinA + dys * cosA;

  return {
    x: C.x - w / 2 + rx,
    y: C.y - h / 2 + ry,
    w,
    h,
    angleRad
  };
}

/* ==========================================================================
   Wrapper DOM / Canvas
   ========================================================================== */

/** Ekstrak buffer RGBA terskala (untuk deteksi subjek cepat). */
export function extractRgba(imageSource, maxDim = 300) {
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
  return { data, width: w, height: h };
}

/**
 * Analisa foto & kembalikan usulan pose (sudut tegak + titik fokus subjek).
 * @returns {{angle:number, focusX:number, focusY:number, coverage:number}}
 */
export function analyzePose(imageSource) {
  const { data, width, height } = extractRgba(imageSource, 300);
  return detectPoseFromRgba(data, width, height);
}

/**
 * Siapkan sumber pose penuh (rotasi + framing berpusat subjek) siap dipakai pipeline.
 * Non-destruktif: hanya rotasi & crop, tanpa deformasi struktur.
 * @returns {{canvas:HTMLCanvasElement,width:number,height:number}}
 */
export function preparePoseSource(source, W, H, pose, maxDimension = 1440) {
  const layout = computePoseLayout(W, H, pose);

  const scale = maxDimension > 0 && Math.max(layout.w, layout.h) > maxDimension
    ? maxDimension / Math.max(layout.w, layout.h)
    : 1;

  return renderGeometrySource(source, W, H, layout, scale);
}
