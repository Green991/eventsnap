/**
 * Error type shared by the API Worker handlers.
 * `code` keeps the vocabulary the web client already understands
 * (invalid-argument, unauthenticated, ...); `message` is always safe to
 * show to a client: never internal detail, never whether a secret-bearing
 * record exists.
 */
export class BackendError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
  }
}

export const invalidArgument = () =>
  new BackendError('invalid-argument', 'Solicitud no válida.');
export const unauthenticated = () =>
  new BackendError('unauthenticated', 'Debes iniciar sesión.');
export const permissionDenied = () =>
  new BackendError('permission-denied', 'No tienes permiso para esta acción.');
export const notFound = () =>
  new BackendError('not-found', 'Recurso no encontrado.');
export const failedPrecondition = (message) =>
  new BackendError('failed-precondition', message || 'La acción no es posible ahora.');
export const resourceExhausted = () =>
  new BackendError(
    'resource-exhausted',
    'Demasiadas peticiones seguidas. Espera unos minutos y vuelve a intentarlo.'
  );
export const unavailable = () =>
  new BackendError('unavailable', 'El servicio no está disponible ahora mismo.');
export const internalError = () =>
  new BackendError('internal', 'No se pudo completar la acción.');

/** HTTP status for each backend error code. */
export const HTTP_STATUS_BY_CODE = {
  'invalid-argument': 400,
  unauthenticated: 401,
  'permission-denied': 403,
  'not-found': 404,
  'failed-precondition': 409,
  'already-exists': 409,
  'resource-exhausted': 429,
  unavailable: 503,
  internal: 500,
};
