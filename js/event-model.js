// Shared Phase 1 product model: event lifecycle, moderation and media state.
//
// Legacy documents may not have the Phase 1 fields. The defaults are chosen
// to preserve the pre-Phase-1 behaviour without weakening the new rules:
// - event without `status` is active;
// - event without `moderation_mode` does not require approval;
// - media without `status` is visible;
// - media without `featured` is not featured.
// New writes always include the fields, and Firestore rules enforce that
// guests cannot create hidden/featured media or bypass approval mode.

export const EVENT_STATUSES = ['active', 'closed', 'archived'];
export const MODERATION_MODES = ['off', 'approval'];
export const MEDIA_STATUSES = ['visible', 'hidden', 'pending'];

export function normalizeEventStatus(event) {
  return EVENT_STATUSES.includes(event?.status) ? event.status : 'active';
}

export function normalizeModerationMode(event) {
  return MODERATION_MODES.includes(event?.moderation_mode)
    ? event.moderation_mode
    : 'off';
}

export function normalizeMediaStatus(media) {
  return MEDIA_STATUSES.includes(media?.status) ? media.status : 'visible';
}

export function isFeatured(media) {
  return media?.featured === true;
}

export function canGuestUpload(event) {
  return normalizeEventStatus(event) === 'active';
}

export function initialMediaStatus(event) {
  return normalizeModerationMode(event) === 'approval' ? 'pending' : 'visible';
}

export function isWallVisible(media) {
  return normalizeMediaStatus(media) === 'visible';
}

export function isValidEventDate(value) {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

export function formatEventDateEs(value) {
  if (!value || !isValidEventDate(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('es-ES', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export function quotaLevel(usedMb, limitMb) {
  const used = Number(usedMb);
  const limit = Number(limitMb);
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    return { percent: 0, level: 'unknown' };
  }
  const percent = Math.max(0, Math.min(100, (used / limit) * 100));
  const level = percent >= 95 ? 'critical' : percent >= 80 ? 'warning' : 'ok';
  return { percent, level };
}

function toMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Earliest expiry among media, expressed for host-facing retention notices.
 * Returns null when no media carries an expiry date.
 */
export function retentionNotice(mediaList, now = Date.now()) {
  const expiries = (mediaList || [])
    .map((media) => toMillis(media?.expiresAt))
    .filter((value) => value !== null);
  if (!expiries.length) return null;
  const earliest = Math.min(...expiries);
  const daysLeft = Math.ceil((earliest - now) / 86_400_000);
  return {
    earliestExpiry: new Date(earliest),
    daysLeft,
    level: daysLeft <= 0 ? 'expired' : daysLeft <= 7 ? 'warning' : 'ok'
  };
}

export function filterMedia(mediaList, filter = 'all') {
  const list = Array.isArray(mediaList) ? mediaList : [];
  switch (filter) {
    case 'photo':
      return list.filter((media) => media?.type !== 'video');
    case 'video':
      return list.filter((media) => media?.type === 'video');
    case 'pending':
      return list.filter((media) => normalizeMediaStatus(media) === 'pending');
    case 'hidden':
      return list.filter((media) => normalizeMediaStatus(media) === 'hidden');
    case 'featured':
      return list.filter((media) => isFeatured(media));
    case 'all':
    default:
      return [...list];
  }
}

/** Wall order: visible only, featured first, original order otherwise. */
export function sortWallMedia(mediaList) {
  return (Array.isArray(mediaList) ? mediaList : [])
    .filter(isWallVisible)
    .map((media, index) => ({ media, index }))
    .sort((a, b) => Number(isFeatured(b.media)) - Number(isFeatured(a.media)) || a.index - b.index)
    .map(({ media }) => media);
}

export function eventStatusLabel(status) {
  return {
    active: 'Activo',
    closed: 'Cerrado',
    archived: 'Archivado'
  }[normalizeEventStatus({ status })];
}

export function mediaStatusLabel(status) {
  return {
    visible: 'Visible',
    hidden: 'Oculto',
    pending: 'Pendiente de revisión'
  }[normalizeMediaStatus({ status })];
}
