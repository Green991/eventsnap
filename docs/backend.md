# EventSnap — Backend (Fase 2+3)

Backend de registro por invitación, panel del dueño y trabajos programados.
Stack sin cambios: Firebase Auth/Firestore/Storage + Cloudflare R2 + Vercel.
Cloud Functions v2 (Node 20, Admin SDK) en `functions/`, región
**`europe-west1`** — el cliente web debe llamar con
`getFunctions(app, 'europe-west1')`.

> **Plan Blaze obligatorio.** Cloud Functions (y Secret Manager / Cloud
> Scheduler) exige el plan de pago Blaze de Firebase. No se ha activado
> nada: activarlo es decisión del dueño, con presupuesto y alertas de gasto
> configurados antes del primer despliegue. El coste esperado a escala beta
> es bajo (invocaciones puntuales + 2 jobs diarios), pero Blaze no tiene
> techo duro de gasto: el riesgo es un bucle/abuso que dispare invocaciones
> o lecturas. Mitigaciones ya en código: `maxInstances: 10`, límites de
> página/escaneo en listas y jobs, agregaciones `count()`/`sum()` en vez de
> escanear colecciones para el resumen. Queda pendiente App Check para las
> callables (ver bloqueantes).

## Modelo de seguridad

- **Rol dueño = custom claim `admin: true`**, verificado en servidor en
  *toda* callable `admin*` (`requireAdmin`). Las reglas de Firestore **no**
  dan al claim acceso directo a datos: `invitation_codes`, `audit_log` y
  `deletion_queue` están denegados a clientes, admin incluido. Todo pasa
  por callables.
- **Registro solo por invitación validada en servidor.** Sin código válido
  no se crea `users/{uid}` y las reglas siguen impidiendo crear eventos sin
  perfil. Los anfitriones existentes siguen entrando; `redeemInvitation`
  con perfil ya creado devuelve `alreadyHost` sin consumir el código.
- **Códigos**: 160 bits de entropía, formato `XXXX-…` (8 grupos de 4).
  En Firestore solo existe el **hash SHA-256 del código normalizado como id
  del documento**; el código en claro solo aparece en la respuesta de
  `adminCreateInvitation`. Caducidad, usos máximos, revocación y canje
  atómico por transacción (incrementa usos + crea perfil). Errores
  genéricos idénticos para código inexistente/caducado/agotado/revocado/
  malformado: no se filtra si un código existe.
  - *Pepper opcional*: si `INVITATION_CODE_PEPPER` está en el entorno de la
    función, se mezcla en el hash. Con códigos de 160 bits no es necesario;
    si se usa, hay que fijarlo **antes** de crear el primer código y no
    rotarlo sin migración (los códigos existentes dejarían de coincidir).
- **Auditoría**: toda mutación admin con éxito, y los intentos denegados/
  fallidos de llamantes autenticados, se escriben en `audit_log`
  (actor, acción, objetivo, detalles saneados, resultado). Nunca se guardan
  códigos en claro ni secretos. La escritura de auditoría es *best effort*
  tras la mutación (si falla, se registra en logs pero no se convierte una
  acción completada en error del cliente; p. ej. no se pierde un código
  recién creado).
- **Validación estricta**: payloads con claves desconocidas se rechazan;
  ids, enums, rangos y longitudes se validan en servidor; los errores al
  cliente son genéricos, sin detalle interno.
- **Anfitrión suspendido** (`users.suspended`): Auth deshabilitado +
  refresh tokens revocados al suspender; las reglas impiden que cree/edite
  eventos o modere medios, y que los invitados suban a sus eventos
  (Firestore + Storage, una lectura extra por subida). **Pendiente fuera de
  este ámbito**: el Worker R2 (`cloudflare/`) debe espejar la comprobación
  de suspensión al firmar/completar subidas; hasta entonces un invitado
  podría subir el objeto a R2 pero el metadato en Firestore sería rechazado
  (objeto huérfano, no visible). La suspensión no oculta el álbum ya
  existente: para eso el admin cierra/archiva el evento u oculta medios.

## Contrato callable

Todas exigen Auth. Las `admin*` exigen además claim `admin: true`.
Fechas devueltas como ISO 8601 o `null`. Errores `HttpsError` con códigos
estándar (`unauthenticated`, `permission-denied`, `invalid-argument`,
`not-found`, `failed-precondition`, `internal`) y mensajes en español.

