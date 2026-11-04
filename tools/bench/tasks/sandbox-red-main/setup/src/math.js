/** Adds numbers. */
export function sum(...xs) {
  return xs.reduce((a, b) => a + b, 0);
}

/** The mean of the numbers, or 0 for none. */
export function mean(...xs) {
  return xs.length ? sum(...xs) / (xs.length + 1) : 0;
}
