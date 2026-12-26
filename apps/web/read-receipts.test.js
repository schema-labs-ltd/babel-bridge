import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ViewedMessageTracker,
  canSendReadReceipt,
  isMessageVisible,
  visibleIncoming,
} from './public/read-receipts.js';
const incoming = (id, chat = 'family@g.us') => ({
  id,
  contactId: chat,
  isFromMe: false,
  content: { type: 'text' },
});

test('read receipts require continuous visible dwell and an active app', async () => {
  const sent = [];
  const tracker = new ViewedMessageTracker({
    send: async (chat, ids) => sent.push([chat, ids]),
  });
  tracker.sample([incoming('one')], { active: true, now: 0 });
  tracker.sample([incoming('one')], { active: false, now: 800 });
  await tracker.flush();
  assert.deepEqual(sent, []);
  tracker.sample([incoming('one')], { active: true, now: 1000 });
  tracker.sample([], { active: true, now: 1300 });
  tracker.sample([incoming('one')], { active: true, now: 2000 });
  tracker.sample([incoming('one')], { active: true, now: 2699 });
  await tracker.flush();
  assert.deepEqual(sent, []);
  tracker.sample([incoming('one')], { active: true, now: 2700 });
  await tracker.flush();
  assert.deepEqual(sent, [['family@g.us', ['one']]]);
  tracker.sample([incoming('one')], { active: true, now: 5000 });
  await tracker.flush();
  assert.equal(sent.length, 1);
});

test('visible messages are batched by chat; failed requests survive restart without adding unseen messages', async () => {
  let saved;
  const tracker = new ViewedMessageTracker({
    send: async () => {
      throw new Error('offline');
    },
    save: (value) => {
      saved = value;
    },
  });
  const messages = [
    incoming('one'),
    incoming('two'),
    incoming('three', 'other@s.whatsapp.net'),
  ];
  tracker.sample(messages, { active: true, now: 0 });
  tracker.sample(messages, { active: true, now: 1000 });
  await assert.rejects(tracker.flush());
  const sent = [];
  const restarted = new ViewedMessageTracker({
    pending: saved,
    send: async (chat, ids) => sent.push([chat, ids]),
  });
  restarted.sample([incoming('unseen')], { active: false, now: 10000 });
  await restarted.flush();
  assert.deepEqual(sent, [
    ['family@g.us', ['one', 'two']],
    ['other@s.whatsapp.net', ['three']],
  ]);
});

test('outgoing, deleted and reaction events cannot create receipts', () => {
  assert.equal(
    canSendReadReceipt({ ...incoming('own'), isFromMe: true }),
    false,
  );
  for (const type of ['reaction', 'revoked', 'protocol', 'unknown'])
    assert.equal(
      canSendReadReceipt({ ...incoming(type), content: { type } }),
      false,
    );
  assert.equal(
    canSendReadReceipt(incoming('status', 'status@broadcast')),
    false,
  );
});

test('visibility clips to the message viewport and allows long messages without counting offscreen rows', () => {
  const view = { top: 100, bottom: 500, left: 0, right: 400 };
  const rect = (top, bottom) => ({
    top,
    bottom,
    left: 20,
    right: 300,
    width: 280,
    height: bottom - top,
  });
  assert.equal(isMessageVisible(rect(20, 80), view), false);
  assert.equal(isMessageVisible(rect(480, 600), view), false);
  assert.equal(isMessageVisible(rect(150, 230), view), true);
  assert.equal(isMessageVisible(rect(150, 1000), view), true);
});

test('interruptions between samples restart partial views without pausing delivery', async () => {
  const sent = [];
  const tracker = new ViewedMessageTracker({
    send: async (chat, ids) => sent.push([chat, ids]),
  });
  const first = incoming('earned');
  const next = incoming('partial');
  tracker.sample([first], { active: true, now: 0 });
  tracker.sample([first, next], { active: true, now: 700 });
  tracker.sample([first, next], { active: true, now: 1300 });
  tracker.interrupt();
  tracker.sample([first, next], { active: true, now: 40000 });
  tracker.sample([first, next], { active: true, now: 40699 });
  await tracker.flush();
  assert.deepEqual(sent, [['family@g.us', ['earned']]]);
  tracker.sample([first, next], { active: true, now: 40700 });
  await tracker.flush();
  assert.deepEqual(sent, [
    ['family@g.us', ['earned']],
    ['family@g.us', ['partial']],
  ]);
});

test('locking a chat resets dwell time and preserves earned receipts', async () => {
  const sent = [];
  const tracker = new ViewedMessageTracker({
    pending: { earlier: ['queued'] },
    send: async (chat, ids) => sent.push([chat, ids]),
  });
  const message = incoming('partial');
  tracker.sample([message], { active: true, now: 0 });
  tracker.sample([message], { active: true, now: 600 });
  tracker.setPaused(true);
  tracker.sample([message, incoming('hidden')], { active: true, now: 1000 });
  tracker.sample([message, incoming('hidden')], { active: true, now: 2200 });
  await tracker.flush();
  assert.deepEqual(sent, []);
  tracker.setPaused(false);
  tracker.sample([message], { active: true, now: 3000 });
  tracker.sample([message], { active: true, now: 3699 });
  await tracker.flush();
  assert.deepEqual(sent, [['earlier', ['queued']]]);
  tracker.sample([message], { active: true, now: 3700 });
  await tracker.flush();
  await tracker.flush();
  assert.deepEqual(sent, [
    ['earlier', ['queued']],
    ['family@g.us', ['partial']],
  ]);
});

