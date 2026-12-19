import { db } from './firebase-config.js';
import { resolveEventFromLocation, injectThemeStyles } from './event-loader.js';
import { serverTimestamp, addDoc, collection, Timestamp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { diag, diagError } from './diag.js';
import { buildMediaFileName, safeMediaUrl, sanitizeEventName, sanitizeUploaderName, setButtonLabel, setStatusMessage } from './security.js';

// UI Elements
const loadingBlock = document.getElementById('loadingBlock');
const invalidBlock = document.getElementById('invalidBlock');
const validBlock = document.getElementById('validBlock');
const invalidMsg = document.getElementById('invalidMsg');

// Dynamic Text Elements
const couplePill = document.getElementById('couplePill');
const coupleName = document.getElementById('coupleName');
const footerCouple = document.getElementById('footerCouple');
const mainTitle = document.getElementById('mainTitle');
const subtitle = document.getElementById('subtitle');

// Camera Elements
const takeBtn = document.getElementById('takeBtn');
const videoBtn = document.getElementById('videoBtn');
const startRecordBtn = document.getElementById('startRecordBtn');
const switchCameraBtn = document.getElementById('switchCameraBtn');
const cameraInput = document.getElementById('cameraInput');
const previewWrap = document.getElementById('previewWrap');
const preview = document.getElementById('preview');
const previewVideo = document.getElementById('previewVideo');
const sendBtn = document.getElementById('sendBtn');
const retakeBtn = document.getElementById('retakeBtn');
const postCaptureActions = document.getElementById('postCaptureActions');
const uploaderNameInput = document.getElementById('uploaderName');
const statusDiv = document.getElementById('status');
const progressContainer = document.getElementById('progressContainer');
const progressBar = document.getElementById('progressBar');
const progressText = document.getElementById('progressText');
const galleryBtn = document.getElementById('galleryBtn');
const galleryInput = document.getElementById('galleryInput');
const closedBlock = document.getElementById('closedBlock');
const closedTitle = document.getElementById('closedTitle');
const closedMsg = document.getElementById('closedMsg');
const closedEventMeta = document.getElementById('closedEventMeta');
const eventMeta = document.getElementById('eventMeta');
const moderationNotice = document.getElementById('moderationNotice');
const uploadQueueWrap = document.getElementById('uploadQueueWrap');
const uploadQueueList = document.getElementById('uploadQueue');

// State
let currentEventId = null;
let currentEventData = null;
let selectedMedia = null;
let previewUrl = null;
let mediaRecorder = null;
let recorderStream = null;
let recorderChunks = [];
let recordingStopTimeout = null;
let isRecording = false;
let currentRecordingHasAudio = false;
let isVideoPreviewReady = false;
let currentFacingMode = 'environment'; // 'environment' | 'user'

// Video Constraints (mobile-first)
const MAX_VIDEO_DURATION_SEC = 6;
const MAX_VIDEO_SIZE_MB = 10;
const VIDEO_MAX_WIDTH = 1280;
const VIDEO_MAX_HEIGHT = 720;
const VIDEO_BITRATE = 850_000;
const AUDIO_BITRATE = 96_000;
let takeBtnDefault = ['📸', 'Hacer foto'];
let videoBtnDefault = ['🎥', 'Abrir cámara vídeo'];
let startRecordBtnDefault = ['🔴', 'Empezar grabación'];
let switchCameraBtnDefault = ['🔄', 'Cambiar a frontal'];
// R2 es el único almacén de medios nuevos: Firebase Storage exigiría el
// plan de pago Blaze para el bucket existente y el coste debe ser cero.
const MEDIA_PROVIDER_R2 = 'r2';
const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
function buildRetentionExpiryTimestamp() {
    return Timestamp.fromMillis(Date.now() + RETENTION_MS);
}
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const R2_WORKER_BASE_URL = 'https://eventsnapr2.eventsnap-contacto.workers.dev';
const R2_SIGN_UPLOAD_ENDPOINT = `${R2_WORKER_BASE_URL}/sign-upload`;
const MAX_PHOTOS_PER_BATCH = 20;
const MAX_ORIGINAL_PHOTO_BYTES = 30 * 1024 * 1024;
const ALLOWED_PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const GUEST_NAME_STORAGE_KEY = 'eventsnap:guest-name';
// Cola de subida múltiple (galería): se procesa de una en una.
const uploadQueue = [];
let isProcessingQueue = false;
let queueItemCounter = 0;

// 1. Event Detection & Theming
async function init() {
  diag('invitado: init');
    let resolved;
    try {
        resolved = await resolveEventFromLocation();
    } catch (error) {
        diagError('invitado: resolver evento error', error);
        console.error('Error resolving event:', error);
        showError('Error al cargar el evento.');
        return;
    }

    if (!resolved?.slug) {
        showError('Falta el identificador del evento.');
        return;
    }

    try {
        if (!resolved.eventId || !resolved.eventData) {
            showError(`Evento no encontrado: ${resolved.slug}`);
            return;
        }

        currentEventId = resolved.eventId;
        diag('invitado: evento resuelto', { slug: resolved.slug });
        currentEventData = resolved.eventData;
        const galleryAllowed = currentEventData?.allow_gallery_uploads === true;
        galleryBtn?.classList.toggle('hidden', !galleryAllowed);
        const galleryHint = document.getElementById('galleryHint');
        if (galleryHint) {
            galleryHint.textContent = galleryAllowed
                ? 'Puedes elegir hasta 20 fotos o vídeos cortos (máx. 6 s) de una vez.'
                : 'Haz la foto o graba el vídeo en el momento: así todo queda espontáneo 📸';
        }
        diag('invitado: galería permitida', { galleryAllowed });

        // Apply Theme
        applyTheme(currentEventData);
        loadingBlock.classList.add('hidden');

        const eventStatus = normalizeEventStatus(currentEventData?.status);
        if (eventStatus !== 'active') {
            showClosedState(eventStatus, currentEventData);
            return;
        }

        // La fecha es informativa: un evento que aún no ha empezado NO se bloquea.
        const dateLabel = formatEventDate(currentEventData?.event_date);
        if (dateLabel && eventMeta) {
            eventMeta.textContent = `📅 ${dateLabel}`;
            eventMeta.classList.remove('hidden');
        }
        if (isModerationApproval(currentEventData)) {
            moderationNotice?.classList.remove('hidden');
        }
        preloadGuestName();
        validBlock.classList.remove('hidden');

    } catch (error) {
        diagError('invitado: cargar evento error', error);
        console.error("Error loading event:", error);
        showError("Error al cargar el evento.");
    }
}

function applyTheme(eventData) {
    const theme = injectThemeStyles(eventData.theme || 'wedding');
    const name = sanitizeEventName(eventData.name) || 'EventSnap';

    // Update Texts
    couplePill.textContent = name;
    coupleName.textContent = name;
    footerCouple.textContent = name;
    document.title = `${name} - EventSnap`;

    if (theme === 'gym') {
        // Custom Gym Texts
        mainTitle.textContent = "MOMENTOS ÉPICOS";
        const strongName = document.createElement('strong');
        strongName.textContent = name;
        subtitle.replaceChildren(
            document.createTextNode('Captura el esfuerzo, la gloria y la fiesta.'),
            document.createElement('br'),
            document.createTextNode('Se guardará en el álbum privado de '),
            strongName,
            document.createTextNode(' 💪')
        );
        takeBtnDefault = ['📸', 'FOTO RÁPIDA'];
        videoBtnDefault = ['🎥', 'ABRIR CÁMARA VÍDEO'];
        startRecordBtnDefault = ['🔴', 'EMPEZAR GRABACIÓN'];
        switchCameraBtnDefault = ['🔄', 'CAMBIAR A FRONTAL'];
    } else {
        document.body.classList.add('bubbles');
        takeBtnDefault = ['📸', 'Hacer foto'];
        videoBtnDefault = ['🎥', 'Abrir cámara vídeo'];
        startRecordBtnDefault = ['🔴', 'Empezar grabación'];
        switchCameraBtnDefault = ['🔄', 'Cambiar a frontal'];
    }

    setButtonLabel(takeBtn, ...takeBtnDefault);
    setVideoActionButtons('idle');
}

function showError(msg) {
    loadingBlock.classList.add('hidden');
    invalidBlock.classList.remove('hidden');
    if (invalidMsg) invalidMsg.textContent = msg;
}

// --- Contrato de datos Fase 1 (events) ---
function normalizeEventStatus(raw) {
    return raw === 'closed' || raw === 'archived' ? raw : 'active';
}
function isModerationApproval(eventData) {
    return eventData?.moderation_mode === 'approval';
}
function initialMediaStatus() {
    return isModerationApproval(currentEventData) ? 'pending' : 'visible';
}
function formatEventDate(raw) {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
    const [y, m, d] = raw.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return '';
    return new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}
function showClosedState(eventStatus, eventData) {
    validBlock.classList.add('hidden');
    if (closedTitle) closedTitle.textContent = eventStatus === 'archived'
        ? 'Este evento ha terminado' : 'Este evento ya no acepta fotos';
    if (closedMsg) closedMsg.textContent = eventStatus === 'archived'
        ? 'El evento terminó y su álbum ya no está disponible. ¡Gracias por haber formado parte!'
        : 'El anfitrión ha cerrado la subida de fotos. Tus fotos ya enviadas quedan en su álbum. ¡Gracias por participar!';
    const dateLabel = formatEventDate(eventData?.event_date);
    if (closedEventMeta) closedEventMeta.textContent = dateLabel ? `📅 ${dateLabel}` : '';
    closedBlock?.classList.remove('hidden');
}

// --- Nombre del invitado recordado en el dispositivo (solo el nombre) ---
function preloadGuestName() {
    try {
        const saved = window.localStorage.getItem(GUEST_NAME_STORAGE_KEY);
        if (saved && uploaderNameInput && !uploaderNameInput.value) {
            uploaderNameInput.value = saved.slice(0, 60);
        }
    } catch { /* almacenamiento no disponible: se sigue sin recordar */ }
}
function rememberGuestName() {
    try {
        const name = String(uploaderNameInput?.value || '').trim().slice(0, 60);
        if (name) window.localStorage.setItem(GUEST_NAME_STORAGE_KEY, name);
        else window.localStorage.removeItem(GUEST_NAME_STORAGE_KEY);
    } catch { /* sin almacenamiento: no bloquea la subida */ }
}

// --- Subida múltiple desde la galería ---
galleryBtn?.addEventListener('click', () => galleryInput?.click());
galleryInput?.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length || !currentEventId) return;
    if (normalizeEventStatus(currentEventData?.status) !== 'active') {
        setStatusMessage(statusDiv, 'Este evento ya no acepta fotos.', 'warning');
        return;
    }
    let accepted = files;
    if (files.length > MAX_PHOTOS_PER_BATCH) {
        accepted = files.slice(0, MAX_PHOTOS_PER_BATCH);
        setStatusMessage(statusDiv, `Puedes subir hasta ${MAX_PHOTOS_PER_BATCH} fotos de una vez. Hemos cogido las ${MAX_PHOTOS_PER_BATCH} primeras; el resto puedes subirlas en otra tanda.`, 'warning');
    }
    for (const file of accepted) {
        uploadQueue.push({ id: ++queueItemCounter, file, name: file.name || 'Foto', state: 'waiting', progress: 0, error: '' });
    }
    renderUploadQueue();
    void processUploadQueue();
});

