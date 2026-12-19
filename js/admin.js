import { auth } from './firebase-config.js';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import { callBackend } from './api-client.js';
import { safeMediaUrl } from './security.js';

// Panel del dueño (Fase 3). Todo lo privilegiado pasa por el Worker API
// gratuito (contrato admin*); el cliente solo exige el custom claim
// `admin === true` para mostrar la interfaz. Render siempre con
// DOM/textContent: ningún dato se interpola como HTML.


/* Diagnóstico temporal (?diag=1): traza visible y persistente entre
   redirecciones para depurar el acceso sin adivinar. */
const DIAG = new URLSearchParams(window.location.search).has('diag');
let diagLog = null;
function diag(message, detail) {
  if (!DIAG) return;
  const line = `${new Date().toISOString().slice(11, 19)} ${message}`
    + (detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '');
  try {
    const prev = sessionStorage.getItem('eventsnap-diag') || '';
    sessionStorage.setItem('eventsnap-diag', `${prev}${line}\n`);
  } catch { /* sin almacenamiento */ }
  if (diagLog) diagLog.textContent = sessionStorage.getItem('eventsnap-diag') || line;
}
function diagError(label, error) {
  diag(label, {
    code: error?.code || null,
    message: error?.message || String(error),
    server: error?.customData?._tokenResponse?.error?.message || null,
    email: error?.customData?.email || null,
  });
}
if (DIAG) {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:auto 0 0 0;max-height:45vh;overflow:auto;'
    + 'background:#111;color:#7f7;font:11px monospace;padding:8px;z-index:9999;white-space:pre-wrap';
  diagLog = document.createElement('pre');
  diagLog.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-all';
  const copy = document.createElement('button');
  copy.textContent = 'Copiar traza';
  copy.addEventListener('click', () => navigator.clipboard?.writeText(diagLog.textContent));
  const clear = document.createElement('button');
  clear.textContent = 'Limpiar';
  clear.addEventListener('click', () => { sessionStorage.removeItem('eventsnap-diag'); diagLog.textContent = ''; });
  box.append(copy, clear, diagLog);
  document.body.append(box);
  diagLog.textContent = sessionStorage.getItem('eventsnap-diag') || '';
  window.addEventListener('error', (e) => diag('window.error', e.message));
  window.addEventListener('unhandledrejection', (e) => diagError('unhandledrejection', e.reason));
  diag('carga', { href: window.location.href, ua: navigator.userAgent.slice(0, 80) });
}

const PAGE_LIMIT = 25;
const $ = (id) => document.getElementById(id);

const gateLoading = $('gateLoading');
const gateSignIn = $('gateSignIn');
const gateDenied = $('gateDenied');
const adminShell = $('adminShell');
const signInError = $('signInError');
const backendAlert = $('backendAlert');
const toastRegion = $('toastRegion');
const modal = $('adminModal');
const modalTitle = $('adminModalTitle');
const modalBody = $('adminModalBody');
const modalActions = $('adminModalActions');

let shellReady = false;
let activeSection = 'summary';
let modalBusy = false;
let modalLastFocus = null;

const listState = {
  users: { items: [], cursor: null, loaded: false, loading: false },
  events: { items: [], cursor: null, loaded: false, loading: false },
  media: { items: [], cursor: null, loaded: false, loading: false },
  codes: { items: [], cursor: null, loaded: false, loading: false },
  audit: { items: [], cursor: null, loaded: false, loading: false }
};

/* ------------------------------------------------------------------ */
/* Utilidades DOM y formato                                            */
/* ------------------------------------------------------------------ */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgIcon(paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const numberFmt = new Intl.NumberFormat('es-ES');
const dateTimeFmt = new Intl.DateTimeFormat('es-ES', {
  day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit'
});
const dateFmt = new Intl.DateTimeFormat('es-ES', {
  day: '2-digit', month: 'short', year: 'numeric'
});

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    // Segundos o milisegundos desde epoch.
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'object') {
    const seconds = value.seconds ?? value._seconds;
    if (typeof seconds === 'number') {
      const nanos = value.nanoseconds ?? value._nanoseconds ?? 0;
      return new Date(seconds * 1000 + Math.floor(nanos / 1e6));
    }
    return null;
  }
  if (typeof value === 'string') {
    const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
      return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function formatDateTime(value) {
  const date = toDate(value);
  return date ? dateTimeFmt.format(date) : '—';
}

function formatDate(value) {
  const date = toDate(value);
  return date ? dateFmt.format(date) : '—';
}

function formatNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? numberFmt.format(num) : '—';
}

function formatMB(value) {
  const mb = Number(value);
  if (!Number.isFinite(mb)) return '—';
  if (Math.abs(mb) >= 1024) {
    return `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(mb / 1024)} GB`;
  }
  return `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 }).format(mb)} MB`;
}

function textOrDash(value) {
  const text = value === null || value === undefined ? '' : String(value).trim();
  return text || '—';
}

function badge(text, kind) {
  return el('span', kind ? `badge badge--${kind}` : 'badge', text);
}

const EVENT_STATUS = {
  active: ['Activo', 'ok'],
  closed: ['Cerrado', 'warn'],
  archived: ['Archivado', 'danger']
};
const MEDIA_STATUS = {
  visible: ['Visible', 'ok'],
  pending: ['Pendiente', 'warn'],
  hidden: ['Oculto', 'danger']
};

function statusBadge(map, status) {
  const entry = map[String(status || '')];
  return entry ? badge(entry[0], entry[1]) : badge(textOrDash(status));
}

