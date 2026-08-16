// ============================================================
// Media Watch admin — plugin fragments rendered under the CMS admin chrome.
//
// Routes (proxied by the host from /admin/plugins/media-watch/<rest> to this
// Worker's /__plugin/admin/<rest>):
//
//   GET  watches                 watch index
//   GET  watches/new             new-watch panel
//   POST watches/new             create a watch
//   POST watches/:id/run         save the posted form, fetch now, update pages
//   POST watches/:id/preview     fetch now and only report what was extracted
//   POST watches/:id/status      pause / resume
//   GET  watches/:id/delete      delete confirmation
//   POST watches/:id/delete      delete the watch (never its target page)
//
// Editing a watch is NOT here: the manifest claims `media_watch` in its
// `editViews`, so the CMS's own /admin/pages/:id/edit screen is the editor
// (see edit-view.ts) and the CMS's own save handler writes it. `watches/:id`
// only redirects there, so an old bookmark still lands on the editor.
//
// Run and Preview stay plugin actions — they are not a page save — and post
// the editor's form here so what is on screen is what gets fetched. Preview
// writes nothing at all; Run persists the definition it just ran, because the
// cron sweep must not go on using an older one.
// ============================================================

import {
  ADMIN_BASE,
  CmsApiError,
  CmsClient,
  CmsNotConfiguredError,
  WATCH_PAGE_TYPE,
  type CmsPage,
} from './cms';
import { editorData, runStatusKey, statusTone, targetCandidates } from './edit-view';
import { I18N, flashParts } from './i18n';
import { forbidden, type WatchAdminAccess } from './permissions';
import { runWatch, type RunEnv, type RunResult } from './run';
import {
  DEFAULT_INTERVAL_MINUTES,
  definitionLect,
  intervalFrom,
  watchFromPage,
  type WatchMapping,
} from './watch';
import { adminView, redirect } from '@lionrockjs/worker-cms-plugin';

export { ADMIN_BASE };

const WATCHES_PER_PAGE = 100;

export interface AdminEnv extends RunEnv {
  VIEWS: Fetcher;
}

export async function handleWatchAdmin(
  request: Request,
  cms: CmsClient,
  env: AdminEnv,
  segments: string[],
  url: URL,
  jsonOnly: boolean,
  access: WatchAdminAccess,
  actingUser?: string,
): Promise<Response> {
  if (segments[0] === 'new') {
    if (!access.canEdit) return forbidden();
    if (request.method === 'POST') return createWatch(request, cms);
    return newWatchView(cms, env.VIEWS, jsonOnly);
  }

  const watchId = segments[0] ? Number(segments[0]) : null;
  const sub = segments[1] ?? '';
  if (!watchId || !Number.isFinite(watchId)) {
    return watchesList(cms, env.VIEWS, url, jsonOnly, access);
  }

  if (sub === 'status' && request.method === 'POST') {
    if (!access.canEdit) return forbidden();
    return toggleStatus(request, cms, watchId);
  }
  if (sub === 'delete') {
    if (!access.canDelete) return forbidden();
    if (request.method === 'POST') return deleteWatch(cms, watchId);
    return deleteWatchView(cms, env.VIEWS, watchId, jsonOnly);
  }
  if ((sub === 'run' || sub === 'preview') && request.method === 'POST') {
    if (!access.canRun) return forbidden();
    return runNow(request, cms, env, watchId, sub === 'preview', jsonOnly, access, actingUser);
  }
  // The editor lives at the page's own CMS URL now. Kept as a redirect so
  // bookmarks, the watch index and older flash links all still arrive there.
  if (!sub) return redirect(pageEditHref(watchId));

  return notFound(env.VIEWS, jsonOnly);
}

// ── Index ─────────────────────────────────────────────────────────────────────

