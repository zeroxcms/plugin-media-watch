import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INTERVAL_MINUTES,
  MAX_SOURCE_LANGUAGES,
  MIN_INTERVAL_MINUTES,
  definitionLect,
  indexFrom,
  intervalFrom,
  isDue,
  readiness,
  runLect,
  activeTargets,
  watchFromPage,
  watchSources,
  type Watch,
} from '../src/watch';
import type { CmsPage } from '../src/cms';

function page(lect: Record<string, unknown>): CmsPage {
  return {
    id: 7,
    uuid: 'u',
    page_type: 'media_watch',
    name: 'Prices',
    slug: 'prices',
    weight: 0,
    start: null,
    end: null,
    timezone: null,
    page_id: null,
    created_at: '',
    updated_at: '',
    lect,
  };
}

function watch(overrides: Partial<Watch> = {}): Watch {
  return {
    id: 1,
    name: 'w',
    slug: 'w',
    status: 'active',
    url: 'https://example.com',
    fetchMode: 'http',
    sources: [],
    intervalMinutes: 60,
    userAgent: '',
    targetPageType: 'article',
    targetPageId: 0,
    targetParentId: 0,
    targets: [],
    autoPublish: false,
    notes: '',
    steps: [],
    mappings: [{
      selector: 'h1', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title',
      index: 0, multiple: false, separator: '\n', transform: 'none',
    }],
    lastCheckedAt: '',
    lastChangedAt: '',
    lastStatus: '',
    lastError: '',
    lastHash: '',
    lastValues: {},
    runCount: 0,
    changeCount: 0,
    ...overrides,
  };
}

