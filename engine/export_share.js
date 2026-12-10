/**
 * engine/export_share.js
 * Export & Share Engine (Partisi 5 / P4):
 * - 3 Profil Kualitas 1-Klik: Original/HD, Social Ready, Ringan
 * - Download Standar, File System Access API + fallback, Clipboard PNG, Web Share API,
 *   serta pintasan desktop (Salin PNG + buka WhatsApp Web / Telegram Web)
 */

export const EXPORT_PROFILES = {
  hd: { label: 'Original / HD', mime: 'image/jpeg', quality: 0.95, maxDimension: 0 },
  social: { label: 'Social Ready', mime: 'image/jpeg', quality: 0.88, maxDimension: 2048 },
  light: { label: 'Ringan', mime: 'image/jpeg', quality: 0.78, maxDimension: 1280 }
};

/**
 * Menghitung dimensi skala proporsional tanpa memperbesar (no upscaling).
 * @param {number} width
 * @param {number} height
 * @param {number} maxDimension 0 berarti resolusi asli penuh.
 * @returns {{ width: number, height: number, scaled: boolean }}
 */
export function computeScaledDimensions(width, height, maxDimension = 0) {
  const safeW = Math.max(1, Math.round(width || 1));
  const safeH = Math.max(1, Math.round(height || 1));
  if (!maxDimension || maxDimension <= 0) {
    return { width: safeW, height: safeH, scaled: false };
  }
  const longest = Math.max(safeW, safeH);
  if (longest <= maxDimension) {
    return { width: safeW, height: safeH, scaled: false };
  }
  const ratio = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
    scaled: true
  };
}

/**
 * Membentuk nama file ekspor yang bersih dan konsisten.
 * @param {string} originalName
 * @param {string} profileKey
 * @param {string} ext
 */
export function buildOutputName(originalName, profileKey = 'hd', ext = 'jpg') {
  const rawBase = (originalName || 'maryam-atelier').replace(/\.[^.]+$/, '');
  const cleanBase = rawBase.replace(/[^\w\-]+/g, '-').replace(/^-+|-+$/g, '') || 'maryam-atelier';
  return `${cleanBase}_maryam-${profileKey}.${ext}`;
}

/**
 * Mendeteksi kemampuan API browser untuk ekspor dan berbagi.
 * Menerima objek env opsional untuk keperluan unit test.
 */
export function detectExportCapabilities(env = null) {
  const win = env?.window ?? (typeof window !== 'undefined' ? window : {});
  const nav = env?.navigator ?? (typeof navigator !== 'undefined' ? navigator : {});
  const hasClipboardItem = env?.ClipboardItem ?? (typeof ClipboardItem !== 'undefined');

  return {
    filePicker: typeof win.showSaveFilePicker === 'function',
    clipboardImage: Boolean(nav.clipboard && typeof nav.clipboard.write === 'function' && hasClipboardItem),
    webShare: typeof nav.share === 'function'
  };
}

/**
 * Memeriksa apakah perangkat benar-benar bisa membagikan FILE gambar lewat
 * Web Share API (bukan hanya teks/tautan). Ini menentukan apakah tombol
 * "Bagikan ke Aplikasi" layak ditampilkan atau harus dialihkan ke unduhan.
 * @param {string} mime
 * @returns {boolean}
 */
export function canShareImageFile(mime = 'image/jpeg') {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  if (typeof navigator.canShare !== 'function') return true;
  try {
    const probe = new File([new Blob([''], { type: mime })], 'probe.jpg', { type: mime });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Gagal mengonversi kanvas ke blob gambar.'));
    }, mime, quality);
  });
}

