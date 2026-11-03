/** Upper-cases the first character of `text`; an empty string stays empty. */
export function capitalizeFirst(text) {
  if (!text) return '';
  return text[0].toUpperCase() + text.slice(1);
}

/** Cuts `text` to at most `max` characters and adds an ellipsis when it was longer. */
export function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}
