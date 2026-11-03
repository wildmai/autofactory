import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchors, page } from './html.mjs';

test('the 404 page links back to the home page', () => {
  assert.ok(anchors(page('404.html')).some((a) => a.attrs.href === './' && a.text === '回到首页'));
});
