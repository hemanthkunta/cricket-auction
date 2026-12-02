import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { DomainError } from './db.js';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB for browser canvas uploads
const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB for remote photo links
const MAX_ZIP_BYTES = 150 * 1024 * 1024; // 150 MB compressed ZIP upload cap
const MAX_ZIP_ENTRIES = 1500;
const MAX_ZIP_DECOMPRESSED_BYTES = 60 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10000;

export function detectImageExtension(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function saveImageBuffer(uploadsDir, buffer, maxBytes = MAX_IMAGE_BYTES) {
  if (!buffer.length || buffer.length > maxBytes) {
    throw new DomainError(
      `Photo must be smaller than ${Math.round(maxBytes / (1024 * 1024))} MB.`
    );
  }
  const ext = detectImageExtension(buffer);
  if (!ext) {
    throw new DomainError('Image content must be valid JPEG, PNG, or WebP.');
  }
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filename = `${randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), buffer);
  return `/uploads/${filename}`;
}

/**
 * Validates and persists a base64 image data URL into uploadsDir.
 * @param {string} uploadsDir
 * @param {string} dataUrl
 * @returns {string} Public relative URL such as /uploads/<uuid>.jpg
 */
export function savePhotoDataUrl(uploadsDir, dataUrl) {
  if (!dataUrl) return '';
  if (typeof dataUrl !== 'string') {
    throw new DomainError('Invalid photo format.');
  }

  const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new DomainError('Photo must be a valid JPEG, PNG, or WebP image.');
  }

  const base64 = match[2].replace(/\s+/g, '');
  const buffer = Buffer.from(base64, 'base64');
  return saveImageBuffer(uploadsDir, buffer);
}

function isPrivateIpAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIpAddress(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function assertAllowedImageUrl(rawUrl, allowLocalhost = false) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DomainError('Invalid image URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DomainError('Image URL must start with http:// or https://.');
  }

  if (allowLocalhost) return parsed;

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) {
    throw new DomainError('Local/private image URLs are not allowed.');
  }
  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new DomainError('Private IP image URLs are not allowed.');
    }
    return parsed;
  }

  const resolved = await dns.lookup(host, { all: true });
  if (!resolved.length || resolved.some((entry) => isPrivateIpAddress(entry.address))) {
    throw new DomainError('Image URL resolves to a restricted address.');
  }
  return parsed;
}

export function normalizeRemoteImageUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  // Convert Google Drive share links into direct download links
  const driveFileMatch = trimmed.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/i);
  if (driveFileMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveFileMatch[1]}`;
  }
  const driveOpenMatch = trimmed.match(/drive\.google\.com\/(?:open|uc)\?(?:[^#]*&)?id=([A-Za-z0-9_-]+)/i);
  if (driveOpenMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveOpenMatch[1]}`;
  }

  // Convert Dropbox view links to direct download
  if (/dropbox\.com/i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      u.searchParams.set('dl', '1');
      return u.toString();
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

/**
 * Downloads an image from an HTTP(S) URL or data URL and persists it into uploadsDir.
 * @param {string} uploadsDir
 * @param {string} rawUrl
 * @param {{ allowLocalhost?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function savePhotoFromUrl(uploadsDir, rawUrl, options = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/')) {
    return savePhotoDataUrl(uploadsDir, trimmed);
  }

  let currentUrl = normalizeRemoteImageUrl(trimmed);
  const allowLocalhost = Boolean(options.allowLocalhost);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : FETCH_TIMEOUT_MS;
  const headers = {
    Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
    'User-Agent': 'PPL-Auction-Importer/1.0',
  };

  let res = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertAllowedImageUrl(currentUrl, allowLocalhost);
    res = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new DomainError(`Image link redirected without target (HTTP ${res.status}).`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (/accounts\.google\.com/i.test(nextUrl)) {
        throw new DomainError(
          'Google Drive photo is private. Set sharing to "Anyone with the link" or upload photos via ZIP.'
        );
      }
      currentUrl = normalizeRemoteImageUrl(nextUrl);
      if (hop === MAX_REDIRECTS) {
        throw new DomainError('Image link exceeded maximum redirects.');
      }
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    const isDrive = /drive\.google\.com|googleusercontent\.com/i.test(currentUrl);
    throw new DomainError(
      isDrive
        ? `Google Drive returned HTTP ${res?.status ?? 'error'} (check sharing permissions or upload ZIP).`
        : `Image link returned HTTP ${res?.status ?? 'error'}.`
    );
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    const isDrive = /drive\.google\.com|googleusercontent\.com/i.test(currentUrl);
    throw new DomainError(
      isDrive
        ? 'Google Drive returned a login/preview page instead of an image. Share as "Anyone with the link" or upload ZIP.'
        : 'Remote link returned an HTML page instead of an image file.'
    );
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new DomainError('Remote image exceeds 5 MB limit.');
  }

  // Stream with strict byte cap in case content-length header is absent or underestimated.
  const chunks = [];
  let totalBytes = 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_REMOTE_IMAGE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new DomainError('Remote image exceeds 5 MB limit.');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    totalBytes = buf.length;
    chunks.push(buf);
  }

  const buffer = Buffer.concat(chunks, totalBytes);
  return saveImageBuffer(uploadsDir, buffer, MAX_REMOTE_IMAGE_BYTES);
}

function normalizePhotoNameKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_.-]+/g, '');
}

/**
 * Extracts validated JPEG/PNG/WebP images from a ZIP buffer and matches each image
 * to registered players by Player ID (e.g. PPL001.jpg / 1.png) or unique player name.
 */
export function extractAndMatchZipPhotos(uploadsDir, zipBuffer, players = [], options = {}) {
  if (!Buffer.isBuffer(zipBuffer) || !zipBuffer.length) {
    throw new DomainError('Please upload a valid .zip archive containing player photos.');
  }
  const maxZipBytes = Number(options.maxZipBytes) > 0 ? Number(options.maxZipBytes) : MAX_ZIP_BYTES;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : MAX_ZIP_ENTRIES;
  const maxTotalBytes =
    Number(options.maxTotalDecompressedBytes) > 0
      ? Number(options.maxTotalDecompressedBytes)
      : MAX_ZIP_DECOMPRESSED_BYTES;

  if (zipBuffer.length > maxZipBytes) {
    throw new DomainError(`ZIP archive exceeds ${Math.round(maxZipBytes / (1024 * 1024))} MB limit.`);
  }

  let zip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch {
    throw new DomainError('Could not read ZIP file. Ensure it is a valid .zip archive.');
  }

  const entries = zip.getEntries();
  if (entries.length > maxEntries) {
    throw new DomainError(`ZIP archive contains too many entries (max ${maxEntries}).`);
  }

  const byPlayerNo = new Map();
  const byNameMatches = new Map();
  for (const p of players) {
    if (p.playerNo) byPlayerNo.set(Number(p.playerNo), p);
    const nameKey = normalizePhotoNameKey(p.name);
    if (nameKey) {
      const list = byNameMatches.get(nameKey) || [];
      list.push(p);
      byNameMatches.set(nameKey, list);
    }
  }

  const matched = [];
  const unmatched = [];
  let totalDecompressed = 0;

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rawName = String(entry.entryName || '');
    if (
      rawName.startsWith('__MACOSX/') ||
      path.posix.basename(rawName).startsWith('._') ||
      path.posix.basename(rawName).startsWith('.')
    ) {
      continue;
    }

    const baseName = path.posix.basename(rawName.replace(/\\/g, '/'));
    const ext = path.extname(baseName).toLowerCase();
    if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
      unmatched.push({ fileName: baseName, reason: 'Unsupported file type (use JPG, PNG, or WebP).' });
      continue;
    }

    const declaredSize = Number(entry.header?.size || 0);
    if (declaredSize > MAX_REMOTE_IMAGE_BYTES) {
      unmatched.push({ fileName: baseName, reason: 'Image exceeds 5 MB per-file limit.' });
      continue;
    }

    let fileBuf;
    try {
      fileBuf = entry.getData();
    } catch {
      unmatched.push({ fileName: baseName, reason: 'Could not extract entry from ZIP.' });
      continue;
    }

    totalDecompressed += fileBuf.length;
    if (totalDecompressed > maxTotalBytes) {
      throw new DomainError('ZIP decompressed payload exceeds 60 MB safety limit.');
    }

    if (!fileBuf.length || fileBuf.length > MAX_REMOTE_IMAGE_BYTES) {
      unmatched.push({ fileName: baseName, reason: 'Empty file or exceeds 5 MB limit.' });
      continue;
    }

    const detectedExt = detectImageExtension(fileBuf);
    if (!detectedExt) {
      unmatched.push({ fileName: baseName, reason: 'Corrupt or non-image file content.' });
      continue;
    }

    const stem = baseName.slice(0, baseName.length - ext.length).trim();
    let targetPlayer = null;
    const codeMatch = stem.match(/^(?:ppl\s*-?|#)?(\d{1,6})$/i);
    if (codeMatch) {
      targetPlayer = byPlayerNo.get(Number(codeMatch[1])) || null;
    }

    if (!targetPlayer) {
      const nameCandidates = byNameMatches.get(normalizePhotoNameKey(stem)) || [];
      if (nameCandidates.length === 1) {
        targetPlayer = nameCandidates[0];
      } else if (nameCandidates.length > 1) {
        unmatched.push({
          fileName: baseName,
          reason: `Ambiguous player name "${stem}" (${nameCandidates.length} matching players). Rename file to Player ID (e.g. PPL001${ext}).`,
        });
        continue;
      }
    }

    if (!targetPlayer) {
      unmatched.push({
        fileName: baseName,
        reason: `No registered player found matching "${stem}" (use Player ID like PPL001 or exact Player Name).`,
      });
      continue;
    }

    const photoUrl = saveImageBuffer(uploadsDir, fileBuf, MAX_REMOTE_IMAGE_BYTES);
    matched.push({
      playerId: targetPlayer.id,
      playerNo: targetPlayer.playerNo,
      playerCode: targetPlayer.playerCode || '',
      name: targetPlayer.name,
      fileName: baseName,
      photoUrl,
    });
  }

  return { matched, unmatched };
}

/**
 * Safely deletes a previously uploaded image file inside uploadsDir.
 * @param {string} uploadsDir
 * @param {string} photoUrl
 */
export function deleteUploadFile(uploadsDir, photoUrl) {
  if (!photoUrl || typeof photoUrl !== 'string' || !photoUrl.startsWith('/uploads/')) return;
  const filename = path.basename(photoUrl);
  const resolvedDir = path.resolve(uploadsDir);
  const target = path.resolve(resolvedDir, filename);
  if (!target.startsWith(`${resolvedDir}${path.sep}`)) return;
  try {
    fs.unlinkSync(target);
  } catch {
    // Ignore missing file errors.
  }
}
