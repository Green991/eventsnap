// Traza de diagnóstico compartida (?diag=1): visible, copiable y
// persistente entre redirecciones. Norma del proyecto: logs primero,
// diagnóstico con el error delante, nada de adivinar.
export /* Diagnóstico temporal (?diag=1): traza visible y persistente entre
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


export { diag, diagError };
