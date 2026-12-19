# EventSnap — Seguridad y despliegue (Fases 0, 1 y 2+3)

Este documento describe qué cambió, qué debe verificarse en consolas y el
orden seguro de despliegue. No despliegues las reglas nuevas sin completar el
backfill y las comprobaciones previas.

## Cambios de Fase 0

### Cliente

- Eliminado el flujo de código de invitación en cliente y cualquier secreto
  asociado de la documentación. Los anfitriones existentes siguen entrando;
  un usuario Google sin documento `users/{uid}` ve registro cerrado/pendiente
  de validación en servidor y el correo de contacto.
- Nombres de invitados/eventos y mensajes se renderizan con `textContent`/DOM.
  No quedan asignaciones `innerHTML` en el JavaScript propio.
- URLs de medios validadas: solo HTTPS, sin credenciales, sin hosts
  locales/privados y solo extensiones de imagen/vídeo permitidas. SVG queda
  rechazado.
- QR generado localmente; la URL del evento ya no se envía a un servicio de
  QR de terceros. JSZip también está vendorizado.
- Enlaces de invitado/muro usan `/e/:slug` y `/wall/:slug`.
- Los invitados ya no leen el perfil del anfitrión ni actualizan
  `storage_used`. La cuota debe aplicarla un backend.
- Borrado R2 real mediante Worker autenticado con Firebase ID token y
  comprobación de propietario. Si R2 falla, no se borra el metadato.
- Aviso de privacidad para invitados y páginas de privacidad, términos y
  contacto enlazadas desde el footer.

### Firestore

- `users` privado: lectura solo propietario, sin listado, sin creación ni
  borrado desde cliente y actualización limitada a `event_active_id`.
- `invitation_codes` denegado por completo a clientes.
- Nueva colección `slugs/{slug}` para resolver slugs sin listar eventos.
- Eventos: lectura por ID para invitado/muro, listado solo propietario,
  creación solo con `owner_uid == auth.uid`, campos exactos/validados y
  reserva atómica de slug. Slug/propietario/fecha inmutables.
- Fotos: creación de invitado con campos exactos, tipos, longitudes, tamaño,
  timestamps, retención, MIME/extensión, ruta UUID y URL coherentes.
  Actualización denegada; borrado solo propietario del evento.
- Todo lo no declarado queda denegado.

### Firebase Storage

- Lectura por objeto conocido, sin listado.
- Creación solo en `event_photos/{eventId}/...`, con nombre timestamp-UUID,
  evento existente, tamaño menor de 12 MB y MIME/extensión coherentes.
- Sin sobrescritura. Borrado solo propietario comprobado contra Firestore.

### Worker R2

- CORS con orígenes exactos; sin fallback `*`.
- Solo JPEG para foto y MP4/WebM/MOV para vídeo. SVG rechazado.
- El servidor genera el nombre del objeto; ignora nombres del cliente.
- Token HMAC ligado a ruta, evento, tipo, MIME, tamaño exacto, origen,
  expiración e identificador único.
- Verificación de existencia/proveedor del evento en Firestore REST.
- Comprobación de `Content-Length`, MIME y magic bytes antes de guardar.
- Objetos no sobrescribibles: si la ruta ya existe, responde conflicto.
- `POST /delete-object` exige Firebase ID token válido y que su `sub` sea el
  `owner_uid` del evento.
- Errores genéricos sin detalle interno.
- Rate limiting opcional mediante binding `UPLOAD_RATE_LIMITER`.

### Vercel

- CSP y cabeceras de seguridad compatibles con Firebase, Google Fonts,
  Tailwind CDN y medios HTTPS.
- Eliminado el rewrite catch-all que convertía rutas inexistentes en la
  landing. Quedan `/e/:slug`, `/wall/:slug` y rutas legales limpias.

## Cambios de Fase 1 (producto y moderación)

- Eventos: `event_date`, `status` (`active`|`closed`|`archived`) y
  `moderation_mode` (`off`|`approval`), opcionales en documentos legacy y
  validados por enum/formato en reglas. Solo el propietario los cambia.
