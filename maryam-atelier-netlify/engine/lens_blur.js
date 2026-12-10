/**
 * engine/lens_blur.js
 * Lensa Buatan (Depth of Field / Bokeh) — mensimulasikan bukaan lensa DSLR:
 * latar belakang kabur lembut & bulat, sementara area fokus (subjek) tetap tajam.
 *
 * Implementasi murni Canvas2D (tanpa WebGL) sehingga:
 * - bekerja di semua perangkat, termasuk yang tanpa WebGL2,
 * - dipakai sama persis untuk pratinjau maupun ekspor resolusi penuh.
 *
 * Konvensi state `lens` (kontrak AppState) mengikuti pola skin/geometry/pose.
 */

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const mix = (a, b, t) => a + (b - a) * t;

/** State default lensa untuk kontrak AppState. */
export const DEFAULT_LENS_STATE = {
  enabled: false,
  focal: '50',     // id preset panjang fokus (35/50/85/135)
  strength: 0.55,  // 0..1 kekuatan blur latar (semakin besar = bukaan makin lebar)
  depth: 0.5,      // 0..1 luas area fokus (Depth of Field) — kecil = dangkal/fokus sempit
  feather: 0.55,   // 0..1 kelembutan transisi fokus → blur
  bokeh: 0.35,     // 0..1 boost cahaya bokeh (bulatan terang di latar)
  focusX: 0.5,
  focusY: 0.5,
  aiSubject: false, // pakai mask subjek hasil AI (segmentasi on-device)
  aiDepth: false    // pakai gradasi kedalaman dari AI (depth-aware blur)
};

/** Jumlah pita blur bertingkat untuk komposit depth-aware. */
export const AI_BLUR_BANDS = 4;

/**
 * Bobot pita blur tunggal (skalar). `f` = blur fraksional 0..1,
 * `bandIndex` = 1..bands-1. Pita makin aktif seiring `f` bertambah.
 */
export function blurBandAlpha(f, bandIndex, bands = AI_BLUR_BANDS) {
  const n = Math.max(2, Math.floor(bands));
  const lo = (bandIndex - 1) / (n - 1);
  const hi = bandIndex / (n - 1);
  return clamp((clamp(Number(f) || 0, 0, 1) - lo) / Math.max(1e-6, hi - lo), 0, 1);
}

/**
 * Bobot progresif seluruh pita blur untuk nilai `f` (0..1).
 * Mengembalikan array panjang (bands-1); transisi kedalaman mulus tanpa pita kasar.
 * @param {number} f
 * @param {number} bands
 * @returns {number[]}
 */
export function blurBandAlphas(f, bands = AI_BLUR_BANDS) {
  const n = Math.max(2, Math.floor(bands));
  const alphas = [];
  for (let k = 1; k < n; k += 1) alphas.push(blurBandAlpha(f, k, n));
  return alphas;
}

/**
 * Hitung medan blur per-piksel (0..1) dari mask subjek + (opsional) peta kedalaman.
 * - Subjek → 0 (tetap tajam); latar → makin blur, dan makin jauh (depth) makin blur.
 * @param {{subject: ArrayLike<number>, depth?: ArrayLike<number>|null, depthInfluence?:number, subjectFloor?:number}} o
 * @returns {Float32Array}
 */
export function computeBlurField(o) {
  const subject = o.subject;
  const depth = o.depth || null;
  const n = subject.length;
  const di = depth ? clamp(o.depthInfluence ?? 0.85, 0, 1) : 0;
  const floor = clamp(o.subjectFloor ?? 0.1, 0, 0.9);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const s = clamp(subject[i], 0, 1);
    const bg = clamp((1 - s - floor) / (1 - floor), 0, 1);
    let df = 1;
    if (depth) df = mix(1 - di, 1, clamp(depth[i], 0, 1));
    out[i] = clamp(bg * df, 0, 1);
  }
  return out;
}

/**
 * Preset panjang fokus lensa. `blurScale` = radius blur sebagai fraksi dimensi
 * terpanjang foto (sehingga tampilan konsisten di semua resolusi).
 */
export const LENS_PRESETS = [
  { id: '35', name: '35mm', aperture: 'f/1.8', blurScale: 0.012, highlight: 1.0, desc: 'Wide · latar sedikit kabur' },
  { id: '50', name: '50mm', aperture: 'f/1.4', blurScale: 0.019, highlight: 1.15, desc: 'Standar · potret natural' },
  { id: '85', name: '85mm', aperture: 'f/1.2', blurScale: 0.028, highlight: 1.32, desc: 'Bokeh · latar sangat lembut' },
  { id: '135', name: '135mm', aperture: 'f/2.0', blurScale: 0.038, highlight: 1.48, desc: 'Tele · kompresi dramatis' }
];

export function getLensPreset(id) {
  return LENS_PRESETS.find((p) => p.id === id) || LENS_PRESETS[1];
}

