// EventSnap R2 upload/delete Worker.
//
// Required bindings/configuration:
// - R2 binding: EVENTSNAP_MEDIA_BUCKET
// - Secret: UPLOAD_SIGNING_SECRET (at least 32 characters)
// - Var: ALLOWED_ORIGINS (comma-separated exact HTTPS origins; no wildcard)
// - Var: PUBLIC_MEDIA_BASE_URL (HTTPS base URL for the R2 bucket/custom domain)
// - Var: FIREBASE_PROJECT_ID (used to verify events and Firebase ID tokens)
// Optional:
// - Rate Limit binding: UPLOAD_RATE_LIMITER

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const TOKEN_TTL_SECONDS = 5 * 60;
const MAX_JSON_BYTES = 4096;
const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

const MEDIA_TYPES = {
  photo: {
    'image/jpeg': 'jpg'
  },
  video: {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov'
  }
};

let jwksCache = { expiresAt: 0, keys: [] };

function parseAllowedOrigins(env) {
  return new Set(
    String(env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => {
        if (!origin || origin === '*') return false;
        try {
          const url = new URL(origin);
          return url.protocol === 'https:' && url.origin === origin;
        } catch {
          return false;
        }
      })
  );
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin'
  };
}

function jsonResponse(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function errorResponse(origin, status, message) {
  return jsonResponse(origin, status, { error: message });
}

function isConfigured(env) {
  return Boolean(
    env.EVENTSNAP_MEDIA_BUCKET
    && typeof env.UPLOAD_SIGNING_SECRET === 'string'
    && env.UPLOAD_SIGNING_SECRET.length >= 32
    && typeof env.FIREBASE_PROJECT_ID === 'string'
    && /^[a-z0-9-]+$/.test(env.FIREBASE_PROJECT_ID)
    && publicMediaBase(env)
  );
}

function publicMediaBase(env) {
  try {
    const url = new URL(String(env.PUBLIC_MEDIA_BASE_URL || ''));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return '';
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

async function readJson(request) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > MAX_JSON_BYTES) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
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

function encodeJsonBase64Url(value) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeJsonBase64Url(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signUploadToken(payload, secret) {
  const encoded = encodeJsonBase64Url(payload);
  const signature = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    new TextEncoder().encode(encoded)
  );
  return `${encoded}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function verifyUploadToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  let payload;
  let signature;
  try {
    payload = decodeJsonBase64Url(parts[0]);
    signature = base64UrlToBytes(parts[1]);
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    signature,
    new TextEncoder().encode(parts[0])
  );
  if (!valid || payload?.v !== 1) return null;
  if (!Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

function validEventId(eventId) {
  return typeof eventId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(eventId);
}

function validMediaPath(path, eventId) {
  return typeof path === 'string'
    && new RegExp(
      `^event_photos/${eventId}/[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|mp4|webm|mov)$`
    ).test(path);
}

function validDeletableMediaPath(path, eventId) {
  // Deletion is owner-authenticated, so legacy timestamp_random names are
  // accepted here even though new uploads must use timestamp-UUID names.
  return validMediaPath(path, eventId)
    || (typeof path === 'string'
      && new RegExp(
        `^event_photos/${eventId}/[0-9]{13}_[0-9]{1,10}\\.(jpg|jpeg|png|webp|mp4|webm|mov)$`
      ).test(path));
}

async function getFirestoreEvent(env, eventId) {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}`
    + `/databases/(default)/documents/events/${encodeURIComponent(eventId)}`;
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    cf: { cacheTtl: 0, cacheEverything: false }
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Firestore lookup failed');
  const document = await response.json();
  return document?.fields || null;
}

function stringField(fields, name) {
  return fields?.[name]?.stringValue || '';
}

function eventAcceptsUploads(fields) {
  // Phase 1 lifecycle: legacy events without status are active; closed or
  // archived events must not receive new guest media. Phase 2: the backend
  // mirrors host suspension onto each event as owner_suspended (the users
  // collection is private, so the Worker cannot read it directly).
  if (fields?.owner_suspended?.booleanValue === true) return false;
  const status = stringField(fields, 'status');
  return status === '' || status === 'active';
}

async function checkRateLimit(env, request, eventId) {
  if (!env.UPLOAD_RATE_LIMITER?.limit) return true;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const result = await env.UPLOAD_RATE_LIMITER.limit({ key: `${ip}:${eventId}` });
  return Boolean(result?.success);
}

async function handleSignUpload(request, env, origin) {
  const body = await readJson(request);
  if (!body) return errorResponse(origin, 400, 'Solicitud no válida.');

  const { eventId, mediaType, sizeBytes } = body;
  const contentType = String(body.contentType || '').toLowerCase().split(';')[0].trim();
  const extension = MEDIA_TYPES[mediaType]?.[contentType];

  if (!validEventId(eventId) || !extension
    || !Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    return errorResponse(origin, 400, 'Solicitud no válida.');
  }

  if (!(await checkRateLimit(env, request, eventId))) {
    return errorResponse(origin, 429, 'Demasiadas subidas. Espera un momento e inténtalo de nuevo.');
  }

  const eventFields = await getFirestoreEvent(env, eventId);
  if (!eventFields) return errorResponse(origin, 404, 'Evento no encontrado.');

  if (!eventAcceptsUploads(eventFields)) {
    return errorResponse(origin, 409, 'Este evento ya no acepta fotos.');
  }

  const provider = stringField(eventFields, 'media_provider');
  if (mediaType === 'photo' && provider !== 'r2') {
    return errorResponse(origin, 409, 'Este evento no usa R2 para fotos.');
  }

  const path = `event_photos/${eventId}/${Date.now()}-${crypto.randomUUID()}.${extension}`;
  const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const token = await signUploadToken({
    v: 1,
    path,
    eventId,
    mediaType,
    contentType,
    sizeBytes,
    origin,
    exp: expiresAt,
    jti: crypto.randomUUID()
  }, env.UPLOAD_SIGNING_SECRET);

  const requestUrl = new URL(request.url);
  return jsonResponse(origin, 200, {
    method: 'PUT',
    uploadUrl: `${requestUrl.origin}/upload?token=${encodeURIComponent(token)}`,
    publicUrl: `${publicMediaBase(env)}/${path}`,
    path,
    expiresAt
  });
}

function hasExpectedMagicBytes(bytes, contentType) {
  if (contentType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (contentType === 'video/webm') {
    return bytes.length >= 4
      && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  if (contentType === 'video/mp4' || contentType === 'video/quicktime') {
    return bytes.length >= 12
      && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
  }
  return false;
}

async function handleUpload(request, env, origin) {
  const url = new URL(request.url);
  const payload = await verifyUploadToken(url.searchParams.get('token'), env.UPLOAD_SIGNING_SECRET);
  if (!payload || payload.origin !== origin || !validEventId(payload.eventId)
    || !validMediaPath(payload.path, payload.eventId)) {
    return errorResponse(origin, 403, 'Enlace de subida no válido o caducado.');
  }

  const contentType = String(request.headers.get('Content-Type') || '')
    .toLowerCase().split(';')[0].trim();
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentType !== payload.contentType || contentLength !== payload.sizeBytes) {
    return errorResponse(origin, 400, 'El archivo no coincide con la subida autorizada.');
  }

  // Re-check lifecycle at upload time: a token issued while the event was
  // active must not outlive the host closing or archiving it.
  const eventFields = await getFirestoreEvent(env, payload.eventId);
  if (!eventFields || !eventAcceptsUploads(eventFields)) {
    return errorResponse(origin, 409, 'Este evento ya no acepta fotos.');
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength !== payload.sizeBytes || !hasExpectedMagicBytes(bytes, contentType)) {
    return errorResponse(origin, 400, 'El archivo no es válido.');
  }

  const existing = await env.EVENTSNAP_MEDIA_BUCKET.head(payload.path);
  if (existing) return errorResponse(origin, 409, 'Este archivo ya existe.');

  await env.EVENTSNAP_MEDIA_BUCKET.put(payload.path, bytes, {
    httpMetadata: {
      contentType,
      cacheControl: 'private, max-age=0, no-store',
      contentDisposition: 'inline'
    },
    customMetadata: {
      eventId: payload.eventId,
      mediaType: payload.mediaType,
      uploadedAt: new Date().toISOString()
    }
  });

  return jsonResponse(origin, 201, { ok: true, path: payload.path });
}

async function getFirebaseJwks(forceRefresh = false) {
  if (!forceRefresh && jwksCache.keys.length && jwksCache.expiresAt > Date.now()) {
    return jwksCache.keys;
  }
  const response = await fetch(FIREBASE_JWKS_URL, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('JWKS lookup failed');
  const body = await response.json();
  const cacheControl = response.headers.get('Cache-Control') || '';
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/)?.[1] || 3600);
  jwksCache = {
    keys: Array.isArray(body.keys) ? body.keys : [],
    expiresAt: Date.now() + Math.min(maxAge, 86400) * 1000
  };
  return jwksCache.keys;
}

async function verifyFirebaseIdToken(token, projectId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;

  let header;
  let payload;
  let signature;
  try {
    header = decodeJsonBase64Url(parts[0]);
    payload = decodeJsonBase64Url(parts[1]);
    signature = base64UrlToBytes(parts[2]);
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object'
    || header.alg !== 'RS256' || typeof header.kid !== 'string'
    || payload.aud !== projectId
    || payload.iss !== `https://securetoken.google.com/${projectId}`
    || typeof payload.sub !== 'string' || !payload.sub
    || !Number.isInteger(payload.exp) || payload.exp <= now
    || !Number.isInteger(payload.iat) || payload.iat > now + 300) {
    return null;
  }

  let jwk = (await getFirebaseJwks()).find((key) => key.kid === header.kid);
  if (!jwk) {
    // Google rotates signing keys; refresh once on an unknown kid.
    jwk = (await getFirebaseJwks(true)).find((key) => key.kid === header.kid);
  }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signature,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  return valid ? payload : null;
}

async function handleDeleteObject(request, env, origin) {
  const authorization = request.headers.get('Authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
  if (!identity) return errorResponse(origin, 401, 'Autenticación requerida.');

  const body = await readJson(request);
  if (!body || !validEventId(body.eventId) || !validDeletableMediaPath(body.path, body.eventId)) {
    return errorResponse(origin, 400, 'Solicitud no válida.');
  }

  const eventFields = await getFirestoreEvent(env, body.eventId);
  if (!eventFields || stringField(eventFields, 'owner_uid') !== identity.sub) {
    return errorResponse(origin, 403, 'No tienes permiso para borrar este archivo.');
  }

  await env.EVENTSNAP_MEDIA_BUCKET.delete(body.path);
  return jsonResponse(origin, 200, { ok: true });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = parseAllowedOrigins(env);

    if (!origin || !allowedOrigins.has(origin)) {
      return new Response(JSON.stringify({ error: 'Origen no permitido.' }), {
        status: 403,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          Vary: 'Origin'
        }
      });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (!isConfigured(env)) {
      return errorResponse(origin, 503, 'Servicio de subida no disponible.');
    }

    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/sign-upload' && request.method === 'POST') {
        return await handleSignUpload(request, env, origin);
      }
      if (pathname === '/upload' && request.method === 'PUT') {
        return await handleUpload(request, env, origin);
      }
      if (pathname === '/delete-object' && request.method === 'POST') {
        return await handleDeleteObject(request, env, origin);
      }
      if (['/sign-upload', '/upload', '/delete-object'].includes(pathname)) {
        return errorResponse(origin, 405, 'Método no permitido.');
      }
      return errorResponse(origin, 404, 'No encontrado.');
    } catch (error) {
      console.error('Worker request failed', error?.name || 'Error');
      return errorResponse(origin, 500, 'No se pudo completar la operación.');
    }
  }
};