describe('watchFromPage', () => {
  it('ignores the empty rows the host seeds into every nested block', () => {
    // blueprintToLect seeds one item into every nested block on create, with
    // every field set to '', and merges it under the plugin's own lect — so
    // counting raw items reports a step and a field nobody configured.
    const seeded = watchFromPage(page({ url: 'https://x.test', step: [{}], mapping: [{}] }));
    expect(seeded.steps).toEqual([]);
    expect(seeded.mappings).toEqual([]);

    const allBlank = watchFromPage(page({
      step: [{ action: '', selector: '', value: '', timeout: '' }],
      mapping: [{ selector: '', source: '', from: '', extract: '', attribute: '', field: '', index: '', multiple: '', separator: '', transform: '' }],
    }));
    expect(allBlank.steps).toEqual([]);
    expect(allBlank.mappings).toEqual([]);
  });

  it('ignores the host metadata a seeded row carries', () => {
    // Exactly what `blueprintToLect` writes, `_weight` included. That zero
    // stringifies to "0", so a naive "any value present" test reads every
    // seeded row as filled in — which silently gave every watch a phantom step
    // and a phantom page row, and the page row then blocked the whole run.
    const seeded = watchFromPage(page({
      target: [{ _weight: 0, index: '', page_id: '' }],
      source: [{ _weight: 0, language: '', url: '' }],
      step: [{ _weight: 0, action: '', selector: '', value: '', timeout: '' }],
      mapping: [{ _weight: 0, selector: '', source: '', from: '', extract: '', attribute: '', field: '', index: '', multiple: '', separator: '', transform: '' }],
    }));
    expect(seeded.targets).toEqual([]);
    expect(seeded.sources).toEqual([]);
    expect(seeded.steps).toEqual([]);
    expect(seeded.mappings).toEqual([]);
    expect(readiness({ ...seeded, url: 'https://x.test', targetPageType: 'article' })).toBe('No fields mapped yet.');
  });

  it('still keeps a row that carries data alongside the metadata', () => {
    const parsed = watchFromPage(page({
      target: [{ _weight: 0, index: '2', page_id: '77' }],
    }));
    expect(parsed.targets).toEqual([{ index: 2, pageId: 77 }]);
  });

  it('keeps a row the editor just added but has not filled in yet', () => {
    // Pressing "Add field" writes a row that is blank in the fields a person
    // types into, but carries the defaults `definitionLect` stamps. Dropping it
    // on the way back made the button look like it did nothing.
    const added = definitionLect(watch({
      steps: [{ action: 'wait_for_selector', selector: '', value: '', timeout: 5000 }],
      mappings: [{ selector: '', source: 'dom', from: '', extract: 'text', attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' }],
    }));
    const parsed = watchFromPage(page(added));
    expect(parsed.steps).toHaveLength(1);
    expect(parsed.mappings).toHaveLength(1);
    expect(parsed.mappings[0].selector).toBe('');
  });

  it('keeps rows that carry real data alongside seeded blanks', () => {
    const parsed = watchFromPage(page({
      step: [{}, { action: 'click', selector: '.more', timeout: '2000' }],
      mapping: [{}, { selector: 'h1', field: 'title' }],
    }));
    expect(parsed.steps).toEqual([{ action: 'click', selector: '.more', value: '', timeout: 2000 }]);
    expect(parsed.mappings[0]).toMatchObject({ selector: 'h1', field: 'title', extract: 'text' });
  });

  it('falls back to safe defaults for unknown actions and kinds', () => {
    const parsed = watchFromPage(page({
      step: [{ action: 'rm -rf', selector: 'a' }],
      mapping: [{ selector: 'a', field: 'x', extract: 'eval', transform: 'exec' }],
    }));
    expect(parsed.steps[0].action).toBe('wait');
    expect(parsed.mappings[0].extract).toBe('text');
    expect(parsed.mappings[0].transform).toBe('none');
  });

  it('reads a match index, defaulting to the first match', () => {
    const parsed = watchFromPage(page({
      mapping: [
        { selector: 'a', field: 'x', index: '3' },
        { selector: 'b', field: 'y' },
        { selector: 'c', field: 'z', index: '-1' },
        { selector: 'd', field: 'w', index: 'nonsense' },
      ],
    }));
    expect(parsed.mappings.map((m) => m.index)).toEqual([3, 0, -1, 0]);
  });

  it('reads the page name column, not just the localized blueprint field', () => {
    expect(watchFromPage(page({ name: { en: 'Localized' } })).name).toBe('Prices');
  });

  it('parses stored run values and treats corrupt JSON as empty', () => {
    expect(watchFromPage(page({ last_values: '{"en":{"title":"Hi"}}' }), 'en').lastValues)
      .toEqual({ en: { title: 'Hi' } });
    expect(watchFromPage(page({ last_values: 'not json' })).lastValues).toEqual({});
  });

  it('reads the pre-multilingual flat snapshot as the default language', () => {
    // Without this, upgrading a watch would read as "everything changed" and
    // rewrite (and possibly republish) every target page on the next run.
    expect(watchFromPage(page({ last_values: '{"title":"Hi"}' }), 'zh-hant').lastValues)
      .toEqual({ 'zh-hant': { title: 'Hi' } });
  });

  it('reads extra language sources and drops unfinished rows', () => {
    const parsed = watchFromPage(page({
      source: [
        { language: 'en', url: 'https://example.com/en' },
        { language: '', url: '' },
        { language: 'ja', url: '' },
      ],
    }));
    expect(parsed.sources).toEqual([
      { language: 'en', url: 'https://example.com/en' },
      { language: 'ja', url: '' },
    ]);
  });
});

describe('definitionLect', () => {
  it('writes every key of every row, so a cleared value is really cleared', () => {
    // The host merges lect arrays item by item; a key omitted from an item
    // keeps whatever the stored item had.
    const lect = definitionLect(watch({
      steps: [{ action: 'click', selector: '.a', value: '', timeout: 1000 }],
    }));
    const step = (lect.step as Array<Record<string, unknown>>)[0];
    expect(Object.keys(step).sort()).toEqual(['action', 'selector', 'timeout', 'value']);
    const mapping = (lect.mapping as Array<Record<string, unknown>>)[0];
    expect(Object.keys(mapping).sort()).toEqual([
      'attribute', 'extract', 'field', 'from', 'index', 'multiple', 'selector', 'separator', 'source', 'transform',
    ]);
  });

  it('leaves run bookkeeping alone so a save cannot roll back a run', () => {
    const lect = definitionLect(watch({ lastHash: 'abc', runCount: 5 }));
    expect(lect).not.toHaveProperty('last_hash');
    expect(lect).not.toHaveProperty('run_count');
    expect(lect).not.toHaveProperty('last_checked_at');
  });

  it('round-trips through watchFromPage', () => {
    const original = watch({
      url: 'https://example.com/a',
      fetchMode: 'browser',
      autoPublish: true,
      intervalMinutes: 30,
      steps: [{ action: 'scroll', selector: '', value: '3', timeout: 1500 }],
    });
    const parsed = watchFromPage(page(definitionLect(original)));
    expect(parsed.url).toBe('https://example.com/a');
    expect(parsed.fetchMode).toBe('browser');
    expect(parsed.autoPublish).toBe(true);
    expect(parsed.intervalMinutes).toBe(30);
    expect(parsed.steps).toEqual(original.steps);
    expect(parsed.mappings).toEqual(original.mappings);
  });
});

describe('runLect', () => {
  it('omits the change timestamp when nothing changed', () => {
    const lect = runLect({ checkedAt: 'now', status: 'unchanged', runCount: 2, changeCount: 1 });
    expect(lect).not.toHaveProperty('last_changed_at');
    expect(lect.last_status).toBe('unchanged');
  });

  it('clears a previous error on a clean run', () => {
    expect(runLect({ checkedAt: 'now', status: 'changed', runCount: 1, changeCount: 1 }).last_error).toBe('');
  });
});

describe('isDue', () => {
  const now = Date.parse('2026-08-15T12:00:00Z');

  it('is due when never checked', () => {
    expect(isDue(watch(), now)).toBe(true);
  });

  it('is not due before its own interval has elapsed', () => {
    expect(isDue(watch({ lastCheckedAt: '2026-08-15T11:30:00Z', intervalMinutes: 60 }), now)).toBe(false);
    expect(isDue(watch({ lastCheckedAt: '2026-08-15T10:30:00Z', intervalMinutes: 60 }), now)).toBe(true);
  });

  it('polls on the interval even when the link never changes', () => {
    const stale = watch({ lastCheckedAt: '2026-08-15T10:00:00Z', lastChangedAt: '2020-01-01T00:00:00Z' });
    expect(isDue(stale, now)).toBe(true);
  });

  it('skips paused and unconfigured watches', () => {
    expect(isDue(watch({ status: 'paused' }), now)).toBe(false);
    expect(isDue(watch({ url: '' }), now)).toBe(false);
    expect(isDue(watch({ targetPageType: '' }), now)).toBe(false);
    expect(isDue(watch({ mappings: [] }), now)).toBe(false);
  });

  it('treats an unparseable timestamp as due rather than never running again', () => {
    expect(isDue(watch({ lastCheckedAt: 'yesterday-ish' }), now)).toBe(true);
  });
});

describe('readiness', () => {
  it('is empty for a complete watch', () => {
    expect(readiness(watch())).toBe('');
  });

  it('names the first missing piece', () => {
    expect(readiness(watch({ url: '' }))).toContain('link');
    expect(readiness(watch({ targetPageType: '' }))).toContain('page type');
    expect(readiness(watch({ mappings: [] }))).toContain('fields');
  });

  it('rejects a half-filled mapping row', () => {
    const half = watch({
      mappings: [{ selector: 'h1', source: 'dom', from: '', extract: 'text', attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' }],
    });
    expect(readiness(half)).toContain('selector and a target field');
  });

  it('ignores a wholly blank row, which is just an empty form row', () => {
    const blank = { selector: '', source: 'dom' as const, from: '', extract: 'text' as const, attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' as const };
    const complete = { selector: 'h1', source: 'dom' as const, from: '', extract: 'text' as const, attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' as const };
    expect(readiness(watch({ mappings: [complete, blank] }))).toBe('');
    // ...but a watch with nothing BUT blank rows still has nothing to do.
    expect(readiness(watch({ mappings: [blank] }))).toContain('fields');
  });

  it('does not consider a watch due when every row is blank', () => {
    const blank = { selector: '', source: 'dom' as const, from: '', extract: 'text' as const, attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' as const };
    expect(isDue(watch({ mappings: [blank] }), Date.now())).toBe(false);
  });
});

describe('activeTargets', () => {
  const target = (index: number, pageId: number) => ({ index, pageId });

  it('keeps only rows that name a page', () => {
    expect(activeTargets(watch({ targets: [target(0, 11), target(1, 0)] })))
      .toEqual([target(0, 11)]);
  });

  it('keeps the first row for a repeated index', () => {
    // Two pages fed from the same match would both be written from the same
    // values and the later one would silently win.
    expect(activeTargets(watch({ targets: [target(0, 11), target(0, 22), target(1, 33)] })))
      .toEqual([target(0, 11), target(1, 33)]);
  });

  it('is empty for a watch that keeps a single draft', () => {
    expect(activeTargets(watch())).toEqual([]);
  });
});

describe('watchSources', () => {
  it('always fetches the primary link as the default language, first', () => {
    const sources = watchSources(watch({ url: 'https://x.test/zh', sources: [] }), 'zh-hant');
    expect(sources).toEqual([{ language: 'zh-hant', url: 'https://x.test/zh' }]);
  });

  it('adds the configured languages after it', () => {
    const sources = watchSources(watch({
      url: 'https://x.test/zh',
      sources: [{ language: 'en', url: 'https://x.test/en' }],
    }), 'zh-hant');
    expect(sources).toEqual([
      { language: 'zh-hant', url: 'https://x.test/zh' },
      { language: 'en', url: 'https://x.test/en' },
    ]);
  });

  it('never lets a row redefine or duplicate the default language', () => {
    // Otherwise a watch could quietly stop fetching its own primary link.
    const sources = watchSources(watch({
      url: 'https://x.test/zh',
      sources: [
        { language: 'zh-hant', url: 'https://elsewhere.test' },
        { language: 'en', url: 'https://x.test/en' },
        { language: 'en', url: 'https://x.test/en-2' },
      ],
    }), 'zh-hant');
    expect(sources).toEqual([
      { language: 'zh-hant', url: 'https://x.test/zh' },
      { language: 'en', url: 'https://x.test/en' },
    ]);
  });

  it('skips rows missing a language or a URL', () => {
    const sources = watchSources(watch({
      url: 'https://x.test/zh',
      sources: [{ language: 'en', url: '' }, { language: '', url: 'https://x.test/?' }],
    }), 'zh-hant');
    expect(sources).toHaveLength(1);
  });

  it('caps how many pages one run will fetch', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ language: `l${i}`, url: `https://x.test/${i}` }));
    expect(watchSources(watch({ sources: many }), 'en')).toHaveLength(MAX_SOURCE_LANGUAGES);
  });
});

describe('indexFrom', () => {
  it('defaults a blank or unparseable index to the first match', () => {
    expect(indexFrom('')).toBe(0);
    expect(indexFrom(undefined)).toBe(0);
    expect(indexFrom('later')).toBe(0);
  });

  it('keeps negatives so -1 can mean the last match', () => {
    expect(indexFrom('-1')).toBe(-1);
    expect(indexFrom('2')).toBe(2);
    expect(indexFrom('2.9')).toBe(2);
  });
});

describe('intervalFrom', () => {
  it('never allows a watch to be polled faster than the sweep runs', () => {
    expect(intervalFrom('1')).toBe(MIN_INTERVAL_MINUTES);
    expect(intervalFrom('0')).toBe(DEFAULT_INTERVAL_MINUTES);
    expect(intervalFrom('nonsense')).toBe(DEFAULT_INTERVAL_MINUTES);
    expect(intervalFrom('120')).toBe(120);
  });
});
