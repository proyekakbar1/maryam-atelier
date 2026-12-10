/**
 * Maryam Atelier — Host Controller (app.js)
 * Memegang Single State Contract dan menghubungkan UI dengan modul engine/.
 */

import { analyzeImage, computeAutoFixParams, decodeImageSafe } from './engine/auto_analyzer.js';
import { renderFilterPipeline, renderPresetThumbnail } from './engine/filter_renderer.js?v=2';
import { renderOverlayStack, renderOverlayThumbnail } from './engine/overlay_renderer.js';
import {
  EXPORT_PROFILES,
  canShareImageFile,
  computeScaledDimensions,
  detectExportCapabilities,
  exportFinalImage,
  exportBatchImages
} from './engine/export_share.js?v=2';
import {
  collectFilesFromDataTransfer,
  extractFolderMeta,
  isSupportedImageFile,
  sortBatchEntries
} from './engine/batch_importer.js';
import {
  DEFAULT_SKIN_STATE,
  SKIN_TONE_PRESETS,
  getSkinTonePreset,
  resolveSkinParams
} from './engine/skin_processor.js';
import {
  DEFAULT_GEOMETRY_STATE,
  analyzeStraightenAngle,
  isGeometryActive,
  prepareGeometrySource
} from './engine/auto_crop.js';
import {
  DEFAULT_POSE_STATE,
  analyzePose,
  isPoseActive,
  preparePoseSource
} from './engine/pose_arranger.js';
import {
  DEFAULT_LENS_STATE,
  LENS_PRESETS,
  isLensActive,
  resolveLensParams,
  renderLensBlur,
  renderLensBlurAI
} from './engine/lens_blur.js';
import { analyzeAILens, resetAILens } from './engine/ai_lens.js';
import { createSamplePortraitBlob } from './engine/sample_photo.js';
import { dom } from './app/dom.js';
import {
  AppState,
  Catalog,
  STORAGE_FAVS_KEY,
  STORAGE_THEME_KEY,
  STORAGE_LAST_LOOK_KEY,
  STORAGE_SPLIT_KEY,
  createEmptyEdits,
  getFilteredBatchItems,
  hasItemEdits,
  normalizeEdits,
  snapshotCurrentEdits,
  syncActiveItemEdits
} from './app/state.js';

export { AppState } from './app/state.js';

let toastTimer = null;
let renderTicket = 0;
let batchUidCounter = 0;
let batchAccessTick = 0;
let thumbWorkerRunning = false;
const MAX_CACHED_BITMAPS = 6;

function showToast(message) {
  dom.toast.textContent = message;
  dom.toast.classList.remove('is-hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.add('is-hidden');
  }, 2200);
}

function applyTheme(theme) {
  AppState.theme = theme === 'dark' ? 'dark' : 'light';
  dom.root.setAttribute('data-theme', AppState.theme);
  localStorage.setItem(STORAGE_THEME_KEY, AppState.theme);
}

async function loadCatalogAndFavorites() {
  const savedTheme = localStorage.getItem(STORAGE_THEME_KEY);
  if (savedTheme) applyTheme(savedTheme);

  const [presetsRes, overlaysRes, defaultFavsRes] = await Promise.all([
    fetch('./data/presets.json'),
    fetch('./data/overlays.json'),
    fetch('./data/user_favorites.json')
  ]);

  if (!presetsRes.ok || !overlaysRes.ok) {
    throw new Error('Gagal memuat katalog preset/overlay.');
  }

  const presetsJson = await presetsRes.json();
  const overlaysJson = await overlaysRes.json();
  const defaultFavs = defaultFavsRes.ok ? await defaultFavsRes.json() : { presets: [], overlays: [] };

  Catalog.presetCategories = presetsJson.categories || {};
  Catalog.presets = presetsJson.presets || [];
  Catalog.overlayChips = overlaysJson.chips || ['All', 'Favorit'];
  Catalog.overlays = overlaysJson.overlays || [];

  try {
    const storedFavs = localStorage.getItem(STORAGE_FAVS_KEY);
    AppState.favorites = storedFavs ? JSON.parse(storedFavs) : defaultFavs;
  } catch {
    AppState.favorites = defaultFavs;
  }
}

function saveFavorites() {
  localStorage.setItem(STORAGE_FAVS_KEY, JSON.stringify(AppState.favorites));
}

function toggleFavorite(kind, id) {
  const list = AppState.favorites[kind] || [];
  const idx = list.indexOf(id);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.push(id);
  }
  AppState.favorites[kind] = list;
  saveFavorites();
  renderStrip();
}

function getActivePreset() {
  return Catalog.presets.find((p) => p.id === AppState.activePresetId) || null;
}

function getActiveOverlayEntries() {
  return AppState.activeOverlays
    .map((entry) => {
      const overlay = Catalog.overlays.find((o) => o.id === entry.id);
      return overlay ? { id: entry.id, overlay, intensity: entry.intensity } : null;
    })
    .filter(Boolean);
}

function isSkinModified() {
  const { previewMask, ...cleanSkin } = AppState.skin;
  return resolveSkinParams(cleanSkin).active;
}

function loadLastLook() {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_LOOK_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveLastLookIfActive() {
  syncActiveItemEdits();
  if (
    !AppState.autoFixEnabled &&
    !AppState.activePresetId &&
    AppState.activeOverlays.length === 0 &&
    !isSkinModified() &&
    !isGeometryActive(AppState.geometry) &&
    !isPoseActive(AppState.pose) &&
    !isLensActive(AppState.lens)
  ) {
    return;
  }
  localStorage.setItem(STORAGE_LAST_LOOK_KEY, JSON.stringify(normalizeEdits(AppState)));
}

function syncToolbarState() {
  const hasPhoto = Boolean(AppState.currentImage.bitmap);
  const overlayEntries = getActiveOverlayEntries();
  const overlayCount = overlayEntries.length;
  const skinModified = isSkinModified();
  const totalPhotos = AppState.batch.items.length;
  const visiblePhotos = getFilteredBatchItems();
  const activeIdx = visiblePhotos.findIndex((it) => it.id === AppState.batch.activeId);

  dom.btnAutoFix.disabled = !hasPhoto;
  dom.btnReset.disabled = !hasPhoto;
  dom.btnLastLook.disabled = !hasPhoto || !loadLastLook();
  dom.btnCompare.disabled = !hasPhoto;
  dom.btnExportOpen.disabled = !hasPhoto;

  const splitOn = isCompareSplitActive();
  dom.btnCompare.classList.toggle('is-active', splitOn);
  dom.btnCompare.setAttribute('aria-pressed', String(splitOn));
  if (dom.btnCanvasCompare) {
    dom.btnCanvasCompare.classList.toggle('is-active', splitOn);
    dom.btnCanvasCompare.setAttribute('aria-pressed', String(splitOn));
  }

  const showGalleryBtn = totalPhotos > 1 || AppState.batch.fromFolder;
  dom.btnToggleBatch.classList.toggle('is-hidden', !showGalleryBtn);
  dom.batchCountBadge.textContent = String(totalPhotos);
  dom.btnToggleBatch.classList.toggle('is-active', showGalleryBtn && AppState.batch.railOpen);
  dom.btnToggleBatch.setAttribute('aria-expanded', String(AppState.batch.railOpen));

  const showMultiNav = visiblePhotos.length > 1 && hasPhoto;
  dom.btnCanvasPrev.classList.toggle('is-hidden', !showMultiNav);
  dom.btnCanvasNext.classList.toggle('is-hidden', !showMultiNav);
  dom.btnCanvasPrev.disabled = activeIdx <= 0;
  dom.btnCanvasNext.disabled = activeIdx < 0 || activeIdx >= visiblePhotos.length - 1;

  if (dom.hudPhotoCounter) {
    dom.hudPhotoCounter.classList.toggle('is-hidden', totalPhotos <= 1 || AppState.isComparingOriginal);
    const displayIdx = activeIdx >= 0 ? activeIdx + 1 : 1;
    dom.hudPhotoCounter.textContent = `${displayIdx} / ${visiblePhotos.length} · ${AppState.currentImage.fileName}`;
  }

  dom.btnAutoFix.classList.toggle('is-active', AppState.autoFixEnabled);
  dom.btnAutoFix.setAttribute('aria-pressed', String(AppState.autoFixEnabled));

  dom.skinActiveDot.classList.toggle('is-hidden', !skinModified && !AppState.skin.previewMask && !isPoseActive(AppState.pose));
  if (dom.rapiActiveDot) {
    dom.rapiActiveDot.classList.toggle('is-hidden', !isGeometryActive(AppState.geometry));
  }
  if (dom.lensActiveDot) {
    dom.lensActiveDot.classList.toggle('is-hidden', !isLensActive(AppState.lens));
  }
  dom.overlayActiveDot.classList.toggle('is-hidden', overlayCount === 0);
  dom.overlayActiveCount.textContent = String(overlayCount);
  dom.overlayActiveCount.classList.toggle('is-hidden', overlayCount === 0);

  if (dom.hudOverlayClear) {
    dom.hudOverlayClear.classList.toggle('is-hidden', overlayCount === 0 || AppState.isComparingOriginal);
    dom.hudOverlayClear.textContent = overlayCount > 1
      ? `× Lepas ${overlayCount} Overlay`
      : '× Lepas Overlay';
  }

  const parts = [];
  if (AppState.autoFixEnabled) parts.push('Auto Fix');
  if (isGeometryActive(AppState.geometry)) {
    const g = AppState.geometry;
    if (g.autoTrim && Math.abs(g.angle) > 0.05) parts.push('Rapi + Crop Tepi');
    else if (g.autoTrim) parts.push('Crop Tepi');
    else parts.push(`Waterpass ${g.angle > 0 ? '+' : ''}${g.angle.toFixed(1)}°`);
  }
  if (skinModified) {
    const toneName = getSkinTonePreset(AppState.skin.tonePreset).name;
    parts.push(AppState.skin.tonePreset !== 'original' ? `Kulit: ${toneName}` : 'Kulit Studio');
  }
  if (isLensActive(AppState.lens)) {
    const lensPreset = LENS_PRESETS.find((p) => p.id === AppState.lens.focal);
    parts.push(`Lensa ${lensPreset ? lensPreset.name : AppState.lens.focal}mm`);
  }
  const preset = getActivePreset();
  if (preset) {
    parts.push(
      AppState.presetIntensity < 1 ? `${preset.name} (Soft)` : preset.name
    );
  }
  if (overlayCount === 1) {
    const ov = overlayEntries[0];
    parts.push(
      ov.intensity < 1 ? `+ ${ov.overlay.name} (Soft)` : `+ ${ov.overlay.name}`
    );
  } else if (overlayCount > 1) {
    parts.push(`+ ${overlayCount} Overlay`);
  }
  dom.hudActiveLook.textContent = parts.length > 0 ? parts.join(' · ') : 'Foto Asli';
  renderBatchRailStatus();
}

function renderChips() {
  const isPanelTab = AppState.activeTab === 'skin' || AppState.activeTab === 'rapi' || AppState.activeTab === 'lens';
  dom.filterChips.classList.toggle('is-hidden', isPanelTab);
  if (isPanelTab) {
    dom.filterChips.innerHTML = '';
    return;
  }

  const isOverlay = AppState.activeTab === 'overlay';
  const chips = isOverlay
    ? Catalog.overlayChips
    : (Catalog.presetCategories[AppState.activeTab]?.chips || ['All', 'Favorit']);

  if (!chips.includes(AppState.activeChip)) {
    AppState.activeChip = chips[0] || 'All';
  }

  dom.filterChips.innerHTML = '';
  chips.forEach((chip) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip-btn${AppState.activeChip === chip ? ' is-active' : ''}`;
    btn.textContent = chip;
    btn.addEventListener('click', () => {
      AppState.activeChip = chip;
      renderChips();
      renderStrip();
    });
    dom.filterChips.appendChild(btn);
  });
}

function detachOverlayById(overlayId) {
  const idx = AppState.activeOverlays.findIndex((o) => o.id === overlayId);
  if (idx < 0) return;
  const ov = Catalog.overlays.find((o) => o.id === overlayId);
  AppState.activeOverlays.splice(idx, 1);
  saveLastLookIfActive();
  renderActiveOverlayBar();
  renderStrip();
  syncToolbarState();
  schedulePreviewRender();
  commitHistory();
  if (ov) showToast(`${ov.name} dilepas.`);
}

function clearAllOverlays() {
  if (AppState.activeOverlays.length === 0) return;
  AppState.activeOverlays = [];
  saveLastLookIfActive();
  renderActiveOverlayBar();
  renderStrip();
  syncToolbarState();
  schedulePreviewRender();
  commitHistory();
  showToast('Semua overlay dilepas.');
}

function renderActiveOverlayBar() {
  if (!dom.activeOverlayBar) return;
  const entries = getActiveOverlayEntries();
  const showBar = AppState.activeTab === 'overlay' && entries.length > 0;
  dom.activeOverlayBar.classList.toggle('is-hidden', !showBar);
  if (!showBar) {
    dom.activeOverlayList.innerHTML = '';
    return;
  }

  dom.activeOverlayLabel.textContent = `Terpasang (${entries.length}):`;
  dom.activeOverlayList.innerHTML = '';

  entries.forEach((entry) => {
    const pill = document.createElement('div');
    pill.className = 'overlay-stack-pill';

    const labelBtn = document.createElement('button');
    labelBtn.type = 'button';
    labelBtn.style.cssText = 'border:none;background:none;padding:0;display:inline-flex;align-items:center;gap:5px;font:inherit;';
    labelBtn.title = 'Klik untuk ubah intensitas 100% ↔ 50%';
    labelBtn.innerHTML = `<span>${entry.overlay.name}</span><span class="overlay-stack-pill__intensity">${Math.round(entry.intensity * 100)}%</span>`;
    labelBtn.addEventListener('click', () => {
      const target = AppState.activeOverlays.find((o) => o.id === entry.id);
      if (!target) return;
      target.intensity = target.intensity === 1.0 ? 0.5 : 1.0;
      saveLastLookIfActive();
      renderActiveOverlayBar();
      renderStrip();
      syncToolbarState();
      schedulePreviewRender();
      commitHistory();
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'overlay-stack-pill__remove';
    removeBtn.title = `Lepas ${entry.overlay.name}`;
    removeBtn.setAttribute('aria-label', `Lepas ${entry.overlay.name}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      detachOverlayById(entry.id);
    });

    pill.append(labelBtn, removeBtn);
    dom.activeOverlayList.appendChild(pill);
  });
}

