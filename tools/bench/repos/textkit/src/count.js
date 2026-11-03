/** Number of words in `text`: runs of non-whitespace characters. */
export function countWords(text) {
  const words = text.trim().split(/\s+/);
  return words[0] === '' ? 0 : words.length;
}
