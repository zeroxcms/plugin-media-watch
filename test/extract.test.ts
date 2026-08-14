import { describe, expect, it } from 'vitest';
import { applyTransform, decodeEntities, extractFromHtml, selectorIsValid } from '../src/extract';

const PAGE = `<!doctype html>
<html><body>
  <article class="post">
    <h1 class="title">Hello <span class="badge">New</span> World</h1>
    <p class="body">First <b>bold</b> paragraph.</p>
    <a class="more" href="/read/1" data-id="7">Read more</a>
    <img class="hero" src="/hero.png" alt="Hero">
  </article>
  <ul class="tags"><li>alpha</li><li>beta</li><li>gamma</li></ul>
  <span class="price">US$ 1,234.50 / night</span>
</body></html>`;

async function one(selector: string, overrides: Record<string, unknown> = {}) {
  const [result] = await extractFromHtml(PAGE, [
    { key: 'k', selector, extract: 'text', ...overrides } as never,
  ]);
  return result;
}

describe('extractFromHtml', () => {
  it('reads text from nested descendants, not only direct children', async () => {
    // The point of the capture frames: HTMLRewriter alone hands a `.title`
    // text handler nothing for text sitting inside the nested <span>.
    const result = await one('.title');
    expect(result.value).toBe('Hello New World');
    expect(result.matches).toBe(1);
  });

  it('reads inner HTML with descendant markup intact', async () => {
    const result = await one('.body', { extract: 'html' });
    expect(result.value).toBe('First <b>bold</b> paragraph.');
  });

  it('does not include the matched element\'s own tag in its HTML', async () => {
    const result = await one('.body', { extract: 'html' });
    expect(result.value).not.toContain('<p');
  });

  it('reads an attribute', async () => {
    expect((await one('.more', { extract: 'attr', attribute: 'href' })).value).toBe('/read/1');
    expect((await one('.more', { extract: 'attr', attribute: 'data-id' })).value).toBe('7');
  });

  it('reads an attribute from a void element', async () => {
    expect((await one('.hero', { extract: 'attr', attribute: 'src' })).value).toBe('/hero.png');
  });

  it('does not let a void element swallow the rest of the document', async () => {
    // <img> fires no end tag; if its frame stayed open, a text extraction on it
    // would collect everything after it in the page.
    const result = await one('.hero');
    expect(result.value).toBe('');
  });

  it('returns an empty attribute value when the attribute is absent', async () => {
    const result = await one('.more', { extract: 'attr', attribute: 'nope' });
    expect(result.value).toBe('');
    expect(result.matches).toBe(1);
  });

  it('takes the first match by default and all matches on request', async () => {
    expect((await one('.tags li')).value).toBe('alpha');
    const all = await one('.tags li', { multiple: true, separator: ', ' });
    expect(all.value).toBe('alpha, beta, gamma');
    expect(all.matches).toBe(3);
  });

  it('counts matches', async () => {
    const result = await one('.tags li', { extract: 'count' });
    expect(result.value).toBe('3');
  });

  it('reports zero matches and an empty value for a selector that hits nothing', async () => {
    const result = await one('.missing');
    expect(result).toEqual({ key: 'k', value: '', matches: 0 });
  });

  it('isolates a bad selector instead of failing the whole extraction', async () => {
    const results = await extractFromHtml(PAGE, [
      { key: 'bad', selector: '<<<not a selector', extract: 'text' },
      { key: 'good', selector: '.title', extract: 'text' },
    ]);
    expect(results[0]).toEqual({ key: 'bad', value: '', matches: 0 });
    expect(results[1].value).toBe('Hello New World');
  });

  it('collapses whitespace in text but preserves it inside captured HTML', async () => {
    const html = '<div class="a">  spaced\n   out  </div>';
    const [text] = await extractFromHtml(html, [{ key: 'k', selector: '.a', extract: 'text' }]);
    const [markup] = await extractFromHtml(html, [{ key: 'k', selector: '.a', extract: 'html' }]);
    expect(text.value).toBe('spaced out');
    expect(markup.value).toBe('spaced\n   out');
  });

  it('keeps entities escaped in captured HTML and decodes them in text', async () => {
    // HTMLRewriter hands over the raw source either way: the HTML capture wants
    // it untouched, the text capture wants it decoded.
    const html = '<div class="a">1 &lt; 2 &amp; 3 &mdash; &#39;q&#39;</div>';
    const [markup] = await extractFromHtml(html, [{ key: 'k', selector: '.a', extract: 'html' }]);
    const [text] = await extractFromHtml(html, [{ key: 'k', selector: '.a', extract: 'text' }]);
    expect(markup.value).toBe('1 &lt; 2 &amp; 3 &mdash; &#39;q&#39;');
    expect(text.value).toBe("1 < 2 & 3 — 'q'");
  });

  it('decodes entities in attribute values', async () => {
    const [result] = await extractFromHtml('<a class="a" href="/s?x=1&amp;y=2">go</a>', [
      { key: 'k', selector: '.a', extract: 'attr', attribute: 'href' },
    ]);
    expect(result.value).toBe('/s?x=1&y=2');
  });

  it('does not re-escape attributes when rebuilding descendant tags', async () => {
    const [result] = await extractFromHtml(
      '<div class="a"><a href="/s?x=1&amp;y=2">go</a></div>',
      [{ key: 'k', selector: '.a', extract: 'html' }],
    );
    expect(result.value).toBe('<a href="/s?x=1&amp;y=2">go</a>');
  });

  it('leaves an unknown entity alone rather than mangling it', () => {
    expect(decodeEntities('a &notarealentity; b')).toBe('a &notarealentity; b');
    expect(decodeEntities('plain text')).toBe('plain text');
  });

  it('handles several selectors in one pass', async () => {
    const results = await extractFromHtml(PAGE, [
      { key: 'title', selector: '.title', extract: 'text' },
      { key: 'link', selector: '.more', extract: 'attr', attribute: 'href' },
      { key: 'tags', selector: '.tags li', extract: 'text', multiple: true, separator: '|' },
    ]);
    expect(results.map((result) => result.value)).toEqual(['Hello New World', '/read/1', 'alpha|beta|gamma']);
  });

  it('returns nothing for no requests', async () => {
    expect(await extractFromHtml(PAGE, [])).toEqual([]);
  });
});

describe('applyTransform', () => {
  it('pulls the first number out of surrounding text', () => {
    expect(applyTransform('US$ 1,234.50 / night', 'number')).toBe('1234.50');
    expect(applyTransform('sold out', 'number')).toBe('');
  });

  it('changes case', () => {
    expect(applyTransform('MiXeD', 'lower')).toBe('mixed');
    expect(applyTransform('MiXeD', 'upper')).toBe('MIXED');
  });

  it('strips tags and collapses what is left', () => {
    expect(applyTransform('<p>one</p>\n<p>two</p>', 'strip_tags')).toBe('one two');
  });

  it('leaves the value alone for none', () => {
    expect(applyTransform('  as is  ', 'none')).toBe('  as is  ');
  });
});

describe('selectorIsValid', () => {
  it('accepts ordinary CSS selectors', () => {
    expect(selectorIsValid('article .title > span')).toBe(true);
    expect(selectorIsValid('[data-id="7"]')).toBe(true);
  });

  it('rejects blank and malformed selectors', () => {
    expect(selectorIsValid('')).toBe(false);
    expect(selectorIsValid('   ')).toBe(false);
    expect(selectorIsValid('<<<')).toBe(false);
  });
});
