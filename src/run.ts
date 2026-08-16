// ============================================================
// One run of one watch: fetch → extract → compare → update the draft.
//
// The comparison is over the *extracted values*, not the fetched page. A page
// full of ad slots, CSRF tokens and "generated at" stamps changes on every
// fetch; the fields the editor mapped are the only thing whose change should
// produce a new draft — and hashing exactly what gets written is also what
// makes "changed" mean "the draft will differ".
// ============================================================

import { CmsApiError, type CmsClient, type ContentMeta, type CmsPage } from './cms';
import { buildPagePatch } from './fields';
import { FetchFailedError, fetchWatchContent, type StepLog } from './fetcher';
import { applyTransform, chooseValue, extractFromHtml, mergeExtractResults, type ExtractRequest, type ExtractResult } from './extract';
import { jsonPathIsValid, queryJsonPath } from './jsonpath';
import type { JsonResponse } from './fetcher';
import {
  activeMappings,
  activeTargets,
  runLect,
  readinessReason,
  watchSources,
  type LanguageValues,
  type Watch,
} from './watch';
import type { BrowserWorker } from '@cloudflare/puppeteer';

export type RunStatus = 'changed' | 'unchanged' | 'preview' | 'skipped' | 'error';

/**
 * Total time all of a run's page fetches may take, shared between its
 * languages. One language keeps the full browser session; several divide it,
 * so adding a translation slows a run down rather than pushing it past the
 * Worker's own budget.
 */
const TOTAL_FETCH_BUDGET_MS = 100_000;

/**
 * One page this run writes, and the match index that feeds it.
 *
 * A watch with no mapped pages has exactly one of these, with `index` null,
 * meaning "each mapping uses the index on its own row". A watch that maps
 * pages to indexes has one per row, and the row's index overrides every
 * single-match mapping — the mapping rows then describe the *shape* of one
 * item, and the index says which item.
 */
export interface RunTarget {
  /** Key used in the stored snapshot; '' for the single-page case. */
  key: string;
  index: number | null;
  pageId: number;
  values: Record<string, string>;
  matches: Record<string, number>;
}

/** What one language's source page produced. */
export interface LanguageRun {
  language: string;
  url: string;
  finalUrl: string;
  values: Record<string, string>;
  matches: Record<string, number>;
  /** Per destination page, when the watch maps pages to indexes. */
  targets: RunTarget[];
  /** URLs of the JSON responses the page fetched, for building JSON mappings. */
  jsonSources: string[];
  steps: StepLog[];
  /** Empty when this language fetched and extracted cleanly. */
  error: string;
}

/** Translation-key prefix for the outcome messages below. */
const MESSAGE_PREFIX = 'plugins.media-watch.run';

export interface RunResult {
  status: RunStatus;
  /** Human-readable outcome, shown in the admin and logged by the sweep. */
  message: string;
  /**
   * The same outcome as a translation key, so the admin can render it in the
   * signed-in editor's language. `message` is its English fallback, and the two
   * counts below are interpolated by the view rather than by this file — the
   * word order around a count differs by language.
   */
  messageKey: string;
  messageCount: number;
  messageCreated: number;
  /** Auto-publish outcome, appended after the message. Blank when not published. */
  publishNote: string;
  publishNoteKey: string;
  error: string;
  /** One entry per language source, default language first. */
  languages: LanguageRun[];
  /** The default language's values — what non-localized fields are written from. */
  values: Record<string, string>;
  /** The default language's match counts. */
  matches: Record<string, number>;
  /** `field` or `field (language)` for every value that differs from last run. */
  changedFields: string[];
  targetPageId: number;
  targetPageCreated: boolean;
  /** Pages this run wrote, when it maps several. */
  writtenPageIds: number[];
  published: boolean;
  publishError: string;
  steps: StepLog[];
  finalUrl: string;
}

export interface RunEnv {
  BROWSER?: BrowserWorker;
}

