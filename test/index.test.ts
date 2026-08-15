/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTenantCache } from '@lionrockjs/worker-cms-plugin';
import worker from '../src/index';
import MANIFEST from '../src/manifest.json';

const CMS_URL = 'https://cms.test';
const SECRET = 'plugin-secret';

interface PluginEnv {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  TENANTS?: KVNamespace;
  VIEWS: Fetcher;
}

const plugin = worker as { fetch(request: Request, env: PluginEnv): Promise<Response> };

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
