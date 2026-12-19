import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMediaFileName,
  escapeHtml,
  isValidSlug,
  normalizeSlug,
  safeMediaUrl,
  sanitizeUploaderName
} from '../js/security.js';

test('escapeHtml neutralizes markup and quotes', () => {
  assert.equal(
    escapeHtml('<img src=x onerror="alert(1)">\''),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;'
  );
});

test('safeMediaUrl only accepts HTTPS raster/video files', () => {
  assert.equal(
    safeMediaUrl('https://media.example.com/event_photos/e/photo.jpg?token=abc'),
    'https://media.example.com/event_photos/e/photo.jpg?token=abc'
  );
  for (const url of [
    'javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'http://media.example.com/photo.jpg',
    'https://media.example.com/photo.svg',
    'https://user:pass@media.example.com/photo.jpg',
    'https://127.0.0.1/photo.jpg',
    'https://192.168.1.10/photo.jpg',
    'not a url'
  ]) {
    assert.equal(safeMediaUrl(url), '', url);
  }
});

test('slug normalization and validation reject reserved routes', () => {
  assert.equal(normalizeSlug(' Boda de Ana & Carlos '), 'boda-de-ana-carlos');
  assert.equal(isValidSlug('ana-y-carlos'), true);
  assert.equal(isValidSlug('admin'), false);
  assert.equal(isValidSlug('-ana'), false);
  assert.equal(isValidSlug('ana--carlos'), false);
  assert.equal(isValidSlug('ab'), false);
});

test('uploader names are bounded and control characters removed', () => {
  assert.equal(sanitizeUploaderName('  Ana\n<script>  '), 'Ana <script>');
  assert.equal(sanitizeUploaderName('x'.repeat(100)).length, 60);
  assert.equal(sanitizeUploaderName(''), 'Anónimo');
});

test('media filenames use timestamp plus UUID and reject SVG', () => {
  const uuid = '123e4567-e89b-42d3-a456-426614174000';
  assert.equal(
    buildMediaFileName('jpg', 1766145600000, uuid),
    `1766145600000-${uuid}.jpg`
  );
  assert.throws(() => buildMediaFileName('svg', 1766145600000, uuid));
  assert.throws(() => buildMediaFileName('jpg', 1766145600000, 'predictable'));
});
