import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExpandableText } from './ExpandableText';
import { Markdown } from './Markdown';

describe('readable tracker and agent content', () => {
  it('renders headings, lists, tables and code as semantic content', () => {
    const html = renderToStaticMarkup(
      <Markdown>
        {
          '# Result\n\n**Ready**\n\n- first\n- second\n\n| Check | Result |\n| --- | --- |\n| Layout | Pass |\n\n`npm test`'
        }
      </Markdown>,
    );
    expect(html).toContain('<h1>Result</h1>');
    expect(html).toContain('<strong>Ready</strong>');
    expect(html).toContain('<li>second</li>');
    expect(html).toContain('<div class="table-wrap"><table>');
    expect(html).toContain('<code>npm test</code>');
  });

  it('disables embedded HTML and dangerous links from untrusted messages', () => {
    const html = renderToStaticMarkup(
      <Markdown>
        {
          '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[unsafe](javascript:alert%281%29)\n\n[safe](https://example.com)'
        }
      </Markdown>,
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noreferrer"');
  });

  it('keeps the complete long report available inside a disclosure', () => {
    const text = `${'Progress update. '.repeat(40)}Final evidence is complete.`;
    const html = renderToStaticMarkup(<ExpandableText text={text} title="Read report" />);
    expect(html).toContain('<details>');
    expect(html).toContain('<summary>Read report</summary>');
    expect(html).toContain('Final evidence is complete.');
    expect(html.indexOf('Final evidence is complete.')).toBeGreaterThan(html.indexOf('<details>'));
  });

  it('shows a short report directly', () => {
    const html = renderToStaticMarkup(<ExpandableText text="**All checks passed.**" />);
    expect(html).toContain('<strong>All checks passed.</strong>');
    expect(html).not.toContain('<details>');
  });
});
