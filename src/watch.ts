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

export interface WatchStep {
  action: StepAction;
  /** CSS selector for click / type / select / wait_for_selector. */
  selector: string;
  /** URL for `goto`, text for `type`, option value for `select`, key for `press`. */
  value: string;
  /** Milliseconds — the wait for `wait`, the timeout for everything else. */
  timeout: number;
}

export interface WatchMapping {
  selector: string;
  extract: ExtractKind;
  /** Attribute name when `extract` is `attr` (href, src, content, …). */
  attribute: string;
  /** Target field: a blueprint path, or `$name` / `$slug` for page columns. */
  field: string;
  /** Keep every match rather than only the first. */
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
  intervalMinutes: number;
  userAgent: string;
  targetPageType: string;
  /** Draft page this watch keeps up to date; 0 until the first run creates it. */
  targetPageId: number;
  /** Optional parent for the created target page. */
  targetParentId: number;
  autoPublish: boolean;
  notes: string;
  steps: WatchStep[];
  mappings: WatchMapping[];
  lastCheckedAt: string;
  lastChangedAt: string;
  lastStatus: string;
  lastError: string;
  lastHash: string;
  /** Field path → value, as of the last successful extraction. */
  lastValues: Record<string, string>;
  runCount: number;
  changeCount: number;
}

// ── Reading ───────────────────────────────────────────────────────────────────

export function watchFromPage(page: CmsPage, defaultLanguage = 'en'): Watch {
  const lect = page.lect ?? {};
  return {
    id: page.id,
    // The blueprint carries a localized `name` for translated display, but the
    // page column is what the admin lists and what the host keeps unique.
    name: page.name || localized(lect, 'name', defaultLanguage),
    slug: page.slug,
    status: attr(lect, 'status') === 'paused' ? 'paused' : 'active',
    url: attr(lect, 'url').trim(),
    fetchMode: attr(lect, 'fetch_mode') === 'browser' ? 'browser' : 'http',
    intervalMinutes: intervalFrom(attr(lect, 'interval')),
    userAgent: attr(lect, 'user_agent').trim(),
    targetPageType: attr(lect, 'target_page_type').trim(),
    targetPageId: positiveInt(attr(lect, 'target_page_id')),
    targetParentId: positiveInt(attr(lect, 'target_parent_id')),
    autoPublish: isTrue(attr(lect, 'auto_publish')),
    notes: localized(lect, 'notes', defaultLanguage),
    steps: realItems(items(lect, 'step'), ['action']).map(stepFromItem),
    mappings: realItems(items(lect, 'mapping'), ['selector', 'field']).map(mappingFromItem),
    lastCheckedAt: attr(lect, 'last_checked_at'),
    lastChangedAt: attr(lect, 'last_changed_at'),
    lastStatus: attr(lect, 'last_status'),
    lastError: attr(lect, 'last_error'),
    lastHash: attr(lect, 'last_hash'),
    lastValues: parseValues(attr(lect, 'last_values')),
    runCount: positiveInt(attr(lect, 'run_count')),
    changeCount: positiveInt(attr(lect, 'change_count')),
  };
}

/**
 * Item rows that hold real data.
 *
 * A row counts only when at least one of `keys` is non-blank, which is what
 * separates an author's row from the empty one `blueprintToLect` seeds into
 * every nested block on page create.
 */
function realItems(
  rows: Array<Record<string, unknown>>,
  keys: string[],
): Array<Record<string, unknown>> {
  return rows.filter((row) => keys.some((key) => String(row[key] ?? '').trim() !== ''));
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
  return {
    selector: String(row.selector ?? '').trim(),
    extract: EXTRACT_KINDS.includes(extract) ? extract : 'text',
    attribute: String(row.attribute ?? '').trim(),
    field: String(row.field ?? '').trim(),
    multiple: isTrue(String(row.multiple ?? '')),
    separator: typeof row.separator === 'string' && row.separator !== '' ? row.separator : '\n',
    transform: TRANSFORMS.includes(transform) ? transform : 'none',
  };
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
    step: watch.steps.map((step) => ({
      action: step.action,
      selector: step.selector,
      value: step.value,
      timeout: String(step.timeout),
    })),
    mapping: watch.mappings.map((mapping) => ({
      selector: mapping.selector,
      extract: mapping.extract,
      attribute: mapping.attribute,
      field: mapping.field,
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
  values?: Record<string, string>;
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

/**
 * Whether the sweep should fetch this watch now.
 *
 * A watch that has never run is always due; otherwise its own interval has to
 * have elapsed since the last *check* (not the last change), so a link that
 * never changes is still polled on schedule.
 */
export function isDue(watch: Watch, now = Date.now()): boolean {
  if (watch.status !== 'active') return false;
  if (!watch.url || !watch.targetPageType || watch.mappings.length === 0) return false;
  if (!watch.lastCheckedAt) return true;
  const last = Date.parse(watch.lastCheckedAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= watch.intervalMinutes * 60_000;
}

/** Why a watch cannot run yet, for the admin to see. Empty when it is ready. */
export function readiness(watch: Watch): string {
  if (!watch.url) return 'No link to monitor yet.';
  if (!watch.targetPageType) return 'No page type selected.';
  if (watch.mappings.length === 0) return 'No fields mapped yet.';
  const unmapped = watch.mappings.filter((mapping) => !mapping.selector || !mapping.field);
  if (unmapped.length) return 'Every field mapping needs both a selector and a target field.';
  return '';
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

export function positiveInt(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function isTrue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function parseValues(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      out[key] = String(value ?? '');
    }
    return out;
  } catch {
    return {};
  }
}
