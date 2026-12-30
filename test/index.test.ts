/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTenantCache } from '@lionrockjs/worker-cms-plugin';
import worker from './signed-worker';
import { lectFromEditorForm } from '../src/admin';
import { EXTRACT_KINDS, MAPPING_SOURCES, STEP_ACTIONS, TRANSFORMS, watchFromPage } from '../src/watch';
import { flashParts } from '../src/i18n';
import MANIFEST from '../src/manifest.json';

const CMS_URL = 'https://cms.test';
const SECRET = 'plugin-secret';

interface PluginEnv {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  TENANTS?: KVNamespace;
  SERVICE_TOKEN_SWEEP?: string;
  VIEWS: Fetcher;
}

const plugin = worker as {
  fetch(request: Request, env: PluginEnv): Promise<Response>;
  scheduled(event: ScheduledController, env: PluginEnv, ctx: ExecutionContext): Promise<void>;
};

// Stands in for the [assets] binding, serving the real files from views/ so
// these tests fail on a template that was renamed or never shipped. Inlined at
// build time by vite — workerd has no filesystem to read them from.
const VIEW_FILES = import.meta.glob('../views/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = VIEW_FILES[`../views${url.pathname}`];
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body);
    },
  } as unknown as Fetcher;
}

function env(): PluginEnv {
  return { CMS_URL, PLUGIN_SECRET: SECRET, VIEWS: views() };
}

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://plugin.test${path}`, { headers });
}

