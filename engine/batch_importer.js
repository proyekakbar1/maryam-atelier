/**
 * engine/batch_importer.js
 * Utilitas Impor Multi-Foto & Folder:
 * - Validasi file gambar (MIME & ekstensi, abaikan file sistem tersembunyi)
 * - Ekstraksi struktur folder (webkitRelativePath / dropped directory tree)
 * - Pengurutan natural (IMG_2 sebelum IMG_10)
 * - Pembacaan rekursif Drag & Drop folder melalui FileSystemEntry API
 */

const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'avif', 'bmp', 'gif'
]);

/**
 * Mengecek apakah file merupakan gambar yang didukung dan bukan file metadata sistem.
 * @param {{ name?: string, type?: string }} file
 */
export function isSupportedImageFile(file) {
  if (!file || !file.name) return false;
  const baseName = file.name.split(/[\\/]/).pop() || '';
  if (!baseName || baseName.startsWith('._') || baseName === '.DS_Store' || baseName === 'Thumbs.db') {
    return false;
  }
  if (file.type && file.type.startsWith('image/')) {
    return true;
  }
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx < 0) return false;
  const ext = baseName.slice(dotIdx + 1).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Mengekstrak informasi folder dari relativePath (mis. "Wisuda/Sesi 1/IMG_01.jpg").
 * @param {string} relativePath
 * @param {string} fileName
 */
export function extractFolderMeta(relativePath = '', fileName = '') {
  const cleanRel = String(relativePath || fileName || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = cleanRel.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return {
      relativePath: parts[0] || fileName,
      rootFolder: '',
      folderLabel: ''
    };
  }
  const dirParts = parts.slice(0, -1);
  return {
    relativePath: cleanRel,
    rootFolder: dirParts[0],
    folderLabel: dirParts.join(' / ')
  };
}

/**
 * Mengurutkan daftar file gambar secara natural berdasarkan relativePath / name.
 * @template T
 * @param {T[]} items
 * @returns {T[]}
 */
export function sortBatchEntries(items = []) {
  return [...items].sort((a, b) => {
    const pathA = a.relativePath || a.file?.webkitRelativePath || a.fileName || a.name || '';
    const pathB = b.relativePath || b.file?.webkitRelativePath || b.fileName || b.name || '';
    return pathA.localeCompare(pathB, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function readAllDirectoryEntries(dirReader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const readNext = () => {
      dirReader.readEntries((batch) => {
        if (!batch.length) {
          resolve(all);
        } else {
          all.push(...batch);
          readNext();
        }
      }, reject);
    };
    readNext();
  });
}

async function traverseEntry(entry, prefix = '') {
  if (!entry) return [];
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    if (!isSupportedImageFile(file)) return [];
    const relPath = prefix ? `${prefix}/${file.name}` : file.name;
    return [{ file, relativePath: relPath }];
  }
  if (entry.isDirectory) {
    const dirReader = entry.createReader();
    const children = await readAllDirectoryEntries(dirReader);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const nested = [];
    for (let i = 0; i < children.length; i += 1) {
      const childFiles = await traverseEntry(children[i], nextPrefix);
      nested.push(...childFiles);
    }
    return nested;
  }
  return [];
}

/**
 * Mengumpulkan seluruh file gambar dari event Drag & Drop (mendukung multi-file & folder bersarang).
 * @param {DataTransfer} dataTransfer
 * @returns {Promise<{ entries: Array<{ file: File, relativePath: string }>, hasFolder: boolean }>}
 */
export async function collectFilesFromDataTransfer(dataTransfer) {
  const items = dataTransfer?.items ? Array.from(dataTransfer.items) : [];
  const hasEntryApi = items.some((it) => typeof it.webkitGetAsEntry === 'function');

  if (hasEntryApi) {
    const collected = [];
    let hasFolder = false;
    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i].webkitGetAsEntry();
      if (!entry) continue;
      if (entry.isDirectory) hasFolder = true;
      const files = await traverseEntry(entry, '');
      collected.push(...files);
    }
    if (collected.length > 0) {
      return { entries: sortBatchEntries(collected), hasFolder };
    }
  }

  const rawFiles = dataTransfer?.files ? Array.from(dataTransfer.files) : [];
  const entries = rawFiles
    .filter(isSupportedImageFile)
    .map((file) => ({
      file,
      relativePath: file.webkitRelativePath || file.name
    }));
  const hasFolder = entries.some((e) => e.relativePath.includes('/'));
  return { entries: sortBatchEntries(entries), hasFolder };
}
