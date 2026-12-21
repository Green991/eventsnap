import { auth, db } from './firebase-config.js';
import { buildAppUrl, buildWallUrl } from './event-loader.js';
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import { doc, getDoc, updateDoc, serverTimestamp, collection, query, where, getDocs, orderBy, onSnapshot, deleteDoc, writeBatch } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { isValidSlug, normalizeSlug, resolveSafeMediaUrl, sanitizeEventName, sanitizeUploaderName } from './security.js';
import { renderQrToImage } from './qr-local.js';
import { diag, diagError } from './diag.js';
import { callBackend } from './api-client.js';

// UI Elements
const loadingSection = document.getElementById('loadingSection');
const mainContent = document.getElementById('mainContent');
const createEventSection = document.getElementById('createEventSection');
const dashboardSection = document.getElementById('dashboardSection');
const userEmailSpan = document.getElementById('userEmail');
const logoutBtn = document.getElementById('logoutBtn');
const createEventForm = document.getElementById('createEventForm');
const cancelCreateEventBtn = document.getElementById('cancelCreateEventBtn');
const emptyDashboardState = document.getElementById('emptyDashboardState');
const emptyCreateEventBtn = document.getElementById('emptyCreateEventBtn');
const eventDashboardContent = document.getElementById('eventDashboardContent');
const createThemeRadios = document.querySelectorAll('input[name="eventTheme"]');

const eventSelector = document.getElementById('eventSelector');
const createNewEventBtn = document.getElementById('createNewEventBtn');



// Mobile / New UI additions
const dashUserName = document.getElementById('dashUserName');
const userEmailMobile = document.getElementById('userEmailMobile');
const eventSelectorMobile = document.getElementById('eventSelectorMobile');
const createNewEventBtnMobile = document.getElementById('createNewEventBtnMobile');
const mobileLogoutBtn = document.getElementById('mobileLogoutBtn');

// Dashboard Elements
const displayEventName = document.getElementById('displayEventName');
const editEventNameBtn = document.getElementById('editEventNameBtn');
const eventNameEditor = document.getElementById('eventNameEditor');
const eventNameEditInput = document.getElementById('eventNameEditInput');
const saveEventNameBtn = document.getElementById('saveEventNameBtn');
const cancelEventNameBtn = document.getElementById('cancelEventNameBtn');
const displayEventLink = document.getElementById('displayEventLink');
const displayWallLink = document.getElementById('displayWallLink');
const copyEventLinkBtn = document.getElementById('copyEventLinkBtn');
const copyWallLinkBtn = document.getElementById('copyWallLinkBtn');
const qrCodeImg = document.getElementById('qrCodeImg');
const storageBar = document.getElementById('storageBar');
const storageUsed = document.getElementById('storageUsed');
const storageLimit = document.getElementById('storageLimit');
const photoCount = document.getElementById('photoCount');
const toast = document.getElementById('toast');
const wallDurationInput = document.getElementById('wallDurationInput');
const saveWallDurationBtn = document.getElementById('saveWallDurationBtn');
const wallDurationStatus = document.getElementById('wallDurationStatus');
const mediaLightbox = document.getElementById('mediaLightbox');
const lightboxCloseBtn = document.getElementById('lightboxCloseBtn');
const lightboxPrevBtn = document.getElementById('lightboxPrevBtn');
const lightboxNextBtn = document.getElementById('lightboxNextBtn');
const lightboxMediaContainer = document.getElementById('lightboxMediaContainer');
const lightboxMediaLabel = document.getElementById('lightboxMediaLabel');
const lightboxPosition = document.getElementById('lightboxPosition');
const dashboardWarnings = document.getElementById('dashboardWarnings');
const eventStatusChip = document.getElementById('eventStatusChip');
const eventDateDisplay = document.getElementById('eventDateDisplay');
const themeStatus = document.getElementById('themeStatus');
const editEventDate = document.getElementById('editEventDate');
const saveEventDateBtn = document.getElementById('saveEventDateBtn');
const clearEventDateBtn = document.getElementById('clearEventDateBtn');
const moderationSelect = document.getElementById('moderationSelect');
const moderationStatus = document.getElementById('moderationStatus');
const galleryUploadsSelect = document.getElementById('galleryUploadsSelect');
const galleryUploadsStatus = document.getElementById('galleryUploadsStatus');
const closeEventBtn = document.getElementById('closeEventBtn');
const archiveEventBtn = document.getElementById('archiveEventBtn');
const reopenEventBtn = document.getElementById('reopenEventBtn');
const eventStatusText = document.getElementById('eventStatusText');
const whatsappEventLink = document.getElementById('whatsappEventLink');
const whatsappWallLink = document.getElementById('whatsappWallLink');
const openEventLink = document.getElementById('openEventLink');
const openWallLink = document.getElementById('openWallLink');
const downloadQrBtn = document.getElementById('downloadQrBtn');
const posterLink = document.getElementById('posterLink');
const posterPreview = document.getElementById('posterPreview');
const posterTemplateStatus = document.getElementById('posterTemplateStatus');
const posterSizeSelect = document.getElementById('posterSizeSelect');
const confirmModal = document.getElementById('confirmModal');
const confirmTitle = document.getElementById('confirmTitle');
const confirmMessage = document.getElementById('confirmMessage');
const confirmCancelBtn = document.getElementById('confirmCancelBtn');
const confirmOkBtn = document.getElementById('confirmOkBtn');

let currentUser = null;
let userData = null;
let userEvents = []; // Array of {id, ...data}
function maxEvents() {
    const raw = Number(userData?.max_events);
    return Number.isInteger(raw) && raw >= 0 ? raw : 2;
}
let currentEvent = null;
let toastTimeout = null;
let lightboxIndex = -1;
let lightboxOpen = false;
let lightboxMediaNode = null;
let lightboxCurrentMediaId = null;
let lightboxReturnFocus = null;
let storageState = null;
let retentionState = null;

const WALL_DURATION_DEFAULT_SEC = 6;
const WALL_DURATION_MIN_SEC = 3;
const WALL_DURATION_MAX_SEC = 15;
const MEDIA_PROVIDER_DEFAULT = 'r2';
const MEDIA_PROVIDER_OPTIONS = ['r2'];
const R2_WORKER_BASE_URL = 'https://eventsnapr2.eventsnap-contacto.workers.dev';

// Auth Guard & Init
onAuthStateChanged(auth, async (user) => {
    if (user) {
        currentUser = user;
        userEmailSpan.textContent = user.email.split('@')[0];
        await loadUserData(user.uid);
    } else {
        window.location.href = 'index.html';
    }
});

// Load User Data & Events
async function loadUserData(uid) {
    try {
        const userRef = doc(db, "users", uid);
        const userSnap = await getDoc(userRef);

        if (userSnap.exists()) {
            userData = userSnap.data();
            await loadUserEvents(uid); // Fetch ALL events
        } else {
            console.warn('Authenticated user has no host profile');
            await signOut(auth);
            window.location.href = 'index.html';
            return;
        }
    } catch (error) {
        console.error("Error loading user data:", error);
    } finally {
        loadingSection.classList.add('hidden');
        mainContent.classList.remove('hidden');
    }
}

async function loadUserEvents(uid) {
    // Query all events owned by user
    const q = query(collection(db, "events"), where("owner_uid", "==", uid));
    const querySnapshot = await getDocs(q);

    userEvents = [];
    querySnapshot.forEach((doc) => {
        userEvents.push({ id: doc.id, ...doc.data() });
    });

    renderDashboardState();
}

// Render Logic
function renderDashboardState() {
    // 1. Setup Event Selector logic
    setupEventSelector();

    // 2. Decide View
    if (userEvents.length === 0) {
        // No events -> Show Create
        showCreateView();
    } else {
        // Has events -> Show Dashboard with first event (or previously active)
        // Prefer userData.event_active_id if exists and valid, else first one
        const activeId = userData.event_active_id;
        const eventToLoad = userEvents.find(e => e.id === activeId) || userEvents[0];

        showDashboardView(eventToLoad);
    }
}

