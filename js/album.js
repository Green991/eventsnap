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

function openLightbox(media) {
  lightboxContent.replaceChildren();
  const el = document.createElement(media.type === 'video' ? 'video' : 'img');
  el.src = media.url;
  el.style.maxWidth = '94vw'; el.style.maxHeight = '90vh';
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
    if (!body.media.length) { empty.classList.remove('hidden'); return; }
    grid.classList.remove('hidden');
    for (const media of body.media) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.style.cssText = 'width:100%;min-width:0;padding:0;border:none;background:none;cursor:pointer;aspect-ratio:1;overflow:hidden;border-radius:.6rem;position:relative';
      const thumb = document.createElement(media.type === 'video' ? 'video' : 'img');
      thumb.src = media.url; thumb.loading = 'lazy'; thumb.muted = true; thumb.playsInline = true;
      thumb.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block';
      if (media.type !== 'video') thumb.alt = media.uploader ? `Foto de ${media.uploader}` : 'Foto del evento';
      btn.append(thumb);
      if (media.type === 'video') {
        const badge = document.createElement('span');
        badge.textContent = '▶';
        badge.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font-size:1.6rem;text-shadow:0 1px 6px #000';
        btn.append(badge);
      }
      btn.addEventListener('click', () => openLightbox(media));
      grid.append(btn);
    }
  } catch (err) {
    diag(`albumList fetch error ${err?.message || err}`);
    errorEl.textContent = 'Sin conexión. Inténtalo de nuevo.';
  }
});