/* ------------------------------------------------------------------ */
/* Toasts, errores y backend                                           */
/* ------------------------------------------------------------------ */

function toast(message, kind = 'info') {
  const node = el('div', kind === 'info' ? 'toast' : `toast toast--${kind}`, message);
  toastRegion.append(node);
  window.setTimeout(() => node.remove(), 5000);
}

function errorCode(error) {
  return String(error?.code || '');
}

function isBackendUnavailable(error) {
  const code = errorCode(error);
  return code.includes('unavailable') || code.includes('internal')
    || code.includes('not-found') || code.includes('unimplemented')
    || code.includes('deadline-exceeded') || code.includes('unknown');
}

function humanError(error, fallback) {
  const code = errorCode(error);
  if (code.includes('permission-denied') || code.includes('unauthenticated')) {
    return 'Tu cuenta no tiene permiso para esta acción o la sesión ha caducado. '
      + 'Cierra sesión y vuelve a entrar con la cuenta administradora.';
  }
  if (code.includes('invalid-argument') || code.includes('failed-precondition')) {
    return 'El servidor ha rechazado los datos enviados. Revisa los campos e inténtalo de nuevo.';
  }
  if (code.includes('resource-exhausted')) {
    return 'Demasiadas peticiones seguidas. Espera unos minutos y vuelve a intentarlo.';
  }
  if (isBackendUnavailable(error)) {
    return 'El backend de administración no está disponible ahora mismo '
      + '(puede que aún no esté desplegado). No se ha aplicado ningún cambio.';
  }
  return fallback || 'Algo ha fallado. Inténtalo de nuevo en unos minutos.';
}

function noteBackendState(error) {
  if (!backendAlert) return;
  if (error && isBackendUnavailable(error)) {
    backendAlert.textContent = 'Backend de administración no disponible: '
      + 'la API admin* no responde (¿todavía sin desplegar?). '
      + 'El panel no muestra datos inventados; cuando el backend esté '
      + 'activo, pulsa «Actualizar» en cada sección.';
    backendAlert.classList.remove('hidden');
  } else if (!error) {
    backendAlert.classList.add('hidden');
    backendAlert.textContent = '';
  }
}

