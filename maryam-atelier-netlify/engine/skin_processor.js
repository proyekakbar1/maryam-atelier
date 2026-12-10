/**
 * engine/skin_processor.js
 * Mesin Isolasi & Pengolahan Kulit Khusus (Skin Studio):
 * - Deteksi mask kulit multi-ruang (YCbCr + RGB + Saturation + Luma) yang menjangkau seluruh
 *   spektrum kulit (wajah, tangan, lengan, kaki) dari Porcelain hingga Deep Melanin,
 *   sambil melindungi kain, pakaian, hijab, latar belakang, dan benda non-kulit.
 * - Menyediakan preset tipe skin tone, kehalusan (smoothness), putih-gelap (lightness),
 *   pemerataan warna kulit (evenness), serta CPU/Canvas2D reference processor.
 */

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const lerp = (a, b, t) => a + (b - a) * t;

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Daftar preset tipe skin tone 1-klik.
 * Setiap preset hanya memengaruhi piksel kulit melalui skin mask.
 */
export const SKIN_TONE_PRESETS = [
  {
    id: 'original',
    name: 'Asli',
    desc: 'Rona alami foto',
    swatch: ['#E8C7B3', '#B48870'],
    warmth: 0.0,
    tint: 0.0,
    saturation: 1.0,
    lightnessBias: 0.0
  },
  {
    id: 'porcelain',
    name: 'Porcelain Ivory',
    desc: 'Putih gading sejuk',
    swatch: ['#F9EAE4', '#DFBEB2'],
    warmth: -0.04,
    tint: 0.025,
    saturation: 0.9,
    lightnessBias: 0.16
  },
  {
    id: 'fair',
    name: 'Natural Fair',
    desc: 'Cerah merata bersih',
    swatch: ['#F3D9C8', '#CA9F88'],
    warmth: -0.01,
    tint: 0.01,
    saturation: 0.95,
    lightnessBias: 0.1
  },
  {
    id: 'rosy',
    name: 'Peach Rosy',
    desc: 'Merona segar sehat',
    swatch: ['#F2CFC6', '#C9857B'],
    warmth: 0.01,
    tint: 0.05,
    saturation: 1.04,
    lightnessBias: 0.05
  },
  {
    id: 'honey',
    name: 'Warm Honey',
    desc: 'Hangat keemasan',
    swatch: ['#E4BA8E', '#AE7A4C'],
    warmth: 0.06,
    tint: -0.015,
    saturation: 1.04,
    lightnessBias: 0.0
  },
  {
    id: 'olive',
    name: 'Olive Neutral',
    desc: 'Netral redam merah',
    swatch: ['#DCC2A4', '#9B8264'],
    warmth: 0.02,
    tint: -0.04,
    saturation: 0.92,
    lightnessBias: 0.0
  },
  {
    id: 'tan',
    name: 'Golden Tan',
    desc: 'Eksotis sun-kissed',
    swatch: ['#C99366', '#8B5934'],
    warmth: 0.065,
    tint: 0.0,
    saturation: 1.08,
    lightnessBias: -0.14
  },
  {
    id: 'deep',
    name: 'Rich Cocoa',
    desc: 'Gelap kaya dimensi',
    swatch: ['#8B5B40', '#4A2B1B'],
    warmth: 0.045,
    tint: 0.015,
    saturation: 1.06,
    lightnessBias: -0.28
  }
];

export const DEFAULT_SKIN_STATE = {
  tonePreset: 'original',
  smoothness: 0,
  lightness: 0,
  evenness: 0,
  previewMask: false
};

export function getSkinTonePreset(id) {
  return SKIN_TONE_PRESETS.find((p) => p.id === id) || SKIN_TONE_PRESETS[0];
}

/**
 * Menggabungkan state UI tab Kulit menjadi parameter ter-normalisasi untuk shader & fallback CPU.
 */
