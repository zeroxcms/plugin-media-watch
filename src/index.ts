// ============================================================
// Worker CMS plugin — "media-watch".
//
// Monitors a web link and keeps a CMS draft page in step with it. A watch
// stores a start URL, an optional list of browser steps to reach the content
// (for pages that render with JavaScript, or that need a click or two), and a
// table of CSS selectors mapped onto the fields of a chosen page type. When
// the extracted values change, the draft page is rewritten — and published
// straight away if the watch says so.
//
// Two entry points:
//   fetch()      the admin UI, served as client-view fragments under the host
//                admin chrome, plus manifest/asset discovery and enrollment.
//   scheduled()  the sweep: every connected CMS, every due watch.
// ============================================================

import { CmsApiError, CmsClient, CmsNotConfiguredError, WATCH_PAGE_TYPE } from './cms';
import { cmsUnavailableView, handleWatchAdmin, type AdminEnv } from './admin';
import { handleWatchEditView } from './edit-view';
import { actingUserId, actingUserToken, forbidden, watchAdminAccessForRequest } from './permissions';
import { jobToken } from './job-token';
import { runWatch } from './run';
import { isDue, watchFromPage } from './watch';
import MANIFEST from './manifest.json';
import {
  allTenants,
  handleTenantEnroll,
  handleTenantRevoke,
  requireTenant,
  serveViewAsset,
  tenantClientEnv,
  type Tenant,
} from '@lionrockjs/worker-cms-plugin';

interface PluginEnv extends AdminEnv {
  PLUGIN_SECRET?: string;
  /** Base URL of the CMS Worker (for the Plugin API). */
  CMS_URL?: string;
  /** Multi-tenant registry: `tenant:<cms origin>` → TenantConfig JSON. When
   *  unbound, CMS_URL + PLUGIN_SECRET form the single legacy tenant. */
  TENANTS?: KVNamespace;
  /** Optional comma-separated allowlist for automatic tenant enrollment. */
  TENANT_ENROLL_ORIGINS?: string;
  /** Service token of the sweep. For a CMS in TENANTS it goes in that record's `vars`. */
  SERVICE_TOKEN_SWEEP?: string;
  /** Deploy identifier exposed in the manifest to invalidate cached views. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

/**
 * Watches fetched per sweep, per tenant.
 *
 * A browser-mode run is slow and metered, so the sweep deliberately does a
 * little each tick rather than everything at once: a watch missed now is
 * picked up on the next cron, because being due is derived from its own
 * `last_checked_at` and never from a queue.
 */
const MAX_RUNS_PER_SWEEP = 8;

export default {
  async fetch(request: Request, baseEnv: PluginEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // The SDK's auto-tenant protocol, advertised by the manifest. Enrollment
    // proves control by redeeming a short-lived ticket at the claimed CMS
    // origin; revocation authenticates the tenant being removed. Both stay
    // outside the tenant gate below — they are how a tenant comes to exist.
    if (path === '/__plugin/tenants/enroll') {
      return handleTenantEnroll(request, baseEnv, { pluginId: MANIFEST.id });
    }
    if (path === '/__plugin/tenants/revoke') {
      return handleTenantRevoke(request, baseEnv);
    }

    if (path === '/__plugin/manifest') {
      return Response.json({
        ...MANIFEST,
        ...(baseEnv.CF_VERSION_METADATA ? { workerVersion: baseEnv.CF_VERSION_METADATA } : {}),
      });
    }

    // Plugin-owned view templates, served to the CMS's composite view resolver.
    if (path.startsWith('/__plugin/views/')) {
      return serveViewAsset(baseEnv.VIEWS, path.slice('/__plugin/views'.length) || '/');
    }

    // Manifest-declared client assets. The bare path matters: the host fetches
    // exactly this URL, with no secret, both to hash the file at approval time
    // and to serve it afterwards.
    if (path.startsWith('/assets/')) {
      return serveViewAsset(baseEnv.VIEWS, path);
    }

    // The CMS's page editor for `media_watch` pages (manifest `editViews`), and
    // the admin screens the host proxies. Both are secret-authenticated.
    if (!path.startsWith('/__plugin/admin') && path !== '/__plugin/edit') {
      return new Response('not found', { status: 404 });
    }

    // Secret-authenticated host calls resolve their tenant (x-cms-tenant +
    // x-cms-signature verified against the SAME registry row), then everything
    // downstream runs against a tenant-scoped env: every CmsClient built from
    // it is bound to the calling CMS and cannot touch another tenant's data.
    const tenant = await requireTenant(request, baseEnv);
    if (tenant instanceof Response) return tenant;
    const env = tenantClientEnv(baseEnv, tenant) as PluginEnv;

    if (path === '/__plugin/edit') {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      try {
        return await handleWatchEditView(request, new CmsClient(env, actingUserToken(request)), env.VIEWS, watchAdminAccessForRequest(request));
      } catch (error) {
        if (error instanceof CmsNotConfiguredError || error instanceof CmsApiError) {
          // Declining sends the host to its built-in blueprint editor, which
          // still edits the page — better than an error screen the editor
          // cannot get past.
          console.log(`[media-watch] edit view declined: ${describe(error)}`);
          return new Response('not found', { status: 404 });
        }
        throw error;
      }
    }

    const rest = path.slice('/__plugin/admin'.length).replace(/^\/+/, '');
    const segments = rest ? rest.split('/').filter(Boolean) : [];

    // Both of these come through the admin path, and neither is a watch
    // action, so they resolve before the permission gate below.
    //
    // `views` is the one the browser uses: the host serves client-view files
    // to the page from /admin/plugins/<id>/views/*, and proxies them here as
    // /__plugin/admin/views/*. Without this branch the template request falls
    // through to the watch handler, which answers with list data — the
    // renderer then finds no `order` key and draws an empty page.
    if (segments[0] === 'views') {
      return serveViewAsset(env.VIEWS, `/${segments.slice(1).join('/')}`, { bareLiquidSnippets: true });
    }
    if (segments[0] === 'assets') {
      return serveViewAsset(env.VIEWS, `/${segments.join('/')}`);
    }

    const access = watchAdminAccessForRequest(request);
    if (!access.canView) return forbidden();

    const jsonOnly = url.searchParams.get('format') === 'json';
    const watchSegments = segments[0] === 'watches' ? segments.slice(1) : segments;

    try {
      const cms = new CmsClient(env, actingUserToken(request));
      return await handleWatchAdmin(
        request,
        cms,
        env,
        watchSegments,
        url,
        jsonOnly,
        access,
        actingUserId(request),
      );
    } catch (error) {
      if (error instanceof CmsNotConfiguredError || error instanceof CmsApiError) {
        return cmsUnavailableView(env.VIEWS, error, jsonOnly);
      }
      throw error;
    }
  },

  /**
   * The polling sweep.
   *
   * Runs for every connected CMS in turn. A tenant that is unreachable or has
   * revoked this plugin's page-type approval is logged and skipped — one bad
   * host must not stop the others being checked.
   */
  async scheduled(_event: ScheduledController, baseEnv: PluginEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweep(baseEnv));
  },
};

