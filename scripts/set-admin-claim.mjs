#!/usr/bin/env node
/**
 * Grants or revokes the EventSnap owner role (`admin: true` custom claim).
 *
 * One-time bootstrap / break-glass tool run by the project owner with a
 * service-account key kept OUTSIDE the repo. It talks to the Identity
 * Toolkit REST API directly (accounts:lookup + accounts:update
 * customAttributes) with a service-account OAuth token — no firebase-admin
 * install, no Cloud Functions, no Blaze. Creating the service account and
 * its key is free on Firebase Spark (see docs/backend.md).
 *
 * Usage (from the repo root, Node >= 18):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json \
 *     node scripts/set-admin-claim.mjs --email owner@example.com --grant --yes
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json \
 *     node scripts/set-admin-claim.mjs --uid <firebase-uid> --revoke --yes
 *
 * Existing custom claims are preserved. The target user must sign out/in
 * (or force-refresh their ID token) before the new claim takes effect.
 */
import { readFile } from 'node:fs/promises';

import {
  createAccessTokenProvider,
  parseServiceAccount,
} from '../cloudflare/api/google-auth.js';
import { createIdentityClient } from '../cloudflare/api/identity.js';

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

let keyJson;
try {
  keyJson = await readFile(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8');
} catch {
  console.error('Could not read the service-account key file.');
  process.exit(2);
}
const serviceAccount = parseServiceAccount({
  FIREBASE_SERVICE_ACCOUNT_JSON: keyJson,
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || '',
});
if (!serviceAccount) {
  console.error(
    'The key file is not a valid service-account JSON for this project.'
  );
  process.exit(2);
}

const identity = createIdentityClient({
  projectId: serviceAccount.projectId,
  getAccessToken: createAccessTokenProvider(serviceAccount),
});

const user = await identity.lookupUser(
  args.email ? { email: args.email } : { uid: args.uid }
);
const claims = { ...(user.customClaims || {}) };
if (args.grant) claims.admin = true;
else delete claims.admin;

await identity.setCustomClaims(user.uid, claims);
console.log(
  `${args.grant ? 'Granted' : 'Revoked'} admin claim for uid=${user.uid}` +
    (user.email ? ` email=${user.email}` : '') +
    '. The user must re-login or refresh their ID token for it to apply.'
);
