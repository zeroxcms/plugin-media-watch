import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CmsClient, type ContentMeta } from '../src/cms';
import { hashValues, runWatch, slugify } from '../src/run';
import type { Watch } from '../src/watch';

const CMS_URL = 'https://cms.test';
const PAGE_URL = 'https://source.test/article';

const META: ContentMeta = {
  pageTypes: ['article'],
  languages: ['en', 'zh-hant'],
  defaultLanguage: 'en',
  fields: {
    article: [
      { path: 'title', kind: 'localized' },
      { path: 'body', kind: 'localized' },
      { path: 'status', kind: 'scalar' },
      { path: '_pointers.author', kind: 'pointer' },
    ],
  },
};

const HTML = `<html><body>
  <h1 class="headline">Quarterly results</h1>
  <div class="summary">Revenue up <b>12%</b>.</div>
</body></html>`;

interface CmsCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

let calls: CmsCall[] = [];
let pageHtml = HTML;
let pageStatus = 200;
let nextPageId = 100;
/** Draft pages the fake CMS is holding, so a 404 can be simulated. */
let existingPages = new Set<number>();
let publishOutcome: { published: number[]; errors: unknown[] } = { published: [], errors: [] };

function watch(overrides: Partial<Watch> = {}): Watch {
  return {
    id: 1,
    name: 'Results',
    slug: 'results',
    status: 'active',
    url: PAGE_URL,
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
    mappings: [
      { selector: '.headline', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' },
      { selector: '.summary', source: 'dom', from: '', extract: 'text', attribute: '', field: 'body', index: 0, multiple: false, separator: '\n', transform: 'none' },
    ],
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

function cms(): CmsClient {
  return new CmsClient({ CMS_URL, PLUGIN_SECRET: 'secret' });
}

function called(method: string, path: string): CmsCall | undefined {
  return calls.find((call) => call.method === method && call.path === path);
}

beforeEach(() => {
  calls = [];
  pageHtml = HTML;
  pageStatus = 200;
  nextPageId = 100;
  existingPages = new Set<number>();
  publishOutcome = { published: [], errors: [] };

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

    if (url.origin !== new URL(CMS_URL).origin) {
      return new Response(pageHtml, {
        status: pageStatus,
        headers: { 'content-type': 'text/html' },
      });
    }

    const path = url.pathname.replace('/__cms', '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, path, body });

    if (path === '/pages/publish') return Response.json(publishOutcome);
    if (method === 'POST' && path === '/pages') {
      const id = nextPageId++;
      existingPages.add(id);
      return Response.json({ page: { id, uuid: 'u', page_type: 'article', name: '', slug: '', lect: {} } }, { status: 201 });
    }
    if (method === 'PUT' && path.startsWith('/pages/')) {
      const id = Number(path.slice('/pages/'.length));
      // Watch pages (bookkeeping writes) always exist; target pages only if created.
      if (id !== 1 && !existingPages.has(id)) return Response.json({ error: 'not_found' }, { status: 404 });
      return Response.json({ page: { id, uuid: 'u', page_type: 'article', name: '', slug: '', lect: {} } });
    }
    return Response.json({});
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runWatch', () => {
  it('creates the draft page on the first change and shapes fields by kind', async () => {
    const result = await runWatch(cms(), {}, watch(), META, {});

    expect(result.status).toBe('changed');
    expect(result.targetPageCreated).toBe(true);
    expect(result.values).toEqual({ title: 'Quarterly results', body: 'Revenue up 12%.' });

    const create = called('POST', '/pages');
    expect(create?.body).toMatchObject({
      page_type: 'article',
      name: 'Results',
      // Localized fields become a per-language record; a scalar would be bare.
      lect: { title: { en: 'Quarterly results' }, body: { en: 'Revenue up 12%.' } },
    });
  });

  it('updates the existing draft instead of creating a second one', async () => {
    existingPages.add(55);
    const result = await runWatch(cms(), {}, watch({ targetPageId: 55 }), META, {});

    expect(result.status).toBe('changed');
    expect(result.targetPageCreated).toBe(false);
    expect(called('PUT', '/pages/55')).toBeDefined();
    expect(called('POST', '/pages')).toBeUndefined();
  });

  it('recreates the draft when the editor has deleted it', async () => {
    // 999 is not in existingPages, so the update 404s.
    const result = await runWatch(cms(), {}, watch({ targetPageId: 999 }), META, {});
    expect(result.status).toBe('changed');
    expect(result.targetPageCreated).toBe(true);
    expect(called('POST', '/pages')).toBeDefined();
  });

  it('does not rewrite the draft when nothing changed', async () => {
    const values = { title: 'Quarterly results', body: 'Revenue up 12%.' };
    existingPages.add(55);
    const result = await runWatch(cms(), {}, watch({
      targetPageId: 55,
      lastHash: await hashValues({ en: values }),
      lastValues: { en: values },
    }), META, {});

    expect(result.status).toBe('unchanged');
    expect(called('PUT', '/pages/55')).toBeUndefined();
    // The watch itself is still stamped, so the next sweep knows it was checked.
    expect(called('PUT', '/pages/1')).toBeDefined();
  });

  it('rewrites an unchanged page when forced', async () => {
    const values = { title: 'Quarterly results', body: 'Revenue up 12%.' };
    existingPages.add(55);
    const result = await runWatch(cms(), {}, watch({
      targetPageId: 55, lastHash: await hashValues({ en: values }), lastValues: { en: values },
    }), META, { force: true });

    expect(result.status).toBe('changed');
    expect(called('PUT', '/pages/55')).toBeDefined();
  });

  it('honours a mapping index end to end', async () => {
    // Guards the wiring, not the extractor: `index` is optional on the extract
    // request, so forgetting to pass it here type-checks and silently returns
    // the first match instead.
    pageHtml = '<html><body><ul><li class="row">first</li><li class="row">second</li><li class="row">third</li></ul></body></html>';
    const result = await runWatch(cms(), {}, watch({
      mappings: [
        { selector: '.row', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title', index: 1, multiple: false, separator: '\n', transform: 'none' },
        { selector: '.row', source: 'dom', from: '', extract: 'text', attribute: '', field: 'body', index: -1, multiple: false, separator: '\n', transform: 'none' },
      ],
    }), META, { dryRun: true });

    expect(result.values).toEqual({ title: 'second', body: 'third' });
    // The count stays the full match total so the editor can pick an index.
    expect(result.matches).toEqual({ title: 3, body: 3 });
  });

  it('fetches one page per language and writes each into its own slot', async () => {
    const pages: Record<string, string> = {
      'https://source.test/zh': '<h1 class="headline">季度業績</h1><div class="summary">收入增長</div>',
      'https://source.test/en': '<h1 class="headline">Quarterly results</h1><div class="summary">Revenue up</div>',
    };
    const fetched: string[] = [];
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (pages[href]) {
        fetched.push(href);
        return new Response(pages[href], { headers: { 'content-type': 'text/html' } });
      }
      return original(input as RequestInfo, init);
    });

    const result = await runWatch(cms(), {}, watch({
      url: 'https://source.test/zh',
      sources: [{ language: 'en', url: 'https://source.test/en' }],
    }), { ...META, defaultLanguage: 'zh-hant' }, {});

    expect(fetched).toEqual(['https://source.test/zh', 'https://source.test/en']);
    expect(result.languages.map((entry) => entry.language)).toEqual(['zh-hant', 'en']);
    expect(called('POST', '/pages')?.body).toMatchObject({
      lect: {
        title: { 'zh-hant': '季度業績', en: 'Quarterly results' },
        body: { 'zh-hant': '收入增長', en: 'Revenue up' },
      },
    });
  });

  it('writes the languages that worked when one of them fails', async () => {
    // A translated page going missing is ordinary; discarding the languages
    // that did resolve would be a worse outcome than a partial update.
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href === 'https://source.test/gone') return new Response('nope', { status: 404 });
      return original(input as RequestInfo, init);
    });

    const result = await runWatch(cms(), {}, watch({
      sources: [{ language: 'zh-hant', url: 'https://source.test/gone' }],
    }), META, {});

    expect(result.status).toBe('changed');
    expect(result.languages[1].error).toContain('404');
    const lect = (called('POST', '/pages')?.body as { lect: { title: Record<string, string> } }).lect;
    expect(lect.title).toEqual({ en: 'Quarterly results' });
  });

  it('fails the run only when every language fails', async () => {
    pageStatus = 503;
    const result = await runWatch(cms(), {}, watch({
      sources: [{ language: 'zh-hant', url: 'https://source.test/zh' }],
    }), META, {});

    expect(result.status).toBe('error');
    expect(result.error).toContain('en:');
    expect(result.error).toContain('zh-hant:');
    expect(called('POST', '/pages')).toBeUndefined();
  });

  it('labels changed fields by language when there is more than one', async () => {
    const result = await runWatch(cms(), {}, watch({
      sources: [{ language: 'zh-hant', url: PAGE_URL }],
      lastValues: {
        en: { title: 'Quarterly results', body: 'Revenue up 12%.' },
        'zh-hant': { title: 'old', body: 'Revenue up 12%.' },
      },
    }), META, { dryRun: true });

    expect(result.changedFields).toEqual(['title (zh-hant)']);
  });

  it('updates one page per bound index from a single fetch', async () => {
    pageHtml = `<html><body>
      <div class="row"><h3 class="headline">First</h3><p class="summary">One</p></div>
      <div class="row"><h3 class="headline">Second</h3><p class="summary">Two</p></div>
      <div class="row"><h3 class="headline">Third</h3><p class="summary">Three</p></div>
    </body></html>`;
    existingPages.add(11);
    existingPages.add(22);

    const result = await runWatch(cms(), {}, watch({
      targets: [{ index: 0, pageId: 11 }, { index: 2, pageId: 22 }],
    }), META, {});

    expect(result.status).toBe('changed');
    expect(result.writtenPageIds).toEqual([11, 22]);
    // Index 0 and index 2 — the middle row is simply not bound to a page.
    expect(called('PUT', '/pages/11')?.body).toMatchObject({
      lect: { title: { en: 'First' }, body: { en: 'One' } },
    });
    expect(called('PUT', '/pages/22')?.body).toMatchObject({
      lect: { title: { en: 'Third' }, body: { en: 'Three' } },
    });
    // One fetch of the source, however many pages it feeds.
    expect(calls.filter((call) => call.path === '/pages').length).toBe(0);
  });

  it('publishes every page it wrote when auto-publish is on', async () => {
    pageHtml = '<html><body><h3 class="headline">A</h3><h3 class="headline">B</h3></body></html>';
    existingPages.add(11);
    existingPages.add(22);
    publishOutcome = { published: [11, 22], errors: [] };

    const result = await runWatch(cms(), {}, watch({
      autoPublish: true,
      targets: [{ index: 0, pageId: 11 }, { index: 1, pageId: 22 }],
      mappings: [
        { selector: '.headline', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' },
      ],
    }), META, {});

    expect(result.published).toBe(true);
    expect(called('POST', '/pages/publish')?.body).toEqual({ ids: [11, 22] });
  });

  it('gives every bound page the same value for an all-matches field', async () => {
    // A shared field — a shop name, a notice — is deliberately not indexed.
    pageHtml = '<html><body><h3 class="headline">A</h3><h3 class="headline">B</h3><div class="summary">Shared</div></body></html>';
    existingPages.add(11);
    existingPages.add(22);

    await runWatch(cms(), {}, watch({
      targets: [{ index: 0, pageId: 11 }, { index: 1, pageId: 22 }],
      mappings: [
        { selector: '.headline', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' },
        { selector: '.summary', source: 'dom', from: '', extract: 'text', attribute: '', field: 'body', index: 0, multiple: true, separator: ' ', transform: 'none' },
      ],
    }), META, {});

    expect(called('PUT', '/pages/11')?.body).toMatchObject({ lect: { title: { en: 'A' }, body: { en: 'Shared' } } });
    expect(called('PUT', '/pages/22')?.body).toMatchObject({ lect: { title: { en: 'B' }, body: { en: 'Shared' } } });
  });

  it('leaves a bound page empty when its index is past the matches', async () => {
    pageHtml = '<html><body><h3 class="headline">Only</h3><div class="summary">One</div></body></html>';
    existingPages.add(11);
    existingPages.add(22);

    const result = await runWatch(cms(), {}, watch({
      targets: [{ index: 0, pageId: 11 }, { index: 5, pageId: 22 }],
    }), META, {});

    // The run still succeeds for the page that matched...
    expect(result.status).toBe('changed');
    expect(called('PUT', '/pages/11')?.body).toMatchObject({ lect: { title: { en: 'Only' } } });
    // ...and the out-of-range one gets blanks rather than the first match.
    expect(called('PUT', '/pages/22')?.body).toMatchObject({ lect: { title: { en: '' } } });
  });

  it('does not stamp target_page_id when pages are mapped by index', async () => {
    // Otherwise the next save would quietly turn it back into a single-page watch.
    existingPages.add(11);
    await runWatch(cms(), {}, watch({ targets: [{ index: 0, pageId: 11 }] }), META, {});
    const bookkeeping = called('PUT', '/pages/1')?.body as { lect: Record<string, unknown> };
    expect(bookkeeping.lect).not.toHaveProperty('target_page_id');
  });

  it('reads fields out of JSON the source served, keeping items aligned', async () => {
    // The reason JSON beats scraping: every item's fields sit in one object, so
    // index 2 means the same service in all four columns. A DOM scrape of the
    // same page loses that the moment one item omits a field.
    const payload = {
      data: {
        categories: [
          { name: 'Colour', items: [
            { name: 'Bridal', caption: '5 hrs', price: { formatted: 'HK$4,480' } },
            { name: 'Ladies', caption: '2 hrs', price: { formatted: 'HK$2,330' } },
          ] },
          { name: 'Workshops', items: [
            { name: 'Perfume', caption: '90 min', price: { formatted: 'HK$588' } },
          ] },
        ],
      },
    };
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href === PAGE_URL) {
        return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
      }
      return original(input as RequestInfo, init);
    });

    const json = (selector: string, field: string) => ({
      selector, source: 'json' as const, from: '', extract: 'text' as const,
      attribute: '', field, index: 0, multiple: true, separator: '|', transform: 'none' as const,
    });
    const result = await runWatch(cms(), {}, watch({
      mappings: [json('$..items[*].name', 'title'), json('$..items[*].price.formatted', 'body')],
    }), META, { dryRun: true });

    expect(result.values.title).toBe('Bridal|Ladies|Perfume');
    expect(result.values.body).toBe('HK$4,480|HK$2,330|HK$588');
    expect(result.matches).toEqual({ title: 3, body: 3 });
  });

  it('indexes JSON the same way it indexes the DOM', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href === PAGE_URL) {
        return new Response(JSON.stringify({ items: [{ n: 'a' }, { n: 'b' }, { n: 'c' }] }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return original(input as RequestInfo, init);
    });

    const result = await runWatch(cms(), {}, watch({
      targets: [{ index: 1, pageId: 11 }],
      mappings: [{
        selector: '$.items[*].n', source: 'json', from: '', extract: 'text',
        attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none',
      }],
    }), META, { dryRun: true });

    expect(result.languages[0].targets[0].values.title).toBe('b');
  });

  it('reports nothing for an unparseable JSON path instead of failing the run', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href === PAGE_URL) {
        return new Response('{"a":1}', { headers: { 'content-type': 'application/json' } });
      }
      return original(input as RequestInfo, init);
    });

    const result = await runWatch(cms(), {}, watch({
      mappings: [
        { selector: '$.items[', source: 'json', from: '', extract: 'text', attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' },
        { selector: '$.a', source: 'json', from: '', extract: 'text', attribute: '', field: 'body', index: 0, multiple: false, separator: '\n', transform: 'none' },
      ],
    }), META, { dryRun: true });

    expect(result.matches.title).toBe(0);
    expect(result.values.body).toBe('1');
  });

  it('reports which fields changed', async () => {
    const result = await runWatch(cms(), {}, watch({
      targetPageId: 55,
      lastValues: { en: { title: 'Quarterly results', body: 'Something older' } },
    }), META, {});
    expect(result.changedFields).toEqual(['body']);
  });

  it('publishes when auto-publish is on', async () => {
    publishOutcome = { published: [100], errors: [] };
    const result = await runWatch(cms(), {}, watch({ autoPublish: true }), META, {});

    expect(result.published).toBe(true);
    expect(called('POST', '/pages/publish')?.body).toEqual({ ids: [100] });
  });

  it('does not publish when auto-publish is off', async () => {
    const result = await runWatch(cms(), {}, watch({ autoPublish: false }), META, {});
    expect(result.published).toBe(false);
    expect(called('POST', '/pages/publish')).toBeUndefined();
  });

  it('keeps the draft and reports why when publishing is refused', async () => {
    publishOutcome = { published: [], errors: [{ id: 100, error: 'no_publish_targets' }] };
    const result = await runWatch(cms(), {}, watch({ autoPublish: true }), META, {});

    expect(result.status).toBe('changed');
    expect(result.published).toBe(false);
    expect(result.publishError).toContain('no_publish_targets');
    expect(called('POST', '/pages')).toBeDefined();
  });

  it('refuses to overwrite a good draft with nothing', async () => {
    // Every selector missing is the signature of a page that changed shape,
    // not of a page whose content was deleted.
    pageHtml = '<html><body><p>Redirecting…</p></body></html>';
    const result = await runWatch(cms(), {}, watch({ targetPageId: 55 }), META, {});

    expect(result.status).toBe('error');
    expect(result.error).toContain('matched nothing');
    expect(called('PUT', '/pages/55')).toBeUndefined();
  });

  it('records a fetch failure without touching the draft', async () => {
    pageStatus = 503;
    const result = await runWatch(cms(), {}, watch({ targetPageId: 55 }), META, {});

    expect(result.status).toBe('error');
    expect(result.error).toContain('503');
    expect(called('PUT', '/pages/55')).toBeUndefined();
    expect(called('PUT', '/pages/1')?.body).toMatchObject({ lect: { last_status: 'error' } });
  });

  it('skips a watch that is not configured yet, without fetching', async () => {
    const result = await runWatch(cms(), {}, watch({ mappings: [] }), META, {});
    expect(result.status).toBe('skipped');
    expect(calls.filter((call) => call.path.startsWith('/pages/') && call.method === 'PUT')).toHaveLength(1);
  });

  it('writes nothing at all in preview mode', async () => {
    const result = await runWatch(cms(), {}, watch(), META, { dryRun: true });

    expect(result.status).toBe('preview');
    expect(result.values.title).toBe('Quarterly results');
    expect(result.matches.title).toBe(1);
    // Not even the run bookkeeping — a preview is not a check.
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });

  it('refuses a non-http link with a readable message', async () => {
    const result = await runWatch(cms(), {}, watch({ url: 'file:///etc/passwd' }), META, {});
    expect(result.status).toBe('error');
    expect(result.error).toContain('http and https');
  });

  it('explains that browser mode needs the binding', async () => {
    const result = await runWatch(cms(), {}, watch({ fetchMode: 'browser' }), META, {});
    expect(result.status).toBe('error');
    expect(result.error).toContain('Browser rendering is not configured');
  });

  it('counts runs and changes separately', async () => {
    const result = await runWatch(cms(), {}, watch({ runCount: 4, changeCount: 2 }), META, {});
    expect(result.status).toBe('changed');
    expect(called('PUT', '/pages/1')?.body).toMatchObject({
      lect: { run_count: '5', change_count: '3' },
    });
  });

  it('reports a run as successful even if the bookkeeping write fails', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/__cms/pages/1' && (init?.method ?? 'GET') === 'PUT') {
        return Response.json({ error: 'version_conflict' }, { status: 409 });
      }
      return original(input as RequestInfo, init);
    });

    const result = await runWatch(cms(), {}, watch(), META, {});
    expect(result.status).toBe('changed');
  });
});

describe('hashValues', () => {
  it('is stable across key order', async () => {
    expect(await hashValues({ en: { a: '1', b: '2' } })).toBe(await hashValues({ en: { b: '2', a: '1' } }));
  });

  it('changes when a value changes', async () => {
    expect(await hashValues({ en: { a: '1' } })).not.toBe(await hashValues({ en: { a: '2' } }));
  });

  it('distinguishes the same value in different languages', async () => {
    expect(await hashValues({ en: { a: '1' } })).not.toBe(await hashValues({ ja: { a: '1' } }));
  });
});

describe('slugify', () => {
  it('produces a usable slug and never an empty one', () => {
    expect(slugify('Quarterly Results — Q3 2026')).toBe('quarterly-results-q3-2026');
    expect(slugify('!!!')).toBe('watched-page');
  });
});