function queueStateLabel(item) {
    if (item.state === 'waiting') return 'Esperando…';
    if (item.state === 'uploading') return `Subiendo… ${Math.round(item.progress)}%`;
    if (item.state === 'done') return isModerationApproval(currentEventData)
        ? '✅ Enviada, pendiente de revisión del anfitrión' : '✅ Hecha';
    return `⚠️ ${item.error || 'No se pudo subir.'}`;
}

function renderUploadQueue() {
    if (!uploadQueueList || !uploadQueueWrap) return;
    uploadQueueWrap.classList.toggle('hidden', uploadQueue.length === 0);
    const rows = uploadQueue.map((item) => {
        const li = document.createElement('li');
        li.className = 'upload-item';
        li.dataset.state = item.state;
        const name = document.createElement('span');
        name.className = 'upload-item-name';
        name.textContent = item.name;
        name.title = item.name;
        const state = document.createElement('span');
        state.className = 'upload-item-state';
        state.setAttribute('role', 'status');
        state.textContent = queueStateLabel(item);
        li.append(name, state);
        if (item.state === 'uploading' || item.state === 'waiting') {
            const bar = document.createElement('div');
            bar.className = 'upload-item-bar';
            bar.setAttribute('role', 'progressbar');
            bar.setAttribute('aria-label', `Progreso de ${item.name}`);
            bar.setAttribute('aria-valuemin', '0');
            bar.setAttribute('aria-valuemax', '100');
            bar.setAttribute('aria-valuenow', String(Math.round(item.progress)));
            const fill = document.createElement('div');
            fill.style.width = `${Math.min(100, Math.max(0, item.progress))}%`;
            bar.appendChild(fill);
            li.appendChild(bar);
        }
        if (item.state === 'error') {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'upload-retry';
            retry.textContent = 'Reintentar';
            retry.setAttribute('aria-label', `Reintentar la subida de ${item.name}`);
            retry.addEventListener('click', () => {
                item.state = 'waiting'; item.progress = 0; item.error = '';
                renderUploadQueue();
                void processUploadQueue();
            });
            li.appendChild(retry);
        }
        return li;
    });
    uploadQueueList.replaceChildren(...rows);
}