- Medios: `status` (`visible`|`hidden`|`pending`) y `featured`. El invitado
  solo puede crear con el estado inicial que dicta el evento (`pending` con
  revisión previa, `visible` sin ella) y `featured: false`. Solo el
  propietario puede actualizar `status`/`featured`; ningún otro campo del
  medio es editable desde cliente.
- Evento cerrado/archivado: la UI lo explica y Firestore, Storage y el
  Worker R2 rechazan nuevas subidas. El Worker revalida el estado también al
  completar la subida, para que un token emitido antes del cierre no sirva.
- Cartel imprimible en `/poster/:slug` con QR generado en local.
- Migración legacy: no es obligatoria. Eventos sin `status`/`moderation_mode`
  se tratan como activos sin revisión; medios sin `status`/`featured`, como
  visibles no destacados. Un backfill con Admin SDK puede rellenar los campos
  para homogeneizar, pero la app y las reglas no lo exigen.
- Límite honesto: ocultar o dejar pendiente un medio lo retira del muro,
  pero su URL directa sigue abriendo. Revocar eso exige URLs firmadas o
  servir medios tras autenticación (backend).

### Orden específico de Fase 1

El cliente nuevo escribe campos que las reglas de Fase 0 rechazan, y las
reglas de Fase 1 exigen `status`/`featured` que el cliente antiguo no envía.
Por tanto, reglas y frontend de Fase 1 deben desplegarse en la misma ventana,
en este orden: Worker (compatible con ambos), reglas Firestore/Storage y
frontend inmediatamente después. Durante esa ventana breve, un invitado con
la página antigua en caché puede ver fallar una subida; debe recargar.
Probar antes en preview/proyecto test: crear evento con fecha, cerrar y
reabrir, subida con revisión previa (queda `pending`, no sale en el muro),
aprobar/ocultar/destacar, borrado en lote y cartel.

## Verificaciones obligatorias en consolas

### Firebase

1. Comparar las reglas realmente desplegadas de Firestore y Storage con las
   del repo. Pueden diferir.
2. Exportar/respaldar `users`, `events`, subcolecciones `photos` e
   `invitation_codes` antes de cambiar reglas.
3. Revisar usuarios existentes: cada anfitrión válido debe tener
   `users/{uid}`. Quien no lo tenga verá registro cerrado.
4. Backfill de `slugs/{slug}` para cada evento existente con
   `{ eventId, created_at }`, usando Admin SDK/consola. Detectar slugs
   duplicados antes de crear reservas. Los slugs legacy cortos o reservados
   se pueden seguir resolviendo si la reserva se crea por backend, pero los
   slugs nuevos deben cumplir la validación estricta.
5. Confirmar que los eventos existentes tienen `name`, `slug`, `theme`,
   `owner_uid`, `media_provider`, `wall_photo_duration_sec` y `created_at`.
   Si falta algún campo, completarlo antes de desplegar reglas.
6. Eliminar/rotar cualquier código de invitación antiguo y revisar la
   colección `invitation_codes`. Tratar todo código que haya estado en
   cliente o documentación como comprometido.
7. Activar App Check para Firestore/Storage si el plan y los clientes lo
   permiten, primero en modo monitorización y después enforcement.
8. Restringir la API key web por dominios autorizados y APIs necesarias.
9. Revisar dominios autorizados de Firebase Auth y dejar solo producción y
   entornos de prueba necesarios.
10. Verificar que el borrado de Storage con consulta cross-service a
    Firestore funciona en el proyecto. Probar con un evento/objeto de test:
    propietario puede borrar; otro usuario autenticado no.
11. Configurar presupuestos y alertas de coste/uso.
12. Los jobs de retención/cuota existen desde Fase 2+3
    (`retentionCleanup`, `quotaReconcile`), pero solo actúan cuando el
    backend esté desplegado; hasta entonces la retención y la cuota no
    están garantizadas.

### Cloudflare

1. Confirmar binding R2 `EVENTSNAP_MEDIA_BUCKET`.
2. Configurar `ALLOWED_ORIGINS` con orígenes exactos de producción y preview
   necesarios. No usar `*`.
