import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchors, cards, page, textOf } from './html.mjs';

const list = cards(page('projects.html'));
const title = (c) => textOf(c.match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? '');

test('projects.html has an autofactory card before 更多开源小工具', () => {
  const at = list.findIndex((c) => title(c) === 'autofactory');
  const more = list.findIndex((c) => title(c) === '更多开源小工具');
  assert.ok(at >= 0, 'no card titled autofactory');
  assert.ok(more >= 0 && at < more, 'the autofactory card must come before 更多开源小工具');
  const card = list[at];
  assert.match(textOf(card), /我做的软件工厂命令行工具：一条命令装好，让 AI 智能体从 issue 一路做到 PR。/);
  const link = anchors(card).find((a) => a.attrs.href === 'https://github.com/189-sketch/autofactory');
  assert.ok(link, 'no link to the autofactory repository');
  assert.equal(link.text, '去 GitHub 看 autofactory');
  assert.equal(link.attrs.target, '_blank');
  assert.match(link.attrs.rel ?? '', /noopener/);
  assert.match(link.attrs.rel ?? '', /noreferrer/);
  assert.equal(link.attrs['aria-describedby'], 'new-window-hint');
});

test('the other cards are still there', () => {
  for (const name of ['fun-bench', 'software-factory', 'screen-highlighter'])
    assert.ok(list.some((c) => title(c) === name), `${name} card is gone`);
});

test('the public-repo allowlist keeps its other repositories', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('tests/public-repo-links.test.mjs', 'utf8');
  for (const name of ['fun-bench', 'software-factory', 'screen-highlighter', 'autofactory'])
    assert.match(src, new RegExp(`'${name}'`), `${name} is missing from the allowlist test`);
});
