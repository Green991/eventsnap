# EventSnap — Backend gratuito (Cloudflare Worker API)

Backend de registro por invitación, panel del dueño y trabajos programados,
sin coste: **Firebase Spark** (Auth + Firestore) + **Cloudflare Workers y
R2 en plan gratuito** + **Vercel Hobby**. El backend anterior en Cloud
Functions exigía el plan de pago Blaze; fue retirado (`functions/` ya no
existe) porque el requisito del dueño es coste cero total, sin método de
pago en ningún servicio.

- Worker API: `cloudflare/api-worker.js` (+ módulos en `cloudflare/api/`),
  nombre `eventsnap-api`, URL por defecto
  `https://eventsnap-api.eventsnap-contacto.workers.dev`.
- Worker de subidas existente: `cloudflare/r2-sign-upload-worker.js`
  (`eventsnapr2`), sin cambios de contrato.
- Cliente: `js/api-client.js` (`callBackend`), sin SDK de Firebase
  Functions ni de Firebase Storage.

## Cómo funciona

- **Autenticación**: el cliente envía su Firebase ID token
  (`Authorization: Bearer …`). El Worker lo verifica con WebCrypto contra
  el JWKS de Google (firma RS256, `aud`/`iss`/`exp`/`iat`/`sub`). El rol
  dueño es el custom claim `admin: true`, verificado en servidor en todo
  endpoint `admin*`. Las reglas de Firestore no dan al claim acceso
  directo: `invitation_codes`, `audit_log` y `deletion_queue` siguen
  denegados a clientes.
- **Datos**: Firestore vía REST con una **cuenta de servicio** (JWT RS256
  → OAuth, scopes `datastore` + `identitytoolkit`). Las reglas de
  seguridad no aplican a la cuenta de servicio; por eso cada handler
  re-verifica auth/claim y valida el payload antes de tocar datos.
  Transacciones REST (`beginTransaction`/`commit`, reintento ante
  contención) para canje de invitación, creación de códigos, borrado de
  medios y cola de borrado.
- **Usuarios Auth** (deshabilitar al suspender, revocar refresh tokens,
  claims): Identity Toolkit REST (`accounts:update`/`accounts:lookup`).
- **Medios**: R2 es el único almacén de medios nuevos (fotos y vídeos,
  también en eventos legacy). El borrado admin/retención usa el binding
  `EVENTSNAP_MEDIA_BUCKET` al mismo bucket `eventsnap-media`, sin claves
  S3. Los medios legacy de Firebase Storage solo se leen; su borrado se
  encola en `deletion_queue` (`legacy_storage_queued`) para gestión
  manual, nunca se finge. `storage.rules` rechaza objetos nuevos.
- **Cron gratuito** (UTC): `0 3 * * *` retención, `30 3 * * *`
  cuota/backfill. **Dry-run por defecto**: con `JOBS_DRY_RUN` distinto de
  `"false"` los jobs solo cuentan y registran, sin mutar nada.
- **CORS** con orígenes exactos (`ALLOWED_ORIGINS`, sin comodines),
  errores genéricos `{error:{code,message}}` y rate limiting básico en
  memoria por isolate (canje: 10/10 min por usuario; admin: 180/min),
  con binding opcional `API_RATE_LIMITER` si la cuenta lo ofrece.
- Sin secreto de cuenta de servicio configurado, la API responde `503
  unavailable` y el panel muestra su aviso honesto, sin datos falsos.

## Contrato de endpoints

`POST /api/<nombre>` con ID token y payload JSON. Nombres, payloads,
resultados y códigos de error idénticos al contrato anterior:
`redeemInvitation`, `adminGetSummary`, `adminListUsers`,
`adminListEvents`, `adminListMedia`, `adminSetUserQuota`,
`adminSetUserSuspended`, `adminSetEventStatus`, `adminSetMediaStatus`,
`adminDeleteMedia`, `adminCreateInvitation`, `adminRevokeInvitation`,
`adminListInvitations`, `adminListAudit`. `GET /health` → `{ok:true}`.