3. Host público de medios verificado en Cloudflare el 2026-12-19:
   `pub-d6461de8cfb4446bb0d361a142cfed74.r2.dev` (bucket
   `eventsnap-media`, binding `EVENTSNAP_MEDIA_BUCKET`, variables
   `ALLOWED_ORIGINS`/`PUBLIC_MEDIA_BASE_URL` y secreto
   `UPLOAD_SIGNING_SECRET` presentes por nombre). Ese host exacto ya está
   fijado en `isR2MediaUrl()` y en `connect-src` de la CSP; si cambia
   `PUBLIC_MEDIA_BASE_URL`, actualizar ambos antes de desplegar.
4. Configurar `FIREBASE_PROJECT_ID` con el ID real del proyecto.
5. Rotar `UPLOAD_SIGNING_SECRET` si ha podido exponerse y usar al menos 32
   caracteres aleatorios.
6. Configurar lifecycle R2 para borrar `event_photos/` a los 30 días y
   verificar si debe aplicar también a objetos huérfanos.
7. Valorar binding `UPLOAD_RATE_LIMITER` y alertas de uso/coste.
8. Comprobar CORS del bucket/dominio público para descarga ZIP desde el
   origen de producción, sin abrir escritura pública.

### Vercel y dominio

1. Confirmar variables/entornos y que el despliegue usa la rama aprobada.
2. Probar CSP en preview: login Google, dashboard, subida foto/vídeo, wall,
   QR, ZIP y borrado.
3. Decidir dominio propio. Al cambiarlo, actualizar `ALLOWED_ORIGINS`,
   dominios autorizados de Firebase Auth, restricciones de API key y enlaces
   públicos.
4. Completar responsable legal, dirección y revisión de privacidad/términos
   antes de captar tráfico.

## Orden seguro de despliegue

1. **Preparar datos:** respaldo, revisión de usuarios/eventos, backfill de
   slugs y normalización de campos.
2. **Preparar Worker:** configurar variables/binding y desplegar primero el
   Worker compatible. El cliente nuevo envía `sizeBytes` y usa
   `/delete-object`; el Worker antiguo no es compatible con ese contrato.
3. **Desplegar frontend en preview:** probar con anfitrión existente, usuario
   Google sin acceso, invitado, wall, foto R2, foto fallback Firebase, vídeo,
   ZIP y borrado R2/Firebase.
4. **Probar reglas en emulador o proyecto de test:** especialmente batch
   evento+slug, creación de foto de invitado, denegación de autoescalado de
   cuota/rol, borrado cruzado y borrado Storage cross-service.
5. **Desplegar reglas Firestore/Storage** solo tras el backfill y con la
   ventana de despliegue coordinada con el frontend.
6. **Promover frontend a producción** y repetir smoke tests con un evento de
   prueba.
7. **Monitorizar** errores de permisos, subidas fallidas, costes y objetos
   huérfanos durante las primeras horas/días.

## Rollback

- Frontend: volver al despliegue anterior de Vercel.
- Worker: volver a la versión anterior solo junto con el frontend anterior,
  porque el contrato de firmado cambió.
- Reglas: restaurar las reglas anteriores desde el respaldo de consola. No
  hacerlo a la ligera: reabre riesgos conocidos, así que debe ser temporal y
  con registro del motivo.
- Datos: el backfill de `slugs` es aditivo y puede quedarse aunque se revierta
  el frontend. No borrar usuarios/eventos como parte del rollback.
- Si el problema es solo el host R2 en reglas/CSP, corregir la allowlist con
  el host exacto en vez de abrir URLs arbitrarias.

## Cambios de Fase 2+3 (rediseño, backend y panel del dueño)

- Sistema de diseño propio (`css/design-system.css`) sin Tailwind Play CDN,
  sin Google Fonts/Material Symbols y sin imágenes hotlinkeadas: landing,
  dashboard, invitado, wall, cartel, legales y `/admin` comparten tokens
  crema/dorado/editorial, contraste AA en texto, foco visible y táctil
  ≥44px. CSS muerto eliminado (`landing.css` reescrito,
  `dashboard-pastel.css` y configs Tailwind borrados).
