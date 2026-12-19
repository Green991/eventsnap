import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { DOCUMENT_ID, FakeFirestore } from './fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createHandlers } = require('../lib/handlers.js');
const { hashCode } = require('../lib/invitations.js');

const NOW = Date.parse('2026-12-19T12:00:00Z');
const ADMIN = { uid: 'owner1', token: { admin: true, email: 'owner@example.com' } };
const HOST = { uid: 'host1', token: { email: 'host@example.com', email_verified: true } };

function makeDeps(db, overrides = {}) {
  const authCalls = [];
  const deletedObjects = [];
  const deps = {
    db,
    authAdmin: {
      async updateUser(uid, patch) {
        authCalls.push(['updateUser', uid, patch]);
      },
      async revokeRefreshTokens(uid) {
        authCalls.push(['revokeRefreshTokens', uid]);
      },
    },
    bucket: {
      file(path) {
        return {
          async delete() {
            deletedObjects.push(path);
          },
        };
      },
    },
    r2Config: null,
    fetchImpl: async () => ({ status: 204 }),
    now: () => NOW,
    serverTimestamp: () => new Date(NOW),
    timestampFromMillis: (ms) => new Date(ms),
    aggregateSum: (field) => ({ field }),
    documentIdField: DOCUMENT_ID,
    increment: (n) => n,
    logger: { info() {}, error() {} },
    ...overrides,
  };
  return { deps, authCalls, deletedObjects };
}

function mediaPath(eventId, n = 1) {
  return `event_photos/${eventId}/173456789012${n}-123e4567-e89b-12d3-a456-42661417400${n}.jpg`;
}

test('redeemInvitation creates the host atomically and consumes the code once', async () => {
  const code = 'ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456-789A';
  const codeId = hashCode(code);
  const db = new FakeFirestore({
    [`invitation_codes/${codeId}`]: {
      label: 'beta',
      maxUses: 1,
      usedCount: 0,
      active: true,
      revoked: false,
      expiresAt: new Date(NOW + 86400000),
      createdAt: new Date(NOW),
      createdBy: 'owner1',
    },
  });
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);

  const result = await handlers.redeemInvitation({ code: code.toLowerCase() }, HOST);
  assert.deepEqual(result, { ok: true, created: true });

  const profile = db.raw('users/host1');
  assert.equal(profile.email, 'host@example.com');
  assert.equal(profile.emailLower, 'host@example.com');
  assert.equal(profile.role, 'host');
  assert.equal(profile.plan, 'beta');
  assert.equal(profile.plan_storage_limit, 200);
  assert.equal(profile.storage_used, 0);
  assert.equal(profile.suspended, false);
  assert.equal(profile.invitedByCodeId, codeId);

  const storedCode = db.raw(`invitation_codes/${codeId}`);
  assert.equal(storedCode.usedCount, 1);
  assert.equal(storedCode.active, false);
  assert.ok(!JSON.stringify(storedCode).includes('ABCD'));

  // Existing host: alreadyHost, code not consumed again.
  const again = await handlers.redeemInvitation({ code }, HOST);
  assert.deepEqual(again, { ok: true, created: false, alreadyHost: true });
  assert.equal(db.raw(`invitation_codes/${codeId}`).usedCount, 1);

  // Exhausted code for a new user: same generic error as an unknown code.
  const other = { uid: 'host2', token: { email: 'two@example.com' } };
  await assert.rejects(
    () => handlers.redeemInvitation({ code }, other),
    (error) =>
      error.code === 'failed-precondition' &&
      error.message === 'Código de invitación no válido.'
  );
  await assert.rejects(
    () => handlers.redeemInvitation({ code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ' }, other),
    (error) => error.message === 'Código de invitación no válido.'
  );
  await assert.rejects(
    () => handlers.redeemInvitation({ code: 'garbage' }, other),
    (error) => error.message === 'Código de invitación no válido.'
  );
  await assert.rejects(
    () => handlers.redeemInvitation({ code }, null),
    (error) => error.code === 'unauthenticated'
  );
  assert.equal(db.raw('users/host2'), undefined);
});

test('admin callables require the admin claim and audit denials', async () => {
  const db = new FakeFirestore({ 'users/host1': { email: 'h@example.com' } });
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);

  await assert.rejects(
    () => handlers.adminGetSummary({}, HOST),
    (error) => error.code === 'permission-denied'
  );
  await assert.rejects(
    () => handlers.adminListUsers({}, null),
    (error) => error.code === 'unauthenticated'
  );
  await assert.rejects(
    () => handlers.adminSetUserQuota({ uid: 'host1', planStorageLimitMB: 10 }, HOST),
    (error) => error.code === 'permission-denied'
  );

  const audit = await handlers.adminListAudit({}, ADMIN);
  assert.ok(
    audit.items.some(
      (item) => item.action === 'adminGetSummary' && item.actorUid === 'host1'
    )
  );
});

