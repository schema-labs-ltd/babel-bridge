import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureReading,
  movedUp,
  updateReading,
} from '../public/app/conversation-scroll.js';

test('paging requires upward travel in the same scrollable layout', (t) => {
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
