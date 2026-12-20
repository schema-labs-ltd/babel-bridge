import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { connectionMethods } from '../public/app/connection.js';

test('the pairing page loads the pinned QR renderer from the app origin', () => {
  const root = new URL('../public/', import.meta.url);
  const html = readFileSync(new URL('index.html', root), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(
    (m) => m[1],
  );
  const renderer = 'vendor/qrcodejs-1.0.0/qrcode.min.js';
  assert.ok(scripts.includes(renderer));
  assert.ok(
    scripts.every(
      (src) =>
        new URL(src, 'https://app.example/').origin === 'https://app.example',
    ),
  );
  const bytes = readFileSync(new URL(renderer, root));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'c541ef06327885a8415bca8df6071e14189b4855336def4f36db54bde8484f36',
  );
});

test('neither the fallback nor the graphic tooltip exposes pairing text', (t) => {
  const container = {
    classList: { add() {}, remove() {} },
    replaceChildren() {},
    removeAttribute(key) {
      delete this[key];
    },
    textContent: '',
  };
  globalThis.document = { getElementById: () => container };
  t.after(() => delete globalThis.document);
  connectionMethods.showQRCode.call({}, 'private-pairing-data');
  assert.match(container.textContent, /Refresh the page/);
  assert.doesNotMatch(container.textContent, /private-pairing-data/);
  globalThis.QRCode = class {
    static CorrectLevel = { L: 1 };
    constructor(element, options) {
      element.title = options.text;
      element.rendered = true;
    }
  };
  t.after(() => delete globalThis.QRCode);
  connectionMethods.showQRCode.call({}, 'next-pairing-code');
  assert.ok(container.rendered);
  assert.equal(container.title, undefined);
});
