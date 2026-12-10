/**
 * engine/auto_analyzer.js
 * Auto Analyzer & 1-Klik Auto Fix (Partisi 3 / P2):
 * - Histogram luminance 256-bin (p05, median p50, p95, dynamic range, clipping)
 * - Deteksi warna kulit (skin-tone guard) & adegan hangat artistik (sunset/kafe)
 * - Safe clamping agar Auto Fix selalu natural dan tidak merusak warna kulit atau highlight
 */

const clamp = (val, min, max) => Math.min(max, Math.max(min, val));

/**
 * Menganalisa buffer piksel RGBA (dapat dijalankan di Browser maupun Node.js test).
 * @param {Uint8ClampedArray | Uint8Array | number[]} rgbaData
 * @param {number} width
 * @param {number} height
 */
export function analyzePixelBuffer(rgbaData, width, height) {
  const pixelCount = Math.max(1, width * height);
  const histogram = new Uint32Array(256);

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let sumSat = 0;
  let skinPixels = 0;
  let neutralSampleCount = 0;
  let neutralR = 0;
  let neutralG = 0;
  let neutralB = 0;

  for (let i = 0; i < rgbaData.length; i += 4) {
    const r = rgbaData[i] / 255;
    const g = rgbaData[i + 1] / 255;
    const b = rgbaData[i + 2] / 255;

    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const bin = clamp(Math.round(luma * 255), 0, 255);
    histogram[bin] += 1;

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 0.001 ? (maxC - minC) / maxC : 0;

    sumR += r;
    sumG += g;
    sumB += b;
    sumLuma += luma;
    sumLumaSq += luma * luma;
    sumSat += sat;

    // Heuristik piksel kulit manusia (mempertahankan rona kulit hangat alami)
    if (r > 0.24 && r > g && g > b && (r - g) > 0.035 && (g - b) > 0.01 && sat < 0.65) {
      skinPixels += 1;
    }

    // Sampel midtone rendah-saturasi untuk estimasi white balance yang lebih akurat
    if (luma > 0.15 && luma < 0.85 && sat < 0.28) {
      neutralR += r;
      neutralG += g;
      neutralB += b;
      neutralSampleCount += 1;
    }
  }

  // Hitung persentil histogram p05, p50, p95
  let cumulative = 0;
  let p05 = 0;
  let p50 = 0.5;
  let p95 = 1;
  let found05 = false;
  let found50 = false;
  let found95 = false;

  for (let b = 0; b < 256; b += 1) {
    cumulative += histogram[b];
    const ratio = cumulative / pixelCount;
    if (!found05 && ratio >= 0.05) {
      p05 = b / 255;
      found05 = true;
    }
    if (!found50 && ratio >= 0.5) {
      p50 = b / 255;
      found50 = true;
    }
    if (!found95 && ratio >= 0.95) {
      p95 = b / 255;
      found95 = true;
      break;
    }
  }

  const meanLuma = sumLuma / pixelCount;
  const variance = Math.max(0, sumLumaSq / pixelCount - meanLuma * meanLuma);
  const meanSaturation = sumSat / pixelCount;
  const skinRatio = skinPixels / pixelCount;

  const avgR = sumR / pixelCount;
  const avgG = sumG / pixelCount;
  const avgB = sumB / pixelCount;

  // Gunakan piksel semi-netral jika cukup banyak; jika tidak, fallback ke rata-rata global
  const wbRefR = neutralSampleCount > pixelCount * 0.08 ? neutralR / neutralSampleCount : avgR;
  const wbRefG = neutralSampleCount > pixelCount * 0.08 ? neutralG / neutralSampleCount : avgG;
  const wbRefB = neutralSampleCount > pixelCount * 0.08 ? neutralB / neutralSampleCount : avgB;

  return {
    meanLuma,
    medianLuma: p50,
    p05,
    p95,
    dynamicRange: Math.max(0, p95 - p05),
    contrastSpread: Math.sqrt(variance),
    meanSaturation,
    skinRatio,
    avgR,
    avgG,
    avgB,
    wbRefR,
    wbRefG,
    wbRefB
  };
}