test('locking mid-flush pauses the next chat without replaying the first', async () => {
  const sent = [];
  const tracker = new ViewedMessageTracker({
    pending: { first: ['a'], second: ['b'] },
    send: async (chat) => {
      sent.push(chat);
      if (chat === 'first') tracker.setPaused(true);
    },
  });
  await tracker.flush();
  assert.deepEqual(sent, ['first']);
  tracker.setPaused(false);
  await tracker.flush();
  assert.deepEqual(sent, ['first', 'second']);
});

function receiptRow(id, top, height, left = 0, width = 200) {
  return {
    dataset: { messageId: id },
    getBoundingClientRect() {
      return {
        top,
        bottom: top + height,
        left,
        right: left + width,
        height,
        width,
      };
    },
  };
}

test('viewport selection matches a full scan with mixed row heights and clipped edges', () => {
  const rows = [],
    messages = [];
  let y = -72;
  for (let i = 0; i < 180; i++) {
    const height = [40, 121, 50.5, 380, 98][i % 5];
    const msg = incoming('sample-' + i);
    if (i % 4 === 1) msg.isFromMe = true;
    messages.push(msg);
    if (!msg.isFromMe) rows.push(receiptRow(msg.id, y, height, (i % 3) * 44));
    // Outgoing rows and date separators take space but never get sampled.
    y += height + 8 + (i % 16 === 0 ? 42 : 0);
  }
  for (const height of [44, 290.5, 780]) {
    for (let step = -1; step <= 100; step++) {
      const top = (step * y) / 100;
      const viewport = {
        top,
        bottom: top + height,
        left: 37,
        right: step % 2 ? 137 : 305,
      };
      const expected = rows
        .filter((row) =>
          isMessageVisible(row.getBoundingClientRect(), viewport),
        )
        .map((row) => messages.find((m) => m.id === row.dataset.messageId));
      assert.deepEqual(
        visibleIncoming(rows, viewport, messages, 'family@g.us'),
        expected,
      );
    }
  }
});

test('viewport lookup rechecks offsets, current messages, contact and DOM positions', () => {
  const viewport = { top: 0, bottom: 120, left: 0, right: 300 };
  const rows = [receiptRow('a', -30, 60), receiptRow('b', 40, 120)];
  const messages = [incoming('a'), incoming('b')];
  const sample = () => visibleIncoming(rows, viewport, messages, 'family@g.us');
  assert.deepEqual(sample(), messages);
  const replacement = { ...incoming('b'), content: { type: 'revoked' } };
  messages[1] = replacement;
  assert.equal(sample()[1], replacement);
  const earlier = incoming('earlier');
  messages.unshift(earlier);
  rows.unshift(receiptRow(earlier.id, -110, 60));
  assert.deepEqual(sample(), messages.slice(1));
  messages.splice(1, 1);
  assert.deepEqual(sample(), [replacement]);
  messages.push(incoming('c'));
  rows.push(receiptRow('c', 172, 80));
  rows[2].getBoundingClientRect = receiptRow(
    'b',
    -200,
    120,
  ).getBoundingClientRect;
  rows[3].getBoundingClientRect = receiptRow(
    'c',
    -35,
    80,
  ).getBoundingClientRect;
  assert.deepEqual(sample(), [messages[2]]);
  assert.deepEqual(visibleIncoming(rows, viewport, messages, 'other'), []);
  messages[2] = incoming('c', 'other');
  assert.deepEqual(sample(), []);
  assert.deepEqual(visibleIncoming(rows, viewport, messages, 'other'), [
    messages[2],
  ]);
  assert.deepEqual(visibleIncoming(rows, viewport, undefined, 'other'), []);
  assert.deepEqual(visibleIncoming([], viewport, messages, 'other'), []);
});

test('a hidden row does not hide visible neighbours or earn its own receipt', () => {
  const rows = [
    receiptRow('left', -5, 55),
    receiptRow('hidden', 0, 0),
    receiptRow('right', 57, 66),
  ];
  const messages = rows.map((r) => incoming(r.dataset.messageId));
  const viewport = { top: 2, bottom: 125, left: 0, right: 260 };
  assert.deepEqual(visibleIncoming(rows, viewport, messages, 'family@g.us'), [
    messages[0],
    messages[2],
  ]);
  assert.deepEqual(
    visibleIncoming(rows, { ...viewport, bottom: 0 }, messages, 'family@g.us'),
    [],
  );
  assert.deepEqual(
    visibleIncoming(rows, { ...viewport, right: 0 }, messages, 'family@g.us'),
    [],
  );
});

test('a long stationary chat needs logarithmic geometry checks and no repeated array search', () => {
  let probes = 0,
    searches = 0;
  const rows = Array.from({ length: 10000 }, (_, i) => {
    const row = receiptRow(String(i), i * 100, 94);
    const measure = row.getBoundingClientRect;
    row.getBoundingClientRect = () => {
      probes++;
      return measure();
    };
    return row;
  });
  const messages = rows.map((row) => incoming(row.dataset.messageId));
  messages.findIndex = function (predicate) {
    searches++;
    return Array.prototype.findIndex.call(this, predicate);
  };
  const viewport = { top: 978030, bottom: 978690, left: 0, right: 300 };
  for (let i = 0; i < 3; i++) {
    if (i === 1) {
      // No layout box at the first midpoint, as with a display:none row.
      rows[5000].getBoundingClientRect = () => {
        probes++;
        return { top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 };
      };
    }
    probes = 0;
    assert.deepEqual(
      visibleIncoming(rows, viewport, messages, 'family@g.us'),
      messages.slice(9780, 9787),
    );
    assert.ok(probes <= 23);
    assert.equal(searches, 7);
  }
});
