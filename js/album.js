// Álbum compartido con PIN: cuadrícula navegable (no es el Live Wall).
import { API_BASE_URL } from './api-client.js';

const slug = location.pathname.split('/').filter(Boolean).pop() || '';
const gate = document.getElementById('pinGate');
const form = document.getElementById('pinForm');
const input = document.getElementById('pinInput');
const errorEl = document.getElementById('pinError');
const grid = document.getElementById('albumGrid');
const empty = document.getElementById('albumEmpty');
const title = document.getElementById('albumTitle');
const lightbox = document.getElementById('lightbox');
const lightboxContent = document.getElementById('lightboxContent');

const diag = (msg) => { try { window.__diag?.(`album: ${msg}`); } catch {} };

let albumMedia = [];
let lightboxIndex = 0;
function openLightbox(media, index = 0) {
  lightboxIndex = index;
  const counter = document.getElementById('lightboxCounter');
  if (counter) counter.textContent = `${index + 1} / ${albumMedia.length}`;
  const caption = document.getElementById('lightboxCaption');
  if (caption) caption.textContent = media.uploader ? `Foto de ${media.uploader}` : '';
  lightboxContent.replaceChildren();
  const el = document.createElement(media.type === 'video' ? 'video' : 'img');
  el.src = media.url;
  el.className = 'lightbox-media';
  if (media.type === 'video') { el.controls = true; el.autoplay = true; el.playsInline = true; }
  else el.alt = media.uploader ? `Foto de ${media.uploader}` : 'Foto del evento';
  lightboxContent.append(el);
  lightbox.classList.remove('hidden');
}
document.getElementById('lightboxClose').addEventListener('click', () => {
  lightbox.classList.add('hidden'); lightboxContent.replaceChildren();
});
lightbox.addEventListener('click', (e) => { if (e.target === lightbox) document.getElementById('lightboxClose').click(); });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.textContent = '';
  const pin = input.value.trim();
  diag(`albumList slug=${slug}`);
  try {
    const res = await fetch(`${API_BASE_URL}/api/albumList`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, pin }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      diag(`albumList error ${res.status} ${body?.error?.code || ''}`);
      errorEl.textContent = body?.error?.message || 'No se pudo abrir el álbum.';
      return;
    }
    diag(`albumList OK ${body.media.length} medios`);
    title.textContent = body.eventName;
    gate.classList.add('hidden');
    albumMedia = body.media;
    const countEl = document.getElementById('albumCount');
    if (countEl) { countEl.textContent = `${body.media.length} recuerdos`; countEl.classList.remove('hidden'); }
    if (!body.media.length) { empty.classList.remove('hidden'); return; }
    grid.classList.remove('hidden');
    for (const media of body.media) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thumb-btn';
      const thumb = document.createElement(media.type === 'video' ? 'video' : 'img');
      thumb.src = media.url; thumb.loading = 'lazy'; thumb.muted = true; thumb.playsInline = true; if (media.type === 'video') thumb.preload = 'metadata';
      thumb.className = 'thumb-media';
      if (media.type !== 'video') thumb.alt = media.uploader ? `Foto de ${media.uploader}` : 'Foto del evento';
      btn.append(thumb);
      if (media.type === 'video') {
        const badge = document.createElement('span');
        badge.textContent = '▶';
        badge.className = 'thumb-badge';
        btn.append(badge);
      }
      btn.addEventListener('click', () => openLightbox(media, albumMedia.indexOf(media)));
      grid.append(btn);
    }
  } catch (err) {
    diag(`albumList fetch error ${err?.message || err}`);
    errorEl.textContent = 'Sin conexión. Inténtalo de nuevo.';
  }
});

// OTP PIN boxes
const otpBoxes = [...document.querySelectorAll('.otp-box')];
otpBoxes.forEach((box, i) => {
  box.addEventListener('input', () => {
    box.value = box.value.replace(/\D/g, '').slice(-1);
    input.value = otpBoxes.map((b) => b.value).join('');
    if (box.value && i < otpBoxes.length - 1) otpBoxes[i + 1].focus();
    if (input.value.length === otpBoxes.length) form.requestSubmit();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !box.value && i > 0) otpBoxes[i - 1].focus();
  });
});
otpBoxes[0]?.focus();

// Lightbox navigation + swipe
function stepLightbox(delta) {
  if (!albumMedia.length) return;
  const next = (lightboxIndex + delta + albumMedia.length) % albumMedia.length;
  openLightbox(albumMedia[next], next);
}
document.getElementById('lightboxPrev')?.addEventListener('click', () => stepLightbox(-1));
document.getElementById('lightboxNext')?.addEventListener('click', () => stepLightbox(1));
let touchX = null;
lightbox.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
lightbox.addEventListener('touchend', (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  if (Math.abs(dx) > 50) stepLightbox(dx < 0 ? 1 : -1);
  touchX = null;
}, { passive: true });