function setupEventSelector() {
    eventSelector.replaceChildren();

    if (userEvents.length > 1) {
        eventSelector.classList.remove('hidden');

        userEvents.forEach(event => {
            const option = document.createElement('option');
            option.value = event.id;
            option.textContent = sanitizeEventName(event.name) || "Evento sin nombre";
            eventSelector.appendChild(option);
        });

        // Add listener
        eventSelector.onchange = (e) => {
            const selectedId = e.target.value;
            const event = userEvents.find(ev => ev.id === selectedId);
            if (event) showDashboardView(event);
        };

    } else {
        eventSelector.classList.add('hidden');
    }

    // "New Event" Button Logic (per-user quota, default 2)
    if (userEvents.length < maxEvents()) {
        createNewEventBtn.classList.remove('hidden');
        createNewEventBtn.onclick = () => showCreateView();
    } else {
        createNewEventBtn.classList.add('hidden');
    }
}

function showCreateView() {
    document.body.classList.add('creating-event');
    dashboardSection.classList.add('hidden');
    createEventSection.classList.remove('hidden');

    // Clear form
    createEventForm.reset();

    const selectedTheme = document.querySelector('input[name="eventTheme"]:checked')?.value || 'wedding';
    applyCreateThemePreview(selectedTheme);
}

async function showDashboardView(event) {
    if (!event) {
        showEmptyDashboardView();
        return;
    }

    currentEvent = event;
    document.body.classList.remove('creating-event');
    closeInlineNameEditor();
    createEventSection.classList.add('hidden');
    dashboardSection.classList.remove('hidden');
    if (emptyDashboardState) emptyDashboardState.classList.add('hidden');
    if (eventDashboardContent) eventDashboardContent.classList.remove('hidden');

    // Sync Selector if visible
    eventSelector.value = event.id;

    // Save active event preference
    if (userData.event_active_id !== event.id) {
        updateDoc(doc(db, "users", currentUser.uid), { event_active_id: event.id });
        userData.event_active_id = event.id;
    }

    // Populate Info
    displayEventName.textContent = sanitizeEventName(event.name) || "Evento sin nombre";

    const eventUrl = buildAppUrl(event.slug);
    displayEventLink.href = eventUrl;
    displayEventLink.textContent = eventUrl;

    const wallUrl = buildWallUrl(event.slug);
    if (displayWallLink) {
        displayWallLink.href = wallUrl;
        displayWallLink.textContent = wallUrl;
    }
    const eventName = sanitizeEventName(event.name) || 'nuestro evento';
    if (openEventLink) openEventLink.href = eventUrl;
    if (openWallLink) openWallLink.href = wallUrl;
    if (whatsappEventLink) {
        whatsappEventLink.href = buildWhatsAppUrl(
            `¡Hola! Sube tus fotos de «${eventName}» aquí, sin app ni registro: ${eventUrl}`
        );
    }
    if (whatsappWallLink) {
        whatsappWallLink.href = buildWhatsAppUrl(
            `Mira las fotos de «${eventName}» en directo en el muro de EventSnap: ${wallUrl}`
        );
    }
    if (posterLink) posterLink.href = buildPosterUrl(event.slug);
    syncEventSettingsUI(event);

    // QR Code
    renderQrToImage(qrCodeImg, eventUrl);

    // Update Storage UI
    updateStorageUI(userData.storage_used, userData.plan_storage_limit);

    // Wall timing config
    syncWallDurationUI(event.wall_photo_duration_sec);

    // Media provider is fixed to R2 in production UX
    syncMediaProviderUI('r2');

    // Load Photos
    loadEventPhotos(event.id);
}

function showEmptyDashboardView() {
    document.body.classList.remove('creating-event');
    currentEvent = null;
    createEventSection.classList.add('hidden');
    dashboardSection.classList.remove('hidden');
    closeInlineNameEditor();
    clearCreateThemePreview();

    if (eventDashboardContent) eventDashboardContent.classList.add('hidden');
    if (emptyDashboardState) emptyDashboardState.classList.remove('hidden');
    if (photoCount) photoCount.textContent = '0';
}


// Gallery Logic
// Imports moved to top

// JSZip is vendored locally and loaded by dashboard.html as window.JSZip.

const galleryGrid = document.getElementById('galleryGrid');
const emptyGalleryMsg = document.getElementById('emptyGalleryMsg');
const downloadAllBtn = document.getElementById('downloadAllBtn');
let allPhotosCache = []; // Store media for download (photos + videos)
let galleryUnsubscribe = null; // Store listener to unsubscribe when switching events
let visiblePhotosCache = [];
let galleryFilter = 'all';
let selectionMode = false;
const selectedMediaIds = new Set();
let currentGalleryEventId = null;
const selectionModeBtn = document.getElementById('selectionModeBtn');
const selectionBar = document.getElementById('selectionBar');
const selectionCount = document.getElementById('selectionCount');
const selectVisibleBtn = document.getElementById('selectVisibleBtn');
const clearSelectionBtn = document.getElementById('clearSelectionBtn');
const deleteSelectedBtn = document.getElementById('deleteSelectedBtn');
const bulkProgress = document.getElementById('bulkProgress');
const galleryFilterBtns = Array.from(document.querySelectorAll('.filter-btn[data-filter]'));

function mediaStatus(photo) {
    return ['visible', 'hidden', 'pending'].includes(photo?.status) ? photo.status : 'visible';
}

function mediaIsFeatured(photo) {
    return photo?.featured === true;
}

function matchesGalleryFilter(photo) {
    const type = photo.type === 'video' ? 'video' : 'photo';
    switch (galleryFilter) {
        case 'photo': return type === 'photo';
        case 'video': return type === 'video';
        case 'pending': return mediaStatus(photo) === 'pending';
        case 'hidden': return mediaStatus(photo) === 'hidden';
        case 'featured': return mediaIsFeatured(photo);
        default: return true;
    }
}

function loadEventPhotos(eventId) {
    if (galleryUnsubscribe) {
        galleryUnsubscribe();
    }
    currentGalleryEventId = eventId;
    galleryFilter = 'all';
    selectionMode = false;
    selectedMediaIds.clear();
    if (bulkProgress) bulkProgress.textContent = '';
    updateSelectionUI();

    const q = query(
        collection(db, "events", eventId, "photos"),
        orderBy("createdAt", "desc")
    );

    galleryUnsubscribe = onSnapshot(q, (snapshot) => {
        allPhotosCache = [];
        snapshot.forEach((docSnap) => {
            const photo = docSnap.data();
            photo.id = docSnap.id;
            allPhotosCache.push(photo);
        });
        const knownIds = new Set(allPhotosCache.map((photo) => photo.id));
        Array.from(selectedMediaIds).forEach((id) => {
            if (!knownIds.has(id)) selectedMediaIds.delete(id);
        });
        updateRetentionWarning(allPhotosCache);
        renderGallery();
    }, (error) => {
        console.error('Error loading gallery:', error);
        showToast('No se pudo cargar la galería.', true);
    });
}

function renderGallery() {
    visiblePhotosCache = allPhotosCache.filter(matchesGalleryFilter);
    if (photoCount) photoCount.textContent = `${allPhotosCache.length}`;
    downloadAllBtn.disabled = allPhotosCache.length === 0;
    galleryFilterBtns.forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.filter === galleryFilter));
    });

    Array.from(galleryGrid.children).forEach((child) => {
        if (child.id !== 'emptyGalleryMsg') child.remove();
    });

    if (visiblePhotosCache.length === 0) {
        emptyGalleryMsg.textContent = allPhotosCache.length === 0
            ? 'Aún no hay archivos. ¡Comparte el enlace para empezar!'
            : 'No hay archivos en este filtro.';
        emptyGalleryMsg.style.display = 'block';
    } else {
        emptyGalleryMsg.style.display = 'none';
        visiblePhotosCache.forEach((photo) => {
            galleryGrid.appendChild(createPhotoCard(photo.id, photo, currentGalleryEventId));
        });
    }
    updateSelectionUI();
    syncLightboxWithGallery();
}

function updateSelectionUI() {
    if (selectionCount) {
        selectionCount.textContent = `${selectedMediaIds.size} seleccionado${selectedMediaIds.size === 1 ? '' : 's'}`;
    }
    if (deleteSelectedBtn) deleteSelectedBtn.disabled = selectedMediaIds.size === 0;
    if (selectionBar) selectionBar.classList.toggle('hidden', !selectionMode);
    if (selectionModeBtn) {
        selectionModeBtn.setAttribute('aria-pressed', String(selectionMode));
        selectionModeBtn.textContent = selectionMode ? 'Terminar selección' : 'Seleccionar';
    }
}

galleryFilterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
        galleryFilter = btn.dataset.filter || 'all';
        renderGallery();
    });
});

