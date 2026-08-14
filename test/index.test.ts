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

/** Stands in for the [assets] binding — only /assets/* reads through it. */
function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/assets/watch-editor.js') {
        return new Response('(function () { "use strict"; }());');
      }
      return new Response('not found', { status: 404 });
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
    expect(body.message).toContain('approval');
  });
});
