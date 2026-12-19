'use strict';

const crypto = require('node:crypto');
const { invalidArgument } = require('./errors');

// 32-char alphabet without the visually ambiguous 0/O and 1/I pairs
// (L is safe because 1 is not in the alphabet).
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_BYTES = 20; // 160 bits of entropy -> 32 base32 characters.
const CODE_CHARS = 32;

/**
 * Normalizes a code typed by a human: upper-case, grouping separators and
 * whitespace removed. Anything else is rejected so the hash input space is
 * exactly the generated alphabet.
 */
function normalizeCode(raw) {
  if (typeof raw !== 'string') throw invalidArgument();
  const normalized = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (
    normalized.length !== CODE_CHARS ||
    ![...normalized].every((ch) => ALPHABET.includes(ch))
  ) {
    throw invalidArgument();
  }
  return normalized;
}

function formatCode(normalized) {
  return normalized.match(/.{1,4}/g).join('-');
}

/**
 * Generates a high-entropy invitation code. `randomBytes` is injectable for
 * tests; production uses crypto.randomBytes.
 */
function generateCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(CODE_BYTES);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  // 20 bytes = 160 bits = exactly 32 base32 chars, no remainder.
  return formatCode(out.slice(0, CODE_CHARS));
}

/**
 * Firestore document id for a code: SHA-256 hex of the normalized code.
 * The code itself is never stored. An optional pepper (server secret) can
 * be mixed in; it must be configured before the first code is created and
 * never rotated without a migration, or existing codes stop matching.
 * With 160-bit codes the pepper is defence in depth, not a requirement.
 */
function hashCode(rawCode, pepper = '') {
  const normalized = normalizeCode(rawCode);
  const input = pepper ? `${pepper}:${normalized}` : normalized;
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Milliseconds for a Firestore Timestamp-like value, Date, number or ISO string. */
function toMillis(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (typeof value.seconds === 'number') {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Whether an invitation document can be redeemed at `nowMs`.
 * Returns a boolean only: callers must not leak which check failed.
 */
function isInvitationRedeemable(doc, nowMs) {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.revoked === true || doc.active === false) return false;
  const expiresMs = toMillis(doc.expiresAt);
  if (expiresMs == null || expiresMs <= nowMs) return false;
  const maxUses = Number(doc.maxUses);
  const usedCount = Number(doc.usedCount || 0);
  if (!Number.isInteger(maxUses) || maxUses < 1) return false;
  if (!Number.isInteger(usedCount) || usedCount < 0) return false;
  return usedCount < maxUses;
}

module.exports = {
  ALPHABET,
  CODE_CHARS,
  normalizeCode,
  formatCode,
  generateCode,
  hashCode,
  toMillis,
  isInvitationRedeemable,
};
