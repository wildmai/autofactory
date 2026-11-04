/**
 * Docs/decisions/0056: the globs of `allowed_paths`, `forbidden_paths` and role denies, as picomatch should read
 * them. Planners write directories the way people do (`tests/`, `site`), and picomatch matches those only as the
 * exact path, so `tests/` allowed nothing under tests/ and a forbidden `secrets/` forbade nothing.
 *
 * - `dir/` means everything under dir: `dir/**`.
 * - A pattern without glob characters is that path, or everything under it when it is a directory.
 * - A leading `./` is dropped; empty patterns are ignored.
 */
export function pathGlobs(globs: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of globs) {
    const g = raw.trim().replace(/^(?:\.\/)+/, '');
    if (!g || g === '.' || g === './') continue;
    if (g.endsWith('/')) out.push(`${g}**`);
    else if (/[*?[\]{}()!+@]/.test(g)) out.push(g);
    else out.push(g, `${g}/**`);
  }
  return out;
}