/** Apakah tahap lensa perlu dijalankan (ada blur latar nyata). */
export function isLensActive(lens) {
  if (!lens || !lens.enabled) return false;
  const s = lens.strength == null ? DEFAULT_LENS_STATE.strength : Number(lens.strength);
  return Number.isFinite(s) ? s > 0.015 : true;
}

/**
 * Ubah state `lens` menjadi parameter render siap pakai.
 * @returns {{blurScale:number,focusScale:number,feather:number,bokeh:number,highlight:number,focusX:number,focusY:number}}
 */
export function resolveLensParams(lens = DEFAULT_LENS_STATE) {
  const src = lens || DEFAULT_LENS_STATE;
  const preset = getLensPreset(src.focal);
  const strength = clamp(Number(src.strength) ?? DEFAULT_LENS_STATE.strength, 0, 1);
  const depth = clamp(Number(src.depth) ?? DEFAULT_LENS_STATE.depth, 0, 1);
  const feather = clamp(Number(src.feather) ?? DEFAULT_LENS_STATE.feather, 0, 1);
  const bokeh = clamp(Number(src.bokeh) ?? DEFAULT_LENS_STATE.bokeh, 0, 1);

  return {
    blurScale: preset.blurScale * strength,
    focusScale: mix(0.35, 1.9, depth),
    feather: mix(0.1, 0.92, feather),
    bokeh,
    highlight: preset.highlight * bokeh,
    focusX: clamp(Number(src.focusX) ?? 0.5, 0, 1),
    focusY: clamp(Number(src.focusY) ?? 0.5, 0, 1)
  };
}

/**
 * Buat canvas berisi versi blur Gaussian dari `src`.
 * Memakai tiling 3×3 pada kanvas ber-padding agar tepi gambar tidak memudar
 * (edge-extend) saat kernel blur membaca di luar batas gambar.
 */
function makeBlurred(src, blurPx) {
  const w = src.width;
  const h = src.height;
  const pad = Math.ceil(blurPx * 2) + 2;

  // 1. Tiling 3×3 pada kanvas ber-padding (edge-extend, tanpa filter).
  const big = document.createElement('canvas');
  big.width = w + pad * 2;
  big.height = h + pad * 2;
  const bc = big.getContext('2d');
  for (let ty = -1; ty <= 1; ty += 1) {
    for (let tx = -1; tx <= 1; tx += 1) {
      bc.drawImage(src, pad + tx * w, pad + ty * h, w, h);
    }
  }

  // 2. Blur SATU kali pada kanvas besar (jauh lebih cepat dari blur per-tile).
  const blurredBig = document.createElement('canvas');
  blurredBig.width = big.width;
  blurredBig.height = big.height;
  const bbc = blurredBig.getContext('2d');
  bbc.filter = `blur(${blurPx.toFixed(2)}px)`;
  bbc.drawImage(big, 0, 0);
  bbc.filter = 'none';

  // 3. Ambil area pusat sebagai hasil akhir.
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  out.getContext('2d').drawImage(blurredBig, pad, pad, w, h, 0, 0, w, h);
  return out;
}

/**
 * Terapkan efek lensa (blur latar + area fokus tajam + bokeh highlight) pada targetCanvas.
 * Non-destruktif terhadap sumber: seluruh gambar dibaca ulang dari targetCanvas saat ini.
 */