selectionModeBtn?.addEventListener('click', () => {
    selectionMode = !selectionMode;
    if (!selectionMode) selectedMediaIds.clear();
    renderGallery();
});

selectVisibleBtn?.addEventListener('click', () => {
    visiblePhotosCache.forEach((photo) => selectedMediaIds.add(photo.id));
    renderGallery();
});

clearSelectionBtn?.addEventListener('click', () => {
    selectedMediaIds.clear();
    renderGallery();
});

deleteSelectedBtn?.addEventListener('click', async () => {
    if (!currentGalleryEventId || selectedMediaIds.size === 0) return;
    const targets = allPhotosCache.filter((photo) => selectedMediaIds.has(photo.id));
    const confirmed = await openConfirmDialog({
        title: `¿Borrar ${targets.length} archivo${targets.length === 1 ? '' : 's'}?`,
        message: 'Se borrarán de forma permanente y no se podrán recuperar. Si alguno falla, el resto se seguirá borrando y te diremos cuántos no se pudieron borrar.',
        confirmLabel: 'Borrar',
        danger: true
    });
    if (!confirmed) return;

    deleteSelectedBtn.disabled = true;
    let deleted = 0;
    let failed = 0;
    for (let index = 0; index < targets.length; index += 1) {
        if (bulkProgress) {
            bulkProgress.textContent = `Borrando ${index + 1} de ${targets.length}…`;
        }
        try {
            await deleteMediaObject(targets[index], currentGalleryEventId);
            selectedMediaIds.delete(targets[index].id);
            deleted += 1;
        } catch (error) {
            console.error('Bulk delete failed for one item:', error?.code || error);
            failed += 1;
        }
    }
    const summary = failed === 0
        ? `Se han borrado ${deleted} archivo${deleted === 1 ? '' : 's'}.`
        : `Se han borrado ${deleted} de ${targets.length} archivos. ${failed} no se pudieron borrar; inténtalo de nuevo en unos minutos.`;
    if (bulkProgress) bulkProgress.textContent = summary;
    showToast(summary, failed > 0);
    updateSelectionUI();
});

// EDIT NAME LOGIC
editEventNameBtn.addEventListener('click', () => {
    if (!currentEvent) return;
    eventNameEditInput.value = currentEvent.name || '';
    eventNameEditor.classList.remove('hidden');
    eventNameEditInput.focus();
    eventNameEditInput.select();
});

saveEventNameBtn?.addEventListener('click', async () => {
    if (!currentEvent) return;
    const newName = sanitizeEventName(eventNameEditInput.value);
    if (!newName || newName === currentEvent.name) {
        closeInlineNameEditor();
        return;
    }

    try {
        await updateDoc(doc(db, "events", currentEvent.id), { name: newName });

        currentEvent.name = newName;
        displayEventName.textContent = currentEvent.name;

        const option = eventSelector.querySelector(`option[value="${currentEvent.id}"]`);
        if (option) option.textContent = currentEvent.name;

        const evIndex = userEvents.findIndex(e => e.id === currentEvent.id);
        if (evIndex !== -1) userEvents[evIndex].name = currentEvent.name;

        closeInlineNameEditor();
        showToast('Nombre del evento actualizado');
    } catch (error) {
        console.error("Error updating name:", error);
        showToast('No se pudo actualizar el nombre', true);
    }
});

cancelEventNameBtn?.addEventListener('click', closeInlineNameEditor);

eventNameEditInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        saveEventNameBtn?.click();
    }
    if (e.key === 'Escape') {
        e.preventDefault();
        closeInlineNameEditor();
    }
});

copyEventLinkBtn?.addEventListener('click', () => copyToClipboard(displayEventLink?.href, 'Enlace del evento copiado'));
copyWallLinkBtn?.addEventListener('click', () => copyToClipboard(displayWallLink?.href, 'Enlace del muro copiado'));


// DOWNLOAD ZIP LOGIC
downloadAllBtn.addEventListener('click', async () => {
    if (allPhotosCache.length === 0) return;

    const originalText = downloadAllBtn.textContent;
    downloadAllBtn.disabled = true;
    downloadAllBtn.textContent = "Preparando...";

    diag('dashboard: zip inicio', { media: allPhotosCache.length });
    try {
        if (typeof window.JSZip !== 'function') throw new Error('ZIP unavailable');
        const zip = new window.JSZip();
        const folder = zip.folder("EventSnap_Medios");
        let count = 0;

        for (const photo of allPhotosCache) {
            count++;
            downloadAllBtn.textContent = `Descargando ${count} de ${allPhotosCache.length}...`;

            // Fetch media blob
            const mediaUrl = resolveMediaUrl(photo);
            if (!mediaUrl) continue;
            const response = await fetch(mediaUrl, { credentials: 'omit', referrerPolicy: 'no-referrer' });
            if (!response.ok) throw new Error('Media download failed');

            const blob = await response.blob();

            // Generate filename
            const dateStr = new Date(photo.createdAt ? photo.createdAt.toDate() : Date.now()).toISOString().substring(0, 10);
            const cleanUploader = sanitizeUploaderName(photo.uploader).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "") || "Anonimo";
            const mediaType = photo.type || 'image';
            const extension = inferMediaExtension(photo, blob, mediaType);
            const suffix = mediaType === 'video' ? 'video' : 'foto';
            const filename = `${cleanUploader}_${dateStr}_${suffix}_${photo.id.substring(0, 5)}.${extension}`;

            folder.file(filename, blob);
        }

        downloadAllBtn.textContent = "Comprimiendo ZIP...";
        const content = await zip.generateAsync({ type: "blob" });

        // Trigger Download
        const link = document.createElement('a');
        link.href = URL.createObjectURL(content);
        link.download = `EventSnap_Medios_${new Date().toISOString().slice(0, 10)}.zip`;
        link.click();
        diag('dashboard: zip generado', { bytes: content.size, name: link.download });
        showToast('ZIP generado. Revisa tus descargas.');
        setTimeout(() => URL.revokeObjectURL(link.href), 4000);

    } catch (error) {
        diagError('dashboard: zip error', error);
        console.error("Error downloading zip:", error);
        showToast('No se pudo generar el ZIP. Inténtalo de nuevo.', true);
    } finally {
        downloadAllBtn.disabled = false;
        downloadAllBtn.textContent = originalText;
    }
});

