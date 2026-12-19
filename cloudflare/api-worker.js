// EventSnap API Worker (free plan): invitation redemption, owner admin
// endpoints and scheduled retention/quota jobs. This replaces the retired
// Firebase Cloud Functions backend so the whole stack stays at zero cost:
// Firebase Spark (Auth + Firestore) + Cloudflare Workers/R2 free tiers +
// Vercel Hobby. No Blaze, no payment method anywhere.
//
// Configuration (see cloudflare/wrangler.api.toml and docs/backend.md):
// - R2 binding: EVENTSNAP_MEDIA_BUCKET (same bucket as the upload Worker)
// - Var: ALLOWED_ORIGINS (comma-separated exact HTTPS origins; no wildcard)
// - Var: FIREBASE_PROJECT_ID (e.g. eventsnap-fefcc)
// - Var: JOBS_DRY_RUN ('true' default; set 'false' to let cron mutate)
// - Secret: FIREBASE_SERVICE_ACCOUNT_JSON (whole service-account key JSON)
//   or the pair FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
// - Secret (optional): INVITATION_CODE_PEPPER
// - Optional rate-limit binding: API_RATE_LIMITER
//
// Endpoints: POST /api/<name> with a Firebase ID token in
// `Authorization: Bearer <token>` and a JSON payload. Names, payloads,
// results and error codes match the old callables contract.
// GET /health answers { ok: true } without auth or data.

import { BackendError, HTTP_STATUS_BY_CODE, resourceExhausted, unavailable } from './api/errors.js';
import {
  FirestoreRestClient,
  DOCUMENT_ID_FIELD,
  aggregateSum,
  increment,
  serverTimestamp,
  timestampFromMillis,
} from './api/firestore-rest.js';
import { createAccessTokenProvider, parseServiceAccount } from './api/google-auth.js';
import { createHandlers } from './api/handlers.js';
import { verifyFirebaseIdToken } from './api/id-token.js';
import { createIdentityClient } from './api/identity.js';
import { createJobs } from './api/jobs.js';

const MAX_JSON_BYTES = 16 * 1024;

export const ENDPOINTS = [
  'bootstrapAdmin',
  'redeemInvitation',
  'registerHost',
  'albumSetPin',
  'albumList',
  'adminGetSummary',
  'adminListUsers',
  'adminListEvents',
  'adminListMedia',
  'adminSetUserQuota',
  'adminSetUserSuspended',
  'adminSetEventStatus',
  'adminSetMediaStatus',
  'adminDeleteMedia',
  'adminCreateInvitation',
  'adminRevokeInvitation',
  'adminListInvitations',
  'adminListAudit',
];

export const RETENTION_CRON = '0 3 * * *';
export const QUOTA_CRON = '30 3 * * *';

// ---------------------------------------------------------------------------
// CORS: exact origins only, same policy as the R2 upload Worker.
// ---------------------------------------------------------------------------

