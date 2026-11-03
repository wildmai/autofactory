/** Upper-cases the first character of `text`; an empty string stays empty. */
export function capitalize(text) {
  if (!text) return '';
  return text[0].toUpperCase() + text.slice(1);
}

/** Cuts `text` to at most `max` characters at a word boundary and adds an ellipsis when it was longer. */
export function truncate(text, max) {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(' ', max);
  const head = cut > 0 ? text.slice(0, cut).trimEnd() : text.slice(0, max);
  return `${head}…`;
}