function createPhotoCard(photoId, photo, eventId) {
    const div = document.createElement('article');
    div.className = 'photo-card masonry-item';
    const uploader = sanitizeUploaderName(photo.uploader);
    const mediaType = photo.type === 'video' ? 'video' : 'photo';
    const hasAudio = mediaType === 'video' ? Boolean(photo.hasAudio) : null;
    const mediaLabel = mediaType === 'video'
        ? (hasAudio ? 'Vídeo · con audio' : 'Vídeo · sin audio')
        : 'Foto';
    const status = mediaStatus(photo);
    const featured = mediaIsFeatured(photo);
    const mediaUrl = resolveMediaUrl(photo);

    if (selectionMode) {
        const wrap = document.createElement('label');
        wrap.className = 'select-checkbox-wrap';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selectedMediaIds.has(photoId);
        checkbox.setAttribute('aria-label', `Seleccionar archivo de ${uploader}`);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) selectedMediaIds.add(photoId);
            else selectedMediaIds.delete(photoId);
            updateSelectionUI();
        });
        const text = document.createElement('span');
        text.textContent = 'Seleccionar';
        wrap.append(checkbox, text);
        div.appendChild(wrap);
    }

    if (!mediaUrl) {
        const placeholder = document.createElement('div');
        placeholder.className = 'media-unavailable';
        placeholder.textContent = 'Archivo no disponible';
        placeholder.style.cssText = 'display:grid;place-items:center;min-height:180px;padding:1rem;text-align:center;color:#374151;background:#f3f4f6;';
        div.appendChild(placeholder);
    } else if (mediaType === 'video') {
        const video = document.createElement('video');
        video.src = mediaUrl;
        video.controls = true;
        video.preload = 'metadata';
        video.playsInline = true;
        video.setAttribute('aria-label', `Vídeo de ${uploader}`);
        div.appendChild(video);
    } else {
        const img = document.createElement('img');
        img.src = mediaUrl;
        img.loading = 'lazy';
        img.alt = `Foto de ${uploader}`;
        img.referrerPolicy = 'no-referrer';
        div.appendChild(img);
    }

    const meta = document.createElement('div');
    meta.className = 'photo-meta';
    const nameSpan = document.createElement('p');
    nameSpan.style.cssText = 'font-weight:600;margin:0 0 .35rem;overflow-wrap:anywhere;';
    nameSpan.textContent = uploader;
    const chips = document.createElement('p');
    chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:.35rem;margin:0;';
    const typeChip = document.createElement('span');
    typeChip.className = 'chip chip-archived';
    typeChip.textContent = mediaLabel;
    const statusChip = document.createElement('span');
    statusChip.className = `chip chip-${status}`;
    statusChip.textContent = status === 'pending' ? 'Pendiente' : status === 'hidden' ? 'Oculto' : 'Visible';
    chips.append(typeChip, statusChip);
    if (featured) {
        const featuredChip = document.createElement('span');
        featuredChip.className = 'chip chip-featured';
        featuredChip.textContent = '★ Destacado';
        chips.appendChild(featuredChip);
    }
    meta.append(nameSpan, chips);
    div.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'media-actions';
    const addAction = (label, ariaLabel, handler, danger = false) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.setAttribute('aria-label', ariaLabel);
        if (danger) btn.className = 'danger-btn';
        if (label === 'Aprobar') btn.className = 'approve-btn';
        btn.addEventListener('click', () => handler(btn));
        actions.appendChild(btn);
        return btn;
    };

    if (mediaUrl) {
        addAction('Ver', `Ver archivo de ${uploader} en grande`, () => openLightboxByMediaId(photoId));
    }
    if (status === 'pending') {
        addAction('Aprobar', `Aprobar archivo de ${uploader}`, (btn) =>
            updateMediaField(photoId, eventId, { status: 'visible' }, btn, 'Archivo aprobado y publicado'));
    }
    if (status === 'hidden') {
        addAction('Mostrar', `Mostrar archivo de ${uploader}`, (btn) =>
            updateMediaField(photoId, eventId, { status: 'visible' }, btn, 'Archivo visible de nuevo'));
    } else if (status === 'visible') {
        addAction('Ocultar', `Ocultar archivo de ${uploader}`, (btn) =>
            updateMediaField(photoId, eventId, { status: 'hidden' }, btn, 'Archivo oculto'));
    }
    addAction(
        featured ? 'Quitar destacado' : 'Destacar',
        featured ? `Quitar destacado al archivo de ${uploader}` : `Destacar archivo de ${uploader}`,
        (btn) => updateMediaField(photoId, eventId, { featured: !featured }, btn,
            featured ? 'Ya no está destacado' : 'Archivo destacado')
    );
    addAction('Borrar', `Borrar archivo de ${uploader}`, () => deletePhoto(photoId, photo, eventId), true);

    div.appendChild(actions);
    return div;
}

async function updateMediaField(photoId, eventId, fields, button, successMessage) {
    if (button) button.disabled = true;
    try {
        await updateDoc(doc(db, 'events', eventId, 'photos', photoId), fields);
        showToast(successMessage);
    } catch (error) {
        console.error('Error updating media:', error);
        showToast('No se pudo guardar el cambio. Inténtalo de nuevo.', true);
        if (button) button.disabled = false;
    }
}

function isSafeStoragePath(path, eventId) {
    return typeof path === 'string'
        && new RegExp(`^event_photos/${eventId}/[A-Za-z0-9._-]+$`).test(path)
        && !path.includes('..');
}

async function deleteR2Object(path, eventId) {
    const idToken = await currentUser.getIdToken();
    const response = await fetch(`${R2_WORKER_BASE_URL}/delete-object`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ eventId, path })
    });
    if (!response.ok) throw new Error('R2 delete failed');
}

async function deleteMediaObject(photo, eventId) {
    const mediaProvider = String(photo.mediaProvider || 'firebase').toLowerCase();
    if (!isSafeStoragePath(photo.path, eventId)) {
        throw new Error('Unsafe storage path');
    }
    if (mediaProvider === 'r2') {
        await deleteR2Object(photo.path, eventId);
    } else if (mediaProvider === 'firebase') {
        // Medio legacy en Firebase Storage: sin Blaze no se puede borrar
        // el objeto desde aquí. No se borra el metadato (quedaría huérfano
        // e invisible); el dueño puede encolarlo desde el panel admin y
        // queda registrado para borrado manual.
        const legacyError = new Error('Legacy Firebase Storage media');
        legacyError.code = 'legacy-storage-media';
        throw legacyError;
    } else {
        throw new Error('Unknown media provider');
    }
    await deleteDoc(doc(db, 'events', eventId, 'photos', photo.id));
    // storage_used is server-reconciled; the client no longer edits quota.
}

async function deletePhoto(photoId, photo, eventId) {
    const confirmed = await openConfirmDialog({
        title: '¿Borrar este archivo?',
        message: 'Se borrará de forma permanente y no se podrá recuperar.',
        confirmLabel: 'Borrar',
        danger: true
    });
    if (!confirmed) return;
    try {
        await deleteMediaObject({ ...photo, id: photoId }, eventId);
        selectedMediaIds.delete(photoId);
        showToast('Archivo borrado');
    } catch (error) {
        console.error('Error removing photo:', error);
        showToast(
            error?.code === 'legacy-storage-media'
                ? 'Es un archivo antiguo y su borrado queda pendiente de gestión manual.'
                : 'No se pudo borrar el archivo. Inténtalo de nuevo.',
            true
        );
    }
}

function normalizeWallDurationSec(rawValue) {
    const parsed = Number.parseInt(rawValue, 10);
    if (!Number.isFinite(parsed)) return WALL_DURATION_DEFAULT_SEC;
    return Math.min(WALL_DURATION_MAX_SEC, Math.max(WALL_DURATION_MIN_SEC, parsed));
}

function normalizeMediaProvider(rawValue) {
    const normalized = String(rawValue || '').trim().toLowerCase();
    return MEDIA_PROVIDER_OPTIONS.includes(normalized)
        ? normalized
        : MEDIA_PROVIDER_DEFAULT;
}

function syncMediaProviderUI(rawValue) {
    const provider = normalizeMediaProvider(rawValue);

    if (currentEvent) {
        currentEvent.media_provider = provider;
        const currentIndex = userEvents.findIndex((event) => event.id === currentEvent.id);
        if (currentIndex !== -1) {
            userEvents[currentIndex].media_provider = provider;
        }
    }
}

function syncWallDurationUI(rawValue) {
    const seconds = normalizeWallDurationSec(rawValue);
    if (wallDurationInput) wallDurationInput.value = String(seconds);
    if (wallDurationStatus) wallDurationStatus.textContent = `Actual: ${seconds}s`;

    if (currentEvent) {
        currentEvent.wall_photo_duration_sec = seconds;
        const currentIndex = userEvents.findIndex((event) => event.id === currentEvent.id);
        if (currentIndex !== -1) {
            userEvents[currentIndex].wall_photo_duration_sec = seconds;
        }
    }
}

saveWallDurationBtn?.addEventListener('click', async () => {
    if (!currentEvent) return;

    const sanitized = normalizeWallDurationSec(wallDurationInput?.value);
    if (wallDurationInput) wallDurationInput.value = String(sanitized);

    saveWallDurationBtn.disabled = true;
    const originalText = saveWallDurationBtn.textContent;
    saveWallDurationBtn.textContent = 'Guardando...';

    try {
        await updateDoc(doc(db, 'events', currentEvent.id), {
            wall_photo_duration_sec: sanitized
        });

        syncWallDurationUI(sanitized);
        showToast(`Duración del wall guardada: ${sanitized}s`);
    } catch (error) {
        console.error('Error updating wall duration:', error);
        showToast('No se pudo guardar la duración del wall', true);
    } finally {
        saveWallDurationBtn.disabled = false;
        saveWallDurationBtn.textContent = originalText;
    }
});

wallDurationInput?.addEventListener('blur', () => {
    wallDurationInput.value = String(normalizeWallDurationSec(wallDurationInput.value));
});

function inferMediaExtension(photo, blob, mediaType) {
    const allowed = new Set(['jpg', 'jpeg', 'png', 'webp', 'mp4', 'webm', 'mov']);
    const pathExt = (photo.path || '').split('.').pop()?.toLowerCase();
    if (allowed.has(pathExt)) return pathExt === 'jpeg' ? 'jpg' : pathExt;

    const mimeType = String(photo.mimeType || blob.type || '').toLowerCase().split(';')[0].trim();
    const byMime = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
        'video/quicktime': 'mov'
    };
    return byMime[mimeType] || (mediaType === 'video' ? 'webm' : 'jpg');
}

