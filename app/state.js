/**
 * Maryam Atelier — State Contract & Bentuk Edits (Single Source of Shape).
 * Modul ini bebas DOM: memegang AppState, Catalog, dan helper normalisasi edits
 * yang dipakai bersama oleh host controller (app.js).
 */

import {
  DEFAULT_SKIN_STATE,
  getSkinTonePreset,
  resolveSkinParams
} from '../engine/skin_processor.js';
import { DEFAULT_GEOMETRY_STATE, isGeometryActive } from '../engine/auto_crop.js';
import { DEFAULT_POSE_STATE, POSE_MAX_ANGLE, isPoseActive } from '../engine/pose_arranger.js';
import { DEFAULT_LENS_STATE, LENS_PRESETS, isLensActive } from '../engine/lens_blur.js';

export const STORAGE_FAVS_KEY = 'maryam_atelier_favorites_v1';
export const STORAGE_THEME_KEY = 'maryam_atelier_theme_v1';
export const STORAGE_LAST_LOOK_KEY = 'maryam_atelier_last_look_v1';
export const STORAGE_SPLIT_KEY = 'maryam_atelier_split_v1';

/** @type {import('../app.js')} Single State Contract */
export const AppState = {
  currentImage: {
    bitmap: null,
    originalWidth: 0,
    originalHeight: 0,
    fileName: 'maryam-atelier-edit.jpg',
    mimeType: 'image/jpeg',
    analysis: null
  },
  autoFixEnabled: false,
  activeTab: 'basic',
  activeChip: 'All',
  activePresetId: null,
  presetIntensity: 1.0,
  activeOverlays: [],
  skin: { ...DEFAULT_SKIN_STATE },
  geometry: { ...DEFAULT_GEOMETRY_STATE },
  pose: { ...DEFAULT_POSE_STATE },
  lens: { ...DEFAULT_LENS_STATE },
  batch: {
    items: [],
    activeId: null,
    folderFilter: 'all',
    railOpen: false,
    fromFolder: false
  },
  exportQuality: 'hd',
  isComparingOriginal: false,
  compareSplit: null,
  theme: 'light',
  favorites: { presets: [], overlays: [] }
};

export const Catalog = {
  presetCategories: {},
  presets: [],
  overlayChips: [],
  overlays: []
};

export function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Bentuk KANONIK objek edits — Single Source of Shape.
 * Semua pembuatan, penyalinan, dan pemulihan edits WAJIB lewat sini agar konsisten
 * dan aman terhadap data lama/tidak lengkap dari localStorage.
 */
export function normalizeEdits(raw = {}) {
  const src = raw || {};
  const overlays = Array.isArray(src.activeOverlays)
    ? src.activeOverlays
        .filter((o) => o && o.id)
        .map((o) => ({ id: o.id, intensity: o.intensity === 0.5 ? 0.5 : 1.0 }))
    : [];
  const skin = src.skin || {};
  const geometry = src.geometry || {};
  const pose = src.pose || {};
  const lens = src.lens || {};
  const focalIds = LENS_PRESETS.map((p) => p.id);
  return {
    autoFixEnabled: Boolean(src.autoFixEnabled),
    activePresetId: src.activePresetId || null,
    presetIntensity: src.presetIntensity === 0.5 ? 0.5 : 1.0,
    activeOverlays: overlays,
    skin: {
      tonePreset: getSkinTonePreset(skin.tonePreset).id,
      smoothness: clampNum(skin.smoothness, 0, 1, 0),
      lightness: clampNum(skin.lightness, -1, 1, 0),
      evenness: clampNum(skin.evenness, 0, 1, 0),
      previewMask: false
    },
    geometry: {
      straighten: Boolean(geometry.straighten),
      angle: clampNum(geometry.angle, -15, 15, 0),
      autoTrim: Boolean(geometry.autoTrim)
    },
    pose: {
      align: Boolean(pose.align),
      angle: clampNum(pose.angle, -POSE_MAX_ANGLE, POSE_MAX_ANGLE, 0),
      focusX: clampNum(pose.focusX, 0, 1, 0.5),
      focusY: clampNum(pose.focusY, 0, 1, 0.5)
    },
    lens: {
      enabled: Boolean(lens.enabled),
      focal: focalIds.includes(lens.focal) ? lens.focal : DEFAULT_LENS_STATE.focal,
      strength: clampNum(lens.strength, 0, 1, DEFAULT_LENS_STATE.strength),
      depth: clampNum(lens.depth, 0, 1, DEFAULT_LENS_STATE.depth),
      feather: clampNum(lens.feather, 0, 1, DEFAULT_LENS_STATE.feather),
      bokeh: clampNum(lens.bokeh, 0, 1, DEFAULT_LENS_STATE.bokeh),
      focusX: clampNum(lens.focusX, 0, 1, 0.5),
      focusY: clampNum(lens.focusY, 0, 1, 0.5),
      aiSubject: Boolean(lens.aiSubject),
      aiDepth: Boolean(lens.aiDepth)
    }
  };
}

export function createEmptyEdits() {
  return normalizeEdits();
}

export function snapshotCurrentEdits() {
  return normalizeEdits(AppState);
}

export function hasItemEdits(edits) {
  if (!edits) return false;
  return Boolean(
    edits.autoFixEnabled ||
    edits.activePresetId ||
    (edits.activeOverlays && edits.activeOverlays.length > 0) ||
    isGeometryActive(edits.geometry) ||
    isPoseActive(edits.pose) ||
    isLensActive(edits.lens) ||
    resolveSkinParams(edits.skin).active
  );
}

export function getActiveBatchItem() {
  return AppState.batch.items.find((it) => it.id === AppState.batch.activeId) || null;
}

export function syncActiveItemEdits() {
  const item = getActiveBatchItem();
  if (!item) return;
  item.edits = snapshotCurrentEdits();
}

export function getFilteredBatchItems() {
  const filter = AppState.batch.folderFilter;
  if (!filter || filter === 'all') return AppState.batch.items;
  return AppState.batch.items.filter((it) => it.folderLabel === filter);
}
