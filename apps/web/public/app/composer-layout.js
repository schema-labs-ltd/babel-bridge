// Remember dimensions only. The keyboard can shrink a field without changing
// its width, and a scroll event may still be queued when the field rewraps.
function textWidth(input, style = getComputedStyle(input)) {
  return (
    input.clientWidth -
    parseFloat(style.paddingLeft) -
    parseFloat(style.paddingRight)
  );
}

function layout(input) {
  const style = getComputedStyle(input);
  return {
    width: input.offsetWidth,
    clientWidth: input.clientWidth,
    height: input.clientHeight,
    limit: input.scrollHeight - input.clientHeight,
    textWidth: textWidth(input, style),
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
    // Typing can also add a scrollbar before the next resize callback.
    if (previous?.clientWidth !== input.clientWidth)
      previous = input.offsetWidth ? layout(input) : null;
    if (previous) {
      previous.height = input.clientHeight;
      previous.limit = input.scrollHeight - previous.height;
      previous.scroll = input.scrollTop;
    }
  });

  let resizedAt = 0;
  window.addEventListener('resize', (event) => {
    resizedAt = event.timeStamp;
  });

  function rememberScroll(event) {
    if (!previous) return;
    // A scroll away from the end queued before resize may arrive after
    // it. Only trust that offset if the new field hasn't clamped it.
    if (
      (event.type === 'scroll' &&
        event.timeStamp < resizedAt &&
        input.selectionStart === input.value.length &&
        input.scrollHeight - input.clientHeight >= previous.limit) ||
      (previous.width === input.offsetWidth &&
        previous.height === input.clientHeight &&
        previous.textWidth === textWidth(input))
    )
      previous.scroll = input.scrollTop;
  }
  input.addEventListener('scroll', rememberScroll);
  input.addEventListener('select', rememberScroll);

  function position(scroll) {
    const before = previous;
    previous = layout(input);
    // WebKit can move the offset as text rewraps, even if the draft
    // gets taller. Only height changes retain the live scroll position.
    const rewrap =
      !before ||
      previous.width !== before.width ||
      previous.textWidth !== before.textWidth;
    if (before && rewrap) scroll = before.scroll;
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
    return rewrap;
  }

  new ResizeObserver(() => {
    const width = input.offsetWidth;
    if (!width) {
      previous = null;
      return;
    }
    const rewrap = position(input.scrollTop);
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
