import { base64UrlToBytes, decodeJsonBase64Url } from './google-auth.js';

/**
 * Firebase ID token verification in the Worker (same checks the R2 upload
 * Worker already performs): RS256 signature against Google's JWKS plus
 * aud/iss/exp/iat/sub. Custom claims (admin) ride inside the signed
 * payload, so the claim check in handlers is trustworthy.
 */

const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let jwksCache = { expiresAt: 0, keys: [] };

async function getFirebaseJwks(fetchImpl, forceRefresh = false) {
  if (!forceRefresh && jwksCache.keys.length && jwksCache.expiresAt > Date.now()) {
    return jwksCache.keys;
  }
  const response = await fetchImpl(FIREBASE_JWKS_URL, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error('JWKS lookup failed');
  const body = await response.json();
  const cacheControl = response.headers.get('Cache-Control') || '';
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/)?.[1] || 3600);
  jwksCache = {
    keys: Array.isArray(body.keys) ? body.keys : [],
    expiresAt: Date.now() + Math.min(maxAge, 86400) * 1000,
  };
  return jwksCache.keys;
}

/**
 * Returns { uid, token } for a valid token, or null for anything else
 * (malformed, wrong audience/issuer, expired, bad signature). Callers map
 * null to a generic 401; no detail leaks about which check failed.
 */
export async function verifyFirebaseIdToken(token, projectId, {
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
} = {}) {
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

  const nowSeconds = Math.floor(now() / 1000);
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object'
      || header.alg !== 'RS256' || typeof header.kid !== 'string'
      || payload.aud !== projectId
      || payload.iss !== `https://securetoken.google.com/${projectId}`
      || typeof payload.sub !== 'string' || !payload.sub
      || !Number.isInteger(payload.exp) || payload.exp <= nowSeconds
      || !Number.isInteger(payload.iat) || payload.iat > nowSeconds + 300
      || (payload.auth_time !== undefined
        && (!Number.isInteger(payload.auth_time)
          || payload.auth_time > nowSeconds + 300))) {
    return null;
  }

  let jwk = (await getFirebaseJwks(fetchImpl)).find((key) => key.kid === header.kid);
  if (!jwk) {
    // Google rotates signing keys; refresh once on an unknown kid.
    jwk = (await getFirebaseJwks(fetchImpl, true)).find((key) => key.kid === header.kid);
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
  return valid ? { uid: payload.sub, token: payload } : null;
}

/** Test hook: forget cached JWKS between cases. */
export function clearJwksCache() {
  jwksCache = { expiresAt: 0, keys: [] };
}
