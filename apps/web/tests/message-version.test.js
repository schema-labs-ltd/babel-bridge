import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keepCached,
  replySource,
  replyChange,
} from '../public/app/message-version.js';
import { mergeMessageUpdate } from '../public/send-recovery.js';

const old = {
  id: 'a',
  contactId: 'one',
  timestamp: 123,
  content: { type: 'text', body: 'draft' },
};
const edited = {
  ...old,
  content: { ...old.content, body: 'revision', edited_at_ms: 20 },
};
const revoked = { ...old, content: { type: 'revoked' } };

test('deleting an edited message wins without an edit clock, even after a history replay', () => {
  const next = mergeMessageUpdate([edited], revoked);
  assert.deepEqual(next, [revoked]);
  assert.deepEqual(mergeMessageUpdate(next, edited), [revoked]);
  assert.equal(keepCached(revoked, old), true);
  assert.equal(
    replyChange(replySource(edited), revoked),
    'Message unavailable',
  );
});

test('quote revisions ignore another chat, stale edits, translations, reactions and delivery updates', () => {
  const source = replySource(edited);
  for (const row of [
    old,
    { ...revoked, contactId: 'two' },
    { ...revoked, id: 'b' },
    {
      ...edited,
      translatedText: 'translated',
      reactionStates: {},
      deliveryStatus: 'read',
    },
  ])
    assert.equal(replyChange(source, row), undefined);
  assert.equal(
    replyChange(source, {
      ...edited,
      content: { ...edited.content, edited_at_ms: 21 },
    }),
    'Message edited',
  );
});

test('edits outside the visible excerpt and replacements of a photo invalidate its quote', () => {
  const row = {
    ...old,
    content: {
      type: 'image',
      caption: 'z'.repeat(150),
      media_data: 'original',
    },
  };
  const source = replySource(row);
  const change = (extra) =>
    replyChange(source, { ...row, content: { ...row.content, ...extra } });
  assert.equal(
    change({ caption: row.content.caption + '!' }),
    'Message edited',
  );
  assert.equal(change({ media_data: 'other' }), 'Message edited');
  assert.equal(change({ media_data: undefined }), undefined);
});
