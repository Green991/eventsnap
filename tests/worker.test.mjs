import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloudflare/r2-sign-upload-worker.js';

const ORIGIN = 'https://eventsnap.example.com';
const EVENT_ID = 'event123';
const OWNER_UID = 'owner-uid';

function makeEnv() {
  const objects = new Map();
  return {
    objects,
    env: {
      EVENTSNAP_MEDIA_BUCKET: {
        async head(path) { return objects.get(path) || null; },
        async put(path, bytes, options) { objects.set(path, { bytes, options }); },
        async delete(path) { objects.delete(path); }
      },
      UPLOAD_SIGNING_SECRET: 'test-signing-secret-with-at-least-32-chars',
      ALLOWED_ORIGINS: ORIGIN,
      PUBLIC_MEDIA_BASE_URL: 'https://media.example.com',
      FIREBASE_PROJECT_ID: 'eventsnap-test'
    }
  };
}

function request(path, options = {}) {
  return new Request(`https://worker.example.com${path}`, {
    ...options,
    headers: { Origin: ORIGIN, ...(options.headers || {}) }
  });
}

function installFetchMock(jwk, eventState = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.includes('firestore.googleapis.com')) {
      return Response.json({
        fields: {
          owner_uid: { stringValue: OWNER_UID },
          media_provider: { stringValue: 'r2' },
          ...(eventState.status
            ? { status: { stringValue: eventState.status } }
            : {}),
          ...(eventState.ownerSuspended
            ? { owner_suspended: { booleanValue: true } }
            : {})
        }
      });
    }
    if (value.includes('securetoken@system.gserviceaccount.com')) {
      return Response.json({ keys: [jwk] }, {
        headers: { 'Cache-Control': 'public, max-age=3600' }
      });
    }
    throw new Error(`Unexpected fetch ${value}`);
  };
  return () => { globalThis.fetch = originalFetch; };
}

function base64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

async function makeFirebaseToken(privateKey, subject) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    aud: 'eventsnap-test',
    iss: 'https://securetoken.google.com/eventsnap-test',
    sub: subject,
    iat: now,
    exp: now + 3600
  }));
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(`${header}.${payload}`)
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

test('worker rejects wildcard/missing origins and SVG uploads', async () => {
  const { env } = makeEnv();
  env.ALLOWED_ORIGINS = '*';
  let response = await worker.fetch(request('/sign-upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId: EVENT_ID, mediaType: 'photo', contentType: 'image/jpeg', sizeBytes: 3 })
  }), env);
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);

  env.ALLOWED_ORIGINS = ORIGIN;
  const restore = installFetchMock(null);
  try {
    response = await worker.fetch(request('/sign-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: EVENT_ID, mediaType: 'photo', contentType: 'image/svg+xml', sizeBytes: 3 })
    }), env);
    assert.equal(response.status, 400);
  } finally {
    restore();
  }
});

test('signed upload is server-named, magic-checked and non-overwritable', async () => {
  const { env, objects } = makeEnv();
  const restore = installFetchMock(null);
  try {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
    let response = await worker.fetch(request('/sign-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: EVENT_ID,
        mediaType: 'photo',
        contentType: 'image/jpeg',
        sizeBytes: jpeg.byteLength,
        fileName: '../../evil.svg'
      })
    }), env);
    assert.equal(response.status, 200);
    const signed = await response.json();
    assert.match(signed.path, /^event_photos\/event123\/[0-9]{13}-[0-9a-f-]{36}\.jpg$/);
    assert.equal(signed.publicUrl, `https://media.example.com/${signed.path}`);

    const uploadPath = new URL(signed.uploadUrl).pathname + new URL(signed.uploadUrl).search;
    response = await worker.fetch(request(uploadPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.byteLength) },
      body: new Uint8Array([0x3c, 0x73, 0x76, 0x67])
    }), env);
    assert.equal(response.status, 400);
    assert.equal(objects.size, 0);

    response = await worker.fetch(request(uploadPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.byteLength) },
      body: jpeg
    }), env);
    assert.equal(response.status, 201);
    assert.equal(objects.size, 1);

    response = await worker.fetch(request(uploadPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.byteLength) },
      body: jpeg
    }), env);
    assert.equal(response.status, 409);
  } finally {
    restore();
  }
});

test('R2 deletion requires the event owner Firebase token', async () => {
  const { env, objects } = makeEnv();
  const path = `event_photos/${EVENT_ID}/1766145600000-123e4567-e89b-42d3-a456-426614174000.jpg`;
  objects.set(path, { bytes: new Uint8Array([1]) });

  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  const restore = installFetchMock(jwk);
  try {
    let response = await worker.fetch(request('/delete-object', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: EVENT_ID, path })
    }), env);
    assert.equal(response.status, 401);
    assert.equal(objects.size, 1);

    const strangerToken = await makeFirebaseToken(keyPair.privateKey, 'stranger');
    response = await worker.fetch(request('/delete-object', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${strangerToken}`
      },
      body: JSON.stringify({ eventId: EVENT_ID, path })
    }), env);
    assert.equal(response.status, 403);
    assert.equal(objects.size, 1);

    const ownerToken = await makeFirebaseToken(keyPair.privateKey, OWNER_UID);
    response = await worker.fetch(request('/delete-object', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`
      },
      body: JSON.stringify({ eventId: EVENT_ID, path })
    }), env);
    assert.equal(response.status, 200);
    assert.equal(objects.size, 0);
  } finally {
    restore();
  }
});

test('closed or archived events cannot sign or complete R2 uploads', async () => {
  const { env, objects } = makeEnv();
  const eventState = { status: 'active' };
  const restore = installFetchMock(null, eventState);
  try {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
    const sign = () => worker.fetch(request('/sign-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: EVENT_ID,
        mediaType: 'photo',
        contentType: 'image/jpeg',
        sizeBytes: jpeg.byteLength
      })
    }), env);

    let response = await sign();
    assert.equal(response.status, 200);
    const signed = await response.json();
    const uploadPath = new URL(signed.uploadUrl).pathname + new URL(signed.uploadUrl).search;

    // Host closes the event after the token was issued.
    eventState.status = 'closed';
    response = await worker.fetch(request(uploadPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.byteLength) },
      body: jpeg
    }), env);
    assert.equal(response.status, 409);
    assert.equal(objects.size, 0);

    response = await sign();
    assert.equal(response.status, 409);

    eventState.status = 'archived';
    response = await sign();
    assert.equal(response.status, 409);
  } finally {
    restore();
  }
});

test('events of a suspended host cannot sign R2 uploads', async () => {
  const { env } = makeEnv();
  const restore = installFetchMock(null, { ownerSuspended: true });
  try {
    const response = await worker.fetch(request('/sign-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: EVENT_ID, mediaType: 'photo',
        contentType: 'image/jpeg', sizeBytes: 3
      })
    }), env);
    assert.equal(response.status, 409);
  } finally {
    restore();
  }
});
