import assert from 'node:assert/strict';
import { test } from 'node:test';
import { navLink, page } from './html.mjs';

for (const name of ['index.html', 'projects.html', '404.html']) {
  test(`${name}: the 技能 nav link goes to the home page's skills section`, () => {
    const link = navLink(page(name), '技能');
    assert.ok(link, 'no 技能 link in the nav');
    assert.ok(['./#skills', 'index.html#skills'].includes(link.attrs.href), `href is ${link.attrs.href}`);
  });
}
