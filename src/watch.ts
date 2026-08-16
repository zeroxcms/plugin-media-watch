// ============================================================
// The watch record — the one place that knows how a `media_watch` page's lect
// maps to the object the rest of the plugin works with.
//
// Two host behaviours shape this file:
//
//  * `blueprintToLect` seeds every nested block with one EMPTY item, and merges
//    it *under* whatever a plugin creates. So a freshly created watch already
//    carries `step: [{}]` and `mapping: [{}]`, and counting raw items would
//    report steps that do not exist. Everything is read through `realItems`,
//    which drops rows with nothing actually filled in.
//  * The host merges an incoming lect into the stored one, and merges arrays
//    *index-wise* while taking the incoming array's length. Truncation works,
//    but a key omitted from an item keeps its old value — so `toLect` always
//    writes every key of every item, blank included.
// ============================================================

import { attr, items, localized, type CmsPage } from './cms';

export type WatchStatus = 'active' | 'paused';
export type FetchMode = 'http' | 'browser';

/** One action performed on the page before the content is captured. */
export type StepAction =
  | 'goto'
  | 'wait'
  | 'wait_for_selector'
  | 'click'
  | 'type'
  | 'select'
  | 'scroll'
  | 'press';

/** What a mapping pulls out of the elements its selector matched. */
export type ExtractKind = 'text' | 'html' | 'attr' | 'count';

export type Transform = 'none' | 'lower' | 'upper' | 'number' | 'strip_tags';

export const STEP_ACTIONS: StepAction[] = [
  'goto',
  'wait',
  'wait_for_selector',
  'click',
  'type',
  'select',
  'scroll',
  'press',
];

export const EXTRACT_KINDS: ExtractKind[] = ['text', 'html', 'attr', 'count'];

export const TRANSFORMS: Transform[] = ['none', 'lower', 'upper', 'number', 'strip_tags'];

/** Sweep granularity: a watch is never polled more often than the cron runs. */
export const MIN_INTERVAL_MINUTES = 5;
export const DEFAULT_INTERVAL_MINUTES = 60;

/** Language code → field path → extracted value. */
export type LanguageValues = Record<string, Record<string, string>>;

/**
 * One existing page bound to one match index.
 *
 * A source page that lists several items — seven services, each with its own
 * heading and price — can keep a CMS page per item up to date from a single
 * fetch. The index is the position in the selector's match list, the same
 * numbering a mapping row uses.
 */
export interface WatchTarget {
  index: number;
  pageId: number;
}

/** One language's source page. */
export interface WatchSource {
  /** CMS language code, e.g. `en` or `zh-hant`. */
  language: string;
  url: string;
}

export interface WatchStep {
  action: StepAction;
  /** CSS selector for click / type / select / wait_for_selector. */
  selector: string;
  /**
   * URL for `goto`, text for `type`, option value for `select`, key for
   * `press`, and the maximum number of passes for `scroll` (which stops early
   * once the page stops growing).
   */
  value: string;
  /** Milliseconds — the wait for `wait`, the timeout for everything else. */
  timeout: number;
}

/** Where a mapping reads from. */
export type MappingSource = 'dom' | 'json';

export const MAPPING_SOURCES: MappingSource[] = ['dom', 'json'];

export interface WatchMapping {
  /**
   * A CSS selector when `source` is `dom`, a JSONPath when it is `json`
   * (`$.data.services[*].name`).
   */
  selector: string;
  source: MappingSource;
  /**
   * Substring of the response URL to read from, for `json` mappings. Blank
   * takes the first captured response the path matches in.
   */
  from: string;
  extract: ExtractKind;
  /** Attribute name when `extract` is `attr` (href, src, content, …). */
  attribute: string;
  /** Target field: a blueprint path, or `$name` / `$slug` for page columns. */
  field: string;
  /**
   * Which match to take when `multiple` is false, indexed like the
   * `querySelectorAll` result the selector describes: 0 is the first match, and
   * a negative index counts back from the end (-1 is the last).
   */
  index: number;
  /** Keep every match rather than only the one at `index`. */
  multiple: boolean;
  /** Joiner for multiple matches. */
  separator: string;
  transform: Transform;
}