Códigos: `invalid-argument` 400, `unauthenticated` 401,
`permission-denied` 403, `not-found` 404, `failed-precondition` 409,
`resource-exhausted` 429, `unavailable` 503, `internal` 500. Mensajes en
español, sin detalle interno. Códigos de invitación: 160 bits, en
Firestore solo el hash SHA-256 como id del documento; errores genéricos
idénticos para código inexistente/caducado/agotado/revocado/malformado.
Auditoría de mutaciones admin y de intentos denegados/fallidos de
llamantes autenticados, sin códigos ni secretos.

## Trabajos programados

- `retentionCleanup` (diario 03:00 UTC): reintenta `deletion_queue`
  (≤25/run) y borra medios expirados (≤50/run escaneando ≤500 con
  cursor), saltando los ya encolados. Idempotente.
- `quotaReconcile` (diario 03:30 UTC): recalcula `storage_used` desde
  metadatos reales y rellena campos legacy (`emailLower`, `nameLower`,
  `uploaderLower`, defaults, `media_provider:'r2'`). Acotado: ≤1000
  usuarios, ≤1000 eventos, ≤5000 medios, ≤1000 escrituras/run en lotes
  de 100. Si el escaneo se trunca, no sobrescribe `storage_used` con
  sumas parciales.
- Sin triggers de creación (eso era Cloud Functions): los campos
  `*Lower` de documentos nuevos los rellena el job diario, así que la
  búsqueda por prefijo puede tardar hasta un día en ver un evento/medio
  recién creado. Las mutaciones admin también rellenan `nameLower`/
  `uploaderLower` al tocar el documento.

## Límites gratuitos y qué pasa al superarlos

Cifras orientativas de los planes gratuitos; **verificar en consola al
desplegar**, pueden cambiar:

| Servicio | Límite gratuito orientativo | Al superarlo |
|---|---|---|
| Cloudflare Workers | ~100k peticiones/día, cron incluido | Error/pausa hasta el día siguiente |
| Cloudflare R2 | ~10 GB almacenados | Subidas rechazadas |
| Firestore Spark | ~50k lecturas, ~20k escrituras, ~20k borrados/día; ~1 GiB | Errores de cuota hasta el reinicio diario |
| Firebase Auth (Spark) | Uso normal incluido | — |
| Vercel Hobby | Uso personal/equipo pequeño | Pausa del despliegue |

Sin método de pago en ningún sitio **no hay cobro posible**: superar un
límite pausa o rechaza peticiones, no factura. Los lotes de los jobs y
el rate limiting están dimensionados para quedar muy por debajo de esos
límites a escala beta (hoy: 5 eventos, ~2 MB en R2). El resumen admin usa
agregaciones `count`/`sum` en vez de escanear colecciones.

## Secretos y configuración (nombres, sin valores)

| Nombre | Tipo | Uso |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Secreto del Worker API | Cuenta de servicio (Firestore REST + Identity Toolkit) |
| `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` | Secretos alternativos | Misma cuenta, campos separados |
| `INVITATION_CODE_PEPPER` | Secreto opcional | Pepper del hash de códigos (fijar antes del primer código; no rotar sin migración) |
| `ALLOWED_ORIGINS` | Var | Orígenes HTTPS exactos separados por comas |
| `FIREBASE_PROJECT_ID` | Var | `eventsnap-fefcc` |
| `JOBS_DRY_RUN` | Var | `"true"` por defecto; `"false"` activa los cron |
| `EVENTSNAP_MEDIA_BUCKET` | Binding R2 | Bucket `eventsnap-media` |
| `UPLOAD_SIGNING_SECRET` | Secreto del Worker de subidas | Firma de subidas (ya existe) |

La cuenta de servicio es potente (lee/escribe Firestore y gestiona
usuarios Auth saltándose las reglas): crear una **dedicada**, no usar la
cuenta por defecto de Firebase (suele tener rol Editor). Mínimo
privilegio orientativo en Google Cloud IAM, a verificar al crearla:
`roles/datastore.user` para datos y `roles/firebaseauth.admin` para
usuarios/claims; si algún endpoint falla por permisos, ajustar el rol
más estrecho que lo resuelva y documentarlo. La clave vive solo como
secreto del Worker (y, para el bootstrap, en un archivo local fuera del
repo); rotarla = crear clave nueva, actualizar el secreto, borrar la
antigua. Nunca en el repo, nunca en el chat.

