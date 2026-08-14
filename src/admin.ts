// ============================================================
// Media Watch admin — plugin fragments rendered under the CMS admin chrome.
//
// Routes (proxied by the host from /admin/plugins/media-watch/<rest> to this
// Worker's /__plugin/admin/<rest>):
//
//   GET  watches                 watch index
//   GET  watches/new             new-watch panel
//   POST watches/new             create a watch
//   GET  watches/:id             the watch editor
//   POST watches/:id             save / add / remove a row
//   POST watches/:id/run         fetch now and update the draft
//   POST watches/:id/preview     fetch now and only report what was extracted
//   POST watches/:id/status      pause / resume
//   GET  watches/:id/delete      delete confirmation
//   POST watches/:id/delete      delete the watch (never its target page)
//
// Add/remove of step and field rows is a full server round-trip (a submit
// button named `op`), so the editor works with no client JavaScript at all —
// and, unlike client-side row cloning, an add never discards edits made to the
// other rows, because the form is saved on the way through.
// ============================================================

import {
  CmsApiError,
  CmsClient,
  CmsNotConfiguredError,
  PLUGIN_ID,
  WATCH_PAGE_TYPE,
  type ContentMeta,
} from './cms';
import { fieldLabel, selectableFields } from './fields';
import { forbidden, type WatchAdminAccess } from './permissions';
import { runWatch, type RunEnv, type RunResult } from './run';
import {
  DEFAULT_INTERVAL_MINUTES,
  EXTRACT_KINDS,
  MIN_INTERVAL_MINUTES,
  STEP_ACTIONS,
  TRANSFORMS,
  definitionLect,
  indexFrom,
  intervalFrom,
  positiveInt,
  readiness,
  timeoutFrom,
  watchFromPage,
  type ExtractKind,
  type StepAction,
  type Transform,
  type Watch,
  type WatchMapping,
  type WatchStep,
} from './watch';
import { adminView, redirect } from '@lionrockjs/worker-cms-plugin';

export const ADMIN_BASE = `/admin/plugins/${PLUGIN_ID}`;

const WATCHES_PER_PAGE = 100;