export interface RunOptions {
  /** Extract and report, but write nothing — the editor's "Preview" button. */
  dryRun?: boolean;
  /** Ignore the stored hash and rewrite the draft even if nothing changed. */
  force?: boolean;
  /** Attribution for the CMS audit trail on the pages this run writes. */
  actingUserId?: string;
}

export async function runWatch(
  cms: CmsClient,
  env: RunEnv,
  watch: Watch,
  meta: ContentMeta,
  options: RunOptions = {},
): Promise<RunResult> {
  const startedAt = new Date().toISOString();
  const blocked = readinessReason(watch);
  if (blocked.message) {
    return finish(cms, watch, blank({ status: 'skipped', message: blocked.message, messageKey: blocked.key }), startedAt, options);
  }

  // Unfinished rows are skipped rather than run: an empty selector matches
  // nothing and an empty field has nowhere to go, so including them would only
  // add a blank value under a blank field name.
  const mappings = activeMappings(watch);
  const requests: ExtractRequest[] = mappings.map((mapping, row) => ({
    key: String(row),
    selector: mapping.selector,
    extract: mapping.extract,
    attribute: mapping.attribute,
    index: mapping.index,
    multiple: mapping.multiple,
    separator: mapping.separator,
    transform: mapping.transform,
  }));

  // Each language is its own page fetch. They run in sequence, sharing one
  // budget, because a browser session is metered and several at once would be
  // both slower per session and harder to reason about when one fails.
  // One row per destination page. With no mapped pages this is a single
  // destination using each mapping's own index — the original behaviour.
  const bound = activeTargets(watch);
  const destinations = bound.length
    ? bound.map((target) => ({ key: String(target.index), index: target.index, pageId: target.pageId }))
    : [{ key: '', index: null as number | null, pageId: watch.targetPageId }];

  const sources = watchSources(watch, meta.defaultLanguage);
  const perLanguage = Math.floor(TOTAL_FETCH_BUDGET_MS / sources.length);
  const languages: LanguageRun[] = [];

  for (const source of sources) {
    const entry: LanguageRun = {
      language: source.language,
      url: source.url,
      finalUrl: source.url,
      values: {},
      matches: {},
      targets: [],
      jsonSources: [],
      steps: [],
      error: '',
    };
    languages.push(entry);

    try {
      const outcome = await fetchWatchContent({
        url: source.url,
        mode: watch.fetchMode,
        steps: watch.steps,
        userAgent: watch.userAgent,
        browser: env.BROWSER,
        budgetMs: perLanguage,
      });
      entry.finalUrl = outcome.finalUrl;
      entry.steps = outcome.steps;

      // Extracted once per snapshot, then merged. A page that virtualizes its
      // list drops the rows above the viewport as it scrolls, so the final DOM
      // alone holds only the tail of a long list.
      //
      // Whatever the snapshot count, this happens once per language however
      // many pages are being written: the merged result carries every match, so
      // each destination reads its own position out of it.
      // DOM mappings and JSON mappings resolve differently but produce the
      // same result shape, so everything downstream stays unaware of which
      // source a value came from.
      const domIndexes = mappings.flatMap((mapping, row) => (mapping.source === 'dom' ? [row] : []));
      const domRequests = domIndexes.map((row) => requests[row]);
      const domResults = domRequests.length
        ? mergeExtractResults(
          await Promise.all(outcome.snapshots.map((html) => extractFromHtml(html, domRequests))),
          domRequests,
        )
        : [];

      const extracted: ExtractResult[] = requests.map((request) => ({
        key: request.key, value: '', values: [], matches: 0,
      }));
      domResults.forEach((result, position) => {
        extracted[domIndexes[position]] = result;
      });
      mappings.forEach((mapping, row) => {
        if (mapping.source !== 'json') return;
        extracted[row] = readJson(outcome.json, mapping, requests[row]);
      });

      entry.jsonSources = outcome.json.map((response) => response.url);

      entry.targets = destinations.map((destination) => {
        const target: RunTarget = { ...destination, values: {}, matches: {} };
        for (const result of extracted) {
          const mapping = mappings[Number(result.key)];
          if (!mapping) continue;
          target.values[mapping.field] = destination.index === null || mapping.multiple
            ? result.value
            : valueAtIndex(result.values, destination.index);
          target.matches[mapping.field] = result.matches;
        }
        return target;
      });

      // The first destination doubles as the language's headline figures.
      entry.values = entry.targets[0]?.values ?? {};
      entry.matches = entry.targets[0]?.matches ?? {};
    } catch (error) {
      // One language failing must not discard the others: a translated page
      // going missing is normal, and the languages that did resolve are still
      // worth writing.
      entry.error = error instanceof FetchFailedError || error instanceof Error
        ? error.message
        : String(error);
    }
  }

  const primary = languages[0];
  const valuesByLanguage: LanguageValues = {};
  for (const entry of languages) {
    if (entry.error) continue;
    const flat: Record<string, string> = {};
    for (const target of entry.targets) {
      for (const [field, value] of Object.entries(target.values)) {
        flat[target.key ? `${target.key}.${field}` : field] = value;
      }
    }
    valuesByLanguage[entry.language] = flat;
  }

  const changedFields = describeChanges(valuesByLanguage, watch.lastValues, meta.defaultLanguage);

  const base: RunResult = {
    writtenPageIds: [],
    status: 'unchanged',
    message: '',
    messageKey: '',
    messageCount: 0,
    messageCreated: 0,
    publishNote: '',
    publishNoteKey: '',
    error: '',
    languages,
    values: primary.values,
    matches: primary.matches,
    changedFields,
    targetPageId: watch.targetPageId,
    targetPageCreated: false,
    published: false,
    publishError: '',
    steps: primary.steps,
    finalUrl: primary.finalUrl,
  };

  const failures = languages.filter((entry) => entry.error);
  if (failures.length === languages.length) {
    return finish(cms, watch, {
      ...base,
      status: 'error',
      message: 'Fetch failed.',
      messageKey: `${MESSAGE_PREFIX}.fetch_failed`,
      error: failures.map((entry) => `${entry.language}: ${entry.error}`).join('; '),
    }, startedAt, options);
  }

  if (options.dryRun) {
    // A preview's message is the per-field match counts — data, not prose, so
    // it carries no key of its own.
    return { ...base, status: 'preview', message: describePreview(languages) };
  }

  // Every selector coming back empty is the signature of a page that changed
  // shape or failed to render, not of a page whose content was deleted.
  // Overwriting a good draft with blanks is the one unrecoverable mistake here,
  // so it is refused rather than published.
  const everyValue = Object.values(valuesByLanguage).flatMap((fields) => Object.values(fields));
  if (everyValue.every((value) => value === '')) {
    return finish(cms, watch, {
      ...base,
      status: 'error',
      message: 'No content matched.',
      messageKey: `${MESSAGE_PREFIX}.no_content`,
      error: 'Every selector matched nothing — the page layout may have changed, or it may need browser mode.',
    }, startedAt, options);
  }

  const hash = await hashValues(valuesByLanguage);
  const targetExists = activeTargets(watch).length > 0 || watch.targetPageId > 0;
  if (!options.force && targetExists && hash === watch.lastHash) {
    return finish(cms, watch, {
      ...base,
      status: 'unchanged',
      message: 'No change.',
      messageKey: `${MESSAGE_PREFIX}.no_change`,
    }, startedAt, { ...options, hash });
  }

  try {
    const destinations = languages[0].targets;
    const written: number[] = [];
    let created = 0;

    for (const destination of destinations) {
      // Each destination gets only its own slice of the extracted values.
      const slice: LanguageValues = {};
      for (const [language, fields] of Object.entries(valuesByLanguage)) {
        const prefix = destination.key ? `${destination.key}.` : '';
        const own: Record<string, string> = {};
        for (const [key, value] of Object.entries(fields)) {
          if (prefix) {
            if (key.startsWith(prefix)) own[key.slice(prefix.length)] = value;
          } else {
            own[key] = value;
          }
        }
        slice[language] = own;
      }

      const outcome = await writeTarget(cms, watch, destination.pageId, slice, meta, options.actingUserId);
      written.push(outcome.page.id);
      if (outcome.created) created++;
    }

    const result: RunResult = {
      ...base,
      status: 'changed',
      message: written.length === 1
        ? (created ? 'Draft page created.' : 'Draft page updated.')
        : `${written.length} pages updated${created ? ` (${created} created)` : ''}.`,
      messageKey: written.length === 1
        ? (created ? `${MESSAGE_PREFIX}.page_created` : `${MESSAGE_PREFIX}.page_updated`)
        : (created ? `${MESSAGE_PREFIX}.pages_updated_created` : `${MESSAGE_PREFIX}.pages_updated`),
      messageCount: written.length,
      messageCreated: created,
      targetPageId: written[0] ?? 0,
      targetPageCreated: created > 0,
      writtenPageIds: written,
    };

    if (watch.autoPublish) {
      const { published, errors } = await cms.publish(written);
      result.published = published.length === written.length;
      result.publishError = result.published ? '' : errors.join('; ') || 'publish refused';
      result.publishNote = result.published
        ? 'Published.'
        : `Publish failed: ${result.publishError}`;
      result.publishNoteKey = result.published
        ? `${MESSAGE_PREFIX}.published`
        : `${MESSAGE_PREFIX}.publish_failed`;
      // The stored/logged sentence keeps both halves; the admin renders them as
      // two translated pieces instead.
      result.message = `${result.message} ${result.publishNote}`;
    }

    return finish(cms, watch, result, startedAt, { ...options, hash, values: valuesByLanguage });
  } catch (error) {
    const message = error instanceof CmsApiError
      ? `${error.status} ${error.code}`
      : error instanceof Error ? error.message : String(error);
    return finish(cms, watch, {
      ...base,
      status: 'error',
      message: 'Could not update the draft page.',
      messageKey: `${MESSAGE_PREFIX}.write_failed`,
      error: message,
    }, startedAt, options);
  }
}

