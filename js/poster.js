// Printable QR poster at /poster/:slug.
// The slug lookup mirrors js/event-loader.js (slugs/{slug} first, legacy
// query fallback). event-loader does not parse the /poster/ segment nor
// export its lookup yet, so the poster resolves the slug itself; when the
// loader grows poster support this can delegate to it.
import { db } from './firebase-config.js';
import { normalizeSlug, sanitizeEventName } from './security.js';
import { diag } from './diag.js';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const loadingEl = document.getElementById('posterLoading');
const errorEl = document.getElementById('posterError');
const errorTitleEl = document.getElementById('posterErrorTitle');
const errorTextEl = document.getElementById('posterErrorText');
const posterEl = document.getElementById('poster');
const nameEl = document.getElementById('posterEventName');
const dateEl = document.getElementById('posterEventDate');
const noticeEl = document.getElementById('posterStatusNotice');
const qrCanvas = document.getElementById('posterQr');
const guestUrlEl = document.getElementById('posterGuestUrl');
const sizeSelect = document.getElementById('posterSize');
const printBtn = document.getElementById('printPosterBtn');

// Previa del panel: ocultar la barra desde el primer instante, sin destello.
const initialParams = new URLSearchParams(window.location.search);
if (initialParams.has('preview')) document.body.classList.add('poster-preview');

function readSlugFromLocation() {
  const params = new URLSearchParams(window.location.search);
  let slug = params.get('slug');
  if (!slug) {
    const segments = window.location.pathname.split('/').filter(Boolean);
    const index = segments.findIndex((segment) => segment === 'poster');
    if (index !== -1 && index + 1 < segments.length) {
      slug = decodeURIComponent(segments[index + 1]);
    }
  }
  const normalized = normalizeSlug(slug || '');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized) && normalized.length <= 60
    ? normalized
    : '';
}

async function getEventBySlug(slug) {
  const slugSnap = await getDoc(doc(db, 'slugs', slug));
  if (slugSnap.exists()) {
    const eventId = slugSnap.data()?.eventId;
    if (typeof eventId === 'string' && eventId) {
      const eventSnap = await getDoc(doc(db, 'events', eventId));
      if (eventSnap.exists() && eventSnap.data()?.slug === slug) {
        return eventSnap.data();
      }
    }
    return null;
  }
  try {
    const q = query(collection(db, 'events'), where('slug', '==', slug));
    const snapshot = await getDocs(q);
    if (snapshot.empty) return null;
    return snapshot.docs[0].data();
  } catch (error) {
    console.warn('Legacy slug lookup unavailable', error?.code || error);
    return null;
  }
}

function buildGuestUrl(slug) {
  const segments = window.location.pathname.split('/').filter(Boolean);
  const base = segments[0] === 'public' ? '/public' : '';
  return `${window.location.origin}${base}/e/${encodeURIComponent(slug)}`;
}

function formatEventDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return '';
  }
  return new Intl.DateTimeFormat('es-ES', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  }).format(date);
}

// Draw the QR locally at high resolution with the vendored library.
function drawQr(canvas, text, minSize = 1024) {
  if (typeof window.qrcode !== 'function') return false;
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(String(text), 'Byte');
    qr.make();
    const modules = qr.getModuleCount();
    const quiet = 4;
    const cell = Math.max(1, Math.ceil(minSize / (modules + quiet * 2)));
    const size = cell * (modules + quiet * 2);
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size, size);
    context.fillStyle = '#000000';
    for (let row = 0; row < modules; row += 1) {
      for (let col = 0; col < modules; col += 1) {
        if (qr.isDark(row, col)) {
          context.fillRect((col + quiet) * cell, (row + quiet) * cell, cell, cell);
        }
      }
    }
    return true;
  } catch (error) {
    console.error('Local QR generation failed', error);
    return false;
  }
}

function showError(title, text) {
  loadingEl.classList.add('hidden');
  posterEl.classList.add('hidden');
  errorTitleEl.textContent = title;
  errorTextEl.textContent = text;
  errorEl.classList.remove('hidden');
}

