import { auth, db } from './firebase-config.js';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithRedirect,
  getRedirectResult,
  signOut
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  doc,
  getDoc
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
import { callBackend } from './api-client.js';
import { diag, diagError } from './diag.js';

// Acceso de anfitriones (Fase 2/3):
// - Con perfil users/{uid} activo -> panel del anfitrión.
// - Sin perfil -> modal para canjear un código de invitación contra el
//   endpoint `redeemInvitation` del Worker API (validación siempre en
//   servidor; aquí no hay ningún código ni comprobación en cliente).
// - Suspendido -> mensaje claro, sin entrar al panel.

const loginButtons = document.querySelectorAll('.login-trigger');
const modal = document.getElementById('invitationModal');
const modalTitle = document.getElementById('invitationTitle');
const modalMessage = document.getElementById('invitationMessage');
const accountBox = document.getElementById('invitationAccount');
const accountEmail = document.getElementById('invitationAccountEmail');
const errorBox = document.getElementById('invitationError');
const form = document.getElementById('invitationForm');
const codeInput = document.getElementById('accessCode');
const submitBtn = document.getElementById('invitationSubmitBtn');
const closeBtn = document.getElementById('invitationCloseBtn');
const signOutBtn = document.getElementById('invitationSignOutBtn');

let checkingUser = false;
let redeeming = false;
let currentUser = null;
let lastFocusedElement = null;

function setLoginButtonsVisible(visible) {
  loginButtons.forEach((button) => {
    button.style.display = visible ? '' : 'none';
  });
}

function showError(message) {
  if (!errorBox) return;
  errorBox.textContent = message || '';
  errorBox.classList.toggle('hidden', !message);
}

function openModal({ title, message, showForm = false, email = '' }) {
  if (modalTitle) modalTitle.textContent = title;
  if (modalMessage) modalMessage.textContent = message;
  if (accountBox) accountBox.classList.toggle('hidden', !email);
  if (accountEmail) accountEmail.textContent = email ? `Sesión iniciada como ${email}` : '';
  if (form) form.classList.toggle('hidden', !showForm);
  showError('');
  if (modal?.classList.contains('hidden')) {
    lastFocusedElement = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  }
  modal?.classList.remove('hidden');
  if (showForm && codeInput) codeInput.focus();
  else closeBtn?.focus();
}

function closeModal() {
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  // Permitir reintentar el acceso sin recargar la página.
  setLoginButtonsVisible(true);
  if (lastFocusedElement?.isConnected) lastFocusedElement.focus();
  lastFocusedElement = null;
}

function showInvitationForm(user) {
  openModal({
    title: 'Activa tu cuenta de anfitrión',
    message: 'Tu cuenta de Google todavía no tiene acceso a EventSnap. '
      + 'Si tienes un código de invitación, escríbelo aquí para activar tu '
      + 'cuenta. Si no lo tienes, apúntate a la lista de espera y te '
      + 'avisaremos cuando podamos darte acceso.',
    showForm: true,
    email: user?.email || ''
  });
}

function showSuspended(user) {
  openModal({
    title: 'Cuenta suspendida',
    message: 'Tu cuenta de anfitrión está suspendida y no puedes entrar a tu '
      + 'panel. Si crees que es un error, escríbenos a '
      + 'eventsnap.contacto@gmail.com y lo revisamos contigo.',
    showForm: false,
    email: user?.email || ''
  });
}

function showAccessProblem(user) {
  openModal({
    title: 'Acceso de anfitriones',
    message: 'No hemos podido verificar tu acceso ahora mismo. Inténtalo de '
      + 'nuevo en unos minutos o escríbenos a eventsnap.contacto@gmail.com.',
    showForm: false,
    email: user?.email || ''
  });
}

async function checkHostAccess(user) {
  if (checkingUser) return;
  checkingUser = true;
  try {
    const userSnap = await getDoc(doc(db, 'users', user.uid));
    if (userSnap.exists()) {
      if (userSnap.data()?.suspended === true) {
        showSuspended(user);
        return;
      }
      window.location.href = 'dashboard.html';
      return;
    }
    diag('auth: registerHost inicio');
    await callBackend('registerHost', {}, user);
    diag('auth: registerHost OK');
    window.location.href = 'dashboard.html';
  } catch (error) {
    console.error('Could not verify host access', error);
    showAccessProblem(user);
  } finally {
    checkingUser = false;
  }
}

