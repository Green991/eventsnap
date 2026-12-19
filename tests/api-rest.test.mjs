import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FirestoreRestClient,
  decodeFields,
  encodeFields,
  increment,
  serverTimestamp,
} from '../cloudflare/api/firestore-rest.js';
import {
  clearAccessTokenCache,
  createAccessTokenProvider,
  decodeJsonBase64Url,
  parseServiceAccount,
} from '../cloudflare/api/google-auth.js';
import { clearJwksCache, verifyFirebaseIdToken } from '../cloudflare/api/id-token.js';
import { createIdentityClient } from '../cloudflare/api/identity.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    async json() {
      return body;
    },
  };
}

test('Firestore value codec round-trips typed values', () => {
  const data = {
    name: 'Boda',
    count: 3,
    ratio: 1.5,
    active: true,
    nothing: null,
    when: new Date('2026-12-19T12:00:00Z'),
    tags: ['a', 'b'],
    nested: { ok: true },
  };
  const encoded = encodeFields(data);
  assert.deepEqual(encoded.count, { integerValue: '3' });
  assert.deepEqual(encoded.ratio, { doubleValue: 1.5 });
  assert.deepEqual(encoded.when, { timestampValue: '2026-12-19T12:00:00.000Z' });
  assert.deepEqual(decodeFields(encoded), data);
});

test('Firestore REST: get, query with cursor, aggregation, transaction commit', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers });
    if (url.includes('/documents/users/host1')) {
      return jsonResponse(200, {
        name: 'projects/p/databases/(default)/documents/users/host1',
        fields: { email: { stringValue: 'ana@example.com' }, storage_used: { doubleValue: 2.5 } },
      });
    }
    if (url.endsWith('/documents/users/ghost')) return jsonResponse(404, {});
    if (url.endsWith(':runQuery')) {
      return jsonResponse(200, [
        {
          document: {
            name: 'projects/p/databases/(default)/documents/events/ev1/photos/p1',
            fields: { sizeMB: { doubleValue: 2 }, createdAt: { timestampValue: '2026-12-19T12:00:00Z' } },
          },
        },
        {},
      ]);
    }
    if (url.endsWith(':runAggregationQuery')) {
      return jsonResponse(200, [
        { result: { aggregateFields: { count: { integerValue: '7' } } } },
      ]);
    }
    if (url.endsWith(':beginTransaction')) return jsonResponse(200, { transaction: 'tx-1' });
    if (url.endsWith(':commit')) return jsonResponse(200, { writeResults: [] });
    throw new Error(`Unexpected fetch ${url}`);
  };
  const db = new FirestoreRestClient({
    projectId: 'p',
    getAccessToken: async () => 'test-token',
    fetchImpl,
  });

  const snap = await db.collection('users').doc('host1').get();
  assert.equal(snap.exists, true);
  assert.equal(snap.data().email, 'ana@example.com');
  assert.equal(snap.data().storage_used, 2.5);
  assert.equal(calls[0].headers.Authorization, 'Bearer test-token');

  const missing = await db.collection('users').doc('ghost').get();
  assert.equal(missing.exists, false);

  const page = await db.collectionGroup('photos')
    .where('status', '==', 'visible')
    .orderBy('createdAt', 'desc')
    .limit(25)
    .get();
  assert.equal(page.docs.length, 1);
  assert.equal(page.docs[0].ref.path, 'events/ev1/photos/p1');
  const queryCall = calls.find((call) => call.url.endsWith(':runQuery'));
  const structured = queryCall.body.structuredQuery;
  assert.deepEqual(structured.from, [{ collectionId: 'photos', allDescendants: true }]);
  assert.equal(structured.where.fieldFilter.field.fieldPath, 'status');
  assert.deepEqual(
    structured.orderBy.map((order) => order.field.fieldPath),
    ['createdAt', '__name__']
  );
  assert.equal(structured.limit, 25);

  // Cursor: startAfter uses order values + document reference.
  await db.collectionGroup('photos')
    .orderBy('createdAt', 'desc')
    .startAfter(page.docs[0])
    .limit(25)
    .get();
  const cursorCall = calls.filter((call) => call.url.endsWith(':runQuery')).at(-1);
  assert.equal(cursorCall.body.structuredQuery.startAt.before, false);
  assert.equal(
    cursorCall.body.structuredQuery.startAt.values[1].referenceValue,
    'projects/p/databases/(default)/documents/events/ev1/photos/p1'
  );

  const count = await db.collection('users').count().get();
  assert.equal(count.data().count, 7);

  // Transaction: reads carry the transaction id, writes commit atomically
  // with server-timestamp / increment transforms.
  const result = await db.runTransaction(async (tx) => {
    const user = await tx.get(db.collection('users').doc('host1'));
    assert.equal(user.exists, true);
    tx.update(db.collection('users').doc('host1'), {
      storage_used: 0,
      touchedAt: serverTimestamp(),
      logins: increment(1),
    });
    tx.delete(db.collection('deletion_queue').doc('q1'));
    return 'done';
  });
  assert.equal(result, 'done');
  const commit = calls.find((call) => call.url.endsWith(':commit'));
  assert.equal(commit.body.transaction, 'tx-1');
  const [updateWrite, deleteWrite] = commit.body.writes;
  assert.deepEqual(updateWrite.currentDocument, { exists: true });
  assert.deepEqual(updateWrite.updateMask.fieldPaths, ['storage_used', 'touchedAt', 'logins']);
  assert.deepEqual(
    updateWrite.updateTransforms.map((transform) => transform.fieldPath),
    ['touchedAt', 'logins']
  );
  assert.equal(
    deleteWrite.delete,
    'projects/p/databases/(default)/documents/deletion_queue/q1'
  );
});