async function processUploadQueue() {
    if (isProcessingQueue) return;
    isProcessingQueue = true;
    rememberGuestName();
    try {
        for (;;) {
            const item = uploadQueue.find((entry) => entry.state === 'waiting');
            if (!item) break;
            item.state = 'uploading'; item.progress = 0;
            renderUploadQueue();
            try {
                await uploadGalleryPhoto(item);
                item.state = 'done'; item.progress = 100;
            } catch (error) {
                diagError('invitado: subida galería error', error);
                console.error('Gallery upload error:', error);
                item.state = 'error';
                item.error = extractUploadErrorMessage(error);
            }
            renderUploadQueue();
        }
        const done = uploadQueue.filter((i) => i.state === 'done').length;
        const failed = uploadQueue.filter((i) => i.state === 'error').length;
        if (done && !failed) {
            setStatusMessage(statusDiv, isModerationApproval(currentEventData)
                ? '¡Fotos enviadas! 🎉 El anfitrión las revisará antes de proyectarlas.'
                : '¡Fotos subidas con éxito! 🎉', 'success');
        } else if (done && failed) {
            setStatusMessage(statusDiv, `Se han subido ${done} foto(s). ${failed} no se pudo/pudieron subir: puedes reintentarla(s) sin repetir las demás.`, 'warning');
        } else if (failed) {
            setStatusMessage(statusDiv, 'No se pudo subir ninguna foto. Revisa el aviso de cada una y reintenta.', 'error');
        }
    } finally {
        isProcessingQueue = false;
    }
}

async function uploadGalleryPhoto(item) {
  diag('invitado: subida galería inicio', { name: item?.file?.name, size: item?.file?.size });
    const file = item.file;
    const mime = String(file.type || '').toLowerCase().split(';')[0].trim();
    if (['video/mp4', 'video/quicktime', 'video/webm'].includes(mime)) {
        if (!file.size) throw new Error('Ese vídeo parece vacío o dañado. Elige otro.');
        if (file.size > MAX_VIDEO_SIZE_MB * 1024 * 1024) {
            throw new Error(`El archivo supera los ${MAX_VIDEO_SIZE_MB} MB. Elige un vídeo más corto o ligero.`);
        }
        let durationSec;
        try { durationSec = await getVideoDurationSeconds(file); }
        catch { throw new Error('No pudimos leer ese vídeo. Puede estar dañado o en un formato no compatible; elige otro.'); }
        if (durationSec > MAX_VIDEO_DURATION_SEC + 0.2) {
            throw new Error(`La duración máxima del vídeo es de ${MAX_VIDEO_DURATION_SEC} segundos. Recórtalo o graba uno nuevo.`);
        }
        const videoFile = new File([file], normalizeFileName(file.name, extensionFromMimeType(mime, 'mp4')), {
            type: mime, lastModified: Date.now()
        });
        const uploadResult = await uploadMediaFile({
            selectedFile: videoFile, mediaType: 'video', eventId: currentEventId,
            onProgress: (progress) => { item.progress = progress; renderUploadQueue(); }
        });
        await createMediaDocument({
            source: 'gallery',
            uploadResult, mediaType: 'video', mimeType: mime,
            fileSizeBytes: videoFile.size,
            durationSec: Math.min(MAX_VIDEO_DURATION_SEC, Number(durationSec.toFixed(2))),
            hasAudio: true
        });
        return;
    }
    if (!ALLOWED_PHOTO_MIME_TYPES.includes(mime)) {
        throw new Error('Ese formato no se puede subir. Elige una foto JPG, PNG o WebP, o un vídeo MP4/WebM de hasta 6 segundos (las fotos HEIC del iPhone no valen: haz una captura o cambia el formato en Ajustes).');
    }
    if (!file.size) throw new Error('Esa foto parece vacía o dañada. Elige otra.');
    if (file.size > MAX_ORIGINAL_PHOTO_BYTES) {
        throw new Error('Esa foto es demasiado grande. Elige una versión más ligera.');
    }
    let compressedBlob;
    try {
        compressedBlob = await compressImage(file);
    } catch {
        throw new Error('No pudimos leer esa foto. Puede estar dañada o en un formato no compatible; elige otra.');
    }
    if (!compressedBlob?.size || compressedBlob.size > MAX_UPLOAD_BYTES) {
        throw new Error('La foto sigue siendo demasiado grande tras comprimirla. Elige una más ligera.');
    }
    const imageFile = new File([compressedBlob], normalizeFileName(file.name, 'jpg'), {
        type: 'image/jpeg', lastModified: Date.now()
    });
    const uploadResult = await uploadMediaFile({
        selectedFile: imageFile, mediaType: 'photo', eventId: currentEventId,
        onProgress: (progress) => { item.progress = progress; renderUploadQueue(); }
    });
    await createMediaDocument({
        source: 'gallery',
        uploadResult, mediaType: 'photo', mimeType: 'image/jpeg',
        fileSizeBytes: imageFile.size, durationSec: null, hasAudio: null
    });
}