function humanRedeemError(error) {
  const code = String(error?.code || '');
  if (code.includes('invalid-argument')
      || code.includes('failed-precondition') || code.includes('already-exists')
      || code.includes('permission-denied')) {
    return 'Ese código no es válido o ya ha caducado. Revísalo y, si te lo '
      + 'acabamos de dar, escríbenos a eventsnap.contacto@gmail.com.';
  }
  if (code.includes('resource-exhausted')) {
    return 'Has hecho demasiados intentos seguidos. Espera unos minutos y '
      + 'vuelve a intentarlo.';
  }
  if (code.includes('unauthenticated')) {
    return 'Tu sesión ha caducado. Cierra sesión, vuelve a entrar con Google '
      + 'y canjea el código de nuevo.';
  }
  // unavailable/internal (backend aún no desplegado), red, etc.
  return 'El servicio de invitaciones no está disponible ahora mismo. '
    + 'Inténtalo de nuevo en unos minutos; si sigue fallando, escríbenos a '
    + 'eventsnap.contacto@gmail.com y te ayudamos a activar tu cuenta.';
}

async function redeemAccessCode(event) {
  event.preventDefault();
  if (redeeming || !currentUser) return;
  const code = String(codeInput?.value || '').trim();
  if (!code) {
    showError('Escribe tu código de invitación para continuar.');
    codeInput?.focus();
    return;
  }
  redeeming = true;
  showError('');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Activando tu cuenta…';
  }
  if (codeInput) codeInput.disabled = true;
  try {
    diag('auth: redeemInvitation inicio');
    await callBackend('redeemInvitation', { code }, currentUser);
    diag('auth: redeemInvitation OK');
    window.location.href = 'dashboard.html';
  } catch (error) {
    console.error('Invitation redemption failed', error);
    showError(humanRedeemError(error));
    codeInput?.focus();
    codeInput?.select();
  } finally {
    redeeming = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Activar mi cuenta';
    }
    if (codeInput) codeInput.disabled = false;
  }
}

async function loginWithGoogle() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  // Redirect everywhere: popup result was lost in some browsers
  // (blank auth handler, main tab never got the session, 2026-12-19).
  diag('auth: signInWithRedirect inicio');
  try {
    await signInWithRedirect(auth, provider);
    return;
  } catch (error) {
    diagError('auth: signInWithRedirect error', error);
    console.error('Login failed', error);
    openModal({
      title: 'Acceso de anfitriones',
      message: 'No se pudo abrir el acceso con Google. Si estás dentro de '
        + 'Instagram, abre esta página en tu navegador e inténtalo de nuevo.',
      showForm: false
    });
  }
}

getRedirectResult(auth)
  .then((result) => diag('auth: getRedirectResult', { email: result?.user?.email || null }))
  .catch((error) => {
    diagError('auth: getRedirectResult error', error);
    console.error('Redirect login failed', error);
    if (error?.code === 'auth/user-disabled') {
      openModal({
        title: 'Cuenta suspendida',
        message: 'Tu cuenta de anfitrión está suspendida y no puedes entrar a tu '
          + 'panel. Si crees que es un error, escríbenos a '
          + 'eventsnap.contacto@gmail.com y lo revisamos contigo.',
        showForm: false
      });
    }
  });
onAuthStateChanged(auth, async (user) => {
  diag('auth: onAuthStateChanged', { email: user?.email || null });
  currentUser = user;
  if (!user) {
    setLoginButtonsVisible(true);
    closeModal();
    return;
  }
  setLoginButtonsVisible(false);
  await checkHostAccess(user);
});

loginButtons.forEach((button) => button.addEventListener('click', loginWithGoogle));
form?.addEventListener('submit', redeemAccessCode);
closeBtn?.addEventListener('click', closeModal);
signOutBtn?.addEventListener('click', async () => {
  try {
    await signOut(auth);
  } finally {
    closeModal();
    setLoginButtonsVisible(true);
  }
});
modal?.addEventListener('click', (event) => {
  if (event.target === modal && !redeeming) closeModal();
});
document.addEventListener('keydown', (event) => {
  if (!modal || modal.classList.contains('hidden')) return;
  if (event.key === 'Escape') {
    if (!redeeming) closeModal();
    return;
  }
  if (event.key !== 'Tab') return;
  // Foco atrapado dentro del modal mientras está abierto.
  const focusable = [...modal.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled])'
  )].filter((el) => el.offsetParent !== null);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