async function watchesList(
  cms: CmsClient,
  views: Fetcher,
  url: URL,
  jsonOnly: boolean,
  access: WatchAdminAccess,
): Promise<Response> {
  const { pages } = await cms.list(WATCH_PAGE_TYPE, { limit: WATCHES_PER_PAGE });
  const watches = pages.map((page) => watchFromPage(page));

  return adminView(views, 'Media watch', 'watches', {
    flash: flashParts(url.searchParams.get('flash') ?? '').message,
    flashKey: flashParts(url.searchParams.get('flash') ?? '').key,
    canEdit: access.canEdit,
    canRun: access.canRun,
    newWatchHref: access.canEdit ? `${ADMIN_BASE}/watches/new` : '',
    watches: watches.map((watch) => ({
      id: watch.id,
      name: watch.name,
      url: watch.url,
      paused: watch.status === 'paused',
      fetchMode: watch.fetchMode === 'browser' ? 'Browser' : 'HTTP',
      fetchModeKey: `${I18N}.fetch_mode.${watch.fetchMode}`,
      targetPageType: watch.targetPageType,
      autoPublish: watch.autoPublish,
      intervalMinutes: watch.intervalMinutes,
      lastChecked: watch.lastCheckedAt,
      lastStatus: watch.lastStatus,
      lastStatusKey: runStatusKey(watch.lastStatus),
      statusTone: statusTone(watch.lastStatus),
      changeCount: watch.changeCount,
      editHref: pageEditHref(watch.id),
      runAction: access.canRun ? `${ADMIN_BASE}/watches/${watch.id}/run` : '',
      deleteHref: access.canDelete ? `${ADMIN_BASE}/watches/${watch.id}/delete` : '',
    })),
  }, jsonOnly);
}

// ── Create ────────────────────────────────────────────────────────────────────

async function newWatchView(cms: CmsClient, views: Fetcher, jsonOnly: boolean): Promise<Response> {
  const meta = await cms.contentMeta();
  return adminView(views, 'New watch', 'watch-new', {
    action: `${ADMIN_BASE}/watches/new`,
    cancelHref: `${ADMIN_BASE}/watches`,
    pageTypes: meta.pageTypes.filter((pageType) => pageType !== WATCH_PAGE_TYPE),
    defaultInterval: DEFAULT_INTERVAL_MINUTES,
  }, jsonOnly);
}

async function createWatch(request: Request, cms: CmsClient): Promise<Response> {
  const form = await request.formData();
  const name = str(form, 'name').trim() || str(form, 'url').trim() || 'Untitled watch';
  const url = str(form, 'url').trim();
  const targetPageType = str(form, 'target_page_type').trim();

  const page = await cms.create({
    page_type: WATCH_PAGE_TYPE,
    name,
    lect: definitionLect({
      name,
      status: 'active',
      url,
      fetchMode: str(form, 'fetch_mode') === 'browser' ? 'browser' : 'http',
      intervalMinutes: intervalFrom(str(form, 'interval')),
      userAgent: '',
      targetPageType,
      targetPageId: 0,
      targetParentId: 0,
      autoPublish: str(form, 'auto_publish') !== '',
      notes: '',
      sources: [],
      targets: [],
      // One blank field row, so the editor opens on something to fill in
      // rather than on an empty table with a button.
      steps: [],
      mappings: [blankMapping()],
      lastCheckedAt: '',
      lastChangedAt: '',
      lastStatus: '',
      lastError: '',
      lastHash: '',
      lastValues: {},
      runCount: 0,
      changeCount: 0,
    }),
  });

  return redirect(withFlash(pageEditHref(page.id), `${I18N}.flash.created`));
}

// ── Editor (run results) ──────────────────────────────────────────────────────

/**
 * The editor, re-rendered around a run result.
 *
 * The screen is the same one the CMS serves at /admin/pages/:id/edit — same
 * template, same field names, same save target — so a Run or Preview leaves
 * the editor exactly where it was, with the result above it.
 *
 * @param posted the definition the editor just submitted, overlaid on the
 *   stored page. A preview writes nothing, so this is the only thing keeping
 *   the values on screen; the counters below them still come from the page the
 *   run just wrote, which is why it is read again rather than reused.
 */
async function watchEditor(
  cms: CmsClient,
  views: Fetcher,
  watchId: number,
  jsonOnly: boolean,
  access: WatchAdminAccess,
  run?: RunResult,
  posted?: { lect: Record<string, unknown>; name: string },
  unsaved = false,
): Promise<Response> {
  const page = await cms.get(watchId).catch(() => null);
  if (!page) return notFound(views, jsonOnly);

  const meta = await cms.contentMeta();
  const edited: CmsPage = posted
    ? { ...page, name: posted.name || page.name, lect: { ...page.lect, ...posted.lect } }
    : page;
  const watch = watchFromPage(edited, meta.defaultLanguage, { keepBlankRows: true });

  return adminView(views, watch.name || 'Watch', 'watch-edit', editorData({
    watch,
    meta,
    access,
    candidates: await targetCandidates(cms, watch),
    action: pageSaveHref(watchId),
    // `editors` is not part of the plugin API's page shape, so this screen
    // cannot round-trip it; the CMS's own editor can, and does.
    page: {
      id: page.id,
      name: watch.name,
      slug: page.slug,
      weight: page.weight,
      start: page.start,
      end: page.end,
      timezone: page.timezone,
    },
    language: meta.defaultLanguage,
    run,
    unsaved,
  }), jsonOnly);
}