test('invitation lifecycle: create stores only the hash, list is partial, revoke by prefix', async () => {
  const db = new FakeFirestore();
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);

  const created = await handlers.adminCreateInvitation(
    { maxUses: 3, expiresInDays: 7, label: 'instagram' },
    ADMIN
  );
  assert.match(created.code, /^([A-Z2-9]{4}-){7}[A-Z2-9]{4}$/);
  assert.equal(created.id, hashCode(created.code));
  assert.equal(created.maxUses, 3);

  const stored = db.raw(`invitation_codes/${created.id}`);
  assert.equal(stored.label, 'instagram');
  assert.ok(!JSON.stringify(stored).includes(created.code.replaceAll('-', '')));

  const list = await handlers.adminListInvitations({}, ADMIN);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, created.id.slice(0, 12));
  assert.ok(!JSON.stringify(list).includes(created.id));

  const revoked = await handlers.adminRevokeInvitation(
    { id: list.items[0].id },
    ADMIN
  );
  assert.equal(revoked.revoked, true);
  assert.equal(db.raw(`invitation_codes/${created.id}`).revoked, true);

  await assert.rejects(
    () => handlers.redeemInvitation({ code: created.code }, HOST),
    (error) => error.code === 'failed-precondition'
  );
  await assert.rejects(
    () => handlers.adminCreateInvitation({ maxUses: 0, expiresInDays: 7 }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => handlers.adminCreateInvitation({ maxUses: 1, expiresInDays: 9999 }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
});

function seedCatalog() {
  return new FakeFirestore({
    'users/host1': {
      email: 'Ana@Example.com',
      emailLower: 'ana@example.com',
      role: 'host',
      plan: 'beta',
      plan_storage_limit: 200,
      storage_used: 10,
      suspended: false,
      createdAt: new Date(NOW - 3000),
    },
    'users/host2': {
      email: 'beto@example.com',
      emailLower: 'beto@example.com',
      storage_used: 5,
      suspended: true,
      createdAt: new Date(NOW - 2000),
    },
    'users/host3': {
      email: 'carla@example.com',
      emailLower: 'carla@example.com',
      createdAt: new Date(NOW - 1000),
    },
    'events/ev1': {
      name: 'Boda Ana',
      nameLower: 'boda ana',
      slug: 'boda-ana',
      owner_uid: 'host1',
      theme: 'wedding',
      event_date: '2026-12-20',
      media_provider: 'r2',
      status: 'active',
      created_at: new Date(NOW - 3000),
    },
    'events/ev2': {
      name: 'Gym Party',
      nameLower: 'gym party',
      slug: 'gym-party',
      owner_uid: 'host2',
      theme: 'gym',
      media_provider: 'firebase',
      // Legacy: no status => active.
      created_at: new Date(NOW - 2000),
    },
    'events/ev3': {
      name: 'Cerrado',
      nameLower: 'cerrado',
      slug: 'cerrado',
      owner_uid: 'host1',
      theme: 'wedding',
      media_provider: 'r2',
      status: 'closed',
      created_at: new Date(NOW - 1000),
    },
    'events/ev1/photos/p1': {
      url: 'https://media.example/p1.jpg',
      type: 'photo',
      status: 'visible',
      featured: true,
      uploader: 'Lucía',
      uploaderLower: 'lucía',
      sizeMB: 2,
      mediaProvider: 'r2',
      path: mediaPath('ev1', 1),
      createdAt: new Date(NOW - 500),
      expiresAt: new Date(NOW + 86400000),
    },
    'events/ev1/photos/p2': {
      url: 'https://media.example/p2.mp4',
      type: 'video',
      status: 'pending',
      uploader: 'Marco',
      uploaderLower: 'marco',
      sizeMB: 6,
      mediaProvider: 'r2',
      path: mediaPath('ev1', 2).replace('.jpg', '.mp4'),
      createdAt: new Date(NOW - 400),
      expiresAt: new Date(NOW + 86400000),
    },
    'events/ev2/photos/p3': {
      url: 'https://media.example/p3.jpg',
      type: 'photo',
      status: 'hidden',
      uploader: 'Lucía',
      uploaderLower: 'lucía',
      sizeMB: 1,
      mediaProvider: 'firebase',
      path: mediaPath('ev2', 3),
      createdAt: new Date(NOW - 300),
      expiresAt: new Date(NOW + 86400000),
    },
    'events/ev2/photos/p4': {
      url: 'https://media.example/p4.jpg',
      type: 'image',
      uploader: 'Nora',
      sizeMB: 1,
      // No provider => unknown bucket in the summary.
      path: mediaPath('ev2', 4),
      createdAt: new Date(NOW - 200),
      expiresAt: new Date(NOW + 86400000),
    },
  });
}

test('summary aggregates counts and storage by provider', async () => {
  const db = seedCatalog();
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);
  const summary = await handlers.adminGetSummary({}, ADMIN);
  assert.deepEqual(summary, {
    users: 3,
    suspendedUsers: 1,
    events: 3,
    activeEvents: 2,
    media: 4,
    images: 3,
    videos: 1,
    storageMB: 10,
    storageByProvider: { firebase: 1, r2: 8, unknown: 1 },
    pendingMedia: 1,
    hiddenMedia: 1,
    activeInvitations: 0,
    generatedAt: new Date(NOW).toISOString(),
  });
});