beforeEach(() => {
  clearTenantCache();
  // No test here should reach a real CMS; any that tries fails loudly.
  vi.stubGlobal('fetch', async () => new Response('unexpected', { status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('discovery', () => {
  it('serves the manifest without a secret', async () => {
    const response = await plugin.fetch(get('/__plugin/manifest'), env());
    expect(response.status).toBe(200);
    const body = await response.json() as { id: string; contentTypes: { blueprint: Record<string, unknown> } };
    expect(body.id).toBe('media-watch');
    expect(body.contentTypes.blueprint).toHaveProperty('media_watch');
  });

  it('keeps the manifest id, the nav route and the permission prefix in step', () => {
    // The host derives /admin/plugins/<id> from the manifest id; a mismatch
    // silently 404s every admin route.
    expect(MANIFEST.id).toBe('media-watch');
    expect(MANIFEST.nav[0].href).toBe('watches');
    for (const permission of MANIFEST.permissions) {
      expect(permission.value.startsWith(`${MANIFEST.id}:`)).toBe(true);
    }
  });

  it('declares every asset it serves, at the bare path the host fetches', async () => {
    for (const asset of MANIFEST.assets) {
      const response = await plugin.fetch(get(asset.path), env());
      expect(response.status, asset.path).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/javascript');
    }
  });

  it('does not expose view templates as public assets', async () => {
    const response = await plugin.fetch(get('/views/sections/watch-edit.liquid'), env());
    expect(response.status).toBe(404);
  });
});

describe('client-view files', () => {
  // Two different callers, two different paths, and only one of them is the
  // browser: the host's server-side view resolver asks for /__plugin/views/*,
  // while the page itself loads templates through the admin proxy, which asks
  // for /__plugin/admin/views/*. Missing the second renders a blank page —
  // the JSON template is answered with list data, which has no `order` key.
  const files = [
    '/templates/watches.json',
    '/templates/watch-edit.json',
    '/sections/watches.liquid',
    '/sections/watch-edit.liquid',
  ];

  it('serves them on the resolver path', async () => {
    for (const file of files) {
      const response = await plugin.fetch(get(`/__plugin/views${file}`), env());
      expect(response.status, file).toBe(200);
    }
  });

  it('serves them on the admin-proxy path the browser actually uses', async () => {
    for (const file of files) {
      const response = await plugin.fetch(
        get(`/__plugin/admin/views${file}`, { 'x-plugin-secret': SECRET }),
        env(),
      );
      expect(response.status, file).toBe(200);
      if (file.endsWith('.json')) {
        const body = await response.json() as { order?: string[] };
        // The renderer draws nothing without this, which is the blank page.
        expect(body.order?.length, file).toBeTruthy();
      }
    }
  });

  it('every template names a section file that exists', async () => {
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      const response = await plugin.fetch(get(`/__plugin/views${file}`), env());
      const body = await response.json() as { sections: Record<string, { type: string }>; order: string[] };
      for (const key of body.order) {
        const section = await plugin.fetch(
          get(`/__plugin/views/sections/${body.sections[key].type}.liquid`),
          env(),
        );
        expect(section.status, body.sections[key].type).toBe(200);
      }
    }
  });
});

describe('authentication', () => {
  it('rejects an admin request with no secret', async () => {
    const response = await plugin.fetch(get('/__plugin/admin/watches'), env());
    expect(response.status).toBe(403);
  });

  it('rejects an admin request with the wrong secret', async () => {
    const response = await plugin.fetch(
      get('/__plugin/admin/watches', { 'x-plugin-secret': 'not-it' }),
      env(),
    );
    expect(response.status).toBe(403);
  });

  it('reports a plugin with no CMS connection as misconfigured, not forbidden', async () => {
    // No tenant registry and no CMS_URL/PLUGIN_SECRET fallback: the request is
    // not something a caller can fix by presenting a better secret.
    const response = await plugin.fetch(
      get('/__plugin/admin/watches', { 'x-plugin-secret': SECRET }),
      { VIEWS: views() },
    );
    expect(response.status).toBe(500);
  });

  it('refuses a viewer without any media-watch permission', async () => {
    const response = await plugin.fetch(get('/__plugin/admin/watches', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '9', role: 'member', permissions: [] }),
    }), env());
    expect(response.status).toBe(403);
  });

  it('does not gate an unrelated path behind the tenant check', async () => {
    const response = await plugin.fetch(get('/anything-else'), env());
    expect(response.status).toBe(404);
  });
});

describe('admin routing', () => {
  function cmsStub(): void {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/__cms/content-meta') {
        return Response.json({
          page_types: ['article', 'media_watch'],
          languages: ['en'],
          default_language: 'en',
          path_specs: { article: [{ path: 'title', kind: 'localized' }] },
        });
      }
      if (url.pathname === '/__cms/pages') return Response.json({ pages: [], total: 0 });
      return Response.json({});
    });
  }

  it('renders the watch index as a chrome-wrapped client view', async () => {
    cmsStub();
    const response = await plugin.fetch(get('/__plugin/admin/watches', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    }), env());

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/watches.json');
    const body = await response.json() as { watches: unknown[]; newWatchHref: string };
    expect(body.watches).toEqual([]);
    expect(body.newWatchHref).toBe('/admin/plugins/media-watch/watches/new');
  });

  it('hands timestamps to the view unformatted, for l10n_date to localize', async () => {
    // Sliced-down local-looking text was the bug: the plugin stores UTC, so
    // "2026-08-16 02:35" read as 10:35 to anyone in +0800 with nothing marking
    // it as UTC. The raw instant plus the host's l10n_date filter renders it in
    // the CMS's configured timezone instead.
    vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/__cms/content-meta') {
        return Response.json({ page_types: ['article'], languages: ['en'], default_language: 'en', path_specs: {} });
      }
      if (url.pathname === '/__cms/pages') {
        return Response.json({
          pages: [{
            id: 5, uuid: 'u', page_type: 'media_watch', name: 'W', slug: 'w', weight: 0,
            start: null, end: null, timezone: null, page_id: null, created_at: '', updated_at: '',
            lect: { url: 'https://x.test', last_checked_at: '2026-08-16T02:35:12.345Z' },
          }],
          total: 1,
        });
      }
      return Response.json({});
    });

    const response = await plugin.fetch(get('/__plugin/admin/watches', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    }), env());

    const body = await response.json() as { watches: Array<{ lastChecked: string }> };
    expect(body.watches[0].lastChecked).toBe('2026-08-16T02:35:12.345Z');
  });

  it('does not offer its own page type as a target', async () => {
    cmsStub();
    const response = await plugin.fetch(get('/__plugin/admin/watches/new', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    }), env());

    const body = await response.json() as { pageTypes: string[] };
    expect(body.pageTypes).toEqual(['article']);
  });

  it('refuses to create a watch as a view-only user', async () => {
    cmsStub();
    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/admin/watches/new', {
      method: 'POST',
      headers: {
        'x-plugin-secret': SECRET,
        'x-cms-user': JSON.stringify({ id: '9', role: 'member', permissions: ['media-watch:view'] }),
      },
      body: new URLSearchParams({ url: 'https://example.com' }),
    }), env());

    expect(response.status).toBe(403);
  });

  it('shows a readable screen when the CMS refuses the plugin', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'forbidden_page_type' }, { status: 403 }));
    const response = await plugin.fetch(get('/__plugin/admin/watches', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    }), env());

    expect(response.status).toBe(200);
    const body = await response.json() as { message: string };
    expect(body.message).toContain('403');
    expect(body.message).toContain('approval');
  });
});

