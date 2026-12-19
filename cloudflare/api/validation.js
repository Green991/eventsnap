import { invalidArgument, permissionDenied, unauthenticated } from './errors.js';

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

/** Request payloads must be plain objects with only the documented keys. */
export function assertPayload(data, allowedKeys) {
  if (data == null) data = {};
  if (typeof data !== 'object' || Array.isArray(data)) throw invalidArgument();
  for (const key of Object.keys(data)) {
    if (!allowedKeys.includes(key)) throw invalidArgument();
  }
  return data;
}

export function parseLimit(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw invalidArgument();
  }
  return value;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlToBytes(value) {
  const normalized = String(value).replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/**
 * Cursors are opaque to the client. Internally they carry the Firestore
 * document path of the last item of the previous page (for collectionGroup
 * queries the bare id is not unique, so the path is what startAfter needs).
 * A bare document id is also accepted for single-collection lists.
 */
export function encodeCursor(path) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ p: path })));
}

export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  if (typeof cursor !== 'string' || cursor.length > 512) throw invalidArgument();
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(cursor)));
    if (parsed && typeof parsed.p === 'string' && parsed.p.length <= 512) {
      return parsed.p;
    }
  } catch {
    // Not an encoded cursor: fall through to the bare-id form.
  }
  if (/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) return cursor;
  throw invalidArgument();
}

/** Prefix-search bounds for a `*Lower` field: [start, end). */
export function prefixBounds(rawQuery) {
  if (rawQuery === undefined || rawQuery === null || rawQuery === '') return null;
  if (typeof rawQuery !== 'string') throw invalidArgument();
  const query = rawQuery.trim().toLowerCase();
  if (!query) return null;
  if (query.length > 120) throw invalidArgument();
  return { query, start: query, end: `${query}\uf8ff` };
}

export function requiredId(value, { maxLength = 256 } = {}) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maxLength ||
    value.includes('/') ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw invalidArgument();
  }
  return value;
}

export function optionalText(value, { maxLength = 200 } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidArgument();
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw invalidArgument();
  return trimmed || null;
}

export function requiredEnum(value, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalidArgument();
  }
  return value;
}

export function optionalEnum(value, allowed) {
  if (value === undefined || value === null || value === '') return null;
  return requiredEnum(value, allowed);
}

export function requiredBoolean(value) {
  if (typeof value !== 'boolean') throw invalidArgument();
  return value;
}

export function requiredIntInRange(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalidArgument();
  }
  return value;
}

export function requiredNumberInRange(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalidArgument();
  }
  return value;
}

/**
 * The owner role is the `admin: true` custom claim, verified here on the
 * server for every admin endpoint. Firestore rules deliberately do NOT
 * grant the claim any direct data access.
 */
export function requireAdmin(auth) {
  if (!auth || typeof auth.uid !== 'string' || !auth.uid) throw unauthenticated();
  if (!auth.token || auth.token.admin !== true) throw permissionDenied();
  return { uid: auth.uid, email: auth.token.email || null };
}

export function requireAuth(auth) {
  if (!auth || typeof auth.uid !== 'string' || !auth.uid) throw unauthenticated();
  return {
    uid: auth.uid,
    email: (auth.token && auth.token.email) || null,
    emailVerified: Boolean(auth.token && auth.token.email_verified),
  };
}

const SECRET_KEY_PATTERN = /(code|secret|token|password|key|authorization|pepper)/i;

/** Audit details must never contain codes, secrets or tokens. */
export function sanitizeDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  const out = {};
  for (const [key, value] of Object.entries(details)) {
    if (SECRET_KEY_PATTERN.test(key)) continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = typeof value === 'string' ? value.slice(0, 200) : value;
    }
  }
  return out;
}
