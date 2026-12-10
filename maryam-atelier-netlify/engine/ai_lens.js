/**
 * engine/ai_lens.js
 * Pemrosesan AI on-device (100% di perangkat — foto TIDAK dikirim ke server):
 * 1. Segmentasi subjek (MediaPipe ImageSegmenter, model selfie_multiclass) → mask
 *    subjek lembut termasuk rambut, untuk memisahkan subjek dari latar.
 * 2. Estimasi kedalaman monokular (transformers.js / Depth-Anything-V2-Small) →
 *    peta kedalaman relatif untuk blur bertingkat sesuai jarak.
 *
 * Model diunduh sekali dari CDN lalu di-cache browser. Bila salah satu model
 * gagal dimuat, aplikasi tetap berjalan dengan mode heuristik (fallback).
 *
 * Fungsi murni (normalisasi kedalaman) dapat diuji di Node.js tanpa DOM;
 * pemanggilan model hanya terjadi saat runtime di browser.
 */

const SEG_MODEL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite';
const VISION_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const DEPTH_MODEL = 'onnx-community/depth-anything-v2-small';
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1';

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * Ubah array nilai kedalaman mentah menjadi "farness" 0..1 (1 = paling jauh).
 * Depth-Anything mengeluarkan *inverse depth* (nilai besar = lebih dekat),
 * jadi hasil dinormalisasi lalu dibalik.
 * @param {ArrayLike<number>} data
 * @returns {Float32Array}
 */
export function toFarness(data) {
  const n = data.length;
  const out = new Float32Array(n);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = data[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min || 1;
  for (let i = 0; i < n; i += 1) out[i] = 1 - (data[i] - min) / span;
  return out;
}

/** Ukuran grid mask (maksimum sisi tertentu, rasio dipertahankan). */
export function gridSize(w, h, maxSide = 256) {
  const s = maxSide / Math.max(1, Math.max(w, h));
  return { gw: Math.max(8, Math.round(w * s)), gh: Math.max(8, Math.round(h * s)) };
}

// ---------------------------------------------------------------------------
// Utilitas kanvas (browser)
// ---------------------------------------------------------------------------

function toCanvas(source) {
  if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) return source;
  const w = source.width || source.naturalWidth;
  const h = source.height || source.naturalHeight;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(source, 0, 0, w, h);
  return c;
}

function floatToCanvas(data, w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const cx = c.getContext('2d');
  const img = cx.createImageData(w, h);
  const d = img.data;
  for (let i = 0; i < w * h; i += 1) {
    const v = clamp01(data[i]) * 255;
    d[i * 4] = v;
    d[i * 4 + 1] = v;
    d[i * 4 + 2] = v;
    d[i * 4 + 3] = 255;
  }
  cx.putImageData(img, 0, 0);
  return c;
}

function resampleFloat(srcCanvas, gw, gh) {
  const c = document.createElement('canvas');
  c.width = gw;
  c.height = gh;
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(srcCanvas, 0, 0, gw, gh);
  const d = cx.getImageData(0, 0, gw, gh).data;
  const out = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i += 1) out[i] = d[i * 4] / 255;
  return out;
}

// ---------------------------------------------------------------------------
// Segmentasi subjek (MediaPipe)
// ---------------------------------------------------------------------------

let segmenterPromise = null;

async function importVision() {
  try {
    return await import(/* @vite-ignore */ `${VISION_BASE}/vision_bundle.mjs`);
  } catch (e) {
    const vision = await import(/* @vite-ignore */ VISION_BASE);
    if (!vision || !vision.ImageSegmenter) throw e;
    return vision;
  }
}

async function createSegmenter(fileset, vision, delegate) {
  return vision.ImageSegmenter.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: SEG_MODEL, delegate },
    runningMode: 'IMAGE',
    outputConfidenceMasks: true,
    outputCategoryMask: false
  });
}

/** Muat (sekali) model segmentasi subjek. */
export async function ensureSegmenter() {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const vision = await importVision();
      const fileset = await vision.FilesetResolver.forVisionTasks(`${VISION_BASE}/wasm`);
      try {
        return await createSegmenter(fileset, vision, 'GPU');
      } catch {
        return await createSegmenter(fileset, vision, 'CPU');
      }
    })();
    segmenterPromise.catch(() => {
      segmenterPromise = null;
    });
  }
  return segmenterPromise;
}

