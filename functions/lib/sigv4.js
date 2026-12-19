'use strict';

const crypto = require('node:crypto');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmac(key, input) {
  return crypto.createHmac('sha256', key).update(input, 'utf8').digest();
}

/**
 * Builds a signed S3 DELETE request for Cloudflare R2 (SigV4, region
 * "auto", service "s3"). Pure and deterministic given `date`, so tests can
 * pin the signature without network or credentials.
 */
function signR2DeleteRequest({
  accountId,
  bucket,
  key,
  accessKeyId,
  secretAccessKey,
  date = new Date(),
  region = 'auto',
}) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  const canonicalUri = `/${encodeURIComponent(bucket)}/${encodedKey}`;
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex('');

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'DELETE',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    url: `https://${host}${canonicalUri}`,
    method: 'DELETE',
    headers: {
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    },
  };
}

function r2ConfigFromEnv(env = {}) {
  const config = {
    accountId: env.R2_ACCOUNT_ID || '',
    accessKeyId: env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: env.R2_SECRET_ACCESS_KEY || '',
    bucket: env.R2_BUCKET || '',
  };
  const configured = Object.values(config).every(
    (value) => typeof value === 'string' && value.length > 0
  );
  return configured ? config : null;
}

module.exports = { signR2DeleteRequest, r2ConfigFromEnv };