// ── The CMS's own page editor ─────────────────────────────────────────────────
//
// The manifest claims `media_watch` in `editViews`, so /admin/pages/:id/edit is
// the watch editor: the host POSTs the editor context here and the form posts
// back to the host's save handler. The field NAMES are the whole contract with
// that handler — a name that drifts is a value that silently vanishes on save —
// so they are asserted here on both halves: the data the view builds, and the
// template that turns it into input names.

const WATCH_LECT = {
  status: 'active',
  url: 'https://example.com/news',
  fetch_mode: 'browser',
  interval: '60',
  target_page_type: 'article',
  auto_publish: '1',
  notes: { en: 'Checked hourly.' },
  step: [{ action: 'click', selector: '.more', value: '', timeout: '5000' }],
  mapping: [{ selector: 'h1', source: 'dom', from: '', extract: 'text', attribute: '', field: 'title', index: '0', multiple: '', separator: '\\n', transform: 'none' }],
  source: [{ language: 'zh-hant', url: 'https://example.com/zh/news' }],
  target: [{ index: '0', page_id: '77' }],
};

function editContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'edit',
    action: '/admin/pages/301',
    backHref: '/admin/pages',
    language: 'en',
    pageType: 'media_watch',
    page: {
      id: 301,
      name: 'Newsroom',
      slug: 'newsroom',
      pageType: 'media_watch',
      weight: 3,
      start: null,
      end: null,
      timezone: 'Asia/Hong_Kong',
      editors: '4,9',
      lect: JSON.stringify(WATCH_LECT),
    },
    versions: [],
    ...overrides,
  };
}

function editRequest(context: Record<string, unknown>): Request {
  return new Request('https://plugin.test/__plugin/edit', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    },
    body: JSON.stringify(context),
  });
}

async function viewSource(path: string): Promise<string> {
  const response = await plugin.fetch(get(`/__plugin/views${path}`), env());
  return response.text();
}

