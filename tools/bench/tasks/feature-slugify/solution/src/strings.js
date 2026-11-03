/** Upper-cases the first character of `text`; an empty string stays empty. */
export function capitalize(text) {
  if (!text) return '';
  return text[0].toUpperCase() + text.slice(1);
}

/** Cuts `text` to at most `max` characters and adds an ellipsis when it was longer. */
export function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/** A URL slug: lower case, accents removed, other characters collapsed to single hyphens. */
export function slugify(text) {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