### `redeemInvitation {code}` → `{ok:true, created, alreadyHost?}`

Crea el perfil host: `email`, `emailLower`, `role:'host'`, `plan:'beta'`,
`plan_storage_limit:200`, `storage_used:0`, `suspended:false`,
`event_active_id:null`, `invitedByCodeId` (hash), `createdAt`.

### `adminGetSummary {}`

`{users, suspendedUsers, events, activeEvents, media, images, videos,
storageMB, storageByProvider:{firebase,r2,unknown}, pendingMedia,
hiddenMedia, activeInvitations, generatedAt}`.
Usa `count()` y agregaciones `sum(sizeMB)`; `unknown` = total − firebase −
r2 (medios legacy sin proveedor). `activeEvents` se deriva
(total − cerrados − archivados) para contar eventos legacy sin `status`.
`images` cuenta `type:'photo'` + legacy `'image'`.

### Listas paginadas

`{items, nextCursor}`; `limit` 1–100 (def. 25); `cursor` opaco (devuelto
tal cual por el cliente; internamente lleva la ruta del último doc, porque
en `collectionGroup` el id solo no es único). Búsqueda por prefijo sobre
campos `*Lower` (ver backfill). Orden: fecha de creación descendente, o
alfabético por el campo buscado cuando hay `query`.

- `adminListUsers {query?, cursor?, limit?}` → items
  `{uid,email,role,plan,planStorageLimitMB,storageUsedMB,suspended,createdAt}`.
  `query` = prefijo de `emailLower`.
- `adminListEvents {query?, status?, cursor?, limit?}` → items
  `{id,name,slug,ownerUid,status,theme,eventDate,mediaProvider,createdAt}`.
  `query` con forma de slug (con guiones) busca por `slug`; el resto por
  prefijo de `nameLower`. `status`: `active|closed|archived` (los legacy
  sin `status` solo aparecen tras el backfill de `quotaReconcile`).
- `adminListMedia {query?, status?, eventId?, cursor?, limit?}` → items
  `{id,eventId,eventName,url,type,status,featured,uploader,sizeMB,
  mediaProvider,path,createdAt,expiresAt}` vía `collectionGroup('photos')`
  (o subcolección si hay `eventId`). `type` es el almacenado:
  `'photo'|'video'` (legacy `'image'` se devuelve tal cual). `query` =
  prefijo de `uploaderLower`. `mediaProvider:'unknown'` si falta/otro.
- `adminListInvitations {cursor?, limit?}` → items
  `{id,label,maxUses,usedCount,expiresAt,revoked,createdAt,createdBy}`.
  `id` es solo un **prefijo de 12 caracteres del hash**;
  `adminRevokeInvitation` acepta ese prefijo o el id completo devuelto al
  crear (si el prefijo fuera ambiguo, error `failed-precondition`).
- `adminListAudit {cursor?, limit?}` → items
  `{id,action,actorUid,actorEmail,targetType,targetId,details,createdAt}`.

### Mutaciones admin

- `adminSetUserQuota {uid, planStorageLimitMB, plan?}` — rango
  0–102400 MB; `plan` texto corto `[a-z0-9_-]` (se guarda en minúsculas).
  Escribe `plan_storage_limit` (+ `plan` si viene).
- `adminSetUserSuspended {uid, suspended, reason?}` — actualiza
  `users.suspended/suspendedAt/suspendedBy/suspensionReason`, deshabilita o
  habilita en Auth y revoca refresh tokens al suspender. Impide
  auto-suspensión del admin que llama. Idempotente.
- `adminSetEventStatus {eventId, status}` — `active|closed|archived`.
- `adminSetMediaStatus {eventId, photoId, status}` —
  `visible|hidden|pending`. Un medio `deletionPending` no puede pasar a
  visible/pending.
- `adminDeleteMedia {eventId, photoId}` →
  `{ok, objectDeleted, queued}`. Borra el objeto (Storage si
  `firebase`; R2 por API S3 con firma SigV4 si los secretos están
  configurados) y después el metadato, ajustando `storage_used` del dueño
  sin bajar de 0, en transacción. Si el objeto no se puede borrar (R2 sin
  configurar, proveedor desconocido, ruta no segura, error del proveedor):
  **no** borra el metadato; lo marca `hidden` + `deletionPending` y crea un
  doc determinista en `deletion_queue` (`queued:true`). El job diario
  reintenta la cola. Solo se borran rutas con la forma exacta de subida
  `event_photos/{eventId}/{timestamp}-{uuid}.{jpg|mp4|webm|mov}`.