export interface Watch {
  id: number;
  name: string;
  slug: string;
  status: WatchStatus;
  url: string;
  fetchMode: FetchMode;
  /**
   * Extra languages to fetch, beyond `url`, which is always the default
   * language's page. Localized fields are filled per language from these; a
   * non-localized field only ever takes the default language's value.
   */
  sources: WatchSource[];
  intervalMinutes: number;
  userAgent: string;
  targetPageType: string;
  /** Draft page this watch keeps up to date; 0 until the first run creates it. */
  targetPageId: number;
  /** Optional parent for the created target page. */
  targetParentId: number;
  /**
   * Existing pages bound to match indexes. When any are set, the watch updates
   * those pages instead of its single `targetPageId`, and each mapping reads
   * its value at that row's index.
   */
  targets: WatchTarget[];
  autoPublish: boolean;
  notes: string;
  steps: WatchStep[];
  mappings: WatchMapping[];
  lastCheckedAt: string;
  lastChangedAt: string;
  lastStatus: string;
  lastError: string;
  lastHash: string;
  /** Language → field path → value, as of the last successful extraction. */
  lastValues: LanguageValues;
  runCount: number;
  changeCount: number;
}

// ── Reading ───────────────────────────────────────────────────────────────────

/**
 * @param options.keepBlankRows keeps rows `realItems` would drop. The editor
 *   needs them: the host's `item-add` appends a row of blueprint defaults —
 *   every field blank — so filtering here would make "Add step" look like it
 *   did nothing. Everything that *runs* a watch keeps the filter.
 */
export function watchFromPage(
  page: CmsPage,
  defaultLanguage = 'en',
  options: { keepBlankRows?: boolean } = {},
): Watch {
  const lect = page.lect ?? {};
  const rows = options.keepBlankRows ? (entries: Array<Record<string, unknown>>) => entries : realItems;
  return {
    id: page.id,
    // The blueprint carries a localized `name` for translated display, but the
    // page column is what the admin lists and what the host keeps unique.
    name: page.name || localized(lect, 'name', defaultLanguage),
    slug: page.slug,
    status: attr(lect, 'status') === 'paused' ? 'paused' : 'active',
    url: attr(lect, 'url').trim(),
    fetchMode: attr(lect, 'fetch_mode') === 'browser' ? 'browser' : 'http',
    sources: rows(items(lect, 'source')).map(sourceFromItem),
    intervalMinutes: intervalFrom(attr(lect, 'interval')),
    userAgent: attr(lect, 'user_agent').trim(),
    targetPageType: attr(lect, 'target_page_type').trim(),
    targetPageId: positiveInt(attr(lect, 'target_page_id')),
    targetParentId: positiveInt(attr(lect, 'target_parent_id')),
    autoPublish: isTrue(attr(lect, 'auto_publish')),
    targets: rows(items(lect, 'target')).map(targetFromItem),
    notes: localized(lect, 'notes', defaultLanguage),
    steps: rows(items(lect, 'step')).map(stepFromItem),
    mappings: rows(items(lect, 'mapping')).map(mappingFromItem),
    lastCheckedAt: attr(lect, 'last_checked_at'),
    lastChangedAt: attr(lect, 'last_changed_at'),
    lastStatus: attr(lect, 'last_status'),
    lastError: attr(lect, 'last_error'),
    lastHash: attr(lect, 'last_hash'),
    lastValues: parseValues(attr(lect, 'last_values'), defaultLanguage),
    runCount: positiveInt(attr(lect, 'run_count')),
    changeCount: positiveInt(attr(lect, 'change_count')),
  };
}

/**
 * Item rows this plugin actually wrote.
 *
 * `blueprintToLect` seeds one item into every nested block on page create, with
 * *every* field set to `''`, and merges it under whatever the plugin created —
 * so counting raw rows reports a step and a field nobody configured.
 *
 * The test is therefore "does this row carry any value at all", not "is the
 * selector filled in". A row the editor just added is blank in the fields a
 * person types into, but never blank overall: `definitionLect` always stamps
 * `extract`, `transform` and `index` with real defaults. Testing the typed-in
 * fields instead would throw away every freshly added row on the way back —
 * pressing "Add field" would appear to do nothing at all.
 */
function realItems(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.filter((row) => Object.entries(row).some(([key, value]) => {
    // Underscore keys are the host's own item metadata, not author content, and
    // a seeded row carries `_weight: 0` — which stringifies to "0" and would
    // make every empty row look filled in.
    if (key.startsWith('_')) return false;
    return String(value ?? '').trim() !== '';
  }));
}

function targetFromItem(row: Record<string, unknown>): WatchTarget {
  return {
    index: indexFrom(row.index),
    pageId: positiveInt(row.page_id),
  };
}

function sourceFromItem(row: Record<string, unknown>): WatchSource {
  return {
    language: String(row.language ?? '').trim(),
    url: String(row.url ?? '').trim(),
  };
}

function stepFromItem(row: Record<string, unknown>): WatchStep {
  const action = String(row.action ?? '').trim() as StepAction;
  return {
    action: STEP_ACTIONS.includes(action) ? action : 'wait',
    selector: String(row.selector ?? '').trim(),
    value: String(row.value ?? ''),
    timeout: timeoutFrom(row.timeout),
  };
}