async function createMediaDocument({ uploadResult, mediaType, mimeType, fileSizeBytes, durationSec, hasAudio, source = 'capture' }) {
    const mediaDoc = {
        url: uploadResult.downloadURL,
        mediaUrl: uploadResult.downloadURL,
        uploader: sanitizeUploaderName(uploaderNameInput.value),
        createdAt: serverTimestamp(),
        expiresAt: buildRetentionExpiryTimestamp(),
        retentionDays: RETENTION_DAYS,
        type: mediaType,
        durationSec: durationSec ?? null,
        mimeType,
        sizeMB: fileSizeBytes / (1024 * 1024),
        path: uploadResult.storagePath,
        mediaProvider: uploadResult.provider,
        // Contrato Fase 1: las reglas lo exigirán.
        status: initialMediaStatus(),
        featured: false,
        source
    };
    if (mediaType === 'video') mediaDoc.hasAudio = Boolean(hasAudio);
    const ref = await addDoc(collection(db, 'events', currentEventId, 'photos'), mediaDoc);
    diag('invitado: documento medio creado', { id: ref.id, status: mediaDoc.status });
}

// 2. Camera Logic
takeBtn.addEventListener('click', () => {
    cameraInput.click();
});

const camOverlay = document.getElementById('camOverlay');
const camView = document.getElementById('camView');
const camRecord = document.getElementById('camRecord');
const camTimer = document.getElementById('camTimer');
const camProgressBar = document.getElementById('camProgressBar');
const camControls = document.getElementById('camControls');
const camReview = document.getElementById('camReview');
let camTimerInterval = null;

function closeCamOverlay() {
    camOverlay?.classList.add('hidden');
    if (camTimerInterval) { clearInterval(camTimerInterval); camTimerInterval = null; }
    if (camView) { camView.srcObject = null; camView.removeAttribute('src'); camView.controls = false; }
}
document.getElementById('camClose')?.addEventListener('click', () => {
    if (isRecording) stopVideoRecording();
    cleanupRecorderState(); isVideoPreviewReady = false; closeCamOverlay();
    diag('camara: cerrada por el invitado');
});
document.getElementById('camSwitch')?.addEventListener('click', async () => {
    if (isRecording) return;
    const next = currentFacingMode === 'environment' ? 'user' : 'environment';
    await openVideoCameraPreview({ facingMode: next, switching: true });
});
camRecord?.addEventListener('click', async () => {
    if (isRecording) { stopVideoRecording(); return; }
    await startVideoRecording();
});
document.getElementById('camRepeat')?.addEventListener('click', async () => {
    camReview?.classList.add('hidden'); camControls?.classList.remove('hidden');
    if (camView) { camView.controls = false; camView.removeAttribute('src'); }
    await openVideoCameraPreview();
});
document.getElementById('camUse')?.addEventListener('click', () => {
    closeCamOverlay(); diag('camara: video aceptado, enviando');
    sendBtn.click();
});

videoBtn?.addEventListener('click', async () => {
    if (isRecording) return;
    camOverlay?.classList.remove('hidden');
    camReview?.classList.add('hidden'); camControls?.classList.remove('hidden');
    diag('camara: abriendo visor');
    await openVideoCameraPreview();
    if (!isVideoPreviewReady) closeCamOverlay();
});

startRecordBtn?.addEventListener('click', async () => {
    if (isRecording) {
        stopVideoRecording();
        return;
    }
    await startVideoRecording();
});

switchCameraBtn?.addEventListener('click', async () => {
    if (isRecording) {
        setStatusMessage(statusDiv, 'No puedes cambiar de cámara mientras grabas. Detén la grabación primero.', 'warning');
        return;
    }

    const nextFacingMode = currentFacingMode === 'environment' ? 'user' : 'environment';
    await openVideoCameraPreview({ facingMode: nextFacingMode, switching: true });
});

cameraInput.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!ALLOWED_PHOTO_MIME_TYPES.includes(String(file.type || '').toLowerCase().split(';')[0].trim())) {
        setStatusMessage(statusDiv, 'Ese formato no se puede subir. Haz la foto de nuevo o elige una JPG, PNG o WebP.', 'error');
        return;
    }

    // Show loading or processing state if needed
    takeBtn.textContent = "Procesando...";
    takeBtn.disabled = true;
    if (videoBtn) videoBtn.disabled = true;

    try {
        const compressedBlob = await compressImage(file);

        // Create a new File object from the blob to keep properties consistent
        const normalizedName = normalizeFileName(file.name, 'jpg');
        const imageFile = new File([compressedBlob], normalizedName, {
            type: 'image/jpeg',
            lastModified: Date.now()
        });

        selectedMedia = {
            file: imageFile,
            type: 'photo',
            durationSec: null,
            mimeType: imageFile.type,
            hasAudio: null
        };

        // Preview
        setImagePreview(compressedBlob);
        previewWrap.classList.remove('hidden');
        sendBtn.classList.remove('hidden');
        postCaptureActions?.classList.remove('hidden');
        statusDiv.textContent = "";

    } catch (error) {
        console.error("Compression failed:", error);
        setStatusMessage(statusDiv, 'No pudimos leer esa foto. Hazla de nuevo, por favor.', 'error');
    } finally {
        setButtonLabel(takeBtn, ...takeBtnDefault);
        takeBtn.disabled = false;
        if (!isRecording && videoBtn) videoBtn.disabled = false;
    }
});

