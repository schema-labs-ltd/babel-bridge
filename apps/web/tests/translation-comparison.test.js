import assert from 'node:assert/strict';
import test from 'node:test';
import { translationVersions } from '../public/app/translation-comparison.js';

const incoming = {
  isTranslated: true,
  content: { type: 'text', body: '  مرحبا\n<literal>  ' },
  translatedText: '  Hello\n<literal>  ',
  sourceLanguage: 'Arabic',
};

test('incoming and manually translated text keep their exact whitespace', () => {
  assert.deepEqual(translationVersions(incoming), [
    {
      label: 'Translation',
      text: incoming.translatedText,
      language: undefined,
    },
    {
      label: 'Original message',
      text: incoming.content.body,
      language: 'Arabic',
    },
  ]);
  assert.equal(
    translationVersions({ ...incoming, originalText: 'first choice' })[1].text,
    'first choice',
  );
  assert.equal(
    translationVersions({ ...incoming, content: { text: 'plain' } })[1].text,
    'plain',
  );
});

test('an outgoing message follows the displayed version, including a separate original follow-up', () => {
  const out = {
    is_translated: true,
    is_from_me: true,
    content: { type: 'text', body: 'Hola' },
    original_text: 'Hello',
    translated_text: 'Hola',
    source_language: 'Spanish',
  };
  const draft = { label: 'Original draft', text: 'Hello', language: undefined };
  const sent = { label: 'Sent translation', text: 'Hola', language: 'Spanish' };
  assert.deepEqual(translationVersions(out), [draft, sent]);
  for (const key of ['showTranslatedPrimary', 'show_translated_primary']) {
    assert.deepEqual(
      translationVersions({ ...out, content: { ...out.content, [key]: true } }),
      [sent, draft],
    );
  }
  for (const deliveryStatus of ['sending', 'uncertain']) {
    assert.equal(
      translationVersions({ ...out, deliveryStatus })[1].label,
      'Translation',
    );
  }
  assert.equal(
    translationVersions({ ...out, original_text: null })[0].text,
    undefined,
  );
});

test('media offers only available caption and transcript text', () => {
  const image = {
    ...incoming,
    content: {
      type: 'image',
      caption: 'تفاحة',
      body: 'wrong',
      media_data: 'private',
    },
  };
  assert.deepEqual(translationVersions(image), [
    {
      label: 'Translated caption',
      text: incoming.translatedText,
      language: undefined,
    },
    { label: 'Original caption', text: 'تفاحة', language: 'Arabic' },
  ]);
  const note = {
    ...incoming,
    content: { type: 'audio', media_data: 'private' },
    original_text: 'مرحبا',
  };
  assert.deepEqual(
    translationVersions(note).map((v) => v.label),
    ['Translated transcript', 'Original transcript'],
  );
  assert.equal(
    translationVersions({ ...note, original_text: null })[1].text,
    undefined,
  );
  assert.equal(
    translationVersions({ ...incoming, translatedText: ' \n' })[0].text,
    undefined,
  );
});

test('untranslated, deleted, revoked and non-message rows never offer a comparison', () => {
  for (const type of [
    'revoked',
    'deleted',
    'protocol',
    'reaction',
    'Revoked',
  ]) {
    assert.equal(
      translationVersions({
        ...incoming,
        content: { type },
        originalText: 'sensitive',
      }),
      null,
    );
  }
  assert.equal(translationVersions({ ...incoming, isTranslated: false }), null);
  assert.equal(
    translationVersions({
      isTranslated: true,
      translated_text: '  ',
      content: { caption: '\n' },
    }),
    null,
  );
  assert.equal(translationVersions(null), null);
});