test('lists paginate with opaque cursors and prefix-search', async () => {
  const db = seedCatalog();
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);

  const page1 = await handlers.adminListUsers({ limit: 2 }, ADMIN);
  assert.deepEqual(page1.items.map((u) => u.uid), ['host3', 'host2']);
  assert.ok(page1.nextCursor);
  const page2 = await handlers.adminListUsers(
    { limit: 2, cursor: page1.nextCursor },
    ADMIN
  );
  assert.deepEqual(page2.items.map((u) => u.uid), ['host1']);
  assert.equal(page2.nextCursor, null);
  assert.equal(page2.items[0].planStorageLimitMB, 200);
  assert.equal(page2.items[0].storageUsedMB, 10);

  const search = await handlers.adminListUsers({ query: 'ANA@' }, ADMIN);
  assert.deepEqual(search.items.map((u) => u.uid), ['host1']);

  const bySlug = await handlers.adminListEvents({ query: 'boda-ana' }, ADMIN);
  assert.deepEqual(bySlug.items.map((e) => e.id), ['ev1']);
  const byName = await handlers.adminListEvents({ query: 'gym' }, ADMIN);
  assert.deepEqual(byName.items.map((e) => e.id), ['ev2']);
  assert.equal(byName.items[0].status, 'active'); // legacy default
  const closed = await handlers.adminListEvents({ status: 'closed' }, ADMIN);
  assert.deepEqual(closed.items.map((e) => e.id), ['ev3']);

  const pending = await handlers.adminListMedia({ status: 'pending' }, ADMIN);
  assert.deepEqual(pending.items.map((m) => m.id), ['p2']);
  assert.equal(pending.items[0].eventName, 'Boda Ana');
  const byUploader = await handlers.adminListMedia({ query: 'luc' }, ADMIN);
  assert.deepEqual(byUploader.items.map((m) => m.id).sort(), ['p1', 'p3']);
  const byEvent = await handlers.adminListMedia({ eventId: 'ev2', limit: 1 }, ADMIN);
  assert.equal(byEvent.items.length, 1);
  const byEvent2 = await handlers.adminListMedia(
    { eventId: 'ev2', limit: 1, cursor: byEvent.nextCursor },
    ADMIN
  );
  assert.equal(byEvent2.items.length, 1);
  assert.notEqual(byEvent.items[0].id, byEvent2.items[0].id);

  await assert.rejects(
    () => handlers.adminListUsers({ limit: 0 }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => handlers.adminListUsers({ cursor: 'not a cursor!!' }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => handlers.adminListEvents({ status: 'deleted' }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
});

test('quota and suspension mutations validate, apply and audit', async () => {
  const db = seedCatalog();
  const { deps, authCalls } = makeDeps(db);
  const handlers = createHandlers(deps);

  const quota = await handlers.adminSetUserQuota(
    { uid: 'host1', planStorageLimitMB: 500, plan: 'Pro' },
    ADMIN
  );
  assert.equal(quota.planStorageLimitMB, 500);
  assert.equal(db.raw('users/host1').plan_storage_limit, 500);
  assert.equal(db.raw('users/host1').plan, 'pro');

  await assert.rejects(
    () => handlers.adminSetUserQuota({ uid: 'host1', planStorageLimitMB: 102401 }, ADMIN),
    (error) => error.code === 'invalid-argument'
  );
  await assert.rejects(
    () => handlers.adminSetUserQuota({ uid: 'ghost', planStorageLimitMB: 1 }, ADMIN),
    (error) => error.code === 'not-found'
  );

  await assert.rejects(
    () =>
      handlers.adminSetUserSuspended(
        { uid: 'owner1', suspended: true },
        ADMIN
      ),
    (error) => error.code === 'failed-precondition'
  );

  const suspended = await handlers.adminSetUserSuspended(
    { uid: 'host1', suspended: true, reason: 'abuso' },
    ADMIN
  );
  assert.equal(suspended.suspended, true);
  assert.equal(db.raw('users/host1').suspended, true);
  assert.equal(db.raw('users/host1').suspensionReason, 'abuso');
  assert.deepEqual(authCalls, [
    ['updateUser', 'host1', { disabled: true }],
    ['revokeRefreshTokens', 'host1'],
  ]);

  await handlers.adminSetUserSuspended({ uid: 'host1', suspended: false }, ADMIN);
  assert.equal(db.raw('users/host1').suspended, false);
  assert.equal(db.raw('users/host1').suspensionReason, null);
  assert.deepEqual(authCalls[2], ['updateUser', 'host1', { disabled: false }]);

  const audit = await handlers.adminListAudit({ limit: 100 }, ADMIN);
  const actions = audit.items.map((item) => item.action);
  assert.ok(actions.includes('adminSetUserQuota'));
  assert.ok(actions.includes('adminSetUserSuspended'));
  assert.ok(!JSON.stringify(audit).includes('SECRET'));
});

test('event and media status mutations', async () => {
  const db = seedCatalog();
  const { deps } = makeDeps(db);
  const handlers = createHandlers(deps);

  await handlers.adminSetEventStatus({ eventId: 'ev1', status: 'archived' }, ADMIN);
  assert.equal(db.raw('events/ev1').status, 'archived');
  await assert.rejects(
    () => handlers.adminSetEventStatus({ eventId: 'nope', status: 'active' }, ADMIN),
    (error) => error.code === 'not-found'
  );

  await handlers.adminSetMediaStatus(
    { eventId: 'ev1', photoId: 'p2', status: 'visible' },
    ADMIN
  );
  assert.equal(db.raw('events/ev1/photos/p2').status, 'visible');
});

test('delete media: firebase object, R2 queued without secrets, R2 signed with secrets', async () => {
  const db = seedCatalog();
  const { deps, deletedObjects } = makeDeps(db);
  const handlers = createHandlers(deps);

  // Firebase provider: object + metadata gone, quota returned.
  const firebaseDelete = await handlers.adminDeleteMedia(
    { eventId: 'ev2', photoId: 'p3' },
    ADMIN
  );
  assert.deepEqual(firebaseDelete, { ok: true, objectDeleted: true, queued: false });
  assert.deepEqual(deletedObjects, [mediaPath('ev2', 3)]);
  assert.equal(db.raw('events/ev2/photos/p3'), undefined);
  assert.equal(db.raw('users/host2').storage_used, 4);

  // R2 without configured secrets: queued, metadata kept hidden+pending.
  const queued = await handlers.adminDeleteMedia(
    { eventId: 'ev1', photoId: 'p1' },
    ADMIN
  );
  assert.deepEqual(queued, { ok: true, objectDeleted: false, queued: true });
  const kept = db.raw('events/ev1/photos/p1');
  assert.equal(kept.status, 'hidden');
  assert.equal(kept.deletionPending, true);
  const queuePaths = db.paths().filter((path) => path.startsWith('deletion_queue/'));
  assert.equal(queuePaths.length, 1);
  assert.equal(db.raw(queuePaths[0]).lastErrorCode, 'r2_not_configured');
  assert.equal(db.raw('users/host1').storage_used, 10); // untouched until deleted

  // Pending-deletion media cannot be unhidden.
  await assert.rejects(
    () =>
      handlers.adminSetMediaStatus(
        { eventId: 'ev1', photoId: 'p1', status: 'visible' },
        ADMIN
      ),
    (error) => error.code === 'failed-precondition'
  );

  // With R2 secrets the signed DELETE runs and metadata is removed.
  const fetchCalls = [];
  const { deps: depsWithR2 } = makeDeps(db, {
    r2Config: {
      accountId: 'acc',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      bucket: 'media',
    },
    fetchImpl: async (url, options) => {
      fetchCalls.push([url, options.method]);
      return { status: 204 };
    },
  });
  const handlersR2 = createHandlers(depsWithR2);
  const r2Delete = await handlersR2.adminDeleteMedia(
    { eventId: 'ev1', photoId: 'p1' },
    ADMIN
  );
  assert.deepEqual(r2Delete, { ok: true, objectDeleted: true, queued: false });
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0][0], /^https:\/\/acc\.r2\.cloudflarestorage\.com\/media\//);
  assert.equal(db.raw('events/ev1/photos/p1'), undefined);
  assert.equal(db.raw('users/host1').storage_used, 8);
  assert.equal(
    db.paths().filter((path) => path.startsWith('deletion_queue/')).length,
    0
  );

  await assert.rejects(
    () => handlers.adminDeleteMedia({ eventId: 'ev1', photoId: 'ghost' }, ADMIN),
    (error) => error.code === 'not-found'
  );
});