describe('page editor (editViews)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/__cms/content-meta') {
        return Response.json({
          page_types: ['article', 'media_watch'],
          languages: ['en', 'zh-hant'],
          default_language: 'en',
          path_specs: { article: [{ path: 'title', kind: 'localized' }] },
        });
      }
      if (url.pathname === '/__cms/pages') {
        return Response.json({
          pages: [{
            id: 77, uuid: 'u', page_type: 'article', name: 'Story', slug: 'story', weight: 0,
            start: null, end: null, timezone: null, page_id: null, created_at: '', updated_at: '', lect: {},
          }],
          total: 1,
        });
      }
      return Response.json({});
    });
  });

  it('claims the media_watch page type, so the CMS hands it the editor', () => {
    expect(MANIFEST.editViews).toEqual(['media_watch']);
  });

  it('is secret-authenticated like every other host call', async () => {
    const request = new Request('https://plugin.test/__plugin/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(editContext()),
    });
    expect((await plugin.fetch(request, env())).status).toBe(403);
  });

  it('renders the watch as a client view posting to the CMS save handler', async () => {
    const response = await plugin.fetch(editRequest(editContext()), env());

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/watch-edit.json');
    const data = await response.json() as Record<string, any>;

    // The CMS's own update route — the plugin writes no definition itself.
    expect(data.action).toBe('/admin/pages/301');
    expect(data.url).toBe('https://example.com/news');
    expect(data.isBrowser).toBe(true);
    expect(data.autoPublish).toBe(true);
    expect(data.notes).toBe('Checked hourly.');
    expect(data.language).toBe('en');
  });

  it('carries back every page column the save handler would otherwise clear', async () => {
    const { data } = await editorData();
    expect(data.slug).toBe('newsroom');
    expect(data.weight).toBe(3);
    expect(data.timezone).toBe('Asia/Hong_Kong');
    expect(data.editors).toBe('4,9');
    expect(data.pageType).toBe('media_watch');

    const template = await viewSource('/sections/watch-edit.liquid');
    for (const column of ['page_type', 'slug', 'weight', 'start', 'end', 'timezone', 'editors', 'return_to']) {
      expect(template, column).toContain(`name="${column}"`);
    }
  });

  it('names every definition field the way the CMS save handler parses it', async () => {
    const { data } = await editorData();

    expect(data.steps[0].prefix).toBe('.step[0]');
    expect(data.mappings[0].prefix).toBe('.mapping[0]');
    expect(data.sources[0].prefix).toBe('.source[0]');
    expect(data.targets[0].prefix).toBe('.target[0]');

    const template = await viewSource('/sections/watch-edit.liquid');
    for (const name of [
      'name="@url"', 'name="@fetch_mode"', 'name="@interval"', 'name="@user_agent"',
      'name="@target_page_type"', 'name="@target_parent_id"', 'name="@auto_publish"',
      'name=".notes|{{ language }}"',
      'name="{{ step.prefix }}@action"', 'name="{{ step.prefix }}@selector"',
      'name="{{ step.prefix }}@value"', 'name="{{ step.prefix }}@timeout"',
      'name="{{ mapping.prefix }}@selector"', 'name="{{ mapping.prefix }}@field"',
      'name="{{ mapping.prefix }}@extract"', 'name="{{ mapping.prefix }}@transform"',
      'name="{{ source.prefix }}@language"', 'name="{{ target.prefix }}@page_id"',
    ]) {
      expect(template, name).toContain(name);
    }
  });

  it('adds and removes rows through the host save handler, with no client JS', async () => {
    const { data } = await editorData();
    expect(data.addStepAction).toBe('item-add:step');
    expect(data.steps[0].deleteAction).toBe('item-delete:step|0');
    expect(data.addMappingAction).toBe('item-add:mapping');
    expect(data.mappings[0].deleteAction).toBe('item-delete:mapping|0');
    expect(data.addSourceAction).toBe('item-add:source');
    expect(data.sources[0].deleteAction).toBe('item-delete:source|0');
    expect(data.addTargetAction).toBe('item-add:target');
    expect(data.targets[0].deleteAction).toBe('item-delete:target|0');

    const template = await viewSource('/sections/watch-edit.liquid');
    expect(template).toContain('name="action" value="update"');
    expect(template).toContain('name="action" value="{{ addStepAction }}"');
    expect(template).toContain('name="action" value="{{ step.deleteAction }}"');
  });

  it('keeps a row the host just added, blank as the blueprint leaves it', async () => {
    // `item-add` appends blueprint defaults — every field ''. The runtime drops
    // rows like that; the editor must not, or "Add step" looks like a no-op.
    const lect = { ...WATCH_LECT, step: [{ action: '', selector: '', value: '', timeout: '' }] };
    const { data } = await editorData({ lect: JSON.stringify(lect) });
    expect(data.steps).toHaveLength(1);
    expect(data.steps[0].prefix).toBe('.step[0]');
  });

  it('renders the co-authoring presence bar the host wires up', async () => {
    const { data } = await editorData();
    // Presence is host-owned context, not something the plugin forges.
    expect(data.cmsEditPresence).toBeUndefined();

    const template = await viewSource('/sections/watch-edit.liquid');
    expect(template).toContain('{% if cmsEditPresence.pageId != blank %}');
    expect(template).toContain('id="presence-bar"');
    expect(template).toContain('data-page-id="{{ cmsEditPresence.pageId }}"');
    expect(template).toContain('id="presence-avatars"');
    expect(template).toContain('id="sync-indicator"');
  });

  it('declines another plugin\'s page type, so the CMS keeps its own editor', async () => {
    const response = await plugin.fetch(editRequest(editContext({ pageType: 'article' })), env());
    expect(response.status).toBe(404);
  });

  it('declines the create screen, which the plugin asks for its own way', async () => {
    const response = await plugin.fetch(editRequest(editContext({ mode: 'new' })), env());
    expect(response.status).toBe(404);
  });

  it('declines rather than erroring when the CMS refuses the plugin', async () => {
    // A 404 sends the host to its built-in editor; an error screen would leave
    // the page uneditable.
    vi.stubGlobal('fetch', async () => Response.json({ error: 'forbidden_page_type' }, { status: 403 }));
    const response = await plugin.fetch(editRequest(editContext()), env());
    expect(response.status).toBe(404);
  });

  it('sends the old plugin editor URL to the page\'s own editor', async () => {
    const response = await plugin.fetch(get('/__plugin/admin/watches/301', {
      'x-plugin-secret': SECRET,
      'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
    }), env());
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/pages/301/edit');
  });

  async function editorData(page: Record<string, unknown> = {}): Promise<{ data: Record<string, any> }> {
    const context = editContext();
    const response = await plugin.fetch(
      editRequest({ ...context, page: { ...(context.page as object), ...page } }),
      env(),
    );
    expect(response.status).toBe(200);
    return { data: await response.json() as Record<string, any> };
  }
});