function formatLightnessLabel(val) {
  const num = Math.round(val);
  if (num === 0) return 'Alami (0)';
  if (num > 0) return `Putih +${num}`;
  return `Gelap ${num}`;
}

function syncSkinQuickPills(containerSelector, targetVal) {
  const group = dom.skinPanel?.querySelector(`.skin-quick-pills[data-control="${containerSelector}"]`);
  if (!group) return;
  group.querySelectorAll('.skin-pill').forEach((btn) => {
    btn.classList.toggle('is-active', Number(btn.dataset.val) === Math.round(targetVal));
  });
}

function renderSkinPanel() {
  const isSkin = AppState.activeTab === 'skin';
  dom.skinPanel.classList.toggle('is-hidden', !isSkin);
  dom.presetStripWrap.classList.toggle('is-hidden', isSkin);
  if (!isSkin) return;

  dom.skinToneStrip.innerHTML = '';
  SKIN_TONE_PRESETS.forEach((tone) => {
    const isActive = AppState.skin.tonePreset === tone.id;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `skin-tone-card${isActive ? ' is-active' : ''}`;
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(isActive));

    const swatch = document.createElement('span');
    swatch.className = 'skin-tone-card__swatch';
    swatch.style.background = `linear-gradient(135deg, ${tone.swatch[0]}, ${tone.swatch[1]})`;

    const meta = document.createElement('span');
    meta.className = 'skin-tone-card__meta';
    meta.innerHTML = `<span class="skin-tone-card__name">${tone.name}</span><span class="skin-tone-card__desc">${tone.desc}</span>`;

    card.append(swatch, meta);
    card.addEventListener('click', () => {
      if (!AppState.currentImage.bitmap) {
        showToast('Pilih foto terlebih dahulu untuk melihat hasil.');
        return;
      }
      AppState.skin.tonePreset = tone.id;
      saveLastLookIfActive();
      renderSkinPanel();
      syncToolbarState();
      schedulePreviewRender();
      commitHistory();
    });
    dom.skinToneStrip.appendChild(card);
  });

  const smoothPct = Math.round(AppState.skin.smoothness * 100);
  const lightVal = Math.round(AppState.skin.lightness * 100);
  const evenPct = Math.round(AppState.skin.evenness * 100);

  dom.skinSmoothness.value = String(smoothPct);
  dom.skinSmoothnessVal.textContent = `${smoothPct}%`;
  syncSkinQuickPills('smoothness', smoothPct);

  dom.skinLightness.value = String(lightVal);
  dom.skinLightnessVal.textContent = formatLightnessLabel(lightVal);
  syncSkinQuickPills('lightness', lightVal);

  dom.skinEvenness.value = String(evenPct);
  dom.skinEvennessVal.textContent = `${evenPct}%`;
  syncSkinQuickPills('evenness', evenPct);

  dom.btnSkinMaskPreview.classList.toggle('is-active', AppState.skin.previewMask);
  dom.btnSkinMaskPreview.setAttribute('aria-pressed', String(AppState.skin.previewMask));

  const poseOn = isPoseActive(AppState.pose);
  if (dom.btnPoseAlign) {
    dom.btnPoseAlign.classList.toggle('is-active', poseOn);
    dom.btnPoseAlign.disabled = !AppState.currentImage.bitmap;
    dom.btnPoseAlign.setAttribute('aria-pressed', String(poseOn));
  }
  dom.btnPoseReset?.classList.toggle('is-hidden', !poseOn);
}

function renderRapiPanel() {
  const isRapi = AppState.activeTab === 'rapi';
  dom.rapiPanel.classList.toggle('is-hidden', !isRapi);
  if (isRapi) dom.presetStripWrap.classList.toggle('is-hidden', true);
  if (!isRapi) return;

  const g = AppState.geometry;
  const angle = Number(g.angle) || 0;

  dom.rapiAngle.value = String(Math.round(angle * 10) / 10);
  dom.rapiAngleVal.textContent = `${angle > 0 ? '+' : ''}${angle.toFixed(1)}°`;

  dom.btnAutoCrop.classList.toggle('is-active', g.autoTrim);
  dom.btnAutoCrop.setAttribute('aria-pressed', String(g.autoTrim));

  dom.btnAutoWaterpass.classList.toggle('is-active', Boolean(g.straighten) && Math.abs(angle) > 0.05);

  dom.rapiPills?.querySelectorAll('.skin-pill').forEach((pill) => {
    pill.classList.toggle('is-active', Math.abs(Number(pill.dataset.val) - angle) < 0.15);
  });
}

function lensDepthLabel(pct) {
  if (pct <= 20) return 'Dangkal';
  if (pct <= 45) return 'Sempit';
  if (pct <= 72) return 'Sedang';
  return 'Dalam';
}

function syncLensQuickPills(control, value) {
  const wrap = dom.lensPanel?.querySelector(`.skin-quick-pills[data-lens-control="${control}"]`);
  if (!wrap) return;
  wrap.querySelectorAll('.skin-pill').forEach((pill) => {
    pill.classList.toggle('is-active', Math.abs(Number(pill.dataset.val) - value) < 1);
  });
}

function renderLensPanel() {
  const isLens = AppState.activeTab === 'lens';
  dom.lensPanel?.classList.toggle('is-hidden', !isLens);
  if (isLens) dom.presetStripWrap.classList.toggle('is-hidden', true);
  if (!isLens || !dom.lensPanel) return;

  const lens = AppState.lens;

  // Strip panjang fokus lensa (35 / 50 / 85 / 135 mm)
  dom.lensFocalStrip.innerHTML = '';
  LENS_PRESETS.forEach((preset) => {
    const isActive = lens.focal === preset.id;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `skin-tone-card${isActive ? ' is-active' : ''}`;
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(isActive));

    const swatch = document.createElement('span');
    swatch.className = 'skin-tone-card__swatch';
    swatch.textContent = preset.name;
    swatch.style.background = 'linear-gradient(135deg, #2B2B30, #121216)';
    swatch.style.color = '#E9C777';
    swatch.style.fontWeight = '700';

    const meta = document.createElement('span');
    meta.className = 'skin-tone-card__meta';
    meta.innerHTML = `<span class="skin-tone-card__name">${preset.aperture}</span><span class="skin-tone-card__desc">${preset.desc}</span>`;

    card.append(swatch, meta);
    card.addEventListener('click', () => {
      if (!AppState.currentImage.bitmap) {
        showToast('Pilih foto terlebih dahulu untuk memakai efek lensa.');
        return;
      }
      AppState.lens.focal = preset.id;
      AppState.lens.enabled = true;
      commitLens();
      showToast(`Lensa ${preset.name} ${preset.aperture} diterapkan.`);
    });
    dom.lensFocalStrip.appendChild(card);
  });

  const strengthPct = Math.round(lens.strength * 100);
  const depthPct = Math.round(lens.depth * 100);
  const featherPct = Math.round(lens.feather * 100);
  const bokehPct = Math.round(lens.bokeh * 100);

  dom.lensStrength.value = String(strengthPct);
  dom.lensStrengthVal.textContent = `${strengthPct}%`;
  syncLensQuickPills('strength', strengthPct);

  dom.lensDepth.value = String(depthPct);
  dom.lensDepthVal.textContent = lensDepthLabel(depthPct);
  syncLensQuickPills('depth', depthPct);

  dom.lensFeather.value = String(featherPct);
  dom.lensFeatherVal.textContent = `${featherPct}%`;
  syncLensQuickPills('feather', featherPct);

  dom.lensBokeh.value = String(bokehPct);
  dom.lensBokehVal.textContent = `${bokehPct}%`;
  syncLensQuickPills('bokeh', bokehPct);

  dom.btnLensToggle.classList.toggle('is-active', lens.enabled);
  dom.btnLensToggle.setAttribute('aria-pressed', String(lens.enabled));
  dom.btnLensFocusPick.classList.toggle('is-active', lensFocusPicking);
  dom.btnLensFocusPick.setAttribute('aria-pressed', String(lensFocusPicking));

  const centered = Math.abs(lens.focusX - 0.5) < 0.02 && Math.abs(lens.focusY - 0.5) < 0.02;
  dom.lensFocusHint.textContent = centered
    ? 'Titik fokus: tengah foto'
    : `Titik fokus: ${Math.round(lens.focusX * 100)}% , ${Math.round(lens.focusY * 100)}%`;

  syncLensAI(lens);
}

/** Sinkronkan kontrol & status panel AI lensa. */
function syncLensAI(lens) {
  if (!dom.btnLensAi) return;
  const masks = AppState.currentImage?.aiMasks || null;
  const hasSubject = Boolean(masks && masks.subject);
  const hasDepth = Boolean(masks && masks.depth);
  const aiOn = Boolean(lens.aiSubject && hasSubject);

  dom.btnLensAi.classList.toggle('is-active', aiOn);
  dom.btnLensAi.setAttribute('aria-pressed', String(aiOn));
  dom.btnLensAi.disabled = lensAiBusy;

  dom.btnLensAiSubject.disabled = !hasSubject || lensAiBusy;
  dom.btnLensAiSubject.classList.toggle('is-active', aiOn);
  dom.btnLensAiSubject.setAttribute('aria-pressed', String(aiOn));

  const depthOn = Boolean(lens.aiDepth && hasDepth && aiOn);
  dom.btnLensAiDepth.disabled = !hasDepth || !hasSubject || lensAiBusy;
  dom.btnLensAiDepth.classList.toggle('is-active', depthOn);
  dom.btnLensAiDepth.setAttribute('aria-pressed', String(depthOn));

  if (lensAiBusy) {
    dom.lensAiStatus.textContent = lensAiBusyMessage || 'Menganalisa…';
    dom.lensAiStatus.classList.add('is-busy');
    return;
  }
  dom.lensAiStatus.classList.remove('is-busy');
  if (!AppState.currentImage?.bitmap) {
    dom.lensAiStatus.textContent = 'AI belum dianalisa.';
  } else if (hasSubject) {
    dom.lensAiStatus.textContent = hasDepth
      ? 'AI siap: mask subjek + peta kedalaman (diproses lokal).'
      : 'AI siap: mask subjek (model kedalaman tidak tersedia).';
  } else {
    dom.lensAiStatus.textContent = 'AI belum dianalisa untuk foto ini.';
  }
}

function commitLens({ interactive = false } = {}) {
  saveLastLookIfActive();
  renderLensPanel();
  syncToolbarState();
  schedulePreviewRender({ interactive });
  if (interactive) commitHistorySoon();
  else commitHistory();
}

/** Jalankan analisa AI (segmentasi subjek + estimasi kedalaman) untuk foto aktif. */
async function runLensAIAnalysis() {
  if (lensAiBusy) return;
  if (!AppState.currentImage?.bitmap) {
    showToast('Pilih foto terlebih dahulu untuk analisa AI.');
    return;
  }
  const labelEl = dom.btnLensAi?.querySelector('.rapi-cta__label');
  const prevLabel = labelEl ? labelEl.textContent : null;
  lensAiBusy = true;
  lensAiBusyMessage = 'Menyiapkan analisa AI…';
  if (labelEl) labelEl.textContent = 'Menganalisa…';
  renderLensPanel();

  try {
    const masks = await analyzeAILens(AppState.currentImage.bitmap, {
      wantDepth: true,
      maxSide: 256,
      onProgress: ({ message }) => {
        lensAiBusyMessage = message;
        if (dom.lensAiStatus) dom.lensAiStatus.textContent = message;
      }
    });
    AppState.currentImage.aiMasks = masks;
    const item = AppState.batch.items.find((it) => it.id === AppState.batch.activeId);
    if (item) item.aiMasks = masks;

    AppState.lens.aiSubject = true;
    AppState.lens.aiDepth = Boolean(masks.depth);
    AppState.lens.enabled = true;
    commitLens();
    showToast(masks.depth
      ? 'AI selesai: subjek + kedalaman siap (diproses lokal).'
      : 'AI selesai: mask subjek siap (kedalaman tidak tersedia).');
  } catch (err) {
    console.error(err);
    resetAILens();
    showToast('Analisa AI gagal. Mode heuristik tetap dipakai.');
  } finally {
    lensAiBusy = false;
    lensAiBusyMessage = '';
    if (labelEl && prevLabel) labelEl.textContent = prevLabel;
    renderLensPanel();
  }
}

