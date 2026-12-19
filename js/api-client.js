// Cliente del backend EventSnap: Worker API gratuito de Cloudflare
// (cloudflare/api-worker.js). Sustituye al SDK de Firebase Functions:
// cada llamada es POST /api/<nombre> con el Firebase ID token del usuario.
// Para apuntar a otro despliegue (preview/pruebas), cambia API_BASE_URL
// aquí y añade ese origen exacto a connect-src en vercel.json y a
// ALLOWED_ORIGINS del Worker.

export const API_BASE_URL = 'https://eventsnap-api.eventsnap-contacto.workers.dev';

function backendError(code, message) {
  const error = new Error(message || 'No se pudo completar la acción.');
  error.code = code;
  return error;
}

/**
 * Calls one backend endpoint (redeemInvitation / admin*) as `user`.
 * Resolves with the JSON result; rejects with an Error carrying the
 * backend `code` (invalid-argument, permission-denied, unavailable, ...)
 * so existing human-error mapping keeps working. A backend that is not
 * deployed yet surfaces as code 'unavailable', never as fake data.
 */
export async function callBackend(name, data, user) {
  if (!user || typeof user.getIdToken !== 'function') {
    throw backendError('unauthenticated', 'Debes iniciar sesión.');
  }
  let idToken;
  try {
    idToken = await user.getIdToken();
  } catch {
    throw backendError('unauthenticated', 'Debes iniciar sesión.');
  }
  let response;
  try {
    response = await fetch(`${API_BASE_URL}/api/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify(data ?? {})
    });
  } catch {
    // Red caída o Worker aún sin desplegar (el subdominio no resuelve).
    throw backendError('unavailable', 'El backend no está disponible ahora mismo.');
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = typeof body?.error?.code === 'string'
      ? body.error.code
      : response.status >= 500
        ? 'unavailable'
        : 'internal';
    throw backendError(code, body?.error?.message);
  }
  return body ?? {};
}