// ── Preview and Run read the same form the CMS saves ──────────────────────────

describe('editor form, read back for a run', () => {
  /** The names the editor posts, exactly as the CMS save handler parses them. */
  function editorForm(overrides: Record<string, string> = {}): FormData {
    const form = new FormData();
    const fields: Record<string, string> = {
      name: 'Newsroom',
      slug: 'newsroom',
      '@url': 'https://example.com/news',
      '@fetch_mode': 'http',
      '@interval': '30',
      '@target_page_type': 'article',
      '.notes|en': 'Checked twice an hour.',
      '.step[0]@action': 'click',
      '.step[0]@selector': '.more',
      '.step[0]@value': '',
      '.step[0]@timeout': '2000',
      '.mapping[0]@selector': 'h1',
      '.mapping[0]@source': 'dom',
      '.mapping[0]@from': '',
      '.mapping[0]@extract': 'text',
      '.mapping[0]@attribute': '',
      '.mapping[0]@field': 'title',
      '.mapping[0]@index': '0',
      '.mapping[0]@multiple': '',
      '.mapping[0]@separator': '\\n',
      '.mapping[0]@transform': 'none',
      '.source[0]@language': 'zh-hant',
      '.source[0]@url': 'https://example.com/zh/news',
      '.target[0]@index': '2',
      '.target[0]@page_id': '77',
      ...overrides,
    };
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    return form;
  }

  function watchFrom(form: FormData) {
    return watchFromPage({
      id: 301, uuid: 'u', page_type: 'media_watch', name: 'Newsroom', slug: 'newsroom', weight: 0,
      start: null, end: null, timezone: null, page_id: null, created_at: '', updated_at: '',
      lect: { run_count: '4', ...lectFromEditorForm(form) },
    }, 'en');
  }

  it('reads the posted definition the same way the saved one is read', () => {
    const watch = watchFrom(editorForm());

    expect(watch.url).toBe('https://example.com/news');
    expect(watch.intervalMinutes).toBe(30);
    expect(watch.targetPageType).toBe('article');
    expect(watch.notes).toBe('Checked twice an hour.');
    expect(watch.steps).toEqual([{ action: 'click', selector: '.more', value: '', timeout: 2000 }]);
    expect(watch.mappings[0].selector).toBe('h1');
    expect(watch.mappings[0].field).toBe('title');
    // A newline cannot be typed into a single-line input, so it travels — and
    // is stored by the CMS — as the escape the editor shows.
    expect(watch.mappings[0].separator).toBe('\n');
    expect(watch.sources).toEqual([{ language: 'zh-hant', url: 'https://example.com/zh/news' }]);
    expect(watch.targets).toEqual([{ index: 2, pageId: 77 }]);
    // Bookkeeping the form never carries survives, because the posted fields
    // are an overlay on the stored lect rather than a replacement for it.
    expect(watch.runCount).toBe(4);
  });

  it('lets a cleared checkbox turn auto-publish off', () => {
    // An unticked checkbox posts nothing, and a key the handler never receives
    // keeps its stored value — so the editor pairs it with a hidden empty
    // field of the same name, and the later entry wins for both readers.
    const off = editorForm();
    off.append('@auto_publish', '');
    expect(watchFrom(off).autoPublish).toBe(false);

    const on = editorForm();
    on.append('@auto_publish', '');
    on.append('@auto_publish', '1');
    expect(watchFrom(on).autoPublish).toBe(true);
  });

  it('ignores names outside the grammar', () => {
    const form = editorForm({ 'not-a-field': 'x' });
    form.append('action', 'update');
    expect(lectFromEditorForm(form)).not.toHaveProperty('not-a-field');
    expect(lectFromEditorForm(form)).not.toHaveProperty('action');
  });
});

