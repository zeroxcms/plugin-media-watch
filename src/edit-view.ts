// ============================================================
// The watch editor — the CMS's page editor for `media_watch` pages.
//
// Declared in the manifest as `editViews: ["media_watch"]`, so the host hands
// /admin/pages/:id/edit for a watch to this plugin: it POSTs the editor context
// to /__plugin/edit and wraps what comes back in the admin chrome (host
// `cms/src/plugins/edit-view.ts`). There is no second editor route to keep in
// step — a watch has exactly one edit URL, the same one every other page has.
//
// The editor is a VIEW, not a controller. Its form posts to `ctx.action` — the
// CMS's own save handler — using the host field-name grammar:
//
//   name, slug, page_type, weight, start, end, timezone, editors, return_to
//                                            page columns
//   @url @fetch_mode @interval @user_agent @target_page_type
//   @target_parent_id @auto_publish         page attributes
//   .notes|<lang>                           localized page field
//   .step[<j>]@action|@selector|@value|@timeout
//   .mapping[<j>]@selector|@source|@from|@extract|@attribute|@field
//               |@index|@multiple|@separator|@transform
//   .source[<j>]@language|@url  .target[<j>]@index|@page_id
//                                           item rows
//   action=update                           save
//   action=item-add:<item> / item-delete:<item>|<j>
//                                           add / remove a row, server-side
//
// So versioning, auto-publish, hooks and the co-authoring presence bar are the
// host's, unchanged, and this file never writes a watch definition itself.
//
// Adding and removing rows stays a full round-trip through the save handler:
// the editor works with no client JavaScript, and an add never discards what
// was typed into the other rows because the form is saved on the way through.
// ============================================================

import {
  ADMIN_BASE,
  CmsClient,
  WATCH_PAGE_TYPE,
  type CmsPage,
  type ContentMeta,
} from './cms';
import { fieldLabel, fieldLabelParts, selectableFields } from './fields';
import type { WatchAdminAccess } from './permissions';
import type { RunResult } from './run';
import {
  EXTRACT_KINDS,
  MAPPING_SOURCES,
  MAX_SOURCE_LANGUAGES,
  MIN_INTERVAL_MINUTES,
  STEP_ACTIONS,
  TRANSFORMS,
  readinessReason,
  watchFromPage,
  type LanguageValues,
  type StepAction,
  type ExtractKind,
  type Transform,
  type Watch,
  type WatchMapping,
  type WatchStep,
} from './watch';
import { adminView } from '@lionrockjs/worker-cms-plugin';
import { I18N, flashParts } from './i18n';

/** Editor context the CMS POSTs to /__plugin/edit (host plugins/edit-view.ts). */
export interface EditViewContext {
  mode: 'new' | 'edit';
  /** Form POST target — the CMS's own create/update handler. */
  action: string;
  backHref: string;
  language: string;
  pageType: string;
  page: {
    id: number | string;
    name: string;
    slug: string;
    pageType: string;
    weight: number;
    start?: string | null;
    end?: string | null;
    timezone?: string | null;
    editors?: string | null;
    /** Stringified lect JSON for the current/selected version. */
    lect: string;
  };
  flash?: string;
  errors?: string[];
}

/** How many existing pages the index→page picker offers. */
const PAGE_CHOICES = 200;

/**
 * What each step action actually uses, so the editor can label its inputs.
 *
 * Every label travels as a key AND its English text: the client's `t` filter
 * looks the key up in the catalog and falls back to the English, so a locale
 * that has not been translated yet reads correctly rather than showing a key.
 */
const STEP_HINTS: Record<StepAction, { label: string; selector: boolean; value: string; timeoutLabel: string }> = {
  goto: { label: 'Go to URL', selector: false, value: 'URL', timeoutLabel: 'Timeout (ms)' },
  wait: { label: 'Wait', selector: false, value: '', timeoutLabel: 'Wait (ms)' },
  wait_for_selector: { label: 'Wait for element', selector: true, value: '', timeoutLabel: 'Timeout (ms)' },
  click: { label: 'Click', selector: true, value: '', timeoutLabel: 'Timeout (ms)' },
  type: { label: 'Type text', selector: true, value: 'Text', timeoutLabel: 'Timeout (ms)' },
  select: { label: 'Select option', selector: true, value: 'Option value', timeoutLabel: 'Timeout (ms)' },
  scroll: { label: 'Scroll to bottom (infinite scroll)', selector: false, value: 'Max scrolls (blank = 10)', timeoutLabel: 'Pause each (ms)' },
  press: { label: 'Press key', selector: false, value: 'Key (e.g. Enter)', timeoutLabel: 'Timeout (ms)' },
};

