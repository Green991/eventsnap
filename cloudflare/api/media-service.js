import { notFound } from './errors.js';
import { sha256Hex } from './invitations.js';
import { isSafeMediaPath, normalizeProvider, storageAfterDelete } from './quota.js';

/**
 * Deletes media objects + metadata. Shared by adminDeleteMedia, the
 * retention job and deletion-queue retries so all three behave identically:
 * - R2 object deleted via the bucket binding -> metadata deleted, owner
 *   storage_used adjusted (>= 0) in the same transaction.
 * - Object not deleted (legacy Firebase Storage media, unknown provider,
 *   unsafe path, missing binding, provider error) -> metadata kept, hidden
 *   + deletionPending, and a deterministic deletion_queue doc records the
 *   pending work. Legacy Storage objects are never deleted from here:
 *   Firebase Storage is no longer a dependency (Spark cannot serve the
 *   existing bucket and Blaze is out of scope), so those queue for manual
 *   handling instead of pretending. Nothing is silently orphaned.
 */
export function createMediaService(deps) {
  const {
    db,
    r2Bucket = null,
    serverTimestamp,
    increment,
    logger = console,
  } = deps;

  async function queueRefFor(eventId, photoId) {
    const id = await sha256Hex(`${eventId}/${photoId}`);
    return db.collection('deletion_queue').doc(id);
  }

  async function deleteObject({ eventId, path, provider }) {
    if (!isSafeMediaPath(path, eventId)) {
      return { deleted: false, errorCode: 'unsafe_path' };
    }
    if (provider === 'firebase') {
      return { deleted: false, errorCode: 'legacy_storage_queued' };
    }
    if (provider === 'r2') {
      if (!r2Bucket || typeof r2Bucket.delete !== 'function') {
        return { deleted: false, errorCode: 'r2_not_configured' };
      }
      await r2Bucket.delete(path);
      return { deleted: true };
    }
    return { deleted: false, errorCode: 'unknown_provider' };
  }

  async function queueDeletion({ eventId, photoId, photoRef, data, ownerUid, errorCode, reason }) {
    const queueRef = await queueRefFor(eventId, photoId);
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
    // If this transaction fails, a retry is safe (R2 delete of a missing
    // key succeeds) and quotaReconcile is the backstop.
    const queueRef = await queueRefFor(eventId, photoId);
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
      tx.delete(queueRef);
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