export function parseAllowedOrigins(env) {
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
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function jsonResponse(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...(origin ? corsHeaders(origin) : {}),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function errorResponse(origin, error) {
  const code = error instanceof BackendError ? error.code : 'internal';
  const status = HTTP_STATUS_BY_CODE[code] || 500;
  const message = error instanceof BackendError
    ? error.message
    : 'No se pudo completar la acción.';
  return jsonResponse(origin, status, { error: { code, message } });
}

// ---------------------------------------------------------------------------
// Best-effort in-isolate rate limiting. Workers isolates are ephemeral and
// per-colo, so this only blunts bursts from one client; the optional
// API_RATE_LIMITER binding (when configured) is checked first. Invitation
// codes carry 160 bits of entropy, so online guessing is not the threat —
// this protects Firestore Spark read/write quotas from abuse loops.
// ---------------------------------------------------------------------------

const rateBuckets = new Map();

export function checkInMemoryRateLimit(key, { limit, windowMs, nowMs }) {
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= nowMs) {
    rateBuckets.set(key, { count: 1, resetAt: nowMs + windowMs });
    if (rateBuckets.size > 10000) {
      for (const [bucketKey, value] of rateBuckets) {
        if (value.resetAt <= nowMs) rateBuckets.delete(bucketKey);
      }
    }
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

async function checkRateLimit(env, request, endpoint, uid, nowMs) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.API_RATE_LIMITER?.limit) {
    const result = await env.API_RATE_LIMITER.limit({
      key: `${endpoint}:${uid || ip}`,
    });
    if (!result?.success) throw resourceExhausted();
    return;
  }
  const policy = ['redeemInvitation', 'registerHost', 'albumList'].includes(endpoint)
    ? { limit: 10, windowMs: 10 * 60 * 1000 }
    : { limit: 180, windowMs: 60 * 1000 };
  const allowed = checkInMemoryRateLimit(
    `${endpoint}:${uid || ip}`,
    { ...policy, nowMs }
  );
  if (!allowed) throw resourceExhausted();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function buildDeps(env, overrides = {}) {
  if (overrides.db && overrides.authAdmin) {
    return {
      db: overrides.db,
      authAdmin: overrides.authAdmin,
      r2Bucket: overrides.r2Bucket ?? env.EVENTSNAP_MEDIA_BUCKET ?? null,
      pepper: overrides.pepper ?? env.INVITATION_CODE_PEPPER ?? '',
      dryRun: overrides.dryRun ?? env.JOBS_DRY_RUN !== 'false',
      now: overrides.now,
      serverTimestamp: overrides.serverTimestamp || serverTimestamp,
      timestampFromMillis: overrides.timestampFromMillis || timestampFromMillis,
      aggregateSum: overrides.aggregateSum || aggregateSum,
      documentIdField: overrides.documentIdField || DOCUMENT_ID_FIELD,
      increment: overrides.increment || increment,
      randomBytes: overrides.randomBytes,
      logger: overrides.logger || console,
    };
  }
  const serviceAccount = parseServiceAccount(env);
  if (!serviceAccount) return null;
  const getAccessToken = createAccessTokenProvider(serviceAccount, {
    fetchImpl: overrides.fetchImpl,
    now: overrides.now,
  });
  return {
    db: new FirestoreRestClient({
      projectId: serviceAccount.projectId,
      getAccessToken,
      fetchImpl: overrides.fetchImpl,
    }),
    authAdmin: createIdentityClient({
      projectId: serviceAccount.projectId,
      getAccessToken,
      fetchImpl: overrides.fetchImpl,
      now: overrides.now,
    }),
    r2Bucket: env.EVENTSNAP_MEDIA_BUCKET || null,
    pepper: env.INVITATION_CODE_PEPPER || '',
    // Dry-run by default: cron jobs only mutate after the owner flips
    // JOBS_DRY_RUN to 'false' and has reviewed a dry-run log.
    dryRun: env.JOBS_DRY_RUN !== 'false',
    now: overrides.now,
    serverTimestamp,
    timestampFromMillis,
    aggregateSum,
    documentIdField: DOCUMENT_ID_FIELD,
    increment,
    logger: console,
  };
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > MAX_JSON_BYTES) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) return null;
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export async function handleRequest(request, env, overrides = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin') || '';

  if (url.pathname === '/health' && request.method === 'GET') {
    return jsonResponse(null, 200, { ok: true });
  }

  const allowedOrigins = parseAllowedOrigins(env);
  if (!origin || !allowedOrigins.has(origin)) {
    return jsonResponse(null, 403, {
      error: { code: 'permission-denied', message: 'Origen no permitido.' },
    });
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  const match = url.pathname.match(/^\/api\/([A-Za-z]+)$/);
  const endpoint = match ? match[1] : null;
  if (!endpoint || !ENDPOINTS.includes(endpoint)) {
    return jsonResponse(origin, 404, {
      error: { code: 'not-found', message: 'Recurso no encontrado.' },
    });
  }
  if (request.method !== 'POST') {
    return jsonResponse(origin, 405, {
      error: { code: 'invalid-argument', message: 'Método no permitido.' },
    });
  }

  const deps = buildDeps(env, overrides);
  const projectId = overrides.projectId
    || parseServiceAccount(env)?.projectId
    || env.FIREBASE_PROJECT_ID;
  if (!deps || !projectId) {
    // Backend not configured yet (no service-account secret): honest 503,
    // the panel shows its "backend unavailable" notice, no fake data.
    return errorResponse(origin, unavailable());
  }

  try {
    const authorization = request.headers.get('Authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    const verify = overrides.verifyIdToken
      || ((value) => verifyFirebaseIdToken(value, projectId, {
        fetchImpl: overrides.fetchImpl,
        now: overrides.now,
      }));
    const auth = token ? await verify(token) : null;
    if (!auth && endpoint !== 'albumList') {
      return jsonResponse(origin, 401, {
        error: { code: 'unauthenticated', message: 'Debes iniciar sesión.' },
      });
    }

    const nowMs = overrides.now ? overrides.now() : Date.now();
    await checkRateLimit(env, request, endpoint, auth?.uid || null, nowMs);

    const payload = await readJsonBody(request);
    if (payload === null) {
      return jsonResponse(origin, 400, {
        error: { code: 'invalid-argument', message: 'Solicitud no válida.' },
      });
    }

    if (endpoint === 'bootstrapAdmin') {
      // One-time owner bootstrap without local tooling: only works while
      // BOOTSTRAP_ADMIN_EMAIL is set on the Worker and the signed-in,
      // verified Google account matches it exactly. Remove the var after
      // first use; with it unset this endpoint always denies.
      const bootstrapEmail = String(env.BOOTSTRAP_ADMIN_EMAIL || '')
        .trim().toLowerCase();
      const tokenEmail = String(auth.token?.email || '').trim().toLowerCase();
      if (!bootstrapEmail || !tokenEmail || tokenEmail !== bootstrapEmail
          || auth.token?.email_verified !== true) {
        return jsonResponse(origin, 403, {
          error: {
            code: 'permission-denied',
            message: 'Esta cuenta no puede activar la administración.',
          },
        });
      }
      const existing = await deps.authAdmin.lookupUser({ uid: auth.uid });
      await deps.authAdmin.setCustomClaims(auth.uid, {
        ...(existing?.customClaims || {}),
        admin: true,
      });
      return jsonResponse(origin, 200, { ok: true, admin: true });
    }

    const handlers = createHandlers(deps);
    const result = await handlers[endpoint](payload, auth);
    return jsonResponse(origin, 200, result ?? {});
  } catch (error) {
    if (!(error instanceof BackendError)) {
      console.error('API request failed', {
        endpoint,
        errorCode: error && error.code ? String(error.code) : 'internal',
      });
    }
    return errorResponse(origin, error);
  }
}

export async function runScheduled(env, cron, overrides = {}) {
  const deps = buildDeps(env, overrides);
  if (!deps) {
    console.error('Scheduled job skipped: backend not configured');
    return { skipped: true };
  }
  const handlers = createHandlers(deps);
  const jobs = createJobs(deps, handlers);
  if (cron === RETENTION_CRON) return jobs.retentionCleanup();
  if (cron === QUOTA_CRON) return jobs.quotaReconcile();
  console.error('Unknown cron trigger', { cron });
  return { skipped: true };
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env, event.cron));
  },
};