function openLightboxByMediaId(mediaId) {
    const index = visiblePhotosCache.findIndex((item) => item.id === mediaId);
    if (index === -1) return;
    openLightbox(index);
}

function openLightbox(index) {
    if (!mediaLightbox || !lightboxMediaContainer || visiblePhotosCache.length === 0) return;

    lightboxIndex = normalizeLightboxIndex(index);
    if (!lightboxOpen) lightboxReturnFocus = document.activeElement;
    lightboxOpen = true;
    mediaLightbox.classList.remove('hidden');
    mediaLightbox.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    renderLightboxItem();
    lightboxCloseBtn?.focus();
}

function closeLightbox() {
    if (!mediaLightbox || !lightboxOpen) return;

    lightboxOpen = false;
    lightboxIndex = -1;
    lightboxCurrentMediaId = null;
    clearLightboxMedia();
    mediaLightbox.classList.add('hidden');
    mediaLightbox.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    if (lightboxReturnFocus?.isConnected) lightboxReturnFocus.focus();
    lightboxReturnFocus = null;
}

function renderLightboxItem() {
    if (!lightboxOpen || !lightboxMediaContainer || visiblePhotosCache.length === 0) {
        closeLightbox();
        return;
    }

    lightboxIndex = normalizeLightboxIndex(lightboxIndex);
    const media = visiblePhotosCache[lightboxIndex];
    if (!media) {
        closeLightbox();
        return;
    }

    clearLightboxMedia();
    lightboxCurrentMediaId = media.id;

    const mediaType = media.type || 'image';
    const uploader = sanitizeUploaderName(media.uploader);

    const safeUrl = resolveMediaUrl(media);
    if (!safeUrl) {
        const placeholder = document.createElement('p');
        placeholder.textContent = 'Este archivo no está disponible.';
        lightboxMediaNode = placeholder;
    } else if (mediaType === 'video') {
        const video = document.createElement('video');
        video.src = safeUrl;
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.autoplay = true;
        lightboxMediaNode = video;
    } else {
        const img = document.createElement('img');
        img.src = safeUrl;
        img.alt = `Media de ${uploader}`;
        lightboxMediaNode = img;
    }

    lightboxMediaContainer.replaceChildren(lightboxMediaNode);

    const hasAudio = mediaType === 'video' ? Boolean(media.hasAudio) : null;
    const mediaLabel = mediaType === 'video'
        ? (hasAudio ? 'Vídeo con audio' : 'Vídeo sin audio')
        : 'Foto';

    if (lightboxMediaLabel) {
        lightboxMediaLabel.textContent = `${mediaLabel} · ${uploader}`;
    }

    if (lightboxPosition) {
        lightboxPosition.textContent = `${lightboxIndex + 1} / ${visiblePhotosCache.length}`;
    }
}

function resolveMediaUrl(media) {
    return resolveSafeMediaUrl(media);
}

function goLightboxPrev() {
    if (!lightboxOpen || allPhotosCache.length === 0) return;
    lightboxIndex = normalizeLightboxIndex(lightboxIndex - 1);
    renderLightboxItem();
}

function goLightboxNext() {
    if (!lightboxOpen || allPhotosCache.length === 0) return;
    lightboxIndex = normalizeLightboxIndex(lightboxIndex + 1);
    renderLightboxItem();
}

function normalizeLightboxIndex(index) {
    if (visiblePhotosCache.length === 0) return -1;
    return (index + visiblePhotosCache.length) % visiblePhotosCache.length;
}

function clearLightboxMedia() {
    if (lightboxMediaNode?.tagName === 'VIDEO') {
        lightboxMediaNode.pause();
        lightboxMediaNode.removeAttribute('src');
        lightboxMediaNode.load();
    }

    if (lightboxMediaContainer) {
        lightboxMediaContainer.replaceChildren();
    }

    lightboxMediaNode = null;
}

function syncLightboxWithGallery() {
    if (!lightboxOpen) return;

    if (visiblePhotosCache.length === 0) {
        closeLightbox();
        return;
    }

    const idx = visiblePhotosCache.findIndex((item) => item.id === lightboxCurrentMediaId);
    if (idx !== -1) {
        lightboxIndex = idx;
    } else if (lightboxIndex >= visiblePhotosCache.length) {
        lightboxIndex = visiblePhotosCache.length - 1;
    }

    renderLightboxItem();
}

lightboxCloseBtn?.addEventListener('click', closeLightbox);
lightboxPrevBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    goLightboxPrev();
});
lightboxNextBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    goLightboxNext();
});

mediaLightbox?.addEventListener('click', (event) => {
    if (event.target === mediaLightbox) {
        closeLightbox();
    }
});

document.addEventListener('keydown', (event) => {
    if (!lightboxOpen) return;

    if (event.key === 'Escape') {
        event.preventDefault();
        closeLightbox();
        return;
    }

    if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goLightboxPrev();
        return;
    }

    if (event.key === 'ArrowRight') {
        event.preventDefault();
        goLightboxNext();
        return;
    }

    if (event.key === 'Tab') {
        const focusables = [lightboxCloseBtn, lightboxPrevBtn, lightboxNextBtn]
            .filter((el) => el && !el.disabled);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    }
});

function updateStorageUI(usedMB, limitMB) {
    const used = Number.isFinite(Number(usedMB)) ? Math.max(0, Number(usedMB)) : 0;
    const limit = Number.isFinite(Number(limitMB)) && Number(limitMB) > 0 ? Number(limitMB) : 200;
    storageUsed.textContent = used.toFixed(2);
    storageLimit.textContent = String(limit);
    const percentage = Math.min((used / limit) * 100, 100);
    storageBar.style.width = `${percentage}%`;
    storageBar.style.background = percentage >= 95 ? '#b91c1c' : percentage >= 80 ? '#d97706' : '#3b82f6';
    storageState = { used, limit, percentage };
    renderWarnings();
}



// Create Event Logic
createEventForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const name = sanitizeEventName(document.getElementById('eventName').value);
    const slug = normalizeSlug(document.getElementById('eventSlug').value);
    const selectedTheme = document.querySelector('input[name="eventTheme"]:checked')?.value;
    const theme = selectedTheme === 'gym' ? 'gym' : 'wedding';
    const rawDate = document.getElementById('eventDate')?.value || '';
    const eventDate = rawDate ? rawDate : null;
    if (eventDate !== null && !isValidEventDate(eventDate)) {
        showToast('La fecha del evento no es válida.', true);
        return;
    }

    if (!name || !isValidSlug(slug)) {
        showToast('Rellena el nombre y un identificador válido de 3 a 60 caracteres (letras, números y guiones).', true);
        return;
    }
    if (userEvents.length >= maxEvents()) {
        showToast('Has alcanzado el límite actual de eventos.', true);
        return;
    }

    const submitBtn = createEventForm.querySelector('button[type="submit"]');
    const originalText = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Verificando...';

    try {
        const slugSnap = await getDoc(doc(db, 'slugs', slug));
        if (slugSnap.exists()) {
            showToast(`El identificador "${slug}" ya está en uso. Elige otro.`, true);
            return;
        }

        submitBtn.textContent = 'Creando...';
        const newEventRef = doc(collection(db, 'events'));
        const newEventId = newEventRef.id;
        const eventData = {
            name,
            slug,
            theme,
            owner_uid: currentUser.uid,
            media_provider: 'r2',
            wall_photo_duration_sec: WALL_DURATION_DEFAULT_SEC,
            event_date: eventDate,
            status: 'active',
            moderation_mode: 'off',
            allow_gallery_uploads: false,
            poster_template: theme === 'gym' ? 'energia' : 'clasico',
            created_at: serverTimestamp()
        };

        // Atomic batch: Firestore rules verify that the slug reservation and
        // the event agree on owner and slug, preventing slug hijacking/races.
        const batch = writeBatch(db);
        batch.set(newEventRef, eventData);
        batch.set(doc(db, 'slugs', slug), {
            eventId: newEventId,
            created_at: serverTimestamp()
        });
        batch.update(doc(db, 'users', currentUser.uid), {
            event_active_id: newEventId
        });
        await batch.commit();

        userEvents.push({ id: newEventId, ...eventData, created_at: null });
        userData.event_active_id = newEventId;

        const newEvent = userEvents.find((event) => event.id === newEventId);
        clearCreateThemePreview();
        setupEventSelector();
        showDashboardView(newEvent);
        showToast('Evento creado');
    } catch (error) {
        console.error('Error creating event:', error);
        showToast(
            error?.code === 'permission-denied'
                ? 'No se pudo crear el evento. El identificador puede estar en uso o no estar permitido.'
                : 'No se pudo crear el evento. Inténtalo de nuevo.',
            true
        );
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = originalText;
    }
});

