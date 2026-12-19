import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { DOCUMENT_ID, FakeFirestore } from './fake-firestore.mjs';

const require = createRequire(import.meta.url);
const { createHandlers } = require('../lib/handlers.js');
const { createJobs } = require('../lib/jobs.js');

const NOW = Date.parse('2026-12-19T03:00:00Z');
const DAY = 86400000;

function mediaPath(eventId, n) {
  return `event_photos/${eventId}/173456789012${n}-123e4567-e89b-12d3-a456-42661417400${n}.jpg`;
}

function makeJobs(db, overrides = {}) {
  const deletedObjects = [];
  const deps = {
    db,
    authAdmin: {
      async updateUser() {},
      async revokeRefreshTokens() {},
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
  const handlers = createHandlers(deps);
  return { jobs: createJobs(deps, handlers), deletedObjects };
}

function seed() {
  return new FakeFirestore({
    'users/host1': {
      email: 'Ana@Example.com',
      storage_used: 999, // drifted on purpose
      createdAt: new Date(NOW - DAY),
    },
    'events/ev1': {
      name: 'Boda Ana',
      slug: 'boda-ana',
      owner_uid: 'host1',
      media_provider: 'r2',
      created_at: new Date(NOW - DAY),
    },
    'events/ev1/photos/expiredFirebase': {
      type: 'photo',
      status: 'visible',
      uploader: 'Lucía',
      sizeMB: 2,
      mediaProvider: 'firebase',
      path: mediaPath('ev1', 1),
      createdAt: new Date(NOW - 31 * DAY),
      expiresAt: new Date(NOW - DAY),
    },
    'events/ev1/photos/expiredR2': {
      type: 'photo',
      status: 'visible',
      uploader: 'Marco',
      sizeMB: 3,
      mediaProvider: 'r2',
      path: mediaPath('ev1', 2),
      createdAt: new Date(NOW - 31 * DAY),
      expiresAt: new Date(NOW - DAY),
    },
    'events/ev1/photos/fresh': {
      type: 'photo',
      uploader: 'Nora',
      sizeMB: 1.5,
      mediaProvider: 'r2',
      path: mediaPath('ev1', 3),
      createdAt: new Date(NOW - DAY),
      expiresAt: new Date(NOW + 29 * DAY),
    },
  });
}

test('retentionCleanup deletes expired, queues R2 without secrets, is idempotent', async () => {
  const db = seed();
  const { jobs, deletedObjects } = makeJobs(db);

  const first = await jobs.retentionCleanup();
  assert.equal(first.objectDeleted, 1);
  assert.equal(first.queued, 1);
  assert.deepEqual(deletedObjects, [mediaPath('ev1', 1)]);
  assert.equal(db.raw('events/ev1/photos/expiredFirebase'), undefined);
  const queued = db.raw('events/ev1/photos/expiredR2');
  assert.equal(queued.status, 'hidden');
  assert.equal(queued.deletionPending, true);
  assert.ok(db.raw('events/ev1/photos/fresh'));

  // Second run: queue retry still cannot delete R2, nothing double-counts.
  const second = await jobs.retentionCleanup();
  assert.equal(second.objectDeleted, 0);
  assert.equal(second.queueProcessed, 1);
  assert.equal(second.skippedPending, 1);
  assert.ok(db.raw('events/ev1/photos/expiredR2'));
});

test('retentionCleanup dry-run counts without mutating', async () => {
  const db = seed();
  const { jobs, deletedObjects } = makeJobs(db, { dryRun: true });
  const summary = await jobs.retentionCleanup();
  assert.deepEqual(summary, { dryRun: true, expired: 2, queuePending: 0 });
  assert.deepEqual(deletedObjects, []);
  assert.ok(db.raw('events/ev1/photos/expiredFirebase'));
  assert.equal(db.paths().filter((p) => p.startsWith('audit_log/')).length, 0);
});

test('quotaReconcile recomputes storage and backfills defaults/search fields', async () => {
  const db = seed();
  const { jobs } = makeJobs(db);

  const summary = await jobs.quotaReconcile();
  assert.equal(summary.usersScanned, 1);
  assert.equal(summary.mediaScanned, 3);
  assert.ok(summary.updatesApplied >= 3);

  const user = db.raw('users/host1');
  assert.equal(user.storage_used, 6.5); // 2 + 3 + 1.5 real media
  assert.equal(user.emailLower, 'ana@example.com');
  assert.equal(user.suspended, false);
  assert.equal(user.plan, 'beta');
  assert.equal(user.role, 'host');
  assert.equal(user.plan_storage_limit, 200);

  const event = db.raw('events/ev1');
  assert.equal(event.nameLower, 'boda ana');
  assert.equal(event.status, 'active');
  assert.equal(event.moderation_mode, 'off');

  assert.equal(db.raw('events/ev1/photos/fresh').uploaderLower, 'nora');
  assert.equal(db.raw('events/ev1/photos/fresh').status, 'visible');
  assert.equal(db.raw('events/ev1/photos/fresh').featured, false);

  // Idempotent: a second run has nothing left to fix.
  const second = await jobs.quotaReconcile();
  assert.equal(second.updatesNeeded, 0);
});

test('quotaReconcile dry-run reports without writing', async () => {
  const db = seed();
  const { jobs } = makeJobs(db, { dryRun: true });
  const summary = await jobs.quotaReconcile();
  assert.equal(summary.dryRun, true);
  assert.ok(summary.updatesNeeded >= 3);
  assert.equal(summary.updatesApplied, 0);
  assert.equal(db.raw('users/host1').storage_used, 999);
  assert.equal(db.paths().filter((p) => p.startsWith('audit_log/')).length, 0);
});
