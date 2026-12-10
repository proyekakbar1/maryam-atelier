/**
 * engine/filter_renderer.js
 * Core Image Engine (Partisi 2 / P1 + Skin Studio):
 * - Parser 3D LUT (.cube) dengan validasi DOMAIN_MIN/MAX & LUT_3D_SIZE
 * - Pipeline WebGL2 Fragment Shader (AutoFix, Skin Studio YCbCr Mask, 3D LUT Texture, Halation, Ghosting, Grain)
 * - Fallback otomatis ke Canvas2D jika WebGL2 tidak tersedia (termasuk CPU skin isolation)
 * - Antrean render asinkron untuk thumbnail strip agar UI tetap responsif
 */

import { applySkinToRgbaBuffer, resolveSkinParams } from './skin_processor.js';

const lutPromiseCache = new Map();

/**
 * Mem-parse isi teks file .cube menjadi data RGBA8 siap pakai oleh WebGL2 3D Texture.
 * @param {string} text
 * @returns {{ title: string, size: number, domainMin: [number, number, number], domainMax: [number, number, number], data: Uint8Array }}
 */
export function parseCubeText(text) {
  const lines = text.split(/\r?\n/);
  let title = '';
  let size = 0;
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  const rgbValues = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;

    if (raw.startsWith('TITLE')) {
      title = raw.slice(5).trim().replace(/^"|"$/g, '');
      continue;
    }
    if (raw.startsWith('LUT_3D_SIZE')) {
      size = parseInt(raw.split(/\s+/)[1], 10);
      continue;
    }
    if (raw.startsWith('DOMAIN_MIN')) {
      const p = raw.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMin = p;
      continue;
    }
    if (raw.startsWith('DOMAIN_MAX')) {
      const p = raw.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMax = p;
      continue;
    }
    if (raw.startsWith('LUT_1D_SIZE')) {
      throw new Error('LUT 1D tidak didukung; gunakan LUT_3D_SIZE.');
    }

    const parts = raw.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        rgbValues.push(r, g, b);
      }
    }
  }

  if (!size || size < 2) {
    throw new Error('Header LUT_3D_SIZE tidak valid atau tidak ditemukan.');
  }

  const expectedEntries = size * size * size;
  if (rgbValues.length !== expectedEntries * 3) {
    throw new Error(`Jumlah entri LUT tidak cocok: ditemukan ${rgbValues.length / 3}, seharusnya ${expectedEntries}.`);
  }

  // Pack ke RGBA8 untuk kompatibilitas universal TEXTURE_3D + LINEAR filtering di semua GPU
  const data = new Uint8Array(expectedEntries * 4);
  for (let i = 0, j = 0; i < rgbValues.length; i += 3, j += 4) {
    data[j] = Math.max(0, Math.min(255, Math.round(rgbValues[i] * 255)));
    data[j + 1] = Math.max(0, Math.min(255, Math.round(rgbValues[i + 1] * 255)));
    data[j + 2] = Math.max(0, Math.min(255, Math.round(rgbValues[i + 2] * 255)));
    data[j + 3] = 255;
  }

  return { title, size, domainMin, domainMax, data };
}

/**
 * Memuat dan mem-parse file 3D LUT (.cube) dengan cache deduplikasi.
 * @param {string | null} url
 */
