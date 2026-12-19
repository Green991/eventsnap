'use strict';

/**
 * Error type shared by the pure library and the handler layer.
 * `code` uses the Firebase callable error-code vocabulary; `message` is
 * always safe to show to a client (never internal detail, never whether a
 * secret-bearing record exists).
 */
class BackendError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
  }
}

const invalidArgument = () =>
  new BackendError('invalid-argument', 'Solicitud no válida.');
const unauthenticated = () =>
  new BackendError('unauthenticated', 'Debes iniciar sesión.');
const permissionDenied = () =>
  new BackendError('permission-denied', 'No tienes permiso para esta acción.');
const notFound = () =>
  new BackendError('not-found', 'Recurso no encontrado.');
const failedPrecondition = (message) =>
  new BackendError('failed-precondition', message || 'La acción no es posible ahora.');

module.exports = {
  BackendError,
  invalidArgument,
  unauthenticated,
  permissionDenied,
  notFound,
  failedPrecondition,
};