function updateStripNavButtons() {
  if (!dom.btnStripPrev || !dom.btnStripNext) return;
  const el = dom.presetStrip;
  const canScroll = el.scrollWidth > el.clientWidth + 8;
  dom.btnStripPrev.classList.toggle('is-hidden', !canScroll || el.scrollLeft <= 4);
  dom.btnStripNext.classList.toggle('is-hidden', !canScroll || el.scrollLeft + el.clientWidth >= el.scrollWidth - 4);
}

function renderStrip() {
  renderActiveOverlayBar();
  renderSkinPanel();
  renderRapiPanel();
  renderLensPanel();
  if (AppState.activeTab === 'skin' || AppState.activeTab === 'rapi' || AppState.activeTab === 'lens') return;

  const isOverlay = AppState.activeTab === 'overlay';
  const favKey = isOverlay ? 'overlays' : 'presets';
  const favIds = AppState.favorites[favKey] || [];
  const rawItems = isOverlay
    ? Catalog.overlays
    : Catalog.presets.filter((p) => p.category === AppState.activeTab);

  const items = rawItems.filter((item) => {
    if (AppState.activeChip === 'All') return true;
    if (AppState.activeChip === 'Favorit') return favIds.includes(item.id);
    return (item.tags || []).includes(AppState.activeChip) || item.group === AppState.activeChip;
  });

  dom.presetStrip.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding: 16px 8px; font-size: 12.5px; color: var(--text-secondary);';
    empty.textContent = 'Belum ada item pada pilihan ini.';
    dom.presetStrip.appendChild(empty);
    updateStripNavButtons();
    return;
  }

  items.forEach((item) => {
    const overlayIdx = isOverlay ? AppState.activeOverlays.findIndex((o) => o.id === item.id) : -1;
    const overlayEntry = overlayIdx >= 0 ? AppState.activeOverlays[overlayIdx] : null;
    const isActive = isOverlay ? Boolean(overlayEntry) : AppState.activePresetId === item.id;
    const isFav = favIds.includes(item.id);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = `preset-card${isActive ? ' is-active' : ''}`;
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(isActive));

    const thumb = document.createElement('div');
    thumb.className = 'preset-card__thumb';

    const swatch = document.createElement('div');
    swatch.className = 'preset-card__swatch';
    const [c1, c2] = item.swatch || ['#B88A44', '#1E1E22'];
    swatch.style.background = `linear-gradient(135deg, ${c1}, ${c2})`;
    swatch.textContent = item.name.slice(0, 1);
    thumb.appendChild(swatch);

    if (AppState.currentImage.bitmap) {
      const thumbPromise = isOverlay
        ? renderOverlayThumbnail({
            sourceThumb: AppState.currentImage.bitmap,
            overlay: item,
            size: 96
          })
        : renderPresetThumbnail({
            sourceThumb: AppState.currentImage.bitmap,
            preset: item,
            size: 96
          });
      thumbPromise
        .then((miniCanvas) => {
          if (miniCanvas && thumb.isConnected) {
            thumb.replaceChildren(miniCanvas);
          }
        })
        .catch(() => {});
    }

    const favBtn = document.createElement('span');
    favBtn.className = `preset-card__fav${isFav ? ' is-fav' : ''}`;
    favBtn.title = isFav ? 'Hapus dari Favorit' : 'Simpan ke Favorit';
    favBtn.textContent = isFav ? '★' : '☆';
    favBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFavorite(favKey, item.id);
    });

    const nameEl = document.createElement('span');
    nameEl.className = 'preset-card__name';
    nameEl.textContent = item.name;

    const tagEl = document.createElement('span');
    tagEl.className = 'preset-card__tag';
    tagEl.textContent = item.group || '';

    card.append(thumb, favBtn);

    if (isOverlay && overlayEntry) {
      const layerBadge = document.createElement('span');
      layerBadge.className = 'preset-card__layer';
      layerBadge.textContent = `#${overlayIdx + 1} · ${Math.round(overlayEntry.intensity * 100)}%`;

      const detachBtn = document.createElement('span');
      detachBtn.className = 'preset-card__detach';
      detachBtn.title = `Lepas ${item.name}`;
      detachBtn.textContent = '×';
      detachBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        detachOverlayById(item.id);
      });

      card.append(layerBadge, detachBtn);
    }

    card.append(nameEl, tagEl);
    card.addEventListener('click', () => handleItemSelect(item, isOverlay));
    dom.presetStrip.appendChild(card);
  });

  requestAnimationFrame(updateStripNavButtons);
}

function handleItemSelect(item, isOverlay) {
  if (!AppState.currentImage.bitmap) {
    showToast('Pilih foto terlebih dahulu untuk melihat hasil.');
    return;
  }

  if (isOverlay) {
    const existingIdx = AppState.activeOverlays.findIndex((o) => o.id === item.id);
    if (existingIdx < 0) {
      AppState.activeOverlays.push({ id: item.id, intensity: 1.0 });
      if (AppState.activeOverlays.length > 1) {
        showToast(`${item.name} dipasang (Layer #${AppState.activeOverlays.length}).`);
      }
    } else if (AppState.activeOverlays[existingIdx].intensity === 1.0) {
      AppState.activeOverlays[existingIdx].intensity = 0.5;
      showToast(`${item.name}: Intensitas Soft (50%)`);
    } else {
      AppState.activeOverlays.splice(existingIdx, 1);
      showToast(`${item.name} dilepas.`);
    }
  } else {
    if (AppState.activePresetId !== item.id) {
      AppState.activePresetId = item.id;
      AppState.presetIntensity = 1.0;
    } else if (AppState.presetIntensity === 1.0) {
      AppState.presetIntensity = 0.5;
      showToast(`${item.name}: Intensitas Soft (50%)`);
    } else {
      AppState.activePresetId = null;
      AppState.presetIntensity = 1.0;
    }
  }

  saveLastLookIfActive();
  renderStrip();
  syncToolbarState();
  schedulePreviewRender();
  commitHistory();
}

async function renderPipelineToCanvas(
  targetCanvas,
  maxDimension = 1440,
  forceOriginal = false,
  isExport = false,
  overrideSource = null
) {
  const srcObj = overrideSource || AppState.currentImage;
  const { bitmap, originalWidth, originalHeight, analysis } = srcObj;
  if (!bitmap) return;

  const edits = overrideSource?.edits || AppState;

  if (forceOriginal) {
    const scale = maxDimension > 0 && Math.max(originalWidth, originalHeight) > maxDimension
      ? maxDimension / Math.max(originalWidth, originalHeight)
      : 1;
    const targetW = Math.max(1, Math.round(originalWidth * scale));
    const targetH = Math.max(1, Math.round(originalHeight * scale));
    targetCanvas.width = targetW;
    targetCanvas.height = targetH;
    const ctx = targetCanvas.getContext('2d');
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    return;
  }

  // Tahap 0: Geometri (Waterpass + Auto Crop) — sebelum Auto Fix, Kulit, Filter, Overlay
  let workSource = bitmap;
  let workW = originalWidth;
  let workH = originalHeight;
  if (isGeometryActive(edits.geometry)) {
    const geoSource = await prepareGeometrySource(
      bitmap,
      originalWidth,
      originalHeight,
      edits.geometry,
      maxDimension
    );
    workSource = geoSource.canvas;
    workW = geoSource.width;
    workH = geoSource.height;
  }

  // Tahap 0b: Rapikan Pose (putar + framing subjek) — non-destruktif, tanpa deformasi wajah
  if (isPoseActive(edits.pose)) {
    const poseSource = preparePoseSource(workSource, workW, workH, edits.pose, maxDimension);
    workSource = poseSource.canvas;
    workW = poseSource.width;
    workH = poseSource.height;
  }

  const scale = maxDimension > 0 && Math.max(workW, workH) > maxDimension
    ? maxDimension / Math.max(workW, workH)
    : 1;

  const targetW = Math.max(1, Math.round(workW * scale));
  const targetH = Math.max(1, Math.round(workH * scale));
  targetCanvas.width = targetW;
  targetCanvas.height = targetH;

  const autoFixParams = edits.autoFixEnabled && analysis
    ? computeAutoFixParams(analysis)
    : null;

  const baseSkin = edits.skin || DEFAULT_SKIN_STATE;
  const skinParams = isExport
    ? { ...baseSkin, previewMask: false }
    : baseSkin;

  const presetObj = Catalog.presets.find((p) => p.id === edits.activePresetId) || null;

  await renderFilterPipeline({
    source: workSource,
    targetCanvas,
    autoFixParams,
    skinParams,
    preset: presetObj,
    intensity: edits.presetIntensity ?? 1.0
  });

  const overlays = (edits.activeOverlays || [])
    .map((entry) => {
      const overlay = Catalog.overlays.find((o) => o.id === entry.id);
      return overlay ? { id: entry.id, overlay, intensity: entry.intensity } : null;
    })
    .filter(Boolean);

  if (overlays.length > 0) {
    await renderOverlayStack({
      targetCanvas,
      overlays,
      imageMeta: { width: targetW, height: targetH }
    });
  }

  // Tahap akhir: Lensa DSLR (blur latar / depth of field / bokeh)
  if (isLensActive(edits.lens)) {
    const ai = edits.lens.aiSubject && srcObj.aiMasks ? srcObj.aiMasks : null;
    const appliedAI = ai ? renderLensBlurAI(targetCanvas, edits.lens, ai) : false;
    if (!appliedAI) renderLensBlur(targetCanvas, edits.lens);
  }
}

const PREVIEW_FULL_MAX = 1440;          // cadangan bila ukuran layar belum terukur
const PREVIEW_INTERACTIVE_RATIO = 0.65; // resolusi cepat saat slider/geser masih aktif
const PREVIEW_MAX_CAP = 4096;           // batas aman ukuran canvas & tekstur GPU
const PREVIEW_MIN_MAX = 1024;
const PREVIEW_IDLE_DELAY = 140;
let previewIdleTimer = null;
let previewInteractiveRaf = null;
let previewZoomTimer = null;
let previewResizeTimer = null;
let lastPreviewZoom = 1;
let compareRenderedMax = 0;

/**
 * Ukuran piksel pratinjau yang cukup tajam untuk layar saat ini:
 * (panjang sisi tampilan x devicePixelRatio x zoom), dibatasi resolusi asli foto
 * serta batas aman canvas agar tidak memberatkan GPU perangkat (khususnya HP).
 */
function computePreviewMaxDimension() {
  const wrap = dom.previewWrapper;
  const cssLong = Math.max(wrap?.clientWidth || 0, wrap?.clientHeight || 0);
  const base = cssLong > 0 ? cssLong : PREVIEW_FULL_MAX;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const zoom = Math.min(Math.max(1, viewZoom), 4);
  const needed = Math.ceil(base * dpr * zoom);

  const src = AppState.currentImage;
  const nativeLong = Math.max(src?.originalWidth || 0, src?.originalHeight || 0);
  const max = nativeLong > 0 ? Math.min(needed, nativeLong) : needed;
  return Math.max(PREVIEW_MIN_MAX, Math.min(PREVIEW_MAX_CAP, max));
}

function cancelPreviewTimers() {
  if (previewIdleTimer) {
    clearTimeout(previewIdleTimer);
    previewIdleTimer = null;
  }
  if (previewInteractiveRaf) {
    cancelAnimationFrame(previewInteractiveRaf);
    previewInteractiveRaf = null;
  }
}

function renderPreview(maxDimension) {
  const ticket = ++renderTicket;
  return renderPipelineToCanvas(dom.previewCanvas, maxDimension, AppState.isComparingOriginal)
    .then(() => {
      const fresh = ticket === renderTicket;
      if (fresh) {
        layoutCompareLayer();
        layoutLensFocusRing();
      }
      return fresh;
    });
}

/**
 * Pratinjau resolusi bertingkat: saat slider digeser (`interactive`) dirender cepat
 * pada resolusi lebih rendah agar tetap responsif, lalu dirender penuh resolusi
 * tinggi begitu interaksi berhenti (idle).
 */
async function schedulePreviewRender({ interactive = false } = {}) {
  if (interactive) {
    if (previewIdleTimer) {
      clearTimeout(previewIdleTimer);
      previewIdleTimer = null;
    }
    if (previewInteractiveRaf) return;
    previewInteractiveRaf = requestAnimationFrame(async () => {
      previewInteractiveRaf = null;
      const fresh = await renderPreview(Math.round(computePreviewMaxDimension() * PREVIEW_INTERACTIVE_RATIO));
      if (!fresh) return;
      previewIdleTimer = setTimeout(() => {
        previewIdleTimer = null;
        schedulePreviewRender();
      }, PREVIEW_IDLE_DELAY);
    });
    return;
  }
  cancelPreviewTimers();
  const maxDim = computePreviewMaxDimension();
  await renderPreview(maxDim);
  // Lapisan "sebelum" (garis banding) ikut dijaga setajam pratinjau.
  if (isCompareSplitActive() && compareRenderedMax !== maxDim) {
    compareRenderedMax = maxDim;
    await renderPipelineToCanvas(dom.compareCanvas, maxDim, true);
    layoutCompareLayer();
  }
}

function evictBitmapLruIfNeeded(keepId) {
  const cached = AppState.batch.items.filter((it) => it.bitmap && it.id !== keepId);
  if (cached.length <= MAX_CACHED_BITMAPS - 1) return;
  cached.sort((a, b) => a.lastUsedTick - b.lastUsedTick);
  const toClose = cached.length - (MAX_CACHED_BITMAPS - 1);
  for (let i = 0; i < toClose; i += 1) {
    if (typeof cached[i].bitmap.close === 'function') {
      cached[i].bitmap.close();
    }
    cached[i].bitmap = null;
  }
}