async function openVideoCameraPreview(options = {}) {
    if (!isVideoRecordingSupported()) {
        setStatusMessage(statusDiv, 'Tu navegador no soporta grabación de vídeo. Usa un móvil con Chrome o Safari actualizado.', 'error');
        return;
    }

    const preferredFacingMode = options?.facingMode || currentFacingMode || 'environment';
    const switching = Boolean(options?.switching);

    try {
        if (recorderStream || mediaRecorder) {
            cleanupRecorderState();
        }

        selectedMedia = null;
        sendBtn.classList.add('hidden');
        postCaptureActions?.classList.add('hidden');
        takeBtn.disabled = true;
        setVideoActionButtons('opening');
        statusDiv.textContent = 'Solicitando cámara...';

        const videoConstraints = {
            video: {
                facingMode: { ideal: preferredFacingMode },
                width: { ideal: VIDEO_MAX_WIDTH },
                height: { ideal: VIDEO_MAX_HEIGHT },
                frameRate: { ideal: 24, max: 30 }
            }
        };

        const streamResult = await getRecorderStreamWithAudioFallback(videoConstraints, preferredFacingMode);
        recorderStream = streamResult.stream;
        currentRecordingHasAudio = streamResult.hasAudio;
        currentFacingMode = streamResult.facingMode || preferredFacingMode;
        updateSwitchCameraButtonText();

        if (streamResult.usedFallbackWithoutAudio) {
            setStatusMessage(statusDiv, 'No se pudo activar el micrófono. Se grabará vídeo sin audio.', 'warning');
        }

        const mimeType = getSupportedVideoMimeType();
        const recorderOptions = {
            videoBitsPerSecond: VIDEO_BITRATE
        };
        if (currentRecordingHasAudio) {
            recorderOptions.audioBitsPerSecond = AUDIO_BITRATE;
        }
        if (mimeType) recorderOptions.mimeType = mimeType;

        mediaRecorder = new MediaRecorder(recorderStream, recorderOptions);
        recorderChunks = [];

        mediaRecorder.ondataavailable = (event) => {
            if (event.data && event.data.size > 0) {
                recorderChunks.push(event.data);
            }
        };

        mediaRecorder.onerror = (event) => {
            console.error('MediaRecorder error:', event.error);
            setStatusMessage(statusDiv, 'No se pudo grabar el vídeo. Intenta de nuevo.', 'error');
            cleanupRecorderState();
            setRecordingUI(false);
        };

        mediaRecorder.onstop = async () => {
            try {
                const recorderMime = mediaRecorder?.mimeType || mimeType || 'video/webm';
                const recordedBlob = new Blob(recorderChunks, { type: recorderMime });

                if (!recordedBlob.size) {
                    throw new Error('Recorded blob is empty.');
                }

                const durationSec = await getVideoDurationSeconds(recordedBlob);
                const safeDuration = Math.min(MAX_VIDEO_DURATION_SEC, Number(durationSec.toFixed(2)));
                const sizeMB = recordedBlob.size / (1024 * 1024);

                if (safeDuration > MAX_VIDEO_DURATION_SEC + 0.2) {
                    throw new Error('Video duration exceeded max limit.');
                }

                if (sizeMB > MAX_VIDEO_SIZE_MB) {
                    setStatusMessage(statusDiv, `El vídeo pesa ${sizeMB.toFixed(1)} MB. Máximo permitido: ${MAX_VIDEO_SIZE_MB} MB. Reintenta con menos movimiento o mejor luz.`, 'error');
                    resetUI();
                    return;
                }

                const ext = extensionFromMimeType(recordedBlob.type || 'video/webm', 'webm');
                const fileName = buildMediaFileName(ext);
                const videoFile = new File([recordedBlob], fileName, {
                    type: recordedBlob.type || 'video/webm',
                    lastModified: Date.now()
                });

                selectedMedia = {
                    file: videoFile,
                    type: 'video',
                    durationSec: safeDuration,
                    mimeType: videoFile.type,
                    hasAudio: currentRecordingHasAudio
                };

                setVideoPreview(videoFile);
                if (camView) {
                    camView.srcObject = null;
                    camView.src = URL.createObjectURL(videoFile);
                    camView.controls = true; camView.muted = false; camView.loop = true;
                    camView.play().catch(() => {});
                }
                camTimer?.classList.add('hidden');
                if (camProgressBar) camProgressBar.style.width = '0';
                camControls?.classList.add('hidden');
                camReview?.classList.remove('hidden');
                diag('camara: vista previa lista');
                sendBtn.classList.remove('hidden');
                postCaptureActions?.classList.remove('hidden');
                setStatusMessage(statusDiv, `Vídeo ${currentRecordingHasAudio ? 'con' : 'sin'} audio listo (${safeDuration.toFixed(1)}s). Puedes enviarlo.`, 'success');
            } catch (error) {
                console.error('Video processing error:', error);
                setStatusMessage(statusDiv, 'No se pudo procesar el vídeo. Intenta de nuevo.', 'error');
                resetUI();
            } finally {
                cleanupRecorderState();
                setRecordingUI(false);
            }
        };

        // Live preview while recording
        clearPreviewURL();
        preview.classList.add('hidden');
        previewVideo.classList.remove('hidden');
        previewVideo.controls = false;
        previewVideo.muted = true;
        previewVideo.autoplay = true;
        previewVideo.playsInline = true;
        previewVideo.setAttribute('playsinline', 'true');
        previewVideo.setAttribute('webkit-playsinline', 'true');
        previewVideo.srcObject = recorderStream;
        if (camView) { camView.controls = false; camView.muted = true; camView.srcObject = recorderStream; camView.play().catch(() => {}); }
        previewWrap.classList.add('hidden');

        const tryStartLivePreview = () => {
            return previewVideo.play().catch((previewError) => {
                console.warn('Live preview play() failed while recording:', previewError);
                setStatusMessage(statusDiv, 'Se está grabando, pero tu móvil bloqueó la vista previa en directo.', 'warning');
            });
        };

        if (previewVideo.readyState >= 1) {
            await tryStartLivePreview();
        } else {
            previewVideo.onloadedmetadata = () => {
                previewVideo.onloadedmetadata = null;
                void tryStartLivePreview();
            };
        }

        isVideoPreviewReady = true;
        setVideoActionButtons('ready');
        takeBtn.disabled = false;
        if (!streamResult.usedFallbackWithoutAudio) {
            setStatusMessage(statusDiv, `${switching ? 'Cámara cambiada' : 'Cámara lista'} (${currentFacingMode === 'environment' ? 'trasera' : 'frontal'}). Pulsa "Empezar grabación"${currentRecordingHasAudio ? ' (con audio)' : ''}.`);
        }
    } catch (error) {
        console.error('openVideoCameraPreview error:', error);
        const denied = error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError';
        setStatusMessage(statusDiv, denied ? 'Permisos de cámara/micrófono denegados. Actívalos en tu navegador para grabar con audio.' : 'No se pudo iniciar la cámara para vídeo. Intenta de nuevo.', 'error');
        cleanupRecorderState();
        takeBtn.disabled = false;
        setVideoActionButtons('idle');
    }
}