test('service account parsing accepts JSON secret or split fields', () => {
  const fromJson = parseServiceAccount({
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'api@p.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      project_id: 'p',
    }),
    FIREBASE_PROJECT_ID: 'p',
  });
  assert.equal(fromJson.clientEmail, 'api@p.iam.gserviceaccount.com');
  assert.equal(fromJson.projectId, 'p');

  const split = parseServiceAccount({
    FIREBASE_CLIENT_EMAIL: 'api@p.iam.gserviceaccount.com',
    FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
    FIREBASE_PROJECT_ID: 'p',
  });
  assert.ok(split.privateKeyPem.includes('\nabc\n'));

  assert.equal(parseServiceAccount({}), null);
  assert.equal(parseServiceAccount({ FIREBASE_SERVICE_ACCOUNT_JSON: 'not json' }), null);
  assert.equal(
    parseServiceAccount({
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'api@p.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
        project_id: 'other',
      }),
      FIREBASE_PROJECT_ID: 'p',
    }),
    null
  );
});

async function generateServiceAccount() {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const der = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const base64 = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    pair,
    serviceAccount: {
      clientEmail: 'api@p.iam.gserviceaccount.com',
      privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----\n`,
      projectId: 'p',
    },
  };
}

test('service account JWT exchange caches the access token', async () => {
  clearAccessTokenCache();
  const { serviceAccount } = await generateServiceAccount();
  const calls = [];
  const getAccessToken = createAccessTokenProvider(serviceAccount, {
    fetchImpl: async (url, options) => {
      calls.push({ url, body: new URLSearchParams(options.body) });
      return jsonResponse(200, { access_token: 'ya29.test', expires_in: 3600 });
    },
    now: () => Date.parse('2026-12-19T12:00:00Z'),
  });
  assert.equal(await getAccessToken(), 'ya29.test');
  assert.equal(await getAccessToken(), 'ya29.test');
  assert.equal(calls.length, 1); // cached
  const assertion = calls[0].body.get('assertion');
  const claims = decodeJsonBase64Url(assertion.split('.')[1]);
  assert.equal(claims.iss, 'api@p.iam.gserviceaccount.com');
  assert.match(claims.scope, /auth\/datastore/);
  assert.match(claims.scope, /auth\/identitytoolkit/);
  assert.equal(calls[0].body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
});

test('Identity Toolkit client disables, revokes and preserves claims', async () => {
  const calls = [];
  const client = createIdentityClient({
    projectId: 'p',
    getAccessToken: async () => 'test-token',
    now: () => Date.parse('2026-12-19T12:00:00Z'),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      if (url.endsWith('/accounts:lookup')) {
        return jsonResponse(200, {
          users: [{
            localId: 'host1',
            email: 'ana@example.com',
            customAttributes: JSON.stringify({ admin: true, tier: 'owner' }),
          }],
        });
      }
      return jsonResponse(200, {});
    },
  });
  await client.updateUser('host1', { disabled: true });
  await client.revokeRefreshTokens('host1');
  const user = await client.lookupUser({ email: 'ana@example.com' });
  assert.deepEqual(user.customClaims, { admin: true, tier: 'owner' });
  await client.setCustomClaims('host1', { ...user.customClaims, admin: false });

  assert.deepEqual(calls[0].body, { localId: 'host1', disableUser: true });
  assert.equal(calls[1].body.localId, 'host1');
  assert.equal(calls[1].body.validSince, String(Date.parse('2026-12-19T12:00:00Z') / 1000));
  assert.deepEqual(JSON.parse(calls[3].body.customAttributes), { admin: false, tier: 'owner' });
});

test('Firebase ID token verification checks signature, aud/iss and expiry', async () => {
  clearJwksCache();
  const { pair } = await generateServiceAccount();
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-kid';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Cache-Control': 'public, max-age=3600' }),
    async json() {
      return { keys: [jwk] };
    },
  });
  const now = Date.parse('2026-12-19T12:00:00Z');
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  async function sign(payload) {
    const input = `${encode({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' })}.${encode(payload)}`;
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      pair.privateKey,
      new TextEncoder().encode(input)
    );
    return `${input}.${Buffer.from(signature).toString('base64url')}`;
  }
  const base = {
    aud: 'p',
    iss: 'https://securetoken.google.com/p',
    sub: 'owner1',
    email: 'owner@example.com',
    admin: true,
    iat: Math.floor(now / 1000) - 60,
    exp: Math.floor(now / 1000) + 3600,
    auth_time: Math.floor(now / 1000) - 60,
  };
  const valid = await verifyFirebaseIdToken(await sign(base), 'p', {
    fetchImpl,
    now: () => now,
  });
  assert.equal(valid.uid, 'owner1');
  assert.equal(valid.token.admin, true);

  assert.equal(
    await verifyFirebaseIdToken(await sign({ ...base, aud: 'other' }), 'p', {
      fetchImpl,
      now: () => now,
    }),
    null
  );
  assert.equal(
    await verifyFirebaseIdToken(
      await sign({ ...base, exp: Math.floor(now / 1000) - 1 }),
      'p',
      { fetchImpl, now: () => now }
    ),
    null
  );
  const tampered = `${await sign(base)}x`;
  assert.equal(
    await verifyFirebaseIdToken(tampered, 'p', { fetchImpl, now: () => now }),
    null
  );
  assert.equal(await verifyFirebaseIdToken('not-a-token', 'p', { fetchImpl }), null);
});
