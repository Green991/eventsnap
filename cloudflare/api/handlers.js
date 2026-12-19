import {
  BackendError,
  failedPrecondition,
  invalidArgument,
  notFound,
} from './errors.js';
import {
  generateCode,
  hashCode,
  isInvitationRedeemable,
} from './invitations.js';
import { normalizeProvider, roundMB } from './quota.js';
import {
  serializeAudit,
  serializeEvent,
  serializeInvitation,
  serializeMedia,
  serializeUser,
} from './serialize.js';
import {
  assertPayload,
  decodeCursor,
  encodeCursor,
  optionalEnum,
  optionalText,
  parseLimit,
  prefixBounds,
  requiredBoolean,
  requiredEnum,
  requiredId,
  requiredIntInRange,
  requiredNumberInRange,
  requireAdmin,
  requireAuth,
  sanitizeDetails,
} from './validation.js';
import { createMediaService } from './media-service.js';

export const EVENT_STATUSES = ['active', 'closed', 'archived'];
export const MEDIA_STATUSES = ['visible', 'hidden', 'pending'];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * All endpoint logic with injected dependencies (Firestore REST client,
 * Identity Toolkit client, R2 bucket binding, clock, timestamp factories)
 * so tests run against in-memory fakes with no credentials.
 * cloudflare/api-worker.js wires the real services. The contract (names,
 * payloads, results, error codes) is unchanged from the retired Cloud
 * Functions callables.
 */