/**
 * The editor form, read back as a lect.
 *
 * The same grammar the CMS's save handler parses (`@attr`, `.field|lang`,
 * `.item[j]@key`), so Run and Preview see exactly the definition a Save would
 * have written — without this plugin having a second opinion about how the
 * form maps onto a watch.
 */
export function lectFromEditorForm(form: FormData): Record<string, unknown> {
  const lect: Record<string, unknown> = {};

  for (const [name, raw] of form.entries()) {
    const value = typeof raw === 'string' ? raw : '';

    let match = /^@(\w+)$/.exec(name);
    if (match) {
      lect[match[1]] = value;
      continue;
    }

    match = /^\.(\w+)\|([\w-]+)$/.exec(name);
    if (match) {
      const localized = (lect[match[1]] ??= {}) as Record<string, string>;
      localized[match[2]] = value;
      continue;
    }

    match = /^\.(\w+)\[(\d+)]@(\w+)$/.exec(name);
    if (match) {
      const rows = (lect[match[1]] ??= []) as Array<Record<string, unknown>>;
      const row = (rows[Number(match[2])] ??= {});
      row[match[3]] = value;
    }
  }

  // A checkbox posts nothing when it is off, so the editor pairs every one
  // with a hidden empty field of the same name — the later entry wins, which
  // is how the host reads it too.
  for (const value of Object.values(lect)) {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) value[index] ??= {};
    }
  }
  return lect;
}

// ── Actions ───────────────────────────────────────────────────────────────────

/**
 * "Run now" / "Preview" from the editor, which post the whole editor form.
 *
 * The posted definition is what gets fetched, so the preview button never lies
 * about the selector just typed. Only Run persists it: it writes to the target
 * page for real, so the cron sweep must not go on using an older definition.
 * Preview writes nothing at all — its values stay on screen, unsaved, and the
 * editor says so. The index page's bare Run button posts no editor fields and
 * simply runs what is stored.
 */
async function runNow(
  request: Request,
  cms: CmsClient,
  env: AdminEnv,
  watchId: number,
  dryRun: boolean,
  jsonOnly: boolean,
  access: WatchAdminAccess,
  actingUser?: string,
): Promise<Response> {
  const page = await cms.get(watchId).catch(() => null);
  if (!page) return notFound(env.VIEWS, jsonOnly);

  const meta = await cms.contentMeta();
  const form = await request.formData().catch(() => null);
  // `@url` is posted by the editor form and by nothing else, so it tells a
  // submitted definition apart from the index page's bare Run button.
  const posted = form && form.has('@url')
    ? { lect: lectFromEditorForm(form), name: str(form, 'name').trim() }
    : null;

  const edited: CmsPage = posted
    ? { ...page, name: posted.name || page.name, lect: { ...page.lect, ...posted.lect } }
    : page;
  const watch = watchFromPage(edited, meta.defaultLanguage);

  const persist = posted !== null && !dryRun && access.canEdit;
  if (persist) {
    await cms.updateAs(
      watchId,
      { name: watch.name, lect: definitionLect(watch, meta.defaultLanguage) },
      actingUser,
    );
  }

  // Deliberately not forced: pressing Run should answer "did this link change?"
  // honestly, and forcing would report every manual run as a change and inflate
  // the watch's change count.
  const result = await runWatch(cms, env, watch, meta, { dryRun, actingUserId: actingUser });

  // Re-read: the run wrote the watch's own bookkeeping, and the editor should
  // show the counters the run just produced rather than the copy above.
  return watchEditor(cms, env.VIEWS, watchId, jsonOnly, access, result, posted ?? undefined, posted !== null && !persist);
}

async function toggleStatus(request: Request, cms: CmsClient, watchId: number): Promise<Response> {
  const form = await request.formData();
  const status = str(form, 'status') === 'paused' ? 'paused' : 'active';
  await cms.update(watchId, { lect: { status } });
  return redirect(withFlash(
    pageEditHref(watchId),
    status === 'paused' ? `${I18N}.flash.paused` : `${I18N}.flash.resumed`,
  ));
}