// Logout Helper

logoutBtn.addEventListener('click', () => {
    signOut(auth).then(() => {
        window.location.href = 'index.html';
    }).catch((error) => {
        console.error('Error signing out:', error);
    });
});

cancelCreateEventBtn?.addEventListener('click', () => {
    clearCreateThemePreview();

    if (userEvents.length > 0) {
        const activeId = userData?.event_active_id;
        const eventToLoad = userEvents.find(e => e.id === activeId) || userEvents[0];
        showDashboardView(eventToLoad);
        return;
    }

    showEmptyDashboardView();
});

emptyCreateEventBtn?.addEventListener('click', () => {
    showCreateView();
});

createThemeRadios.forEach((radio) => {
    radio.addEventListener('change', () => {
        if (!createEventSection.classList.contains('hidden')) {
            applyCreateThemePreview(radio.value);
        }
    });
});

function applyCreateThemePreview(theme) {
    document.body.classList.remove('create-preview-wedding', 'create-preview-gym');

    const normalized = theme === 'gym' ? 'gym' : 'wedding';
    document.body.classList.add(normalized === 'gym' ? 'create-preview-gym' : 'create-preview-wedding');
}

function clearCreateThemePreview() {
    document.body.classList.remove('create-preview-wedding', 'create-preview-gym');
}

function closeInlineNameEditor() {
    if (!eventNameEditor) return;
    eventNameEditor.classList.add('hidden');
}

async function copyToClipboard(value, successMsg) {
    if (!value) {
        showToast('No hay enlace disponible', true);
        return;
    }
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
        } else {
            const area = document.createElement('textarea');
            area.value = value;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            const copied = document.execCommand('copy');
            area.remove();
            if (!copied) throw new Error('copy failed');
        }
        showToast(successMsg);
    } catch (error) {
        console.error('Clipboard error:', error);
        showToast('No se pudo copiar el enlace. Cópialo manualmente desde el texto del enlace.', true);
    }
}

function showToast(message, isError = false) {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.remove('hidden', 'error');
    if (isError) toast.classList.add('error');

    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
        toast.classList.add('hidden');
    }, 2600);
}



// --- Phase 1: event settings, sharing, warnings, navigation ---

function normalizeEventStatus(value) {
    return ['active', 'closed', 'archived'].includes(value) ? value : 'active';
}

function normalizeModerationMode(value) {
    return value === 'approval' ? 'approval' : 'off';
}

function isValidEventDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function formatEventDate(value) {
    if (!isValidEventDate(value)) return '';
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat('es-ES', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    }).format(new Date(year, month - 1, day));
}

function buildPosterUrl(slug) {
    const segments = window.location.pathname.split('/').filter(Boolean);
    const base = segments[0] === 'public' ? '/public' : '';
    return `${window.location.origin}${base}/poster/${encodeURIComponent(slug)}`;
}

const POSTER_TEMPLATES = ['clasico', 'editorial', 'botanico', 'energia', 'podio'];
const POSTER_TEMPLATE_LABELS = {
    clasico: 'Clásico dorado', editorial: 'Editorial crema',
    botanico: 'Marco botánico', energia: 'Energía', podio: 'Podio'
};

function normalizePosterTemplate(value, theme) {
    if (POSTER_TEMPLATES.includes(value)) return value;
    return theme === 'gym' ? 'energia' : 'clasico';
}

function syncPosterTemplateUI(event) {
    if (!event) return;
    const template = normalizePosterTemplate(event.poster_template, event.theme);
    document.querySelectorAll('[data-poster-template]').forEach((thumb) => {
        thumb.setAttribute('aria-checked', String(thumb.dataset.posterTemplate === template));
    });
    if (posterPreview && event.slug) {
        const src = `${buildPosterUrl(event.slug)}?template=${template}&preview=1&size=${posterSizeSelect?.value || 'A4'}`;
        if (posterPreview.dataset.src !== src) {
            posterPreview.dataset.src = src;
            posterPreview.src = src;
        }
    }
    if (posterTemplateStatus) {
        posterTemplateStatus.textContent = `Plantilla actual: ${POSTER_TEMPLATE_LABELS[template]}.`;
    }
}

document.querySelectorAll('[data-poster-template]').forEach((thumb) => {
    thumb.addEventListener('click', async () => {
        if (!currentEvent) return;
        const template = normalizePosterTemplate(thumb.dataset.posterTemplate, currentEvent.theme);
        const current = normalizePosterTemplate(currentEvent.poster_template, currentEvent.theme);
        if (template === current) return;
        diag('cartel: elegir plantilla', template);
        // Previa inmediata con la plantilla elegida, antes de guardar.
        document.querySelectorAll('[data-poster-template]').forEach((item) => {
            item.setAttribute('aria-checked', String(item === thumb));
            item.disabled = true;
        });
        if (posterPreview && currentEvent.slug) {
            const src = `${buildPosterUrl(currentEvent.slug)}?template=${template}&preview=1&size=${posterSizeSelect?.value || 'A4'}`;
            posterPreview.dataset.src = src;
            posterPreview.src = src;
        }
        if (posterTemplateStatus) posterTemplateStatus.textContent = 'Guardando plantilla…';
        const ok = await updateCurrentEvent(
            { poster_template: template },
            'Diseño de cartel guardado'
        );
        diag(ok ? 'cartel: plantilla guardada' : 'cartel: error al guardar plantilla', template);
        if (!ok && posterTemplateStatus) {
            posterTemplateStatus.textContent = 'No se pudo guardar la plantilla; se ha restaurado la anterior.';
        }
        document.querySelectorAll('[data-poster-template]').forEach((item) => { item.disabled = false; });
    });
});

posterSizeSelect?.addEventListener('change', () => {
    diag('cartel: tamaño', posterSizeSelect.value);
    if (currentEvent) syncPosterTemplateUI(currentEvent);
});