function mappingFromItem(row: Record<string, unknown>): WatchMapping {
  const extract = String(row.extract ?? '').trim() as ExtractKind;
  const transform = String(row.transform ?? '').trim() as Transform;
  const source = String(row.source ?? '').trim() as MappingSource;
  return {
    selector: String(row.selector ?? '').trim(),
    source: MAPPING_SOURCES.includes(source) ? source : 'dom',
    from: String(row.from ?? '').trim(),
    extract: EXTRACT_KINDS.includes(extract) ? extract : 'text',
    attribute: String(row.attribute ?? '').trim(),
    field: String(row.field ?? '').trim(),
    index: indexFrom(row.index),
    multiple: isTrue(String(row.multiple ?? '')),
    separator: separatorFrom(row.separator),
    transform: TRANSFORMS.includes(transform) ? transform : 'none',
  };
}

/**
 * A newline cannot be typed into a single-line input, so the editor shows — and
 * the CMS save handler stores — the two-character escape `\n`. Watches written
 * before the editor moved onto the host's save handler hold a real newline, and
 * blank has always meant the default. All three read as one newline.
 */
function separatorFrom(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  if (raw === '' || raw === '\\n') return '\n';
  return raw;
}

// ── Writing ───────────────────────────────────────────────────────────────────

/**
 * The lect for the watch's *definition* — everything an editor controls.
 *
 * Run bookkeeping is deliberately absent so that saving the form never rolls
 * back a run that landed while the form was open; `runLect` writes those keys
 * on their own.
 */
export function definitionLect(watch: Omit<Watch, 'id' | 'slug'>, defaultLanguage = 'en'): Record<string, unknown> {
  return {
    status: watch.status,
    url: watch.url,
    fetch_mode: watch.fetchMode,
    interval: String(watch.intervalMinutes),
    user_agent: watch.userAgent,
    target_page_type: watch.targetPageType,
    target_page_id: watch.targetPageId ? String(watch.targetPageId) : '',
    target_parent_id: watch.targetParentId ? String(watch.targetParentId) : '',
    auto_publish: watch.autoPublish ? '1' : '',
    name: { [defaultLanguage]: watch.name },
    notes: { [defaultLanguage]: watch.notes },
    // Every key of every row, blank included: the host merges arrays item by
    // item, so an omitted key would silently keep the previous row's value.
    target: watch.targets.map((target) => ({
      index: String(target.index),
      page_id: target.pageId ? String(target.pageId) : '',
    })),
    source: watch.sources.map((source) => ({
      language: source.language,
      url: source.url,
    })),
    step: watch.steps.map((step) => ({
      action: step.action,
      selector: step.selector,
      value: step.value,
      timeout: String(step.timeout),
    })),
    mapping: watch.mappings.map((mapping) => ({
      selector: mapping.selector,
      source: mapping.source,
      from: mapping.from,
      extract: mapping.extract,
      attribute: mapping.attribute,
      field: mapping.field,
      index: String(mapping.index),
      multiple: mapping.multiple ? '1' : '',
      separator: mapping.separator,
      transform: mapping.transform,
    })),
  };
}

/** The lect patch recording one run's outcome. */
export function runLect(patch: {
  checkedAt: string;
  changedAt?: string;
  status: string;
  error?: string;
  hash?: string;
  values?: LanguageValues;
  targetPageId?: number;
  runCount: number;
  changeCount: number;
}): Record<string, unknown> {
  return {
    last_checked_at: patch.checkedAt,
    ...(patch.changedAt ? { last_changed_at: patch.changedAt } : {}),
    last_status: patch.status,
    last_error: patch.error ?? '',
    ...(patch.hash !== undefined ? { last_hash: patch.hash } : {}),
    ...(patch.values !== undefined ? { last_values: JSON.stringify(patch.values) } : {}),
    ...(patch.targetPageId ? { target_page_id: String(patch.targetPageId) } : {}),
    run_count: String(patch.runCount),
    change_count: String(patch.changeCount),
  };
}

// ── Scheduling ────────────────────────────────────────────────────────────────

/** How many language sources one watch may carry, the default included. */
export const MAX_SOURCE_LANGUAGES = 5;

/**
 * Every page this watch fetches, default language first.
 *
 * `url` is always the default language's source; the `source` rows add others.
 * Rows without both a language and a URL are unfinished and dropped, a language
 * is never fetched twice, and the default language cannot be redefined by a row
 * — otherwise a watch could quietly stop fetching its own primary link.
 */
export function watchSources(watch: Pick<Watch, 'url' | 'sources'>, defaultLanguage: string): WatchSource[] {
  const sources: WatchSource[] = [{ language: defaultLanguage, url: watch.url }];
  const seen = new Set([defaultLanguage]);
  for (const source of watch.sources) {
    if (!source.language || !source.url || seen.has(source.language)) continue;
    seen.add(source.language);
    sources.push(source);
  }
  return sources.slice(0, MAX_SOURCE_LANGUAGES);
}

