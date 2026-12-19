#!/usr/bin/env node
/**
 * Grants or revokes the EventSnap owner role (`admin: true` custom claim).
 *
 * This is a one-time bootstrap / break-glass tool run by the project owner
 * with their own service-account credentials. No credential lives in the
 * repo: point GOOGLE_APPLICATION_CREDENTIALS at a service-account key file
 * kept outside the repository, or run it where Application Default
 * Credentials are already configured.
 *
 * Usage (from the repo root, after `npm --prefix functions install`):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json \
 *     node scripts/set-admin-claim.mjs --email owner@example.com --grant --yes
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json \
 *     node scripts/set-admin-claim.mjs --uid <firebase-uid> --revoke --yes
 *
 * The target user must sign out/in (or force-refresh their ID token) before
 * the new claim takes effect. Existing custom claims are preserved.
 */
import { createRequire } from 'node:module';

// Resolve firebase-admin from functions/ so the root package stays clean.
const requireFromFunctions = createRequire(
  new URL('../functions/package.json', import.meta.url)
);

function parseArgs(argv) {
  const args = { grant: false, revoke: false, yes: false, email: null, uid: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--grant') args.grant = true;
    else if (arg === '--revoke') args.revoke = true;
    else if (arg === '--yes') args.yes = true;
    else if (arg === '--email') args.email = argv[++i] || null;
    else if (arg === '--uid') args.uid = argv[++i] || null;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (args.grant === args.revoke) {
  console.error('Pass exactly one of --grant or --revoke.');
  process.exit(2);
}
if (Boolean(args.email) === Boolean(args.uid)) {
  console.error('Pass exactly one of --email <email> or --uid <uid>.');
  process.exit(2);
}
if (!args.yes) {
  console.error(
    `Refusing to ${args.grant ? 'grant' : 'revoke'} admin without explicit --yes.`
  );
  process.exit(2);
}
if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error(
    'GOOGLE_APPLICATION_CREDENTIALS is not set. Point it at the owner ' +
      'service-account key file (kept outside the repo) and retry.'
  );
  process.exit(2);
}

let admin;
try {
  admin = requireFromFunctions('firebase-admin');
} catch {
  console.error(
    'firebase-admin is not installed. Run `npm --prefix functions install` first.'
  );
  process.exit(2);
}

admin.initializeApp();

const user = args.email
  ? await admin.auth().getUserByEmail(args.email)
  : await admin.auth().getUser(args.uid);

const claims = { ...(user.customClaims || {}) };
if (args.grant) claims.admin = true;
else delete claims.admin;

await admin.auth().setCustomUserClaims(user.uid, claims);
console.log(
  `${args.grant ? 'Granted' : 'Revoked'} admin claim for uid=${user.uid}` +
    (user.email ? ` email=${user.email}` : '') +
    '. The user must re-login or refresh their ID token for it to apply.'
);
