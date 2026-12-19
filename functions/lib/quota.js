'use strict';

const { toMillis } = require('./invitations');

function roundMB(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function normalizeProvider(value) {
  const provider = typeof value === 'string' ? value.toLowerCase() : '';
  return provider === 'firebase' || provider === 'r2' ? provider : 'unknown';
}

/** Stored media types are 'photo' | 'video' (legacy rows may say 'image'). */
function isImageType(value) {
  return value === 'photo' || value === 'image';
}
function isVideoType(value) {
  return value === 'video';
}

/**
 * Aggregates media metadata rows into summary counters. Used by tests and
 * as the documented fallback shape for the aggregate queries in summary.
 */
function summarizeMedia(rows) {
  const summary = {
    media: 0,
    images: 0,
    videos: 0,
    storageMB: 0,
    storageByProvider: { firebase: 0, r2: 0, unknown: 0 },
    pendingMedia: 0,
    hiddenMedia: 0,
  };
  for (const row of rows || []) {
    summary.media += 1;
    if (isImageType(row.type)) summary.images += 1;
    if (isVideoType(row.type)) summary.videos += 1;
    const size = Number(row.sizeMB);
    const sizeMB = Number.isFinite(size) && size > 0 ? size : 0;
    summary.storageMB += sizeMB;
    summary.storageByProvider[normalizeProvider(row.mediaProvider)] += sizeMB;
    if (row.status === 'pending') summary.pendingMedia += 1;
    if (row.status === 'hidden') summary.hiddenMedia += 1;
  }
  summary.storageMB = roundMB(summary.storageMB);
  for (const key of Object.keys(summary.storageByProvider)) {
    summary.storageByProvider[key] = roundMB(summary.storageByProvider[key]);
  }
  return summary;
}

/** storage_used after removing one media item; never below zero. */
function storageAfterDelete(currentMB, removedMB) {
  const current = Number(currentMB);
  const removed = Number(removedMB);
  const safeCurrent = Number.isFinite(current) && current > 0 ? current : 0;
  const safeRemoved = Number.isFinite(removed) && removed > 0 ? removed : 0;
  return roundMB(Math.max(0, safeCurrent - safeRemoved));
}

/** Rows whose retention deadline has passed at `nowMs`. */
function selectExpired(rows, nowMs) {
  return (rows || []).filter((row) => {
    const expiresMs = toMillis(row && row.expiresAt);
    return expiresMs != null && expiresMs <= nowMs;
  });
}

/**
 * Safe object path for a media doc: exactly the shape guest uploads create.
 * Anything else is not deleted blindly; it goes to the deletion queue for
 * manual review instead of letting metadata point the deleter anywhere.
 */
function isSafeMediaPath(path, eventId) {
  if (typeof path !== 'string' || typeof eventId !== 'string') return false;
  const pattern = new RegExp(
    `^event_photos/${eventId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` +
      '/[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' +
      '\\.(jpg|mp4|webm|mov)$'
  );
  return pattern.test(path);
}

module.exports = {
  roundMB,
  normalizeProvider,
  isImageType,
  isVideoType,
  summarizeMedia,
  storageAfterDelete,
  selectExpired,
  isSafeMediaPath,
};