describe('preview and run', () => {
  let calls: Array<{ method: string; path: string; body: any }> = [];

  const WATCH_PAGE = {
    id: 301, uuid: 'u', page_type: 'media_watch', name: 'Newsroom', slug: 'newsroom', weight: 0,
    start: null, end: null, timezone: null, page_id: null, created_at: '', updated_at: '',
    lect: {
      url: 'https://example.com/old', fetch_mode: 'http', interval: '60',
      target_page_type: 'article', run_count: '4',
      mapping: [{ selector: '.old', source: 'dom', extract: 'text', field: 'title', index: '0', transform: 'none' }],
    },
  };

  beforeEach(() => {
    calls = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === 'GET' ? null : await request.clone().json().catch(() => null);
      calls.push({ method: request.method, path: url.pathname, body });

      if (url.pathname === '/__cms/content-meta') {
        return Response.json({
          page_types: ['article', 'media_watch'], languages: ['en'], default_language: 'en',
          path_specs: { article: [{ path: 'title', kind: 'localized' }] },
        });
      }
      if (url.pathname === '/__cms/pages/301') return Response.json({ page: WATCH_PAGE });
      if (url.pathname === '/__cms/pages') return Response.json({ pages: [], total: 0, page: WATCH_PAGE });
      if (url.origin === 'https://example.com') {
        return new Response('<html><body><h1>Fresh headline</h1></body></html>', {
          headers: { 'content-type': 'text/html' },
        });
      }
      return Response.json({});
    });
  });

  function runRequest(sub: 'run' | 'preview'): Request {
    const form = new URLSearchParams({
      name: 'Newsroom',
      '@url': 'https://example.com/news',
      '@fetch_mode': 'http',
      '@interval': '30',
      '@target_page_type': 'article',
      '.mapping[0]@selector': 'h1',
      '.mapping[0]@source': 'dom',
      '.mapping[0]@extract': 'text',
      '.mapping[0]@field': 'title',
      '.mapping[0]@index': '0',
      '.mapping[0]@transform': 'none',
    });
    return new Request(`https://plugin.test/__plugin/admin/watches/301/${sub}`, {
      method: 'POST',
      headers: {
        'x-plugin-secret': SECRET,
        'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }),
      },
      body: form,
    });
  }

  it('previews the values on screen without saving them', async () => {
    const response = await plugin.fetch(runRequest('preview'), env());
    expect(response.status).toBe(200);

    // Nothing was written: a preview answers "what would this capture?".
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([]);
    // It fetched what the editor is showing, not the stored link.
    expect(calls.some((call) => call.path === '/news')).toBe(true);

    const data = await response.json() as Record<string, any>;
    // The unsaved definition stays on screen, and the editor says it is unsaved.
    expect(data.url).toBe('https://example.com/news');
    expect(data.unsaved).toBe(true);
    expect(data.run.preview).toBe(true);
  });

  it('saves the definition it ran, so the sweep keeps using it', async () => {
    const response = await plugin.fetch(runRequest('run'), env());
    expect(response.status).toBe(200);

    // The definition is written before the run — the run's own bookkeeping
    // write (counters, last status) follows it.
    const writes = calls.filter((call) => call.method === 'PUT' && call.path === '/__cms/pages/301');
    expect(writes.length).toBeGreaterThan(0);
    expect(writes[0].body.lect.url).toBe('https://example.com/news');
    expect(writes[0].body.lect.interval).toBe('30');
    expect(writes[0].body.lect.mapping[0].selector).toBe('h1');

    const data = await response.json() as Record<string, any>;
    expect(data.unsaved).toBe(false);
  });
});

// ── Translations ──────────────────────────────────────────────────────────────
//
// Every visible string is a key plus its English fallback, so a missing key is
// invisible — the UI just stays English in every locale. These tests are what
// makes that drift loud: the keys the templates and the Worker actually use are
// compared against the shipped catalogs, in both directions.

const LOCALES = ['en', 'zh-hant', 'zh-hans'];
const I18N_PREFIX = 'plugins.media-watch';

function flatten(value: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'string') out[path] = child;
    else flatten(child, path, out);
  }
  return out;
}

