// Shared client-side validation and safe-DOM helpers.
//
// These helpers are defence in depth only. Firestore/Storage rules and the
// Cloudflare Worker remain the enforcement points for anything an attacker can
// send directly to the APIs.

export const MAX_UPLOADER_NAME_LENGTH = 60;
export const MAX_EVENT_NAME_LENGTH = 80;
export const RESERVED_SLUGS = new Set([
  'admin', 'api', 'app', 'assets', 'contacto', 'dashboard', 'e', 'events',
  'index', 'login', 'poster', 'privacidad', 'privacy', 'registro', 'register',
  'terminos', 'terms', 'wall'
]);

const MEDIA_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'mp4', 'webm', 'mov']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function cleanText(value, maxLength) {
  return String(value ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function sanitizeUploaderName(value) {
  return cleanText(value, MAX_UPLOADER_NAME_LENGTH) || 'Anónimo';
}

export function sanitizeEventName(value) {
  return cleanText(value, MAX_EVENT_NAME_LENGTH);
}

export function normalizeSlug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function isValidSlug(value) {
  return typeof value === 'string'
    && value.length >= 3
    && value.length <= 60
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
    && !RESERVED_SLUGS.has(value);
}

function isPrivateOrLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = ipv4.slice(1).map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Return a media URL only when it is HTTPS, has no embedded credentials, is
 * not local/private, and points at a raster image or supported video file.
 * SVG and data:/javascript: URLs are always rejected.
 */
export function safeMediaUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  if (isPrivateOrLocalHost(url.hostname)) return '';
  const extension = url.pathname.split('.').pop()?.toLowerCase();
  if (!MEDIA_EXTENSIONS.has(extension)) return '';
  return url.toString();
}

export function resolveSafeMediaUrl(media) {
  return safeMediaUrl(media?.mediaUrl) || safeMediaUrl(media?.url);
}

export function buildMediaFileName(extension, now = Date.now(), randomId = globalThis.crypto?.randomUUID?.()) {
  const ext = String(extension || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!MEDIA_EXTENSIONS.has(ext) || ext === 'jpeg') {
    throw new Error('Unsupported media extension');
  }
  const suffix = String(randomId || '').toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(suffix)) {
    throw new Error('Secure random ID unavailable');
  }
  return `${now}-${suffix}.${ext}`;
}

export function setStatusMessage(element, message, kind = 'info') {
  if (!element) return;
  const span = document.createElement('span');
  span.textContent = String(message ?? '');
  span.style.fontWeight = '600';
  span.style.color = kind === 'error'
    ? '#b91c1c'
    : kind === 'warning'
      ? '#92400e'
      : kind === 'success'
        ? '#15803d'
        : '';
  element.replaceChildren(span);
}

export function setButtonLabel(button, icon, label) {
  if (!button) return;
  const iconSpan = document.createElement('span');
  iconSpan.className = 'icon';
  iconSpan.setAttribute('aria-hidden', 'true');
  iconSpan.textContent = icon;
  button.replaceChildren(iconSpan, document.createTextNode(` ${label}`));
}