/**
 * Resolves one JSON mapping against the responses the page fetched.
 *
 * The first response the path actually matches in wins, rather than merging
 * across responses: a page commonly fetches the same shape more than once
 * (a prefetch, then the real thing), and concatenating them would silently
 * double every list. `from` narrows which response is considered when that
 * guess is not good enough.
 */
function readJson(
  responses: JsonResponse[],
  mapping: { selector: string; from: string; transform: Parameters<typeof applyTransform>[1] },
  request: ExtractRequest,
): ExtractResult {
  if (!jsonPathIsValid(mapping.selector)) {
    return { key: request.key, value: '', values: [], matches: 0 };
  }

  const candidates = mapping.from
    ? responses.filter((response) => response.url.includes(mapping.from))
    : responses;

  for (const response of candidates) {
    const found = queryJsonPath(response.body, mapping.selector);
    if (!found.length) continue;
    const values = found.map((value) => applyTransform(stringifyJson(value), mapping.transform));
    return { key: request.key, value: chooseValue(values, request), values, matches: values.length };
  }
  return { key: request.key, value: '', values: [], matches: 0 };
}

/** A JSON value as field text: strings verbatim, structures re-serialized. */
function stringifyJson(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

// ── Writing the draft ─────────────────────────────────────────────────────────

async function writeTarget(
  cms: CmsClient,
  watch: Watch,
  pageId: number,
  values: LanguageValues,
  meta: ContentMeta,
  actingUserId?: string,
): Promise<{ page: CmsPage; created: boolean }> {
  const { patch } = buildPagePatch(values, meta.fields[watch.targetPageType] ?? [], meta.defaultLanguage);

  if (pageId > 0) {
    try {
      const page = await cms.updateAs(pageId, {
        ...(patch.name ? { name: patch.name } : {}),
        ...(patch.slug ? { slug: patch.slug } : {}),
        lect: patch.lect,
      }, actingUserId);
      return { page, created: false };
    } catch (error) {
      // The editor may have deleted the draft. Recreating it is the useful
      // behaviour — the watch is the source of truth for that page.
      if (!(error instanceof CmsApiError) || error.status !== 404) throw error;
    }
  }

  const name = patch.name || watch.name || watch.url;
  const page = await cms.createAs({
    page_type: watch.targetPageType,
    name,
    slug: patch.slug || slugify(name),
    lect: patch.lect,
    ...(watch.targetParentId ? { page_id: watch.targetParentId } : {}),
  }, actingUserId);
  return { page, created: true };
}

// ── Bookkeeping ───────────────────────────────────────────────────────────────

/**
 * Records the run on the watch page and returns the result unchanged.
 *
 * The write is best-effort: a run that fetched, extracted and published
 * successfully must not be reported as a failure because the bookkeeping write
 * lost a race. The next run simply re-reads slightly stale counters.
 */
async function finish(
  cms: CmsClient,
  watch: Watch,
  result: RunResult,
  checkedAt: string,
  options: RunOptions & { hash?: string; values?: LanguageValues },
): Promise<RunResult> {
  if (options.dryRun) return result;

  const changed = result.status === 'changed';
  try {
    await cms.update(watch.id, {
      lect: runLect({
        checkedAt,
        ...(changed ? { changedAt: checkedAt } : {}),
        status: result.status,
        error: result.error || (result.status === 'skipped' ? result.message : ''),
        ...(options.hash !== undefined ? { hash: options.hash } : {}),
        ...(options.values !== undefined ? { values: options.values } : {}),
        // Only the single-page case records a discovered target: when pages are
      // mapped by index the editor owns that list, and stamping one of them
      // here would quietly turn the watch back into a single-page one.
      ...(result.targetPageId && activeTargets(watch).length === 0
        ? { targetPageId: result.targetPageId }
        : {}),
        runCount: watch.runCount + 1,
        changeCount: watch.changeCount + (changed ? 1 : 0),
      }),
    });
  } catch (error) {
    console.log(`[media-watch] could not record run for watch ${watch.id}: ${String(error)}`);
  }
  return result;
}

function blank(overrides: Partial<RunResult> & { status: RunStatus; message: string }): RunResult {
  return {
    messageKey: '',
    messageCount: 0,
    messageCreated: 0,
    publishNote: '',
    publishNoteKey: '',
    error: '',
    languages: [],
    writtenPageIds: [],
    values: {},
    matches: {},
    changedFields: [],
    targetPageId: 0,
    targetPageCreated: false,
    published: false,
    publishError: '',
    steps: [],
    finalUrl: '',
    ...overrides,
  };
}

/**
 * A stable digest of the extracted values — keys sorted so that reordering the
 * mapping table alone never reads as a content change.
 */
export async function hashValues(values: LanguageValues): Promise<string> {
  const canonical = JSON.stringify(
    Object.keys(values).sort().map((language) => [
      language,
      Object.keys(values[language]).sort().map((field) => [field, values[language][field]]),
    ]),
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The match at `index`, negatives counting back, empty when out of range. */
function valueAtIndex(values: string[], index: number): string {
  const position = index < 0 ? values.length + index : index;
  return position >= 0 && position < values.length ? values[position] : '';
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'watched-page';
}

function describePreview(languages: LanguageRun[]): string {
  return languages
    .map((entry) => {
      if (entry.error) return `${entry.language}: failed`;
      const counts = Object.entries(entry.matches);
      const summary = counts.length ? counts.map(([field, count]) => `${field}: ${count}`).join(', ') : 'nothing';
      return `${entry.language} — ${summary}`;
    })
    .join(' · ');
}

/**
 * Which values differ from the last run, labelled by language when the watch
 * has more than one so "title" and "title (en)" are never confused.
 */
function describeChanges(
  current: LanguageValues,
  previous: LanguageValues,
  defaultLanguage: string,
): string[] {
  const changed: string[] = [];
  const single = Object.keys(current).length <= 1;
  for (const [language, fields] of Object.entries(current)) {
    const before = previous[language] ?? {};
    for (const [field, value] of Object.entries(fields)) {
      if ((before[field] ?? '') === value) continue;
      changed.push(single || language === defaultLanguage ? field : `${field} (${language})`);
    }
  }
  return changed;
}
