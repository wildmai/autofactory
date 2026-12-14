/** Bound independent I/O and retain input order. Drain in-flight work before propagating an error. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!);
      } catch (err) {
        next = items.length;
        throw err;
      }
    }
  }
  const done = await Promise.allSettled(Array.from({ length: Math.min(items.length, limit) }, worker));
  for (const result of done) if (result.status === 'rejected') throw result.reason;
  return results;
}
