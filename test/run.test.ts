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
    intervalMinutes: 60,
    userAgent: '',
    targetPageType: 'article',
    targetPageId: 0,
    targetParentId: 0,
    autoPublish: false,
    notes: '',
    steps: [],
    mappings: [
      { selector: '.headline', extract: 'text', attribute: '', field: 'title', index: 0, multiple: false, separator: '\n', transform: 'none' },
      { selector: '.summary', extract: 'text', attribute: '', field: 'body', index: 0, multiple: false, separator: '\n', transform: 'none' },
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
      lastHash: await hashValues(values),
      lastValues: values,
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
      targetPageId: 55, lastHash: await hashValues(values), lastValues: values,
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
        { selector: '.row', extract: 'text', attribute: '', field: 'title', index: 1, multiple: false, separator: '\n', transform: 'none' },
        { selector: '.row', extract: 'text', attribute: '', field: 'body', index: -1, multiple: false, separator: '\n', transform: 'none' },
      ],
    }), META, { dryRun: true });

    expect(result.values).toEqual({ title: 'second', body: 'third' });
    // The count stays the full match total so the editor can pick an index.
    expect(result.matches).toEqual({ title: 3, body: 3 });
  });

  it('reports which fields changed', async () => {
    const result = await runWatch(cms(), {}, watch({
      targetPageId: 55,
      lastValues: { title: 'Quarterly results', body: 'Something older' },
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
    expect(await hashValues({ a: '1', b: '2' })).toBe(await hashValues({ b: '2', a: '1' }));
  });

  it('changes when a value changes', async () => {
    expect(await hashValues({ a: '1' })).not.toBe(await hashValues({ a: '2' }));
  });
});

describe('slugify', () => {
  it('produces a usable slug and never an empty one', () => {
    expect(slugify('Quarterly Results — Q3 2026')).toBe('quarterly-results-q3-2026');
    expect(slugify('!!!')).toBe('watched-page');
  });
});