async function startVideoRecording() {
    if (!isVideoPreviewReady || !mediaRecorder || !recorderStream) {
        setStatusMessage(statusDiv, 'Primero pulsa "Abrir cámara vídeo".', 'warning');
        return;
    }

    if (mediaRecorder.state !== 'inactive') {
        return;
    }

    mediaRecorder.start();
    isRecording = true;
    diag('camara: grabando');
    camRecord?.classList.add('recording');
    camTimer?.classList.remove('hidden');
    try { navigator.vibrate?.(40); } catch {}
    const startedAt = Date.now();
    if (camTimerInterval) clearInterval(camTimerInterval);
    camTimerInterval = setInterval(() => {
        const elapsed = Math.min(MAX_VIDEO_DURATION_SEC, (Date.now() - startedAt) / 1000);
        if (camTimer) camTimer.textContent = `0:0${Math.floor(elapsed)} / 0:06`;
        if (camProgressBar) camProgressBar.style.width = `${(elapsed / MAX_VIDEO_DURATION_SEC) * 100}%`;
    }, 100);
    setRecordingUI(true);
    setStatusMessage(statusDiv, `Grabando vídeo ${currentRecordingHasAudio ? 'con' : 'sin'} audio... máximo 6 segundos.`);

    recordingStopTimeout = setTimeout(() => {
        stopVideoRecording();
    }, MAX_VIDEO_DURATION_SEC * 1000);
}

function stopVideoRecording() {
    if (!mediaRecorder) return;

    if (recordingStopTimeout) {
        clearTimeout(recordingStopTimeout);
        recordingStopTimeout = null;
    }

    if (mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
    }

    isRecording = false;
    setRecordingUI(false);
    camRecord?.classList.remove('recording');
    if (camTimerInterval) { clearInterval(camTimerInterval); camTimerInterval = null; }
    try { navigator.vibrate?.(40); } catch {}
    diag('camara: grabacion detenida');
    statusDiv.textContent = 'Procesando vídeo...';
}

function setRecordingUI(recording) {
    if (recording) {
        takeBtn.disabled = true;
        sendBtn.classList.add('hidden');
        postCaptureActions?.classList.add('hidden');
        if (videoBtn) videoBtn.disabled = true;
        if (startRecordBtn) {
            startRecordBtn.disabled = false;
            setButtonLabel(startRecordBtn, '⏹️', 'Detener grabación');
        }
        if (switchCameraBtn) {
            switchCameraBtn.disabled = true;
        }
        return;
    }

    takeBtn.disabled = false;
    setVideoActionButtons(isVideoPreviewReady ? 'ready' : 'idle');
}

function setVideoActionButtons(mode) {
    if (videoBtn) {
        if (mode === 'opening') {
            videoBtn.disabled = true;
            setButtonLabel(videoBtn, '⏳', 'Abriendo cámara...');
        } else if (mode === 'ready') {
            videoBtn.disabled = false;
            setButtonLabel(videoBtn, '🎥', 'Reabrir cámara');
        } else {
            videoBtn.disabled = false;
            setButtonLabel(videoBtn, ...videoBtnDefault);
        }
    }

    if (startRecordBtn) {
        if (mode === 'ready') {
            startRecordBtn.disabled = false;
            setButtonLabel(startRecordBtn, ...startRecordBtnDefault);
        } else if (mode === 'recording') {
            startRecordBtn.disabled = false;
            setButtonLabel(startRecordBtn, '⏹️', 'Detener grabación');
        } else {
            startRecordBtn.disabled = true;
            setButtonLabel(startRecordBtn, ...startRecordBtnDefault);
        }
    }

    if (switchCameraBtn) {
        if (mode === 'ready') {
            switchCameraBtn.disabled = false;
        } else {
            switchCameraBtn.disabled = true;
        }
        updateSwitchCameraButtonText();
    }
}

function updateSwitchCameraButtonText() {
    if (!switchCameraBtn) return;

    const target = currentFacingMode === 'environment' ? 'frontal' : 'trasera';
    const uppercase = (switchCameraBtnDefault?.[1] || '').toUpperCase().includes('CAMBIAR');
    setButtonLabel(switchCameraBtn, '🔄', uppercase ? `CAMBIAR A ${target.toUpperCase()}` : `Cambiar a ${target}`);
}

// Compression Utility
function compressImage(file) {
    return new Promise((resolve, reject) => {
        const maxWidth = 1920;
        const maxHeight = 1920;
        const quality = 0.8;

        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = (event) => {
            const img = new Image();
            img.src = event.target.result;
            img.onload = () => {
                let width = img.width;
                let height = img.height;

                // Calculate new dimensions
                if (width > height) {
                    if (width > maxWidth) {
                        height = Math.round((height *= maxWidth / width));
                        width = maxWidth;
                    }
                } else {
                    if (height > maxHeight) {
                        width = Math.round((width *= maxHeight / height));
                        height = maxHeight;
                    }
                }

                // Canvas Draw
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);

                // Export
                canvas.toBlob((blob) => {
                    if (blob) resolve(blob);
                    else reject(new Error('Compression produced no image.'));
                }, 'image/jpeg', quality);
            };
            img.onerror = (err) => reject(err);
        };
        reader.onerror = (err) => reject(err);
    });
}

async function uploadMediaFile({ selectedFile, mediaType, eventId, onProgress }) {
    // Fotos y vídeos van siempre a R2, también en eventos legacy cuyo
    // media_provider aún diga 'firebase' (el backend los migra a 'r2').
    return uploadToR2Storage({ selectedFile, mediaType, eventId, onProgress });
}

async function uploadToR2Storage({ selectedFile, mediaType, eventId, onProgress }) {
  diag('invitado: subida R2 inicio', { mediaType, size: selectedFile?.size, type: selectedFile?.type });
    const contentType = normalizedMimeType(selectedFile, mediaType);
    if (!contentType) throw new Error('Formato de archivo no permitido.');
    if (!selectedFile.size || selectedFile.size > MAX_UPLOAD_BYTES) {
        throw new Error('El archivo supera el tamaño máximo permitido.');
    }

    if (typeof onProgress === 'function') onProgress(15);

    const signResponse = await fetch(R2_SIGN_UPLOAD_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            eventId,
            contentType,
            mediaType,
            sizeBytes: selectedFile.size
        })
    });

    if (!signResponse.ok) {
        throw new Error('No se pudo preparar la subida. Inténtalo de nuevo.');
    }

    const signed = await signResponse.json();
    const expectedPathPattern = new RegExp(`^event_photos/${eventId}/[0-9]{13}-[0-9a-f-]{36}\\.(jpg|mp4|webm|mov)$`);
    const downloadURL = safeMediaUrl(signed?.publicUrl);
    let uploadUrl;
    try {
        uploadUrl = new URL(signed?.uploadUrl);
    } catch {
        uploadUrl = null;
    }
    if (!downloadURL || !uploadUrl || uploadUrl.protocol !== 'https:'
        || uploadUrl.origin !== R2_WORKER_BASE_URL
        || uploadUrl.pathname !== '/upload'
        || signed.method !== 'PUT'
        || !expectedPathPattern.test(signed.path || '')) {
        throw new Error('La respuesta de subida no es válida.');
    }

    if (typeof onProgress === 'function') onProgress(45);

    const uploadResponse = await fetch(uploadUrl.toString(), {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: selectedFile
    });

    if (!uploadResponse.ok) {
        throw new Error('No se pudo subir el archivo. Revisa tu conexión e inténtalo de nuevo.');
    }

    if (typeof onProgress === 'function') onProgress(100);

    return {
        provider: MEDIA_PROVIDER_R2,
        storagePath: signed.path,
        downloadURL
    };
}

