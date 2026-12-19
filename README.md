# EventSnap

EventSnap permite a los invitados de un evento subir fotos y vídeos escaneando
un código QR, sin instalar una app ni crear una cuenta. El anfitrión gestiona
el álbum desde su panel y puede proyectar los medios en un Live Wall.

## Estado actual

- **Fase 0** endureció la seguridad (reglas de mínimo privilegio, sin XSS,
  Worker R2 firmado, cabeceras CSP).
- **Fase 1** completó el producto del anfitrión e invitado (tema/fecha/estado,
  moderación previa, cartel QR, subida múltiple con reintento).
- **Fase 2+3** añade sistema de diseño propio sin Tailwind CDN ni fuentes o
  imágenes externas, landing y páginas rediseñadas, registro por
  invitación validado en servidor y panel del dueño en `/admin`.
- **Fase 3 (gratis)** migra el backend de Cloud Functions (exigía Blaze,
  de pago) a un Worker API de Cloudflare en plan gratuito.

Stack con coste cero: Firebase Spark (Auth + Firestore) + Cloudflare
Workers/R2 gratuitos (subidas, API admin/invitaciones y cron de
retención/cuota; R2 es el único almacén de medios nuevos) + Vercel Hobby
para el frontend estático. Sin método de pago en ningún servicio: superar
un límite gratuito pausa/rechaza, no factura. QR y ZIP se generan
localmente con librerías vendorizadas.

> El backend está implementado y probado en local, **sin desplegar**.
> Consulta [`docs/backend.md`](docs/backend.md) y
> [`SECURITY_DEPLOYMENT.md`](SECURITY_DEPLOYMENT.md) antes de desplegar nada.
> Las reglas nuevas requieren backfill de slugs y verificación de la
> configuración real de Firebase/Cloudflare.

## Rutas

- `/` — landing, acceso de anfitriones y canje de código de invitación.
- `/dashboard.html` — panel del anfitrión.
- `/admin` — panel del dueño (solo cuenta con custom claim `admin: true`;
  sin claim muestra pantalla de denegado; sin backend desplegado, aviso
  honesto de no disponible).
- `/e/:slug` — cámara/subida para invitados.
- `/wall/:slug` — Live Wall.
- `/poster/:slug` — cartel imprimible A5/A4 con QR e instrucciones.
- `/privacidad.html`, `/terminos.html`, `/contacto.html` — páginas legales y
  de contacto. Son borradores pendientes de revisión legal y de completar los
  datos del responsable.

## Registro de anfitriones

Los anfitriones existentes entran con Google como siempre. Un anfitrión nuevo
necesita un **código de invitación** creado por el dueño desde `/admin`
(sección Códigos): el código se guarda en Firestore solo como hash, con
caducidad y usos máximos, y se canjea atómicamente en el endpoint
`redeemInvitation` del Worker API, que crea el perfil `users/{uid}` (plan beta, 200 MB).
Sin código válido no hay registro; la alternativa pública es la lista de
espera por correo. Ningún código vive en el cliente.

El rol de dueño es el custom claim `admin: true`, verificado en servidor en
todo endpoint admin; nunca un campo editable en cliente. Bootstrap del primer
admin (con credenciales de servicio del dueño, fuera del repo):

```bash
GOOGLE_APPLICATION_CREDENTIALS=/ruta/fuera/del/repo/clave.json \
  node scripts/set-admin-claim.mjs --email <correo-del-dueño> --grant --yes
```

Después hay que cerrar sesión y volver a entrar para refrescar el token.

## Modelo de datos

### `users/{uid}`

Perfil privado del anfitrión. Solo el propietario puede leerlo y el cliente
solo puede actualizar `event_active_id`. Rol, plan, cuota y `suspended` son
campos de backend; el cliente no puede crear usuarios ni autoeditarlos. Un
anfitrión suspendido no puede crear/editar eventos ni recibir subidas
(reglas + espejo `owner_suspended` en sus eventos para el Worker R2).