export async function loadCubeLUT(url) {
  if (!url) return null;
  if (lutPromiseCache.has(url)) return lutPromiseCache.get(url);

  const promise = (async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Gagal memuat LUT (${res.status}): ${url}`);
    const text = await res.text();
    return parseCubeText(text);
  })();

  lutPromiseCache.set(url, promise);
  try {
    return await promise;
  } catch (err) {
    lutPromiseCache.delete(url);
    throw err;
  }
}

/* ==========================================================================
   WebGL2 Shared Pipeline
   ========================================================================== */

const VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 1.0 - (aPos.y * 0.5 + 0.5));
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

uniform sampler2D uImage;
uniform sampler3D uLut;
uniform vec2 uTexelSize;

uniform float uAutoBrightness;
uniform float uAutoContrast;
uniform float uAutoWarmth;

uniform int uHasLut;
uniform float uLutSize;
uniform vec3 uDomainMin;
uniform vec3 uDomainMax;

uniform float uIntensity;
uniform float uBrightness;
uniform float uContrast;
uniform float uSaturation;
uniform float uWarmth;
uniform float uFade;
uniform float uSilkySkin;
uniform float uHalation;
uniform float uGhosting;
uniform float uGrain;

uniform int uSkinActive;
uniform float uSkinSmoothness;
uniform float uSkinLightness;
uniform float uSkinEvenness;
uniform float uSkinWarmth;
uniform float uSkinTint;
uniform float uSkinSat;
uniform int uSkinPreviewMask;

in vec2 vUv;
out vec4 outColor;

float calcLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Mask kulit multi-ruang (YCbCr + RGB + Sat + Luma): fokus wajah/tangan/kaki, abaikan kain & latar
float calcSkinMask(vec3 c) {
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  float cb = 0.5 - 0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float cr = 0.5 + 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;

  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float sat = maxC > 0.001 ? (maxC - minC) / maxC : 0.0;

  float cbMask = smoothstep(0.28, 0.34, cb) * (1.0 - smoothstep(0.48, 0.53, cb));
  float crMask = smoothstep(0.515, 0.555, cr) * (1.0 - smoothstep(0.67, 0.73, cr));
  float rgMask = smoothstep(-0.01, 0.04, c.r - c.g) * smoothstep(0.01, 0.06, c.r - c.b);
  float yMask = smoothstep(0.05, 0.14, y) * (1.0 - smoothstep(0.92, 0.99, y));
  float satMask = 1.0 - smoothstep(0.58, 0.76, sat);

  return clamp(cbMask * crMask * rgMask * yMask * satMask, 0.0, 1.0);
}

vec3 applyBasicTone(vec3 c, float bright, float cont, float warm) {
  c *= bright;
  c = (c - 0.5) * cont + 0.5;
  c.r += warm * 0.22;
  c.b -= warm * 0.22;
  return clamp(c, 0.0, 1.0);
}

vec3 applySilkySkin(vec2 uv, vec3 center, float amount, float centerMask) {
  if (amount <= 0.001 || centerMask <= 0.01) return center;

  vec2 offsets[12] = vec2[](
    vec2(-2.0, -2.0), vec2(0.0, -2.5), vec2(2.0, -2.0),
    vec2(-2.5,  0.0),                  vec2(2.5,  0.0),
    vec2(-2.0,  2.0), vec2(0.0,  2.5), vec2(2.0,  2.0),
    vec2(-4.0, -1.5), vec2(4.0,  1.5), vec2(-1.5, 4.0), vec2(1.5, -4.0)
  );

  vec3 acc = center;
  float weightSum = 1.0;
  float stepMul = mix(1.4, 2.6, amount);
  for (int i = 0; i < 12; i++) {
    vec3 s = texture(uImage, clamp(uv + offsets[i] * uTexelSize * stepMul, 0.0, 1.0)).rgb;
    float sMask = calcSkinMask(s);
    float diff = length(s - center);
    float w = exp(-diff * 15.0) * sMask;
    acc += s * w;
    weightSum += w;
  }
  vec3 smoothed = acc / weightSum;
  return mix(center, smoothed, amount * centerMask * 0.88);
}

vec3 applySkinStudio(vec3 c, float mask) {
  if (uSkinActive == 0 || mask <= 0.005) return c;
  vec3 a = c;

  // 1. Evenness: meratakan rona kemerahan/belang kulit wajah, tangan & kaki
  if (uSkinEvenness > 0.005) {
    float l = calcLuma(a);
    vec3 ideal = clamp(vec3(l * 1.12 + 0.04, l * 0.96, l * 0.84 - 0.02), 0.0, 1.0);
    a = mix(a, ideal, uSkinEvenness * 0.42);
  }

  // 2. Undertone Preset (warmth, tint, saturation)
  a.r = clamp(a.r + uSkinWarmth * 0.35 + uSkinTint * 0.22, 0.0, 1.0);
  a.g = clamp(a.g + uSkinWarmth * 0.08 - uSkinTint * 0.18, 0.0, 1.0);
  a.b = clamp(a.b - uSkinWarmth * 0.32 + uSkinTint * 0.06, 0.0, 1.0);

  float lt = calcLuma(a);
  a = clamp(mix(vec3(lt), a, uSkinSat), 0.0, 1.0);

  // 3. Putih / Gelap khusus kulit (non-linear agar dimensi kulit tetap hidup)
  if (uSkinLightness > 0.005) {
    float gamma = mix(1.0, 0.58, uSkinLightness);
    a = pow(max(a, vec3(0.0001)), vec3(gamma));
    float l2 = calcLuma(a);
    a = clamp(mix(a, vec3(l2), uSkinLightness * 0.08) + vec3(0.032, 0.03, 0.034) * uSkinLightness, 0.0, 1.0);
  } else if (uSkinLightness < -0.005) {
    float darkAmt = -uSkinLightness;
    float gamma = mix(1.0, 1.48, darkAmt);
    float scale = 1.0 - darkAmt * 0.22;
    a = pow(max(a, vec3(0.0001)), vec3(gamma)) * scale;
    float l2 = calcLuma(a);
    a = clamp(vec3(
      mix(l2, a.r, 1.0 + darkAmt * 0.12),
      mix(l2, a.g, 1.0 + darkAmt * 0.08),
      mix(l2, a.b, 1.0 + darkAmt * 0.05)
    ), 0.0, 1.0);
  }

  return mix(c, a, mask);
}

vec3 sampleLut3D(vec3 c) {
  vec3 norm = clamp((c - uDomainMin) / max(vec3(0.0001), uDomainMax - uDomainMin), 0.0, 1.0);
  vec3 scale = vec3((uLutSize - 1.0) / uLutSize);
  vec3 offset = vec3(0.5 / uLutSize);
  return texture(uLut, norm * scale + offset).rgb;
}

void main() {
  vec4 baseSample = texture(uImage, vUv);
  vec3 col = baseSample.rgb;
  float rawSkinMask = calcSkinMask(col);

  // 1. Silky Skin / Kehalusan Kulit (hanya pada mask kulit, tanpa merembes warna kain)
  float effectiveSmooth = clamp(max(uSilkySkin * uIntensity, uSkinSmoothness), 0.0, 1.0);
  col = applySilkySkin(vUv, col, effectiveSmooth, rawSkinMask);

  // 2. Echo / Ghosting (untuk efek Experiment)
  if (uGhosting > 0.001) {
    vec3 echo1 = texture(uImage, clamp(vUv + vec2(0.014, -0.005) * uIntensity, 0.0, 1.0)).rgb;
    vec3 echo2 = texture(uImage, clamp(vUv - vec2(0.014, -0.005) * uIntensity, 0.0, 1.0)).rgb;
    col = mix(col, (echo1 + echo2) * 0.5, uGhosting * 0.45 * uIntensity);
  }

  // 3. Auto Fix Netralisasi
  col = applyBasicTone(col, uAutoBrightness, uAutoContrast, uAutoWarmth);

  // 4. Skin Studio (Tipe Skin Tone, Putih/Gelap, Evenness — strictly masked to skin)
  float skinMask = calcSkinMask(col);
  col = applySkinStudio(col, skinMask);

  // 5. 3D LUT Color Grading + Parameter Sekunder
  vec3 graded = col;
  if (uHasLut == 1) {
    graded = sampleLut3D(graded);
  }

  // Penyesuaian tambahan dari params JSON
  graded = applyBasicTone(graded, uBrightness, uContrast, uWarmth);
  float y = calcLuma(graded);
  graded = clamp(mix(vec3(y), graded, uSaturation), 0.0, 1.0);
  graded = clamp(graded * (1.0 - uFade) + vec3(uFade), 0.0, 1.0);

  col = mix(col, graded, uIntensity);

  // 6. Halation Glow pada area terang
  if (uHalation > 0.001) {
    vec2 hOff[4] = vec2[](
      vec2(-4.0, 0.0), vec2(4.0, 0.0), vec2(0.0, -4.0), vec2(0.0, 4.0)
    );
    vec3 bloom = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      vec3 s = texture(uImage, clamp(vUv + hOff[i] * uTexelSize * 2.2, 0.0, 1.0)).rgb;
      float hl = smoothstep(0.72, 0.98, calcLuma(s));
      bloom += s * hl;
    }
    bloom *= 0.25;
    col = clamp(col + vec3(1.0, 0.42, 0.22) * calcLuma(bloom) * uHalation * uIntensity * 0.85, 0.0, 1.0);
  }

  // 7. Film Grain (lebih halus di shadow/highlight ekstrem)
  if (uGrain > 0.001) {
    float n = hash12(vUv * 1024.0) - 0.5;
    float midMask = 1.0 - abs(calcLuma(col) * 2.0 - 1.0) * 0.4;
    col = clamp(col + n * uGrain * 0.16 * midMask * uIntensity, 0.0, 1.0);
  }

  // 8. Pratinjau Isolasi Mask Kulit (opsional di tab Kulit)
  if (uSkinPreviewMask == 1) {
    float bgLuma = calcLuma(baseSample.rgb) * 0.45;
    vec3 tintedSkin = mix(col, vec3(0.96, 0.74, 0.46), 0.38);
    col = mix(vec3(bgLuma), tintedSkin, skinMask);
  }

  outColor = vec4(col, baseSample.a);
}`;

class WebGL2FilterEngine {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', {
      preserveDrawingBuffer: true,
      premultipliedAlpha: false,
      antialias: false
    });
    this.supported = Boolean(this.gl);
    if (!this.supported) return;

    this.program = this.#createProgram(VERT_SRC, FRAG_SRC);
    this.vao = this.#createQuadVao(this.program);
    this.imageTex = this.#createTexture2D();
    this.lutTexCache = new Map();
    this.dummyLutTex = this.#createIdentityLutTexture();
    this.lastSource = null;
    this.lastUpload = null;
    this.lastUploadW = 0;
    this.lastUploadH = 0;
    this.maxTextureSize = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) || 4096;
    this.scratchCanvas = null;
    this.uniforms = this.#cacheUniforms();
  }

  #compileShader(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`WebGL2 shader error: ${log}`);
    }
    return shader;
  }

  #createProgram(vertSrc, fragSrc) {
    const gl = this.gl;
    const vs = this.#compileShader(gl.VERTEX_SHADER, vertSrc);
    const fs = this.#compileShader(gl.FRAGMENT_SHADER, fragSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`WebGL2 link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return prog;
  }

  #createQuadVao(program) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vao;
  }

  #createTexture2D() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  /**
   * Siapkan tekstur sumber untuk diunggah ke GPU.
   * Foto resolusi penuh (mis. 12MP) yang langsung diunggah lalu digambar ke target
   * pratinjau yang jauh lebih kecil hanya diminifikasi dengan filter bilinear
   * (LINEAR tanpa mipmap), sehingga detail halus hilang dan pratinjau tampak blur
   * di perangkat mobile. Karena itu sumber diperkecil lebih dulu ke ukuran target
   * memakai penajaman area berkualitas tinggi dari Canvas2D (drawImage).
   * Skala blur efek (silky skin/halation) tetap mengacu resolusi sumber asli
   * karena uTexelSize dihitung dari dimensi asli, bukan dari tekstur unggahan.
   */
  #resolveUploadSource(source, srcW, srcH, targetW, targetH) {
    const cap = this.maxTextureSize || 4096;
    const srcLong = Math.max(srcW, srcH);
    const targetLong = Math.max(1, Math.max(targetW, targetH));
    const needsDownscale = srcLong > targetLong * 1.25 || srcLong > cap;
    if (!needsDownscale) return source;

    const limitLong = Math.max(1, Math.round(Math.min(srcLong, Math.min(targetLong, cap))));
    const scale = limitLong / srcLong;
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    if (!this.scratchCanvas) this.scratchCanvas = document.createElement('canvas');
    const scratch = this.scratchCanvas;
    if (scratch.width !== dstW || scratch.height !== dstH) {
      scratch.width = dstW;
      scratch.height = dstH;
    }
    const sctx = scratch.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.clearRect(0, 0, dstW, dstH);
    sctx.drawImage(source, 0, 0, dstW, dstH);
    return scratch;
  }

  #createIdentityLutTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    const id = new Uint8Array([
      0, 0, 0, 255, 255, 0, 0, 255,
      0, 255, 0, 255, 255, 255, 0, 255,
      0, 0, 255, 255, 255, 0, 255, 255,
      0, 255, 255, 255, 255, 255, 255, 255
    ]);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, id);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    return tex;
  }

  #getOrUploadLutTexture(lutKey, parsedLut) {
    if (this.lutTexCache.has(lutKey)) return this.lutTexCache.get(lutKey);
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      parsedLut.size,
      parsedLut.size,
      parsedLut.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      parsedLut.data
    );
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    this.lutTexCache.set(lutKey, tex);
    return tex;
  }

  #cacheUniforms() {
    const gl = this.gl;
    const names = [
      'uImage', 'uLut', 'uTexelSize',
      'uAutoBrightness', 'uAutoContrast', 'uAutoWarmth',
      'uHasLut', 'uLutSize', 'uDomainMin', 'uDomainMax',
      'uIntensity', 'uBrightness', 'uContrast', 'uSaturation',
      'uWarmth', 'uFade', 'uSilkySkin', 'uHalation', 'uGhosting', 'uGrain',
      'uSkinActive', 'uSkinSmoothness', 'uSkinLightness', 'uSkinEvenness',
      'uSkinWarmth', 'uSkinTint', 'uSkinSat', 'uSkinPreviewMask'
    ];
    const map = {};
    names.forEach((n) => { map[n] = gl.getUniformLocation(this.program, n); });
    return map;
  }

  render({ source, targetCanvas, autoFixParams, skinParams, preset, parsedLut, intensity }) {
    const gl = this.gl;
    const w = targetCanvas.width;
    const h = targetCanvas.height;

    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    gl.viewport(0, 0, w, h);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
    const srcW = source.width || w;
    const srcH = source.height || h;
    const upload = this.#resolveUploadSource(source, srcW, srcH, w, h);
    const uploadW = upload.width || w;
    const uploadH = upload.height || h;
    if (
      this.lastSource !== source ||
      this.lastUpload !== upload ||
      this.lastUploadW !== uploadW ||
      this.lastUploadH !== uploadH
    ) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, upload);
      this.lastSource = source;
      this.lastUpload = upload;
      this.lastUploadW = uploadW;
      this.lastUploadH = uploadH;
    }

    gl.activeTexture(gl.TEXTURE1);
    if (parsedLut) {
      const lutTex = this.#getOrUploadLutTexture(preset.lutFile, parsedLut);
      gl.bindTexture(gl.TEXTURE_3D, lutTex);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, this.dummyLutTex);
    }

    const u = this.uniforms;
    const p = preset?.params || {};
    gl.uniform1i(u.uImage, 0);
    gl.uniform1i(u.uLut, 1);
    gl.uniform2f(u.uTexelSize, 1 / Math.max(1, srcW), 1 / Math.max(1, srcH));

    gl.uniform1f(u.uAutoBrightness, autoFixParams?.brightness ?? 1.0);
    gl.uniform1f(u.uAutoContrast, autoFixParams?.contrast ?? 1.0);
    gl.uniform1f(u.uAutoWarmth, autoFixParams?.warmth ?? 0.0);

    gl.uniform1i(u.uHasLut, parsedLut ? 1 : 0);
    gl.uniform1f(u.uLutSize, parsedLut?.size ?? 2.0);
    gl.uniform3fv(u.uDomainMin, parsedLut?.domainMin ?? [0, 0, 0]);
    gl.uniform3fv(u.uDomainMax, parsedLut?.domainMax ?? [1, 1, 1]);

    gl.uniform1f(u.uIntensity, preset ? intensity : 1.0);
    gl.uniform1f(u.uBrightness, p.brightness ?? 1.0);
    gl.uniform1f(u.uContrast, p.contrast ?? 1.0);
    gl.uniform1f(u.uSaturation, p.saturation ?? 1.0);
    gl.uniform1f(u.uWarmth, p.warmth ?? 0.0);
    gl.uniform1f(u.uFade, p.fade ?? 0.0);
    gl.uniform1f(u.uSilkySkin, p.silkySkin ?? 0.0);
    gl.uniform1f(u.uHalation, p.halation ?? 0.0);
    gl.uniform1f(u.uGhosting, p.ghosting ?? 0.0);
    gl.uniform1f(u.uGrain, p.grain ?? 0.0);

    const sk = resolveSkinParams(skinParams);
    gl.uniform1i(u.uSkinActive, sk.active ? 1 : 0);
    gl.uniform1f(u.uSkinSmoothness, sk.smoothness);
    gl.uniform1f(u.uSkinLightness, sk.lightness);
    gl.uniform1f(u.uSkinEvenness, sk.evenness);
    gl.uniform1f(u.uSkinWarmth, sk.warmth);
    gl.uniform1f(u.uSkinTint, sk.tint);
    gl.uniform1f(u.uSkinSat, sk.saturation);
    gl.uniform1i(u.uSkinPreviewMask, sk.previewMask ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    const ctx = targetCanvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.canvas, 0, 0, w, h);
  }
}

