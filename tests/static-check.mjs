import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), 'utf8');

const clientJs = readdirSync(path.join(root, 'js'))
  .filter((file) => file.endsWith('.js'))
  .map((file) => `js/${file}`);

const workerJs = [
  'cloudflare/r2-sign-upload-worker.js',
  'cloudflare/api-worker.js',
  ...readdirSync(path.join(root, 'cloudflare/api'))
    .filter((file) => file.endsWith('.js'))
    .map((file) => `cloudflare/api/${file}`)
];
for (const file of [...clientJs, ...workerJs]) {
  execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'pipe' });
  const source = read(file);
  assert.ok(!source.includes('api.qrserver.com'), `${file} must not send URLs to a QR service`);
  assert.ok(!source.includes('cdn.skypack.dev'), `${file} must not use an unpinned CDN module`);
}

for (const file of clientJs) {
  const source = read(file);
  assert.ok(!/\.innerHTML\s*=/.test(source), `${file} must not assign innerHTML`);
  assert.ok(!source.includes('invitation_codes'), `${file} must not read invitation codes`);
  assert.ok(!source.includes('inviteCode'), `${file} must not contain a client invite flow`);
}

const index = read('index.html');
for (const href of ['/privacidad.html', '/terminos.html', '/contacto.html']) {
  assert.ok(index.includes(`href="${href}"`), `index footer must link ${href}`);
}
assert.ok(!index.includes('inviteModal'), 'index must not contain the old invite modal');