function renderBatchRailStatus() {
  if (!dom.batchRail) return;
  const items = AppState.batch.items;
  const showRail = AppState.batch.railOpen && (items.length > 1 || AppState.batch.fromFolder);
  dom.batchRail.classList.toggle('is-hidden', !showRail);
  syncRailSplitter();
  if (!showRail) return;

  const filtered = getFilteredBatchItems();
  const activeIdx = filtered.findIndex((it) => it.id === AppState.batch.activeId);

  const rootFolders = [...new Set(items.map((it) => it.rootFolder).filter(Boolean))];
  dom.batchFolderTitle.textContent = rootFolders.length === 1
    ? rootFolders[0].toUpperCase()
    : 'GALERI SESI';
  dom.batchRailCount.textContent = filtered.length === items.length
    ? `${items.length} Foto`
    : `${filtered.length} / ${items.length} Foto`;

  dom.btnBatchPrev.disabled = activeIdx <= 0;
  dom.btnBatchNext.disabled = activeIdx < 0 || activeIdx >= filtered.length - 1;
  dom.btnSyncAll.disabled = items.length <= 1;

  // Perbarui status edited & active di DOM list tanpa menggambar ulang seluruh gambar jika sudah sama
  dom.batchList.querySelectorAll('.batch-item').forEach((row) => {
    const id = row.dataset.id;
    const item = items.find((it) => it.id === id);
    if (!item) return;
    row.classList.toggle('is-active', id === AppState.batch.activeId);
    const dot = row.querySelector('.batch-item__edited');
    if (dot) dot.classList.toggle('is-hidden', !hasItemEdits(item.edits));
  });
}