async function deleteWatchView(
  cms: CmsClient,
  views: Fetcher,
  watchId: number,
  jsonOnly: boolean,
): Promise<Response> {
  const page = await cms.get(watchId).catch(() => null);
  if (!page) return notFound(views, jsonOnly);
  const watch = watchFromPage(page);
  return adminView(views, 'Delete watch', 'watch-delete', {
    name: watch.name,
    url: watch.url,
    action: `${ADMIN_BASE}/watches/${watchId}/delete`,
    cancelHref: pageEditHref(watchId),
    targetPageHref: watch.targetPageId ? `/admin/pages/${watch.targetPageId}/edit` : '',
  }, jsonOnly);
}

async function deleteWatch(cms: CmsClient, watchId: number): Promise<Response> {
  // Only the watch goes. The page it produced is ordinary content by now — an
  // editor may have written on top of it, and it may well be published.
  await cms.remove(watchId);
  return redirect(withFlash(`${ADMIN_BASE}/watches`, `${I18N}.flash.deleted`));
}

// ── Shared ────────────────────────────────────────────────────────────────────

export function cmsUnavailableView(views: Fetcher, error: unknown, jsonOnly: boolean): Promise<Response> {
  const notConfigured = error instanceof CmsNotConfiguredError;
  const reason = cmsErrorMessage(error);
  return adminView(views, 'Media watch', 'error', {
    heading: notConfigured ? 'Cannot reach the CMS' : 'The CMS refused the request',
    headingKey: notConfigured ? `${I18N}.error.unreachable` : `${I18N}.error.refused`,
    message: reason.message,
    messageKey: reason.key,
    // Interpolated by the view: what the CMS actually replied, which is never
    // translated because it is the host's own status and error code.
    status: reason.status,
    code: reason.code,
    detail: reason.detail,
    showConfig: notConfigured,
  }, jsonOnly);
}

/**
 * Says what the CMS actually replied.
 *
 * Only a genuine authorization failure is blamed on page-type approval —
 * attaching that advice to every error sends people to re-approve types that
 * were never the problem.
 */
function cmsErrorMessage(error: unknown): CmsErrorReason {
  if (error instanceof CmsNotConfiguredError) {
    return reason('not_configured', 'This plugin Worker has no CMS connection configured.');
  }
  if (!(error instanceof CmsApiError)) {
    return {
      ...reason('unreachable_detail', 'Could not reach the CMS: {detail}'),
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const replied = `The CMS replied ${error.status} ${error.code}.`;
  const parts = { status: String(error.status), code: error.code };
  if (error.status === 403 || error.code === 'forbidden_page_type') {
    return {
      ...reason('forbidden', `${replied} Media Watch needs read and write approval for the page types it targets — check Plugins → Media Watch → Page types.`),
      ...parts,
    };
  }
  if (error.code === 'limit_exceeded') {
    return {
      ...reason('limit_exceeded', `${replied} A configured limit has been reached, so nothing was saved. Remove some watches, or ask an administrator to raise the limit under Plugins → Limits.`),
      ...parts,
    };
  }
  if (error.code === 'version_conflict') {
    return {
      ...reason('version_conflict', `${replied} The page changed while this was being saved. Reload and try again — and if this happens on every save, the host CMS needs the plugin-API update fix (its row-count check treats a written update as a conflict).`),
      ...parts,
    };
  }
  if (error.status === 404) {
    return { ...reason('not_found', `${replied} The page this refers to no longer exists.`), ...parts };
  }
  return { ...reason('replied', replied), ...parts };
}

/** What went wrong, as a translation key plus the English and its parameters. */
interface CmsErrorReason {
  key: string;
  message: string;
  status: string;
  code: string;
  detail: string;
}

function reason(key: string, message: string): CmsErrorReason {
  return { key: `${I18N}.error.${key}`, message, status: '', code: '', detail: '' };
}

function notFound(views: Fetcher, jsonOnly: boolean): Promise<Response> {
  return adminView(views, 'Not found', 'error', {
    heading: 'Not found',
    message: 'That watch no longer exists.',
  }, jsonOnly);
}

/** The CMS's own editor for a watch page — this plugin's edit view. */
function pageEditHref(watchId: number): string {
  return `/admin/pages/${watchId}/edit`;
}

/** The CMS's own save handler, which that editor's form posts to. */
function pageSaveHref(watchId: number): string {
  return `/admin/pages/${watchId}`;
}

function blankMapping(): WatchMapping {
  return { selector: '', source: 'dom', from: '', extract: 'text', attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' };
}

function str(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value : '';
}

function withFlash(path: string, message: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}flash=${encodeURIComponent(message)}`;
}
