// Some input methods end composition just before the confirming keydown.
// In that case the browser can still identify the key with code 229.
export function ignoreShortcut(event) {
  if (event.defaultPrevented) return true;
  if (!event.isComposing && event.keyCode !== 229) return false;
  // Leave text editing to the IME. A button can get focus during composition,
  // and a native Enter or Space click must not run a command either.
  if (
    event.target?.tagName === 'BUTTON' &&
    (event.key === 'Enter' || event.key === ' ')
  )
    event.preventDefault();
  return true;
}