function renderBatchRailList() {
  if (!dom.batchRail) return;
  const items = AppState.batch.items;
  const folders = [...new Set(items.map((it) => it.folderLabel).filter(Boolean))];

  if (folders.length > 1) {
    dom.batchFolderFilter.classList.remove('is-hidden');
    if (AppState.batch.folderFilter !== 'all' && !folders.includes(AppState.batch.folderFilter)) {
      AppState.batch.folderFilter = 'all';
    }
    dom.batchFolderFilter.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = `Semua Folder (${items.length})`;
    dom.batchFolderFilter.appendChild(allOpt);

    folders.forEach((folder) => {
      const count = items.filter((it) => it.folderLabel === folder).length;
      const opt = document.createElement('option');
      opt.value = folder;
      opt.textContent = `${folder} (${count})`;
      dom.batchFolderFilter.appendChild(opt);
    });
    dom.batchFolderFilter.value = AppState.batch.folderFilter;
  } else {
    AppState.batch.folderFilter = 'all';
    dom.batchFolderFilter.classList.add('is-hidden');
  }

  const filtered = getFilteredBatchItems();
  dom.batchList.innerHTML = '';

  filtered.forEach((item) => {
    const isActive = item.id === AppState.batch.activeId;
    const row = document.createElement('div');
    row.className = `batch-item${isActive ? ' is-active' : ''}`;
    row.dataset.id = item.id;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(isActive));
    row.tabIndex = 0;

    const thumbBox = document.createElement('div');
    thumbBox.className = 'batch-item__thumb';
    if (item.thumbUrl) {
      const img = document.createElement('img');
      img.src = item.thumbUrl;
      img.alt = item.fileName;
      thumbBox.appendChild(img);
    } else {
      thumbBox.textContent = '…';
    }

    const editedDot = document.createElement('span');
    editedDot.className = `batch-item__edited${hasItemEdits(item.edits) ? '' : ' is-hidden'}`;
    editedDot.title = 'Sudah diedit';
    thumbBox.appendChild(editedDot);

    const meta = document.createElement('div');
    meta.className = 'batch-item__meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'batch-item__name';
    nameEl.textContent = item.fileName;
    nameEl.title = item.relativePath || item.fileName;

    const subEl = document.createElement('span');
    subEl.className = 'batch-item__sub';
    subEl.textContent = item.folderLabel || `${item.originalWidth ? `${item.originalWidth}×${item.originalHeight}` : 'Siap'}`;
    meta.append(nameEl, subEl);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'batch-item__remove';
    removeBtn.title = `Hapus ${item.fileName} dari sesi`;
    removeBtn.setAttribute('aria-label', `Hapus ${item.fileName}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeBatchItem(item.id);
    });

    row.append(thumbBox, meta, removeBtn);
    row.addEventListener('click', () => switchToPhoto(item.id));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        switchToPhoto(item.id);
      }
    });
    dom.batchList.appendChild(row);
  });

  renderBatchRailStatus();
}

async function scheduleBatchThumbnails() {
  if (thumbWorkerRunning) return;
  thumbWorkerRunning = true;
  try {
    for (let i = 0; i < AppState.batch.items.length; i += 1) {
      const item = AppState.batch.items[i];
      if (!item || item.thumbUrl) continue;
      try {
        const srcBmp = item.bitmap || await decodeImageSafe(item.file);
        const w = srcBmp.naturalWidth || srcBmp.width;
        const h = srcBmp.naturalHeight || srcBmp.height;
        item.originalWidth = w;
        item.originalHeight = h;

        const c = document.createElement('canvas');
        c.width = 96;
        c.height = 96;
        const sDim = Math.min(w, h);
        const sx = (w - sDim) / 2;
        const sy = (h - sDim) / 2;
        c.getContext('2d').drawImage(srcBmp, sx, sy, sDim, sDim, 0, 0, 96, 96);
        item.thumbUrl = c.toDataURL('image/jpeg', 0.78);

        if (!item.bitmap && typeof srcBmp.close === 'function') {
          srcBmp.close();
        }

        const rowThumb = dom.batchList?.querySelector(`.batch-item[data-id="${item.id}"] .batch-item__thumb`);
        if (rowThumb) {
          const dot = rowThumb.querySelector('.batch-item__edited');
          const img = document.createElement('img');
          img.src = item.thumbUrl;
          img.alt = item.fileName;
          rowThumb.replaceChildren(img);
          if (dot) rowThumb.appendChild(dot);
        }
      } catch {
        // Lewati thumbnail gagal tanpa menghentikan antrean lain
      }
      await new Promise((r) => setTimeout(r, 12));
    }
  } finally {
    thumbWorkerRunning = false;
  }
}

async function switchToPhoto(photoId) {
  const item = AppState.batch.items.find((it) => it.id === photoId);
  if (!item) return;

  syncActiveItemEdits();
  AppState.batch.activeId = item.id;

  try {
    if (!item.bitmap) {
      item.bitmap = await decodeImageSafe(item.file);
    }
    item.lastUsedTick = ++batchAccessTick;
    evictBitmapLruIfNeeded(item.id);

    const width = item.bitmap.naturalWidth || item.bitmap.width;
    const height = item.bitmap.naturalHeight || item.bitmap.height;
    item.originalWidth = width;
    item.originalHeight = height;

    if (!item.analysis) {
      item.analysis = await analyzeImage(item.bitmap);
    }

    AppState.currentImage = {
      bitmap: item.bitmap,
      originalWidth: width,
      originalHeight: height,
      fileName: item.fileName,
      mimeType: item.mimeType,
      analysis: item.analysis,
      aiMasks: item.aiMasks || null
    };

    // Pulihkan edit milik foto ini
    const ed = normalizeEdits(item.edits);
    AppState.autoFixEnabled = ed.autoFixEnabled;
    AppState.activePresetId = ed.activePresetId;
    AppState.presetIntensity = ed.presetIntensity;
    AppState.activeOverlays = ed.activeOverlays;
    AppState.skin = { ...ed.skin, previewMask: AppState.skin.previewMask };
    AppState.geometry = ed.geometry;
    AppState.pose = ed.pose;
    AppState.lens = { ...ed.lens };
    lensFocusPicking = false;

    dom.dropzone.classList.add('is-hidden');
    dom.previewWrapper.classList.remove('is-hidden');

    exitCompareSplit();
    zoomToFit();
    resetHistory();
    syncToolbarState();
    renderBatchRailList();
    renderStrip();
    await schedulePreviewRender();

    const activeRow = dom.batchList?.querySelector(`.batch-item[data-id="${item.id}"]`);
    activeRow?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch (err) {
    console.error(err);
    showToast(`Gagal membuka ${item.fileName}.`);
  }
}

function navigateBatch(delta) {
  const filtered = getFilteredBatchItems();
  if (filtered.length <= 1) return;
  const idx = filtered.findIndex((it) => it.id === AppState.batch.activeId);
  const nextIdx = Math.max(0, Math.min(filtered.length - 1, idx + delta));
  if (nextIdx !== idx && filtered[nextIdx]) {
    switchToPhoto(filtered[nextIdx].id);
  }
}

async function importBatchEntries(entries, { fromFolder = false } = {}) {
  if (!entries || entries.length === 0) {
    showToast('Tidak ditemukan file gambar yang didukung.');
    return;
  }

  const sorted = sortBatchEntries(entries);
  const newItems = sorted.map((entry) => {
    const file = entry.file || entry;
    const rel = entry.relativePath || file.webkitRelativePath || file.name;
    const meta = extractFolderMeta(rel, file.name);
    return {
      id: `photo-${++batchUidCounter}`,
      file,
      fileName: file.name || 'foto.jpg',
      relativePath: meta.relativePath,
      rootFolder: meta.rootFolder,
      folderLabel: meta.folderLabel,
      mimeType: file.type || 'image/jpeg',
      bitmap: null,
      thumbUrl: null,
      originalWidth: 0,
      originalHeight: 0,
      analysis: null,
      edits: createEmptyEdits(),
      lastUsedTick: 0
    };
  });

  syncActiveItemEdits();
  AppState.batch.items.push(...newItems);
  if (fromFolder) AppState.batch.fromFolder = true;
  if (AppState.batch.items.length > 1 || fromFolder) {
    AppState.batch.railOpen = true;
  }

  renderBatchRailList();
  await switchToPhoto(newItems[0].id);
  scheduleBatchThumbnails();

  if (newItems.length === 1) {
    showToast('Foto dimuat. Pilih filter 1-klik di bawah.');
  } else {
    showToast(`${newItems.length} foto ditambahkan ke galeri sesi.`);
  }
}

function removeBatchItem(photoId) {
  const idx = AppState.batch.items.findIndex((it) => it.id === photoId);
  if (idx < 0) return;
  const [removed] = AppState.batch.items.splice(idx, 1);
  if (removed?.bitmap && typeof removed.bitmap.close === 'function') {
    removed.bitmap.close();
  }

  if (AppState.batch.items.length === 0) {
    clearBatchSession();
    return;
  }

  if (AppState.batch.activeId === photoId) {
    const nextItem = AppState.batch.items[Math.min(idx, AppState.batch.items.length - 1)];
    AppState.batch.activeId = null;
    switchToPhoto(nextItem.id);
  } else {
    renderBatchRailList();
    syncToolbarState();
  }
}

function clearBatchSession() {
  AppState.batch.items.forEach((it) => {
    if (it.bitmap && typeof it.bitmap.close === 'function') {
      it.bitmap.close();
    }
  });
  AppState.batch = {
    items: [],
    activeId: null,
    folderFilter: 'all',
    railOpen: false,
    fromFolder: false
  };
  AppState.currentImage = {
    bitmap: null,
    originalWidth: 0,
    originalHeight: 0,
    fileName: 'maryam-atelier-edit.jpg',
    mimeType: 'image/jpeg',
    analysis: null
  };
  dom.previewWrapper.classList.add('is-hidden');
  dom.dropzone.classList.remove('is-hidden');
  dom.batchRail.classList.add('is-hidden');
  syncRailSplitter();
  exitCompareSplit();
  resetHistory();
  syncToolbarState();
  renderStrip();
  showToast('Galeri sesi dikosongkan.');
}

function syncCurrentLookToAll() {
  if (AppState.batch.items.length <= 1) return;
  const current = snapshotCurrentEdits();
  AppState.batch.items.forEach((it) => {
    it.edits = normalizeEdits(current);
  });
  saveLastLookIfActive();
  renderBatchRailStatus();
  showToast(`Setelan diterapkan ke seluruh ${AppState.batch.items.length} foto.`);
}

async function loadImageSource(fileOrBlob, fileName = 'foto-sampel.jpg') {
  const fileObj = fileOrBlob instanceof File
    ? fileOrBlob
    : new File([fileOrBlob], fileName, { type: fileOrBlob.type || 'image/jpeg' });
  await importBatchEntries([{ file: fileObj, relativePath: fileName }], { fromFolder: false });
}

function setCompareState(active) {
  if (!AppState.currentImage.bitmap) return;
  if (AppState.isComparingOriginal === active) return;
  AppState.isComparingOriginal = active;
  dom.hudCompareBadge.classList.toggle('is-hidden', !active);
  dom.hudActiveLook.classList.toggle('is-hidden', active);
  syncToolbarState();
  schedulePreviewRender();
}

/* ---- Compare Slider: garis geser "sebelum ⇄ sesudah" ---- */
function isCompareSplitActive() {
  return AppState.compareSplit != null;
}

function layoutCompareLayer() {
  const pos = AppState.compareSplit;
  if (pos == null || !dom.compareCanvas || !dom.compareHandle) return;

  // compareCanvas diposisikan mengikuti layout (untransformed) kanvas, lalu
  // diberi transform yang sama dengan preview-canvas agar isi tetap sejajar.
  const boxLeft = dom.previewCanvas.offsetLeft;
  const boxTop = dom.previewCanvas.offsetTop;
  const boxWidth = dom.previewCanvas.offsetWidth;
  const boxHeight = dom.previewCanvas.offsetHeight;
  if (!boxWidth || !boxHeight) return;

  const cs = dom.compareCanvas.style;
  cs.left = `${boxLeft}px`;
  cs.top = `${boxTop}px`;
  cs.width = `${boxWidth}px`;
  cs.height = `${boxHeight}px`;
  cs.clipPath = `inset(0 ${(1 - pos) * 100}% 0 0)`;

  // compareHandle TIDAK ditransform; posisinya dihitung dari bounding box
  // preview-canvas yang sudah tertransform (sudah termasuk zoom & pan).
  const wrap = dom.previewWrapper.getBoundingClientRect();
  const box = dom.previewCanvas.getBoundingClientRect();
  const hs = dom.compareHandle.style;
  hs.left = `${(box.left - wrap.left) + pos * box.width}px`;
  hs.top = `${box.top - wrap.top}px`;
  hs.height = `${box.height}px`;
  dom.compareHandle.setAttribute('aria-valuenow', String(Math.round(pos * 100)));
}

/* ---- Indikator Titik Fokus Lensa (Bokeh / Depth of Field) ---- */
function layoutLensFocusRing() {
  const ring = dom.lensFocusRing;
  if (!ring) return;
  // Penanda fokus hanya tampil sebagai panduan saat mode penentuan titik fokus aktif,
  // lalu hilang begitu titik fokus ditetapkan (atau saat pindah tab / bandingkan).
  const active = lensFocusPicking
    && AppState.activeTab === 'lens'
    && !AppState.isComparingOriginal
    && Boolean(AppState.currentImage?.bitmap);
  ring.classList.toggle('is-hidden', !active);
  ring.classList.toggle('is-picking', active);
  dom.previewWrapper.classList.toggle('is-lens-picking', active);
  if (!active) return;

  const wrap = dom.previewWrapper.getBoundingClientRect();
  const box = dom.previewCanvas.getBoundingClientRect();
  if (!box.width || !box.height) return;

  const params = resolveLensParams(AppState.lens);
  // Diameter area fokus dalam piksel layar (mengikuti zoom & pan kanvas).
  const diameter = Math.max(24, params.focusScale * Math.min(box.width, box.height));
  const cx = (box.left - wrap.left) + params.focusX * box.width;
  const cy = (box.top - wrap.top) + params.focusY * box.height;

  const rs = ring.style;
  rs.left = `${cx}px`;
  rs.top = `${cy}px`;
  rs.width = `${diameter}px`;
  rs.height = `${diameter}px`;
}

async function enterCompareSplit() {
  if (!AppState.currentImage.bitmap || isCompareSplitActive()) return;
  AppState.compareSplit = 0.5;
  compareRenderedMax = computePreviewMaxDimension();
  await renderPipelineToCanvas(dom.compareCanvas, compareRenderedMax, true);
  dom.compareCanvas.classList.remove('is-hidden');
  dom.compareHandle.classList.remove('is-hidden');
  syncToolbarState();
  layoutCompareLayer();
  showToast('Geser garis untuk membandingkan sebelum ⇄ sesudah.');
}

function exitCompareSplit() {
  if (!isCompareSplitActive()) return;
  AppState.compareSplit = null;
  compareRenderedMax = 0;
  dom.compareCanvas.classList.add('is-hidden');
  dom.compareHandle.classList.add('is-hidden');
  syncToolbarState();
}

async function toggleCompareSplit() {
  if (isCompareSplitActive()) exitCompareSplit();
  else await enterCompareSplit();
}

function setCompareSplitFromClientX(clientX) {
  const box = dom.previewCanvas.getBoundingClientRect();
  if (!box.width) return;
  AppState.compareSplit = Math.min(0.98, Math.max(0.02, (clientX - box.left) / box.width));
  layoutCompareLayer();
}

/* ---- Zoom & Pan: perbesar gambar untuk inspeksi detail ---- */
const VIEW_ZOOM_MIN = 0.1;
const VIEW_ZOOM_MAX = 16;
const VIEW_ZOOM_STEP = 1.18;

let viewZoom = 1;     // 1 = muat layar (fit)
let viewPanX = 0;     // translasi dalam piksel layar
let viewPanY = 0;

let lensFocusPicking = false; // mode penentuan titik fokus lensa via klik kanvas
let lensAiBusy = false; // proses analisa AI sedang berjalan
let lensAiBusyMessage = ''; // pesan progres analisa AI

/** Terapkan transform scale+translate ke kanvas & lapisan compare. */
function applyViewTransform() {
  const t = `translate(${viewPanX.toFixed(2)}px, ${viewPanY.toFixed(2)}px) scale(${viewZoom.toFixed(4)})`;
  dom.previewCanvas.style.transform = t;
  if (dom.compareCanvas) dom.compareCanvas.style.transform = t;
  // compareHandle TIDAK ditransform agar ketebalan & grip tidak membesar;
  // posisinya dihitung ulang di layoutCompareLayer() berdasarkan bounding box tertransform.

  const pct = Math.round(viewZoom * 100);
  if (dom.zoomPercent) dom.zoomPercent.textContent = `${pct}%`;

  const isZoomed = Math.abs(viewZoom - 1) > 0.001 || Math.abs(viewPanX) > 0.5 || Math.abs(viewPanY) > 0.5;
  dom.previewWrapper.classList.toggle('is-zoomed', isZoomed);

  if (isCompareSplitActive()) layoutCompareLayer();
  layoutLensFocusRing();

  // Resolusi pratinjau bergantung tingkat zoom; render ulang setelah zoom berhenti
  // (di-debounce) agar detail tetap tajam tanpa membebani saat pinch/geser.
  if (Math.abs(viewZoom - lastPreviewZoom) > 0.01) {
    lastPreviewZoom = viewZoom;
    clearTimeout(previewZoomTimer);
    previewZoomTimer = setTimeout(() => schedulePreviewRender(), 180);
  }
}

/** Set zoom langsung (opsional: jaga titik anchor dalam piksel kontainer). */
function setZoom(newZoom, anchorX, anchorY) {
  const clamped = Math.min(VIEW_ZOOM_MAX, Math.max(VIEW_ZOOM_MIN, newZoom));
  if (anchorX != null && anchorY != null) {
    // Pusat kanvas dalam koordinat kontainer (tidak berubah saat zoom karena transform-origin center)
    const rect = dom.previewCanvas.getBoundingClientRect();
    const wrapRect = dom.previewWrapper.getBoundingClientRect();
    const cx = rect.left - wrapRect.left + rect.width / 2;
    const cy = rect.top - wrapRect.top + rect.height / 2;
    // Titik kanvas di bawah anchor sebelum zoom: (anchor - center - pan) / zoom
    const dx = (anchorX - cx - viewPanX) / viewZoom;
    const dy = (anchorY - cy - viewPanY) / viewZoom;
    // Pertahankan titik yang sama di bawah anchor setelah zoom
    viewPanX = anchorX - cx - dx * clamped;
    viewPanY = anchorY - cy - dy * clamped;
  }
  viewZoom = clamped;
  applyViewTransform();
}

function zoomBy(factor, anchorX, anchorY) {
  setZoom(viewZoom * factor, anchorX, anchorY);
}

function zoomToFit() {
  viewZoom = 1;
  viewPanX = 0;
  viewPanY = 0;
  applyViewTransform();
}

/** Zoom ke ukuran piksel asli (1:1) terhadap buffer kanvas. */
function zoomToActual() {
  const layoutW = dom.previewCanvas.offsetWidth;
  const bufferW = dom.previewCanvas.width || layoutW;
  if (!layoutW) return;
  setZoom(bufferW / layoutW);
}

function toggleZoomFitActual() {
  // Jika sedang fit → 2x; jika sudah diperbesar → fit.
  if (Math.abs(viewZoom - 1) < 0.001) {
    setZoom(2);
  } else {
    zoomToFit();
  }
}

let isImmersiveMode = false;

function updateFullscreenIcon(active) {
  if (!dom.btnFullscreen) return;
  const icon = dom.btnFullscreen.querySelector('.material-symbols-outlined');
  if (icon) icon.textContent = active ? 'close_fullscreen' : 'fullscreen';
  dom.btnFullscreen.classList.toggle('is-active', active);
}

/** Fallback layar penuh berbasis CSS: bekerja walau Fullscreen API diblokir (mis. di iframe). */
function enterImmersiveMode() {
  isImmersiveMode = true;
  dom.previewWrapper.classList.add('is-immersive');
  document.body.classList.add('is-immersive-lock');
  updateFullscreenIcon(true);
  requestAnimationFrame(() => layoutCompareLayer());
}

function exitImmersiveMode() {
  isImmersiveMode = false;
  dom.previewWrapper.classList.remove('is-immersive');
  document.body.classList.remove('is-immersive-lock');
  updateFullscreenIcon(false);
  requestAnimationFrame(() => layoutCompareLayer());
}

function toggleFullscreen() {
  const el = dom.previewWrapper;

  // Keluar: prioritas tutup native bila aktif, lalu fallback.
  const nativeActive = document.fullscreenElement || document.webkitFullscreenElement;
  if (nativeActive) {
    (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
    return;
  }
  if (isImmersiveMode) {
    exitImmersiveMode();
    return;
  }

  // Masuk: coba native, jika tidak tersedia / ditolak → pakai mode imersif CSS.
  const requestNative = el.requestFullscreen || el.webkitRequestFullscreen;
  const canNative = (document.fullscreenEnabled || document.webkitFullscreenEnabled) && requestNative;
  if (canNative) {
    try {
      const result = requestNative.call(el, { navigationUI: 'hide' });
      if (result && typeof result.then === 'function') {
        result.catch(() => enterImmersiveMode());
      }
      return;
    } catch (_) {
      // lanjut ke fallback
    }
  }
  enterImmersiveMode();
}

/* ---- Pan (geser) saat diperbesar ---- */
let panPointer = null;
let panStartX = 0;
let panStartY = 0;
let panStartPanX = 0;
let panStartPanY = 0;

function startPan(e) {
  panPointer = e.pointerId;
  panStartX = e.clientX;
  panStartY = e.clientY;
  panStartPanX = viewPanX;
  panStartPanY = viewPanY;
  dom.previewWrapper.classList.add('is-panning');
  dom.previewWrapper.setPointerCapture?.(e.pointerId);
}

function movePan(e) {
  if (panPointer === null || e.pointerId !== panPointer) return;
  viewPanX = panStartPanX + (e.clientX - panStartX);
  viewPanY = panStartPanY + (e.clientY - panStartY);
  applyViewTransform();
}

function endPan(e) {
  if (panPointer === null) return;
  if (e && e.pointerId !== panPointer) return;
  panPointer = null;
  dom.previewWrapper.classList.remove('is-panning');
  try { dom.previewWrapper.releasePointerCapture?.(e.pointerId); } catch (_) {}
}

/* ---- Riwayat Edit: Undo / Redo ---- */
const HISTORY_LIMIT = 40;
let undoStack = [];
let redoStack = [];
let historyCurrent = null;
let historyTimer = null;
let historySuspended = false;

function historyFingerprint() {
  return JSON.stringify(normalizeEdits(AppState));
}

/** Catat kondisi saat ini sebagai langkah riwayat (aksi diskret). */
function commitHistory() {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  if (historySuspended) return;
  const fp = historyFingerprint();
  if (fp === historyCurrent) return;
  if (historyCurrent !== null) {
    undoStack.push(historyCurrent);
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  }
  redoStack = [];
  historyCurrent = fp;
}

/** Versi tertunda untuk slider agar gesekan cepat jadi satu langkah riwayat. */
function commitHistorySoon() {
  if (historySuspended) return;
  if (historyTimer) clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    historyTimer = null;
    commitHistory();
  }, 320);
}

function resetHistory() {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  undoStack = [];
  redoStack = [];
  historyCurrent = historyFingerprint();
}

function applyHistorySnapshot(fingerprint) {
  const ed = JSON.parse(fingerprint);
  historySuspended = true;
  AppState.autoFixEnabled = ed.autoFixEnabled;
  AppState.activePresetId = ed.activePresetId;
  AppState.presetIntensity = ed.presetIntensity;
  AppState.activeOverlays = ed.activeOverlays;
  AppState.skin = { ...ed.skin, previewMask: AppState.skin.previewMask };
  AppState.geometry = { ...ed.geometry };
  AppState.pose = { ...ed.pose };
  AppState.lens = { ...ed.lens };
  lensFocusPicking = false;
  historySuspended = false;

  syncActiveItemEdits();
  syncToolbarState();
  renderStrip();
  renderSkinPanel();
  renderRapiPanel();
  schedulePreviewRender();
}

function undoEdit() {
  if (undoStack.length === 0) {
    showToast('Tidak ada langkah untuk dibatalkan.');
    return;
  }
  const target = undoStack.pop();
  if (historyCurrent !== null) redoStack.push(historyCurrent);
  historyCurrent = target;
  applyHistorySnapshot(target);
  showToast('Dibatalkan (Undo).');
}

function redoEdit() {
  if (redoStack.length === 0) {
    showToast('Tidak ada langkah untuk diulang.');
    return;
  }
  const target = redoStack.pop();
  if (historyCurrent !== null) undoStack.push(historyCurrent);
  historyCurrent = target;
  applyHistorySnapshot(target);
  showToast('Diulang (Redo).');
}

/* ---- Export Modal: aksesibilitas (focus-trap + Escape + scroll-lock) ---- */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let lastFocusedBeforeModal = null;

function isExportModalOpen() {
  return dom.exportModal && !dom.exportModal.classList.contains('is-hidden');
}

function getModalFocusables() {
  return Array.from(dom.exportModal.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetWidth > 0 || el.offsetHeight > 0
  );
}

function onModalKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeExportModal();
    return;
  }
  if (e.key !== 'Tab') return;
  const focusable = getModalFocusables();
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function openExportModal() {
  if (isExportModalOpen()) return;
  lastFocusedBeforeModal = document.activeElement;
  dom.exportModal.classList.remove('is-hidden');
  document.body.classList.add('has-modal-open');
  dom.exportModal.addEventListener('keydown', onModalKeydown);
  (dom.exportSheet || dom.exportModal).focus?.();
}

function closeExportModal() {
  if (!isExportModalOpen()) return;
  dom.exportModal.classList.add('is-hidden');
  document.body.classList.remove('has-modal-open');
  dom.exportModal.removeEventListener('keydown', onModalKeydown);
  if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
    lastFocusedBeforeModal.focus();
  }
  lastFocusedBeforeModal = null;
}

/* ---------------- Pemisah Geser (Splitter) Panel ----------------
   Memungkinkan pengguna mengatur sendiri ukuran antar jendela seperti di
   Premiere: lebar Galeri (kiri/kanan) & tinggi panel alat (naik/turun). */
const SPLIT_LIMITS = { railMin: 180, railMax: 560, dockMin: 132, dockMaxRatio: 0.84 };

function getSplitShellRect() {
  return (dom.shell || document.body).getBoundingClientRect();
}

function clampRailWidth(px) {
  const rect = getSplitShellRect();
  const max = Math.max(SPLIT_LIMITS.railMin, Math.min(SPLIT_LIMITS.railMax, rect.width * 0.45));
  return Math.round(Math.min(Math.max(px, SPLIT_LIMITS.railMin), max));
}

function clampDockHeight(px) {
  const rect = getSplitShellRect();
  const max = Math.max(SPLIT_LIMITS.dockMin + 60, rect.height * SPLIT_LIMITS.dockMaxRatio);
  return Math.round(Math.min(Math.max(px, SPLIT_LIMITS.dockMin), max));
}

function applyRailWidth(px) {
  dom.root.style.setProperty('--rail-width', `${clampRailWidth(px)}px`);
}

function applyDockHeight(px) {
  const h = clampDockHeight(px);
  dom.root.style.setProperty('--dock-height', `${h}px`);
  // Setelah pengguna mengatur sendiri, longgarkan batas bawaan agar dock bisa dibesarkan.
  dom.root.style.setProperty('--dock-max', '84vh');
  return h;
}

function syncRailSplitter() {
  if (!dom.splitterRail || !dom.batchRail) return;
  dom.splitterRail.classList.toggle('is-hidden', dom.batchRail.classList.contains('is-hidden'));
}

function saveSplitSizes() {
  try {
    const rail = dom.batchRail ? Math.round(dom.batchRail.getBoundingClientRect().width) : null;
    const dock = dom.studioDock ? Math.round(dom.studioDock.getBoundingClientRect().height) : null;
    localStorage.setItem(STORAGE_SPLIT_KEY, JSON.stringify({ rail, dock }));
  } catch {
    /* abaikan mode privat / storage penuh */
  }
}

function applySavedSplitSizes() {
  try {
    const raw = localStorage.getItem(STORAGE_SPLIT_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (Number.isFinite(saved.rail)) applyRailWidth(saved.rail);
    if (Number.isFinite(saved.dock)) applyDockHeight(saved.dock);
  } catch {
    /* abaikan data tersimpan yang rusak */
  }
}

function setupResizer(handle, { axis, drag, nudge }) {
  if (!handle) return;
  const axisClass = axis === 'x' ? 'is-resizing-v' : 'is-resizing-h';

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.classList.add('is-dragging');
    document.body.classList.add(axisClass);
    handle.setPointerCapture(e.pointerId);

    const onMove = (ev) => {
      drag(ev);
      schedulePreviewRender({ interactive: true });
    };
    const finish = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      handle.classList.remove('is-dragging');
      document.body.classList.remove(axisClass);
      saveSplitSizes();
      layoutCompareLayer();
      layoutLensFocusRing();
      schedulePreviewRender();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  });

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 48 : 16;
    let delta = 0;
    if (axis === 'x' && e.key === 'ArrowLeft') delta = -step;
    else if (axis === 'x' && e.key === 'ArrowRight') delta = step;
    else if (axis === 'y' && e.key === 'ArrowUp') delta = step;
    else if (axis === 'y' && e.key === 'ArrowDown') delta = -step;
    if (!delta) return;
    e.preventDefault();
    nudge(delta);
    saveSplitSizes();
    layoutCompareLayer();
    layoutLensFocusRing();
    schedulePreviewRender();
  });
}

function bindEvents() {
  dom.btnThemeToggle.addEventListener('click', () => {
    applyTheme(AppState.theme === 'light' ? 'dark' : 'light');
  });

  const openPicker = () => dom.fileInput.click();
  const openFolderPicker = () => dom.folderInput.click();

  dom.btnChangePhoto.addEventListener('click', openPicker);
  dom.btnImportFolder.addEventListener('click', openFolderPicker);
  dom.btnDropFiles?.addEventListener('click', (e) => {
    e.stopPropagation();
    openPicker();
  });
  dom.btnDropFolder?.addEventListener('click', (e) => {
    e.stopPropagation();
    openFolderPicker();
  });

  dom.dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openPicker();
  });
  dom.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') openPicker();
  });

  dom.btnSamplePhoto.addEventListener('click', async (e) => {
    e.stopPropagation();
    const blob = await createSamplePortraitBlob();
    await loadImageSource(blob, 'maryam-sample-studio.jpg');
  });

  dom.fileInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []).filter(isSupportedImageFile);
    if (files.length > 0) {
      const entries = files.map((file) => ({ file, relativePath: file.name }));
      await importBatchEntries(entries, { fromFolder: false });
    } else if (e.target.files?.length) {
      showToast('Format file yang dipilih belum didukung.');
    }
    dom.fileInput.value = '';
  });

  dom.folderInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []).filter(isSupportedImageFile);
    if (files.length > 0) {
      const entries = files.map((file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name
      }));
      await importBatchEntries(entries, { fromFolder: true });
    } else if (e.target.files?.length) {
      showToast('Tidak ada foto yang didukung di dalam folder tersebut.');
    }
    dom.folderInput.value = '';
  });

  // Drag & Drop global: munculkan "jendela" drop di seluruh area aplikasi
  let dragCounter = 0;

  const isFileDrag = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    return Array.from(dt.types || []).includes('Files');
  };

  const openDropWindow = () => {
    if (!dom.dropWindow) return;
    dom.dropWindow.classList.remove('is-hidden');
    dom.dropWindow.setAttribute('aria-hidden', 'false');
  };

  const closeDropWindow = () => {
    dragCounter = 0;
    if (!dom.dropWindow) return;
    dom.dropWindow.classList.add('is-hidden');
    dom.dropWindow.setAttribute('aria-hidden', 'true');
  };

  window.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragCounter += 1;
    openDropWindow();
  });

  window.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', () => {
    if (dragCounter === 0) return;
    dragCounter -= 1;
    if (dragCounter === 0) closeDropWindow();
  });

  window.addEventListener('drop', async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    closeDropWindow();
    const { entries, hasFolder } = await collectFilesFromDataTransfer(e.dataTransfer);
    if (entries.length > 0) {
      await importBatchEntries(entries, { fromFolder: hasFolder });
    } else {
      showToast('Tidak ditemukan foto yang didukung pada file/folder tersebut.');
    }
  });

  // Kontrol Galeri Batch & Navigasi Multi-Foto
  dom.btnToggleBatch.addEventListener('click', () => {
    AppState.batch.railOpen = !AppState.batch.railOpen;
    syncToolbarState();
    renderBatchRailList();
  });
  dom.btnBatchCollapse.addEventListener('click', () => {
    AppState.batch.railOpen = false;
    syncToolbarState();
  });
  dom.btnBatchPrev.addEventListener('click', () => navigateBatch(-1));
  dom.btnBatchNext.addEventListener('click', () => navigateBatch(1));
  dom.btnCanvasPrev.addEventListener('click', () => navigateBatch(-1));
  dom.btnCanvasNext.addEventListener('click', () => navigateBatch(1));

  dom.batchFolderFilter.addEventListener('change', (e) => {
    AppState.batch.folderFilter = e.target.value;
    const filtered = getFilteredBatchItems();
    renderBatchRailList();
    if (filtered.length > 0 && !filtered.some((it) => it.id === AppState.batch.activeId)) {
      switchToPhoto(filtered[0].id);
    } else {
      syncToolbarState();
    }
  });

  dom.btnSyncAll.addEventListener('click', syncCurrentLookToAll);
  dom.btnBatchClear.addEventListener('click', clearBatchSession);

  // Auto Fix 1-Klik
  dom.btnAutoFix.addEventListener('click', () => {
    AppState.autoFixEnabled = !AppState.autoFixEnabled;
    if (AppState.autoFixEnabled && AppState.currentImage.analysis) {
      const params = computeAutoFixParams(AppState.currentImage.analysis);
      showToast(`Auto Fix aktif (${params.summary}).`);
    }
    saveLastLookIfActive();
    syncToolbarState();
    schedulePreviewRender();
    commitHistory();
  });

  // Reset
  dom.btnReset.addEventListener('click', () => {
    AppState.autoFixEnabled = false;
    AppState.activePresetId = null;
    AppState.presetIntensity = 1.0;
    AppState.activeOverlays = [];
    AppState.skin = { ...DEFAULT_SKIN_STATE };
    AppState.geometry = { ...DEFAULT_GEOMETRY_STATE };
    AppState.pose = { ...DEFAULT_POSE_STATE };
    AppState.lens = { ...DEFAULT_LENS_STATE };
    lensFocusPicking = false;
    syncActiveItemEdits();
    syncToolbarState();
    renderStrip();
    renderRapiPanel();
    schedulePreviewRender();
    commitHistory();
    showToast('Dikembalikan ke foto asli.');
  });

  // Apply Last Look (Batch konsistensi Event)
  dom.btnLastLook.addEventListener('click', () => {
    const saved = loadLastLook();
    if (!saved) {
      showToast('Belum ada setelan terakhir yang tersimpan.');
      return;
    }
    const validPreset = Catalog.presets.some((p) => p.id === saved.activePresetId);
    let savedOverlays = [];
    if (Array.isArray(saved.activeOverlays)) {
      savedOverlays = saved.activeOverlays.filter((entry) =>
        Catalog.overlays.some((o) => o.id === entry?.id)
      );
    } else if (saved.activeOverlayId && Catalog.overlays.some((o) => o.id === saved.activeOverlayId)) {
      savedOverlays = [{ id: saved.activeOverlayId, intensity: saved.overlayIntensity }];
    }

    const ed = normalizeEdits({
      ...saved,
      activePresetId: validPreset ? saved.activePresetId : null,
      activeOverlays: savedOverlays
    });
    AppState.autoFixEnabled = ed.autoFixEnabled;
    AppState.activePresetId = ed.activePresetId;
    AppState.presetIntensity = ed.presetIntensity;
    AppState.activeOverlays = ed.activeOverlays;
    AppState.skin = ed.skin;
    AppState.geometry = ed.geometry;
    AppState.pose = ed.pose;
    AppState.lens = { ...ed.lens };
    lensFocusPicking = false;

    syncActiveItemEdits();
    syncToolbarState();
    renderStrip();
    renderRapiPanel();
    schedulePreviewRender();
    commitHistory();
    showToast('Setelan terakhir diterapkan.');
  });

  // Bandingkan: garis geser "sebelum ⇄ sesudah"
  dom.btnCompare.addEventListener('click', toggleCompareSplit);
  dom.btnCanvasCompare?.addEventListener('click', toggleCompareSplit);

  // Tahan kanvas untuk mengintip foto asli (hanya saat garis geser nonaktif & belum di-zoom)
  const attachHoldCompare = (el) => {
    if (!el) return;
    el.addEventListener('pointerdown', () => {
      if (isCompareSplitActive()) return;
      if (lensFocusPicking) return; // sedang menentukan titik fokus lensa
      if (Math.abs(viewZoom - 1) > 0.001) return; // biarkan pan saat di-zoom
      setCompareState(true);
    });
    el.addEventListener('pointerup', () => setCompareState(false));
    el.addEventListener('pointerleave', () => setCompareState(false));
    el.addEventListener('pointercancel', () => setCompareState(false));
  };
  attachHoldCompare(dom.previewCanvas);

  // Geser garis pembanding pada kanvas
  let compareDragPointer = null;
  const endCompareDrag = (e) => {
    if (compareDragPointer === null || (e && e.pointerId !== compareDragPointer)) return;
    compareDragPointer = null;
    dom.previewWrapper.releasePointerCapture?.(e.pointerId);
  };
  dom.previewWrapper.addEventListener('pointerdown', (e) => {
    if (!isCompareSplitActive()) return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    compareDragPointer = e.pointerId;
    dom.previewWrapper.setPointerCapture?.(e.pointerId);
    setCompareSplitFromClientX(e.clientX);
  });
  dom.previewWrapper.addEventListener('pointermove', (e) => {
    if (compareDragPointer === null || e.pointerId !== compareDragPointer) return;
    setCompareSplitFromClientX(e.clientX);
  });
  dom.previewWrapper.addEventListener('pointerup', endCompareDrag);
  dom.previewWrapper.addEventListener('pointercancel', endCompareDrag);

  dom.compareHandle?.addEventListener('keydown', (e) => {
    if (!isCompareSplitActive()) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const delta = e.key === 'ArrowLeft' ? -0.02 : 0.02;
    AppState.compareSplit = Math.min(0.98, Math.max(0.02, AppState.compareSplit + delta));
    layoutCompareLayer();
  });

  // ===== Kontrol Zoom & Pan Pratinjau =====
  const zoomWrap = dom.previewWrapper;

  const wrapAnchorFromEvent = (e) => {
    const r = zoomWrap.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  dom.btnZoomOut?.addEventListener('click', () => zoomBy(1 / VIEW_ZOOM_STEP));
  dom.btnZoomIn?.addEventListener('click', () => zoomBy(VIEW_ZOOM_STEP));
  dom.btnZoomReset?.addEventListener('click', zoomToFit);
  dom.btnZoomFit?.addEventListener('click', zoomToFit);
  dom.btnZoomActual?.addEventListener('click', zoomToActual);
  dom.btnFullscreen?.addEventListener('click', toggleFullscreen);

  // Zoom dengan roda mouse (berpusat pada kursor)
  zoomWrap.addEventListener('wheel', (e) => {
    if (!AppState.currentImage || !AppState.currentImage.bitmap) return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    const a = wrapAnchorFromEvent(e);
    const factor = e.deltaY < 0 ? VIEW_ZOOM_STEP : 1 / VIEW_ZOOM_STEP;
    zoomBy(factor, a.x, a.y);
  }, { passive: false });

  // Double-klik: toggle fit ⇄ 2x
  dom.previewCanvas.addEventListener('dblclick', () => {
    if (!AppState.currentImage || !AppState.currentImage.bitmap) return;
    toggleZoomFitActual();
  });

  // Pan dengan drag saat gambar diperbesar (bukan saat compare aktif)
  zoomWrap.addEventListener('pointerdown', (e) => {
    if (isCompareSplitActive()) return;
    if (lensFocusPicking) return; // biarkan klik dipakai untuk titik fokus
    if (e.target.closest('button')) return;
    if (Math.abs(viewZoom - 1) < 0.001) return;
    e.preventDefault();
    startPan(e);
  });
  zoomWrap.addEventListener('pointermove', movePan);
  zoomWrap.addEventListener('pointerup', endPan);
  zoomWrap.addEventListener('pointercancel', endPan);
  zoomWrap.addEventListener('pointerleave', (e) => {
    if (panPointer !== null) endPan(e);
  });

  // Tombol pan keyboard
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    if (!AppState.currentImage || !AppState.currentImage.bitmap) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    switch (e.key) {
      case '+':
      case '=':
        e.preventDefault();
        zoomBy(VIEW_ZOOM_STEP);
        break;
      case '-':
      case '_':
        e.preventDefault();
        zoomBy(1 / VIEW_ZOOM_STEP);
        break;
      case '0':
        e.preventDefault();
        zoomToFit();
        break;
      case '1':
        e.preventDefault();
        zoomToActual();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        toggleFullscreen();
        break;
      case 'ArrowLeft':
        if (viewZoom > 1.001 || viewPanX) { e.preventDefault(); viewPanX -= 40; applyViewTransform(); }
        break;
      case 'ArrowRight':
        if (viewZoom > 1.001 || viewPanX) { e.preventDefault(); viewPanX += 40; applyViewTransform(); }
        break;
      case 'ArrowUp':
        if (viewZoom > 1.001 || viewPanY) { e.preventDefault(); viewPanY -= 40; applyViewTransform(); }
        break;
      case 'ArrowDown':
        if (viewZoom > 1.001 || viewPanY) { e.preventDefault(); viewPanY += 40; applyViewTransform(); }
        break;
      default:
        break;
    }
  });

  // Ikon & mode menyesuaikan status layar penuh native
  const onFullscreenChange = () => {
    const active = !!(document.fullscreenElement || document.webkitFullscreenElement);
    // Jika native keluar, pastikan mode imersif juga bersih.
    if (!active && isImmersiveMode) {
      isImmersiveMode = false;
      dom.previewWrapper.classList.remove('is-immersive');
      document.body.classList.remove('is-immersive-lock');
    }
    updateFullscreenIcon(active || isImmersiveMode);
  };
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  // Keluar mode imersif dengan tombol Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isImmersiveMode && !document.fullscreenElement) {
      exitImmersiveMode();
    }
  });

  // Lepas Overlay (HUD & Bar Overlay Aktif)
  dom.hudOverlayClear?.addEventListener('click', clearAllOverlays);
  dom.btnOverlayClearAll?.addEventListener('click', clearAllOverlays);

  // Navigasi Geser Strip
  dom.btnStripPrev?.addEventListener('click', () => {
    dom.presetStrip.scrollBy({ left: -280, behavior: 'smooth' });
  });
  dom.btnStripNext?.addEventListener('click', () => {
    dom.presetStrip.scrollBy({ left: 280, behavior: 'smooth' });
  });
  dom.presetStrip.addEventListener('scroll', updateStripNavButtons);
  window.addEventListener('resize', () => {
    updateStripNavButtons();
    layoutCompareLayer();
    layoutLensFocusRing();
    // Ukuran tampilan berubah (mis. rotasi layar HP) → hitung ulang resolusi pratinjau.
    clearTimeout(previewResizeTimer);
    previewResizeTimer = setTimeout(() => schedulePreviewRender(), 180);
  });

  // Pemisah geser panel: atur ukuran antar jendela (lebar galeri & tinggi panel alat)
  setupResizer(dom.splitterRail, {
    axis: 'x',
    drag: (ev) => {
      const rect = dom.batchRail.getBoundingClientRect();
      dom.root.style.setProperty('--rail-width', `${clampRailWidth(ev.clientX - rect.left)}px`);
    },
    nudge: (delta) => {
      const w = dom.batchRail.getBoundingClientRect().width;
      dom.root.style.setProperty('--rail-width', `${clampRailWidth(w + delta)}px`);
    }
  });
  setupResizer(dom.splitterDock, {
    axis: 'y',
    drag: (ev) => {
      const rect = getSplitShellRect();
      applyDockHeight(rect.bottom - ev.clientY);
    },
    nudge: (delta) => {
      const h = dom.studioDock.getBoundingClientRect().height;
      applyDockHeight(h + delta);
    }
  });
  syncRailSplitter();

  // Skin Studio Sliders & Quick Pills
  const updateSkinField = (field, normalizedVal, { interactive = false } = {}) => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto terlebih dahulu untuk mengatur kulit.');
      renderSkinPanel();
      return;
    }
    AppState.skin[field] = normalizedVal;
    saveLastLookIfActive();
    renderSkinPanel();
    syncToolbarState();
    schedulePreviewRender({ interactive });
    if (interactive) commitHistorySoon();
    else commitHistory();
  };

  dom.skinSmoothness.addEventListener('input', (e) => {
    updateSkinField('smoothness', Number(e.target.value) / 100, { interactive: true });
  });
  dom.skinLightness.addEventListener('input', (e) => {
    updateSkinField('lightness', Number(e.target.value) / 100, { interactive: true });
  });
  dom.skinEvenness.addEventListener('input', (e) => {
    updateSkinField('evenness', Number(e.target.value) / 100, { interactive: true });
  });

  dom.skinPanel.querySelectorAll('.skin-quick-pills').forEach((group) => {
    const field = group.dataset.control;
    group.querySelectorAll('.skin-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        updateSkinField(field, Number(pill.dataset.val) / 100);
      });
    });
  });

  dom.btnSkinMaskPreview.addEventListener('click', () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto terlebih dahulu.');
      return;
    }
    AppState.skin.previewMask = !AppState.skin.previewMask;
    renderSkinPanel();
    syncToolbarState();
    schedulePreviewRender();
    showToast(AppState.skin.previewMask
      ? 'Menyorot area kulit terdeteksi (kain & benda sekitar diabaikan).'
      : 'Pratinjau area kulit dimatikan.');
  });

  dom.btnSkinReset.addEventListener('click', () => {
    AppState.skin = { ...DEFAULT_SKIN_STATE };
    saveLastLookIfActive();
    renderSkinPanel();
    syncToolbarState();
    schedulePreviewRender();
    commitHistory();
    showToast('Pengaturan kulit dikembalikan ke asli.');
  });

  // Rapikan Pose (Wajah & Tangan) — putar + framing non-destruktif, 1 klik
  const commitPose = () => {
    saveLastLookIfActive();
    syncToolbarState();
    renderSkinPanel();
    schedulePreviewRender();
    commitHistory();
  };

  dom.btnPoseAlign?.addEventListener('click', async () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu untuk merapikan pose.');
      return;
    }
    const btn = dom.btnPoseAlign;
    const label = btn.querySelector('.rapi-cta__label');
    const prevLabel = label ? label.textContent : '';
    btn.disabled = true;
    if (label) label.textContent = 'Merapikan pose…';
    try {
      const { angle, focusX, focusY, coverage } = analyzePose(AppState.currentImage.bitmap);
      AppState.pose = {
        align: true,
        angle: Math.round(angle * 10) / 10,
        focusX,
        focusY
      };
      commitPose();
      if (coverage < 0.02) {
        showToast('Subjek kurang terdeteksi — coba foto dengan wajah/tangan lebih jelas.');
      } else if (Math.abs(angle) < 0.4) {
        showToast('Pose sudah rapi & tegak. ✓');
      } else {
        showToast(`Pose dirapikan: diputar ${angle > 0 ? '+' : ''}${angle.toFixed(1)}° & dibingkai ulang.`);
      }
    } catch (err) {
      console.error(err);
      showToast('Gagal merapikan pose.');
    } finally {
      btn.disabled = !AppState.currentImage.bitmap;
      if (label) label.textContent = prevLabel;
      renderSkinPanel();
    }
  });

  dom.btnPoseReset?.addEventListener('click', () => {
    AppState.pose = { ...DEFAULT_POSE_STATE };
    commitPose();
    showToast('Pose & bingkai dikembalikan ke asli.');
  });

  // Panel Rapi (Waterpass + Auto Crop) — 1-klik & instan
  const commitGeometry = () => {
    saveLastLookIfActive();
    syncToolbarState();
    renderRapiPanel();
    schedulePreviewRender();
    commitHistory();
  };

  dom.btnAutoWaterpass.addEventListener('click', async () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu untuk waterpass.');
      return;
    }
    const btn = dom.btnAutoWaterpass;
    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Menganalisa…';
    try {
      const { angle } = await analyzeStraightenAngle(AppState.currentImage.bitmap);
      AppState.geometry.straighten = true;
      AppState.geometry.angle = Math.round(angle * 10) / 10;
      commitGeometry();
      showToast(Math.abs(AppState.geometry.angle) < 0.4
        ? 'Foto sudah lurus. ✓'
        : `Waterpass aktif: ${AppState.geometry.angle > 0 ? '+' : ''}${AppState.geometry.angle.toFixed(1)}° otomatis lurus.`);
    } catch (err) {
      console.error(err);
      showToast('Gagal menganalisa kemiringan foto.');
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  });

  dom.btnAutoCrop.addEventListener('click', () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu.');
      return;
    }
    AppState.geometry.autoTrim = !AppState.geometry.autoTrim;
    commitGeometry();
    showToast(AppState.geometry.autoTrim ? 'Auto Crop tepi aktif.' : 'Auto Crop tepi nonaktif.');
  });

  dom.rapiAngle.addEventListener('input', (e) => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu.');
      renderRapiPanel();
      return;
    }
    AppState.geometry.straighten = true;
    AppState.geometry.angle = Number(e.target.value);
    saveLastLookIfActive();
    dom.rapiAngleVal.textContent = `${AppState.geometry.angle > 0 ? '+' : ''}${AppState.geometry.angle.toFixed(1)}°`;
    dom.rapiPills?.querySelectorAll('.skin-pill').forEach((pill) => {
      pill.classList.toggle('is-active', Math.abs(Number(pill.dataset.val) - AppState.geometry.angle) < 0.15);
    });
    syncToolbarState();
    schedulePreviewRender({ interactive: true });
    commitHistorySoon();
  });

  dom.rapiPills?.querySelectorAll('.skin-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      if (!AppState.currentImage.bitmap) {
        showToast('Pilih foto dulu.');
        return;
      }
      AppState.geometry.straighten = true;
      AppState.geometry.angle = Number(pill.dataset.val);
      commitGeometry();
    });
  });

  dom.btnRapiReset.addEventListener('click', () => {
    AppState.geometry = { ...DEFAULT_GEOMETRY_STATE };
    commitGeometry();
    showToast('Rapi dikembalikan ke asli.');
  });

  // ===== Panel Lensa: Blur Latar DSLR (Depth of Field / Bokeh) =====
  const updateLensField = (field, normalizedVal, { interactive = false } = {}) => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto terlebih dahulu untuk mengatur lensa.');
      renderLensPanel();
      return;
    }
    AppState.lens[field] = normalizedVal;
    AppState.lens.enabled = true;
    commitLens({ interactive });
  };

  dom.lensStrength?.addEventListener('input', (e) => {
    updateLensField('strength', Number(e.target.value) / 100, { interactive: true });
  });
  dom.lensDepth?.addEventListener('input', (e) => {
    updateLensField('depth', Number(e.target.value) / 100, { interactive: true });
  });
  dom.lensFeather?.addEventListener('input', (e) => {
    updateLensField('feather', Number(e.target.value) / 100, { interactive: true });
  });
  dom.lensBokeh?.addEventListener('input', (e) => {
    updateLensField('bokeh', Number(e.target.value) / 100, { interactive: true });
  });

  dom.lensPanel?.querySelectorAll('.skin-quick-pills[data-lens-control]').forEach((group) => {
    const field = group.dataset.lensControl;
    group.querySelectorAll('.skin-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        updateLensField(field, Number(pill.dataset.val) / 100);
      });
    });
  });

  dom.btnLensToggle?.addEventListener('click', () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu untuk memakai efek lensa.');
      return;
    }
    AppState.lens.enabled = !AppState.lens.enabled;
    commitLens();
    showToast(AppState.lens.enabled ? 'Blur latar (bokeh) aktif.' : 'Efek lensa dinonaktifkan.');
  });

  dom.btnLensFocusSubject?.addEventListener('click', async () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu.');
      return;
    }
    const btn = dom.btnLensFocusSubject;
    const prevDisabled = btn.disabled;
    const prevLabel = btn.querySelector('.rapi-cta__label')?.textContent;
    btn.disabled = true;
    const labelEl = btn.querySelector('.rapi-cta__label');
    if (labelEl) labelEl.textContent = 'Mendeteksi…';
    try {
      // Analisa pada versi final TANPA lensa agar koordinat fokus tepat.
      const off = document.createElement('canvas');
      const tempEdits = { ...snapshotCurrentEdits(), lens: { ...AppState.lens, enabled: false } };
      await renderPipelineToCanvas(off, 480, false, false, {
        bitmap: AppState.currentImage.bitmap,
        originalWidth: AppState.currentImage.originalWidth,
        originalHeight: AppState.currentImage.originalHeight,
        analysis: AppState.currentImage.analysis,
        edits: tempEdits
      });
      const { focusX, focusY, coverage } = analyzePose(off);
      if (!Number.isFinite(coverage) || coverage < 0.012) {
        showToast('Subjek tidak terdeteksi; titik fokus dipertahankan.');
      } else {
        AppState.lens.focusX = focusX;
        AppState.lens.focusY = focusY;
        AppState.lens.enabled = true;
        commitLens();
        showToast('Fokus dipusatkan ke subjek (wajah/tangan).');
      }
    } catch (err) {
      console.error(err);
      showToast('Gagal mendeteksi subjek.');
    } finally {
      btn.disabled = prevDisabled;
      if (labelEl && prevLabel) labelEl.textContent = prevLabel;
    }
  });

  dom.btnLensFocusPick?.addEventListener('click', () => {
    if (!AppState.currentImage.bitmap) {
      showToast('Pilih foto dulu.');
      return;
    }
    lensFocusPicking = !lensFocusPicking;
    if (lensFocusPicking && !AppState.lens.enabled) AppState.lens.enabled = true;
    commitLens();
    showToast(lensFocusPicking
      ? 'Klik pada foto untuk menentukan titik fokus.'
      : 'Mode titik fokus dimatikan.');
  });

  dom.btnLensReset?.addEventListener('click', () => {
    AppState.lens = { ...DEFAULT_LENS_STATE };
    lensFocusPicking = false;
    commitLens();
    showToast('Efek lensa dikembalikan ke asli.');
  });

  // Klik kanvas untuk memilih titik fokus (hanya saat mode picking aktif).
  dom.previewWrapper?.addEventListener('pointerdown', (e) => {
    if (!lensFocusPicking) return;
    if (isCompareSplitActive()) return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    const box = dom.previewCanvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const fx = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    const fy = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
    AppState.lens.focusX = fx;
    AppState.lens.focusY = fy;
    AppState.lens.enabled = true;
    lensFocusPicking = false;
    commitLens();
    showToast(`Titik fokus diatur ke ${Math.round(fx * 100)}% , ${Math.round(fy * 100)}%.`);
  }, true);

  // ===== Panel Lensa: AI (segmentasi subjek + kedalaman, on-device) =====
  dom.btnLensAi?.addEventListener('click', () => {
    runLensAIAnalysis();
  });

  dom.btnLensAiSubject?.addEventListener('click', () => {
    const masks = AppState.currentImage?.aiMasks;
    if (!masks || !masks.subject) {
      showToast('Jalankan "Analisa AI" terlebih dahulu.');
      return;
    }
    AppState.lens.aiSubject = !AppState.lens.aiSubject;
    if (AppState.lens.aiSubject) {
      AppState.lens.enabled = true;
    } else {
      AppState.lens.aiDepth = false;
    }
    commitLens();
    showToast(AppState.lens.aiSubject ? 'Mask subjek AI aktif.' : 'Mask subjek AI dimatikan.');
  });

  dom.btnLensAiDepth?.addEventListener('click', () => {
    const masks = AppState.currentImage?.aiMasks;
    if (!masks || !masks.depth) {
      showToast('Peta kedalaman belum tersedia untuk foto ini.');
      return;
    }
    AppState.lens.aiDepth = !AppState.lens.aiDepth;
    if (AppState.lens.aiDepth) {
      AppState.lens.aiSubject = true;
      AppState.lens.enabled = true;
    }
    commitLens();
    showToast(AppState.lens.aiDepth ? 'Gradasi kedalaman AI aktif.' : 'Gradasi kedalaman AI dimatikan.');
  });

  // Pintasan Keyboard (A: Auto Fix, R: Reset, Spasi: Bandingkan, Panah Kiri/Kanan: Navigasi Galeri)
  window.addEventListener('keydown', (e) => {
    if (isExportModalOpen()) return;

    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) redoEdit();
      else undoEdit();
      return;
    }
    if (mod && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      redoEdit();
      return;
    }
    if (e.key === 'Escape' && isCompareSplitActive()) {
      e.preventDefault();
      exitCompareSplit();
      return;
    }

    if (!AppState.currentImage.bitmap) return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (e.code === 'Space') {
      if (isCompareSplitActive()) return;
      e.preventDefault();
      setCompareState(true);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateBatch(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      navigateBatch(1);
    } else if (e.key === 'a' || e.key === 'A') {
      dom.btnAutoFix.click();
    } else if (e.key === 'r' || e.key === 'R') {
      dom.btnReset.click();
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && !isExportModalOpen()) setCompareState(false);
  });

  // Tab Kategori Independen
  dom.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      dom.tabButtons.forEach((b) => {
        b.classList.remove('is-active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('is-active');
      btn.setAttribute('aria-selected', 'true');
      AppState.activeTab = btn.dataset.tab;
      AppState.activeChip = 'All';
      lensFocusPicking = false;
      renderChips();
      renderStrip();
      layoutLensFocusRing();
    });
  });

  // Export Modal
  const updateExportDimHint = () => {
    const { originalWidth, originalHeight } = AppState.currentImage;
    if (!originalWidth || !originalHeight) return;
    const prof = EXPORT_PROFILES[AppState.exportQuality] || EXPORT_PROFILES.hd;
    const dims = computeScaledDimensions(originalWidth, originalHeight, prof.maxDimension);
    dom.exportStatus.textContent = `Estimasi output (${prof.label}): ${dims.width} × ${dims.height} px`;
  };

  const applyExportCapabilities = () => {
    const caps = detectExportCapabilities();
    const canShareFiles = caps.webShare && canShareImageFile();

    if (dom.btnWebShare) {
      dom.btnWebShare.classList.toggle('is-hidden', !canShareFiles);
    }
    if (dom.btnSaveFolder) {
      dom.btnSaveFolder.classList.toggle('is-hidden', !caps.filePicker);
    }
    if (dom.btnCopyClipboard) {
      dom.btnCopyClipboard.classList.toggle('is-hidden', !caps.clipboardImage);
    }
    if (dom.btnExportBatchFolder) {
      dom.btnExportBatchFolder.classList.toggle('is-hidden', !caps.filePicker);
    }
    // Pintasan WhatsApp/Telegram Web hanya relevan saat menu berbagi bawaan HP
    // tidak tersedia (umumnya desktop). Di HP, menu bawaan sudah mencakup keduanya.
    if (dom.btnShareWa) dom.btnShareWa.classList.toggle('is-hidden', canShareFiles);
    if (dom.btnShareTg) dom.btnShareTg.classList.toggle('is-hidden', canShareFiles);

    // Tombol utama: utamakan berbagi bawaan; fallback ke unduhan bila tak ada.
    if (dom.btnDownloadStd) {
      dom.btnDownloadStd.classList.toggle('btn--primary', !canShareFiles);
      dom.btnDownloadStd.classList.toggle('btn--outline', canShareFiles);
    }

    if (dom.shareHint) {
      dom.shareHint.innerHTML = canShareFiles
        ? 'Di ponsel, tombol <strong>Bagikan ke Aplikasi</strong> membuka menu berbagi bawaan HP — pilih WhatsApp, Telegram, Google Drive, Email, atau aplikasi lain.'
        : 'Menu berbagi bawaan perangkat tidak tersedia di browser ini, jadi foto akan diunduh terlebih dahulu sebelum Anda membagikannya.';
    }
  };

  dom.btnExportOpen.addEventListener('click', () => {
    syncActiveItemEdits();
    const count = getFilteredBatchItems().length;
    dom.exportBatchSection.classList.toggle('is-hidden', count <= 1);
    if (count > 1) {
      dom.exportBatchLabel.textContent = `3. Ekspor Batch Galeri (${count} Foto)`;
    }
    applyExportCapabilities();
    updateExportDimHint();
    openExportModal();
  });
  dom.btnExportClose.addEventListener('click', closeExportModal);
  dom.exportModal.addEventListener('click', (e) => {
    if (e.target === dom.exportModal) closeExportModal();
  });

  dom.qualityCards.forEach((card) => {
    card.addEventListener('click', () => {
      dom.qualityCards.forEach((c) => c.classList.remove('is-active'));
      card.classList.add('is-active');
      AppState.exportQuality = card.dataset.quality;
      updateExportDimHint();
    });
  });

  let exportBusy = false;
  const runExport = async (mode) => {
    if (exportBusy) return;
    exportBusy = true;
    dom.exportStatus.textContent = 'Memproses resolusi akhir...';
    try {
      const result = await exportFinalImage({
        renderFullResCanvas: async (maxDim) => {
          const out = document.createElement('canvas');
          await renderPipelineToCanvas(out, maxDim, false, true);
          return out;
        },
        profileKey: AppState.exportQuality,
        fileName: AppState.currentImage.fileName,
        mode
      });
      dom.exportStatus.textContent = result.message;
    } finally {
      exportBusy = false;
    }
  };

  const runBatchExport = async (mode) => {
    syncActiveItemEdits();
    const items = getFilteredBatchItems();
    if (items.length === 0) return;

    dom.exportStatus.textContent = `Menyiapkan ekspor batch (0 / ${items.length})...`;
    const result = await exportBatchImages({
      items,
      profileKey: AppState.exportQuality,
      mode,
      renderItemCanvas: async (item, maxDim) => {
        const wasCached = Boolean(item.bitmap);
        const bmp = item.bitmap || await decodeImageSafe(item.file);
        const w = bmp.naturalWidth || bmp.width;
        const h = bmp.naturalHeight || bmp.height;
        const analysis = item.analysis || await analyzeImage(bmp);
        item.analysis = analysis;

        const out = document.createElement('canvas');
        await renderPipelineToCanvas(out, maxDim, false, true, {
          bitmap: bmp,
          originalWidth: w,
          originalHeight: h,
          analysis,
          edits: item.edits,
          aiMasks: item.aiMasks || null
        });

        if (!wasCached && typeof bmp.close === 'function') {
          bmp.close();
        }
        return out;
      },
      onProgress: (done, total, item) => {
        dom.exportStatus.textContent = `Memproses ${done} / ${total}: ${item.fileName}...`;
      }
    });
    dom.exportStatus.textContent = result.message;
  };

  dom.btnDownloadStd.addEventListener('click', () => runExport('download'));
  dom.btnSaveFolder.addEventListener('click', () => runExport('folder'));
  dom.btnCopyClipboard.addEventListener('click', () => runExport('clipboard'));
  dom.btnWebShare.addEventListener('click', () => runExport('share'));
  dom.btnShareWa.addEventListener('click', () => runExport('wa-web'));
  dom.btnShareTg.addEventListener('click', () => runExport('telegram-web'));
  dom.btnExportBatchDownload.addEventListener('click', () => runBatchExport('download'));
  dom.btnExportBatchFolder.addEventListener('click', () => runBatchExport('folder'));
}

async function init() {
  try {
    await loadCatalogAndFavorites();
    bindEvents();
    applySavedSplitSizes();
    renderChips();
    renderStrip();
    syncToolbarState();
  } catch (err) {
    console.error(err);
    showToast('Gagal memulai studio. Pastikan dibuka lewat HTTP server lokal.');
  }
}

init();