### `events/{eventId}`

Campos: `name`, `slug`, `theme`, `owner_uid`, `media_provider`,
`wall_photo_duration_sec`, `created_at`, y desde Fase 1 `event_date`
(`YYYY-MM-DD` o `null`), `status` (`active`|`closed`|`archived`) y
`moderation_mode` (`off`|`approval`). Los eventos legacy sin estos campos se
interpretan como activos, sin fecha y sin revisión previa. El backend añade
`nameLower` (búsqueda) y `owner_suspended` (espejo de suspensión); ninguno es
editable desde cliente. Un evento cerrado o archivado no acepta subidas: lo
comprueban la UI, las reglas de Firestore y el Worker R2.

### `slugs/{slug}`

Reserva pública de slug con `eventId` y `created_at`. Permite resolver
`/e/:slug` sin dar acceso público a listar todos los eventos. La creación del
evento y la reserva del slug se hacen en un batch atómico.

### `events/{eventId}/photos/{photoId}`

Metadatos validados del medio: URL, nombre opcional del invitado, tipo, MIME,
tamaño, ruta, proveedor, fecha de creación y caducidad a 30 días, más
`status` (`visible`|`hidden`|`pending`), `featured` y `uploaderLower`
(búsqueda, backend). Al crear, el invitado solo puede aportar el estado
inicial que dicta el evento y `featured: false`. Ocultar un medio lo retira
del muro, pero no revoca su URL directa.

### Colecciones solo-backend

`invitation_codes/{hash}` (códigos hasheados con caducidad/usos),
`audit_log` (toda mutación admin) y `deletion_queue` (borrados de objetos
pendientes, p. ej. medios legacy de Firebase Storage). Las tres están
denegadas por completo a clientes; el claim `admin` no da acceso directo por
reglas.

### Objetos

`event_photos/{eventId}/{timestamp}-{uuid}.{jpg|mp4|webm|mov}`

## Backend

`cloudflare/api-worker.js` (+ `cloudflare/api/`) contiene los endpoints
`redeemInvitation` y `admin*` (resumen, listas paginadas de
usuarios/eventos/medios/códigos/auditoría, cuota/plan, suspender/reactivar,
estado de evento, moderar/borrar medios, crear/revocar códigos) y los jobs
diarios por Cron Triggers `retentionCleanup` (borra medios expirados) y
`quotaReconcile` (recalcula `storage_used` desde medios reales y hace
backfill de campos de búsqueda), idempotentes y con dry-run por defecto
(`JOBS_DRY_RUN`). Contrato completo, secretos por nombre, límites
gratuitos y orden de despliegue en [`docs/backend.md`](docs/backend.md).

## Desarrollo y pruebas

No hay build de producción. Pruebas locales (sin credenciales ni Java):

```bash
npm test                 # cliente + Worker API + comprobación estática
npm run test:api         # solo backend
python3 -m http.server 4173
```

Las rutas bonitas `/e/:slug`, `/wall/:slug`, `/poster/:slug` y `/admin` las
resuelve Vercel en producción; en local se pueden usar `app.html?slug=...`,
`wall.html?slug=...`, `poster.html?slug=...` y `admin.html`.

## Limitaciones conocidas

- El álbum es de URL no enlazada, no un ACL privado: quien conoce el slug o el
  ID del evento puede leer sus medios, incluidos los ocultos o pendientes por
  URL directa. PIN y URLs firmadas siguen pendientes.
- La cuota se reconcilia en servidor (job diario) pero la subida de invitados
  aún no se bloquea en tiempo real al superar el límite; el panel avisa al
  anfitrión y el dueño puede ajustar cuota/suspender desde `/admin`.
- La retención de 30 días la ejecuta `retentionCleanup` cuando el backend
  esté desplegado; hasta entonces sigue siendo declarativa.
- Sin dominio propio no hay canonical/`og:url`/`og:image` absolutos.
- App Check no está forzado todavía; el rate limiting de la API es
  básico (en memoria por isolate).
