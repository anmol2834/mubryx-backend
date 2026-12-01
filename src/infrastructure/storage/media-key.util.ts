import { posix, join, resolve } from 'path';
import { existsSync } from 'fs';

export interface MediaKeyResolveOptions {
  s3Bucket?: string;
  s3Region?: string;
  s3Endpoint?: string;
  legacyBuckets?: string[];
  legacyWasabiEndpoint?: string;
  extraLocalRoots?: string[];
}

const DEFAULT_LEGACY_BUCKETS = ['mubryx-technician-private'];
const UPLOAD_PATH_MARKER_RE = /\/(?:api\/(?:v\d+\/)?)?(?:public\/)?uploads\/(.+)$/i;

export function isMockStorageRef(raw?: string | null): boolean {
  return typeof raw === 'string' && raw.trim().startsWith('mock://');
}

export function cleanObjectKey(rawKey: string): string {
  const withoutLeading = rawKey.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = posix.normalize(withoutLeading);
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
    throw new Error(`Invalid object key path traversal detected: "${rawKey}"`);
  }
  return normalized
    .replace(/^api\/v\d+\//i, '')
    .replace(/^public\//i, '')
    .replace(/^uploads\//i, '');
}

function safeDecodeRepeated(value: string): string {
  let curr = value;
  try {
    for (let i = 0; i < 3; i++) {
      const next = decodeURIComponent(curr);
      if (next === curr) break;
      curr = next;
    }
  } catch {
    // Keep partially decoded/raw path for traversal checks below
  }
  return curr;
}

export function isTrustedS3Hostname(
  hostname: string,
  opts?: MediaKeyResolveOptions,
): boolean {
  const host = hostname.toLowerCase();
  const bucket = opts?.s3Bucket?.toLowerCase();
  if (bucket) {
    if (host === `${bucket}.s3.amazonaws.com`) return true;
    if (opts?.s3Region && host === `${bucket}.s3.${opts.s3Region.toLowerCase()}.amazonaws.com`) {
      return true;
    }
    if (/^[a-z0-9.-]+\.s3\.[a-z0-9-]+\.amazonaws\.com$/i.test(host) && host.startsWith(`${bucket}.s3.`)) {
      return true;
    }
    if (/^s3\.[a-z0-9-]+\.amazonaws\.com$/i.test(host) || host === 's3.amazonaws.com') {
      return true;
    }
  }
  if (opts?.s3Endpoint) {
    try {
      const endpointHost = new URL(opts.s3Endpoint).hostname.toLowerCase();
      if (host === endpointHost || (bucket && host === `${bucket}.${endpointHost}`)) {
        return true;
      }
    } catch {}
  }
  return false;
}

export function isTrustedWasabiHostname(hostname: string): boolean {
  return /^(?:[a-z0-9-]+\.)*wasabisys\.com$/i.test(hostname);
}

/**
 * Extracts a canonical, case-preserving object key from any supported reference:
 * - Raw object key: `technicians/t1/documents/AADHAAR_1.png`
 * - Local/app upload path: `/uploads/...`, `/public/uploads/...`, `/api/v1/public/uploads/...`
 * - Presigned/legacy S3 URL: `https://<bucket>.s3.<region>.amazonaws.com/<key>?...` or path-style
 * - Legacy Wasabi URL: `https://s3.<region>.wasabisys.com/<bucket>/<key>`
 * - Legacy LAN/prod upload URL: `http://10.x.x.x:3000/public/uploads/<key>` or `https://api.mubryx.com/public/uploads/<key>`
 * - s3:// URI: `s3://<bucket>/<key>`
 *
 * Returns `null` for empty/null refs, `mock://` refs, or untrusted external third-party URLs
 * (such as Cloudinary or Google OAuth avatars).
 */
export function extractCanonicalKey(
  rawRef: string | null | undefined,
  opts?: MediaKeyResolveOptions,
): string | null {
  if (!rawRef || typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed || isMockStorageRef(trimmed)) return null;

  // s3://bucket/key
  if (trimmed.toLowerCase().startsWith('s3://')) {
    const rest = trimmed.slice(5);
    const slash = rest.indexOf('/');
    if (slash === -1) return null;
    const bucket = rest.slice(0, slash);
    const key = rest.slice(slash + 1);
    if (opts?.s3Bucket && bucket !== opts.s3Bucket && !(opts.legacyBuckets || DEFAULT_LEGACY_BUCKETS).includes(bucket)) {
      return null;
    }
    return cleanObjectKey(safeDecodeRepeated(key));
  }

  // Relative path (/uploads/..., /public/uploads/..., /api/v1/uploads/...) or raw object key
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    const withoutQuery = trimmed.split('?')[0].split('#')[0];
    const decoded = safeDecodeRepeated(withoutQuery).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (/(?:^|\/)\.\.(?:\/|$)/.test(decoded)) {
      throw new Error(`Invalid relative media path: "${rawRef}"`);
    }
    const normalized = posix.normalize(decoded);
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
      throw new Error(`Invalid relative media path: "${rawRef}"`);
    }
    const markerMatch = normalized.match(UPLOAD_PATH_MARKER_RE);
    if (markerMatch) {
      return cleanObjectKey(markerMatch[1]);
    }
    if (normalized.startsWith('/public/') || normalized.startsWith('public/')) {
      return null; // Bundled static asset under /public/images/ etc.
    }
    if (normalized.startsWith('/')) {
      return null;
    }
    return cleanObjectKey(normalized);
  }

  // HTTP / HTTPS URL
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const decodedPath = safeDecodeRepeated(parsed.pathname).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (/(?:^|\/)\.\.(?:\/|$)/.test(decodedPath)) {
    throw new Error(`Invalid URL media path: "${rawRef}"`);
  }
  const normalizedPath = posix.normalize(decodedPath);
  if (normalizedPath.includes('/../') || normalizedPath === '..') {
    throw new Error(`Invalid URL media path: "${rawRef}"`);
  }

  const buckets = new Set<string>([
    ...(opts?.legacyBuckets || DEFAULT_LEGACY_BUCKETS),
    ...(opts?.s3Bucket ? [opts.s3Bucket] : []),
  ]);

  // 1. Trusted S3 URL
  if (isTrustedS3Hostname(host, opts)) {
    const trimmedPath = normalizedPath.replace(/^\/+/, '');
    // Virtual-hosted style: <bucket>.s3.<region>.amazonaws.com/<key>
    if (opts?.s3Bucket && host.startsWith(`${opts.s3Bucket.toLowerCase()}.`)) {
      return cleanObjectKey(trimmedPath);
    }
    // Path-style: s3.<region>.amazonaws.com/<bucket>/<key>
    const parts = trimmedPath.split('/');
    if (parts.length > 1 && buckets.has(parts[0])) {
      return cleanObjectKey(parts.slice(1).join('/'));
    }
    return cleanObjectKey(trimmedPath);
  }

  // 2. Trusted Wasabi legacy URL
  if (isTrustedWasabiHostname(host)) {
    const trimmedPath = normalizedPath.replace(/^\/+/, '');
    const parts = trimmedPath.split('/');
    for (const b of buckets) {
      if (host.startsWith(`${b.toLowerCase()}.`)) {
        return cleanObjectKey(trimmedPath);
      }
      if (parts.length > 1 && parts[0] === b) {
        return cleanObjectKey(parts.slice(1).join('/'));
      }
    }
    // Generic wasabi path fallback: <bucket>/<key>
    if (parts.length > 1) {
      return cleanObjectKey(parts.slice(1).join('/'));
    }
    return cleanObjectKey(trimmedPath);
  }

  // 3. Trusted backend upload URL (/uploads/... or /public/uploads/... on LAN/prod/localhost backend)
  const uploadMatch = normalizedPath.match(UPLOAD_PATH_MARKER_RE);
  if (uploadMatch) {
    return cleanObjectKey(uploadMatch[1]);
  }

  // Anything else (Cloudinary, Google profile image, Unsplash, etc.) is third-party
  return null;
}

