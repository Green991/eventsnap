import assert from 'node:assert/strict';
import test from 'node:test';

import { handleRequest, runScheduled } from '../cloudflare/api-worker.js';
import { DOCUMENT_ID, FakeFirestore } from './helpers/fake-firestore.mjs';

const ORIGIN = 'https://eventsnap-app-firebase.vercel.app';
const NOW = Date.parse('2026-12-19T12:00:00Z');

function makeEnv(overrides = {}) {
  return {
    ALLOWED_ORIGINS: ORIGIN,
    FIREBASE_PROJECT_ID: 'eventsnap-fefcc',
    JOBS_DRY_RUN: 'true',
    ...overrides,
  };
}

function makeOverrides(db, authByToken) {
  return {
    db,
    authAdmin: {
      async updateUser() {},
      async revokeRefreshTokens() {},
    },
    r2Bucket: { async delete() {} },
    projectId: 'eventsnap-fefcc',
    verifyIdToken: async (token) => authByToken[token] || null,
    now: () => NOW,
    serverTimestamp: () => new Date(NOW),
    timestampFromMillis: (ms) => new Date(ms),
    aggregateSum: (field) => ({ field }),
    documentIdField: DOCUMENT_ID,
    increment: (n) => ({ __increment: n }),
    logger: { info() {}, error() {} },
  };
}

function apiRequest(path, { token = null, body = {}, origin = ORIGIN, method = 'POST' } = {}) {
  return new Request(`https://eventsnap-api.eventsnap-contacto.workers.dev${path}`, {
    method,
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

test('health is public; CORS is exact-origin only', async () => {
  const health = await handleRequest(
    new Request('https://eventsnap-api.eventsnap-contacto.workers.dev/health'),
    makeEnv()
  );
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const denied = await handleRequest(
    apiRequest('/api/adminGetSummary', { origin: 'https://evil.example' }),
    makeEnv()
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);

  const preflight = await handleRequest(
    apiRequest('/api/adminGetSummary', { method: 'OPTIONS' }),
    makeEnv()
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('unconfigured backend answers honest 503, unknown routes 404', async () => {
  const response = await handleRequest(
    apiRequest('/api/adminGetSummary', { token: 'whatever' }),
    makeEnv()
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'unavailable');

  const missing = await handleRequest(apiRequest('/api/nope'), makeEnv());
  assert.equal(missing.status, 404);
});

test('auth, admin claim and error envelope over HTTP', async () => {
  const db = new FakeFirestore({
    'users/host1': { email: 'ana@example.com', createdAt: new Date(NOW) },
  });
  const overrides = makeOverrides(db, {
    'admin-token': { uid: 'owner1', token: { admin: true, email: 'owner@example.com' } },
    'host-token': { uid: 'host1', token: { email: 'ana@example.com' } },
  });

  const anonymous = await handleRequest(apiRequest('/api/adminGetSummary'), makeEnv(), overrides);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const denied = await handleRequest(
    apiRequest('/api/adminGetSummary', { token: 'host-token' }),
    makeEnv(),
    overrides
  );
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'permission-denied');

  const summary = await handleRequest(
    apiRequest('/api/adminGetSummary', { token: 'admin-token' }),
    makeEnv(),
    overrides
  );
  assert.equal(summary.status, 200);
  assert.equal((await summary.json()).users, 1);

  const invalid = await handleRequest(
    apiRequest('/api/adminListUsers', { token: 'admin-token', body: { limit: 0 } }),
    makeEnv(),
    overrides
  );
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'invalid-argument');
});

test('redeemInvitation over HTTP and in-memory rate limit', async () => {
  const db = new FakeFirestore();
  const overrides = makeOverrides(db, {
    'host-token': { uid: 'host9', token: { email: 'nuevo@example.com' } },
  });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await handleRequest(
      apiRequest('/api/redeemInvitation', {
        token: 'host-token',
        body: { code: 'ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456-789A' },
      }),
      makeEnv(),
      overrides
    );
    assert.equal(response.status, 409);
    assert.equal(
      (await response.json()).error.message,
      'Código de invitación no válido.'
    );
  }
  const limited = await handleRequest(
    apiRequest('/api/redeemInvitation', {
      token: 'host-token',
      body: { code: 'ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456-789A' },
    }),
    makeEnv(),
    overrides
  );
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'resource-exhausted');
});

test('scheduled jobs default to dry-run and dispatch by cron', async () => {
  const db = new FakeFirestore({
    'events/ev1/photos/p1': {
      type: 'photo',
      sizeMB: 1,
      mediaProvider: 'r2',
      path: 'event_photos/ev1/1734567890123-123e4567-e89b-12d3-a456-426614174001.jpg',
      expiresAt: new Date(NOW - 86400000),
    },
  });
  const overrides = makeOverrides(db, {});
  const retention = await runScheduled(makeEnv(), '0 3 * * *', overrides);
  assert.equal(retention.dryRun, true);
  assert.equal(retention.expired, 1);
  assert.ok(db.raw('events/ev1/photos/p1')); // dry-run mutated nothing

  const quota = await runScheduled(makeEnv(), '30 3 * * *', overrides);
  assert.equal(quota.dryRun, true);

  const unknown = await runScheduled(makeEnv(), '0 0 * * *', overrides);
  assert.equal(unknown.skipped, true);
});

test('bootstrapAdmin only grants to the configured verified owner email', async () => {
  const db = new FakeFirestore({});
  const granted = [];
  const overrides = makeOverrides(db, {
    'owner-token': {
      uid: 'owner1',
      token: { email: 'Owner@Example.com', email_verified: true },
    },
    'other-token': {
      uid: 'host1',
      token: { email: 'ana@example.com', email_verified: true },
    },
  });
  overrides.authAdmin = {
    async lookupUser() { return { customClaims: { plan: 'beta' } }; },
    async setCustomClaims(uid, claims) { granted.push({ uid, claims }); },
    async updateUser() {},
    async revokeRefreshTokens() {},
  };

  const deniedNoVar = await handleRequest(
    apiRequest('/api/bootstrapAdmin', { token: 'owner-token' }),
    makeEnv(),
    overrides
  );
  assert.equal(deniedNoVar.status, 403);

  const env = makeEnv({ BOOTSTRAP_ADMIN_EMAIL: 'owner@example.com' });
  const deniedOther = await handleRequest(
    apiRequest('/api/bootstrapAdmin', { token: 'other-token' }),
    env,
    overrides
  );
  assert.equal(deniedOther.status, 403);
  assert.equal(granted.length, 0);

  const ok = await handleRequest(
    apiRequest('/api/bootstrapAdmin', { token: 'owner-token' }),
    env,
    overrides
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(granted, [
    { uid: 'owner1', claims: { plan: 'beta', admin: true } },
  ]);
});