export function resolveSkinParams(skinState = null) {
  if (!skinState) {
    return {
      active: false,
      tonePreset: 'original',
      smoothness: 0,
      lightness: 0,
      evenness: 0,
      warmth: 0,
      tint: 0,
      saturation: 1,
      previewMask: false
    };
  }

  const preset = getSkinTonePreset(skinState.tonePreset);
  const smoothness = clamp01(Number(skinState.smoothness) || 0);
  const userLightness = Math.max(-1, Math.min(1, Number(skinState.lightness) || 0));
  const combinedLightness = Math.max(-1, Math.min(1, userLightness + preset.lightnessBias));
  const evenness = clamp01(Number(skinState.evenness) || 0);
  const previewMask = Boolean(skinState.previewMask);

  const active =
    previewMask ||
    smoothness > 0.005 ||
    evenness > 0.005 ||
    Math.abs(combinedLightness) > 0.005 ||
    preset.id !== 'original';

  return {
    active,
    tonePreset: preset.id,
    smoothness,
    lightness: combinedLightness,
    evenness,
    warmth: preset.warmth,
    tint: preset.tint,
    saturation: preset.saturation,
    previewMask
  };
}

/**
 * Menghitung skor mask kulit (0.0 = non-kulit seperti kain/benda/latar, 1.0 = kulit manusia).
 * Menggunakan kombinasi ruang warna YCbCr + relasi RGB + batas saturasi & luminans.
 * @param {number} r 0..1
 * @param {number} g 0..1
 * @param {number} b 0..1
 * @returns {number} 0..1
 */
export function computeSkinMask(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b;

  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const sat = maxC > 0.001 ? (maxC - minC) / maxC : 0;

  const cbMask = smoothstep(0.28, 0.34, cb) * (1 - smoothstep(0.48, 0.53, cb));
  const crMask = smoothstep(0.515, 0.555, cr) * (1 - smoothstep(0.67, 0.73, cr));
  const rgMask = smoothstep(-0.01, 0.04, r - g) * smoothstep(0.01, 0.06, r - b);
  const yMask = smoothstep(0.05, 0.14, y) * (1 - smoothstep(0.92, 0.99, y));
  const satMask = 1 - smoothstep(0.58, 0.76, sat);

  return clamp01(cbMask * crMask * rgMask * yMask * satMask);
}

/**
 * Menerapkan penyesuaian tone, putih/gelap, dan evenness pada satu piksel (0..1) berbasis skinMask.
 */
export function applySkinToneToRgb(r, g, b, resolvedParams) {
  const mask = computeSkinMask(r, g, b);
  if (mask <= 0.005) {
    if (resolvedParams.previewMask) {
      const gray = (0.2126 * r + 0.7152 * g + 0.0722 * b) * 0.45;
      return [gray, gray, gray, 0];
    }
    return [r, g, b, 0];
  }

  let ar = r;
  let ag = g;
  let ab = b;

  // 1. Evenness: seimbangkan kemerahan/ketidakrataan rona agar wajah, tangan & kaki senada
  if (resolvedParams.evenness > 0.005) {
    const luma = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
    const idealR = clamp01(luma * 1.12 + 0.04);
    const idealG = clamp01(luma * 0.96);
    const idealB = clamp01(luma * 0.84 - 0.02);
    const ev = resolvedParams.evenness * 0.42;
    ar = lerp(ar, idealR, ev);
    ag = lerp(ag, idealG, ev);
    ab = lerp(ab, idealB, ev);
  }

  // 2. Tone Preset (warmth, tint, saturation)
  ar = clamp01(ar + resolvedParams.warmth * 0.35 + resolvedParams.tint * 0.22);
  ag = clamp01(ag + resolvedParams.warmth * 0.08 - resolvedParams.tint * 0.18);
  ab = clamp01(ab - resolvedParams.warmth * 0.32 + resolvedParams.tint * 0.06);

  const lumaTone = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
  ar = clamp01(lerp(lumaTone, ar, resolvedParams.saturation));
  ag = clamp01(lerp(lumaTone, ag, resolvedParams.saturation));
  ab = clamp01(lerp(lumaTone, ab, resolvedParams.saturation));

  // 3. Putih / Gelap (Lightness non-linear yang menjaga dimensi kulit)
  const light = resolvedParams.lightness;
  if (light > 0.005) {
    const gamma = lerp(1.0, 0.58, light);
    ar = Math.pow(Math.max(1e-5, ar), gamma);
    ag = Math.pow(Math.max(1e-5, ag), gamma);
    ab = Math.pow(Math.max(1e-5, ab), gamma);
    const l2 = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
    const pearl = light * 0.08;
    ar = clamp01(lerp(ar, l2, pearl) + light * 0.032);
    ag = clamp01(lerp(ag, l2, pearl) + light * 0.03);
    ab = clamp01(lerp(ab, l2, pearl) + light * 0.034);
  } else if (light < -0.005) {
    const darkAmt = -light;
    const gamma = lerp(1.0, 1.48, darkAmt);
    const scale = 1.0 - darkAmt * 0.22;
    ar = Math.pow(Math.max(1e-5, ar), gamma) * scale;
    ag = Math.pow(Math.max(1e-5, ag), gamma) * scale;
    ab = Math.pow(Math.max(1e-5, ab), gamma) * scale;
    // Jaga kekayaan rona hangat alami saat kulit digelapkan
    const l2 = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
    ar = clamp01(lerp(l2, ar, 1.0 + darkAmt * 0.12));
    ag = clamp01(lerp(l2, ag, 1.0 + darkAmt * 0.08));
    ab = clamp01(lerp(l2, ab, 1.0 + darkAmt * 0.05));
  }

  let outR = lerp(r, ar, mask);
  let outG = lerp(g, ag, mask);
  let outB = lerp(b, ab, mask);

  if (resolvedParams.previewMask) {
    const bgGray = (0.2126 * r + 0.7152 * g + 0.0722 * b) * 0.45;
    const tintR = lerp(outR, 0.96, 0.38);
    const tintG = lerp(outG, 0.74, 0.38);
    const tintB = lerp(outB, 0.46, 0.38);
    outR = lerp(bgGray, tintR, mask);
    outG = lerp(bgGray, tintG, mask);
    outB = lerp(bgGray, tintB, mask);
  }

  return [clamp01(outR), clamp01(outG), clamp01(outB), mask];
}