/**
 * Resolves a local file path safely inside configured upload root directories.
 */
export function resolveSafeLocalUploadPath(
  cleanKey: string,
  extraRoots: string[] = [],
): string | null {
  const safeRel = cleanObjectKey(cleanKey);
  const roots = [
    join(process.cwd(), 'public', 'uploads'),
    ...extraRoots.filter(Boolean),
  ];

  for (const root of roots) {
    const absRoot = resolve(root);
    const candidate = resolve(absRoot, safeRel);
    if (!candidate.startsWith(absRoot + '\\') && !candidate.startsWith(absRoot + '/')) {
      continue;
    }
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function isExplicitlyExternalUrl(
  rawRef: string | null | undefined,
  opts?: MediaKeyResolveOptions,
): boolean {
  if (!rawRef) return false;
  const trimmed = rawRef.trim();
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return false;
  return extractCanonicalKey(trimmed, opts) === null;
}

/**
 * Resolves a stored DB media reference (object key, legacy URL, mock://, or external URL)
 * into a client-usable signed URL or null (when empty or mock://).
 */
export async function resolveStoredMediaUrl(
  storageProvider: { getSignedUrl(key: string, expiresInSeconds?: number): Promise<string> } | null | undefined,
  rawRef: string | null | undefined,
  expiresInSeconds = 3600,
): Promise<string | null> {
  if (!rawRef || typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed || isMockStorageRef(trimmed)) return null;
  if (!storageProvider) return trimmed;
  try {
    const signed = await storageProvider.getSignedUrl(trimmed, expiresInSeconds);
    if (!signed || isMockStorageRef(signed)) return null;
    return signed;
  } catch {
    return null;
  }
}