export function renderLensBlur(targetCanvas, lens = DEFAULT_LENS_STATE) {
  if (!isLensActive(lens)) return;
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  if (!w || !h) return;

  const params = resolveLensParams(lens);
  const maxDim = Math.max(w, h);
  const blurPx = Math.max(0.5, params.blurScale * maxDim);
  const focusRadius = Math.max(1, params.focusScale * Math.min(w, h) * 0.5);
  const inner = Math.max(0, focusRadius * (1 - params.feather));
  const cx = params.focusX * w;
  const cy = params.focusY * h;

  // Snapshot gambar tajam saat ini.
  const src = document.createElement('canvas');
  src.width = w;
  src.height = h;
  src.getContext('2d').drawImage(targetCanvas, 0, 0);

  const ctx = targetCanvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // 1. Basis: gambar yang sudah diblur.
  const blurred = makeBlurred(src, blurPx);
  ctx.drawImage(blurred, 0, 0);

  // 2. Area fokus tajam, di-mask dengan gradien radial (lembut di tepi).
  const sharp = document.createElement('canvas');
  sharp.width = w;
  sharp.height = h;
  const sc = sharp.getContext('2d');
  sc.drawImage(src, 0, 0);
  sc.globalCompositeOperation = 'destination-in';
  const grad = sc.createRadialGradient(cx, cy, inner, cx, cy, focusRadius);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  sc.fillStyle = grad;
  sc.fillRect(0, 0, w, h);
  ctx.drawImage(sharp, 0, 0);

  // 3. Bokeh highlight: sorot cahaya terang di latar agar menjadi bulatan lembut.
  if (params.bokeh > 0.01) {
    const glow = document.createElement('canvas');
    glow.width = w;
    glow.height = h;
    const gc = glow.getContext('2d');
    gc.filter = `brightness(1.55) contrast(2.6) blur(${(blurPx * 1.5).toFixed(2)}px)`;
    gc.drawImage(src, 0, 0);
    gc.filter = 'none';
    // Batasi glow hanya pada area latar (kebalikan area fokus).
    gc.globalCompositeOperation = 'destination-in';
    const invGrad = gc.createRadialGradient(cx, cy, inner, cx, cy, focusRadius);
    invGrad.addColorStop(0, 'rgba(255,255,255,0)');
    invGrad.addColorStop(1, 'rgba(255,255,255,1)');
    gc.fillStyle = invGrad;
    gc.fillRect(0, 0, w, h);

    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = clamp(0.22 + params.highlight * 0.5, 0, 0.82);
    ctx.drawImage(glow, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
}

/** Bikin kanvas mask (RGB putih + alpha) dari medan bobot pita blur. */
function bandMaskCanvas(field, gw, gh, bandIndex, bands) {
  const c = document.createElement('canvas');
  c.width = gw;
  c.height = gh;
  const cx = c.getContext('2d');
  const img = cx.createImageData(gw, gh);
  const d = img.data;
  const total = gw * gh;
  for (let i = 0; i < total; i += 1) {
    d[i * 4] = 255;
    d[i * 4 + 1] = 255;
    d[i * 4 + 2] = 255;
    d[i * 4 + 3] = blurBandAlpha(field[i], bandIndex, bands) * 255;
  }
  cx.putImageData(img, 0, 0);
  return c;
}

/**
 * Render efek lensa berbasis AI: subjek tajam (mask segmentasi, tepi rambut lembut)
 * + latar diblur bertingkat sesuai peta kedalaman (depth-aware bokeh).
 *
 * @param {HTMLCanvasElement} targetCanvas
 * @param {object} lens state lensa
 * @param {{width:number,height:number,subject:Float32Array,depth?:Float32Array|null}} ai
 * @returns {boolean} true jika berhasil diterapkan
 */
export function renderLensBlurAI(targetCanvas, lens = DEFAULT_LENS_STATE, ai = null) {
  if (!isLensActive(lens)) return false;
  if (!ai || !ai.subject || !ai.width || !ai.height) return false;
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  if (!w || !h) return false;

  const params = resolveLensParams(lens);
  const maxDim = Math.max(w, h);
  const blurPx = Math.max(0.5, params.blurScale * maxDim);
  const bands = AI_BLUR_BANDS;

  const field = computeBlurField({
    subject: ai.subject,
    depth: lens.aiDepth && ai.depth ? ai.depth : null,
    depthInfluence: lens.aiDepth && ai.depth ? 0.85 : 0
  });
  const gw = ai.width;
  const gh = ai.height;

  // Snapshot gambar tajam saat ini.
  const src = document.createElement('canvas');
  src.width = w;
  src.height = h;
  src.getContext('2d').drawImage(targetCanvas, 0, 0);

  // Kanvas kerja untuk masking.
  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  const sctx = scratch.getContext('2d');

  const ctx = targetCanvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // Pita 0 = gambar tajam (subjek).
  ctx.drawImage(src, 0, 0);

  // Pita 1..bands-1 = gambar dengan blur bertambah; dikomposit progresif
  // sehingga piksel yang makin "jauh" memakai versi yang makin kabur.
  for (let k = 1; k < bands; k += 1) {
    const radius = (k / (bands - 1)) * blurPx;
    const layer = makeBlurred(src, radius);
    const mask = bandMaskCanvas(field, gw, gh, k, bands);

    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.globalCompositeOperation = 'source-over';
    sctx.clearRect(0, 0, w, h);
    sctx.drawImage(layer, 0, 0);
    sctx.globalCompositeOperation = 'destination-in';
    sctx.drawImage(mask, 0, 0, gw, gh, 0, 0, w, h);
    sctx.globalCompositeOperation = 'source-over';

    ctx.drawImage(scratch, 0, 0);
  }

  // Bokeh highlight: sorot cahaya terang di area latar agar jadi bulatan lembut.
  if (params.bokeh > 0.01) {
    const glow = document.createElement('canvas');
    glow.width = w;
    glow.height = h;
    const gc = glow.getContext('2d');
    gc.filter = `brightness(1.55) contrast(2.6) blur(${(blurPx * 1.5).toFixed(2)}px)`;
    gc.drawImage(src, 0, 0);
    gc.filter = 'none';
    gc.globalCompositeOperation = 'destination-in';
    gc.drawImage(bandMaskCanvas(field, gw, gh, bands - 1, bands), 0, 0, gw, gh, 0, 0, w, h);
    gc.globalCompositeOperation = 'source-over';

    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = clamp(0.18 + params.highlight * 0.45, 0, 0.8);
    ctx.drawImage(glow, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  return true;
}
