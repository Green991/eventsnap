'use strict';

const crypto = require('node:crypto');
const { notFound } = require('./errors');
const { isSafeMediaPath, normalizeProvider, storageAfterDelete } = require('./quota');
const { signR2DeleteRequest } = require('./sigv4');

/**
 * Deletes media objects + metadata. Shared by adminDeleteMedia, the
 * retention job and deletion-queue retries so all three behave identically:
 * - object deleted  -> metadata deleted, owner storage_used adjusted (>= 0)
 * - object not deleted (R2 not configured, provider unknown, unsafe path,
 *   provider error) -> metadata kept, hidden + deletionPending, and a
 *   deterministic deletion_queue doc records the pending work. Nothing is
 *   silently orphaned.
 */
function createMediaService(deps) {
  const {
    db,
    bucket = null,
    r2Config = null,
    fetchImpl = (...args) => fetch(...args),
    now = () => Date.now(),
    serverTimestamp,
    increment,
    logger = console,
  } = deps;

  function queueRefFor(eventId, photoId) {
    const id = crypto
      .createHash('sha256')
      .update(`${eventId}/${photoId}`, 'utf8')
      .digest('hex');
    return db.collection('deletion_queue').doc(id);
  }

  async function deleteObject({ eventId, path, provider }) {
    if (!isSafeMediaPath(path, eventId)) {
      return { deleted: false, errorCode: 'unsafe_path' };
    }
    if (provider === 'firebase') {
      if (!bucket) return { deleted: false, errorCode: 'storage_not_configured' };
      await bucket.file(path).delete({ ignoreNotFound: true });
      return { deleted: true };
    }
    if (provider === 'r2') {
      const config = typeof r2Config === 'function' ? r2Config() : r2Config;
      if (!config) return { deleted: false, errorCode: 'r2_not_configured' };
      const signed = signR2DeleteRequest({
        accountId: config.accountId,
        bucket: config.bucket,
        key: path,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        date: new Date(now()),
      });
      const response = await fetchImpl(signed.url, {
        method: signed.method,
        headers: signed.headers,
      });
      if ([200, 204, 404].includes(response.status)) return { deleted: true };
      return { deleted: false, errorCode: `r2_delete_failed_${response.status}` };
    }
    return { deleted: false, errorCode: 'unknown_provider' };
  }

  async function queueDeletion({ eventId, photoId, photoRef, data, ownerUid, errorCode, reason }) {
    const queueRef = queueRefFor(eventId, photoId);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(queueRef);
      const previous = existing.exists ? existing.data() : {};
      tx.set(queueRef, {
        eventId,
        photoId,
        ownerUid: ownerUid || null,
        path: typeof data.path === 'string' ? data.path : null,
        provider: normalizeProvider(data.mediaProvider),
        sizeMB: Number(data.sizeMB) || 0,
        status: 'pending',
        reason: previous.reason || reason || 'admin_delete',
        lastErrorCode: errorCode,
        attempts: (Number(previous.attempts) || 0) + 1,
        createdAt: previous.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (photoRef) {
        tx.update(photoRef, {
          status: 'hidden',
          deletionPending: true,
          deletionQueuedAt: serverTimestamp(),
        });
      }
    });
    return { ok: true, objectDeleted: false, queued: true, errorCode };
  }

  async function deleteMedia({ eventId, photoId, reason = 'admin_delete', throwIfMissing = false }) {
    const photoRef = db
      .collection('events')
      .doc(eventId)
      .collection('photos')
      .doc(photoId);
    const photoSnap = await photoRef.get();
    if (!photoSnap.exists) {
      if (throwIfMissing) throw notFound();
      return { ok: true, objectDeleted: false, queued: false, alreadyGone: true };
    }
    const data = photoSnap.data() || {};
    const eventSnap = await db.collection('events').doc(eventId).get();
    const ownerUid = eventSnap.exists ? eventSnap.data().owner_uid || null : null;

    let outcome;
    try {
      outcome = await deleteObject({
        eventId,
        path: data.path,
        provider: normalizeProvider(data.mediaProvider),
      });
    } catch (error) {
      logger.error('media object delete failed', {
        eventId,
        photoId,
        errorCode: error && error.code ? String(error.code) : 'delete_error',
      });
      outcome = { deleted: false, errorCode: 'delete_error' };
    }

    if (!outcome.deleted) {
      return queueDeletion({
        eventId,
        photoId,
        photoRef,
        data,
        ownerUid,
        errorCode: outcome.errorCode,
        reason,
      });
    }

    // Object is gone: remove metadata and give the quota back atomically.
    // If this transaction fails, a retry is safe (object delete is
    // ignoreNotFound / 404-tolerant) and quotaReconcile is the backstop.
    await db.runTransaction(async (tx) => {
      const freshPhoto = await tx.get(photoRef);
      if (!freshPhoto.exists) return;
      const freshData = freshPhoto.data() || {};
      let userSnap = null;
      let userRef = null;
      if (ownerUid) {
        userRef = db.collection('users').doc(ownerUid);
        userSnap = await tx.get(userRef);
      }
      tx.delete(photoRef);
      tx.delete(queueRefFor(eventId, photoId));
      if (userSnap && userSnap.exists) {
        tx.update(userRef, {
          storage_used: storageAfterDelete(
            userSnap.data().storage_used,
            freshData.sizeMB
          ),
        });
      }
    });
    return { ok: true, objectDeleted: true, queued: false };
  }

  /** Retries one deletion_queue doc (used by the retention job). */
  async function processQueueItem(queueSnap) {
    const item = queueSnap.data() || {};
    const { eventId, photoId } = item;
    if (!eventId || !photoId) {
      await queueSnap.ref.update({
        status: 'failed',
        lastErrorCode: 'invalid_queue_item',
        updatedAt: serverTimestamp(),
      });
      return { completed: false, queued: false, failed: true };
    }
    const photoRef = db
      .collection('events')
      .doc(eventId)
      .collection('photos')
      .doc(photoId);
    const photoSnap = await photoRef.get();
    if (photoSnap.exists) {
      const result = await deleteMedia({ eventId, photoId, reason: item.reason || 'queue_retry' });
      return {
        completed: result.objectDeleted === true,
        queued: result.queued === true,
        failed: false,
      };
    }
    // Metadata already gone: delete the object from the queue record alone.
    let outcome;
    try {
      outcome = await deleteObject({
        eventId,
        path: item.path,
        provider: normalizeProvider(item.provider),
      });
    } catch {
      outcome = { deleted: false, errorCode: 'delete_error' };
    }
    if (outcome.deleted) {
      await queueSnap.ref.delete();
      return { completed: true, queued: false, failed: false };
    }
    await queueSnap.ref.update({
      lastErrorCode: outcome.errorCode,
      attempts: increment ? increment(1) : (item.attempts || 0) + 1,
      updatedAt: serverTimestamp(),
    });
    return { completed: false, queued: true, failed: false };
  }

  return { deleteMedia, processQueueItem, queueRefFor };
}

module.exports = { createMediaService };
