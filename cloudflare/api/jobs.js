import { toMillis } from './invitations.js';
import { roundMB } from './quota.js';

// Conservative free-plan budgets: one run must stay far below the Workers
// subrequest limit and Firestore Spark daily reads/writes (see
// docs/backend.md). Scans paginate with cursors; repeated daily runs
// converge when a backlog exceeds one run's budget.
const PAGE_SIZE = 100;
const BATCH_SIZE = 100;

/**
 * Scheduled jobs (Cloudflare Cron Triggers, free plan). Both are
 * idempotent, bounded per run, and honour dry-run (the default until
 * JOBS_DRY_RUN=false: count and log only, no writes at all — not even
 * audit rows). Bounds are documented in docs/backend.md; repeated daily
 * runs converge if a backlog exceeds one run's budget.
 */
export function createJobs(deps, handlers) {
  const {
    db,
    now = () => Date.now(),
    serverTimestamp,
    timestampFromMillis,
    dryRun = false,
    logger = console,
  } = deps;
  const mediaService = handlers._mediaService;

  async function scanAll(buildQuery, maxDocs) {
    const docs = [];
    let after = null;
    let truncated = false;
    while (docs.length < maxDocs) {
      let query = buildQuery();
      if (after) query = query.startAfter(after);
      const snap = await query.limit(Math.min(PAGE_SIZE, maxDocs - docs.length)).get();
      if (!snap.docs.length) break;
      docs.push(...snap.docs);
      after = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < PAGE_SIZE) break;
      if (docs.length >= maxDocs) truncated = true;
    }
    return { docs, truncated };
  }

  async function applyUpdates(ops) {
    let applied = 0;
    let errors = 0;
    for (let i = 0; i < ops.length; i += BATCH_SIZE) {
      const chunk = ops.slice(i, i + BATCH_SIZE);
      try {
        const batch = db.batch();
        for (const op of chunk) batch.update(op.ref, op.data);
        await batch.commit();
        applied += chunk.length;
      } catch {
        // One vanished doc must not block the rest of the chunk.
        for (const op of chunk) {
          try {
            await op.ref.update(op.data);
            applied += 1;
          } catch {
            errors += 1;
          }
        }
      }
    }
    return { applied, errors };
  }

  /**
   * Daily: retry the deletion queue, then delete media whose expiresAt has
   * passed (object + metadata, same semantics as adminDeleteMedia).
   */
  async function retentionCleanup({
    batchSize = 50,
    maxScan = 500,
    queueBatch = 25,
  } = {}) {
    const nowMs = now();
    if (dryRun) {
      const expired = await handlers._countOf(
        db.collectionGroup('photos').where('expiresAt', '<=', timestampFromMillis(nowMs))
      );
      const queuePending = await handlers._countOf(
        db.collection('deletion_queue').where('status', '==', 'pending')
      );
      const summary = { dryRun: true, expired, queuePending };
      logger.info('retentionCleanup dry-run', summary);
      return summary;
    }

    const summary = {
      dryRun: false,
      queueProcessed: 0,
      queueCompleted: 0,
      scanned: 0,
      skippedPending: 0,
      objectDeleted: 0,
      queued: 0,
      alreadyGone: 0,
      errors: 0,
    };

    const queueSnap = await db
      .collection('deletion_queue')
      .where('status', '==', 'pending')
      .orderBy('createdAt', 'asc')
      .limit(queueBatch)
      .get();
    for (const queueDoc of queueSnap.docs) {
      summary.queueProcessed += 1;
      try {
        const outcome = await mediaService.processQueueItem(queueDoc);
        if (outcome.completed) summary.queueCompleted += 1;
      } catch (error) {
        summary.errors += 1;
        logger.error('deletion queue item failed', {
          queueId: queueDoc.id,
          errorCode: error && error.code ? String(error.code) : 'queue_error',
        });
      }
    }

    // Scan expired media in pages, skipping items already queued (they are
    // handled above) so a stuck queue cannot starve newer expirations.
    const actionable = [];
    let after = null;
    while (actionable.length < batchSize && summary.scanned < maxScan) {
      let query = db
        .collectionGroup('photos')
        .where('expiresAt', '<=', timestampFromMillis(nowMs))
        .orderBy('expiresAt', 'asc');
      if (after) query = query.startAfter(after);
      const snap = await query.limit(PAGE_SIZE).get();
      if (!snap.docs.length) break;
      for (const doc of snap.docs) {
        summary.scanned += 1;
        if (doc.data().deletionPending === true) {
          summary.skippedPending += 1;
        } else if (actionable.length < batchSize) {
          actionable.push(doc);
        }
        if (summary.scanned >= maxScan) break;
      }
      after = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < PAGE_SIZE) break;
    }

    for (const doc of actionable) {
      try {
        const result = await mediaService.deleteMedia({
          eventId: doc.ref.parent.parent.id,
          photoId: doc.id,
          reason: 'retention_expired',
        });
        if (result.objectDeleted) summary.objectDeleted += 1;
        else if (result.queued) summary.queued += 1;
        else if (result.alreadyGone) summary.alreadyGone += 1;
      } catch (error) {
        summary.errors += 1;
        logger.error('retention delete failed', {
          photoId: doc.id,
          errorCode: error && error.code ? String(error.code) : 'retention_error',
        });
      }
    }

    logger.info('retentionCleanup done', summary);
    await handlers
      ._writeAudit(
        { uid: 'system', email: null },
        'retentionCleanup',
        'system',
        null,
        {
          queueProcessed: summary.queueProcessed,
          queueCompleted: summary.queueCompleted,
          objectDeleted: summary.objectDeleted,
          queued: summary.queued,
          errors: summary.errors,
        },
        'success'
      )
      .catch(() => {});
    return summary;
  }

  /**
   * Daily: recompute each host's storage_used from real media metadata and
   * backfill default/search fields legacy documents may lack
   * (emailLower/nameLower/uploaderLower, suspended, plan, status...).
   */
  async function quotaReconcile({
    maxUsers = 1000,
    maxEvents = 1000,
    maxMedia = 5000,
    maxUpdates = 1000,
  } = {}) {
    const [usersScan, eventsScan, mediaScan] = await Promise.all([
      scanAll(() => db.collection('users'), maxUsers),
      scanAll(() => db.collection('events'), maxEvents),
      scanAll(() => db.collectionGroup('photos'), maxMedia),
    ]);

    const eventOwner = new Map();
    const ops = []; // {ref, data, priority} lower priority applied first
    for (const doc of eventsScan.docs) {
      const data = doc.data() || {};
      eventOwner.set(doc.id, data.owner_uid || null);
      const update = {};
      if (typeof data.name === 'string' && data.nameLower !== data.name.trim().toLowerCase()) {
        update.nameLower = data.name.trim().toLowerCase();
      }
      if (!['active', 'closed', 'archived'].includes(data.status)) {
        update.status = 'active';
      }
      if (!['off', 'approval'].includes(data.moderation_mode)) {
        update.moderation_mode = 'off';
      }
      // R2 is the only store for new media (Firebase Storage needs Blaze);
      // legacy events are migrated so guest uploads keep working.
      if (data.media_provider !== 'r2') update.media_provider = 'r2';
      if (toMillis(data.created_at) == null) {
        update.created_at = serverTimestamp();
        update.createdAtBackfilled = true;
      }
      if (Object.keys(update).length) ops.push({ ref: doc.ref, data: update, priority: 1 });
    }

    const storageByOwner = new Map();
    let orphanMedia = 0;
    for (const doc of mediaScan.docs) {
      const data = doc.data() || {};
      const eventId = doc.ref.parent.parent.id;
      const ownerUid = eventOwner.get(eventId);
      const sizeMB = Number(data.sizeMB);
      if (ownerUid) {
        storageByOwner.set(
          ownerUid,
          (storageByOwner.get(ownerUid) || 0) +
            (Number.isFinite(sizeMB) && sizeMB > 0 ? sizeMB : 0)
        );
      } else {
        orphanMedia += 1;
      }
      const update = {};
      if (
        typeof data.uploader === 'string' &&
        data.uploaderLower !== data.uploader.trim().toLowerCase()
      ) {
        update.uploaderLower = data.uploader.trim().toLowerCase();
      }
      if (!['visible', 'hidden', 'pending'].includes(data.status)) {
        update.status = 'visible';
      }
      if (typeof data.featured !== 'boolean') update.featured = false;
      if (Object.keys(update).length) ops.push({ ref: doc.ref, data: update, priority: 2 });
    }

    for (const doc of usersScan.docs) {
      const data = doc.data() || {};
      const update = {};
      if (typeof data.email === 'string' && data.emailLower !== data.email.toLowerCase()) {
        update.emailLower = data.email.toLowerCase();
      }
      if (typeof data.suspended !== 'boolean') update.suspended = false;
      if (typeof data.plan !== 'string' || !data.plan) update.plan = 'beta';
      if (typeof data.role !== 'string' || !data.role) update.role = 'host';
      const limit = Number(data.plan_storage_limit);
      if (!Number.isFinite(limit) || limit < 0) update.plan_storage_limit = 200;
      if (toMillis(data.createdAt) == null) {
        update.createdAt = serverTimestamp();
        update.createdAtBackfilled = true;
      }
      // A truncated media/event scan would produce partial sums: never
      // overwrite storage_used from incomplete data.
      if (!mediaScan.truncated && !eventsScan.truncated) {
        const actualMB = roundMB(storageByOwner.get(doc.id) || 0);
        const storedMB = Number(data.storage_used);
        if (!Number.isFinite(storedMB) || Math.abs(storedMB - actualMB) > 0.001) {
          update.storage_used = actualMB;
        }
      }
      if (Object.keys(update).length) ops.push({ ref: doc.ref, data: update, priority: 0 });
    }

    ops.sort((a, b) => a.priority - b.priority);
    const summary = {
      dryRun,
      usersScanned: usersScan.docs.length,
      eventsScanned: eventsScan.docs.length,
      mediaScanned: mediaScan.docs.length,
      orphanMedia,
      updatesNeeded: ops.length,
      updatesApplied: 0,
      updateErrors: 0,
      truncated:
        usersScan.truncated || eventsScan.truncated || mediaScan.truncated,
      updatesCapped: ops.length > maxUpdates,
      storageSkipped: mediaScan.truncated || eventsScan.truncated,
    };

    if (dryRun) {
      logger.info('quotaReconcile dry-run', summary);
      return summary;
    }

    const { applied, errors } = await applyUpdates(ops.slice(0, maxUpdates));
    summary.updatesApplied = applied;
    summary.updateErrors = errors;
    logger.info('quotaReconcile done', summary);
    await handlers
      ._writeAudit(
        { uid: 'system', email: null },
        'quotaReconcile',
        'system',
        null,
        {
          usersScanned: summary.usersScanned,
          mediaScanned: summary.mediaScanned,
          updatesApplied: summary.updatesApplied,
          orphanMedia: summary.orphanMedia,
        },
        'success'
      )
      .catch(() => {});
    return summary;
  }

  return { retentionCleanup, quotaReconcile };
}