- `adminCreateInvitation {maxUses, expiresInDays, label?}` →
  `{id, code, maxUses, expiresAt}`. `maxUses` 1–1000, `expiresInDays`
  1–365, `label` ≤80. El código en claro solo va en esta respuesta.
- `adminRevokeInvitation {id}` — id completo o prefijo de la lista.
  Idempotente.

## Trabajos programados (`onSchedule`, Europe/Madrid)

- `retentionCleanup` (diario 03:00): reintenta `deletion_queue`
  (≤100/run) y borra medios con `expiresAt` pasado (objeto + metadato,
  misma lógica que `adminDeleteMedia`), ≤200 borrados/run escaneando
  ≤2000, saltando los ya encolados para que una cola atascada no bloquee
  expiraciones nuevas. Idempotente.
- `quotaReconcile` (diario 03:30): recalcula `storage_used` de cada
  anfitrión desde los metadatos reales y rellena campos por defecto/
  búsqueda que falten: `emailLower`, `nameLower`, `uploaderLower`,
  `suspended:false`, `plan:'beta'`, `role:'host'`,
  `plan_storage_limit:200` si inválido, `status`/`moderation_mode`/
  `featured` legacy, y `createdAt`/`created_at` si falta (marcado con
  `createdAtBackfilled:true`). Acotado: ≤10000 usuarios, ≤10000 eventos,
  ≤50000 medios escaneados y ≤5000 escrituras/run (prioridad: usuarios →
  eventos → medios); si hay más, los siguientes runs convergen.
- **Dry-run**: con `FUNCTIONS_DRY_RUN=true` en el entorno, ambos jobs solo
  cuentan y registran; no mutan nada (ni auditoría). Pensado para el primer
  despliegue: desplegar en dry-run, revisar logs, luego desactivar.
- Triggers `onDocumentCreated` de eventos/fotos mantienen `nameLower`/
  `uploaderLower` (y defaults de evento) al día sin esperar al job diario.
  Coste: una escritura extra por evento/foto creada.

### Backfill y búsqueda

Los campos `*Lower` no los escribe el cliente (las reglas exigen campos
exactos). Los rellena el trigger al crear y `quotaReconcile` para lo
existente. Hasta completar el primer reconcile, la búsqueda por prefijo y
el filtro `status:'active'/'visible'` pueden no ver documentos legacy sin
esos campos. Recomendado: ejecutar `quotaReconcile` una vez tras desplegar
(consola de Cloud Scheduler → *Force run*) antes de anunciar el panel.

## Datos nuevos / campos añadidos

- `invitation_codes/{sha256}`: `label, maxUses, usedCount, active, revoked,
  expiresAt, createdAt, createdBy, createdByEmail, lastRedeemedAt?,
  revokedAt?, revokedBy?`. Sin código en claro.
- `audit_log/{auto}`: `action, actorUid, actorEmail, targetType, targetId,
  details, outcome, createdAt`.
- `deletion_queue/{sha256(eventId/photoId)}`: `eventId, photoId, ownerUid,
  path, provider, sizeMB, status:'pending'|'failed', reason,
  lastErrorCode, attempts, createdAt, updatedAt`.
- `users`: + `emailLower, plan, suspended, suspendedAt/By,
  suspensionReason, invitedByCodeId, quotaUpdatedAt/By`.
- `events`: + `nameLower, statusUpdatedAt/By`.
- `photos`: + `uploaderLower, deletionPending, deletionQueuedAt,
  statusUpdatedAt/By`.
- Índices en `firestore.indexes.json` (collectionGroup `photos` por
  estado/fecha/tipo/proveedor/uploader/expiración, eventos por
  estado/fecha/nombre/slug, invitaciones activas, cola de borrado).
  Desplegar índices **antes** que las funciones que los usan y esperar a
  que estén `Enabled`.

## Secretos y configuración (nombres, sin valores)

