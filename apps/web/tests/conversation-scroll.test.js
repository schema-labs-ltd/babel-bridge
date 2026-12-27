import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureReading,
  movedUp,
  rememberReading,
  updateReading,
} from '../public/app/conversation-scroll.js';

function withoutJumpButton(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { getElementById: () => null },
  });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, 'document', previous)
      : delete globalThis.document,
  );
}

test('paging requires upward travel in the same scrollable layout', (t) => {
  withoutJumpButton(t);
  const app = { currentContactId: 'one', chatVisit: Symbol() };
  const list = { clientHeight: 600, scrollHeight: 600, scrollTop: 0 };
  captureReading(app, list);
  function scroll(top, expected) {
    list.scrollTop = top;
    assert.equal(movedUp(app, list), expected);
    updateReading(app, list);
  }

  // Late events, overscroll and the touchstart nudge on a short page.
  scroll(0, false);
  scroll(1, false);
  scroll(-12, false);

  list.scrollHeight = 1500;
  scroll(900, false);
  scroll(100, true);
  scroll(100, false);
  scroll(0, true);
  scroll(1, false);
  scroll(0, false);

  // Programmatic placement, a delayed event and a change of visible area.
  list.scrollTop = 120;
  updateReading(app, list);
  scroll(120, false);
  list.clientHeight = 1450;
  scroll(50, false);
  scroll(42, true);
  app.chatVisit = Symbol();
  assert.equal(movedUp(app, { ...list, scrollTop: 1 }), false);
  captureReading(app, list);
  updateReading(app, list);
  app.topics = { selectedId: 'topic' };
  assert.equal(movedUp(app, { ...list, scrollTop: 1 }), false);
});

test('a dialog returns to the same visible row only within the captured view', (t) => {
  withoutJumpButton(t);
  const app = { currentContactId: 'one', chatVisit: Symbol() };
  const list = {
    clientHeight: 370,
    scrollHeight: 481,
    scrollTop: 47,
    getBoundingClientRect: () => ({ top: 0, bottom: 370 }),
    querySelectorAll: () => [row],
  };
  let start = 76;
  const row = {
    dataset: { messageId: 'first' },
    getBoundingClientRect: () => ({
      top: start - list.scrollTop,
      bottom: start + 90 - list.scrollTop,
    }),
  };
  captureReading(app, list);
  const resume = rememberReading(app, list);
  list.scrollTop += 10;
  start += 4;
  resume();
  assert.equal(list.scrollTop, 51);
  assert.equal(row.getBoundingClientRect().top, 29);

  const stale = rememberReading(app, list);
  app.messageSearchQuery = 'changed';
  list.scrollTop = 11;
  stale();
  assert.equal(list.scrollTop, 11);
  captureReading(app, list);
  app.messageSearchQuery = undefined;
  captureReading(app, list);
  stale();
  assert.equal(list.scrollTop, 11);

  list.scrollTop = list.scrollHeight - list.clientHeight;
  assert.equal(rememberReading(app, list), undefined);
});
