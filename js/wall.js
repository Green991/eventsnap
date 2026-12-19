import { db } from './firebase-config.js';
import { resolveEventFromLocation, injectThemeStyles, buildAppUrl } from './event-loader.js';
import { collection, query, onSnapshot, orderBy, doc, limitToLast } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { resolveSafeMediaUrl, sanitizeEventName, sanitizeUploaderName } from './security.js';
import { renderQrToImage } from './qr-local.js';
import { diag, diagError } from './diag.js';

// UI Elements
const wallContainer = document.getElementById('wallContainer');
const photoFrame = document.getElementById('photoFrame');
const img1 = document.getElementById('wallImage1');
const img2 = document.getElementById('wallImage2');
const wallVideo = document.getElementById('wallVideo');
const uploaderName = document.getElementById('uploaderName');
const loadingMsg = document.getElementById('loadingMsg');
const qrCode = document.getElementById('qrCode');
const togglePlaybackBtn = document.getElementById('togglePlaybackBtn');
const nextPhotoBtn = document.getElementById('nextPhotoBtn');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const wallStatus = document.getElementById('wallStatus');
const wallHeader = document.getElementById('wallHeader');
const wallEventName = document.getElementById('wallEventName');
const wallEventDate = document.getElementById('wallEventDate');
const wallBanner = document.getElementById('wallBanner');
const wallClosed = document.getElementById('wallClosed');
const qrCorner = document.getElementById('qrCorner');
const featuredBadge = document.getElementById('featuredBadge');

// State
let photos = [];
let currentPhotoIndex = 0;
let rotationInterval = null;
let isBreakingNews = false;
let activeImage = 2; // 1 or 2
let isPaused = false;
let breakingQueue = [];
let breakingResumeTimeout = null;
let wallDurationSec = 6;
let wallEventUnsubscribe = null;
let activeMediaKind = 'image'; // 'image' | 'video'
let currentEventStatus = 'active'; // 'active' | 'closed' | 'archived'
let currentEventId = null;
let isListeningPhotos = false;
let displayedPhotoId = null;

const WALL_DURATION_DEFAULT_SEC = 6;
const WALL_DURATION_MIN_SEC = 3;
const WALL_DURATION_MAX_SEC = 15;
const WALL_HISTORY_LIMIT = 250;

// Init
async function init() {
    let resolved;
    try {
        resolved = await resolveEventFromLocation();
    } catch (error) {
        console.error(error);
        loadingMsg.textContent = 'Error de conexión.';
        return;
    }

    if (!resolved?.slug) {
        loadingMsg.textContent = 'Error: Falta el slug del evento.';
        return;
    }

    try {
        if (!resolved.eventId || !resolved.eventData) {
            loadingMsg.textContent = `Evento no encontrado: ${resolved.slug}`;
            return;
        }

        const eventId = resolved.eventId;
        const eventData = resolved.eventData;
        currentEventId = eventId;

        wallDurationSec = normalizeWallDurationSec(eventData?.wall_photo_duration_sec);

        // Apply Theme
        applyTheme(eventData);
        applyEventState(eventData);

        // QR local al enlace de invitado /e/:slug
        renderQrToImage(qrCode, buildAppUrl(resolved.slug));

        subscribeWallSettings(eventId);
        if (currentEventStatus !== 'archived') startListening(eventId);

    } catch (error) {
        console.error(error);
        loadingMsg.textContent = "Error de conexión.";
    }
}

function applyTheme(eventData) {
    injectThemeStyles(eventData.theme || 'wedding');
}

// --- Contrato de datos Fase 1 ---
function normalizeEventStatus(raw) {
    return raw === 'closed' || raw === 'archived' ? raw : 'active';
}
function isVisibleMedia(photo) {
    // Solo 'visible' o ausente (medios anteriores a la Fase 1). Nunca hidden/pending.
    return photo?.status === undefined || photo?.status === null || photo?.status === 'visible';
}
function formatEventDate(raw) {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
    const [y, m, d] = raw.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return '';
    return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}
