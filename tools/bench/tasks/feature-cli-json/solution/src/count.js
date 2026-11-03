/** Number of words in `text`: runs of non-whitespace characters. */
export function countWords(text) {
  const words = text.trim().split(/\s+/);
  return words[0] === '' ? 0 : words.length;
}

/** Number of lines; a trailing newline does not start a new line. */
export function countLines(text) {
  if (text === '') return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

/** Number of characters (code points). */
export function countChars(text) {
  return [...text].length;
}