/**
 * Segmentasi subjek dari sebuah sumber gambar (canvas/bitmap/image).
 * @returns {Promise<{subject:Float32Array,width:number,height:number}>}
 */
export async function segmentSubject(source) {
  const seg = await ensureSegmenter();
  const canvas = toCanvas(source);
  const result = seg.segment(canvas);
  const conf = result.confidenceMasks || [];
  if (!conf.length) {
    result.close?.();
    throw new Error('Model segmentasi tidak menghasilkan mask.');
  }
  const m = conf[0]; // kanal 0 = latar belakang
  const w = m.width;
  const h = m.height;
  const bg = m.getAsFloat32Array();
  const subject = new Float32Array(bg.length);
  for (let i = 0; i < bg.length; i += 1) subject[i] = clamp01(1 - bg[i]);
  for (const c of conf) c.close?.();
  result.close?.();
  return { subject, width: w, height: h };
}

// ---------------------------------------------------------------------------
// Estimasi kedalaman (transformers.js)
// ---------------------------------------------------------------------------

let depthPromise = null;

/** Muat (sekali) pipeline estimasi kedalaman monokular. */
export async function ensureDepthPipeline() {
  if (!depthPromise) {
    depthPromise = (async () => {
      const tf = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
      if (tf.env) {
        tf.env.allowLocalModels = false;
        tf.env.useBrowserCache = true;
      }
      return tf.pipeline('depth-estimation', DEPTH_MODEL);
    })();
    depthPromise.catch(() => {
      depthPromise = null;
    });
  }
  return depthPromise;
}

/**
 * Estimasi peta kedalaman (farness 0..1, 1 = paling jauh) dari sebuah gambar.
 * @returns {Promise<{data:Float32Array,width:number,height:number}>}
 */
export async function estimateDepth(source) {
  const pipe = await ensureDepthPipeline();
  const canvas = toCanvas(source);
  const tf = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
  let input = canvas;
  if (tf.RawImage && tf.RawImage.fromCanvas) {
    try {
      input = tf.RawImage.fromCanvas(canvas);
    } catch {
      input = canvas;
    }
  }
  const out = await pipe(input);
  const tensor = out.predicted_depth;
  const dims = tensor.dims;
  const h = dims[dims.length - 2];
  const w = dims[dims.length - 1];
  const farness = toFarness(tensor.data);
  return { data: farness, width: w, height: h };
}

// ---------------------------------------------------------------------------
// Orkestrasi
// ---------------------------------------------------------------------------

/**
 * Analisa AI lengkap: segmentasi subjek + (opsional) estimasi kedalaman,
 * keduanya pada grid yang sama agar bisa dipakai render depth-aware.
 *
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source
 * @param {{wantDepth?:boolean, maxSide?:number, onProgress?:(s:{stage:string,message:string})=>void}} [opts]
 * @returns {Promise<{width:number,height:number,subject:Float32Array,depth:Float32Array|null}>}
 */
export async function analyzeAILens(source, opts = {}) {
  const { wantDepth = false, maxSide = 256, onProgress = () => {} } = opts;
  const canvas = toCanvas(source);
  const { gw, gh } = gridSize(canvas.width, canvas.height, maxSide);

  onProgress({ stage: 'subject', message: 'Memuat model segmentasi subjek…' });
  const sub = await segmentSubject(canvas);
  const subject = resampleFloat(floatToCanvas(sub.subject, sub.width, sub.height), gw, gh);

  let depth = null;
  if (wantDepth) {
    onProgress({ stage: 'depth', message: 'Memuat model kedalaman…' });
    try {
      const d = await estimateDepth(canvas);
      depth = resampleFloat(floatToCanvas(d.data, d.width, d.height), gw, gh);
    } catch (err) {
      console.warn('Estimasi kedalaman gagal:', err);
      onProgress({ stage: 'depth-error', message: 'Model kedalaman tidak tersedia.' });
      depth = null;
    }
  }

  return { width: gw, height: gh, subject, depth };
}

/** Bersihkan model yang sedang dimuat (untuk percobaan ulang). */
export function resetAILens() {
  segmenterPromise = null;
  depthPromise = null;
}
