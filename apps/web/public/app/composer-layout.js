// Remember dimensions only. The keyboard can shrink a field without changing
// its width, and a scroll event may still be queued when the field rewraps.
function layout(input) {
  const style = getComputedStyle(input);
  return {
    width: input.offsetWidth,
    height: input.clientHeight,
    limit: input.scrollHeight - input.clientHeight,
    textWidth:
      input.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight),
    top: parseFloat(style.paddingTop),
    // Native caret scrolling can leave the bottom padding and the space
    // below the glyphs outside the field even when the last line is visible.
    caretInset:
      parseFloat(style.paddingBottom) +
      Math.ceil(
        (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2,
      ),
    font: style.font || style.fontSize + ' ' + style.fontFamily,
    lineHeight: style.lineHeight,
  };
}

// A textarea doesn't expose line rectangles. Measure the selected text in
// both layouts only when the user is editing within a scrollable draft.
function selectionScroll(input, scroll, before, after) {
  const measure = document.createElement('div');
  measure.setAttribute('aria-hidden', 'true');
  measure.style.cssText =
    'position:fixed;top:0;left:0;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;';
  measure.textContent = input.value;
  const range = document.createRange();
  range.setStart(measure.firstChild, input.selectionStart);
  range.setEnd(measure.firstChild, input.selectionEnd);
  function bounds(size) {
    measure.style.width = size.textWidth + 'px';
    measure.style.font = size.font;
    measure.style.lineHeight = size.lineHeight;
    const rect = range.getBoundingClientRect();
    return { top: rect.top + size.top, bottom: rect.bottom + size.top };
  }
  document.body.append(measure);
  try {
    const old = bounds(before);
    if (old.bottom <= scroll || old.top >= scroll + before.height)
      return scroll;
    const { top, bottom } = bounds(after);
    if (top >= scroll && bottom <= scroll + after.height) return scroll;
    if (bottom - top > after.height) {
      return input.selectionDirection === 'backward'
        ? top
        : bottom - after.height;
    }
    return (top + bottom - after.height) / 2;
  } finally {
    measure.remove();
  }
}

export function observeComposer(app, input) {
  let previous;
  input.addEventListener('input', () => {
    // Typing can resize the field before the first observer callback.
    if (!previous && input.offsetWidth) previous = layout(input);
    if (previous) {
      previous.height = input.clientHeight;
      previous.limit = input.scrollHeight - previous.height;
      previous.scroll = input.scrollTop;
    }
  });

  function rememberScroll() {
    // Ignore clamping events from a layout we haven't measured yet.
    if (
      previous?.width === input.offsetWidth &&
      previous.height === input.clientHeight
    )
      previous.scroll = input.scrollTop;
  }
  input.addEventListener('scroll', rememberScroll);
  input.addEventListener('select', rememberScroll);

  function position(scroll) {
    const before = previous;
    previous = layout(input);
    // A smaller font or different padding can shorten even a narrower
    // draft. Browsers may move the offset before notifying us, so use
    // the last measured offset if the scroll range actually contracted.
    if (
      before &&
      previous.width !== before.width &&
      previous.limit < before.limit
    )
      scroll = before.scroll;
    if (!before || !previous.limit || document.activeElement !== input) {
      input.scrollTop = scroll;
    } else if (input.selectionStart === input.value.length) {
      input.scrollTop =
        scroll >= before.limit - before.caretInset - 1
          ? previous.limit
          : scroll;
    } else {
      input.scrollTop = selectionScroll(input, scroll, before, previous);
    }
    previous.scroll = input.scrollTop;
  }

  new ResizeObserver(() => {
    const width = input.offsetWidth;
    if (!width) {
      previous = null;
      return;
    }
    const rewrap = previous?.width !== width;
    position(input.scrollTop);
    if (!rewrap) return;

    // Defer height writes outside ResizeObserver to avoid a feedback loop.
    const visit = app.chatVisit;
    requestAnimationFrame(() => {
      if (input.offsetWidth !== width || visit !== app.chatVisit) return;
      const scroll = input.scrollTop;
      app.autoResizeTextarea(input);
      position(scroll);
    });
  }).observe(input);
}