export function createHandlers(deps) {
  const {
    db,
    authAdmin,
    now = () => Date.now(),
    serverTimestamp,
    timestampFromMillis,
    aggregateSum,
    documentIdField,
    pepper = '',
    randomBytes,
    logger = console,
  } = deps;
  const mediaService = createMediaService(deps);
  const resolvePepper = () => (typeof pepper === 'function' ? pepper() : pepper) || '';

  // ---- audit -------------------------------------------------------------
  async function writeAudit(actor, action, targetType, targetId, details, outcome) {
    await db.collection('audit_log').add({
      action,
      actorUid: actor && actor.uid ? actor.uid : 'system',
      actorEmail: actor && actor.email ? actor.email : null,
      targetType: targetType || null,
      targetId: targetId ? String(targetId).slice(0, 256) : null,
      details: sanitizeDetails(details),
      outcome: outcome || 'success',
      createdAt: serverTimestamp(),
    });
  }

  async function auditBestEffort(...args) {
    try {
      await writeAudit(...args);
    } catch (error) {
      // The mutation already happened; losing the audit row must not turn a
      // completed action into a client-visible failure (or lose a freshly
      // created invitation code). It is logged loudly instead.
      logger.error('audit_log write failed', {
        action: args[1],
        errorCode: error && error.code ? String(error.code) : 'audit_error',
      });
    }
  }

  function targetFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return [null, null];
    if (payload.uid) return ['user', payload.uid];
    if (payload.eventId && payload.photoId) {
      return ['media', `${payload.eventId}/${payload.photoId}`];
    }
    if (payload.eventId) return ['event', payload.eventId];
    if (payload.id) return ['invitation', String(payload.id).slice(0, 12)];
    return [null, null];
  }

  /**
   * Wraps an admin endpoint: claim check on every call, strict payload,
   * audit of successful mutations and of denied/failed attempts by
   * authenticated callers. Read-only endpoints audit only denials.
   */
  function adminCallable(action, allowedKeys, execute, { mutation = true } = {}) {
    return async (data, auth) => {
      let actor = null;
      let payload = null;
      try {
        actor = requireAdmin(auth);
        payload = assertPayload(data, allowedKeys);
        const { result, audit } = await execute(payload, actor);
        if (mutation && audit) {
          await auditBestEffort(
            actor,
            action,
            audit.targetType,
            audit.targetId,
            audit.details,
            'success'
          );
        }
        return result;
      } catch (error) {
        const auditActor =
          actor ||
          (auth && auth.uid
            ? { uid: auth.uid, email: (auth.token && auth.token.email) || null }
            : null);
        if (auditActor && (mutation || (error && error.code === 'permission-denied'))) {
          const [targetType, targetId] = targetFromPayload(payload || data);
          await auditBestEffort(
            auditActor,
            action,
            targetType,
            targetId,
            { errorCode: error && error.code ? String(error.code) : 'internal' },
            error && error.code === 'permission-denied' ? 'denied' : 'failed'
          );
        }
        throw error;
      }
    };
  }

  // ---- pagination ----------------------------------------------------------
  async function cursorSnapshot(cursor, collectionName) {
    const decoded = decodeCursor(cursor);
    if (!decoded) return null;
    const ref = decoded.includes('/')
      ? db.doc(decoded)
      : collectionName
        ? db.collection(collectionName).doc(decoded)
        : null;
    if (!ref) throw invalidArgument();
    const snap = await ref.get();
    if (!snap.exists) throw invalidArgument();
    return snap;
  }

  async function runPage(query, { cursor, limit, collectionName, serialize }) {
    let paged = query;
    const after = await cursorSnapshot(cursor, collectionName);
    if (after) paged = paged.startAfter(after);
    const snap = await paged.limit(limit + 1).get();
    const docs = snap.docs.slice(0, limit);
    const items = await serialize(docs);
    return {
      items,
      nextCursor:
        snap.docs.length > limit && docs.length
          ? encodeCursor(docs[docs.length - 1].ref.path)
          : null,
    };
  }

  async function countOf(query) {
    const snap = await query.count().get();
    return snap.data().count || 0;
  }

  // Filtered SUM aggregations over the photos collection group need a
  // composite index (mediaProvider + sizeMB) that does not exist yet and
  // Firestore answers 400. Scan in pages instead: exact totals, no index.
  async function storageTotals(photos) {
    const totals = { total: 0, firebase: 0, r2: 0 };
    let cursor = null;
    for (;;) {
      let query = photos.limit(500);
      if (cursor) query = query.startAfter(cursor);
      const snap = await query.get();
      for (const doc of snap.docs) {
        const data = doc.data() || {};
        const size = Number(data.sizeMB);
        if (!Number.isFinite(size) || size <= 0) continue;
        totals.total += size;
        if (data.mediaProvider === 'firebase') totals.firebase += size;
        else if (data.mediaProvider === 'r2') totals.r2 += size;
      }
      if (snap.docs.length < 500) return totals;
      cursor = snap.docs[snap.docs.length - 1];
    }
  }

  // ---- redeemInvitation ----------------------------------------------------
  async function redeemInvitation(data, auth) {
    const user = requireAuth(auth);
    const payload = assertPayload(data, ['code']);
    if (!user.email) {
      throw failedPrecondition('Tu cuenta no tiene un correo válido.');
    }
    let codeId;
    try {
      codeId = await hashCode(payload.code, resolvePepper());
    } catch {
      // Malformed, unknown, expired, exhausted and revoked codes all return
      // the same generic error: nothing leaks about which codes exist.
      throw failedPrecondition('Código de invitación no válido.');
    }
    const userRef = db.collection('users').doc(user.uid);
    const codeRef = db.collection('invitation_codes').doc(codeId);
    const result = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (userSnap.exists) {
        // Existing hosts keep entering; the code is not consumed.
        return { ok: true, created: false, alreadyHost: true };
      }
      const codeSnap = await tx.get(codeRef);
      if (!codeSnap.exists || !isInvitationRedeemable(codeSnap.data(), now())) {
        throw failedPrecondition('Código de invitación no válido.');
      }
      const code = codeSnap.data();
      const usedCount = (code.usedCount || 0) + 1;
      tx.update(codeRef, {
        usedCount,
        active: usedCount < code.maxUses,
        lastRedeemedAt: serverTimestamp(),
      });
      tx.set(userRef, {
        email: user.email,
        emailLower: user.email.toLowerCase(),
        role: 'host',
        plan: 'beta',
        plan_storage_limit: 200,
        storage_used: 0,
        suspended: false,
        event_active_id: null,
        invitedByCodeId: codeId,
        createdAt: serverTimestamp(),
      });
      return { ok: true, created: true };
    });
    if (result.created) {
      await auditBestEffort(
        user,
        'redeemInvitation',
        'user',
        user.uid,
        { invitationIdPrefix: codeId.slice(0, 12) },
        'success'
      );
    }
    return result;
  }

  // ---- registerHost (open registration, owner decision 2026-12-19) --------
  async function registerHost(data, auth) {
    const user = requireAuth(auth);
    assertPayload(data, []);
    if (!user.email) {
      throw failedPrecondition('Tu cuenta no tiene un correo válido.');
    }
    const userRef = db.collection('users').doc(user.uid);
    const result = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (userSnap.exists) return { ok: true, created: false, alreadyHost: true };
      tx.set(userRef, {
        email: user.email,
        emailLower: user.email.toLowerCase(),
        role: 'host',
        plan: 'free',
        plan_storage_limit: 200,
        max_events: 1,
        storage_used: 0,
        suspended: false,
        event_active_id: null,
        createdAt: serverTimestamp(),
      });
      return { ok: true, created: true };
    });
    if (result.created) {
      await auditBestEffort(user, 'registerHost', 'user', user.uid, {}, 'success');
    }
    return result;
  }

  // ---- summary ---------------------------------------------------------------
  const labeled = async (label, promise) => {
    try { return await promise; } catch (error) {
      throw new BackendError('internal',
        `Resumen: falló ${label}: ${error?.message || error?.code || 'error'}`);
    }
  };

  const adminGetSummary = adminCallable(
    'adminGetSummary',
    [],
    async () => {
      const users = db.collection('users');
      const events = db.collection('events');
      const photos = db.collectionGroup('photos');
      const [
        userCount,
        suspendedUsers,
        eventCount,
        closedEvents,
        archivedEvents,
        media,
        photoCount,
        imageCount,
        videos,
        pendingMedia,
        hiddenMedia,
        storage,
        activeInvitations,
      ] = await Promise.all([
        labeled('users', countOf(users)),
        labeled('suspendedUsers', countOf(users.where('suspended', '==', true))),
        labeled('events', countOf(events)),
        labeled('closedEvents', countOf(events.where('status', '==', 'closed'))),
        labeled('archivedEvents', countOf(events.where('status', '==', 'archived'))),
        labeled('media', countOf(photos)),
        labeled('photoCount', countOf(photos.where('type', '==', 'photo'))),
        labeled('imageCount', countOf(photos.where('type', '==', 'image'))),
        labeled('videos', countOf(photos.where('type', '==', 'video'))),
        labeled('pendingMedia', countOf(photos.where('status', '==', 'pending'))),
        labeled('hiddenMedia', countOf(photos.where('status', '==', 'hidden'))),
        labeled('storage', storageTotals(photos)),
        labeled('activeInvitations', (async () => {
          // Scan instead of a two-field count: avoids depending on the
          // active+expiresAt composite index being built.
          const snap = await db.collection('invitation_codes').limit(1000).get();
          const nowMs = now();
          return snap.docs.filter((doc) => {
            const data = doc.data() || {};
            if (data.active !== true) return false;
            const expires = data.expiresAt;
            const ms = expires instanceof Date ? expires.getTime()
              : typeof expires === 'number' ? expires
              : expires?.seconds ? expires.seconds * 1000 : null;
            return ms === null || ms > nowMs;
          }).length;
        })()),
      ]);
      return {
        result: {
          users: userCount,
          suspendedUsers,
          events: eventCount,
          // Legacy events without status are active, so active is derived
          // instead of counting status == 'active' (which would miss them).
          activeEvents: Math.max(0, eventCount - closedEvents - archivedEvents),
          media,
          images: photoCount + imageCount,
          videos,
          storageMB: roundMB(storage.total),
          storageByProvider: {
            firebase: roundMB(storage.firebase),
            r2: roundMB(storage.r2),
            unknown: roundMB(Math.max(0, storage.total - storage.firebase - storage.r2)),
          },
          pendingMedia,
          hiddenMedia,
          activeInvitations,
          generatedAt: new Date(now()).toISOString(),
        },
      };
    },
    { mutation: false }
  );

  // ---- lists -----------------------------------------------------------------
  const adminListUsers = adminCallable(
    'adminListUsers',
    ['query', 'cursor', 'limit'],
    async (payload) => {
      const limit = parseLimit(payload.limit);
      const bounds = prefixBounds(payload.query);
      const users = db.collection('users');
      const query = bounds
        ? users
            .where('emailLower', '>=', bounds.start)
            .where('emailLower', '<', bounds.end)
            .orderBy('emailLower')
        : users.orderBy('createdAt', 'desc');
      const page = await runPage(query, {
        cursor: payload.cursor,
        limit,
        collectionName: 'users',
        serialize: (docs) => docs.map((doc) => serializeUser(doc.id, doc.data())),
      });
      return { result: page };
    },
    { mutation: false }
  );

  const adminListEvents = adminCallable(
    'adminListEvents',
    ['query', 'status', 'cursor', 'limit'],
    async (payload) => {
      const limit = parseLimit(payload.limit);
      const status = optionalEnum(payload.status, EVENT_STATUSES);
      const bounds = prefixBounds(payload.query);
      let query = db.collection('events');
      if (status) query = query.where('status', '==', status);
      if (bounds) {
        // Slug-shaped queries (with hyphens) search the slug; anything else
        // searches the backfilled nameLower prefix.
        const field = /^[a-z0-9]+(-[a-z0-9]+)+$/.test(bounds.query)
          ? 'slug'
          : 'nameLower';
        query = query
          .where(field, '>=', bounds.start)
          .where(field, '<', bounds.end)
          .orderBy(field);
      } else {
        query = query.orderBy('created_at', 'desc');
      }
      const page = await runPage(query, {
        cursor: payload.cursor,
        limit,
        collectionName: 'events',
        serialize: (docs) => docs.map((doc) => serializeEvent(doc.id, doc.data())),
      });
      return { result: page };
    },
    { mutation: false }
  );

  const adminListMedia = adminCallable(
    'adminListMedia',
    ['query', 'status', 'eventId', 'cursor', 'limit'],
    async (payload) => {
      const limit = parseLimit(payload.limit);
      const status = optionalEnum(payload.status, MEDIA_STATUSES);
      const bounds = prefixBounds(payload.query);
      const eventId =
        payload.eventId === undefined || payload.eventId === null || payload.eventId === ''
          ? null
          : requiredId(payload.eventId);
      let query = eventId
        ? db.collection('events').doc(eventId).collection('photos')
        : db.collectionGroup('photos');
      if (status) query = query.where('status', '==', status);
      if (bounds) {
        query = query
          .where('uploaderLower', '>=', bounds.start)
          .where('uploaderLower', '<', bounds.end)
          .orderBy('uploaderLower');
      } else {
        query = query.orderBy('createdAt', 'desc');
      }
      const page = await runPage(query, {
        cursor: payload.cursor,
        limit,
        collectionName: null,
        serialize: async (docs) => {
          const eventIds = [
            ...new Set(docs.map((doc) => doc.ref.parent.parent.id)),
          ];
          const names = new Map();
          await Promise.all(
            eventIds.map(async (id) => {
              const snap = await db.collection('events').doc(id).get();
              names.set(id, snap.exists ? snap.data().name || null : null);
            })
          );
          return docs.map((doc) =>
            serializeMedia(
              doc.id,
              doc.ref.parent.parent.id,
              doc.data(),
              names.get(doc.ref.parent.parent.id) || null
            )
          );
        },
      });
      return { result: page };
    },
    { mutation: false }
  );

  const adminListInvitations = adminCallable(
    'adminListInvitations',
    ['cursor', 'limit'],
    async (payload) => {
      const page = await runPage(
        db.collection('invitation_codes').orderBy('createdAt', 'desc'),
        {
          cursor: payload.cursor,
          limit: parseLimit(payload.limit),
          collectionName: 'invitation_codes',
          serialize: (docs) =>
            docs.map((doc) => serializeInvitation(doc.id, doc.data())),
        }
      );
      return { result: page };
    },
    { mutation: false }
  );

  const adminListAudit = adminCallable(
    'adminListAudit',
    ['cursor', 'limit'],
    async (payload) => {
      const page = await runPage(
        db.collection('audit_log').orderBy('createdAt', 'desc'),
        {
          cursor: payload.cursor,
          limit: parseLimit(payload.limit),
          collectionName: 'audit_log',
          serialize: (docs) => docs.map((doc) => serializeAudit(doc.id, doc.data())),
        }
      );
      return { result: page };
    },
    { mutation: false }
  );

  // ---- user mutations ----------------------------------------------------------
  const adminSetUserQuota = adminCallable(
    'adminSetUserQuota',
    ['uid', 'planStorageLimitMB', 'plan', 'maxEvents'],
    async (payload, actor) => {
      const uid = requiredId(payload.uid);
      const limitMB = requiredNumberInRange(payload.planStorageLimitMB, 0, 102400);
      let plan = null;
      if (payload.plan !== undefined && payload.plan !== null && payload.plan !== '') {
        plan = optionalText(payload.plan, { maxLength: 32 });
        if (!plan || !/^[a-z0-9][a-z0-9_-]*$/i.test(plan)) throw invalidArgument();
        plan = plan.toLowerCase();
      }
      const ref = db.collection('users').doc(uid);
      const snap = await ref.get();
      if (!snap.exists) throw notFound();
      const update = {
        plan_storage_limit: roundMB(limitMB),
        quotaUpdatedAt: serverTimestamp(),
        quotaUpdatedBy: actor.uid,
      };
      if (plan) update.plan = plan;
      if (payload.maxEvents !== undefined && payload.maxEvents !== null) {
        const maxEvents = requiredNumberInRange(payload.maxEvents, 0, 1000);
        if (!Number.isInteger(maxEvents)) throw invalidArgument();
        update.max_events = maxEvents;
      }
      await ref.update(update);
      return {
        result: { ok: true, uid, planStorageLimitMB: update.plan_storage_limit, plan: plan || snap.data().plan || 'beta', maxEvents: update.max_events ?? null },
        audit: {
          targetType: 'user',
          targetId: uid,
          details: { planStorageLimitMB: update.plan_storage_limit, plan: plan || undefined },
        },
      };
    }
  );

  const adminSetUserSuspended = adminCallable(
    'adminSetUserSuspended',
    ['uid', 'suspended', 'reason'],
    async (payload, actor) => {
      const uid = requiredId(payload.uid);
      const suspended = requiredBoolean(payload.suspended);
      const reason = optionalText(payload.reason, { maxLength: 200 });
      if (suspended && uid === actor.uid) {
        throw failedPrecondition('No puedes suspender tu propia cuenta.');
      }
      const ref = db.collection('users').doc(uid);
      const snap = await ref.get();
      if (!snap.exists) throw notFound();
      try {
        await authAdmin.updateUser(uid, { disabled: suspended });
        if (suspended) await authAdmin.revokeRefreshTokens(uid);
      } catch (error) {
        if (!error || error.code !== 'auth/user-not-found') {
          throw new BackendError('internal', 'No se pudo completar la acción.');
        }
        // Profile without an Auth user: still record the suspension state.
      }
      await ref.update({
        suspended,
        suspendedAt: suspended ? serverTimestamp() : null,
        suspendedBy: suspended ? actor.uid : null,
        suspensionReason: suspended ? reason : null,
      });
      // Mirror onto the host's events so the R2 Worker (which can only read
      // the public-by-id event document, not private users) also stops
      // signing/completing guest uploads for a suspended host.
      const owned = await db.collection('events')
        .where('owner_uid', '==', uid).get();
      for (let i = 0; i < owned.docs.length; i += 100) {
        const batch = db.batch();
        for (const doc of owned.docs.slice(i, i + 100)) {
          batch.update(doc.ref, { owner_suspended: suspended });
        }
        await batch.commit();
      }
      return {
        result: { ok: true, uid, suspended },
        audit: {
          targetType: 'user',
          targetId: uid,
          details: { suspended, reason: reason || undefined },
        },
      };
    }
  );

  // ---- event / media mutations ---------------------------------------------------
  const adminSetEventStatus = adminCallable(
    'adminSetEventStatus',
    ['eventId', 'status'],
    async (payload, actor) => {
      const eventId = requiredId(payload.eventId);
      const status = requiredEnum(payload.status, EVENT_STATUSES);
      const ref = db.collection('events').doc(eventId);
      const snap = await ref.get();
      if (!snap.exists) throw notFound();
      const update = {
        status,
        statusUpdatedAt: serverTimestamp(),
        statusUpdatedBy: actor.uid,
      };
      if (typeof snap.data().name === 'string' && !snap.data().nameLower) {
        update.nameLower = snap.data().name.trim().toLowerCase();
      }
      await ref.update(update);
      return {
        result: { ok: true, eventId, status },
        audit: { targetType: 'event', targetId: eventId, details: { status } },
      };
    }
  );

  const adminSetMediaStatus = adminCallable(
    'adminSetMediaStatus',
    ['eventId', 'photoId', 'status'],
    async (payload, actor) => {
      const eventId = requiredId(payload.eventId);
      const photoId = requiredId(payload.photoId);
      const status = requiredEnum(payload.status, MEDIA_STATUSES);
      const ref = db
        .collection('events')
        .doc(eventId)
        .collection('photos')
        .doc(photoId);
      const snap = await ref.get();
      if (!snap.exists) throw notFound();
      if (snap.data().deletionPending === true && status !== 'hidden') {
        throw failedPrecondition(
          'Este medio está pendiente de borrado y no puede mostrarse.'
        );
      }
      const update = {
        status,
        statusUpdatedAt: serverTimestamp(),
        statusUpdatedBy: actor.uid,
      };
      if (typeof snap.data().uploader === 'string' && !snap.data().uploaderLower) {
        update.uploaderLower = snap.data().uploader.trim().toLowerCase();
      }
      await ref.update(update);
      return {
        result: { ok: true, eventId, photoId, status },
        audit: {
          targetType: 'media',
          targetId: `${eventId}/${photoId}`,
          details: { status },
        },
      };
    }
  );

  const adminDeleteMedia = adminCallable(
    'adminDeleteMedia',
    ['eventId', 'photoId'],
    async (payload) => {
      const eventId = requiredId(payload.eventId);
      const photoId = requiredId(payload.photoId);
      const result = await mediaService.deleteMedia({
        eventId,
        photoId,
        reason: 'admin_delete',
        throwIfMissing: true,
      });
      return {
        result: {
          ok: true,
          objectDeleted: result.objectDeleted === true,
          queued: result.queued === true,
        },
        audit: {
          targetType: 'media',
          targetId: `${eventId}/${photoId}`,
          details: {
            objectDeleted: result.objectDeleted === true,
            queued: result.queued === true,
            errorCode: result.errorCode || undefined,
          },
        },
      };
    }
  );

  // ---- invitations ---------------------------------------------------------------
  const adminCreateInvitation = adminCallable(
    'adminCreateInvitation',
    ['maxUses', 'expiresInDays', 'label'],
    async (payload, actor) => {
      const maxUses = requiredIntInRange(payload.maxUses, 1, 1000);
      const expiresInDays = requiredIntInRange(payload.expiresInDays, 1, 365);
      const label = optionalText(payload.label, { maxLength: 80 });
      const expiresAtMs = now() + expiresInDays * DAY_MS;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateCode(randomBytes);
        const id = await hashCode(code, resolvePepper());
        const ref = db.collection('invitation_codes').doc(id);
        try {
          await db.runTransaction(async (tx) => {
            const existing = await tx.get(ref);
            if (existing.exists) {
              const collision = new Error('invitation id collision');
              collision.code = 'invitation-collision';
              throw collision;
            }
            tx.set(ref, {
              label,
              maxUses,
              usedCount: 0,
              active: true,
              revoked: false,
              expiresAt: timestampFromMillis(expiresAtMs),
              createdAt: serverTimestamp(),
              createdBy: actor.uid,
              createdByEmail: actor.email,
            });
          });
          return {
            // The plain code exists only in this response; Firestore holds
            // just its SHA-256 hash as the document id.
            result: {
              id,
              code,
              maxUses,
              expiresAt: new Date(expiresAtMs).toISOString(),
            },
            audit: {
              targetType: 'invitation',
              targetId: id.slice(0, 12),
              details: { maxUses, expiresInDays, label: label || undefined },
            },
          };
        } catch (error) {
          if (!error || error.code !== 'invitation-collision') throw error;
        }
      }
      throw new BackendError('internal', 'No se pudo completar la acción.');
    }
  );

  async function resolveInvitationRef(id) {
    if (/^[a-f0-9]{64}$/.test(id)) {
      return db.collection('invitation_codes').doc(id);
    }
    if (/^[a-f0-9]{8,63}$/.test(id)) {
      // adminListInvitations exposes only a 12-char prefix; resolve it here.
      const snap = await db
        .collection('invitation_codes')
        .orderBy(documentIdField)
        .startAt(id)
        .endAt(`${id}\uf8ff`)
        .limit(2)
        .get();
      if (snap.docs.length === 0) throw notFound();
      if (snap.docs.length > 1) {
        throw failedPrecondition('Identificador ambiguo; usa el id completo.');
      }
      return snap.docs[0].ref;
    }
    throw invalidArgument();
  }

  const adminRevokeInvitation = adminCallable(
    'adminRevokeInvitation',
    ['id'],
    async (payload, actor) => {
      const id = requiredId(payload.id, { maxLength: 64 });
      const ref = await resolveInvitationRef(id);
      const snap = await ref.get();
      if (!snap.exists) throw notFound();
      if (snap.data().revoked !== true) {
        await ref.update({
          revoked: true,
          active: false,
          revokedAt: serverTimestamp(),
          revokedBy: actor.uid,
        });
      }
      return {
        result: { ok: true, id: ref.id.slice(0, 12), revoked: true },
        audit: {
          targetType: 'invitation',
          targetId: ref.id.slice(0, 12),
          details: { revoked: true },
        },
      };
    }
  );

  // ---- create-triggers backfill -----------------------------------------------------
  async function backfillEvent(eventId, data = {}) {
    const update = {};
    if (typeof data.name === 'string' && data.nameLower !== data.name.trim().toLowerCase()) {
      update.nameLower = data.name.trim().toLowerCase();
    }
    if (!EVENT_STATUSES.includes(data.status)) update.status = 'active';
    if (!['off', 'approval'].includes(data.moderation_mode)) {
      update.moderation_mode = 'off';
    }
    if (Object.keys(update).length) {
      await db.collection('events').doc(eventId).update(update);
    }
    return update;
  }

  async function backfillMedia(eventId, photoId, data = {}) {
    const update = {};
    if (
      typeof data.uploader === 'string' &&
      data.uploaderLower !== data.uploader.trim().toLowerCase()
    ) {
      update.uploaderLower = data.uploader.trim().toLowerCase();
    }
    if (Object.keys(update).length) {
      await db
        .collection('events')
        .doc(eventId)
        .collection('photos')
        .doc(photoId)
        .update(update);
    }
    return update;
  }


  // ---- álbum compartido con PIN (owner decision 2026-12-19) ----------------
  // PIN hash lives in album_pins/{eventId} (rules deny all clients; only this
  // Worker via service account). Event doc only carries album_enabled.
  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function albumSetPin(data, auth) {
    const user = requireAuth(auth);
    const payload = assertPayload(data, ['eventId', 'enabled', 'pin']);
    const eventId = requiredId(payload.eventId, 'eventId');
    const enabled = requiredBoolean(payload.enabled, 'enabled');
    const eventSnap = await db.collection('events').doc(eventId).get();
    if (!eventSnap.exists) throw notFound('Evento no encontrado.');
    if (eventSnap.data().owner_uid !== user.uid) {
      throw new BackendError('permission-denied', 'Este evento no es tuyo.');
    }
    if (enabled) {
      const pin = String(payload.pin || '');
      if (!/^\d{4,8}$/.test(pin)) {
        throw invalidArgument('El PIN debe tener entre 4 y 8 dígitos.');
      }
      const salt = await sha256Hex(`${eventId}:${now()}:${Math.random()}`);
      await db.collection('album_pins').doc(eventId).set({
        pinHash: await sha256Hex(`${salt}:${pin}`), salt, updatedAt: serverTimestamp(),
      });
    }
    await db.collection('events').doc(eventId).update({ album_enabled: enabled });
    await auditBestEffort(user, 'albumSetPin', 'event', eventId, { enabled }, 'success');
    return { ok: true, enabled };
  }
  async function albumList(data) {
    const payload = assertPayload(data, ['slug', 'pin']);
    const slug = String(payload.slug || '').trim().toLowerCase();
    const pin = String(payload.pin || '');
    if (!slug || !/^\d{4,8}$/.test(pin)) throw invalidArgument('PIN no válido.');
    const slugSnap = await db.collection('slugs').doc(slug).get();
    if (!slugSnap.exists) throw notFound('Álbum no encontrado.');
    const eventId = slugSnap.data().eventId;
    const eventSnap = await db.collection('events').doc(eventId).get();
    if (!eventSnap.exists || eventSnap.data().album_enabled !== true) {
      throw notFound('Este álbum no está disponible.');
    }
    const pinSnap = await db.collection('album_pins').doc(eventId).get();
    if (!pinSnap.exists) throw notFound('Este álbum no está disponible.');
    const { pinHash, salt } = pinSnap.data();
    if ((await sha256Hex(`${salt}:${pin}`)) !== pinHash) {
      throw new BackendError('permission-denied', 'PIN incorrecto.');
    }
    const snap = await db.collection('events').doc(eventId).collection('photos').limit(500).get();
    const media = snap.docs
      .map((doc) => serializeMedia(doc.id, eventId, doc.data()))
      .filter((m) => m.status === 'visible' && m.url)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return { ok: true, eventName: eventSnap.data().name || 'Evento', media };
  }

  return {
    albumSetPin,
    albumList,
    redeemInvitation,
    registerHost,
    adminGetSummary,
    adminListUsers,
    adminListEvents,
    adminListMedia,
    adminSetUserQuota,
    adminSetUserSuspended,
    adminSetEventStatus,
    adminSetMediaStatus,
    adminDeleteMedia,
    adminCreateInvitation,
    adminRevokeInvitation,
    adminListInvitations,
    adminListAudit,
    backfillEvent,
    backfillMedia,
    // Exposed for the scheduled jobs (same audit + delete semantics).
    _mediaService: mediaService,
    _writeAudit: writeAudit,
    _countOf: countOf,
    _normalizeProvider: normalizeProvider,
  };
}


