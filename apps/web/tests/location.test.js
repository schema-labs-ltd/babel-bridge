import test from 'node:test';
import assert from 'node:assert/strict';
import { messageContentMethods } from '../public/app/message-content.js';
import { formattingMethods } from '../public/app/formatting.js';

function render(details) {
  const app = {
    ...messageContentMethods,
    extractUrls: formattingMethods.extractUrls,
    escapeHtml: (text) =>
      text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
  };
  const html = app.renderContent({ content: { type: 'location', ...details } });
  assert.doesNotMatch(
    html,
    /<(?:img|iframe|object|embed)\b|\bsrc=|data-urls|staticmap/i,
  );
  return html;
}

test('locations include precise map targets at zero and the coordinate limits', () => {
  for (const [latitude, longitude] of [
    [0, 0],
    [0, -0.124612345],
    [51.50079998, 0],
    [90, 180],
    [-90, -180],
  ]) {
    const html = render({ latitude, longitude });
    assert.ok(
      html.includes(
        `href="https://www.google.com/maps?q=${latitude},${longitude}"`,
      ),
    );
    assert.ok(html.includes(`${latitude.toFixed(6)}, ${longitude.toFixed(6)}`));
    assert.match(html, /Open in Google Maps/);
    assert.match(html, /Shared location/);
  }
});

test('invalid or partial coordinates leave only the available place details', () => {
  for (const field of ['latitude', 'longitude']) {
    const limit = field === 'latitude' ? 90 : 180;
    for (const value of [
      undefined,
      null,
      false,
      true,
      '',
      '12',
      [3],
      {},
      NaN,
      Infinity,
      -Infinity,
      limit + 0.0000001,
      -limit - 0.0000001,
    ]) {
      const html = render({
        latitude: 1,
        longitude: 2,
        [field]: value,
        name: ' Museum ',
        address: ' The Pier ',
      });
      assert.match(html, />Museum</);
      assert.match(html, />The Pier</);
      assert.doesNotMatch(html, /<a\b|https?:|location-coords|Google Maps/);
    }
  }
  assert.match(render({ name: {}, address: 45 }), /Shared location/);
});

test('place details are escaped, trimmed and shown only once', () => {
  for (const name of [undefined, '  ', '  Café & Pier  ']) {
    const html = render({
      name,
      address: ' Café & Pier ',
      latitude: 1,
      longitude: 2,
    });
    assert.equal(html.split('>Café &amp; Pier<').length, 2);
  }
  const html = render({ name: '<Details>', address: '<Street> & Park' });
  assert.match(html, /&lt;Details&gt;/);
  assert.match(html, /&lt;Street&gt; &amp; Park/);
});