function applyPosterSize(size) {
  const normalized = size === 'A5' ? 'A5' : 'A4';
  posterEl.classList.toggle('size-a5', normalized === 'A5');
  posterEl.classList.toggle('size-a4', normalized === 'A4');
  // @page cannot be switched by class; set the fixed page size explicitly.
  let style = document.getElementById('poster-page-size');
  if (!style) {
    style = document.createElement('style');
    style.id = 'poster-page-size';
    document.head.appendChild(style);
  }
  style.textContent = `@page { size: ${normalized} portrait; margin: 0; }`;
}

const POSTER_TEMPLATES = ['clasico', 'editorial', 'botanico', 'energia', 'podio'];

function normalizePosterTemplate(value, theme) {
  if (POSTER_TEMPLATES.includes(value)) return value;
  return theme === 'gym' ? 'energia' : 'clasico';
}

// ?template= fuerza una plantilla (previa del panel, sin guardar);
// ?preview=1 oculta la barra de herramientas dentro del iframe del panel.
function applyPosterTemplate(eventData) {
  const params = new URLSearchParams(window.location.search);
  const template = normalizePosterTemplate(
    params.get('template') || eventData?.poster_template,
    eventData?.theme
  );
  POSTER_TEMPLATES.forEach((name) => {
    posterEl.classList.toggle(`poster--${name}`, name === template);
  });
  if (params.has('preview')) document.body.classList.add('poster-preview');
  diag('cartel: plantilla', template);
  return template;
}

sizeSelect?.addEventListener('change', () => applyPosterSize(sizeSelect.value));
printBtn?.addEventListener('click', () => window.print());
applyPosterSize(initialParams.get('size') || sizeSelect?.value || 'A4');
if (sizeSelect && initialParams.get('size')) sizeSelect.value = initialParams.get('size') === 'A5' ? 'A5' : 'A4';

async function init() {
  const slug = readSlugFromLocation();
  if (!slug) {
    showError(
      'Falta el identificador del evento',
      'Este cartel necesita el enlace completo que te comparte el anfitrión, con el formato /poster/tu-evento.'
    );
    return;
  }

  let eventData = null;
  try {
    eventData = await getEventBySlug(slug);
  } catch (error) {
    console.error('Error loading poster event:', error);
    showError(
      'No se pudo cargar el cartel',
      'Ha habido un problema de conexión. Inténtalo de nuevo en unos minutos.'
    );
    return;
  }

  if (!eventData) {
    showError(
      'No hemos encontrado este evento',
      'Comprueba que el enlace del cartel es correcto o pide al anfitrión que te lo comparta de nuevo.'
    );
    return;
  }

  const status = ['active', 'closed', 'archived'].includes(eventData.status)
    ? eventData.status
    : 'active';
  if (status === 'archived') {
    showError(
      'Este evento está archivado',
      'El anfitrión ha archivado este evento, así que su cartel ya no está disponible. Si crees que es un error, contacta con el anfitrión.'
    );
    return;
  }

  const eventName = sanitizeEventName(eventData.name) || 'Nuestro evento';
  document.title = `EventSnap — Cartel de ${eventName}`;
  nameEl.textContent = eventName;
  const dateText = formatEventDate(eventData.event_date);
  dateEl.textContent = dateText;
  dateEl.classList.toggle('hidden', !dateText);

  if (status === 'closed') {
    noticeEl.textContent = 'Este evento está cerrado: ya no se aceptan fotos nuevas. ¡Gracias por participar!';
    noticeEl.classList.remove('hidden');
  }

  applyPosterTemplate(eventData);
  const guestUrl = buildGuestUrl(slug);
  guestUrlEl.textContent = guestUrl;
  if (!drawQr(qrCanvas, guestUrl, 1024)) {
    showError(
      'No se pudo generar el código QR',
      'Recarga la página para intentarlo de nuevo. Mientras tanto, los invitados pueden entrar con el enlace del evento.'
    );
    return;
  }
  qrCanvas.setAttribute('aria-label', `Código QR para subir fotos de ${eventName}`);

  loadingEl.classList.add('hidden');
  errorEl.classList.add('hidden');
  posterEl.classList.remove('hidden');
}

init();