/** English for the extraction kinds and transforms, shown as option labels. */
const EXTRACT_LABELS: Record<ExtractKind, string> = {
  text: 'text', html: 'html', attr: 'attribute', count: 'count',
};
const TRANSFORM_LABELS: Record<Transform, string> = {
  none: 'none', lower: 'lowercase', upper: 'UPPERCASE', number: 'number', strip_tags: 'strip tags',
};

/** Milliseconds label per step action — the timeout means different things. */
const STEP_TIMEOUT_KEYS: Record<StepAction, string> = {
  goto: 'timeout', wait: 'wait', wait_for_selector: 'timeout', click: 'timeout',
  type: 'timeout', select: 'timeout', scroll: 'pause_each', press: 'timeout',
};

/** Value-column label per step action, for the ones that use it. */
const STEP_VALUE_KEYS: Record<StepAction, string> = {
  goto: 'url', wait: '', wait_for_selector: '', click: '',
  type: 'text', select: 'option_value', scroll: 'max_scrolls', press: 'key',
};

/**
 * Renders the CMS's edit screen for a watch.
 *
 * A 404 here is not a failure: the host reads it as "I don't render this view"
 * and falls back to its built-in blueprint editor. That is deliberately what
 * the create screen gets — a new watch is made through the plugin's own
 * `watches/new` panel, which asks the three questions that matter and lets the
 * host create the page.
 */
export async function handleWatchEditView(
  request: Request,
  cms: CmsClient,
  views: Fetcher,
  access: WatchAdminAccess,
): Promise<Response> {
  const context = await request.json().catch(() => null) as EditViewContext | null;
  if (!context || context.pageType !== WATCH_PAGE_TYPE) return new Response('not found', { status: 404 });
  if (context.mode !== 'edit') return new Response('not found', { status: 404 });
  // Declining, not refusing: without media-watch permission the host renders
  // its own blueprint editor, which is gated on the CMS content permissions
  // that actually protect the page. A 403 here would only log an error and
  // land the same person on that same editor.
  if (!access.canView) return new Response('not found', { status: 404 });

  const meta = await cms.contentMeta();
  const watch = watchFromPage(pageFromContext(context), meta.defaultLanguage, { keepBlankRows: true });

  return adminView(views, watch.name || 'Watch', 'watch-edit', editorData({
    watch,
    meta,
    access,
    candidates: await targetCandidates(cms, watch),
    action: context.action,
    page: context.page,
    language: context.language || meta.defaultLanguage,
    flash: context.flash ?? '',
    errors: context.errors ?? [],
  }));
}

/**
 * The context's page as a CmsPage, so one reader (`watchFromPage`) covers both
 * the host's editor context and a page fetched over the plugin API.
 */
function pageFromContext(context: EditViewContext): CmsPage {
  let lect: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(context.page.lect || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) lect = parsed as Record<string, unknown>;
  } catch {
    lect = {};
  }
  return {
    id: Number(context.page.id) || 0,
    uuid: '',
    page_type: context.page.pageType,
    name: context.page.name,
    slug: context.page.slug,
    weight: context.page.weight,
    start: context.page.start ?? null,
    end: context.page.end ?? null,
    timezone: context.page.timezone ?? null,
    page_id: null,
    created_at: '',
    updated_at: '',
    lect,
  };
}

/**
 * Candidate pages for the index→page picker. Only fetched when a page type is
 * chosen, and best-effort: an unreadable type must not take the editor down
 * with it, it just leaves the picker empty.
 */
export async function targetCandidates(cms: CmsClient, watch: Watch): Promise<CmsPage[]> {
  if (!watch.targetPageType) return [];
  return cms.list(watch.targetPageType, { limit: PAGE_CHOICES }).then(
    (result) => result.pages,
    () => [],
  );
}

export interface EditorViewInput {
  watch: Watch;
  meta: ContentMeta;
  access: WatchAdminAccess;
  candidates: CmsPage[];
  /** The CMS save handler this form posts to. */
  action: string;
  page: Pick<EditViewContext['page'], 'id' | 'name' | 'slug' | 'weight' | 'start' | 'end' | 'timezone' | 'editors'>;
  language: string;
  flash?: string;
  errors?: string[];
  run?: RunResult;
  /** Set when the values on screen have not been saved (a preview run). */
  unsaved?: boolean;
}