function triggerDownload(blob, outName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function copyCanvasAsPng(canvas) {
  const caps = detectExportCapabilities();
  if (!caps.clipboardImage) {
    throw new Error('Clipboard gambar tidak didukung di browser ini (butuh HTTPS / browser modern).');
  }
  const pngBlob = await canvasToBlob(canvas, 'image/png', 1.0);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
  return pngBlob;
}

/**
 * Mengekspor hasil akhir sesuai profil kualitas dan mode tujuan.
 * @param {{
 *   renderFullResCanvas: (maxDimension: number) => Promise<HTMLCanvasElement>,
 *   profileKey: 'hd' | 'social' | 'light',
 *   fileName: string,
 *   mode: 'download' | 'folder' | 'clipboard' | 'share' | 'wa-web' | 'telegram-web'
 * }} options
 */
export async function exportFinalImage({ renderFullResCanvas, profileKey = 'hd', fileName, mode = 'download' }) {
  const profile = EXPORT_PROFILES[profileKey] || EXPORT_PROFILES.hd;
  const outCanvas = await renderFullResCanvas(profile.maxDimension);
  const dimsText = `${outCanvas.width}×${outCanvas.height}px`;
  const outName = buildOutputName(fileName, profileKey, 'jpg');

  try {
    if (mode === 'clipboard' || mode === 'wa-web' || mode === 'telegram-web') {
      try {
        await copyCanvasAsPng(outCanvas);
      } catch (clipErr) {
        if (mode === 'clipboard') {
          return { ok: false, message: clipErr.message };
        }
        // Jika clipboard gagal di pintasan web, fallback unduh file agar tetap bisa dikirim manual
        const fallbackBlob = await canvasToBlob(outCanvas, profile.mime, profile.quality);
        triggerDownload(fallbackBlob, outName);
      }

      if (mode === 'wa-web') {
        window.open('https://web.whatsapp.com/', '_blank', 'noopener,noreferrer');
        return {
          ok: true,
          message: `Foto (${dimsText}) disiapkan & WhatsApp Web dibuka. Tekan Ctrl+V di chat untuk mengirim.`
        };
      }
      if (mode === 'telegram-web') {
        window.open('https://web.telegram.org/', '_blank', 'noopener,noreferrer');
        return {
          ok: true,
          message: `Foto (${dimsText}) disiapkan & Telegram Web dibuka. Tekan Ctrl+V di chat untuk mengirim.`
        };
      }
      return {
        ok: true,
        message: `Foto (${dimsText}) disalin ke clipboard (PNG). Siap ditempel ke WA/Telegram.`
      };
    }

    const blob = await canvasToBlob(outCanvas, profile.mime, profile.quality);
    const caps = detectExportCapabilities();

    if (mode === 'folder') {
      if (caps.filePicker) {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: outName,
            types: [{ description: 'JPEG Image', accept: { 'image/jpeg': ['.jpg', '.jpeg'] } }]
          });
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          return { ok: true, message: `Tersimpan ke folder sebagai ${outName} (${dimsText}).` };
        } catch (err) {
          if (err?.name === 'AbortError') {
            return { ok: false, message: 'Penyimpanan ke folder dibatalkan.' };
          }
          // Fallback ke unduhan standar jika izin folder ditolak/gagal
        }
      }
      triggerDownload(blob, outName);
      return {
        ok: true,
        message: `Browser ini tidak mendukung pilih folder langsung; file ${outName} (${dimsText}) diunduh ke folder Unduhan.`
      };
    }

    if (mode === 'share') {
      const file = new File([blob], outName, { type: profile.mime });
      const filesShareable = canShareImageFile(profile.mime);

      if (caps.webShare && filesShareable) {
        try {
          await navigator.share({
            files: [file],
            title: 'Maryam Atelier',
            text: 'Diedit dengan Maryam Atelier'
          });
          return { ok: true, message: `Foto (${dimsText}) berhasil dibagikan.` };
        } catch (err) {
          if (err?.name === 'AbortError') {
            return { ok: false, message: 'Berbagi dibatalkan.' };
          }
          // NotAllowedError (gestur pengguna hilang) atau galat lain → unduh sebagai cadangan
        }
      }

      triggerDownload(blob, outName);
      return {
        ok: true,
        message: `Perangkat ini belum mendukung berbagi file langsung; ${outName} (${dimsText}) diunduh. Anda bisa membagikannya dari galeri/File Anda.`
      };
    }

    // Default: Download Standar
    triggerDownload(blob, outName);
    const kb = Math.round(blob.size / 1024);
    return { ok: true, message: `Berhasil diunduh: ${outName} (${dimsText}, ~${kb} KB).` };
  } catch (err) {
    console.error(err);
    return { ok: false, message: err?.message || 'Gagal mengekspor gambar.' };
  }
}

/**
 * Mengekspor seluruh foto dalam galeri sesi (Batch Download atau Simpan ke Folder).
 * @param {{
 *   items: Array<{ id: string, fileName: string }>,
 *   renderItemCanvas: (item: any, maxDimension: number) => Promise<HTMLCanvasElement>,
 *   profileKey?: 'hd' | 'social' | 'light',
 *   mode?: 'download' | 'folder',
 *   onProgress?: (done: number, total: number, item: any) => void
 * }} options
 */
export async function exportBatchImages({
  items = [],
  renderItemCanvas,
  profileKey = 'hd',
  mode = 'download',
  onProgress
}) {
  if (!items.length) {
    return { ok: false, count: 0, message: 'Tidak ada foto untuk diekspor.' };
  }

  const profile = EXPORT_PROFILES[profileKey] || EXPORT_PROFILES.hd;
  let dirHandle = null;

  if (mode === 'folder' && typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
    try {
      dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (err) {
      if (err?.name === 'AbortError') {
        return { ok: false, count: 0, message: 'Pemilihan folder dibatalkan.' };
      }
      dirHandle = null;
    }
  }

  const usedNames = new Map();
  let done = 0;

  try {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const baseOutName = buildOutputName(item.fileName, profileKey, 'jpg');
      const seenCount = usedNames.get(baseOutName) || 0;
      usedNames.set(baseOutName, seenCount + 1);
      const outName = seenCount === 0
        ? baseOutName
        : baseOutName.replace(/_maryam-([^.]+)\.jpg$/, `_${seenCount + 1}_maryam-$1.jpg`);

      const canvas = await renderItemCanvas(item, profile.maxDimension);
      const blob = await canvasToBlob(canvas, profile.mime, profile.quality);

      if (dirHandle) {
        const fileHandle = await dirHandle.getFileHandle(outName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
      } else {
        triggerDownload(blob, outName);
        if (i < items.length - 1) {
          await new Promise((r) => setTimeout(r, 160));
        }
      }

      done += 1;
      if (typeof onProgress === 'function') {
        onProgress(done, items.length, item);
      }
    }

    if (dirHandle) {
      return {
        ok: true,
        count: done,
        message: `${done} foto berhasil disimpan ke folder "${dirHandle.name}".`
      };
    }

    return {
      ok: true,
      count: done,
      message: mode === 'folder'
        ? `Browser tidak mendukung pilih folder langsung; ${done} foto diunduh ke folder Unduhan.`
        : `${done} foto berhasil diunduh (${profile.label}).`
    };
  } catch (err) {
    console.error(err);
    return { ok: false, count: done, message: err?.message || 'Gagal mengekspor batch foto.' };
  }
}