// 3. Upload & Quota Logic
sendBtn.addEventListener('click', async () => {
    if (!selectedMedia?.file || !currentEventId) return;

    sendBtn.disabled = true;
    retakeBtn && (retakeBtn.disabled = true);
    sendBtn.classList.add('hidden'); // Hide button to prevent spam
    progressContainer.classList.remove('hidden');
    progressBar.style.width = '0%';
    if (progressText) progressText.textContent = 'Subiendo... 0%';
    const isVideo = selectedMedia.type === 'video';
    rememberGuestName();
    statusDiv.textContent = isVideo ? 'Subiendo tu vídeo...' : 'Subiendo tu foto...';

    try {
        const selectedFile = selectedMedia.file;
        const fileSizeMB = selectedFile.size / (1024 * 1024);
        if (selectedMedia.type === 'video' && (selectedMedia.durationSec ?? 0) > MAX_VIDEO_DURATION_SEC) {
            throw new Error('La duración del vídeo supera el máximo permitido.');
        }
        if (!selectedFile.size || selectedFile.size > MAX_UPLOAD_BYTES) {
            throw new Error('El archivo supera el tamaño máximo permitido.');
        }
        const mimeType = normalizedMimeType(selectedFile, selectedMedia.type);
        if (!mimeType) throw new Error('Formato de archivo no permitido.');

        // Quota is deliberately not read or updated by guests. A client-side
        // counter is forgeable; it must be reconciled/enforced by a backend.

        const uploadResult = await uploadMediaFile({
            selectedFile,
            mediaType: selectedMedia.type,
            eventId: currentEventId,
            onProgress: (progress) => {
                progressBar.style.width = `${Math.min(100, Math.max(0, progress))}%`;
                if (progressText) progressText.textContent = `Subiendo... ${Math.round(progress)}%`;
            }
        });

        void fileSizeMB;
        await createMediaDocument({
            uploadResult, mediaType: selectedMedia.type, mimeType,
            fileSizeBytes: selectedFile.size,
            durationSec: selectedMedia.durationSec ?? null,
            hasAudio: selectedMedia.hasAudio
        });

        setStatusMessage(statusDiv, isModerationApproval(currentEventData)
            ? '¡Enviado! 🎉 El anfitrión lo revisará antes de proyectarlo.'
            : (isVideo ? '¡Vídeo subido con éxito! 🎉' : '¡Foto subida con éxito! 🎉'), 'success');
        if (progressText) progressText.textContent = 'Subida completada ✅';

        // Reset after success
        setTimeout(() => {
            resetUI();
            statusDiv.textContent = "";
            // Confetti or nice effect here?
        }, 2000);

    } catch (error) {
        diagError('invitado: subida error', error);
        console.error("Upload error:", error);
        const userMessage = extractUploadErrorMessage(error);
        setStatusMessage(statusDiv, userMessage, 'error');
        if (progressText) progressText.textContent = 'Error de subida. Reintenta.';
        sendBtn.disabled = false;
        retakeBtn && (retakeBtn.disabled = false);
        sendBtn.classList.remove('hidden');
    }
});

function resetUI() {
    if (isRecording) {
        stopVideoRecording();
    } else {
        cleanupRecorderState();
    }

    selectedMedia = null;
    currentRecordingHasAudio = false;
    isVideoPreviewReady = false;
    currentFacingMode = 'environment';
    cameraInput.value = "";

    clearPreviewURL();
    preview.src = "";
    preview.classList.remove('hidden');
    previewVideo.pause();
    previewVideo.removeAttribute('src');
    previewVideo.srcObject = null;
    previewVideo.classList.add('hidden');
    previewVideo.controls = true;
    previewVideo.muted = true;

    previewWrap.classList.add('hidden');
    postCaptureActions?.classList.add('hidden');
    sendBtn.classList.add('hidden');
    sendBtn.disabled = false;
    if (retakeBtn) retakeBtn.disabled = false;
    takeBtn.disabled = false;
    setVideoActionButtons('idle');
    progressContainer.classList.add('hidden');
    progressBar.style.width = '0%';
    if (progressText) progressText.textContent = 'Subiendo... 0%';
}

retakeBtn?.addEventListener('click', () => {
    resetUI();
    statusDiv.textContent = "Haz otra captura cuando quieras.";
});

function setImagePreview(blob) {
    clearPreviewURL();
    previewUrl = URL.createObjectURL(blob);
    preview.src = previewUrl;
    preview.classList.remove('hidden');

    previewVideo.pause();
    previewVideo.removeAttribute('src');
    previewVideo.srcObject = null;
    previewVideo.classList.add('hidden');
    previewVideo.controls = true;
    previewVideo.muted = true;
}

function setVideoPreview(file) {
    clearPreviewURL();
    previewUrl = URL.createObjectURL(file);

    preview.classList.add('hidden');
    previewVideo.classList.remove('hidden');
    previewVideo.controls = true;
    previewVideo.muted = false;
    previewVideo.srcObject = null;
    previewVideo.src = previewUrl;
    previewVideo.load();
}

function clearPreviewURL() {
    if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
    }
}

function isVideoRecordingSupported() {
    return Boolean(
        navigator?.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== 'undefined'
    );
}

function getSupportedVideoMimeType() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
        return null;
    }

    const preferredTypes = [
        'video/mp4;codecs=h264',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
    ];

    return preferredTypes.find((type) => MediaRecorder.isTypeSupported(type)) || null;
}