async function catalog(locale: string): Promise<Record<string, string>> {
  const response = await plugin.fetch(get(`/__plugin/views/locales/${locale}.json`), env());
  expect(response.status, locale).toBe(200);
  return flatten(await response.json());
}

/** Keys the Liquid templates ask for, as `"key" | t: "English"` pairs. */
async function templateKeys(): Promise<Map<string, string>> {
  const pairs = new Map<string, string>();
  for (const file of ['watches', 'watch-new', 'watch-edit', 'watch-delete', 'error']) {
    const response = await plugin.fetch(get(`/__plugin/views/sections/${file}.liquid`), env());
    const source = await response.text();
    const pattern = /"(plugins\.media-watch\.[a-z0-9_.-]+)"\s*\|\s*t:\s*"((?:[^"\\]|\\.)*)"/g;
    for (const match of source.matchAll(pattern)) pairs.set(match[1], match[2].replace(/\\"/g, '"'));
  }
  return pairs;
}

describe('translations', () => {
  it('opts in, so the CMS fetches the catalogs at all', () => {
    // Without the manifest flag the client never asks for /locales/*.json and
    // every string silently stays English.
    expect(MANIFEST.i18n).toBe(true);
  });

  it('serves the catalogs on both view paths', async () => {
    for (const locale of LOCALES) {
      expect((await plugin.fetch(get(`/__plugin/views/locales/${locale}.json`), env())).status).toBe(200);
      // The browser asks through the admin proxy — the path the client renderer
      // builds from viewBasePath.
      const proxied = await plugin.fetch(
        get(`/__plugin/admin/views/locales/${locale}.json`, { 'x-plugin-secret': SECRET }),
        env(),
      );
      expect(proxied.status, locale).toBe(200);
    }
  });

  it('namespaces every key under the plugin id', async () => {
    for (const locale of LOCALES) {
      for (const key of Object.keys(await catalog(locale))) {
        // The core catalog is merged OVER the plugin's, so an un-namespaced key
        // would be silently overridden by the CMS's own.
        expect(key.startsWith(`${I18N_PREFIX}.`), `${locale}: ${key}`).toBe(true);
      }
    }
  });

  it('translates every key in every locale', async () => {
    const english = await catalog('en');
    expect(Object.keys(english).length).toBeGreaterThan(100);
    for (const locale of LOCALES.filter((code) => code !== 'en')) {
      const translated = await catalog(locale);
      expect(Object.keys(translated).sort(), locale).toEqual(Object.keys(english).sort());
      for (const [key, value] of Object.entries(translated)) {
        expect(value.trim(), `${locale}: ${key}`).not.toBe('');
      }
    }
  });

  it('keeps every placeholder the English has', async () => {
    // `{count}` and friends are interpolated by the view; a translation that
    // drops one renders the placeholder-less sentence with the number missing.
    const english = await catalog('en');
    for (const locale of LOCALES.filter((code) => code !== 'en')) {
      const translated = await catalog(locale);
      for (const [key, value] of Object.entries(english)) {
        const wanted = (value.match(/\{[a-z]+\}/g) ?? []).sort();
        const got = (translated[key].match(/\{[a-z]+\}/g) ?? []).sort();
        expect(got, `${locale}: ${key}`).toEqual(wanted);
      }
    }
  });

  it('has a catalog entry for every key the templates ask for', async () => {
    const english = await catalog('en');
    for (const [key, fallback] of await templateKeys()) {
      expect(english, key).toHaveProperty(key);
      // The catalog's English and the template's fallback are the same string,
      // so translators and readers never see two different wordings.
      expect(english[key], key).toBe(fallback);
    }
  });

  it('has a catalog entry for every key the Worker builds', async () => {
    const english = await catalog('en');
    const built = [
      ...STEP_ACTIONS.map((action) => `${I18N_PREFIX}.step_action.${action}`),
      ...EXTRACT_KINDS.map((kind) => `${I18N_PREFIX}.extract.${kind}`),
      ...TRANSFORMS.map((transform) => `${I18N_PREFIX}.transform.${transform}`),
      ...MAPPING_SOURCES.map((source) => `${I18N_PREFIX}.mapping_source.${source}`),
      `${I18N_PREFIX}.fetch_mode.http`,
      `${I18N_PREFIX}.fetch_mode.browser`,
      `${I18N_PREFIX}.common.pause`,
      `${I18N_PREFIX}.common.resume`,
      ...['changed', 'unchanged', 'error', 'skipped', 'preview'].map((status) => `${I18N_PREFIX}.run_status.${status}`),
      ...['no_url', 'no_page_type', 'half_filled_mapping', 'no_mappings', 'half_bound_target']
        .map((reason) => `${I18N_PREFIX}.blocked.${reason}`),
      ...['created', 'paused', 'resumed', 'deleted'].map((flash) => `${I18N_PREFIX}.flash.${flash}`),
    ];
    for (const key of built) expect(english, key).toHaveProperty(key);
  });

  it('keys the labels the editor builds, alongside their English', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/__cms/content-meta') {
        return Response.json({ page_types: ['article'], languages: ['en'], default_language: 'en', path_specs: {} });
      }
      return Response.json({ pages: [], total: 0 });
    });
    const response = await plugin.fetch(editRequest(editContext()), env());
    const data = await response.json() as Record<string, any>;
    const english = await catalog('en');

    expect(data.steps[0].actions[0].labelKey).toBe(`${I18N_PREFIX}.step_action.goto`);
    expect(data.steps[0].actions[0].label).toBe(english[`${I18N_PREFIX}.step_action.goto`]);
    expect(data.mappings[0].sources[0].labelKey).toBe(`${I18N_PREFIX}.mapping_source.dom`);
    expect(data.mappings[0].multiples[0].labelKey).toBe(`${I18N_PREFIX}.matches.one`);
    expect(data.statusLabelKey).toBe(`${I18N_PREFIX}.common.pause`);
  });

  it('sends a plugin flash as a key, and passes a host flash through', async () => {
    expect(flashParts(`${I18N_PREFIX}.flash.paused`)).toEqual({
      key: `${I18N_PREFIX}.flash.paused`,
      message: 'Watch paused.',
    });
    // The CMS's own post-save flash is not ours to translate.
    expect(flashParts('Page updated successfully')).toEqual({ key: '', message: 'Page updated successfully' });
  });
});

