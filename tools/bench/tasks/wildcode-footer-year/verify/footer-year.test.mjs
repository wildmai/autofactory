import assert from 'node:assert/strict';
import { test } from 'node:test';
import { footer, page, textOf } from './html.mjs';

for (const name of ['index.html', 'projects.html', '404.html']) {
  test(`${name}: the footer copyright line carries the year`, () => {
    const lines = [...footer(page(name)).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => textOf(m[1]));
    assert.ok(lines.includes('© 2026 野码AI · 我写的代码，我拍的视频。'), `footer lines: ${JSON.stringify(lines)}`);
    assert.ok(!lines.includes('© 野码AI · 我写的代码，我拍的视频。'), 'the old line is still there');
  });
}