async function sweep(baseEnv: PluginEnv): Promise<void> {
  let tenants: Tenant[];
  try {
    tenants = await allTenants(baseEnv);
  } catch (error) {
    console.log(`[media-watch] could not list tenants: ${describe(error)}`);
    return;
  }

  for (const tenant of tenants) {
    try {
      await sweepTenant(baseEnv, tenant);
    } catch (error) {
      console.log(`[media-watch] sweep failed for ${tenant.id}: ${describe(error)}`);
    }
  }
}

async function sweepTenant(baseEnv: PluginEnv, tenant: Tenant): Promise<void> {
  const env = tenantClientEnv(baseEnv, tenant) as PluginEnv;
  const cms = new CmsClient(env);
  cms.asJob(await jobToken(MANIFEST, baseEnv, tenant, 'SERVICE_TOKEN_SWEEP', cms));
  const meta = await cms.contentMeta();
  const { pages } = await cms.list(WATCH_PAGE_TYPE, { limit: 500 });

  const now = Date.now();
  const due = pages
    .map((page) => watchFromPage(page, meta.defaultLanguage))
    .filter((watch) => isDue(watch, now))
    // Oldest check first, so a long list still gets fair coverage across
    // sweeps instead of starving whatever sorts last.
    .sort((left, right) => left.lastCheckedAt.localeCompare(right.lastCheckedAt))
    .slice(0, MAX_RUNS_PER_SWEEP);

  if (!due.length) return;

  for (const watch of due) {
    // runWatch records its own outcome on the watch page and never throws for
    // an ordinary fetch or extraction failure, so one broken link cannot end
    // the sweep for the rest.
    const result = await runWatch(cms, env, watch, meta, {});
    console.log(`[media-watch] ${tenant.id} watch ${watch.id} (${watch.name}): ${result.status} — ${result.message}`);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { CmsReplay } from '@lionrockjs/worker-cms-plugin';