/** Target rows that name a real page. */
export function activeTargets(watch: Pick<Watch, 'targets'>): WatchTarget[] {
  const seen = new Set<number>();
  return watch.targets.filter((target) => {
    if (target.pageId <= 0 || seen.has(target.index)) return false;
    seen.add(target.index);
    return true;
  });
}

/**
 * The mapping rows that can actually run: a selector to look for and a field to
 * put it in. A row missing either is an unfinished form row, not an instruction.
 */
export function activeMappings(watch: Pick<Watch, 'mappings'>): WatchMapping[] {
  return watch.mappings.filter((mapping) => mapping.selector !== '' && mapping.field !== '');
}

/**
 * Whether the sweep should fetch this watch now.
 *
 * A watch that has never run is always due; otherwise its own interval has to
 * have elapsed since the last *check* (not the last change), so a link that
 * never changes is still polled on schedule.
 */
export function isDue(watch: Watch, now = Date.now()): boolean {
  if (watch.status !== 'active') return false;
  if (!watch.url || !watch.targetPageType || activeMappings(watch).length === 0) return false;
  if (!watch.lastCheckedAt) return true;
  const last = Date.parse(watch.lastCheckedAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= watch.intervalMinutes * 60_000;
}

/** Why a watch cannot run yet, for the admin to see. Empty when it is ready. */
export function readiness(watch: Watch): string {
  return readinessReason(watch).message;
}

/**
 * Why a watch is not being checked, as a translation key plus its English.
 *
 * The key is what the admin UI renders (through the host's `t` filter); the
 * English travels with it as the fallback, and is what the run record and the
 * sweep's log line say.
 */
export function readinessReason(watch: Watch): { key: string; message: string } {
  const reason = (key: string, message: string) => ({ key: `plugins.media-watch.blocked.${key}`, message });
  if (!watch.url) return reason('no_url', 'No link to monitor yet.');
  if (!watch.targetPageType) return reason('no_page_type', 'No page type selected.');
  // A half-filled row is a mistake worth naming, and naming it comes first: it
  // is the likely reason there are no usable rows, and "No fields mapped yet"
  // would be baffling to someone looking at a row they just typed a selector
  // into. A wholly blank row is just an empty form row and says nothing.
  const halfFilled = watch.mappings.filter(
    (mapping) => (mapping.selector === '') !== (mapping.field === ''),
  );
  if (halfFilled.length) return reason('half_filled_mapping', 'Every field mapping needs both a selector and a target field.');
  if (activeMappings(watch).length === 0) return reason('no_mappings', 'No fields mapped yet.');
  const halfBound = watch.targets.filter((target) => target.pageId <= 0);
  if (halfBound.length && activeTargets(watch).length === 0) return reason('half_bound_target', 'Every mapped page row needs a page.');
  return { key: '', message: '' };
}

// ── Coercion ──────────────────────────────────────────────────────────────────

export function intervalFrom(value: unknown): number {
  const minutes = Math.floor(Number(value));
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_INTERVAL_MINUTES;
  return Math.max(MIN_INTERVAL_MINUTES, minutes);
}

export function timeoutFrom(value: unknown): number {
  const ms = Math.floor(Number(value));
  if (!Number.isFinite(ms) || ms <= 0) return 5000;
  return Math.min(30_000, ms);
}

/**
 * A match index. Blank and unparseable both mean "the first match", which is
 * what an editor who never touches the field expects; negatives are kept so
 * `-1` can mean "the last match".
 */
export function indexFrom(value: unknown): number {
  const index = Math.trunc(Number(value));
  return Number.isFinite(index) ? index : 0;
}

export function positiveInt(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function isTrue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * Reads the stored snapshot of the last run's values.
 *
 * Accepts the flat `{ field: value }` shape written before watches could have a
 * source per language, reading it as the default language's values — otherwise
 * upgrading would look like "everything changed" on the next run of every
 * existing watch.
 */
function parseValues(raw: string, defaultLanguage: string): LanguageValues {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

  const entries = Object.entries(parsed as Record<string, unknown>);
  const nested = entries.every(([, value]) => value !== null && typeof value === 'object' && !Array.isArray(value));
  if (!nested) {
    const flat: Record<string, string> = {};
    for (const [field, value] of entries) flat[field] = String(value ?? '');
    return { [defaultLanguage]: flat };
  }

  const out: LanguageValues = {};
  for (const [language, fields] of entries) {
    const map: Record<string, string> = {};
    for (const [field, value] of Object.entries(fields as Record<string, unknown>)) {
      map[field] = String(value ?? '');
    }
    out[language] = map;
  }
  return out;
}
