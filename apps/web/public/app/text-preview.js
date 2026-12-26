// A preview can become part of a reply sent back as JSON. Keep the existing
// UTF-16 length budget without leaving a broken character at the boundary.
let segmenter;

export function textPreview(text, limit, suffix = '...') {
  if (text.length <= limit) return text;
  let end = limit;
  if (typeof Intl.Segmenter === 'function') {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    end = segmenter.segment(text).containing(limit).index;
  } else if (/[\uD800-\uDBFF]/.test(text[limit - 1])) {
    end--;
  }
  return text.slice(0, end) + suffix;
}
