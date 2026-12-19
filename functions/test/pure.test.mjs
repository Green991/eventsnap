import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const invitations = require('../lib/invitations.js');
const validation = require('../lib/validation.js');
const quota = require('../lib/quota.js');
const sigv4 = require('../lib/sigv4.js');

test('invitation codes: generation, normalization and hashing', () => {
  assert.equal(invitations.ALPHABET.length, 32);
  for (let seed = 0; seed < 64; seed += 1) {
    const generated = invitations.generateCode((n) =>
      Buffer.from(Array.from({ length: n }, (_, i) => (seed * 37 + i * 61) % 256))
    );
    assert.equal(invitations.normalizeCode(generated).length, 32);
  }
  const code = invitations.generateCode((n) => Buffer.alloc(n, 7));
  assert.match(code, /^([A-Z2-9]{4}-){7}[A-Z2-9]{4}$/);
  const normalized = invitations.normalizeCode(code.toLowerCase().replaceAll('-', ' '));
  assert.equal(normalized.length, 32);
  assert.equal(invitations.formatCode(normalized), code);

  const expected = crypto
    .createHash('sha256')
    .update(normalized, 'utf8')
    .digest('hex');
  assert.equal(invitations.hashCode(code), expected);
  assert.equal(invitations.hashCode(normalized.toLowerCase()), expected);
  assert.notEqual(invitations.hashCode(code, 'pepper'), expected);

  assert.throws(() => invitations.normalizeCode('SHORT'));
  assert.throws(() => invitations.normalizeCode('0'.repeat(32)));
  assert.throws(() => invitations.normalizeCode(42));
});

test('invitation redeemability: expiry, uses, revoked', () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  const base = {
    maxUses: 2,
    usedCount: 1,
    active: true,
    revoked: false,
    expiresAt: new Date(now + 1000),
  };
  assert.equal(invitations.isInvitationRedeemable(base, now), true);
  assert.equal(
    invitations.isInvitationRedeemable({ ...base, usedCount: 2 }, now),
    false
  );
  assert.equal(
    invitations.isInvitationRedeemable({ ...base, expiresAt: new Date(now) }, now),
    false
  );
  assert.equal(
    invitations.isInvitationRedeemable({ ...base, revoked: true }, now),
    false
  );
  assert.equal(invitations.isInvitationRedeemable(null, now), false);
  assert.equal(invitations.isInvitationRedeemable({}, now), false);
});

test('validation: admin claim, limits, cursors, payloads, audit sanitizing', () => {
  assert.deepEqual(
    validation.requireAdmin({ uid: 'u1', token: { admin: true, email: 'a@b.c' } }),
    { uid: 'u1', email: 'a@b.c' }
  );
  assert.throws(
    () => validation.requireAdmin({ uid: 'u1', token: { admin: 'true' } }),
    (error) => error.code === 'permission-denied'
  );
  assert.throws(
    () => validation.requireAdmin(null),
    (error) => error.code === 'unauthenticated'
  );

  assert.equal(validation.parseLimit(undefined), 25);
  assert.equal(validation.parseLimit(100), 100);
  assert.throws(() => validation.parseLimit(0));
  assert.throws(() => validation.parseLimit(101));
  assert.throws(() => validation.parseLimit(2.5));

  const cursor = validation.encodeCursor('events/e1/photos/p1');
  assert.equal(validation.decodeCursor(cursor), 'events/e1/photos/p1');
  assert.equal(validation.decodeCursor('plainId123'), 'plainId123');
  assert.equal(validation.decodeCursor(undefined), null);
  assert.throws(() => validation.decodeCursor('bad cursor!!'));

  assert.deepEqual(validation.prefixBounds('  Ana@ '), {
    query: 'ana@',
    start: 'ana@',
    end: 'ana@\uf8ff',
  });
  assert.equal(validation.prefixBounds(''), null);

  assert.throws(() => validation.assertPayload({ evil: 1 }, ['query']));
  assert.throws(() => validation.assertPayload([], ['query']));
  assert.deepEqual(validation.assertPayload(undefined, []), {});

  assert.deepEqual(
    validation.sanitizeDetails({
      status: 'hidden',
      code: 'SECRET-CODE',
      apiToken: 'x',
      nested: { a: 1 },
      count: 3,
    }),
    { status: 'hidden', count: 3 }
  );
});

test('quota helpers: summary, delete adjustment, expiry, safe paths', () => {
  const summary = quota.summarizeMedia([
    { type: 'photo', sizeMB: 1.5, mediaProvider: 'r2', status: 'visible' },
    { type: 'image', sizeMB: 0.5, mediaProvider: 'firebase', status: 'pending' },
    { type: 'video', sizeMB: 4, mediaProvider: 'other', status: 'hidden' },
    { type: 'video', sizeMB: 'bad', status: 'visible' },
  ]);
  assert.deepEqual(summary, {
    media: 4,
    images: 2,
    videos: 2,
    storageMB: 6,
    storageByProvider: { firebase: 0.5, r2: 1.5, unknown: 4 },
    pendingMedia: 1,
    hiddenMedia: 1,
  });

  assert.equal(quota.storageAfterDelete(10, 3.25), 6.75);
  assert.equal(quota.storageAfterDelete(1, 5), 0);
  assert.equal(quota.storageAfterDelete(undefined, 5), 0);

  const now = 1000;
  assert.equal(
    quota.selectExpired(
      [{ expiresAt: new Date(999) }, { expiresAt: new Date(1001) }, {}],
      now
    ).length,
    1
  );

  const good =
    'event_photos/ev1/1734567890123-123e4567-e89b-12d3-a456-426614174000.jpg';
  assert.equal(quota.isSafeMediaPath(good, 'ev1'), true);
  assert.equal(quota.isSafeMediaPath(good, 'other'), false);
  assert.equal(quota.isSafeMediaPath('event_photos/ev1/../../secret', 'ev1'), false);
  assert.equal(quota.isSafeMediaPath(null, 'ev1'), false);
});

test('R2 SigV4 delete signing is deterministic and config-gated', () => {
  const signed = sigv4.signR2DeleteRequest({
    accountId: 'acc123',
    bucket: 'media',
    key: 'event_photos/ev1/file name.jpg',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret-example',
    date: new Date('2026-12-19T03:00:00Z'),
  });
  assert.equal(
    signed.url,
    'https://acc123.r2.cloudflarestorage.com/media/event_photos/ev1/file%20name.jpg'
  );
  assert.equal(signed.method, 'DELETE');
  assert.match(
    signed.headers.Authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261219\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/
  );
  const again = sigv4.signR2DeleteRequest({
    accountId: 'acc123',
    bucket: 'media',
    key: 'event_photos/ev1/file name.jpg',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret-example',
    date: new Date('2026-12-19T03:00:00Z'),
  });
  assert.equal(again.headers.Authorization, signed.headers.Authorization);

  assert.equal(sigv4.r2ConfigFromEnv({}), null);
  assert.equal(
    sigv4.r2ConfigFromEnv({
      R2_ACCOUNT_ID: 'a',
      R2_ACCESS_KEY_ID: 'b',
      R2_SECRET_ACCESS_KEY: 'c',
    }),
    null
  );
  assert.deepEqual(
    sigv4.r2ConfigFromEnv({
      R2_ACCOUNT_ID: 'a',
      R2_ACCESS_KEY_ID: 'b',
      R2_SECRET_ACCESS_KEY: 'c',
      R2_BUCKET: 'd',
    }),
    { accountId: 'a', accessKeyId: 'b', secretAccessKey: 'c', bucket: 'd' }
  );
});
