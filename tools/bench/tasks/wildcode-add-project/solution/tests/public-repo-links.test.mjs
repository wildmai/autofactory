// Guards GH #104: site pages may link only to public 189-sketch repos.
// The 189-sketch/wildcode repo is not public, so no page may link to it, and the
// project pages may name only the allowlisted public repos below.
// Run with: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname);
const siteDir = path.resolve(here, '..', 'site');

const PRIVATE_REPO = 'github.com/189-sketch/wildcode';
const PUBLIC_REPOS = ['fun-bench', 'software-factory', 'screen-highlighter', 'autofactory'];
const PROJECT_PAGES = ['index.html', 'projects.html'];

const htmlFiles = readdirSync(siteDir).filter((n) => n.endsWith('.html')).sort();
const read = (name) => readFileSync(path.join(siteDir, name), 'utf8');

function decodeEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x2f;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&amp;/g, '&');
}

// Every href attribute value in the page, whatever element carries it.
function hrefs(source) {
  return [...source.matchAll(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map((m) =>
    decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim(),
  );
}

// Repo name of a https://github.com/189-sketch/<name>... link, or null for other links
// (including the bare profile URL and ?tab=repositories).
function repoName(href) {
  const m = /^(?:https?:)?\/\/(?:www\.)?github\.com\/189-sketch\/([^/?#]+)/i.exec(href);
  return m ? m[1] : null;
}

test('the site has the HTML pages this guard scans', () => {
  for (const page of PROJECT_PAGES) assert.ok(htmlFiles.includes(page), `site/${page} is missing`);
});

for (const name of htmlFiles) {
  test(`site/${name}: no href links to the non-public ${PRIVATE_REPO} repo`, () => {
    const bad = hrefs(read(name)).filter((h) => h.toLowerCase().includes(PRIVATE_REPO));
    assert.deepEqual(bad, [], `site/${name} links to ${PRIVATE_REPO}: ${bad.join(', ')}`);
  });
}

for (const name of PROJECT_PAGES) {
  test(`site/${name}: every 189-sketch repo link names an allowlisted public repo`, () => {
    const repos = hrefs(read(name)).map(repoName).filter(Boolean);
    assert.ok(repos.length > 0, `site/${name} has no 189-sketch repo links to check`);
    const bad = repos.filter((r) => !PUBLIC_REPOS.includes(r));
    assert.deepEqual(bad, [], `site/${name} links to repos outside the allowlist ${PUBLIC_REPOS.join(', ')}`);
  });
}