- CSP endurecida: fuera `'unsafe-eval'`, Tailwind y Google Fonts;
  `style-src 'self'`; `connect-src` añade `https://*.cloudfunctions.net`
  para las callable. Ruta `/admin` con `X-Robots-Tag: noindex`.
- Backend Cloud Functions v2 (Node 20, `europe-west1`, Admin SDK):
  `redeemInvitation` (códigos hasheados con caducidad/usos, canje atómico
  que crea el perfil), callable `admin*` con claim `admin: true`
  verificado en servidor, auditoría de mutaciones y jobs diarios de
  retención/cuota con dry-run. Contrato y secretos por nombre en
  `docs/backend.md`.
- Panel del dueño `/admin`: resumen, usuarios, eventos, medios/moderación,
  códigos y auditoría, con búsqueda, paginación y confirmaciones. Sin
  claim, pantalla de denegado; sin backend, aviso honesto (sin datos
  falsos).
- Reglas: `invitation_codes`, `audit_log` y `deletion_queue` denegados a
  clientes; el claim admin no da acceso directo por reglas. Anfitrión
  suspendido no crea/edita eventos ni recibe subidas (Firestore, Storage y
  Worker R2 vía espejo `owner_suspended` en el evento).
- `firebase.json` + `firestore.indexes.json` versionados.

### Orden específico de Fase 2+3 (backend → reglas → frontend)

1. **Decidir Blaze** con presupuesto y alertas de gasto antes de activarlo:
   Cloud Functions/Secret Manager/Scheduler lo exigen. El uso esperado es
   bajo, pero Blaze no tiene techo de gasto automático.
2. **Secretos y params** (nombres en `docs/backend.md`): crear
   `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` en Secret Manager y
   `functions/.env` con `R2_ACCOUNT_ID`/`R2_BUCKET` antes del primer
   despliegue de funciones, aunque sea con valores de un bucket de prueba;
   sin credenciales R2 válidas los borrados R2 se encolan en
   `deletion_queue` en vez de ejecutarse.
3. **Índices primero**: desplegar `firestore.indexes.json` y esperar a que
   estén `Enabled` antes que las funciones que los usan.
4. **Funciones en dry-run**: desplegar con `FUNCTIONS_DRY_RUN=true`, revisar
   logs de `retentionCleanup`/`quotaReconcile`, forzar una ejecución de
   `quotaReconcile` para el backfill legacy (`*Lower`, defaults) y solo
   después quitar el dry-run.
5. **Bootstrap del dueño**: `scripts/set-admin-claim.mjs` con credenciales
   de servicio fuera del repo; cerrar sesión y re-entrar para refrescar el
   token; verificar `/admin` con esa cuenta y la pantalla de denegado con
   otra.
6. **Reglas** Firestore/Storage de Fase 2+3 en la misma ventana que el
   frontend (el cliente nuevo canjea invitaciones y lee `suspended`).
7. **Frontend** en preview: landing, canje de código de prueba, dashboard,
   invitado, wall, cartel, `/admin` completo y smoke tests de Fase 0/1.
8. **Promover y monitorizar** invocaciones, errores, coste Blaze, cola de
   borrado y auditoría los primeros días.

Rollback Fase 2+3: frontend a la versión anterior de Vercel; funciones se
pueden desactivar/borrar sin tocar datos (el registro volvería a estar
cerrado y `/admin` mostraría backend no disponible); reglas a la versión
anterior solo temporalmente; los campos nuevos (`suspended`, `*Lower`,
`owner_suspended`, colecciones solo-backend) son aditivos y pueden quedarse.

### Pendiente tras Fase 2+3

- PIN/privacidad real del álbum y URLs firmadas para medios ocultos.
- Bloqueo de subidas en tiempo real al superar cuota y rate limit/captcha
  de invitados obligatorio.
- App Check forzado en callable y en Firestore/Storage.
- Dominio propio (canonical/OG), host R2 exacto en reglas/CSP y legales
  completos: bloqueantes heredados de Fase 0 que siguen vigentes.