/**
 * Menganalisa ImageBitmap / HTMLImageElement di browser.
 * @param {ImageBitmap | HTMLImageElement} imageSource
 */
export async function analyzeImage(imageSource) {
  const sampleSize = 128;
  const c = document.createElement('canvas');
  c.width = sampleSize;
  c.height = sampleSize;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(imageSource, 0, 0, sampleSize, sampleSize);
  const { data } = ctx.getImageData(0, 0, sampleSize, sampleSize);
  return analyzePixelBuffer(data, sampleSize, sampleSize);
}

/**
 * Menghitung parameter Auto Fix aman (clamped) dengan skin-tone & highlight protection.
 * @param {ReturnType<typeof analyzePixelBuffer>} report
 */
export function computeAutoFixParams(report) {
  if (!report) {
    return { brightness: 1, contrast: 1, warmth: 0, summary: 'Netral' };
  }

  // 1. Koreksi Exposure / Brightness dengan highlight protection (p95)
  const targetMedian = 0.48;
  let lumaDelta = (targetMedian - report.medianLuma) * 0.42;

  // Lindungi area terang (gaun pengantin / langit) agar tidak clipping
  if (lumaDelta > 0 && report.p95 > 0.86) {
    const headroomFactor = clamp((0.97 - report.p95) / 0.11, 0.15, 1.0);
    lumaDelta *= headroomFactor;
  }
  const brightness = clamp(1 + lumaDelta, 0.9, 1.16);

  // 2. Koreksi Contrast berbasis dynamic range (p95 - p05)
  const targetRange = 0.68;
  const rangeDeficit = targetRange - report.dynamicRange;
  const contrastDelta = rangeDeficit > 0
    ? rangeDeficit * 0.36
    : rangeDeficit * 0.12;
  const contrast = clamp(1 + contrastDelta, 0.95, 1.15);

  // 3. Koreksi White Balance dengan Skin-Tone & Sunset/Cafe Warmth Guard
  let rawWarmthBias = (report.wbRefB - report.wbRefR) * 0.32;

  // Jika gambar cenderung hangat (bias negatif = ingin mendinginkan) tapi banyak warna kulit
  // atau adegan sunset/kafe (saturasi hangat tinggi), redam pendinginan agar tidak pucat/kebiruan
  const hasSignificantSkin = report.skinRatio > 0.08;
  const isWarmArtisticScene = (report.avgR - report.avgB) > 0.12 && report.meanSaturation > 0.32;

  if (rawWarmthBias < 0 && (hasSignificantSkin || isWarmArtisticScene)) {
    const guardFactor = hasSignificantSkin && isWarmArtisticScene ? 0.25 : 0.4;
    rawWarmthBias *= guardFactor;
  }

  const warmth = clamp(rawWarmthBias, -0.07, 0.07);

  const notes = [];
  if (brightness > 1.03) notes.push('cerah');
  else if (brightness < 0.97) notes.push('redupkan highlight');
  if (contrast > 1.03) notes.push('kontras seimbang');
  if (Math.abs(warmth) > 0.015) notes.push(warmth > 0 ? 'hangat natural' : 'netral warna');

  return {
    brightness,
    contrast,
    warmth,
    summary: notes.length ? notes.join(', ') : 'sudah seimbang'
  };
}

/**
 * Helper dekode gambar yang menjaga orientasi EXIF dengan fallback lintas-browser.
 * @param {Blob | File} fileOrBlob
 * @returns {Promise<ImageBitmap | HTMLImageElement>}
 */
export async function decodeImageSafe(fileOrBlob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(fileOrBlob, { imageOrientation: 'from-image' });
    } catch {
      try {
        return await createImageBitmap(fileOrBlob);
      } catch {
        // Lanjut ke fallback HTMLImageElement
      }
    }
  }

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