function sortPhotos() {
    // Destacadas primero en la rotación; dentro de cada grupo, orden de llegada.
    photos.sort((a, b) => Number(b.featured === true) - Number(a.featured === true)
        || (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
    const idx = photos.findIndex((photo) => photo.id === displayedPhotoId);
    if (idx >= 0) currentPhotoIndex = idx;
    else if (photos.length) currentPhotoIndex = currentPhotoIndex % photos.length;
}
function applyEventState(eventData) {
    currentEventStatus = normalizeEventStatus(eventData?.status);
    const name = sanitizeEventName(eventData?.name);
    if (name && wallEventName) wallEventName.textContent = name;
    if (name) document.title = `${name} · Muro en vivo - EventSnap`;
    wallHeader?.classList.toggle('hidden', !name || currentEventStatus === 'archived');
    const dateLabel = formatEventDate(eventData?.event_date);
    if (wallEventDate) {
        wallEventDate.textContent = dateLabel ? `📅 ${dateLabel}` : '';
        wallEventDate.classList.toggle('hidden', !dateLabel);
    }
    if (currentEventStatus === 'archived') {
        // Decisión: archivado = pantalla de cierre sin medios ni QR.
        stopRotation();
        breakingQueue = [];
        deactivateWallVideo();
        photoFrame.classList.add('hidden');
        loadingMsg.classList.add('hidden');
        qrCorner?.classList.add('hidden');
        wallBanner?.classList.add('hidden');
        wallClosed?.classList.remove('hidden');
        setWallStatus('Evento terminado');
        return;
    }
    wallClosed?.classList.add('hidden');
    // Cerrado: sigue mostrando los medios visibles, sin QR de subida.
    qrCorner?.classList.toggle('hidden', currentEventStatus === 'closed');
    if (wallBanner) {
        wallBanner.textContent = '🌙 La subida de fotos está cerrada. ¡Gracias por participar!';
        wallBanner.classList.toggle('hidden', currentEventStatus !== 'closed');
    }
}

function startListening(eventId) {
    if (isListeningPhotos) return;
    isListeningPhotos = true;
    loadingMsg.classList.add('hidden');
    setWallStatus('Conectado. Esperando fotos...');

    // Listen to PHOTOS subcollection, ordered by time
    const q = query(
        collection(db, "events", eventId, "photos"),
        orderBy("createdAt", "asc"),
        limitToLast(WALL_HISTORY_LIMIT)
    );

    onSnapshot(q, (snapshot) => {
        if (currentEventStatus === 'archived') return;
        snapshot.docChanges().forEach((change) => {
            const photo = { id: change.doc.id, ...change.doc.data() };
            diag('muro: medio', {
                id: photo.id, type: photo.type || null,
                provider: photo.mediaProvider || null,
                host: (() => { try { return new URL(photo.mediaUrl || photo.url || '').host; } catch { return null; } })(),
                status: photo.status || null,
            });
            const existingIndex = photos.findIndex((p) => p.id === photo.id);
            const wasVisible = existingIndex >= 0;

            if (change.type === 'removed' || !isVisibleMedia(photo)) {
                if (wasVisible) photos.splice(existingIndex, 1);
                breakingQueue = breakingQueue.filter((item) => item.id !== photo.id);
                if (displayedPhotoId === photo.id) displayedPhotoId = null;
                return;
            }

            const mediaType = photo.type === 'video' ? 'video' : photo.type === 'photo' || photo.type === 'image' ? 'photo' : '';
            const expiresAtMs = photo.expiresAt?.toMillis?.();
            if (!mediaType || !resolveMediaUrl(photo)
                || (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now())) {
                if (wasVisible) photos.splice(existingIndex, 1);
                return;
            }
            photo.type = mediaType;
            photo.featured = photo.featured === true;
            if (wasVisible) photos[existingIndex] = photo;
            else photos.push(photo);

            const photoTime = photo.createdAt ? photo.createdAt.toMillis() : Date.now();
            const isRecent = (Date.now() - photoTime) < 30 * 1000;
            // Nueva foto visible, o foto aprobada ahora por el anfitrión: a pantalla.
            if (!wasVisible && (isRecent || change.type === 'modified')) {
                enqueueBreakingNews(photo);
            }
        });
        sortPhotos();

        if (photos.length === 0) {
            currentPhotoIndex = 0;
            stopRotation();
            deactivateWallVideo();
            photoFrame.classList.add('hidden');
            loadingMsg.textContent = currentEventStatus === 'closed'
                ? 'La subida está cerrada y aún no hay fotos para mostrar.'
                : 'Esperando la primera foto... 📸';
            loadingMsg.classList.remove('hidden');
            setWallStatus('Esperando la primera foto...');
            return;
        }
        loadingMsg.classList.add('hidden');
        if (!displayedPhotoId) {
            // Incluye el caso de ocultar la foto que se estaba proyectando.
            isBreakingNews = false;
            if (breakingResumeTimeout) clearTimeout(breakingResumeTimeout);
            renderPhoto(photos[currentPhotoIndex], false);
        }
        if (!rotationInterval && !isBreakingNews && !isPaused) startRotation();
        setWallStatus(isPaused
            ? `Pausado · ${photos.length} medios · ${wallDurationSec}s`
            : `Mostrando ${photos.length} medios · ${wallDurationSec}s`);
    }, (error) => {
        diagError('muro: listener error', error);
        console.error('Wall photos listener error:', error);
        setWallStatus('Sin conexión con el evento. Reintentando…');
    });
}

function normalizeWallDurationSec(rawValue) {
    const parsed = Number.parseInt(rawValue, 10);
    if (!Number.isFinite(parsed)) return WALL_DURATION_DEFAULT_SEC;
    return Math.min(WALL_DURATION_MAX_SEC, Math.max(WALL_DURATION_MIN_SEC, parsed));
}

function subscribeWallSettings(eventId) {
    if (wallEventUnsubscribe) {
        wallEventUnsubscribe();
    }

    const eventRef = doc(db, 'events', eventId);
    wallEventUnsubscribe = onSnapshot(eventRef, (eventSnap) => {
        if (!eventSnap.exists()) return;

        const eventData = eventSnap.data();
        const previousStatus = currentEventStatus;
        applyEventState(eventData);
        if (previousStatus === 'archived' && currentEventStatus !== 'archived' && currentEventId) {
            startListening(currentEventId);
            if (photos.length && !isPaused) startRotation();
        }
        const nextDuration = normalizeWallDurationSec(eventData?.wall_photo_duration_sec);
        const changed = nextDuration !== wallDurationSec;
        wallDurationSec = nextDuration;

        if (changed && rotationInterval && !isPaused && !isBreakingNews) {
            startRotation();
            setWallStatus(`Mostrando ${photos.length} medios · ${wallDurationSec}s`);
        }
    });
}

function enqueueBreakingNews(photo) {
    if (!breakingQueue.find((item) => item.id === photo.id)) {
        breakingQueue.push(photo);
    }
    processBreakingQueue();
}

function processBreakingQueue() {
    if (isPaused || isBreakingNews || breakingQueue.length === 0) return;
    const nextPhoto = breakingQueue.shift();
    showBreakingNews(nextPhoto);
}

function showBreakingNews(photo) {
    // Stop rotation
    stopRotation();
    isBreakingNews = true;
    setWallStatus('Nueva foto destacada ✨');

    // Show photo with 'breaking' style
    renderPhoto(photo, true);

    // Resume rotation after 10 seconds
    if (breakingResumeTimeout) clearTimeout(breakingResumeTimeout);
    breakingResumeTimeout = setTimeout(() => {
        isBreakingNews = false;
        if (!isPaused) startRotation();
        processBreakingQueue();
    }, 10000);
}

function startRotation() {
    stopRotation();
    if (photos.length === 0) return;

    // Render current immediately if not visible
    if (photoFrame.classList.contains('hidden')) {
        renderPhoto(photos[currentPhotoIndex], false);
    }

    rotationInterval = setInterval(() => {
        if (isBreakingNews || isPaused) return;

        // Pre-calculate next index
        const nextIndex = (currentPhotoIndex + 1) % photos.length;

        // Preload next image logic handled inside renderPhoto's preloader check? 
        // Or better: Just call render which will handle loading.

        renderPhoto(photos[nextIndex], false);
        currentPhotoIndex = nextIndex;
        setWallStatus(`Mostrando ${photos.length} medios · ${wallDurationSec}s`);

    }, wallDurationSec * 1000);
}

function stopRotation() {
    if (rotationInterval) clearInterval(rotationInterval);
    rotationInterval = null;
}

function renderPhoto(photo, animate) {
    const mediaUrl = resolveMediaUrl(photo);
    if (!mediaUrl) {
        console.warn('Photo without URL. Skipping.', photo?.id);
        return;
    }

    displayedPhotoId = photo.id;
    featuredBadge?.classList.toggle('hidden', photo.featured !== true);
    const mediaType = photo?.type || 'image';
    if (mediaType === 'video') {
        renderVideo(photo, mediaUrl, animate);
        return;
    }

    renderImage(photo, mediaUrl, animate);
}

function renderImage(photo, mediaUrl, animate) {
    deactivateWallVideo();

    // Preload image object
    const imgObj = new Image();
    imgObj.referrerPolicy = 'no-referrer';
    imgObj.src = mediaUrl;

    imgObj.onload = () => {
        // Decide which element to swap
        const nextImg = activeImage === 1 ? img2 : img1;
        const currentImg = activeImage === 1 ? img1 : img2;

        // Prepare next image (hidden)
        nextImg.referrerPolicy = 'no-referrer';
        nextImg.src = mediaUrl;

        // Update text logic (could be cross-faded too but instant swap is usually fine for text)
        uploaderName.textContent = sanitizeUploaderName(photo.uploader);

        // Show Frame if hidden
        photoFrame.classList.remove('hidden');

        if (animate) {
            photoFrame.classList.remove('active'); // Reset scale
            void photoFrame.offsetWidth; // Trigger reflow
            photoFrame.classList.add('active');
            photoFrame.classList.add('breaking');
        } else {
            photoFrame.classList.remove('breaking');
            photoFrame.classList.add('active');
        }

        // Cross-fade
        nextImg.classList.add('active');
        currentImg.classList.remove('active');

        // Swap active tracker
        activeImage = activeImage === 1 ? 2 : 1;
    };

    imgObj.onerror = () => {
        diag('muro: imagen no carga, se retira de la rotación', { id: photo.id, host: (() => { try { return new URL(mediaUrl).host; } catch { return null; } })() });
        console.error("Error loading image", mediaUrl);
        // Broken legacy media (e.g. Firebase Storage URLs on Spark) must
        // not leave the wall black: drop it and advance.
        const idx = photos.findIndex((item) => item.id === photo.id);
        if (idx >= 0) photos.splice(idx, 1);
        if (displayedPhotoId === photo.id) displayedPhotoId = null;
        if (photos.length) {
            currentPhotoIndex = currentPhotoIndex % photos.length;
            renderPhoto(photos[currentPhotoIndex], false);
            setWallStatus(isPaused
                ? `Pausado · ${photos.length} medios · ${wallDurationSec}s`
                : `Mostrando ${photos.length} medios · ${wallDurationSec}s`);
        }
    };
}

function renderVideo(photo, mediaUrl, animate) {
    if (!wallVideo) return;

    const nextImg = activeImage === 1 ? img2 : img1;
    const currentImg = activeImage === 1 ? img1 : img2;

    nextImg.classList.remove('active');
    currentImg.classList.remove('active');
    nextImg.removeAttribute('src');
    currentImg.removeAttribute('src');

    wallVideo.classList.remove('hidden');
    wallVideo.classList.add('active');
    wallVideo.muted = true;
    wallVideo.loop = true;
    wallVideo.playsInline = true;

    if (wallVideo.src !== mediaUrl) {
        wallVideo.pause();
        wallVideo.src = mediaUrl;
        wallVideo.load();
    }

    wallVideo.currentTime = 0;
    wallVideo.play().catch((error) => {
        console.warn('Video autoplay blocked on wall.', error);
    });

    activeMediaKind = 'video';
    uploaderName.textContent = sanitizeUploaderName(photo.uploader);
    photoFrame.classList.remove('hidden');

    if (animate) {
        photoFrame.classList.remove('active');
        void photoFrame.offsetWidth;
        photoFrame.classList.add('active');
        photoFrame.classList.add('breaking');
    } else {
        photoFrame.classList.remove('breaking');
        photoFrame.classList.add('active');
    }
}

function deactivateWallVideo() {
    if (!wallVideo || activeMediaKind !== 'video') return;

    wallVideo.pause();
    wallVideo.classList.remove('active');
    wallVideo.classList.add('hidden');
    wallVideo.removeAttribute('src');
    wallVideo.load();
    activeMediaKind = 'image';
}

function resolveMediaUrl(photo) {
    return resolveSafeMediaUrl(photo);
}

function setWallStatus(message) {
    if (!wallStatus) return;
    wallStatus.textContent = message;
}

function showNextPhotoManually() {
    if (photos.length === 0) return;
    const nextIndex = (currentPhotoIndex + 1) % photos.length;
    renderPhoto(photos[nextIndex], false);
    currentPhotoIndex = nextIndex;
    setWallStatus(`Media ${currentPhotoIndex + 1} de ${photos.length}`);
}

function setPaused(paused) {
    isPaused = paused;

    if (togglePlaybackBtn) {
        togglePlaybackBtn.setAttribute('aria-pressed', String(paused));
        togglePlaybackBtn.setAttribute('aria-label', paused ? 'Reanudar la rotación de fotos' : 'Pausar la rotación de fotos');
    }
    if (isPaused) {
        stopRotation();
        if (togglePlaybackBtn) togglePlaybackBtn.textContent = '▶️ Reanudar';
        setWallStatus(`Pausado · ${photos.length} medios · ${wallDurationSec}s`);
        return;
    }

    if (togglePlaybackBtn) togglePlaybackBtn.textContent = '⏸️ Pausar';
    processBreakingQueue();
    startRotation();
    setWallStatus(`Mostrando ${photos.length} medios · ${wallDurationSec}s`);
}

togglePlaybackBtn?.addEventListener('click', () => setPaused(!isPaused));
nextPhotoBtn?.addEventListener('click', showNextPhotoManually);

fullscreenBtn?.addEventListener('click', async () => {
    try {
        if (!document.fullscreenElement) {
            await document.documentElement.requestFullscreen();
            fullscreenBtn.textContent = '🪟 Salir de pantalla completa'; fullscreenBtn.setAttribute('aria-label', 'Salir de pantalla completa');
            return;
        }

        await document.exitFullscreen();
        fullscreenBtn.textContent = '🖥️ Pantalla completa'; fullscreenBtn.setAttribute('aria-label', 'Ver el muro en pantalla completa');
    } catch (error) {
        console.error('Fullscreen error', error);
        setWallStatus('No se pudo cambiar a pantalla completa');
    }
});

document.addEventListener('fullscreenchange', () => {
    if (!fullscreenBtn) return;
    fullscreenBtn.textContent = document.fullscreenElement ? '🪟 Salir de pantalla completa' : '🖥️ Pantalla completa';
    fullscreenBtn.setAttribute('aria-label', document.fullscreenElement ? 'Salir de pantalla completa' : 'Ver el muro en pantalla completa');
});

// Cursor Hiding logic
let cursorTimeout;
document.addEventListener('mousemove', () => {
    document.body.classList.add('show-cursor');
    clearTimeout(cursorTimeout);
    cursorTimeout = setTimeout(() => {
        document.body.classList.remove('show-cursor');
    }, 3000);
});

init();
