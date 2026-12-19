/**
 * Google service-account OAuth for the API Worker, WebCrypto only.
 *
 * The Worker holds ONE secret: FIREBASE_SERVICE_ACCOUNT_JSON (the whole
 * service-account key JSON) or the pair FIREBASE_CLIENT_EMAIL +
 * FIREBASE_PRIVATE_KEY. It signs a short-lived RS256 JWT and exchanges it
 * for an access token scoped to Firestore data access + Identity Toolkit
 * user management. Nothing here needs a paid plan: service accounts and
 * keys are free on Firebase Spark / Google Cloud (see docs/backend.md for
 * least-privilege roles and rotation).
 *
 * Access tokens are cached in the isolate until shortly before expiry.
 */

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/identitytoolkit',
].join(' ');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function base64UrlToBytes(value) {
  const normalized = String(value).replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeJsonBase64Url(value) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export function decodeJsonBase64Url(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
}

/**
 * Parses the service-account configuration from Worker env. Returns
 * { clientEmail, privateKeyPem, projectId } or null when not configured
 * (the API then answers 503 unavailable instead of failing obscurely).
 */
export function parseServiceAccount(env = {}) {
  let clientEmail = '';
  let privateKeyPem = '';
  let projectId = '';
  if (typeof env.FIREBASE_SERVICE_ACCOUNT_JSON === 'string'
      && env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()) {
    try {
      const parsed = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      clientEmail = String(parsed.client_email || '');
      privateKeyPem = String(parsed.private_key || '');
      projectId = String(parsed.project_id || '');
    } catch {
      return null;
    }
  }
  if (!clientEmail && typeof env.FIREBASE_CLIENT_EMAIL === 'string') {
    clientEmail = env.FIREBASE_CLIENT_EMAIL.trim();
  }
  if (!privateKeyPem && typeof env.FIREBASE_PRIVATE_KEY === 'string') {
    // Secrets pasted through dashboards often carry literal \n sequences.
    privateKeyPem = env.FIREBASE_PRIVATE_KEY.replaceAll('\\n', '\n');
  }
  if (typeof env.FIREBASE_PROJECT_ID === 'string' && env.FIREBASE_PROJECT_ID.trim()) {
    const configured = env.FIREBASE_PROJECT_ID.trim();
    if (projectId && projectId !== configured) return null;
    projectId = configured;
  }
  if (!clientEmail.includes('@') || !privateKeyPem.includes('PRIVATE KEY')) {
    return null;
  }
  if (!/^[a-z0-9-]+$/.test(projectId)) return null;
  return { clientEmail, privateKeyPem, projectId };
}

function pemToDer(pem) {
  const base64 = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function importPrivateKey(pem) {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToDer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

/** Builds the signed JWT assertion for the OAuth token exchange. */
export async function buildServiceAccountJwt(serviceAccount, nowMs = Date.now()) {
  const issuedAt = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: serviceAccount.clientEmail,
    scope: GOOGLE_SCOPES,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  };
  const signingInput = `${encodeJsonBase64Url(header)}.${encodeJsonBase64Url(claims)}`;
  const key = await importPrivateKey(serviceAccount.privateKeyPem);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

const tokenCache = new Map();

/**
 * Returns a function that resolves a cached Google access token.
 * `fetchImpl`/`now` are injectable for tests (no real network in tests).
 */
export function createAccessTokenProvider(serviceAccount, {
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
} = {}) {
  const cacheKey = serviceAccount.clientEmail;
  return async function getAccessToken() {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now() + 60_000) return cached.token;
    const assertion = await buildServiceAccountJwt(serviceAccount, now());
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    if (!response.ok) {
      const error = new Error('Google token exchange failed');
      error.code = 'unavailable';
      throw error;
    }
    const body = await response.json();
    if (!body || typeof body.access_token !== 'string' || !body.access_token) {
      const error = new Error('Google token exchange failed');
      error.code = 'unavailable';
      throw error;
    }
    const expiresIn = Number(body.expires_in) || 3600;
    tokenCache.set(cacheKey, {
      token: body.access_token,
      expiresAt: now() + expiresIn * 1000,
    });
    return body.access_token;
  };
}

/** Test hook: forget cached access tokens between cases. */
export function clearAccessTokenCache() {
  tokenCache.clear();
}
