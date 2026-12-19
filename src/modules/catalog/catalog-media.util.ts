import { BadRequestException } from '@nestjs/common';

export type CatalogMediaScope = 'services' | 'categories' | 'subcategories';

export const MAX_CATALOG_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_CATALOG_IMAGE_DIMENSION = 4096;

export const ALLOWED_CATALOG_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export interface DetectedImageInfo {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  extension: 'jpg' | 'png' | 'webp';
  width: number;
  height: number;
}

const CATALOG_KEY_RE =
  /^catalog\/(services|categories|subcategories)\/([A-Za-z0-9_-]{1,80})\/([A-Za-z0-9._-]{1,120}\.(?:jpg|png|webp))$/;

/**
 * Validates that an object key strictly belongs to the public-safe catalogue namespace.
 * Never permits invoices, KYC documents, B2B media, or path traversal.
 */
export function isValidCatalogMediaKey(key: string | null | undefined): boolean {
  if (!key || typeof key !== 'string') return false;
  if (key.includes('..') || key.includes('\\') || key.startsWith('/')) return false;
  return CATALOG_KEY_RE.test(key);
}

export function buildCatalogMediaUrl(key: string): string {
  const cleanKey = key.replace(/^\/+/, '');
  const baseUrl = (process.env['APP_URL'] || '').trim().replace(/\/+$/, '');
  if (baseUrl) {
    return `${baseUrl}/api/v1/catalog-media/${cleanKey}`;
  }
  return `/api/v1/catalog-media/${cleanKey}`;
}

/**
 * Extracts PNG width/height from IHDR chunk.
 */
function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * Extracts JPEG width/height from SOF0/SOF1/SOF2 marker segments.
 */
function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) break;
    // Start of Frame markers (baseline, extended sequential, progressive, etc.)
    if (
      marker === 0xc0 ||
      marker === 0xc1 ||
      marker === 0xc2 ||
      marker === 0xc3 ||
      marker === 0xc5 ||
      marker === 0xc6 ||
      marker === 0xc7 ||
      marker === 0xc9 ||
      marker === 0xca ||
      marker === 0xcb ||
      marker === 0xcd ||
      marker === 0xce ||
      marker === 0xcf
    ) {
      if (offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

/**
 * Extracts WebP width/height from VP8, VP8L, or VP8X chunks.
 */
function parseWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  const chunkType = buf.toString('ascii', 12, 16);
  if (chunkType === 'VP8X') {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === 'VP8 ') {
    // Lossy bitstream: frame tag (3 bytes) + start code 0x9d 0x01 0x2a at offset 23..25
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Strictly validates an uploaded image buffer by magic bytes, declared MIME consistency,
 * byte size, and decoded header dimensions (JPEG, PNG, WebP only).
 */
export function inspectAndValidateCatalogImage(
  buffer: Buffer,
  declaredMimeType?: string,
): DetectedImageInfo {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new BadRequestException('Image file is empty.');
  }
  if (buffer.length > MAX_CATALOG_IMAGE_BYTES) {
    throw new BadRequestException(
      `Image exceeds the maximum allowed size of ${MAX_CATALOG_IMAGE_BYTES / (1024 * 1024)} MB.`,
    );
  }

  let detected: Omit<DetectedImageInfo, 'width' | 'height'> | null = null;
  let dims: { width: number; height: number } | null = null;

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    detected = { mimeType: 'image/jpeg', extension: 'jpg' };
    dims = parseJpegDimensions(buffer);
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  else if (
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
    detected = { mimeType: 'image/png', extension: 'png' };
    dims = parsePngDimensions(buffer);
  }
  // WebP: RIFF....WEBP
  else if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    detected = { mimeType: 'image/webp', extension: 'webp' };
    dims = parseWebpDimensions(buffer);
  }

  if (!detected) {
    throw new BadRequestException(
      'Unsupported image format. Only valid JPEG, PNG, and WebP images are allowed.',
    );
  }

  const cleanDeclared = (declaredMimeType || '').split(';')[0]?.trim().toLowerCase();
  if (cleanDeclared && cleanDeclared !== 'application/octet-stream') {
    const normalizedDeclared = cleanDeclared === 'image/jpg' ? 'image/jpeg' : cleanDeclared;
    if (!ALLOWED_CATALOG_IMAGE_MIMES.has(normalizedDeclared) || normalizedDeclared !== detected.mimeType) {
      throw new BadRequestException(
        `Declared MIME type "${cleanDeclared}" does not match actual image signature "${detected.mimeType}".`,
      );
    }
  }

  if (!dims || dims.width <= 0 || dims.height <= 0) {
    throw new BadRequestException('Uploaded image header is corrupted or unreadable.');
  }

  if (dims.width > MAX_CATALOG_IMAGE_DIMENSION || dims.height > MAX_CATALOG_IMAGE_DIMENSION) {
    throw new BadRequestException(
      `Image dimensions (${dims.width}×${dims.height}) exceed maximum allowed ${MAX_CATALOG_IMAGE_DIMENSION}×${MAX_CATALOG_IMAGE_DIMENSION}px.`,
    );
  }

  return {
    ...detected,
    width: dims.width,
    height: dims.height,
  };
}
