import assert from 'node:assert/strict';
import { test } from 'node:test';
import { page, textOf } from './html.mjs';

test('the hero tagline is the one the owner gave', () => {
  const p = page('index.html').match(/<p class="hero__tagline">([\s\S]*?)<\/p>/);
  assert.ok(p, 'no .hero__tagline paragraph');
  assert.equal(textOf(p[1]), '我用野路子写代码，把 AI 玩成趁手的工具，也把踩过的坑讲给你听。');
});