async function callAdmin(name, data = {}) {
  diag(`api ${name}: inicio`);
  try {
    const result = await callBackend(name, data, auth.currentUser);
    diag(`api ${name}: OK`);
    return result;
  } catch (error) {
    diagError(`api ${name}: error`, error);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Modal genérico (confirmaciones y formularios)                       */
/* ------------------------------------------------------------------ */

function setModalBusy(busy) {
  modalBusy = busy;
  modalActions.querySelectorAll('button').forEach((button) => {
    button.disabled = busy;
  });
  modalBody.querySelectorAll('input, select, textarea').forEach((field) => {
    field.disabled = busy;
  });
}

function closeModal() {
  if (modalBusy || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  modalBody.replaceChildren();
  modalActions.replaceChildren();
  if (modalLastFocus?.isConnected) modalLastFocus.focus();
  modalLastFocus = null;
}

/**
 * Abre el modal. `onConfirm` puede ser async; si lanza un Error con
 * mensaje, se muestra dentro del modal sin cerrarlo.
 */
function openActionModal({ title, bodyNodes = [], confirmLabel, danger = false, onConfirm, cancelLabel = 'Cancelar' }) {
  modalTitle.textContent = title;
  const errorBox = el('div', 'alert alert--error hidden');
  errorBox.setAttribute('role', 'alert');
  modalBody.replaceChildren(...bodyNodes, errorBox);

  const cancelBtn = el('button', 'btn btn--outline', cancelLabel);
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', closeModal);

  const confirmBtn = el('button', danger ? 'btn btn--danger' : 'btn btn--gold', confirmLabel);
  confirmBtn.type = 'button';
  confirmBtn.addEventListener('click', async () => {
    errorBox.classList.add('hidden');
    setModalBusy(true);
    confirmBtn.textContent = 'Aplicando…';
    try {
      await onConfirm();
      modalBusy = false;
      closeModal();
    } catch (error) {
      console.error('Admin action failed', error);
      errorBox.textContent = error?.userMessage || humanError(error);
      errorBox.classList.remove('hidden');
    } finally {
      setModalBusy(false);
      confirmBtn.textContent = confirmLabel;
    }
  });

  modalActions.replaceChildren(cancelBtn, confirmBtn);
  if (modal.classList.contains('hidden')) {
    modalLastFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  }
  modal.classList.remove('hidden');
  const firstField = modalBody.querySelector('input, select, textarea');
  (firstField || confirmBtn).focus();
}

function confirmModal({ title, message, confirmLabel, danger = true, extraNodes = [], onConfirm }) {
  openActionModal({
    title,
    bodyNodes: [el('p', 'muted', message), ...extraNodes],
    confirmLabel,
    danger,
    onConfirm
  });
}

modal.addEventListener('click', (event) => {
  if (event.target === modal) closeModal();
});
document.addEventListener('keydown', (event) => {
  if (modal.classList.contains('hidden')) return;
  if (event.key === 'Escape') {
    closeModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = [...modal.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
  )].filter((node) => node.offsetParent !== null);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

function field(labelText, control, hintText) {
  const wrap = el('div', 'field');
  const label = el('label', 'label', labelText);
  if (control.id) label.htmlFor = control.id;
  wrap.append(label, control);
  if (hintText) wrap.append(el('p', 'hint', hintText));
  return wrap;
}

/* ------------------------------------------------------------------ */
/* Estados de carga / vacío / error y tablas                           */
/* ------------------------------------------------------------------ */

function loadingNode(label) {
  const wrap = el('div', 'admin-loading');
  const spinner = el('span', 'spinner');
  spinner.setAttribute('aria-hidden', 'true');
  wrap.append(spinner, el('span', '', label));
  wrap.setAttribute('aria-live', 'polite');
  return wrap;
}

function emptyNode(title, message) {
  const wrap = el('div', 'empty-state');
  wrap.append(
    svgIcon(['M21 21l-4.3-4.3', 'M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16z']),
    el('h3', 'subtitle', title),
    el('p', '', message)
  );
  return wrap;
}

function errorNode(error, onRetry) {
  const wrap = el('div', 'empty-state');
  const alert = el('div', 'alert alert--error', humanError(error));
  alert.setAttribute('role', 'alert');
  const retry = el('button', 'btn btn--primary', 'Reintentar');
  retry.type = 'button';
  retry.addEventListener('click', onRetry);
  wrap.append(
    el('h3', 'subtitle', 'No se han podido cargar los datos'),
    alert,
    el('p', '', ''),
    retry
  );
  return wrap;
}

function buildTable(caption, headers, rows) {
  const wrap = el('div', 'table-wrap');
  const table = el('table', 'table');
  table.append(el('caption', 'sr-only', caption));
  const thead = el('thead');
  const headRow = el('tr');
  for (const header of headers) {
    const th = el('th', header.numeric ? 'num' : '', header.label);
    th.scope = 'col';
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = el('tbody');
  for (const cells of rows) {
    const tr = el('tr');
    for (const cell of cells) {
      const td = el('td', cell?.numeric ? 'num' : '');
      const content = cell?.node ?? cell;
      if (content instanceof Node) td.append(content);
      else td.textContent = textOrDash(content);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function stacked(main, sub, mainClass = 'cell-main') {
  const wrap = el('div');
  wrap.append(el('div', mainClass, main));
  if (sub) wrap.append(el('div', 'cell-sub', sub));
  return wrap;
}

function actionsCell(buttons) {
  const wrap = el('div', 'row-actions');
  wrap.append(...buttons);
  return wrap;
}

function actionButton(label, kind, onClick) {
  const button = el('button', `btn btn--sm ${kind}`, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function paginationNode(section, state, noun) {
  const wrap = el('div', 'pagination');
  wrap.append(el('span', 'muted small',
    `${formatNumber(state.items.length)} ${noun} cargados`));
  if (state.cursor) {
    const more = el('button', 'btn btn--outline', 'Cargar más');
    more.type = 'button';
    more.disabled = state.loading;
    more.addEventListener('click', () => loadList(section, { append: true }));
    wrap.append(more);
  } else if (state.items.length > 0) {
    wrap.append(el('span', 'muted small', 'No hay más resultados.'));
  }
  return wrap;
}

/* ------------------------------------------------------------------ */
/* Resumen                                                             */
/* ------------------------------------------------------------------ */

function statCard(label, value, sub) {
  const card = el('article', 'stat');
  card.append(el('p', 'stat__value', value), el('p', 'stat__label', label));
  if (sub) card.append(el('p', 'stat__sub', sub));
  return card;
}

async function loadSummary() {
  const container = $('summaryContent');
  container.replaceChildren(loadingNode('Cargando resumen…'));
  try {
    const data = await callAdmin('adminGetSummary', {});
    noteBackendState(null);
    const updated = $('summaryUpdated');
    if (updated) {
      updated.textContent = data.generatedAt
        ? `Estado general del servicio · actualizado el ${formatDateTime(data.generatedAt)}`
        : 'Estado general del servicio.';
    }
    const grid = el('div', 'stat-grid');
    grid.append(
      statCard('Usuarios', formatNumber(data.users),
        `${formatNumber(data.suspendedUsers)} suspendidos`),
      statCard('Eventos', formatNumber(data.events),
        `${formatNumber(data.activeEvents)} activos`),
      statCard('Medios', formatNumber(data.media),
        `${formatNumber(data.images)} imágenes · ${formatNumber(data.videos)} vídeos`),
      statCard('Almacenamiento', formatMB(data.storageMB)),
      statCard('Pendientes de revisión', formatNumber(data.pendingMedia)),
      statCard('Medios ocultos', formatNumber(data.hiddenMedia)),
      statCard('Invitaciones activas', formatNumber(data.activeInvitations))
    );

    const byProvider = data.storageByProvider || {};
    const providers = [
      ['Firebase Storage', Number(byProvider.firebase) || 0, 'firebase'],
      ['Cloudflare R2', Number(byProvider.r2) || 0, 'r2'],
      ['Proveedor desconocido', Number(byProvider.unknown) || 0, 'unknown']
    ];
    const max = Math.max(...providers.map(([, mb]) => mb), 0);
    const providerCard = el('article', 'card stack');
    providerCard.append(el('h3', 'subtitle', 'Almacenamiento por proveedor'));
    const bars = el('div', 'provider-bars');
    for (const [label, mb, key] of providers) {
      const block = el('div');
      const row = el('div', 'provider-bar__row');
      row.append(el('span', '', label), el('span', '', formatMB(mb)));
      const track = el('div', 'provider-bar__track');
      const fill = el('div', `provider-bar__fill provider-bar__fill--${key}`);
      fill.style.width = max > 0 ? `${Math.max(1, (mb / max) * 100)}%` : '0%';
      track.append(fill);
      block.append(row, track);
      bars.append(block);
    }
    providerCard.append(bars);
    container.replaceChildren(grid, providerCard);
  } catch (error) {
    console.error('adminGetSummary failed', error);
    noteBackendState(error);
    container.replaceChildren(errorNode(error, loadSummary));
  }
}

/* ------------------------------------------------------------------ */
/* Listados genéricos con cursor                                       */
/* ------------------------------------------------------------------ */

const LIST_CONFIG = {
  users: {
    container: 'usersContent',
    endpoint: 'adminListUsers',
    noun: 'usuarios',
    emptyTitle: 'Sin usuarios',
    emptyMessage: 'No hay anfitriones que coincidan con la búsqueda.',
    params: () => ({ query: $('usersQuery').value.trim() }),
    render: renderUsers
  },
  events: {
    container: 'eventsContent',
    endpoint: 'adminListEvents',
    noun: 'eventos',
    emptyTitle: 'Sin eventos',
    emptyMessage: 'No hay eventos que coincidan con la búsqueda y el estado elegidos.',
    params: () => ({
      query: $('eventsQuery').value.trim(),
      status: $('eventsStatus').value
    }),
    render: renderEvents
  },
  media: {
    container: 'mediaContent',
    endpoint: 'adminListMedia',
    noun: 'medios',
    emptyTitle: 'Sin medios',
    emptyMessage: 'No hay fotos ni vídeos que coincidan con los filtros.',
    params: () => ({
      query: $('mediaQuery').value.trim(),
      status: $('mediaStatus').value,
      eventId: $('mediaEventId').value.trim()
    }),
    render: renderMedia
  },
  codes: {
    container: 'codesContent',
    endpoint: 'adminListInvitations',
    noun: 'códigos',
    emptyTitle: 'Sin códigos',
    emptyMessage: 'Todavía no se ha creado ningún código de invitación.',
    params: () => ({}),
    render: renderCodes
  },
  audit: {
    container: 'auditContent',
    endpoint: 'adminListAudit',
    noun: 'registros',
    emptyTitle: 'Sin registros',
    emptyMessage: 'La auditoría todavía no tiene acciones registradas.',
    params: () => ({}),
    render: renderAudit
  }
};

async function loadList(section, { append = false } = {}) {
  const config = LIST_CONFIG[section];
  const state = listState[section];
  if (!config || state.loading) return;
  if (!append) {
    state.items = [];
    state.cursor = null;
  }
  state.loading = true;
  const container = $(config.container);
  if (!append) container.replaceChildren(loadingNode('Cargando…'));
  try {
    const data = await callAdmin(config.endpoint, {
      ...config.params(),
      cursor: append ? state.cursor : null,
      limit: PAGE_LIMIT
    });
    noteBackendState(null);
    const items = Array.isArray(data.items) ? data.items : [];
    state.items = append ? [...state.items, ...items] : items;
    state.cursor = data.nextCursor || null;
    state.loaded = true;
    if (state.items.length === 0) {
      container.replaceChildren(emptyNode(config.emptyTitle, config.emptyMessage));
    } else {
      container.replaceChildren(
        config.render(state.items),
        paginationNode(section, state, config.noun)
      );
    }
  } catch (error) {
    console.error(`${config.endpoint} failed`, error);
    noteBackendState(error);
    if (append) {
      toast(humanError(error, 'No se han podido cargar más resultados.'), 'error');
      container.replaceChildren(
        config.render(state.items),
        paginationNode(section, state, config.noun)
      );
    } else {
      container.replaceChildren(errorNode(error, () => loadList(section)));
    }
  } finally {
    state.loading = false;
  }
}

function reloadSection(section) {
  if (section === 'summary') return loadSummary();
  return loadList(section);
}

/* ------------------------------------------------------------------ */
/* Usuarios                                                            */
/* ------------------------------------------------------------------ */

function renderUsers(items) {
  const rows = items.map((user) => {
    const used = Number(user.storageUsedMB) || 0;
    const limit = Number(user.planStorageLimitMB) || 0;
    const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
    const quota = el('div', 'quota-bar');
    quota.append(el('div', '', `${formatMB(used)} de ${formatMB(limit)}`));
    const track = el('div', 'quota-bar__track');
    const fill = el('div', pct >= 95 ? 'quota-bar__fill quota-bar__fill--full' : 'quota-bar__fill');
    fill.style.width = `${pct}%`;
    track.append(fill);
    quota.append(track);

    const stateBadges = el('div', 'cluster');
    stateBadges.append(user.suspended
      ? badge('Suspendido', 'danger')
      : badge('Activo', 'ok'));
    if (user.role) stateBadges.append(badge(textOrDash(user.role), 'gold'));

    return [
      stacked(textOrDash(user.email), user.uid),
      textOrDash(user.plan),
      { node: quota },
      { node: stateBadges },
      formatDate(user.createdAt),
      {
        node: actionsCell([
          actionButton('Cuota y plan', 'btn--outline', () => openQuotaModal(user)),
          user.suspended
            ? actionButton('Reactivar', 'btn--outline', () => openSuspendModal(user, false))
            : actionButton('Suspender', 'btn--danger', () => openSuspendModal(user, true))
        ])
      }
    ];
  });
  return buildTable('Usuarios',
    [{ label: 'Usuario' }, { label: 'Plan' }, { label: 'Almacenamiento' },
     { label: 'Estado' }, { label: 'Alta' }, { label: 'Acciones' }],
    rows);
}

function openQuotaModal(user) {
  const planInput = el('input', 'input');
  planInput.id = 'quotaPlan';
  planInput.type = 'text';
  planInput.maxLength = 40;
  planInput.value = user.plan || 'beta';
  const quotaInput = el('input', 'input');
  quotaInput.id = 'quotaMB';
  quotaInput.type = 'number';
  quotaInput.min = '0';
  quotaInput.max = '1048576';
  quotaInput.step = '1';
  quotaInput.value = String(Number(user.planStorageLimitMB) || 0);

  openActionModal({
    title: 'Cuota y plan',
    bodyNodes: [
      el('p', 'muted', `Ajusta el plan y el límite de almacenamiento de ${textOrDash(user.email)}.`),
      field('Plan', planInput, 'Nombre interno del plan (por ejemplo: beta).'),
      field('Límite de almacenamiento (MB)', quotaInput,
        `Ahora usa ${formatMB(user.storageUsedMB)}. Bajar el límite por debajo del uso actual puede bloquear nuevas subidas.`)
    ],
    confirmLabel: 'Guardar cambios',
    onConfirm: async () => {
      const plan = planInput.value.trim();
      const planStorageLimitMB = Number(quotaInput.value);
      if (!plan) {
        const error = new Error('plan required');
        error.userMessage = 'Escribe el nombre del plan.';
        throw error;
      }
      if (!Number.isFinite(planStorageLimitMB) || planStorageLimitMB < 0) {
        const error = new Error('quota invalid');
        error.userMessage = 'El límite debe ser un número de MB igual o mayor que 0.';
        throw error;
      }
      await callAdmin('adminSetUserQuota', { uid: user.uid, planStorageLimitMB, plan });
      noteBackendState(null);
      toast('Cuota y plan actualizados.', 'success');
      await loadList('users');
    }
  });
}

function openSuspendModal(user, suspend) {
  const reasonInput = el('textarea', 'textarea');
  reasonInput.id = 'suspendReason';
  reasonInput.maxLength = 500;
  reasonInput.placeholder = 'Motivo interno (opcional)';
  confirmModal({
    title: suspend ? 'Suspender usuario' : 'Reactivar usuario',
    message: suspend
      ? `${textOrDash(user.email)} dejará de poder entrar a su panel de anfitrión. Sus eventos y medios no se borran.`
      : `${textOrDash(user.email)} podrá volver a entrar a su panel de anfitrión.`,
    confirmLabel: suspend ? 'Suspender' : 'Reactivar',
    danger: suspend,
    extraNodes: suspend ? [field('Motivo', reasonInput)] : [],
    onConfirm: async () => {
      await callAdmin('adminSetUserSuspended', {
        uid: user.uid,
        suspended: suspend,
        reason: suspend ? reasonInput.value.trim() : ''
      });
      noteBackendState(null);
      toast(suspend ? 'Usuario suspendido.' : 'Usuario reactivado.', 'success');
      await loadList('users');
    }
  });
}

/* ------------------------------------------------------------------ */
/* Eventos                                                             */
/* ------------------------------------------------------------------ */

function renderEvents(items) {
  const rows = items.map((event) => {
    const slug = String(event.slug || '');
    const slugCell = el('div');
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      const guest = el('a', '', `/e/${slug}`);
      guest.href = `/e/${slug}`;
      guest.target = '_blank';
      guest.rel = 'noopener noreferrer';
      const wall = el('a', '', 'Live Wall');
      wall.href = `/wall/${slug}`;
      wall.target = '_blank';
      wall.rel = 'noopener noreferrer';
      slugCell.append(guest, el('div', 'cell-sub'), wall);
    } else {
      slugCell.textContent = textOrDash(slug);
    }

    const buttons = [
      actionButton('Ver medios', 'btn--outline', () => {
        $('mediaEventId').value = event.id || '';
        activateSection('media', { force: true });
      })
    ];
    if (event.status !== 'active') {
      buttons.push(actionButton('Reactivar', 'btn--outline',
        () => openEventStatusModal(event, 'active')));
    }
    if (event.status === 'active') {
      buttons.push(actionButton('Cerrar', 'btn--outline',
        () => openEventStatusModal(event, 'closed')));
    }
    if (event.status !== 'archived') {
      buttons.push(actionButton('Archivar', 'btn--danger',
        () => openEventStatusModal(event, 'archived')));
    }

    return [
      stacked(textOrDash(event.name), event.id),
      { node: slugCell },
      { node: stacked(textOrDash(event.ownerUid), '', 'cell-mono') },
      { node: statusBadge(EVENT_STATUS, event.status) },
      stacked(textOrDash(event.theme), event.mediaProvider ? `Medios: ${event.mediaProvider}` : ''),
      stacked(formatDate(event.eventDate), `Creado: ${formatDate(event.createdAt)}`),
      { node: actionsCell(buttons) }
    ];
  });
  return buildTable('Eventos',
    [{ label: 'Evento' }, { label: 'Enlace' }, { label: 'Propietario' },
     { label: 'Estado' }, { label: 'Tema' }, { label: 'Fecha' }, { label: 'Acciones' }],
    rows);
}

function openEventStatusModal(event, status) {
  const copy = {
    active: ['Reactivar evento', 'El evento volverá a aceptar subidas de invitados y su Live Wall será visible.', 'Reactivar'],
    closed: ['Cerrar evento', 'El evento dejará de aceptar subidas. El álbum y el Live Wall seguirán visibles para quien tenga el enlace.', 'Cerrar evento'],
    archived: ['Archivar evento', 'El evento dejará de aceptar subidas y su Live Wall dejará de mostrarse. Los medios no se borran y podrás reactivarlo después.', 'Archivar']
  }[status];
  confirmModal({
    title: copy[0],
    message: `«${textOrDash(event.name)}»: ${copy[1]}`,
    confirmLabel: copy[2],
    danger: status === 'archived',
    onConfirm: async () => {
      await callAdmin('adminSetEventStatus', { eventId: event.id, status });
      noteBackendState(null);
      toast('Estado del evento actualizado.', 'success');
      await loadList('events');
    }
  });
}

/* ------------------------------------------------------------------ */
/* Medios y moderación                                                 */
/* ------------------------------------------------------------------ */

function mediaPreview(item) {
  const url = safeMediaUrl(item.url);
  const type = String(item.type || '').toLowerCase();
  if (!url) {
    return el('div', 'media-thumb media-thumb--empty', 'Sin vista previa segura');
  }
  if (type === 'video') {
    const video = el('video', 'media-thumb');
    video.src = url;
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.controls = true;
    video.setAttribute('aria-label', `Vídeo de ${textOrDash(item.uploader)}`);
    return video;
  }
  const img = el('img', 'media-thumb');
  img.src = url;
  img.alt = `Foto subida por ${textOrDash(item.uploader)} en ${textOrDash(item.eventName)}`;
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  return img;
}

function renderMedia(items) {
  const rows = items.map((item) => {
    const url = safeMediaUrl(item.url);
    const detail = el('div');
    const badges = el('div', 'cluster');
    badges.append(
      badge(String(item.type || '').toLowerCase() === 'video' ? 'Vídeo' : 'Foto'),
      statusBadge(MEDIA_STATUS, item.status)
    );
    if (item.featured) badges.append(badge('Destacado', 'gold'));
    detail.append(badges);
    if (url) {
      const open = el('a', '', 'Abrir URL directa');
      open.href = url;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      const sub = el('div', 'cell-sub');
      sub.append(open);
      detail.append(sub);
    }

    const buttons = [];
    if (item.status !== 'visible') {
      buttons.push(actionButton('Aprobar', 'btn--gold',
        () => openMediaStatusModal(item, 'visible')));
    }
    if (item.status !== 'hidden') {
      buttons.push(actionButton('Ocultar', 'btn--outline',
        () => openMediaStatusModal(item, 'hidden')));
    }
    buttons.push(actionButton('Eliminar', 'btn--danger',
      () => openDeleteMediaModal(item)));

    return [
      { node: mediaPreview(item) },
      stacked(textOrDash(item.eventName), item.eventId),
      stacked(textOrDash(item.uploader), item.id),
      { node: detail },
      { node: stacked(formatMB(item.sizeMB), item.mediaProvider ? `Proveedor: ${item.mediaProvider}` : ''), numeric: false },
      stacked(formatDateTime(item.createdAt), `Caduca: ${formatDate(item.expiresAt)}`),
      { node: actionsCell(buttons) }
    ];
  });
  return buildTable('Medios',
    [{ label: 'Vista previa' }, { label: 'Evento' }, { label: 'Invitado' },
     { label: 'Estado' }, { label: 'Tamaño' }, { label: 'Subida' }, { label: 'Acciones' }],
    rows);
}

function openMediaStatusModal(item, status) {
  const approve = status === 'visible';
  confirmModal({
    title: approve ? 'Aprobar medio' : 'Ocultar medio',
    message: approve
      ? 'El medio pasará a ser visible en el álbum y podrá proyectarse en el Live Wall.'
      : 'El medio dejará de mostrarse en el álbum y en el Live Wall. '
        + 'Quien ya tenga su URL directa podría seguir abriéndola hasta que se elimine el archivo.',
    confirmLabel: approve ? 'Aprobar' : 'Ocultar',
    danger: !approve,
    onConfirm: async () => {
      await callAdmin('adminSetMediaStatus', {
        eventId: item.eventId, photoId: item.id, status
      });
      noteBackendState(null);
      toast(approve ? 'Medio aprobado.' : 'Medio ocultado.', 'success');
      await loadList('media');
    }
  });
}

function openDeleteMediaModal(item) {
  confirmModal({
    title: 'Eliminar medio',
    message: 'Se eliminará el registro del medio y se intentará borrar también '
      + 'el archivo. Esta acción no se puede deshacer.',
    confirmLabel: 'Eliminar medio',
    danger: true,
    onConfirm: async () => {
      const result = await callAdmin('adminDeleteMedia', {
        eventId: item.eventId, photoId: item.id
      });
      noteBackendState(null);
      if (result?.queued) {
        toast('Medio eliminado; el borrado del archivo quedó en cola.', 'success');
      } else if (result?.objectDeleted === false) {
        toast('Registro eliminado, pero el archivo no se pudo borrar todavía.', 'error');
      } else {
        toast('Medio y archivo eliminados.', 'success');
      }
      await loadList('media');
    }
  });
}

/* ------------------------------------------------------------------ */
/* Códigos de invitación                                               */
/* ------------------------------------------------------------------ */

function codeState(item) {
  if (item.revoked === true || item.status === 'revoked') return badge('Revocado', 'danger');
  const expires = toDate(item.expiresAt);
  if (expires && expires.getTime() < Date.now()) return badge('Caducado', 'warn');
  const maxUses = Number(item.maxUses);
  const used = Number(item.usedCount ?? item.uses ?? item.redeemedCount ?? item.timesUsed);
  if (Number.isFinite(maxUses) && Number.isFinite(used) && used >= maxUses) {
    return badge('Agotado', 'warn');
  }
  if (item.status && item.status !== 'active') return badge(textOrDash(item.status));
  return badge('Activo', 'ok');
}

function renderCodes(items) {
  const rows = items.map((item) => {
    const used = item.usedCount ?? item.uses ?? item.redeemedCount ?? item.timesUsed;
    const revoked = item.revoked === true || item.status === 'revoked';
    return [
      stacked(textOrDash(item.label), item.id),
      { node: codeState(item) },
      `${formatNumber(used ?? 0)} / ${formatNumber(item.maxUses)}`,
      stacked(formatDate(item.expiresAt), `Creado: ${formatDate(item.createdAt)}`),
      {
        node: actionsCell(revoked ? [] : [
          actionButton('Revocar', 'btn--danger', () => openRevokeCodeModal(item))
        ])
      }
    ];
  });
  return buildTable('Códigos de invitación',
    [{ label: 'Etiqueta' }, { label: 'Estado' }, { label: 'Usos' },
     { label: 'Caducidad' }, { label: 'Acciones' }],
    rows);
}

function openRevokeCodeModal(item) {
  confirmModal({
    title: 'Revocar código',
    message: `El código «${textOrDash(item.label)}» dejará de poder canjearse. `
      + 'Las cuentas ya activadas con él no se verán afectadas.',
    confirmLabel: 'Revocar código',
    danger: true,
    onConfirm: async () => {
      await callAdmin('adminRevokeInvitation', { id: item.id });
      noteBackendState(null);
      toast('Código revocado.', 'success');
      await loadList('codes');
    }
  });
}

function showCreatedCode(result) {
  const box = $('createdCodeBox');
  const code = String(result?.code || '');
  box.replaceChildren();
  if (!code) {
    box.append(el('div', 'alert alert--warning',
      'El código se ha creado, pero el servidor no lo ha devuelto en claro. '
      + 'Revoca el código recién creado y genera uno nuevo.'));
    return;
  }
  const warning = el('div', 'alert alert--warning',
    'Guarda este código ahora: solo se muestra una vez y no podrás volver a verlo. '
    + `Caducidad: ${formatDate(result.expiresAt)} · usos: ${formatNumber(result.maxUses)}.`);
  warning.setAttribute('role', 'alert');
  const row = el('div', 'created-code');
  const value = el('span', 'created-code__value', code);
  const copyBtn = el('button', 'btn btn--gold btn--sm', 'Copiar código');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast('Código copiado al portapapeles.', 'success');
    } catch {
      toast('No se pudo copiar automáticamente; selecciona el código y cópialo a mano.', 'error');
    }
  });
  const dismissBtn = el('button', 'btn btn--ghost btn--sm', 'Ya lo he guardado');
  dismissBtn.type = 'button';
  dismissBtn.addEventListener('click', () => box.replaceChildren());
  row.append(value, copyBtn, dismissBtn);
  box.append(warning, row);
}

async function createCode(event) {
  event.preventDefault();
  const button = $('createCodeBtn');
  const label = $('codeLabel').value.trim();
  const maxUses = Number($('codeMaxUses').value);
  const expiresInDays = Number($('codeExpiresDays').value);
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
    toast('Los usos máximos deben ser un número entre 1 y 1000.', 'error');
    return;
  }
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    toast('La caducidad debe ser un número de días entre 1 y 365.', 'error');
    return;
  }
  button.disabled = true;
  button.textContent = 'Creando…';
  try {
    const result = await callAdmin('adminCreateInvitation', {
      maxUses, expiresInDays, label
    });
    noteBackendState(null);
    showCreatedCode(result);
    toast('Código de invitación creado.', 'success');
    await loadList('codes');
  } catch (error) {
    console.error('adminCreateInvitation failed', error);
    noteBackendState(error);
    toast(humanError(error, 'No se ha podido crear el código.'), 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Crear código';
  }
}

/* ------------------------------------------------------------------ */
/* Auditoría                                                           */
/* ------------------------------------------------------------------ */

function auditDetail(item) {
  const parts = [];
  const target = [item.targetType, item.targetId].filter(Boolean).join(': ');
  if (target) parts.push(target);
  if (item.reason) parts.push(`Motivo: ${item.reason}`);
  const details = item.details ?? item.metadata ?? item.data;
  if (details && typeof details === 'object') {
    try {
      const json = JSON.stringify(details);
      if (json && json !== '{}') parts.push(json.slice(0, 300));
    } catch { /* detalle no serializable: se omite */ }
  } else if (details) {
    parts.push(String(details).slice(0, 300));
  }
  return parts.join(' · ') || '—';
}

function renderAudit(items) {
  const rows = items.map((item) => [
    formatDateTime(item.createdAt ?? item.timestamp ?? item.at),
    stacked(textOrDash(item.action ?? item.type ?? item.event), item.id),
    textOrDash(item.actorEmail ?? item.actorUid ?? item.actor ?? item.adminUid),
    { node: el('span', 'audit-detail', auditDetail(item)) }
  ]);
  return buildTable('Auditoría',
    [{ label: 'Fecha' }, { label: 'Acción' }, { label: 'Administrador' }, { label: 'Detalle' }],
    rows);
}

/* ------------------------------------------------------------------ */
/* Navegación entre secciones                                          */
/* ------------------------------------------------------------------ */

const SECTION_HASH = {
  summary: 'resumen', users: 'usuarios', events: 'eventos',
  media: 'medios', codes: 'codigos', audit: 'auditoria'
};

function activateSection(section, { force = false } = {}) {
  if (!SECTION_HASH[section]) section = 'summary';
  activeSection = section;
  document.querySelectorAll('[data-section]').forEach((tab) => {
    tab.setAttribute('aria-selected', String(tab.dataset.section === section));
  });
  for (const name of Object.keys(SECTION_HASH)) {
    $(`section-${name}`).hidden = name !== section;
  }
  history.replaceState(null, '', `#${SECTION_HASH[section]}`);
  if (section === 'summary') {
    if (force) loadSummary();
  } else if (force || !listState[section].loaded) {
    loadList(section);
  }
}

document.querySelectorAll('[data-section]').forEach((tab) => {
  tab.addEventListener('click', () => activateSection(tab.dataset.section));
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft'
        && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('[data-section]')];
    const index = tabs.indexOf(tab);
    const delta = (event.key === 'ArrowRight' || event.key === 'ArrowDown') ? 1 : -1;
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    next.focus();
    activateSection(next.dataset.section);
  });
});

document.querySelectorAll('[data-refresh]').forEach((button) => {
  button.addEventListener('click', () => reloadSection(button.dataset.refresh));
});
document.querySelectorAll('[data-search-form]').forEach((form) => {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    loadList(form.dataset.searchForm);
  });
});
for (const selectId of ['eventsStatus', 'mediaStatus']) {
  $(selectId).addEventListener('change', () => {
    loadList(selectId === 'eventsStatus' ? 'events' : 'media');
  });
}
$('createCodeForm').addEventListener('submit', createCode);

/* ------------------------------------------------------------------ */
/* Acceso: sesión + custom claim admin                                 */
/* ------------------------------------------------------------------ */

function showGate(which) {
  gateLoading.classList.toggle('hidden', which !== 'loading');
  gateSignIn.classList.toggle('hidden', which !== 'signIn');
  gateDenied.classList.toggle('hidden', which !== 'denied');
  adminShell.classList.toggle('hidden', which !== 'shell');
}

async function signIn() {
  signInError.classList.add('hidden');
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  // Popup sign-in gets stuck in some mobile browsers (Brave): redirect
  // there, popup on desktop.
  if (DIAG || window.matchMedia('(pointer: coarse)').matches) {
    diag('signInWithRedirect: inicio');
    await signInWithRedirect(auth, provider);
    return;
  }
  try {
    diag('signInWithPopup: inicio');
    const cred = await signInWithPopup(auth, provider);
    diag('signInWithPopup: OK', { email: cred.user?.email });
  } catch (error) {
    diagError('signInWithPopup: error', error);
    if (error?.code === 'auth/popup-closed-by-user'
        || error?.code === 'auth/cancelled-popup-request') return;
    // Popup bloqueado o no disponible (navegadores internos, etc.):
    // reintenta con redirección completa, que no necesita popup.
    try {
      diag('signInWithRedirect: inicio');
      await signInWithRedirect(auth, provider);
      return;
    } catch { /* sigue al error visible */ }
    console.error('Admin login failed', error);
    signInError.textContent = 'No se pudo abrir el acceso con Google. '
      + 'Abre esta página en tu navegador e inténtalo de nuevo.';
    signInError.classList.remove('hidden');
  }
}

async function handleUser(user) {
  diag('onAuthStateChanged', { email: user?.email || null });
  if (!user) {
    shellReady = false;
    showGate('signIn');
    return;
  }
  showGate('loading');
  try {
    let token = await user.getIdTokenResult();
    if (token.claims?.admin !== true) {
      // First-run bootstrap: if this account is the configured owner, the
      // backend grants the admin claim once; then refresh the token.
      try {
        diag('bootstrapAdmin: inicio');
        await callBackend('bootstrapAdmin', {}, user);
        diag('bootstrapAdmin: OK');
        token = await user.getIdTokenResult(true);
      } catch (e) { diagError('bootstrapAdmin: error', e); }
    }
    if (token.claims?.admin !== true) {
      $('deniedMessage').textContent =
        `La cuenta ${user.email || ''} no tiene permiso de administración de EventSnap. `
        + 'Si te acaban de conceder el permiso, cierra sesión y vuelve a entrar '
        + 'para refrescarlo.';
      showGate('denied');
      return;
    }
  } catch (error) {
    console.error('Could not read admin claim', error);
    $('deniedMessage').textContent =
      'No hemos podido verificar tu permiso de administración. '
      + 'Cierra sesión, vuelve a entrar e inténtalo de nuevo.';
    showGate('denied');
    return;
  }
  $('adminEmail').textContent = user.email || '';
  showGate('shell');
  if (!shellReady) {
    shellReady = true;
    const fromHash = Object.entries(SECTION_HASH)
      .find(([, hash]) => `#${hash}` === window.location.hash)?.[0];
    activateSection(fromHash || 'summary', { force: true });
    if ((fromHash || 'summary') !== 'summary') loadSummary();
  }
}

$('adminSignInBtn').addEventListener('click', signIn);
$('deniedSignOutBtn').addEventListener('click', () => signOut(auth));
$('adminSignOutBtn').addEventListener('click', () => signOut(auth));
getRedirectResult(auth).then((cred) => {
  diag('getRedirectResult', { email: cred?.user?.email || null });
}).catch((error) => {
  diagError('getRedirectResult: error', error);
  console.error('Redirect login failed', error);
  signInError.textContent = 'No se pudo completar el acceso con Google. '
    + `Inténtalo de nuevo. (${error?.code || 'sin código'}: `
    + `${error?.customData?._tokenResponse?.error?.message || error?.message || ''})`;
  signInError.classList.remove('hidden');
});
onAuthStateChanged(auth, handleUser);
