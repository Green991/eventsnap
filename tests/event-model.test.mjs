import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canGuestUpload,
  filterMedia,
  formatEventDateEs,
  initialMediaStatus,
  isValidEventDate,
  isWallVisible,
  normalizeEventStatus,
  normalizeMediaStatus,
  normalizeModerationMode,
  quotaLevel,
  retentionNotice,
  sortWallMedia
} from '../js/event-model.js';

test('legacy events and media keep safe Phase 1 defaults', () => {
  assert.equal(normalizeEventStatus({}), 'active');
  assert.equal(normalizeEventStatus({ status: 'closed' }), 'closed');
  assert.equal(normalizeEventStatus({ status: 'bogus' }), 'active');
  assert.equal(normalizeModerationMode({}), 'off');
  assert.equal(normalizeModerationMode({ moderation_mode: 'approval' }), 'approval');
  assert.equal(normalizeMediaStatus({}), 'visible');
  assert.equal(normalizeMediaStatus({ status: 'hidden' }), 'hidden');
  assert.equal(normalizeMediaStatus({ status: 'bogus' }), 'visible');
});

test('closed and archived events reject guest uploads in the model', () => {
  assert.equal(canGuestUpload({}), true);
  assert.equal(canGuestUpload({ status: 'active' }), true);
  assert.equal(canGuestUpload({ status: 'closed' }), false);
  assert.equal(canGuestUpload({ status: 'archived' }), false);
});

test('approval moderation starts guest media as pending', () => {
  assert.equal(initialMediaStatus({}), 'visible');
  assert.equal(initialMediaStatus({ moderation_mode: 'off' }), 'visible');
  assert.equal(initialMediaStatus({ moderation_mode: 'approval' }), 'pending');
});

test('wall only shows visible media and puts featured first', () => {
  const media = [
    { id: 'a' },
    { id: 'b', status: 'hidden', featured: true },
    { id: 'c', status: 'pending' },
    { id: 'd', status: 'visible', featured: true },
    { id: 'e', status: 'visible' }
  ];
  assert.equal(isWallVisible(media[0]), true);
  assert.equal(isWallVisible(media[1]), false);
  assert.deepEqual(sortWallMedia(media).map((item) => item.id), ['d', 'a', 'e']);
});

test('gallery filters cover type and moderation states', () => {
  const media = [
    { id: 'p1', type: 'photo' },
    { id: 'v1', type: 'video', status: 'pending' },
    { id: 'p2', type: 'photo', status: 'hidden', featured: true }
  ];
  assert.deepEqual(filterMedia(media, 'photo').map((m) => m.id), ['p1', 'p2']);
  assert.deepEqual(filterMedia(media, 'video').map((m) => m.id), ['v1']);
  assert.deepEqual(filterMedia(media, 'pending').map((m) => m.id), ['v1']);
  assert.deepEqual(filterMedia(media, 'hidden').map((m) => m.id), ['p2']);
  assert.deepEqual(filterMedia(media, 'featured').map((m) => m.id), ['p2']);
  assert.equal(filterMedia(media, 'all').length, 3);
});

test('event dates validate real calendar dates and format in Spanish', () => {
  assert.equal(isValidEventDate(''), true);
  assert.equal(isValidEventDate(null), true);
  assert.equal(isValidEventDate('2026-12-19'), true);
  assert.equal(isValidEventDate('2026-02-30'), false);
  assert.equal(isValidEventDate('19/12/2026'), false);
  assert.match(formatEventDateEs('2026-12-19'), /19 de diciembre de 2026/);
  assert.equal(formatEventDateEs(''), '');
});

test('quota levels warn at 80 and 95 percent', () => {
  assert.equal(quotaLevel(100, 200).level, 'ok');
  assert.equal(quotaLevel(160, 200).level, 'warning');
  assert.equal(quotaLevel(190, 200).level, 'critical');
  assert.equal(quotaLevel(10, 0).level, 'unknown');
});

test('retention notice uses the earliest expiry', () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  const notice = retentionNotice([
    { expiresAt: '2027-01-18T00:00:00Z' },
    { expiresAt: '2026-12-25T00:00:00Z' },
    {}
  ], now);
  assert.equal(notice.level, 'warning');
  assert.equal(notice.daysLeft, 6);
  assert.equal(retentionNotice([], now), null);
  assert.equal(
    retentionNotice([{ expiresAt: '2026-12-18T00:00:00Z' }], now).level,
    'expired'
  );
});
