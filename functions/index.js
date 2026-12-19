'use strict';

/**
 * EventSnap backend (Phase 2+3): invitation registration, owner admin
 * callables and scheduled retention/quota jobs.
 *
 * Deploying Cloud Functions requires the Firebase Blaze plan; nothing here
 * activates it. See docs/backend.md for the full contract, secrets and the
 * deployment checklist. Region is europe-west1: the web client must call
 * getFunctions(app, 'europe-west1').
 */

const admin = require('firebase-admin');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');

const { BackendError } = require('./lib/errors');
const { createHandlers } = require('./lib/handlers');
const { createJobs } = require('./lib/jobs');
const { r2ConfigFromEnv } = require('./lib/sigv4');

// R2 credentials live in Secret Manager and must be created before the
// first deploy (firebase functions:secrets:set <NAME>), even if only as
// placeholders: with empty/wrong values R2 deletions queue instead of
// failing. Account id and bucket are plain params (functions/.env).
const r2AccountId = defineString('R2_ACCOUNT_ID', { default: '' });
const r2Bucket = defineString('R2_BUCKET', { default: '' });
const r2AccessKeyId = defineSecret('R2_ACCESS_KEY_ID');
const r2SecretAccessKey = defineSecret('R2_SECRET_ACCESS_KEY');
const r2Secrets = [r2AccessKeyId, r2SecretAccessKey];

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 10 });

const db = admin.firestore();

let bucket = null;
try {
  bucket = admin.storage().bucket();
} catch (error) {
  // No default Storage bucket configured: Firebase-provider deletions will
  // be queued instead of failing every callable at load time.
  logger.error('default storage bucket unavailable', {
    errorCode: error && error.code ? String(error.code) : 'storage_error',
  });
}

const deps = {
  db,
  authAdmin: admin.auth(),
  bucket,
  // Resolved lazily at call time (secret values are only available during
  // execution). Missing/empty values -> null -> R2 deletions queue.
  r2Config: () =>
    r2ConfigFromEnv({
      R2_ACCOUNT_ID: r2AccountId.value(),
      R2_BUCKET: r2Bucket.value(),
      R2_ACCESS_KEY_ID: r2AccessKeyId.value(),
      R2_SECRET_ACCESS_KEY: r2SecretAccessKey.value(),
    }),
  pepper: process.env.INVITATION_CODE_PEPPER || '',
  dryRun: process.env.FUNCTIONS_DRY_RUN === 'true',
  serverTimestamp: () => admin.firestore.FieldValue.serverTimestamp(),
  timestampFromMillis: (ms) => admin.firestore.Timestamp.fromMillis(ms),
  aggregateSum: (field) => admin.firestore.AggregateField.sum(field),
  documentIdField: admin.firestore.FieldPath.documentId(),
  increment: (n) => admin.firestore.FieldValue.increment(n),
  logger,
};

const handlers = createHandlers(deps);
const jobs = createJobs(deps, handlers);

function callable(handler, options = {}) {
  return onCall(
    { timeoutSeconds: 60, memory: '256MiB', ...options },
    async (request) => {
      try {
        return await handler(request.data, request.auth || null);
      } catch (error) {
        if (error instanceof BackendError) {
          throw new HttpsError(error.code, error.message);
        }
        logger.error('callable failed', {
          errorCode: error && error.code ? String(error.code) : 'internal',
        });
        throw new HttpsError('internal', 'No se pudo completar la acción.');
      }
    }
  );
}

exports.redeemInvitation = callable(handlers.redeemInvitation);
exports.adminGetSummary = callable(handlers.adminGetSummary);
exports.adminListUsers = callable(handlers.adminListUsers);
exports.adminListEvents = callable(handlers.adminListEvents);
exports.adminListMedia = callable(handlers.adminListMedia);
exports.adminSetUserQuota = callable(handlers.adminSetUserQuota);
exports.adminSetUserSuspended = callable(handlers.adminSetUserSuspended);
exports.adminSetEventStatus = callable(handlers.adminSetEventStatus);
exports.adminSetMediaStatus = callable(handlers.adminSetMediaStatus);
exports.adminDeleteMedia = callable(handlers.adminDeleteMedia, {
  timeoutSeconds: 120,
  secrets: r2Secrets,
});
exports.adminCreateInvitation = callable(handlers.adminCreateInvitation);
exports.adminRevokeInvitation = callable(handlers.adminRevokeInvitation);
exports.adminListInvitations = callable(handlers.adminListInvitations);
exports.adminListAudit = callable(handlers.adminListAudit);

const scheduleOptions = {
  timeZone: 'Europe/Madrid',
  timeoutSeconds: 540,
  memory: '512MiB',
};

exports.retentionCleanup = onSchedule(
  { schedule: '0 3 * * *', secrets: r2Secrets, ...scheduleOptions },
  async () => {
    await jobs.retentionCleanup();
  }
);

exports.quotaReconcile = onSchedule(
  { schedule: '30 3 * * *', ...scheduleOptions },
  async () => {
    await jobs.quotaReconcile();
  }
);

// Keep admin search fields fresh for newly created events/media instead of
// waiting for the daily reconcile backfill.
exports.backfillEventSearchFields = onDocumentCreated(
  'events/{eventId}',
  async (event) => {
    if (!event.data) return;
    await handlers.backfillEvent(event.params.eventId, event.data.data());
  }
);

exports.backfillMediaSearchFields = onDocumentCreated(
  'events/{eventId}/photos/{photoId}',
  async (event) => {
    if (!event.data) return;
    await handlers.backfillMedia(
      event.params.eventId,
      event.params.photoId,
      event.data.data()
    );
  }
);
