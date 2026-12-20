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
    if (previous) previous.limit = input.scrollHeight - input.clientHeight;
  });

  function position(scroll) {
    const before = previous;
    previous = layout(input);
    if (!before || !previous.limit || document.activeElement !== input) {
      input.scrollTop = scroll;
    } else if (input.selectionStart === input.value.length) {
      input.scrollTop = scroll >= before.limit - 1 ? previous.limit : scroll;
    } else {
      input.scrollTop = selectionScroll(input, scroll, before, previous);
    }
  }

  new ResizeObserver(() => {
    const width = input.offsetWidth;
    if (!width) {
      previous = null;
      return;
    }
    // Capture each layout before a second resize (such as the keyboard
    // appearing after a rotation) can change the scroll limits again.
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