## Bootstrap del dueño (claim admin, sin Blaze)

```bash
GOOGLE_APPLICATION_CREDENTIALS=/ruta/fuera/del/repo/clave.json \
  node scripts/set-admin-claim.mjs --email <correo-del-dueño> --grant --yes
```

Usa Identity Toolkit REST directamente (sin `firebase-admin`), preserva
otros claims y acepta `--uid`/`--revoke`. Después, cerrar sesión y
re-entrar para refrescar el ID token.

## Desarrollo y tests locales

```bash
npm test          # cliente + Worker API + estática, sin red ni credenciales
npm run test:api  # solo tests del backend (handlers, jobs, REST, HTTP)
```

La lógica vive en `cloudflare/api/` con dependencias inyectadas; los
tests usan un fake de Firestore en memoria y mocks de `fetch` para
Firestore REST, OAuth, Identity Toolkit y JWKS.

## Orden de despliegue gratuito (no ejecutado)

1. **Cuenta de servicio** en Google Cloud/Firebase (gratis en Spark):
   crear la dedicada con roles mínimos, generar clave JSON y guardarla
   fuera del repo.
2. **Secreto en el Worker**: `wrangler secret put
   FIREBASE_SERVICE_ACCOUNT_JSON -c cloudflare/wrangler.api.toml`
   (pegar el JSON en el prompt seguro de wrangler; nunca en el repo).
   Ajustar `ALLOWED_ORIGINS` en `cloudflare/wrangler.api.toml` a
   producción + preview aprobada.
3. **Índices** Firestore (`firestore.indexes.json`) y esperar a que
   estén `Enabled`.
4. **Desplegar Worker API** con `JOBS_DRY_RUN="true"`:
   `wrangler deploy -c cloudflare/wrangler.api.toml`. Comprobar
   `GET /health` y un `adminGetSummary` denegado sin claim.
5. **Bootstrap admin** con el script; re-login; verificar `/admin` con
   la cuenta dueña y la pantalla de denegado con otra.
6. **Reglas** Firestore/Storage nuevas en la misma ventana que el
   frontend (medios nuevos R2-only; eventos nuevos `media_provider`
   `r2`). Antes: respaldo y backfill de `slugs` (ver
   `SECURITY_DEPLOYMENT.md`).
7. **Frontend** en preview: landing, canje de código de prueba,
   dashboard, invitado (foto/vídeo a R2), wall, cartel, `/admin`.
8. **Activar cron**: revisar logs dry-run, poner `JOBS_DRY_RUN="false"`,
   redesplegar el Worker y comprobar la primera ejecución real
   (backfill + retención) y la auditoría.
9. **Primera invitación** desde `/admin` → Códigos y prueba de registro
   con una cuenta de prueba antes de abrirlo.

Rollback: frontend a la versión anterior de Vercel; Worker API se puede
pausar/borrar sin tocar datos (registro cerrado y `/admin` con aviso de
no disponible); cron se detiene quitando los triggers o volviendo a
dry-run; reglas a la versión anterior solo temporalmente. Los campos y
colecciones del backend son aditivos.

## Pendiente / riesgos

- Verificar en consola los límites gratuitos vigentes y los roles IAM
  mínimos reales de la cuenta de servicio al crearla.
- `ALLOWED_ORIGINS` del Worker de subidas y del API deben incluir el
  dominio final cuando exista dominio propio; hoy producción es el
  subdominio de Vercel.
- Borrado de medios legacy de Firebase Storage: encolado manual hasta
  que el bucket sea accesible o se migren los objetos a R2.
- App Check no forzado; el rate limiting en memoria es por isolate
  (best effort). PIN/URLs firmadas para privacidad real siguen
  pendientes (ver `SECURITY_DEPLOYMENT.md`).