export function editorData(input: EditorViewInput): Record<string, unknown> {
  const { watch, meta, access, candidates, page } = input;
  const fields = selectableFields(meta.fields[watch.targetPageType] ?? []);
  const knownPaths = new Set(fields.map((field) => field.path));
  const mappings = watch.mappings.length ? watch.mappings : [];
  const blocked = readinessReason(watch);

  const flash = flashParts(input.flash ?? '');
  return {
    flash: flash.message,
    flashKey: flash.key,
    errors: input.errors ?? [],
    unsaved: input.unsaved === true,
    canEdit: access.canEdit,
    canRun: access.canRun,
    canDelete: access.canDelete,
    watchesHref: `${ADMIN_BASE}/watches`,

    // The CMS's own save handler. Everything else on this screen is a plugin
    // action, and posts to the plugin's admin routes instead.
    action: input.action,
    runAction: access.canRun ? `${ADMIN_BASE}/watches/${watch.id}/run` : '',
    previewAction: access.canRun ? `${ADMIN_BASE}/watches/${watch.id}/preview` : '',
    statusAction: access.canEdit ? `${ADMIN_BASE}/watches/${watch.id}/status` : '',
    deleteHref: access.canDelete ? `${ADMIN_BASE}/watches/${watch.id}/delete` : '',
    assetsBase: `${ADMIN_BASE}/assets`,

    // Page columns the CMS save handler writes from this form. Posted as they
    // are: the handler stores exactly what it receives, so a column left out
    // of the form is a column cleared on every save.
    pageType: WATCH_PAGE_TYPE,
    slug: page.slug,
    weight: page.weight,
    startAt: page.start ?? '',
    endAt: page.end ?? '',
    timezone: page.timezone ?? '',
    editors: page.editors ?? '',
    language: input.language,

    id: watch.id,
    name: watch.name,
    notes: watch.notes,
    url: watch.url,
    paused: watch.status === 'paused',
    nextStatus: watch.status === 'paused' ? 'active' : 'paused',
    statusLabel: watch.status === 'paused' ? 'Resume' : 'Pause',
    statusLabelKey: watch.status === 'paused' ? `${I18N}.common.resume` : `${I18N}.common.pause`,
    isBrowser: watch.fetchMode === 'browser',
    userAgent: watch.userAgent,
    interval: watch.intervalMinutes,
    minInterval: MIN_INTERVAL_MINUTES,
    autoPublish: watch.autoPublish,
    targetParentId: watch.targetParentId || '',
    blocked: blocked.message,
    blockedKey: blocked.key,

    targetPageType: watch.targetPageType,
    pageTypes: meta.pageTypes
      .filter((pageType) => pageType !== WATCH_PAGE_TYPE)
      .map((pageType) => ({ value: pageType, selected: pageType === watch.targetPageType })),
    hasFields: fields.length > 0,
    targetPageHref: watch.targetPageId ? `/admin/pages/${watch.targetPageId}/edit` : '',
    targetPageId: watch.targetPageId,

    steps: watch.steps.map((step, index) => stepRow(step, index)),
    addStepAction: 'item-add:step',
    stepActions: STEP_ACTIONS.map((action) => ({ value: action, label: STEP_HINTS[action].label })),

    mappings: mappings.map((mapping, index) => mappingRow(mapping, index, fields, knownPaths)),
    addMappingAction: 'item-add:mapping',

    lastStatus: watch.lastStatus,
    lastStatusKey: runStatusKey(watch.lastStatus),
    statusTone: statusTone(watch.lastStatus),
    lastChecked: watch.lastCheckedAt,
    lastChanged: watch.lastChangedAt,
    lastError: watch.lastError,
    runCount: watch.runCount,
    changeCount: watch.changeCount,
    // Flattened for display, labelled by language only when there is more than
    // one — a single-language watch should not grow a column that never varies.
    lastValues: flattenStored(watch.lastValues),

    // Counts let a collapsed section say what is inside it without opening.
    stepCount: watch.steps.length,
    languageCount: watch.sources.length,
    targetCount: watch.targets.length,
    hasAdvancedSource: watch.userAgent !== '' || watch.notes !== '' || watch.sources.length > 0,
    hasAdvancedTarget: watch.targetParentId > 0 || watch.targets.length > 0,

    targets: targetRows(watch, candidates),
    addTargetAction: 'item-add:target',
    canAddPage: access.canEdit,
    hasCandidates: candidates.length > 0,
    sources: sourceRows(watch, meta),
    addSourceAction: 'item-add:source',
    canAddLanguage: access.canEdit && watch.sources.length < MAX_SOURCE_LANGUAGES - 1,
    defaultLanguage: meta.defaultLanguage,
    hasLanguages: meta.languages.length > 1,

    run: input.run ? runPanel(input.run) : null,
  };
}

