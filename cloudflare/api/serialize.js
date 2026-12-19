import { toMillis } from './invitations.js';
import { normalizeProvider, roundMB } from './quota.js';

export function isoOrNull(value) {
  const ms = toMillis(value);
  return ms == null ? null : new Date(ms).toISOString();
}

export function numberOr(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export function serializeUser(uid, data = {}) {
  return {
    uid,
    email: typeof data.email === 'string' ? data.email : null,
    role: typeof data.role === 'string' ? data.role : 'host',
    plan: typeof data.plan === 'string' ? data.plan : 'beta',
    planStorageLimitMB: numberOr(
      data.plan_storage_limit ?? data.planStorageLimitMB,
      200
    ),
    storageUsedMB: roundMB(numberOr(data.storage_used ?? data.storageUsedMB, 0)),
    maxEvents: (() => { const n = Number(data.max_events); return Number.isInteger(n) && n >= 0 ? n : 2; })(),
    suspended: data.suspended === true,
    createdAt: isoOrNull(data.createdAt ?? data.created_at),
  };
}

export function serializeEvent(id, data = {}) {
  return {
    id,
    name: typeof data.name === 'string' ? data.name : null,
    slug: typeof data.slug === 'string' ? data.slug : null,
    ownerUid: typeof data.owner_uid === 'string' ? data.owner_uid : null,
    // Legacy events without status are active (Phase 1 model).
    status: ['active', 'closed', 'archived'].includes(data.status)
      ? data.status
      : 'active',
    theme: typeof data.theme === 'string' ? data.theme : null,
    eventDate: typeof data.event_date === 'string' ? data.event_date : null,
    mediaProvider: normalizeProvider(data.media_provider),
    createdAt: isoOrNull(data.created_at ?? data.createdAt),
  };
}

export function serializeMedia(id, eventId, data = {}, eventName = null) {
  return {
    id,
    eventId,
    eventName,
    url: typeof data.url === 'string' ? data.url : null,
    type: typeof data.type === 'string' ? data.type : null,
    // Legacy media without status is visible (Phase 1 model).
    status: ['visible', 'hidden', 'pending'].includes(data.status)
      ? data.status
      : 'visible',
    featured: data.featured === true,
    uploader: typeof data.uploader === 'string' ? data.uploader : null,
    sizeMB: roundMB(numberOr(data.sizeMB, 0)),
    mediaProvider: normalizeProvider(data.mediaProvider),
    path: typeof data.path === 'string' ? data.path : null,
    createdAt: isoOrNull(data.createdAt),
    expiresAt: isoOrNull(data.expiresAt),
  };
}

export function serializeInvitation(id, data = {}) {
  return {
    // Only a prefix of the hash leaves the server; adminRevokeInvitation
    // accepts this prefix (or the full id returned at creation time).
    id: id.slice(0, 12),
    label: typeof data.label === 'string' ? data.label : null,
    maxUses: numberOr(data.maxUses, 0),
    usedCount: numberOr(data.usedCount, 0),
    expiresAt: isoOrNull(data.expiresAt),
    revoked: data.revoked === true,
    createdAt: isoOrNull(data.createdAt),
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : null,
  };
}

export function serializeAudit(id, data = {}) {
  return {
    id,
    action: typeof data.action === 'string' ? data.action : null,
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : null,
    actorEmail: typeof data.actorEmail === 'string' ? data.actorEmail : null,
    targetType: typeof data.targetType === 'string' ? data.targetType : null,
    targetId: typeof data.targetId === 'string' ? data.targetId : null,
    details:
      data.details && typeof data.details === 'object' && !Array.isArray(data.details)
        ? data.details
        : {},
    createdAt: isoOrNull(data.createdAt),
  };
}