function buildWhatsAppUrl(text) {
    return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

const EVENT_STATUS_LABELS = { active: 'Activo', closed: 'Cerrado', archived: 'Archivado' };

function syncEventSettingsUI(event) {
    if (!event) return;
    const theme = event.theme === 'gym' ? 'gym' : 'wedding';
    document.querySelectorAll('input[name="theme"]').forEach((radio) => {
        radio.checked = radio.value === theme;
    });
    const status = normalizeEventStatus(event.status);
    if (eventStatusChip) {
        eventStatusChip.textContent = EVENT_STATUS_LABELS[status];
        eventStatusChip.className = `chip chip-${status}`;
    }
    const dateText = formatEventDate(event.event_date);
    if (eventDateDisplay) {
        eventDateDisplay.textContent = dateText ? `Fecha: ${dateText}` : 'Sin fecha indicada';
    }
    if (editEventDate) editEventDate.value = isValidEventDate(event.event_date) ? event.event_date : '';
    syncPosterTemplateUI(event);
    if (moderationSelect) moderationSelect.value = normalizeModerationMode(event.moderation_mode);
    if (galleryUploadsSelect) galleryUploadsSelect.value = event.allow_gallery_uploads === true ? 'on' : 'off';
    if (closeEventBtn) closeEventBtn.classList.toggle('hidden', status !== 'active');
    if (archiveEventBtn) archiveEventBtn.classList.toggle('hidden', status === 'archived');
    if (reopenEventBtn) reopenEventBtn.classList.toggle('hidden', status === 'active');
    if (eventStatusText) {
        eventStatusText.textContent = status === 'active'
            ? 'El evento está activo: los invitados pueden subir fotos y vídeos.'
            : status === 'closed'
                ? 'El evento está cerrado: no se aceptan subidas nuevas y el muro muestra un aviso.'
                : 'El evento está archivado: no se aceptan subidas nuevas y el muro muestra un aviso.';
    }
}

async function updateCurrentEvent(fields, successMessage) {
    if (!currentEvent) return false;
    const previous = {};
    Object.keys(fields).forEach((key) => { previous[key] = currentEvent[key]; });
    try {
        await updateDoc(doc(db, 'events', currentEvent.id), fields);
        Object.assign(currentEvent, fields);
        const index = userEvents.findIndex((event) => event.id === currentEvent.id);
        if (index !== -1) Object.assign(userEvents[index], fields);
        syncEventSettingsUI(currentEvent);
        if (successMessage) showToast(successMessage);
        return true;
    } catch (error) {
        console.error('Error updating event:', error);
        Object.assign(currentEvent, previous);
        syncEventSettingsUI(currentEvent);
        showToast('No se pudo guardar el cambio. Revisa tu conexión e inténtalo de nuevo.', true);
        return false;
    }
}

// Theme selector: reflects the event theme and persists on change.
document.querySelectorAll('input[name="theme"]').forEach((radio) => {
    radio.addEventListener('change', async () => {
        if (!currentEvent || !radio.checked) return;
        const theme = radio.value === 'gym' ? 'gym' : 'wedding';
        if ((currentEvent.theme === 'gym' ? 'gym' : 'wedding') === theme) return;
        document.querySelectorAll('input[name="theme"]').forEach((item) => { item.disabled = true; });
        if (themeStatus) themeStatus.textContent = 'Guardando tema…';
        const ok = await updateCurrentEvent({ theme }, 'Tema guardado');
        if (themeStatus) {
            themeStatus.textContent = ok
                ? `Tema actual: ${theme === 'gym' ? 'Deportes dinámicos' : 'Celebración elegante'}.`
                : 'No se pudo guardar el tema; se ha restaurado el anterior.';
        }
        document.querySelectorAll('input[name="theme"]').forEach((item) => { item.disabled = false; });
    });
});

moderationSelect?.addEventListener('change', async () => {
    if (!currentEvent) return;
    const mode = normalizeModerationMode(moderationSelect.value);
    moderationSelect.disabled = true;
    if (moderationStatus) moderationStatus.textContent = 'Guardando…';
    const ok = await updateCurrentEvent(
        { moderation_mode: mode },
        mode === 'approval' ? 'Moderación con aprobación activada' : 'Moderación desactivada'
    );
    if (moderationStatus) {
        moderationStatus.textContent = ok
            ? (mode === 'approval'
                ? 'Las subidas nuevas quedarán pendientes de tu aprobación.'
                : 'Las subidas nuevas se publicarán al instante.')
            : 'No se pudo guardar; se ha restaurado el ajuste anterior.';
    }
    moderationSelect.disabled = false;
});


// Álbum compartido con PIN
const albumPinInput = document.getElementById('albumPinInput');
const albumStatus = document.getElementById('albumStatus');
async function setAlbum(enabled) {
  if (!currentEvent || !currentUser) return;
  const pin = albumPinInput?.value.trim() || '';
  if (enabled && !/^\d{4,8}$/.test(pin)) {
    if (albumStatus) albumStatus.textContent = 'Escribe un PIN de 4 a 8 dígitos.';
    return;
  }
  if (albumStatus) albumStatus.textContent = 'Guardando…';
  try {
    await callBackend('albumSetPin', { eventId: currentEvent.id, enabled, pin }, currentUser);
    currentEvent.album_enabled = enabled;
    diag(`albumSetPin OK enabled=${enabled}`);
    if (albumStatus) albumStatus.textContent = enabled
      ? `Álbum activado: ${location.origin}/album/${currentEvent.slug} · PIN ${pin}`
      : 'Álbum desactivado: el enlace ya no funciona.';
  } catch (err) {
    diagError('albumSetPin', err);
    if (albumStatus) albumStatus.textContent = err?.message || 'No se pudo guardar.';
  }
}
document.getElementById('albumEnableBtn')?.addEventListener('click', () => setAlbum(true));
document.getElementById('albumDisableBtn')?.addEventListener('click', () => setAlbum(false));
document.getElementById('albumShareBtn')?.addEventListener('click', async () => {
  if (!currentEvent) return;
  const pin = albumPinInput?.value.trim() || '';
  const text = `Álbum de ${currentEvent.name}: ${location.origin}/album/${currentEvent.slug} · PIN: ${pin}`;
  try { await navigator.clipboard.writeText(text); if (albumStatus) albumStatus.textContent = 'Enlace + PIN copiados.'; }
  catch { if (albumStatus) albumStatus.textContent = text; }
});

galleryUploadsSelect?.addEventListener('change', async () => {
    if (!currentEvent) return;
    const allowed = galleryUploadsSelect.value === 'on';
    galleryUploadsSelect.disabled = true;
    if (galleryUploadsStatus) galleryUploadsStatus.textContent = 'Guardando…';
    const ok = await updateCurrentEvent(
        { allow_gallery_uploads: allowed },
        allowed ? 'Subidas desde galería permitidas' : 'Solo capturas al momento'
    );
    if (galleryUploadsStatus) {
        galleryUploadsStatus.textContent = ok
            ? (allowed
                ? 'Los invitados podrán elegir fotos y vídeos de su galería.'
                : 'Los invitados solo podrán hacer fotos y grabar vídeos al momento.')
            : 'No se pudo guardar; se ha restaurado el ajuste anterior.';
    }
    galleryUploadsSelect.disabled = false;
});

saveEventDateBtn?.addEventListener('click', async () => {
    const value = editEventDate?.value || '';
    if (!value) {
        showToast('Elige una fecha o pulsa «Quitar fecha».', true);
        editEventDate?.focus();
        return;
    }
    if (!isValidEventDate(value)) {
        showToast('La fecha no es válida.', true);
        return;
    }
    saveEventDateBtn.disabled = true;
    await updateCurrentEvent({ event_date: value }, 'Fecha del evento guardada');
    saveEventDateBtn.disabled = false;
});

clearEventDateBtn?.addEventListener('click', async () => {
    clearEventDateBtn.disabled = true;
    await updateCurrentEvent({ event_date: null }, 'Fecha del evento eliminada');
    clearEventDateBtn.disabled = false;
});

async function changeEventStatus(status, confirmTitleText, confirmText, successMessage) {
    if (!currentEvent) return;
    const confirmed = await openConfirmDialog({
        title: confirmTitleText,
        message: confirmText,
        confirmLabel: status === 'active' ? 'Reabrir' : status === 'closed' ? 'Cerrar evento' : 'Archivar'
    });
    if (!confirmed) return;
    await updateCurrentEvent({ status }, successMessage);
}

closeEventBtn?.addEventListener('click', () => changeEventStatus(
    'closed',
    '¿Cerrar el evento?',
    'Los invitados ya no podrán subir fotos ni vídeos y el muro mostrará un aviso de evento cerrado. No se borra ningún archivo y podrás reabrirlo cuando quieras.',
    'Evento cerrado'
));
archiveEventBtn?.addEventListener('click', () => changeEventStatus(
    'archived',
    '¿Archivar el evento?',
    'El evento quedará archivado: no se aceptarán subidas nuevas y el muro mostrará un aviso. No se borra ningún archivo y podrás reabrirlo cuando quieras.',
    'Evento archivado'
));
reopenEventBtn?.addEventListener('click', () => changeEventStatus(
    'active',
    '¿Reabrir el evento?',
    'Los invitados volverán a poder subir fotos y vídeos con el enlace y el QR de siempre.',
    'Evento reabierto'
));

// Accessible confirmation dialog (replaces confirm()).
let confirmResolver = null;
let confirmReturnFocus = null;

function openConfirmDialog({ title, message, confirmLabel = 'Confirmar', danger = false }) {
    if (!confirmModal) return Promise.resolve(false);
    if (confirmResolver) confirmResolver(false);
    confirmTitle.textContent = title;
    confirmMessage.textContent = message;
    confirmOkBtn.textContent = confirmLabel;
    confirmOkBtn.style.background = danger ? '#b91c1c' : '';
    confirmOkBtn.style.color = danger ? '#fff' : '';
    confirmReturnFocus = document.activeElement;
    confirmModal.classList.remove('hidden');
    confirmCancelBtn.focus();
    return new Promise((resolve) => { confirmResolver = resolve; });
}

function closeConfirmDialog(result) {
    if (!confirmModal || confirmModal.classList.contains('hidden')) return;
    confirmModal.classList.add('hidden');
    const resolve = confirmResolver;
    confirmResolver = null;
    if (confirmReturnFocus?.isConnected) confirmReturnFocus.focus();
    confirmReturnFocus = null;
    if (resolve) resolve(result);
}

confirmCancelBtn?.addEventListener('click', () => closeConfirmDialog(false));
confirmOkBtn?.addEventListener('click', () => closeConfirmDialog(true));
confirmModal?.addEventListener('click', (event) => {
    if (event.target === confirmModal) closeConfirmDialog(false);
});
document.addEventListener('keydown', (event) => {
    if (!confirmModal || confirmModal.classList.contains('hidden')) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        closeConfirmDialog(false);
    } else if (event.key === 'Tab') {
        const focusables = [confirmCancelBtn, confirmOkBtn].filter(Boolean);
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    }
});