function flattenStored(stored: LanguageValues): Array<Record<string, unknown>> {
  const languages = Object.keys(stored);
  const single = languages.length <= 1;
  const rows: Array<Record<string, unknown>> = [];
  for (const language of languages) {
    for (const [field, value] of Object.entries(stored[language])) {
      rows.push({
        ...labelParts(field),
        // A watch with one language does not grow a column that never varies.
        language: single ? '' : language,
        value: truncate(value, 400),
      });
    }
  }
  return rows;
}

/**
 * The index→page rows.
 *
 * A page the picker no longer lists (deleted, retyped, or past the fetch cap)
 * is kept as its own selected option rather than silently rebinding the row to
 * whatever sorts first — that would repoint a watch at the wrong page.
 */
function targetRows(watch: Watch, candidates: CmsPage[]): Array<Record<string, unknown>> {
  const known = new Set(candidates.map((page) => page.id));
  return watch.targets.map((target, row) => ({
    row,
    prefix: `.target[${row}]`,
    index: target.index,
    pageId: target.pageId,
    missingPage: target.pageId > 0 && !known.has(target.pageId),
    pages: candidates.map((page) => ({
      value: page.id,
      label: `${page.name} (#${page.id})`,
      selected: page.id === target.pageId,
    })),
    pageHref: target.pageId > 0 ? `/admin/pages/${target.pageId}/edit` : '',
    deleteAction: `item-delete:target|${row}`,
  }));
}

function sourceRows(watch: Watch, meta: ContentMeta): Array<Record<string, unknown>> {
  const others = meta.languages.filter((language) => language !== meta.defaultLanguage);
  return watch.sources.map((source, index) => ({
    index,
    prefix: `.source[${index}]`,
    url: source.url,
    languages: others.map((language) => ({ value: language, selected: language === source.language })),
    // A language the CMS no longer offers is kept visible rather than silently
    // reassigned to whatever happens to sort first.
    unknownLanguage: source.language !== '' && !others.includes(source.language),
    language: source.language,
    deleteAction: `item-delete:source|${index}`,
  }));
}

function stepRow(step: WatchStep, index: number): Record<string, unknown> {
  const hint = STEP_HINTS[step.action];
  return {
    index,
    prefix: `.step[${index}]`,
    actions: STEP_ACTIONS.map((action) => ({
      value: action,
      label: STEP_HINTS[action].label,
      labelKey: `${I18N}.step_action.${action}`,
      selected: action === step.action,
    })),
    selector: step.selector,
    usesSelector: hint.selector,
    value: step.value,
    valueLabel: hint.value,
    valueLabelKey: STEP_VALUE_KEYS[step.action] ? `${I18N}.step_value.${STEP_VALUE_KEYS[step.action]}` : '',
    usesValue: hint.value !== '',
    timeout: step.timeout,
    timeoutLabel: hint.timeoutLabel,
    timeoutLabelKey: `${I18N}.step_timing.${STEP_TIMEOUT_KEYS[step.action]}`,
    deleteAction: `item-delete:step|${index}`,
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
    prefix: `.mapping[${index}]`,
    selector: mapping.selector,
    isJson: mapping.source === 'json',
    sources: MAPPING_SOURCES.map((source) => ({
      value: source,
      label: source === 'json' ? 'JSON (API)' : 'HTML (CSS)',
      labelKey: `${I18N}.mapping_source.${source}`,
      selected: source === mapping.source,
    })),
    from: mapping.from,
    extracts: EXTRACT_KINDS.map((kind) => ({
      value: kind,
      label: EXTRACT_LABELS[kind],
      labelKey: `${I18N}.extract.${kind}`,
      selected: kind === mapping.extract,
    })),
    usesAttribute: mapping.extract === 'attr',
    attribute: mapping.attribute,
    fields: fields.map((field) => ({
      value: field.path,
      ...labelParts(field.path),
      selected: field.path === mapping.field,
    })),
    field: mapping.field,
    // A mapping can outlive the page type it was written against; saying so is
    // more useful than silently dropping the row's value at run time.
    fieldMissing: mapping.field !== '' && !knownPaths.has(mapping.field),
    // A one-line précis of the collapsed options, assembled by the view so each
    // piece can be translated: "attribute href · all matches · lowercase".
    summaryExtract: mapping.extract === 'attr' && mapping.attribute
      ? `${EXTRACT_LABELS.attr} ${mapping.attribute}`
      : EXTRACT_LABELS[mapping.extract],
    summaryExtractKey: mapping.extract === 'attr' && mapping.attribute ? '' : `${I18N}.extract.${mapping.extract}`,
    summaryAttribute: mapping.extract === 'attr' ? mapping.attribute : '',
    summaryMatches: mapping.multiple ? 'all matches' : `match ${mapping.index}`,
    summaryMatchesKey: mapping.multiple ? `${I18N}.summary.all_matches` : `${I18N}.summary.match_index`,
    summaryTransform: mapping.transform === 'none' ? '' : TRANSFORM_LABELS[mapping.transform],
    summaryTransformKey: mapping.transform === 'none' ? '' : `${I18N}.transform.${mapping.transform}`,
    matchIndex: mapping.index,
    multiples: [
      { value: '', label: 'One match', labelKey: `${I18N}.matches.one`, selected: !mapping.multiple },
      { value: '1', label: 'All matches', labelKey: `${I18N}.matches.all`, selected: mapping.multiple },
    ],
    // A real newline cannot be typed into a single-line input, so it is shown
    // — and stored — as the escape the editor types.
    separator: mapping.separator === '\n' ? '\\n' : mapping.separator,
    transformOptions: TRANSFORMS.map((transform) => ({
      value: transform,
      label: TRANSFORM_LABELS[transform],
      labelKey: `${I18N}.transform.${transform}`,
      selected: transform === mapping.transform,
    })),
    deleteAction: `item-delete:mapping|${index}`,
  };
}