| Nombre | Tipo | Uso |
|---|---|---|
| `R2_ACCESS_KEY_ID` | Secret Manager (`defineSecret`) | Borrado R2 SigV4 |
| `R2_SECRET_ACCESS_KEY` | Secret Manager (`defineSecret`) | Borrado R2 SigV4 |
| `R2_ACCOUNT_ID` | Param (`functions/.env`, no secreto) | Host R2 S3 |
| `R2_BUCKET` | Param (`functions/.env`, no secreto) | Bucket R2 |
| `INVITATION_CODE_PEPPER` | Entorno, opcional | Pepper del hash (ver arriba) |
| `FUNCTIONS_DRY_RUN` | Entorno, opcional | `true` = jobs sin mutar |

Los secretos R2 deben **crearse antes del primer despliegue**
(`firebase functions:secrets:set R2_ACCESS_KEY_ID`, etc.), aunque sea con
valores placeholder: si faltan o son inválidos, los borrados R2 se encolan
en `deletion_queue` en vez de fallar. La clave R2 debe tener permiso de
borrado sobre el bucket (token S3 de Cloudflare con *Object Read & Write*
limitado a ese bucket). Confirmar también el host público R2 exacto
(bloqueante heredado de Fase 0 para reglas/CSP).

## Bootstrap del dueño (claim admin)

```bash
npm --prefix functions install
GOOGLE_APPLICATION_CREDENTIALS=/ruta/fuera/del/repo/key.json \
  node scripts/set-admin-claim.mjs --email <correo-del-dueño> --grant --yes
```

`scripts/set-admin-claim.mjs` resuelve `firebase-admin` desde `functions/`
(el `package.json` raíz no cambia), exige `--yes` explícito y credenciales
del dueño fuera del repo, preserva otros claims y acepta `--uid` /
`--revoke`. Tras asignarlo, el dueño debe cerrar sesión y volver a entrar
(o forzar refresh del ID token) para que el claim aplique.

## Desarrollo y tests locales

```bash
npm --prefix functions test   # node --test, sin credenciales ni Java
npm test                      # suite raíz (cliente/worker/estática)
```

La lógica vive en `functions/lib/` con dependencias inyectadas
(`handlers.js`, `jobs.js`, `media-service.js`) y módulos puros
(`invitations.js`, `validation.js`, `quota.js`, `sigv4.js`,
`serialize.js`, `errors.js`); `functions/index.js` es solo el cableado con
Admin SDK. Los tests usan un fake de Firestore en memoria
(`functions/test/fake-firestore.mjs`).

## Orden de despliegue sugerido (no ejecutado)

1. Aprobar Blaze + presupuesto/alertas. Crear secretos R2 y
   `functions/.env` con `R2_ACCOUNT_ID`/`R2_BUCKET`.
2. Desplegar índices y reglas (`firestore.indexes.json`,
   `firestore.rules`, `storage.rules`) y esperar índices `Enabled`.
   Coordinar con el orden de Fase 0/1 (backfill de slugs, Worker, host R2).
   Verificar que todo anfitrión válido tiene `users/{uid}`: editar eventos
   ahora exige perfil no suspendido.
3. Desplegar funciones con `FUNCTIONS_DRY_RUN=true`; revisar logs de los
   jobs; forzar un run de cada uno.
4. Asignar claim admin al dueño (bootstrap) y re-login.
5. Desactivar dry-run; forzar `quotaReconcile` (backfill) y comprobar
   resumen/listas con la cuenta del dueño.
6. Crear la primera invitación desde el panel y probar el registro con una
   cuenta de prueba antes de abrirlo.

Rollback: las funciones son aditivas; desactivar el registro = revocar
invitaciones. Los jobs se pueden pausar en Cloud Scheduler. Las reglas
nuevas solo endurecen (colecciones backend denegadas, suspensión); revertir
reglas no expone datos del backend porque ningún cliente los escribió.

## Bloqueantes / decisiones para el coordinador

- **Blaze** sin activar (coste/riesgo arriba) y secretos R2 sin crear.
- **Worker R2**: espejar suspensión del dueño al firmar/completar subidas;
  confirmar host público R2 exacto en reglas/CSP (heredado Fase 0).
- **App Check** en callables: no forzado (`enforceAppCheck` off) para no
  romper el cliente actual; activarlo cuando el frontend lo soporte.
- **Frontend**: `getFunctions(app,'europe-west1')`; flujo de registro llama
  `redeemInvitation` tras Google Sign-In si no hay perfil; el panel admin
  usa el contrato de arriba (revocar con el `id` parcial de la lista es
  válido; `type` de medio es `'photo'|'video'`).
- README raíz y `SECURITY_DEPLOYMENT.md` no se han tocado: integrarlos con
  este documento.