let sharedEngine = null;
function getEngine() {
  if (sharedEngine !== null) return sharedEngine;
  try {
    const engine = new WebGL2FilterEngine();
    sharedEngine = engine.supported ? engine : false;
  } catch (err) {
    console.warn('WebGL2 tidak aktif, menggunakan fallback Canvas2D:', err);
    sharedEngine = false;
  }
  return sharedEngine;
}

function renderCanvas2DFallback({ source, targetCanvas, autoFixParams, skinParams, preset, intensity }) {
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const ctx = targetCanvas.getContext('2d');
  const p = preset?.params || {};
  const mix = (target, neutral = 1) => neutral + (target - neutral) * (preset ? intensity : 1);

  const bright = (autoFixParams?.brightness ?? 1) * mix(p.brightness ?? 1, 1);
  const cont = (autoFixParams?.contrast ?? 1) * mix(p.contrast ?? 1, 1);
  const sat = mix(p.saturation ?? 1, 1);
  const warm = (autoFixParams?.warmth ?? 0) + (p.warmth ?? 0) * (preset ? intensity : 1);
  const sepiaAmt = warm > 0 ? Math.min(0.35, warm * 1.4) : 0;

  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.filter = `brightness(${bright.toFixed(3)}) contrast(${cont.toFixed(3)}) saturate(${sat.toFixed(3)}) sepia(${sepiaAmt.toFixed(3)})`;
  ctx.drawImage(source, 0, 0, w, h);
  ctx.filter = 'none';
  ctx.restore();

  const sk = resolveSkinParams(skinParams);
  if (sk.active) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const updated = applySkinToRgbaBuffer(imgData.data, w, h, skinParams);
    imgData.data.set(updated);
    ctx.putImageData(imgData, 0, 0);
  }
}