function runPanel(run: RunResult): Record<string, unknown> {
  return {
    status: run.status,
    statusKey: runStatusKey(run.status),
    tone: statusTone(run.status),
    // The message travels as a key plus the English it was built from, and the
    // two numbers the plural forms need — the view interpolates them, because
    // word order around a count is not the same in every language.
    message: run.message,
    messageKey: run.messageKey,
    count: run.messageCount,
    created: run.messageCreated,
    publishNote: run.publishNote,
    publishNoteKey: run.publishNoteKey,
    error: run.error,
    preview: run.status === 'preview',
    published: run.published,
    publishError: run.publishError,
    changedFields: run.changedFields.join(', '),
    // One block per language source, so a translated watch shows which page
    // produced which value instead of merging them into one ambiguous table.
    multilingual: run.languages.length > 1,
    languages: run.languages.map((entry) => ({
      language: entry.language,
      url: entry.url,
      finalUrl: entry.finalUrl,
      error: entry.error,
      // One block per destination page when the watch maps pages to indexes,
      // so it is obvious which page each value is headed for.
      jsonSources: entry.jsonSources,
      hasJsonSources: entry.jsonSources.length > 0,
      multiTarget: entry.targets.length > 1,
      targets: entry.targets.map((target) => ({
        index: target.index,
        pageId: target.pageId,
        values: Object.entries(target.values).map(([field, value]) => ({
          ...labelParts(field),
          matches: target.matches[field] ?? 0,
          empty: value === '',
          value: truncate(value, 400),
        })),
      })),
      steps: entry.steps.map((step) => ({
        action: step.action,
        detail: truncate(step.detail, 120),
        ok: step.ok,
        error: step.error ?? '',
      })),
    })),
  };
}

/**
 * A field's display label for a view: the English, its key, and the parameter
 * the message interpolates. Named `field*` so one Liquid snippet reads them
 * the same way wherever a field is listed.
 */
function labelParts(path: string): { field: string; fieldKey: string; fieldParam: string } {
  const parts = fieldLabelParts(path);
  return { field: parts.label, fieldKey: parts.key, fieldParam: parts.param };
}

/** A run status word — `changed`, `error`, … — as a translation key. */
export function runStatusKey(status: string): string {
  return status ? `${I18N}.run_status.${status}` : '';
}

/** Maps a run status onto the badge colours the host stylesheet already emits. */
export function statusTone(status: string): string {
  if (status === 'changed') return 'green';
  if (status === 'error') return 'red';
  if (status === 'skipped') return 'yellow';
  return 'gray';
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