describe('the sweep', () => {
  async function sweep(overrides: Partial<PluginEnv>) {
    const calls: Array<{ call: string; token: string | null }> = [];
    const page = { id: 1, uuid: 'u1', page_type: 'media_watch', name: 'Results', slug: 'results', lect: {
      status: 'active', url: 'https://source.test/article', interval: '60', target_page_type: 'article', auto_publish: 'yes',
      mapping: [{ selector: 'h1', field: 'title', extract: 'text' }],
    } };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== CMS_URL) return new Response('<html><body><h1>News</h1></body></html>', { headers: { 'content-type': 'text/html' } });
      const path = url.pathname.replace('/__cms', '');
      calls.push({ call: `${init?.method ?? 'GET'} ${path}`, token: new Headers(init?.headers).get('x-cms-service-token') });
      if (path === '/protocol') return Response.json({ version: 1, modules: [], security: { version: 1, capabilities: ['scoped-service-identity'] } });
      if (path === '/content-meta') return Response.json({ page_types: ['article'], languages: ['en'], default_language: 'en', path_specs: { article: [{ path: 'title', kind: 'localized' }] } });
      if (path === '/pages/publish') return Response.json({ published: [50], errors: [] });
      if (path === '/pages' && init?.method !== 'POST') return Response.json({ pages: [page], total: 1 });
      return Response.json({ page: { ...page, id: 50 } });
    });
    const work: Promise<unknown>[] = [];
    await plugin.scheduled({} as ScheduledController, { ...env(), ...overrides }, { waitUntil: (job: Promise<unknown>) => work.push(job) } as unknown as ExecutionContext);
    await Promise.all(work);
    return calls;
  }

  it('proves its writes and publication, and only those, with the service token', async () => {
    const token = 'a'.repeat(43);
    expect(await sweep({ SERVICE_TOKEN_SWEEP: token })).toEqual([
      { call: 'GET /protocol', token: null },
      { call: 'GET /content-meta', token: null },
      { call: 'GET /pages', token: null },
      { call: 'POST /pages', token },
      { call: 'POST /pages/publish', token },
      { call: 'PUT /pages/1', token },
    ]);
  });

  it('checks nothing without a service token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await sweep({})).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('SERVICE_TOKEN_SWEEP is missing'));
    log.mockRestore();
  });
});
