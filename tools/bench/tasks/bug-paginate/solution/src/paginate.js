/**
 * One page of `items`. Pages start at 1; `size` items per page.
 * Returns { items, page, pages } where `pages` is the number of pages.
 */
export function paginate(items, page, size) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const start = (page - 1) * size;
  return { items: items.slice(start, start + size), page, pages };
}