/** What each step action actually uses, so the editor can label its inputs. */
const STEP_HINTS: Record<StepAction, { label: string; selector: boolean; value: string; timeoutLabel: string }> = {
  goto: { label: 'Go to URL', selector: false, value: 'URL', timeoutLabel: 'Timeout (ms)' },
  wait: { label: 'Wait', selector: false, value: '', timeoutLabel: 'Wait (ms)' },
  wait_for_selector: { label: 'Wait for element', selector: true, value: '', timeoutLabel: 'Timeout (ms)' },
  click: { label: 'Click', selector: true, value: '', timeoutLabel: 'Timeout (ms)' },
  type: { label: 'Type text', selector: true, value: 'Text', timeoutLabel: 'Timeout (ms)' },
  select: { label: 'Select option', selector: true, value: 'Option value', timeoutLabel: 'Timeout (ms)' },
  scroll: { label: 'Scroll down', selector: false, value: 'Screens (1-20)', timeoutLabel: 'Pause (ms)' },
  press: { label: 'Press key', selector: false, value: 'Key (e.g. Enter)', timeoutLabel: 'Timeout (ms)' },
};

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
  if (!sub) {
    if (request.method === 'POST') {
      if (!access.canEdit) return forbidden();
      return saveWatch(request, cms, env, watchId, jsonOnly);
    }
    return watchEditor(cms, env.VIEWS, watchId, url, jsonOnly, access);
  }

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
    flash: url.searchParams.get('flash') ?? '',
    canEdit: access.canEdit,
    canRun: access.canRun,
    newWatchHref: access.canEdit ? `${ADMIN_BASE}/watches/new` : '',
    watches: watches.map((watch) => ({
      id: watch.id,
      name: watch.name,
      url: watch.url,
      paused: watch.status === 'paused',
      fetchMode: watch.fetchMode === 'browser' ? 'Browser' : 'HTTP',
      targetPageType: watch.targetPageType,
      autoPublish: watch.autoPublish,
      interval: `${watch.intervalMinutes} min`,
      lastChecked: shortTime(watch.lastCheckedAt),
      lastStatus: watch.lastStatus,
      statusTone: statusTone(watch.lastStatus),
      changeCount: watch.changeCount,
      editHref: `${ADMIN_BASE}/watches/${watch.id}`,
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

  return redirect(withFlash(`${ADMIN_BASE}/watches/${page.id}`, 'Watch created — add the fields to capture.'));
}

// ── Editor ────────────────────────────────────────────────────────────────────

async function watchEditor(
  cms: CmsClient,
  views: Fetcher,
  watchId: number,
  url: URL,
  jsonOnly: boolean,
  access: WatchAdminAccess,
  run?: RunResult,
): Promise<Response> {
  const page = await cms.get(watchId).catch(() => null);
  if (!page) return notFound(views, jsonOnly);

  const meta = await cms.contentMeta();
  const watch = watchFromPage(page, meta.defaultLanguage);
  return adminView(
    views,
    watch.name || 'Watch',
    'watch-edit',
    editorData(watch, meta, url.searchParams.get('flash') ?? '', access, run),
    jsonOnly,
  );
}

function editorData(
  watch: Watch,
  meta: ContentMeta,
  flash: string,
  access: WatchAdminAccess,
  run?: RunResult,
): Record<string, unknown> {
  const fields = selectableFields(meta.fields[watch.targetPageType] ?? []);
  const knownPaths = new Set(fields.map((field) => field.path));
  // A row is padded in so the tables are never empty — an editor should see the
  // shape of a step / a field mapping without pressing anything first.
  const steps = watch.steps.length ? watch.steps : [];
  const mappings = watch.mappings.length ? watch.mappings : [blankMapping()];
  const blocked = readiness(watch);

  return {
    flash,
    canEdit: access.canEdit,
    canRun: access.canRun,
    canDelete: access.canDelete,
    watchesHref: `${ADMIN_BASE}/watches`,
    action: `${ADMIN_BASE}/watches/${watch.id}`,
    runAction: access.canRun ? `${ADMIN_BASE}/watches/${watch.id}/run` : '',
    previewAction: access.canRun ? `${ADMIN_BASE}/watches/${watch.id}/preview` : '',
    statusAction: access.canEdit ? `${ADMIN_BASE}/watches/${watch.id}/status` : '',
    deleteHref: access.canDelete ? `${ADMIN_BASE}/watches/${watch.id}/delete` : '',
    assetsBase: `${ADMIN_BASE}/assets`,

    id: watch.id,
    name: watch.name,
    notes: watch.notes,
    url: watch.url,
    paused: watch.status === 'paused',
    nextStatus: watch.status === 'paused' ? 'active' : 'paused',
    statusLabel: watch.status === 'paused' ? 'Resume' : 'Pause',
    isBrowser: watch.fetchMode === 'browser',
    userAgent: watch.userAgent,
    interval: watch.intervalMinutes,
    minInterval: MIN_INTERVAL_MINUTES,
    autoPublish: watch.autoPublish,
    targetParentId: watch.targetParentId || '',
    blocked,

    targetPageType: watch.targetPageType,
    pageTypes: meta.pageTypes
      .filter((pageType) => pageType !== WATCH_PAGE_TYPE)
      .map((pageType) => ({ value: pageType, selected: pageType === watch.targetPageType })),
    hasFields: fields.length > 0,
    targetPageHref: watch.targetPageId ? `/admin/pages/${watch.targetPageId}/edit` : '',
    targetPageId: watch.targetPageId,

    steps: steps.map((step, index) => stepRow(step, index)),
    stepActions: STEP_ACTIONS.map((action) => ({ value: action, label: STEP_HINTS[action].label })),

    mappings: mappings.map((mapping, index) => mappingRow(mapping, index, fields, knownPaths)),
    extractKinds: EXTRACT_KINDS,
    transforms: TRANSFORMS,

    lastStatus: watch.lastStatus,
    statusTone: statusTone(watch.lastStatus),
    lastChecked: shortTime(watch.lastCheckedAt),
    lastChanged: shortTime(watch.lastChangedAt),
    lastError: watch.lastError,
    runCount: watch.runCount,
    changeCount: watch.changeCount,
    lastValues: Object.entries(watch.lastValues).map(([field, value]) => ({
      field: fieldLabel(field),
      value: truncate(value, 400),
    })),

    run: run ? runPanel(run) : null,
  };
}

function stepRow(step: WatchStep, index: number): Record<string, unknown> {
  const hint = STEP_HINTS[step.action];
  return {
    index,
    actions: STEP_ACTIONS.map((action) => ({
      value: action,
      label: STEP_HINTS[action].label,
      selected: action === step.action,
    })),
    selector: step.selector,
    usesSelector: hint.selector,
    value: step.value,
    valueLabel: hint.value,
    usesValue: hint.value !== '',
    timeout: step.timeout,
    timeoutLabel: hint.timeoutLabel,
    removeOp: `step-del-${index}`,
  };
}

function mappingRow(
  mapping: WatchMapping,
  index: number,
  fields: ReturnType<typeof selectableFields>,
  knownPaths: Set<string>,
): Record<string, unknown> {
  return {
    index,
    selector: mapping.selector,
    extracts: EXTRACT_KINDS.map((kind) => ({ value: kind, selected: kind === mapping.extract })),
    usesAttribute: mapping.extract === 'attr',
    attribute: mapping.attribute,
    fields: fields.map((field) => ({
      value: field.path,
      label: fieldLabel(field.path),
      selected: field.path === mapping.field,
    })),
    field: mapping.field,
    // A mapping can outlive the page type it was written against; saying so is
    // more useful than silently dropping the row's value at run time.
    fieldMissing: mapping.field !== '' && !knownPaths.has(mapping.field),
    matchIndex: mapping.index,
    multiples: [
      { value: '', label: 'One match', selected: !mapping.multiple },
      { value: '1', label: 'All matches', selected: mapping.multiple },
    ],
    separator: mapping.separator === '\n' ? '\\n' : mapping.separator,
    transformOptions: TRANSFORMS.map((transform) => ({
      value: transform,
      selected: transform === mapping.transform,
    })),
    removeOp: `map-del-${index}`,
  };
}

function runPanel(run: RunResult): Record<string, unknown> {
  return {
    status: run.status,
    tone: statusTone(run.status),
    message: run.message,
    error: run.error,
    preview: run.status === 'preview',
    published: run.published,
    publishError: run.publishError,
    finalUrl: run.finalUrl,
    changedFields: run.changedFields.map(fieldLabel).join(', '),
    values: Object.entries(run.values).map(([field, value]) => ({
      field: fieldLabel(field),
      matches: run.matches[field] ?? 0,
      empty: value === '',
      value: truncate(value, 400),
    })),
    steps: run.steps.map((step) => ({
      action: step.action,
      detail: truncate(step.detail, 120),
      ok: step.ok,
      error: step.error ?? '',
    })),
  };
}

// ── Save ──────────────────────────────────────────────────────────────────────

/**
 * Saves the whole editor form, then applies the row operation that was pressed.
 *
 * Saving first is what makes no-JS add/remove safe: pressing "Add field" never
 * costs the editor the text they just typed into the other rows.
 */
async function saveWatch(
  request: Request,
  cms: CmsClient,
  env: AdminEnv,
  watchId: number,
  jsonOnly: boolean,
): Promise<Response> {
  const page = await cms.get(watchId).catch(() => null);
  if (!page) return notFound(env.VIEWS, jsonOnly);

  const meta = await cms.contentMeta();
  const current = watchFromPage(page, meta.defaultLanguage);
  const saved = await persistForm(request, cms, watchId, current, meta);
  return redirect(withFlash(`${ADMIN_BASE}/watches/${watchId}`, saved.flash));
}

/**
 * Writes the editor form onto the watch and reports what the pressed button
 * did. Shared by Save, Save & preview and Save & run, so the three buttons can
 * never disagree about how the form is read.
 */
async function persistForm(
  request: Request,
  cms: CmsClient,
  watchId: number,
  current: Watch,
  meta: ContentMeta,
): Promise<{ watch: Watch; flash: string }> {
  const form = await request.formData();

  const steps = readSteps(form);
  const mappings = readMappings(form);
  const op = str(form, 'op');

  if (op === 'step-add') steps.push(blankStep());
  if (op === 'map-add') mappings.push(blankMapping());
  const removedStep = op.startsWith('step-del-') ? Number(op.slice('step-del-'.length)) : -1;
  if (removedStep >= 0) steps.splice(removedStep, 1);
  const removedMapping = op.startsWith('map-del-') ? Number(op.slice('map-del-'.length)) : -1;
  if (removedMapping >= 0) mappings.splice(removedMapping, 1);

  const name = str(form, 'name').trim() || current.name;
  const next: Watch = {
    ...current,
    name,
    notes: str(form, 'notes'),
    url: str(form, 'url').trim(),
    fetchMode: str(form, 'fetch_mode') === 'browser' ? 'browser' : 'http',
    intervalMinutes: intervalFrom(str(form, 'interval')),
    userAgent: str(form, 'user_agent').trim(),
    targetPageType: str(form, 'target_page_type').trim(),
    targetParentId: positiveInt(str(form, 'target_parent_id')),
    autoPublish: str(form, 'auto_publish') !== '',
    steps,
    mappings,
  };

  await cms.update(watchId, { name, lect: definitionLect(next, meta.defaultLanguage) });

  const flash = op === 'step-add' ? 'Step added.'
    : op === 'map-add' ? 'Field added.'
    : removedStep >= 0 ? 'Step removed.'
    : removedMapping >= 0 ? 'Field removed.'
    : 'Saved.';
  return { watch: next, flash };
}

function readSteps(form: FormData): WatchStep[] {
  const actions = form.getAll('step_action').map(String);
  const selectors = form.getAll('step_selector').map(String);
  const values = form.getAll('step_value').map(String);
  const timeouts = form.getAll('step_timeout').map(String);

  return actions.map((action, index) => ({
    action: (STEP_ACTIONS as string[]).includes(action) ? action as StepAction : 'wait',
    selector: (selectors[index] ?? '').trim(),
    value: values[index] ?? '',
    timeout: timeoutFrom(timeouts[index]),
  }));
}

function readMappings(form: FormData): WatchMapping[] {
  const selectors = form.getAll('map_selector').map(String);
  const extracts = form.getAll('map_extract').map(String);
  const attributes = form.getAll('map_attribute').map(String);
  const fields = form.getAll('map_field').map(String);
  const indexes = form.getAll('map_index').map(String);
  const multiples = form.getAll('map_multiple').map(String);
  const separators = form.getAll('map_separator').map(String);
  const transforms = form.getAll('map_transform').map(String);

  return selectors.map((selector, index) => {
    const extract = extracts[index] ?? 'text';
    const transform = transforms[index] ?? 'none';
    const separator = separators[index] ?? '';
    return {
      selector: selector.trim(),
      extract: (EXTRACT_KINDS as string[]).includes(extract) ? extract as ExtractKind : 'text',
      attribute: (attributes[index] ?? '').trim(),
      field: (fields[index] ?? '').trim(),
      index: indexFrom(indexes[index]),
      multiple: (multiples[index] ?? '') !== '',
      // `\n` is typed as an escape because a newline cannot be entered into a
      // single-line input.
      separator: separator === '\\n' || separator === '' ? '\n' : separator,
      transform: (TRANSFORMS as string[]).includes(transform) ? transform as Transform : 'none',
    };
  });
}

// ── Actions ───────────────────────────────────────────────────────────────────

/**
 * "Run now" / "Preview" from the editor, which post the whole form.
 *
 * The form is saved before the run, so what an editor sees on screen is what
 * gets fetched — the alternative (running the last saved definition) makes the
 * preview button lie about the selector just typed. The index page's bare Run
 * button posts no form fields and simply runs what is stored.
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
  let watch = watchFromPage(page, meta.defaultLanguage);

  const form = await request.clone().formData().catch(() => null);
  if (form && form.has('map_selector') && access.canEdit) {
    watch = (await persistForm(request, cms, watchId, watch, meta)).watch;
  }

  // Deliberately not forced: pressing Run should answer "did this link change?"
  // honestly, and forcing would report every manual run as a change and inflate
  // the watch's change count.
  const result = await runWatch(cms, env, watch, meta, { dryRun, actingUserId: actingUser });

  // Re-read: the run wrote the watch's own bookkeeping, and the editor should
  // show the counters the run just produced rather than the copy above.
  return watchEditor(cms, env.VIEWS, watchId, new URL('https://local/'), jsonOnly, access, result);
}

async function toggleStatus(request: Request, cms: CmsClient, watchId: number): Promise<Response> {
  const form = await request.formData();
  const status = str(form, 'status') === 'paused' ? 'paused' : 'active';
  await cms.update(watchId, { lect: { status } });
  return redirect(withFlash(
    `${ADMIN_BASE}/watches/${watchId}`,
    status === 'paused' ? 'Watch paused.' : 'Watch resumed.',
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
    cancelHref: `${ADMIN_BASE}/watches/${watchId}`,
    targetPageHref: watch.targetPageId ? `/admin/pages/${watch.targetPageId}/edit` : '',
  }, jsonOnly);
}

async function deleteWatch(cms: CmsClient, watchId: number): Promise<Response> {
  // Only the watch goes. The page it produced is ordinary content by now — an
  // editor may have written on top of it, and it may well be published.
  await cms.remove(watchId);
  return redirect(withFlash(`${ADMIN_BASE}/watches`, 'Watch deleted. The page it produced was kept.'));
}

// ── Shared ────────────────────────────────────────────────────────────────────

export function cmsUnavailableView(views: Fetcher, error: unknown, jsonOnly: boolean): Promise<Response> {
  const notConfigured = error instanceof CmsNotConfiguredError;
  return adminView(views, 'Media watch', 'error', {
    heading: notConfigured ? 'Cannot reach the CMS' : 'The CMS refused the request',
    message: cmsErrorMessage(error),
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
function cmsErrorMessage(error: unknown): string {
  if (error instanceof CmsNotConfiguredError) {
    return 'This plugin Worker has no CMS connection configured.';
  }
  if (!(error instanceof CmsApiError)) {
    return `Could not reach the CMS: ${error instanceof Error ? error.message : String(error)}`;
  }

  const reply = `The CMS replied ${error.status} ${error.code}.`;
  if (error.status === 403 || error.code === 'forbidden_page_type') {
    return `${reply} Media Watch needs read and write approval for the page types it targets — check Plugins → Media Watch → Page types.`;
  }
  if (error.code === 'limit_exceeded') {
    return `${reply} A configured limit has been reached, so nothing was saved. Remove some watches, or ask an administrator to raise the limit under Plugins → Limits.`;
  }
  if (error.code === 'version_conflict') {
    return `${reply} The page changed while this was being saved. Reload and try again — and if this happens on every save, the host CMS needs the plugin-API update fix (its row-count check treats a written update as a conflict).`;
  }
  if (error.status === 404) {
    return `${reply} The page this refers to no longer exists.`;
  }
  return reply;
}

function notFound(views: Fetcher, jsonOnly: boolean): Promise<Response> {
  return adminView(views, 'Not found', 'error', {
    heading: 'Not found',
    message: 'That watch no longer exists.',
  }, jsonOnly);
}

function blankStep(): WatchStep {
  return { action: 'wait_for_selector', selector: '', value: '', timeout: 5000 };
}

function blankMapping(): WatchMapping {
  return { selector: '', extract: 'text', attribute: '', field: '', index: 0, multiple: false, separator: '\n', transform: 'none' };
}

function str(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value : '';
}

function withFlash(path: string, message: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}flash=${encodeURIComponent(message)}`;
}

function shortTime(value: string): string {
  return value ? value.replace('T', ' ').slice(0, 16) : '';
}

/** Maps a run status onto the badge colours the host stylesheet already emits. */
function statusTone(status: string): string {
  if (status === 'changed') return 'green';
  if (status === 'error') return 'red';
  if (status === 'skipped') return 'yellow';
  return 'gray';
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