/**
 * Fallback CPU/Canvas2D untuk pengolahan kulit penuh pada buffer RGBA (termasuk bilateral smoothness).
 */
export function applySkinToRgbaBuffer(rgbaData, width, height, skinState) {
  const resolved = resolveSkinParams(skinState);
  if (!resolved.active) return rgbaData;

  const src = new Uint8ClampedArray(rgbaData);
  const out = new Uint8ClampedArray(rgbaData.length);
  const smooth = resolved.smoothness;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const r = src[idx] / 255;
      const g = src[idx + 1] / 255;
      const b = src[idx + 2] / 255;
      const a = src[idx + 3];

      const centerMask = computeSkinMask(r, g, b);
      let sr = r;
      let sg = g;
      let sb = b;

      if (smooth > 0.005 && centerMask > 0.02) {
        let accR = r;
        let accG = g;
        let accB = b;
        let wSum = 1.0;
        const step = 2;
        const offsets = [
          [-step, -step], [0, -step], [step, -step],
          [-step, 0],                 [step, 0],
          [-step, step],  [0, step],  [step, step]
        ];
        for (let k = 0; k < offsets.length; k += 1) {
          const nx = Math.max(0, Math.min(width - 1, x + offsets[k][0]));
          const ny = Math.max(0, Math.min(height - 1, y + offsets[k][1]));
          const nIdx = (ny * width + nx) * 4;
          const nr = src[nIdx] / 255;
          const ng = src[nIdx + 1] / 255;
          const nb = src[nIdx + 2] / 255;
          const nMask = computeSkinMask(nr, ng, nb);
          const diff = Math.hypot(nr - r, ng - g, nb - b);
          const w = Math.exp(-diff * 15.0) * nMask;
          accR += nr * w;
          accG += ng * w;
          accB += nb * w;
          wSum += w;
        }
        const blend = smooth * centerMask * 0.85;
        sr = lerp(r, accR / wSum, blend);
        sg = lerp(g, accG / wSum, blend);
        sb = lerp(b, accB / wSum, blend);
      }

      const [fr, fg, fb] = applySkinToneToRgb(sr, sg, sb, resolved);
      out[idx] = Math.round(fr * 255);
      out[idx + 1] = Math.round(fg * 255);
      out[idx + 2] = Math.round(fb * 255);
      out[idx + 3] = a;
    }
  }
  return out;
}
