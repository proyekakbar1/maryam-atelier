/**
 * engine/overlay_renderer.js
 * Sistem Overlay Independen (Partisi 4 / P3):
 * - Overlay Prosedural adaptif rasio aspek (Frames, 35mm, HUD, Date Stamp, Event Cards)
 * - Overlay Asset Blend (SVG/PNG lokal dengan object-fit cover proporsional tanpa distorsi)
 */

export const SUPPORTED_OVERLAY_TYPES = [
  'procedural-leak',
  'procedural-dust',
  'procedural-frame',
  'procedural-datestamp',
  'procedural-hud',
  'procedural-atmosphere',
  'procedural-vignette',
  'procedural-optical',
  'asset-blend'
];

const assetImageCache = new Map();

/**
 * Memuat aset overlay lokal (PNG/SVG) dengan cache deduplikasi.
 * @param {string} url
 * @returns {Promise<HTMLImageElement>}
 */
export function loadOverlayImage(url) {
  if (assetImageCache.has(url)) return assetImageCache.get(url);

  const promise = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(new Error(`Gagal memuat aset overlay: ${url} (${err?.type || 'error'})`));
    img.src = url;
  });

  assetImageCache.set(url, promise);
  return promise.catch((err) => {
    assetImageCache.delete(url);
    throw err;
  });
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawProceduralLeak(ctx, w, h, minSide, params = {}, intensity = 1) {
  ctx.globalCompositeOperation = 'screen';
  const alpha = (params.opacity ?? 0.45) * intensity;
  const variant = params.variant || 'amber-left';

  if (variant === 'rainbow') {
    const grad = ctx.createLinearGradient(0, h * 0.15, w * 0.75, h * 0.85);
    grad.addColorStop(0, `rgba(255, 110, 160, ${alpha * 0.85})`);
    grad.addColorStop(0.28, `rgba(255, 200, 95, ${alpha * 0.7})`);
    grad.addColorStop(0.55, `rgba(115, 225, 210, ${alpha * 0.45})`);
    grad.addColorStop(1, 'rgba(115, 225, 210, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  if (variant === 'red-burn') {
    const grad = ctx.createRadialGradient(w * 0.92, h * 0.25, minSide * 0.03, w * 0.9, h * 0.35, minSide * 0.82);
    grad.addColorStop(0, `rgba(255, 72, 48, ${alpha})`);
    grad.addColorStop(0.45, `rgba(215, 38, 28, ${alpha * 0.55})`);
    grad.addColorStop(1, 'rgba(180, 20, 20, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  if (variant === 'emerald-flare') {
    const grad = ctx.createRadialGradient(w * 0.86, h * 0.72, minSide * 0.02, w * 0.82, h * 0.68, minSide * 0.78);
    grad.addColorStop(0, `rgba(92, 235, 192, ${alpha})`);
    grad.addColorStop(0.42, `rgba(38, 178, 152, ${alpha * 0.45})`);
    grad.addColorStop(1, 'rgba(20, 120, 110, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  if (variant === 'magenta-edge') {
    const grad = ctx.createLinearGradient(w, 0, w * 0.35, h * 0.75);
    grad.addColorStop(0, `rgba(242, 92, 168, ${alpha})`);
    grad.addColorStop(0.4, `rgba(188, 96, 230, ${alpha * 0.45})`);
    grad.addColorStop(1, 'rgba(188, 96, 230, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  // Default: Warm Amber Side Leak
  const grad = ctx.createRadialGradient(w * 0.08, h * 0.35, minSide * 0.02, w * 0.15, h * 0.45, minSide * 0.78);
  grad.addColorStop(0, `rgba(255, 168, 72, ${alpha})`);
  grad.addColorStop(0.55, `rgba(255, 98, 42, ${alpha * 0.42})`);
  grad.addColorStop(1, 'rgba(255, 98, 42, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

function drawProceduralDust(ctx, w, h, minSide, params = {}, intensity = 1) {
  const variant = params.variant || 'fine-dust';
  const alpha = (params.opacity ?? 0.55) * intensity;

  if (variant === 'scratches') {
    ctx.strokeStyle = `rgba(255, 248, 236, ${alpha * 0.52})`;
    ctx.lineWidth = Math.max(0.7, minSide / 950);
    const lines = 18;
    for (let i = 0; i < lines; i += 1) {
      const x = (((i * 3571 + 419) % 1000) / 1000) * w;
      const y1 = (((i * 2113) % 1000) / 1000) * h;
      const len = (0.08 + ((i * 97) % 100) / 450) * h;
      ctx.beginPath();
      ctx.moveTo(x, y1);
      ctx.lineTo(x + (i % 2 === 0 ? 2 : -2), Math.min(h, y1 + len));
      ctx.stroke();
    }
    return;
  }

  if (variant === 'halftone') {
    const step = Math.max(10, Math.round(minSide / 58));
    ctx.fillStyle = `rgba(20, 20, 22, ${0.14 * intensity})`;
    for (let y = step / 2; y < h; y += step) {
      for (let x = step / 2; x < w; x += step) {
        ctx.beginPath();
        ctx.arc(x, y, step * 0.16, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    return;
  }

  if (variant === 'fibers') {
    ctx.strokeStyle = `rgba(250, 244, 232, ${alpha * 0.6})`;
    ctx.lineWidth = Math.max(0.7, minSide / 850);
    for (let i = 0; i < 36; i += 1) {
      const x = (((i * 4517 + 131) % 1000) / 1000) * w;
      const y = (((i * 7129 + 269) % 1000) / 1000) * h;
      const len = (0.015 + (i % 5) * 0.008) * minSide;
      const ang = ((i * 53) % 360) * (Math.PI / 180);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + Math.cos(ang) * len * 0.5 + 3, y + Math.sin(ang) * len * 0.5 - 3, x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      ctx.stroke();
    }
    return;
  }

  if (variant === 'dark-specks') {
    const specks = Math.round(140 * (params.density ?? 0.45));
    ctx.fillStyle = `rgba(18, 16, 15, ${alpha * 0.55})`;
    for (let i = 0; i < specks; i += 1) {
      const x = (((i * 6131 + 83) % 1000) / 1000) * w;
      const y = (((i * 4951 + 197) % 1000) / 1000) * h;
      const r = ((i % 3) + 0.5) * (minSide / 820);
      ctx.beginPath();
      ctx.arc(x, y, Math.max(0.6, r), 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }

  // Fine Film Dust
  const dots = Math.round(160 * (params.density ?? 0.35));
  ctx.fillStyle = `rgba(255, 250, 240, ${alpha * 0.78})`;
  for (let i = 0; i < dots; i += 1) {
    const x = (((i * 7919) % 1000) / 1000) * w;
    const y = (((i * 6271) % 1000) / 1000) * h;
    const r = ((i % 3) + 0.6) * (minSide / 900);
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0.6, r), 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawProceduralFrame(ctx, targetCanvas, w, h, minSide, params = {}, intensity = 1) {
  const style = params.style || 'minimal-white';

  const snapshot = document.createElement('canvas');
  snapshot.width = w;
  snapshot.height = h;
  snapshot.getContext('2d').drawImage(targetCanvas, 0, 0);

  if (style === 'film-35mm') {
    const isPortrait = h >= w;
    const band = Math.round(minSide * 0.085);
    ctx.fillStyle = '#141416';
    ctx.fillRect(0, 0, w, h);

    if (isPortrait) {
      ctx.drawImage(snapshot, band, 0, w - band * 2, h);
    } else {
      ctx.drawImage(snapshot, 0, band, w, h - band * 2);
    }

    // Lubang sprocket 35mm adaptif orientasi
    ctx.fillStyle = '#FAF8F5';
    const holeLong = Math.round(band * 0.42);
    const holeShort = Math.round(band * 0.3);
    const gap = Math.round(holeLong * 1.85);

    if (isPortrait) {
      for (let y = gap * 0.4; y < h - holeLong; y += gap) {
        drawRoundedRect(ctx, (band - holeShort) / 2, y, holeShort, holeLong, 3);
        ctx.fill();
        drawRoundedRect(ctx, w - band + (band - holeShort) / 2, y, holeShort, holeLong, 3);
        ctx.fill();
      }
    } else {
      for (let x = gap * 0.4; x < w - holeLong; x += gap) {
        drawRoundedRect(ctx, x, (band - holeShort) / 2, holeLong, holeShort, 3);
        ctx.fill();
        drawRoundedRect(ctx, x, h - band + (band - holeShort) / 2, holeLong, holeShort, 3);
        ctx.fill();
      }
    }
    return;
  }

  if (style === 'rounded-card') {
    const pad = Math.round(minSide * 0.045);
    const rad = Math.round(minSide * 0.04);
    ctx.fillStyle = '#FAF8F5';
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    drawRoundedRect(ctx, pad, pad, w - pad * 2, h - pad * 2, rad);
    ctx.clip();
    ctx.drawImage(snapshot, pad, pad, w - pad * 2, h - pad * 2);
    ctx.restore();
    return;
  }

  if (style === 'slide-mount') {
    const pad = Math.round(minSide * 0.075);
    ctx.fillStyle = '#ECE7DD';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(26,26,26,0.18)';
    ctx.lineWidth = Math.max(1, minSide * 0.003);
    ctx.strokeRect(pad * 0.5, pad * 0.5, w - pad, h - pad);
    ctx.drawImage(snapshot, pad, pad, w - pad * 2, h - pad * 2);
    ctx.fillStyle = '#6E6A63';
    ctx.font = `600 ${Math.max(10, Math.round(minSide * 0.02))}px monospace`;
    ctx.textAlign = 'left';
    ctx.fillText('KODACHROME · 35MM SLIDE', pad, pad * 0.38);
    return;
  }

  if (style === 'gallery-mat') {
    const pad = Math.round(minSide * 0.095);
    ctx.fillStyle = '#F7F4EE';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(26, 26, 26, 0.16)';
    ctx.lineWidth = Math.max(1, minSide * 0.0025);
    ctx.strokeRect(pad - 2, pad - 2, w - pad * 2 + 4, h - pad * 2 + 4);
    ctx.drawImage(snapshot, pad, pad, w - pad * 2, h - pad * 2);
    return;
  }

  if (style === 'cinema-letterbox') {
    const targetRatio = 2.39;
    const currentRatio = w / Math.max(1, h);
    const barH = currentRatio < targetRatio
      ? Math.max(Math.round(h * 0.08), Math.round((h - w / targetRatio) / 2))
      : Math.round(h * 0.1);
    ctx.fillStyle = `rgba(10, 10, 12, ${Math.min(1, intensity)})`;
    ctx.fillRect(0, 0, w, barH);
    ctx.fillRect(0, h - barH, w, barH);
    return;
  }

  if (style === 'contact-sheet') {
    const outer = Math.round(minSide * 0.05);
    const inner = Math.round(minSide * 0.014);
    ctx.fillStyle = '#161618';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(snapshot, outer, outer, w - outer * 2, h - outer * 2);
    ctx.strokeStyle = '#FAF8F5';
    ctx.lineWidth = Math.max(1, inner * 0.25);
    ctx.strokeRect(outer - inner, outer - inner, w - (outer - inner) * 2, h - (outer - inner) * 2);
    ctx.fillStyle = '#E5B96F';
    ctx.font = `600 ${Math.max(10, Math.round(minSide * 0.018))}px monospace`;
    ctx.textAlign = 'left';
    ctx.fillText('24A  ·  PORTRA 400  ·  ATELIER', outer, outer * 0.56);
    return;
  }

  // Minimal White, Polaroid, Wedding, Graduation, Family Templates
  const isEventBottom = [
    'polaroid',
    'wedding-ivory',
    'wedding-editorial',
    'wedding-gold-foil',
    'atelier-arch',
    'graduation-polaroid',
    'graduation-clean',
    'family-scrapbook',
    'family-moment'
  ].includes(style);

  const pad = Math.round(minSide * (params.borderRatio ?? 0.05));
  const bottomPad = isEventBottom ? Math.round(pad * 2.9) : pad;

  const bgMap = {
    'wedding-ivory': '#FAF5EC',
    'wedding-editorial': '#FFFFFF',
    'wedding-gold-foil': '#FBF6EC',
    'atelier-arch': '#1B221E',
    'graduation-polaroid': '#FBF9F5',
    'graduation-clean': '#FFFFFF',
    'family-scrapbook': '#F5EFE6',
    'family-moment': '#FAF8F5',
    polaroid: '#FFFFFF',
    'minimal-white': '#FFFFFF'
  };
  ctx.fillStyle = bgMap[style] || '#FFFFFF';
  ctx.fillRect(0, 0, w, h);

  if (style === 'atelier-arch') {
    const imgX = pad;
    const imgY = pad;
    const imgW = w - pad * 2;
    const imgH = h - pad - bottomPad;
    const archR = Math.min(imgW / 2, imgH * 0.45);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(imgX, imgY + imgH);
    ctx.lineTo(imgX, imgY + archR);
    ctx.ellipse(imgX + imgW / 2, imgY + archR, imgW / 2, archR, 0, Math.PI, 0, false);
    ctx.lineTo(imgX + imgW, imgY + imgH);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(snapshot, imgX, imgY, imgW, imgH);
    ctx.restore();
    ctx.strokeStyle = `rgba(212, 175, 106, ${0.72 * intensity})`;
    ctx.lineWidth = Math.max(1.2, minSide * 0.003);
    ctx.stroke();
  } else {
    ctx.drawImage(snapshot, pad, pad, w - pad * 2, h - pad - bottomPad);
  }

  if (style === 'wedding-ivory' || style === 'wedding-editorial' || style === 'wedding-gold-foil' || style === 'graduation-clean') {
    ctx.strokeStyle = style === 'graduation-clean'
      ? `rgba(40, 40, 44, ${0.35 * intensity})`
      : `rgba(184, 138, 68, ${style === 'wedding-gold-foil' ? 0.85 * intensity : 0.55 * intensity})`;
    ctx.lineWidth = Math.max(1, minSide * (style === 'wedding-gold-foil' ? 0.004 : 0.0025));
    ctx.strokeRect(pad * 0.45, pad * 0.45, w - pad * 0.9, h - pad * 0.9);
    if (style === 'wedding-gold-foil') {
      ctx.strokeRect(pad * 0.65, pad * 0.65, w - pad * 1.3, h - pad * 1.3);
    }
  }

  if (isEventBottom) {
    ctx.fillStyle = style === 'atelier-arch'
      ? '#E2C382'
      : (style.startsWith('wedding') ? '#8C6B32' : '#4A4742');
    ctx.font = `500 ${Math.max(12, Math.round(minSide * 0.025))}px Georgia, serif`;
    ctx.textAlign = 'center';
    ctx.fillText(params.caption || 'Maryam Atelier', w / 2, h - bottomPad * 0.36);
  }
}

function drawProceduralHud(ctx, w, h, minSide, params = {}, intensity = 1) {
  const variant = params.variant || 'mirrorless';
  ctx.globalAlpha = Math.min(1, 0.9 * intensity);

  if (variant === 'vhs-osd') {
    const fs = Math.max(14, Math.round(minSide * 0.036));
    ctx.font = `700 ${fs}px monospace`;
    ctx.fillStyle = '#F5F7FA';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 4;
    ctx.textAlign = 'left';
    ctx.fillText('PLAY ▶', minSide * 0.055, minSide * 0.09);
    ctx.textAlign = 'right';
    ctx.fillText('SP  0:04:28', w - minSide * 0.055, minSide * 0.09);
    ctx.textAlign = 'left';
    const d = new Date();
    ctx.fillText(
      `DEC ${String(d.getDate()).padStart(2, '0')} ${d.getFullYear()}`,
      minSide * 0.055,
      h - minSide * 0.06
    );
    return;
  }

  if (variant === 'super8-gate') {
    const pad = Math.round(minSide * 0.035);
    ctx.fillStyle = '#0D0D0F';
    // Vignette sudut frame Super 8
    ctx.fillRect(0, 0, w, pad);
    ctx.fillRect(0, h - pad, w, pad);
    ctx.fillRect(0, 0, pad, h);
    ctx.fillRect(w - pad, 0, pad, h);
    ctx.fillStyle = '#0D0D0F';
    ctx.fillRect(0, h * 0.44, pad * 1.35, h * 0.12);
    return;
  }

  if (variant === 'rec-camcorder') {
    const fs = Math.max(13, Math.round(minSide * 0.03));
    const pad = minSide * 0.055;
    ctx.font = `700 ${fs}px monospace`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = '#FF4D4D';
    ctx.beginPath();
    ctx.arc(pad + fs * 0.4, pad + fs * 0.35, fs * 0.34, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'left';
    ctx.fillText('REC', pad + fs * 1.05, pad + fs * 0.65);
    ctx.textAlign = 'right';
    ctx.fillText('BAT 84%  00:14:09:22', w - pad, pad + fs * 0.65);
    return;
  }

  if (variant === 'rangefinder') {
    const pad = minSide * 0.1;
    const br = minSide * 0.05;
    ctx.strokeStyle = 'rgba(255, 250, 235, 0.85)';
    ctx.lineWidth = Math.max(1.2, minSide * 0.0022);
    const corners = [
      [pad, pad, 1, 1],
      [w - pad, pad, -1, 1],
      [pad, h - pad, 1, -1],
      [w - pad, h - pad, -1, -1]
    ];
    corners.forEach(([x, y, sx, sy]) => {
      ctx.beginPath();
      ctx.moveTo(x + br * sx, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + br * sy);
      ctx.stroke();
    });
    const cw = minSide * 0.055;
    ctx.strokeRect((w - cw) / 2, (h - cw) / 2, cw, cw);
    const fs = Math.max(11, Math.round(minSide * 0.02));
    ctx.font = `600 ${fs}px monospace`;
    ctx.fillStyle = 'rgba(255, 230, 160, 0.9)';
    ctx.textAlign = 'center';
    ctx.fillText('35mm  ·  M-FRAME  ·  1/500', w / 2, h - pad * 0.45);
    return;
  }

  // Mirrorless Viewfinder HUD
  const pad = minSide * 0.07;
  const br = minSide * 0.045;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
  ctx.lineWidth = Math.max(1.2, minSide * 0.0025);

  // Corner brackets
  const corners = [
    [pad, pad, 1, 1],
    [w - pad, pad, -1, 1],
    [pad, h - pad, 1, -1],
    [w - pad, h - pad, -1, -1]
  ];
  corners.forEach(([x, y, sx, sy]) => {
    ctx.beginPath();
    ctx.moveTo(x + br * sx, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + br * sy);
    ctx.stroke();
  });

  // Center focus box
  const fw = minSide * 0.12;
  ctx.strokeStyle = 'rgba(104, 224, 152, 0.85)';
  ctx.strokeRect((w - fw) / 2, (h - fw) / 2, fw, fw);

  const fs = Math.max(11, Math.round(minSide * 0.022));
  ctx.font = `600 ${fs}px monospace`;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.textAlign = 'center';
  ctx.fillText('1/250   F1.8   ISO 200   [AF-C]', w / 2, h - pad * 0.42);
}

function drawProceduralAtmosphere(ctx, w, h, minSide, params = {}, intensity = 1) {
  const variant = params.variant || 'rain-droplets';
  if (variant === 'starburst') {
    ctx.globalCompositeOperation = 'screen';
    const stars = 14;
    for (let i = 0; i < stars; i += 1) {
      const x = (((i * 4219 + 173) % 900) / 1000 + 0.05) * w;
      const y = (((i * 6827 + 311) % 850) / 1000 + 0.05) * h;
      const r = (0.015 + (i % 4) * 0.007) * minSide;
      ctx.strokeStyle = `rgba(255, 245, 215, ${0.72 * intensity})`;
      ctx.lineWidth = Math.max(1, minSide / 520);
      ctx.beginPath();
      ctx.moveTo(x - r, y);
      ctx.lineTo(x + r, y);
      ctx.moveTo(x, y - r);
      ctx.lineTo(x, y + r);
      ctx.stroke();
    }
    return;
  }

  if (variant === 'snowfall') {
    ctx.globalCompositeOperation = 'screen';
    for (let i = 0; i < 48; i += 1) {
      const x = (((i * 4931 + 109) % 1000) / 1000) * w;
      const y = (((i * 6427 + 251) % 1000) / 1000) * h;
      const r = (0.003 + (i % 5) * 0.0024) * minSide;
      const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, `rgba(255, 255, 255, ${0.78 * intensity})`);
      grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }

  if (variant === 'candle-bokeh') {
    ctx.globalCompositeOperation = 'screen';
    for (let i = 0; i < 16; i += 1) {
      const x = (((i * 3779 + 89) % 1000) / 1000) * w;
      const y = (((i * 5189 + 151) % 1000) / 1000) * h;
      const r = (0.025 + (i % 4) * 0.018) * minSide;
      const grad = ctx.createRadialGradient(x, y, r * 0.2, x, y, r);
      grad.addColorStop(0, `rgba(255, 224, 158, ${0.38 * intensity})`);
      grad.addColorStop(0.75, `rgba(255, 168, 86, ${0.18 * intensity})`);
      grad.addColorStop(1, 'rgba(255, 168, 86, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }

  // Window Rain Droplets
  const drops = 42;
  for (let i = 0; i < drops; i += 1) {
    const x = (((i * 5381 + 97) % 1000) / 1000) * w;
    const y = (((i * 3917 + 211) % 1000) / 1000) * h;
    const r = (0.004 + (i % 5) * 0.0022) * minSide;
    const grad = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
    grad.addColorStop(0, `rgba(255, 255, 255, ${0.42 * intensity})`);
    grad.addColorStop(0.7, `rgba(220, 235, 248, ${0.18 * intensity})`);
    grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawProceduralOptical(ctx, w, h, minSide, params = {}, intensity = 1) {
  const variant = params.variant || 'crt-scanlines';
  if (variant === 'frosted-glass') {
    const grad = ctx.createRadialGradient(w / 2, h / 2, minSide * 0.25, w / 2, h / 2, Math.hypot(w, h) * 0.52);
    grad.addColorStop(0, 'rgba(255, 255, 255, 0)');
    grad.addColorStop(1, `rgba(240, 244, 248, ${0.42 * intensity})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  if (variant === 'cream-vignette') {
    const grad = ctx.createRadialGradient(w / 2, h / 2, minSide * 0.28, w / 2, h / 2, Math.hypot(w, h) * 0.54);
    grad.addColorStop(0, 'rgba(255, 250, 240, 0)');
    grad.addColorStop(1, `rgba(250, 242, 228, ${0.46 * intensity})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  if (variant === 'oval-vignette') {
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(1, Math.max(0.55, (h / Math.max(1, w)) * 0.78));
    const grad = ctx.createRadialGradient(0, 0, w * 0.28, 0, 0, w * 0.62);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(1, `rgba(8, 8, 10, ${0.65 * intensity})`);
    ctx.fillStyle = grad;
    ctx.fillRect(-w, -h * 2, w * 2, h * 4);
    ctx.restore();
    return;
  }

  // CRT Retro Scanlines
  const step = Math.max(3, Math.round(minSide / 180));
  ctx.fillStyle = `rgba(0, 0, 0, ${0.22 * intensity})`;
  for (let y = 0; y < h; y += step * 2) {
    ctx.fillRect(0, y, w, step);
  }
}

/**
 * Menggambar overlay independen di atas targetCanvas.
 * @param {{
 *   targetCanvas: HTMLCanvasElement,
 *   overlay: object,
 *   intensity: number,
 *   imageMeta: { width: number, height: number }
 * }} options
 */
export async function renderOverlay({ targetCanvas, overlay, intensity = 1.0, imageMeta }) {
  if (!overlay) return;
  const ctx = targetCanvas.getContext('2d');
  const w = imageMeta?.width || targetCanvas.width;
  const h = imageMeta?.height || targetCanvas.height;
  const minSide = Math.min(w, h);

  ctx.save();

  switch (overlay.type) {
    case 'asset-blend': {
      if (overlay.assetFile) {
        const img = await loadOverlayImage(overlay.assetFile);
        const imgW = img.naturalWidth || img.width || w;
        const imgH = img.naturalHeight || img.height || h;
        // Proportional cover crop agar overlay tidak gepeng di portrait/landscape
        const scale = Math.max(w / imgW, h / imgH);
        const drawW = imgW * scale;
        const drawH = imgH * scale;
        const dx = (w - drawW) / 2;
        const dy = (h - drawH) / 2;

        ctx.globalCompositeOperation = overlay.params?.blendMode || 'screen';
        ctx.globalAlpha = Math.min(1, (overlay.params?.opacity ?? 0.85) * intensity);
        ctx.drawImage(img, dx, dy, drawW, drawH);
      }
      break;
    }

    case 'procedural-leak':
      drawProceduralLeak(ctx, w, h, minSide, overlay.params, intensity);
      break;

    case 'procedural-dust':
      drawProceduralDust(ctx, w, h, minSide, overlay.params, intensity);
      break;

    case 'procedural-frame':
      drawProceduralFrame(ctx, targetCanvas, w, h, minSide, overlay.params, intensity);
      break;

    case 'procedural-datestamp': {
      const fontSize = Math.max(14, Math.round(minSide * 0.032));
      ctx.font = `600 ${fontSize}px monospace`;
      ctx.fillStyle = overlay.params?.color || '#FF7A28';
      ctx.globalAlpha = Math.min(1, 0.9 * intensity);
      ctx.shadowColor = 'rgba(255, 90, 20, 0.75)';
      ctx.shadowBlur = Math.round(fontSize * 0.35);
      const now = new Date();
      const stamp = `'${String(now.getFullYear()).slice(-2)} ${String(now.getMonth() + 1).padStart(2, '0')} ${String(now.getDate()).padStart(2, '0')}`;
      ctx.textAlign = 'right';
      ctx.fillText(stamp, w - minSide * 0.05, h - minSide * 0.05);
      break;
    }

    case 'procedural-hud':
      drawProceduralHud(ctx, w, h, minSide, overlay.params, intensity);
      break;

    case 'procedural-atmosphere':
      drawProceduralAtmosphere(ctx, w, h, minSide, overlay.params, intensity);
      break;

    case 'procedural-vignette': {
      const grad = ctx.createRadialGradient(w / 2, h / 2, minSide * 0.32, w / 2, h / 2, Math.hypot(w, h) * 0.54);
      const strength = (overlay.params?.strength ?? 0.5) * intensity;
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, `rgba(10, 10, 12, ${strength})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      break;
    }

    case 'procedural-optical':
      drawProceduralOptical(ctx, w, h, minSide, overlay.params, intensity);
      break;

    default:
      break;
  }

  ctx.restore();
}

/**
 * Mengurutkan tumpukan overlay agar efek cahaya/tekstur/HUD dirender lebih dulu
 * sebelum bingkai (procedural-frame), sehingga bingkai tidak tertumpuk/terkotori efek.
 * @param {Array<{ overlay: object, intensity: number }>} entries
 */
export function sortOverlayStack(entries = []) {
  const nonFrames = [];
  const frames = [];
  entries.forEach((entry) => {
    if (!entry?.overlay) return;
    if (entry.overlay.type === 'procedural-frame') {
      frames.push(entry);
    } else {
      nonFrames.push(entry);
    }
  });
  return [...nonFrames, ...frames];
}

/**
 * Merender lebih dari 1 overlay secara berurutan di atas targetCanvas.
 * @param {{
 *   targetCanvas: HTMLCanvasElement,
 *   overlays: Array<{ overlay: object, intensity: number }>,
 *   imageMeta: { width: number, height: number }
 * }} options
 */
export async function renderOverlayStack({ targetCanvas, overlays = [], imageMeta }) {
  const ordered = sortOverlayStack(overlays);
  for (let i = 0; i < ordered.length; i += 1) {
    const { overlay, intensity = 1.0 } = ordered[i];
    await renderOverlay({ targetCanvas, overlay, intensity, imageMeta });
  }
}

/**
 * Merender thumbnail pratinjau kecil untuk kartu Overlay.
 */
export async function renderOverlayThumbnail({ sourceThumb, overlay, size = 96 }) {
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = size;
  thumbCanvas.height = size;
  const ctx = thumbCanvas.getContext('2d');

  const srcW = sourceThumb.naturalWidth || sourceThumb.width;
  const srcH = sourceThumb.naturalHeight || sourceThumb.height;
  const sDim = Math.min(srcW, srcH);
  const sx = (srcW - sDim) / 2;
  const sy = (srcH - sDim) / 2;

  ctx.drawImage(sourceThumb, sx, sy, sDim, sDim, 0, 0, size, size);
  await renderOverlay({
    targetCanvas: thumbCanvas,
    overlay,
    intensity: 1.0,
    imageMeta: { width: size, height: size }
  });
  return thumbCanvas;
}
