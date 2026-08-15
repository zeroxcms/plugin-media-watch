import { describe, expect, it } from 'vitest';
import { applyTransform, decodeEntities, extractFromHtml, mergeExtractResults, selectorIsValid } from '../src/extract';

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

  it('picks a match by index, like the querySelectorAll list it describes', async () => {
    expect((await one('.tags li', { index: 0 })).value).toBe('alpha');
    expect((await one('.tags li', { index: 1 })).value).toBe('beta');
    expect((await one('.tags li', { index: 2 })).value).toBe('gamma');
  });

  it('counts back from the end for a negative index', async () => {
    expect((await one('.tags li', { index: -1 })).value).toBe('gamma');
    expect((await one('.tags li', { index: -3 })).value).toBe('alpha');
  });

  it('yields nothing for an index past either end, never a wrong element', async () => {
    // Falling back to the first match would quietly write the wrong content
    // into the page, which is worse than writing nothing.
    const past = await one('.tags li', { index: 9 });
    expect(past.value).toBe('');
    expect(past.matches).toBe(3);
    expect((await one('.tags li', { index: -4 })).value).toBe('');
  });

  it('still reports the true match count when an index narrows to one', async () => {
    // The editor needs the total to choose an index at all.
    expect((await one('.tags li', { index: 1 })).matches).toBe(3);
  });

  it('ignores the index when taking all matches', async () => {
    const all = await one('.tags li', { index: 2, multiple: true, separator: '|' });
    expect(all.value).toBe('alpha|beta|gamma');
  });

  it('applies the index to attributes too', async () => {
    const [result] = await extractFromHtml(
      '<ul class="l"><li><a href="/one">1</a></li><li><a href="/two">2</a></li></ul>',
      [{ key: 'k', selector: '.l a', extract: 'attr', attribute: 'href', index: 1 }],
    );
    expect(result.value).toBe('/two');
  });

  it('counts matches', async () => {
    const result = await one('.tags li', { extract: 'count' });
    expect(result.value).toBe('3');
  });

  it('reports zero matches and an empty value for a selector that hits nothing', async () => {
    const result = await one('.missing');
    expect(result).toEqual({ key: 'k', value: '', values: [], matches: 0 });
  });

  it('isolates a bad selector instead of failing the whole extraction', async () => {
    const results = await extractFromHtml(PAGE, [
      { key: 'bad', selector: '<<<not a selector', extract: 'text' },
      { key: 'good', selector: '.title', extract: 'text' },
    ]);
    expect(results[0]).toEqual({ key: 'bad', value: '', values: [], matches: 0 });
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

  it('serves two requests that share one selector', async () => {
    // workerd keeps a single end-tag callback per element, so registering one
    // per request made the second replace the first — the earlier request's
    // frame never closed and it collected nothing while still counting matches.
    // Two rows pointing at the same selector is ordinary (different index, or
    // text into one field and an attribute into another).
    const results = await extractFromHtml(PAGE, [
      { key: 'first', selector: '.tags li', extract: 'text', index: 0 },
      { key: 'last', selector: '.tags li', extract: 'text', index: -1 },
      { key: 'all', selector: '.tags li', extract: 'text', multiple: true, separator: '|' },
    ]);
    expect(results.map((result) => [result.key, result.value, result.matches])).toEqual([
      ['first', 'alpha', 3],
      ['last', 'gamma', 3],
      ['all', 'alpha|beta|gamma', 3],
    ]);
  });

  it('mixes text and attribute requests on one selector', async () => {
    const results = await extractFromHtml(PAGE, [
      { key: 'text', selector: '.more', extract: 'text' },
      { key: 'href', selector: '.more', extract: 'attr', attribute: 'href' },
      { key: 'html', selector: '.more', extract: 'html' },
    ]);
    expect(results.map((result) => result.value)).toEqual(['Read more', '/read/1', 'Read more']);
  });

  it('captures nested matches of the same selector independently', async () => {
    const html = '<div class="box">outer <div class="box">inner</div></div>';
    const results = await extractFromHtml(html, [
      { key: 'all', selector: '.box', extract: 'text', multiple: true, separator: ' / ' },
    ]);
    // The inner element closes first, so it is collected first.
    expect(results[0].value).toBe('inner / outer inner');
    expect(results[0].matches).toBe(2);
  });

  it('returns every match alongside the chosen one', async () => {
    // What lets one fetch feed several target pages: each destination reads its
    // own position out of this list instead of the document being re-parsed.
    const result = await one('.tags li', { index: 1 });
    expect(result.value).toBe('beta');
    expect(result.values).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('transforms each match rather than the joined string', async () => {
    const [result] = await extractFromHtml(
      '<p class="p">Room 12 GBP</p><p class="p">Room 7 GBP</p>',
      [{ key: 'k', selector: '.p', extract: 'text', multiple: true, separator: ',', transform: 'number' }],
    );
    // Transforming after joining would find only the first number in the whole
    // run-on string, so the second value would vanish.
    expect(result.values).toEqual(['12', '7']);
    expect(result.value).toBe('12,7');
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

describe('mergeExtractResults', () => {
  const request = { key: 'k', selector: '.row', extract: 'text' as const };

  async function snapshotsOf(...htmls: string[]) {
    return Promise.all(htmls.map((html) => extractFromHtml(html, [request])));
  }

  it('reassembles a virtualized list from overlapping snapshots', async () => {
    // A virtualized list mounts only the rows near the viewport, so no single
    // snapshot holds them all: scrolling to the bottom destroys the top. This
    // is what "the page shows 8 but only 7 were captured" actually looks like.
    const per = await snapshotsOf(
      '<p class="row">one</p><p class="row">two</p><p class="row">three</p>',
      '<p class="row">three</p><p class="row">four</p><p class="row">five</p>',
      '<p class="row">five</p><p class="row">six</p>',
    );
    const [merged] = mergeExtractResults(per, [{ ...request, multiple: true, separator: '|' }]);

    expect(merged.values).toEqual(['one', 'two', 'three', 'four', 'five', 'six']);
    expect(merged.matches).toBe(6);
    expect(merged.value).toBe('one|two|three|four|five|six');
  });

  it('indexes into the merged list, not into one snapshot', async () => {
    const per = await snapshotsOf(
      '<p class="row">one</p><p class="row">two</p>',
      '<p class="row">two</p><p class="row">three</p>',
    );
    const [merged] = mergeExtractResults(per, [{ ...request, index: 2 }]);
    expect(merged.value).toBe('three');
  });

  it('leaves a single snapshot exactly as it was', async () => {
    // An ordinary page must behave identically, duplicates included.
    const per = await snapshotsOf('<p class="row">a</p><p class="row">a</p>');
    const [merged] = mergeExtractResults(per, [{ ...request, multiple: true, separator: ',' }]);
    expect(merged.values).toEqual(['a', 'a']);
    expect(merged.value).toBe('a,a');
  });

  it('reports the largest count a snapshot saw', async () => {
    const per = await snapshotsOf(
      '<p class="row">a</p><p class="row">b</p><p class="row">c</p>',
      '<p class="row">d</p>',
    );
    const [merged] = mergeExtractResults(per, [{ ...request, extract: 'count' }]);
    expect(merged.value).toBe('3');
  });

  it('returns empty results when nothing was captured', () => {
    expect(mergeExtractResults([], [request])).toEqual([{ key: 'k', value: '', values: [], matches: 0 }]);
  });
});
