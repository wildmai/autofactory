import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchors, footer, page } from './html.mjs';

for (const name of ['index.html', 'projects.html', '404.html']) {
  test(`${name}: the footer links to the mail address, after GitHub, with Chinese link text`, () => {
    const links = anchors(footer(page(name)));
    const mail = links.findIndex((a) => a.attrs.href === 'mailto:hi@wildcode.ai');
    const github = links.findIndex((a) => a.attrs.href === 'https://github.com/189-sketch');
    assert.ok(mail >= 0, `footer links: ${JSON.stringify(links.map((a) => a.attrs.href))}`);
    assert.ok(github >= 0 && mail > github, 'the mail link comes after the GitHub link');
    assert.match(links[mail].text, /[一-鿿]/, `link text "${links[mail].text}" is not Chinese`);
    assert.ok(!/[A-Za-z]/.test(links[mail].text.replace(/hi@wildcode\.ai/, '')), `link text "${links[mail].text}" mixes in English`);
  });
}
