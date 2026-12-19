import { db } from './firebase-config.js';
import { normalizeSlug } from './security.js';
import { diag, diagError } from './diag.js';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

function getPublicBasePath() {
  const path = window.location.pathname || '';
  const segments = path.split('/').filter(Boolean);
  return segments[0] === 'public' ? '/public' : '';
}

function readSlugFromLocation() {
  const urlParams = new URLSearchParams(window.location.search);
  let slug = urlParams.get('slug');

  if (!slug) {
    const pathSegments = window.location.pathname.split('/').filter(Boolean);
    const index = pathSegments.findIndex((segment) => segment === 'e' || segment === 'wall');
    if (index !== -1 && index + 1 < pathSegments.length) {
      slug = decodeURIComponent(pathSegments[index + 1]);
    }
  }

  const normalized = normalizeSlug(slug || '');
  // Legacy events may have short/reserved slugs. Lookup accepts the safe
  // legacy pattern; creating new slugs still uses strict validation.
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized) && normalized.length <= 60
    ? normalized
    : '';
}

async function getEventBySlug(slug) {
  // Preferred path: a single public lookup document. This avoids granting
  // public list access to the whole events collection.
  let slugSnap = null;
  try {
    slugSnap = await getDoc(doc(db, 'slugs', slug));
  } catch (error) {
    // Live rules may predate the slugs collection (permission-denied):
    // fall through to the legacy query instead of failing the page.
    diagError('evento: slugs denegado, fallback legacy', error);
  }
  if (slugSnap?.exists()) {
    const eventId = slugSnap.data()?.eventId;
    if (typeof eventId === 'string' && eventId) {
      const eventSnap = await getDoc(doc(db, 'events', eventId));
      if (eventSnap.exists() && eventSnap.data()?.slug === slug) {
        return { slug, eventId: eventSnap.id, eventData: eventSnap.data() };
      }
    }
    return null;
  }

  // Compatibility fallback for events created before the slugs collection.
  // Deployment must backfill slugs/{slug} before the hardened rules deny
  // public event listing; after that this query will simply fail closed.
  try {
    const q = query(collection(db, 'events'), where('slug', '==', slug));
    const querySnapshot = await getDocs(q);
    if (querySnapshot.empty) return null;
    const docSnap = querySnapshot.docs[0];
    return { slug, eventId: docSnap.id, eventData: docSnap.data() };
  } catch (error) {
    console.warn('Legacy slug lookup unavailable', error?.code || error);
    return null;
  }
}

export async function resolveEventFromLocation() {
  const slug = readSlugFromLocation();
  if (!slug) return null;
  return getEventBySlug(slug);
}

export function buildAppUrl(slug) {
  const base = getPublicBasePath();
  return `${window.location.origin}${base}/e/${encodeURIComponent(slug)}`;
}

export function buildWallUrl(slug) {
  const base = getPublicBasePath();
  return `${window.location.origin}${base}/wall/${encodeURIComponent(slug)}`;
}

export function injectThemeStyles(theme = 'wedding') {
  const normalizedTheme = theme === 'gym' ? 'gym' : 'wedding';

  const existing = document.getElementById('eventsnap-theme-link');
  if (existing) existing.remove();

  const link = document.createElement('link');
  link.id = 'eventsnap-theme-link';
  link.rel = 'stylesheet';
  const base = getPublicBasePath();
  link.href = `${base}/css/theme-${normalizedTheme}.css`;
  document.head.appendChild(link);

  document.body.classList.remove('theme-gym', 'theme-wedding', 'bubbles');
  document.body.classList.add(normalizedTheme === 'gym' ? 'theme-gym' : 'theme-wedding');

  return normalizedTheme;
}