async function getRecorderStreamWithAudioFallback(videoConstraints) {
    const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
    };

    try {
        const streamWithAudio = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints.video,
            audio: audioConstraints
        });

        if (streamHasLiveAudioTrack(streamWithAudio)) {
            return {
                stream: streamWithAudio,
                hasAudio: true,
                usedFallbackWithoutAudio: false,
                facingMode: detectFacingMode(streamWithAudio, videoConstraints?.video?.facingMode?.ideal)
            };
        }

        stopMediaStream(streamWithAudio);
    } catch (error) {
        console.warn('No se pudo iniciar audio, intentando fallback sin audio...', error);
    }

    try {
        const streamVideoOnly = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints.video,
            audio: false
        });

        return {
            stream: streamVideoOnly,
            hasAudio: false,
            usedFallbackWithoutAudio: true,
            facingMode: detectFacingMode(streamVideoOnly, videoConstraints?.video?.facingMode?.ideal)
        };
    } catch (primaryError) {
        const desiredFacing = videoConstraints?.video?.facingMode?.ideal;
        const fallbackFacing = desiredFacing === 'environment' ? 'user' : 'environment';
        const fallbackVideoConstraints = {
            ...videoConstraints.video,
            facingMode: { ideal: fallbackFacing }
        };

        const streamFallback = await navigator.mediaDevices.getUserMedia({
            video: fallbackVideoConstraints,
            audio: false
        });

        setStatusMessage(statusDiv, `La cámara ${desiredFacing === 'environment' ? 'trasera' : 'frontal'} no está disponible. Se usó la ${fallbackFacing === 'environment' ? 'trasera' : 'frontal'}.`, 'warning');

        return {
            stream: streamFallback,
            hasAudio: false,
            usedFallbackWithoutAudio: true,
            facingMode: detectFacingMode(streamFallback, fallbackFacing),
            switchedDueToAvailability: true,
            primaryError
        };
    }
}

function detectFacingMode(stream, fallbackFacing = 'environment') {
    const track = stream?.getVideoTracks?.()[0];
    const settings = track?.getSettings?.();
    return settings?.facingMode || fallbackFacing;
}

function streamHasLiveAudioTrack(stream) {
    if (!stream) return false;
    return stream.getAudioTracks().some((track) => track.readyState === 'live');
}

function stopMediaStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach((track) => track.stop());
}

function cleanupRecorderState() {
    if (recordingStopTimeout) {
        clearTimeout(recordingStopTimeout);
        recordingStopTimeout = null;
    }

    if (recorderStream) {
        recorderStream.getTracks().forEach((track) => track.stop());
    }

    recorderStream = null;
    mediaRecorder = null;
    recorderChunks = [];
    isRecording = false;
    currentRecordingHasAudio = false;
    isVideoPreviewReady = false;
}

function getVideoDurationSeconds(blob) {
    return new Promise((resolve, reject) => {
        const tempVideo = document.createElement('video');
        const tempUrl = URL.createObjectURL(blob);
        tempVideo.preload = 'metadata';

        tempVideo.onloadedmetadata = () => {
            const duration = Number.isFinite(tempVideo.duration) ? tempVideo.duration : MAX_VIDEO_DURATION_SEC;
            URL.revokeObjectURL(tempUrl);
            resolve(duration);
        };

        tempVideo.onerror = () => {
            URL.revokeObjectURL(tempUrl);
            reject(new Error('Cannot read video metadata.'));
        };

        tempVideo.src = tempUrl;
    });
}

function normalizeFileName(originalName, forcedExt) {
    const safeName = (originalName || 'captura')
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-z0-9-_]/gi, '_');
    return `${safeName || 'captura'}.${forcedExt}`;
}

function extensionFromMimeType(mimeType, fallbackExt = 'jpg') {
    const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
    const byMime = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'video/mp4': 'mp4',
        'video/quicktime': 'mov',
        'video/webm': 'webm'
    };
    return byMime[mime] || fallbackExt;
}

function normalizedMimeType(file, mediaType) {
    const mime = String(file?.type || '').toLowerCase().split(';')[0].trim();
    if (mediaType === 'photo') return 'image/jpeg';
    return ['video/mp4', 'video/quicktime', 'video/webm'].includes(mime) ? mime : '';
}

function extractUploadErrorMessage(error) {
    const msg = String(error?.message || '');
    const code = String(error?.code || '');
    // Mensajes ya redactados para invitados (sin detalle técnico).
    if (/^(La duración|El archivo supera|Ese formato|Esa foto|La foto sigue|No pudimos leer|Formato de archivo)/.test(msg)) return msg;
    if (msg === 'No se pudo preparar la subida. Inténtalo de nuevo.'
        || msg === 'La respuesta de subida no es válida.'
        || msg === 'La URL del archivo subido no es válida.') {
        return 'Algo ha fallado al preparar la subida. Espera unos segundos y reinténtalo; si sigue pasando, avisa al anfitrión.';
    }
    if (code.includes('quota') || code === 'resource-exhausted' || /quota/i.test(msg)) {
        return 'El álbum del evento ha alcanzado su límite de espacio. Avisa al anfitrión para que lo amplíe.';
    }
    if (code === 'permission-denied' || code === 'storage/unauthorized' || code === 'unauthenticated') {
        return 'La subida no está permitida ahora mismo (puede que el evento se haya cerrado). Avisa al anfitrión.';
    }
    if (code.includes('network') || code === 'unavailable' || code === 'deadline-exceeded'
        || code === 'storage/retry-limit-exceeded' || /failed to fetch|networkerror|load failed/i.test(msg)
        || msg.startsWith('No se pudo subir el archivo')) {
        return 'Parece un problema de conexión. Acércate a una zona con mejor cobertura o wifi y reinténtalo: no perderás las fotos ya subidas.';
    }
    if (code === 'storage/canceled') return 'La subida se ha cancelado. Puedes reintentarla cuando quieras.';
    if (code === 'invalid-argument' || code === 'storage/invalid-format') {
        return 'Ese archivo no es válido para subirlo. Elige otra foto o hazla de nuevo.';
    }
    return 'No se pudo subir. Espera unos segundos y reinténtalo; si sigue pasando, avisa al anfitrión.';
}

// Start
init();
