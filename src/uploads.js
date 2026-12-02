import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DomainError } from './db.js';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB for browser canvas uploads
const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB for remote photo links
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

  const normalizedUrl = normalizeRemoteImageUrl(trimmed);
  await assertAllowedImageUrl(normalizedUrl, Boolean(options.allowLocalhost));
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : FETCH_TIMEOUT_MS;

  const res = await fetch(normalizedUrl, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
      'User-Agent': 'PPL-Auction-Importer/1.0',
    },
  });

  if (!res.ok) {
    throw new DomainError(`Image link returned HTTP ${res.status}.`);
  }

  if (res.url) {
    if (/accounts\.google\.com/i.test(res.url)) {
      throw new DomainError(
        'Google Drive photo is private. Share the Drive folder as "Anyone with the link".'
      );
    }
    await assertAllowedImageUrl(res.url, Boolean(options.allowLocalhost));
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new DomainError('Remote image exceeds 5 MB limit.');
  }

  const arrayBuffer = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  return saveImageBuffer(uploadsDir, buffer, MAX_REMOTE_IMAGE_BYTES);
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
