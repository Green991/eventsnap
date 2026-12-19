# Cloudflare R2 Worker de EventSnap

El Worker [`r2-sign-upload-worker.js`](r2-sign-upload-worker.js) firma subidas,
recibe el objeto en R2 y borra objetos cuando lo pide el propietario del
evento.

## Endpoints

- `POST /sign-upload` — valida origen, evento, proveedor, tipo, MIME y tamaño;
  genera la ruta en servidor y devuelve URL temporal de subida.
- `PUT /upload?token=...` — verifica token, origen, tamaño exacto, MIME y
  magic bytes; rechaza sobrescrituras.
- `POST /delete-object` — exige Firebase ID token y comprueba que el usuario
  es `owner_uid` del evento antes de borrar en R2.

## Configuración

Binding R2:

- Nombre: `EVENTSNAP_MEDIA_BUCKET`
- Bucket: el bucket de medios de EventSnap.

Variables:

- `ALLOWED_ORIGINS`: orígenes HTTPS exactos separados por comas. Sin `*`.
- `PUBLIC_MEDIA_BASE_URL`: base HTTPS pública del bucket o dominio
  personalizado, sin ruta de objeto.
- `FIREBASE_PROJECT_ID`: ID del proyecto Firebase.

Secreto:

- `UPLOAD_SIGNING_SECRET`: secreto aleatorio de al menos 32 caracteres.

Opcional:

- Binding de rate limiting `UPLOAD_RATE_LIMITER`.

Si `PUBLIC_MEDIA_BASE_URL` usa un dominio personalizado, hay que añadir ese
host exacto a `isR2MediaUrl()` en `firestore.rules` y a `connect-src` en
`vercel.json` antes de desplegar.

## Retención

Configurar lifecycle en R2 para eliminar el prefijo `event_photos/` a los 30
días. Además hace falta un job servidor que limpie los metadatos expirados de
Firestore y reconcilie cuotas; el Worker no hace esa limpieza.

Consulta [`../SECURITY_DEPLOYMENT.md`](../SECURITY_DEPLOYMENT.md) para el orden
de despliegue y rollback.