const firestoreRules = read('firestore.rules');
assert.match(firestoreRules, /match \/invitation_codes\/\{codeId\} \{\s+allow read, write: if false;/);
assert.match(firestoreRules, /allow create, delete: if false;/);
assert.ok(!firestoreRules.includes('allow read, write: if true'));
assert.ok(!read('storage.rules').includes('allow read, write: if true'));

const vercel = JSON.parse(read('vercel.json'));
const headerValues = vercel.headers.flatMap((entry) => entry.headers.map((header) => header.key));
for (const key of [
  'Content-Security-Policy',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'Permissions-Policy',
  'Cross-Origin-Opener-Policy'
]) {
  assert.ok(headerValues.includes(key), `vercel.json must set ${key}`);
}
assert.ok(!vercel.rewrites.some((rewrite) => rewrite.destination === '/index.html' && rewrite.source.includes('.*')));

for (const file of [
  'privacidad.html', 'terminos.html', 'contacto.html', 'css/legal.css',
  'assets/favicon.svg', 'js/vendor/qrcode.js', 'js/vendor/qrcode_UTF8.js',
  'js/vendor/jszip.min.js'
]) {
  assert.ok(existsSync(path.join(root, file)), `${file} must exist`);
}

const appSource = read('js/app.js');
assert.ok(appSource.includes("type: 'photo'"), 'guest photos must use the photo media type');
assert.ok(!appSource.includes("type: 'image'"), 'guest photos must not use the legacy image media type');
assert.match(firestoreRules, /function isHost\(\)/);
assert.ok((firestoreRules.match(/allow create: if isHost\(\)/g) || []).length >= 2,
  'event and slug creation must require an existing host profile');

// Phase 1: poster route/files, moderation rules and honest beta copy.
assert.ok(vercel.rewrites.some(
  (rewrite) => rewrite.source === '/poster/:slug' && rewrite.destination === '/poster.html'
), 'vercel.json must rewrite /poster/:slug');
for (const file of ['poster.html', 'js/poster.js', 'css/poster.css', 'js/event-model.js']) {
  assert.ok(existsSync(path.join(root, file)), `${file} must exist`);
}
assert.match(firestoreRules, /requiredInitialMediaStatus/);
assert.match(firestoreRules, /data\.featured == false/);
assert.match(firestoreRules, /affectedKeys\(\)\s*\.hasOnly\(\['status', 'featured'\]\)/);
assert.ok(read('storage.rules').includes('allow create, update: if false;'),
  'storage rules must reject new objects (legacy only, R2 is the store)');
assert.ok(!index.includes('Empezar Gratis') && !index.includes('EMPEZAR GRATIS'),
  'landing must not promise open free registration while it is closed');
assert.ok(index.includes('lista de espera'), 'landing must explain the waitlist');
assert.ok(!/\.innerHTML\s*=/.test(read('js/poster.js')), 'poster must not assign innerHTML');

// Phase 2+3: design system without CDNs, owner panel, secure backend.
const htmlPages = [
  'index.html', 'admin.html', 'app.html', 'dashboard.html', 'wall.html',
  'poster.html', 'privacidad.html', 'terminos.html', 'contacto.html'
];
for (const page of htmlPages) {
  const source = read(page);
  for (const banned of [
    'cdn.tailwindcss.com', 'fonts.googleapis.com', 'fonts.gstatic.com',
    'lh3.googleusercontent.com', 'Material Symbols'
  ]) {
    assert.ok(!source.includes(banned), `${page} must not load ${banned}`);
  }
  assert.ok(!/\sstyle=/.test(source), `${page} must not use inline styles`);
}
for (const file of [
  'admin.html', 'js/admin.js', 'js/api-client.js', 'css/design-system.css',
  'css/admin.css', 'css/landing.css', 'css/app-pages.css', 'firebase.json',
  'firestore.indexes.json', 'cloudflare/api-worker.js',
  'cloudflare/wrangler.api.toml', 'scripts/set-admin-claim.mjs',
  'docs/backend.md'
]) {
  assert.ok(existsSync(path.join(root, file)), `${file} must exist`);
}
assert.ok(!existsSync(path.join(root, 'js/tailwind-index.js')),
  'Tailwind config scripts must be gone');
assert.ok(!existsSync(path.join(root, 'js/tailwind-dashboard.js')),
  'Tailwind config scripts must be gone');
assert.ok(!existsSync(path.join(root, 'css/dashboard-pastel.css')),
  'dead dashboard CSS must be gone');
assert.ok(vercel.rewrites.some(
  (rewrite) => rewrite.source === '/admin' && rewrite.destination === '/admin.html'
), 'vercel.json must rewrite /admin');
const csp = vercel.headers
  .flatMap((entry) => entry.headers)
  .find((header) => header.key === 'Content-Security-Policy').value;
for (const banned of ['unsafe-eval', 'cdn.tailwindcss.com', 'fonts.googleapis.com']) {
  assert.ok(!csp.includes(banned), `CSP must not allow ${banned}`);
}
assert.ok(csp.includes('https://eventsnap-api.eventsnap-contacto.workers.dev'),
  'CSP connect-src must allow the free API Worker');
assert.ok(!csp.includes('cloudfunctions.net'),
  'CSP must not allow retired Cloud Functions');
assert.ok(read('js/api-client.js').includes(
  "https://eventsnap-api.eventsnap-contacto.workers.dev"),
  'api client must default to the API Worker');
for (const file of clientJs) {
  const source = read(file);
  assert.ok(!source.includes('firebase-functions'),
    `${file} must not use the Firebase Functions SDK (Blaze)`);
  assert.ok(!source.includes('firebase-storage'),
    `${file} must not use Firebase Storage (Blaze); media lives in R2`);
}
assert.ok(read('js/auth.js').includes('redeemInvitation'),
  'registration must redeem invitations via the backend');
assert.match(firestoreRules, /match \/audit_log\/\{[^}]+\} \{\s+allow read, write: if false;/);
assert.match(firestoreRules, /match \/deletion_queue\/\{[^}]+\} \{\s+allow read, write: if false;/);
assert.ok(!existsSync(path.join(root, 'functions')),
  'functions/ (Cloud Functions, Blaze) must be gone');
const apiWorker = read('cloudflare/api-worker.js');
for (const name of [
  'redeemInvitation', 'adminGetSummary', 'adminListUsers', 'adminListEvents',
  'adminListMedia', 'adminSetUserQuota', 'adminSetUserSuspended',
  'adminSetEventStatus', 'adminSetMediaStatus', 'adminDeleteMedia',
  'adminCreateInvitation', 'adminRevokeInvitation', 'adminListInvitations',
  'adminListAudit', 'retentionCleanup', 'quotaReconcile'
]) {
  assert.ok(
    apiWorker.includes(name) || read('cloudflare/api/handlers.js').includes(name)
      || read('cloudflare/api/jobs.js').includes(name),
    `API worker must provide ${name}`
  );
}
assert.ok(firestoreRules.includes("data.media_provider == 'r2'"),
  'new events must use R2 media');
assert.ok(!firestoreRules.includes("data.mediaProvider == 'firebase'"),
  'guest media creates must be R2-only');
assert.ok(read('cloudflare/r2-sign-upload-worker.js').includes('owner_suspended'),
  'R2 worker must honour mirrored host suspension');

console.log('Static security checks passed.');