/**
 * Merender pipeline foto ke targetCanvas (WebGL2 utama, Canvas2D fallback).
 */
export async function renderFilterPipeline({ source, targetCanvas, autoFixParams, skinParams = null, preset, intensity = 1.0 }) {
  let parsedLut = null;
  if (preset?.lutFile) {
    try {
      parsedLut = await loadCubeLUT(preset.lutFile);
    } catch (err) {
      console.warn(err.message);
    }
  }

  const engine = getEngine();
  if (engine) {
    engine.render({ source, targetCanvas, autoFixParams, skinParams, preset, parsedLut, intensity });
    return;
  }

  renderCanvas2DFallback({ source, targetCanvas, autoFixParams, skinParams, preset, intensity });
}

/* ==========================================================================
   Antrean Render Thumbnail Asinkron (Mencegah Main-Thread Freeze)
   ========================================================================== */
let thumbQueue = Promise.resolve();
let cachedThumbSource = null;
let cachedCropCanvas = null;
let cachedCropSize = 0;

function getCroppedThumbSource(sourceThumb, size) {
  if (cachedThumbSource === sourceThumb && cachedCropSize === size && cachedCropCanvas) {
    return cachedCropCanvas;
  }
  const srcRatio = sourceThumb.width / sourceThumb.height;
  const sx = srcRatio > 1 ? (sourceThumb.width - sourceThumb.height) / 2 : 0;
  const sy = srcRatio < 1 ? (sourceThumb.height - sourceThumb.width) / 2 : 0;
  const sDim = Math.min(sourceThumb.width, sourceThumb.height);

  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = size;
  cropCanvas.height = size;
  cropCanvas.getContext('2d').drawImage(sourceThumb, sx, sy, sDim, sDim, 0, 0, size, size);

  cachedThumbSource = sourceThumb;
  cachedCropCanvas = cropCanvas;
  cachedCropSize = size;
  return cropCanvas;
}

/**
 * Merender thumbnail pratinjau kecil untuk strip preset secara berurutan (queued).
 */
export function renderPresetThumbnail({ sourceThumb, preset, size = 96 }) {
  const job = thumbQueue.then(async () => {
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = size;
    thumbCanvas.height = size;
    const cropped = getCroppedThumbSource(sourceThumb, size);

    await renderFilterPipeline({
      source: cropped,
      targetCanvas: thumbCanvas,
      autoFixParams: null,
      preset,
      intensity: 1.0
    });

    // Yield singkat agar interaksi pengguna tetap mulus saat banyak kartu dirender
    await new Promise((r) => requestAnimationFrame(r));
    return thumbCanvas;
  });

  thumbQueue = job.catch(() => {});
  return job;
}