// High-resolution QR PNG generated locally from the vendored library.
function drawQrCanvas(text, minSize = 1024) {
    if (typeof window.qrcode !== 'function') return null;
    const qr = window.qrcode(0, 'M');
    qr.addData(String(text), 'Byte');
    qr.make();
    const modules = qr.getModuleCount();
    const quiet = 4;
    const cell = Math.max(1, Math.ceil(minSize / (modules + quiet * 2)));
    const size = cell * (modules + quiet * 2);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size, size);
    context.fillStyle = '#000000';
    for (let row = 0; row < modules; row += 1) {
        for (let col = 0; col < modules; col += 1) {
            if (qr.isDark(row, col)) {
                context.fillRect((col + quiet) * cell, (row + quiet) * cell, cell, cell);
            }
        }
    }
    return canvas;
}

downloadQrBtn?.addEventListener('click', () => {
    if (!currentEvent) return;
    try {
        const canvas = drawQrCanvas(buildAppUrl(currentEvent.slug), 1024);
        if (!canvas) throw new Error('QR unavailable');
        const slug = normalizeSlug(currentEvent.slug) || 'evento';
        const trigger = (href) => {
            const link = document.createElement('a');
            link.href = href;
            link.download = `eventsnap-qr-${slug}.png`;
            document.body.appendChild(link);
            link.click();
            link.remove();
        };
        if (canvas.toBlob) {
            canvas.toBlob((blob) => {
                if (!blob) {
                    showToast('No se pudo generar el QR. Inténtalo de nuevo.', true);
                    return;
                }
                const url = URL.createObjectURL(blob);
                trigger(url);
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                showToast('QR descargado en alta resolución');
            }, 'image/png');
        } else {
            trigger(canvas.toDataURL('image/png'));
            showToast('QR descargado en alta resolución');
        }
    } catch (error) {
        console.error('QR download failed:', error);
        showToast('No se pudo generar el QR. Inténtalo de nuevo.', true);
    }
});

// Storage quota + retention warnings.
function expiryMillis(photo) {
    const value = photo?.expiresAt;
    if (!value) return null;
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value.toDate === 'function') return value.toDate().getTime();
    if (Number.isFinite(value.seconds)) return value.seconds * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function updateRetentionWarning(photos) {
    const expiries = (photos || []).map(expiryMillis).filter((value) => value !== null);
    if (!expiries.length) {
        retentionState = null;
    } else {
        const now = Date.now();
        const oldest = Math.min(...expiries);
        retentionState = {
            oldest,
            expiredCount: expiries.filter((value) => value <= now).length,
            expiringSoonCount: expiries.filter((value) => value > now && value <= now + 7 * 24 * 60 * 60 * 1000).length
        };
    }
    renderWarnings();
}

function warningBox(kind, title, bodyParts) {
    const box = document.createElement('div');
    box.className = `warning-box ${kind === 'red' ? 'warning-red' : 'warning-amber'}`;
    box.setAttribute('role', 'alert');
    const heading = document.createElement('strong');
    heading.textContent = title;
    const paragraph = document.createElement('p');
    bodyParts.forEach((part) => {
        if (typeof part === 'string') {
            paragraph.appendChild(document.createTextNode(part));
        } else {
            const link = document.createElement('a');
            link.href = part.href;
            link.textContent = part.text;
            paragraph.appendChild(link);
        }
    });
    box.append(heading, paragraph);
    return box;
}

function renderWarnings() {
    if (!dashboardWarnings) return;
    const boxes = [];
    if (storageState && storageState.percentage >= 80) {
        const critical = storageState.percentage >= 95;
        boxes.push(warningBox(
            critical ? 'red' : 'amber',
            critical ? 'Almacenamiento casi lleno' : 'Almacenamiento al 80 % o más',
            [
                `Has usado ${storageState.used.toFixed(2)} MB de ${storageState.limit} MB (${Math.round(storageState.percentage)} %). `,
                critical
                    ? 'Es posible que las subidas nuevas dejen de aceptarse muy pronto. Descarga tu galería en ZIP, borra lo que no necesites o '
                    : 'Descarga tu galería en ZIP o borra lo que no necesites. Si necesitas más espacio, ',
                { href: 'mailto:eventsnap.contacto@gmail.com', text: 'escríbenos a eventsnap.contacto@gmail.com' },
                '.'
            ]
        ));
    }
    if (retentionState && (retentionState.expiredCount > 0 || retentionState.expiringSoonCount > 0)) {
        const dateText = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })
            .format(new Date(retentionState.oldest));
        boxes.push(warningBox(
            retentionState.expiredCount > 0 ? 'red' : 'amber',
            retentionState.expiredCount > 0 ? 'Retención vencida en algunos archivos' : 'Archivos a punto de vencer',
            [
                retentionState.expiredCount > 0
                    ? `${retentionState.expiredCount} archivo(s) ya superaron su fecha de retención (la más antigua venció el ${dateText}). `
                    : `${retentionState.expiringSoonCount} archivo(s) vencen en los próximos 7 días (el primero, el ${dateText}). `,
                'La retención es de 30 días desde la subida, así que te recomendamos descargar ahora la galería en ZIP para guardar tu copia.'
            ]
        ));
    }
    dashboardWarnings.replaceChildren(...boxes);
}

// Mobile navigation: real section links, smooth scroll, active state.
const mobileNavLinks = Array.from(document.querySelectorAll('.mobile-nav-link[data-nav-target]'));
function setActiveNav(targetId) {
    mobileNavLinks.forEach((link) => {
        if (link.dataset.navTarget === targetId) {
            link.setAttribute('aria-current', 'true');
        } else {
            link.removeAttribute('aria-current');
        }
    });
}
mobileNavLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
        const target = document.getElementById(link.dataset.navTarget);
        if (!target) return;
        event.preventDefault();
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
        setActiveNav(link.dataset.navTarget);
        history.replaceState(null, '', `#${link.dataset.navTarget}`);
    });
});
if ('IntersectionObserver' in window && mobileNavLinks.length) {
    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) setActiveNav(entry.target.id);
        });
    }, { rootMargin: '-30% 0px -60% 0px' });
    mobileNavLinks.forEach((link) => {
        const target = document.getElementById(link.dataset.navTarget);
        if (target) observer.observe(target);
    });
}

// Mobile UI sync
// Sync user name across all displays
if (userEmailSpan && (dashUserName || userEmailMobile)) {
    const syncUserName = () => {
        const name = userEmailSpan.textContent;
        if (dashUserName) dashUserName.textContent = name;
        if (userEmailMobile) userEmailMobile.textContent = name;
    };
    syncUserName();
    const observer = new MutationObserver(syncUserName);
    observer.observe(userEmailSpan, { childList: true, characterData: true, subtree: true });
}

// Event selector mobile sync
if (eventSelector && eventSelectorMobile) {
    eventSelector.addEventListener('change', () => {
        eventSelectorMobile.value = eventSelector.value;
    });
    eventSelectorMobile.addEventListener('change', () => {
        eventSelector.value = eventSelectorMobile.value;
        const ev = new Event('change');
        eventSelector.dispatchEvent(ev);
    });
}

// Create new event mobile btn sync
if (createNewEventBtnMobile && createNewEventBtn) {
    const syncMobileBtn = () => {
        createNewEventBtnMobile.classList.toggle('hidden', createNewEventBtn.classList.contains('hidden'));
    };
    const mbObserver = new MutationObserver(syncMobileBtn);
    mbObserver.observe(createNewEventBtn, { attributes: true, attributeFilter: ['class'] });
    syncMobileBtn();
    createNewEventBtnMobile.addEventListener('click', () => createNewEventBtn.click());
}

// Mobile logout
if (mobileLogoutBtn && logoutBtn) {
    mobileLogoutBtn.addEventListener('click', () => logoutBtn.click());
}
