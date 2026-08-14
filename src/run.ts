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
import { extractFromHtml, type ExtractRequest } from './extract';
import { activeMappings, runLect, readiness, type Watch } from './watch';
import type { BrowserWorker } from '@cloudflare/puppeteer';

export type RunStatus = 'changed' | 'unchanged' | 'preview' | 'skipped' | 'error';

export interface RunResult {
  status: RunStatus;
  /** Human-readable outcome, shown in the admin and stored on the watch. */
  message: string;
  error: string;
  /** Field path → extracted value. */
  values: Record<string, string>;
  /** Field path → how many elements its selector matched. */
  matches: Record<string, number>;
  /** Fields whose value differs from the previous run. */
  changedFields: string[];
  targetPageId: number;
  targetPageCreated: boolean;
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
  const blocked = readiness(watch);
  if (blocked) {
    return finish(cms, watch, blank({ status: 'skipped', message: blocked }), startedAt, options);
  }

  let html: string;
  let finalUrl = watch.url;
  let steps: StepLog[] = [];
  try {
    const outcome = await fetchWatchContent({
      url: watch.url,
      mode: watch.fetchMode,
      steps: watch.steps,
      userAgent: watch.userAgent,
      browser: env.BROWSER,
    });
    html = outcome.html;
    finalUrl = outcome.finalUrl;
    steps = outcome.steps;
  } catch (error) {
    const message = error instanceof FetchFailedError || error instanceof Error
      ? error.message
      : String(error);
    return finish(cms, watch, blank({ status: 'error', message: 'Fetch failed.', error: message }), startedAt, options);
  }

  // Requests are keyed by row index, because two rows may legitimately target
  // the same field (a fallback selector); the later row then wins, matching the
  // order the editor sees.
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

  const extracted = await extractFromHtml(html, requests);
  const values: Record<string, string> = {};
  const matches: Record<string, number> = {};
  for (const result of extracted) {
    const mapping = mappings[Number(result.key)];
    if (!mapping) continue;
    values[mapping.field] = result.value;
    matches[mapping.field] = result.matches;
  }

  const changedFields = Object.entries(values)
    .filter(([field, value]) => (watch.lastValues[field] ?? '') !== value)
    .map(([field]) => field);

  const base: RunResult = {
    status: 'unchanged',
    message: '',
    error: '',
    values,
    matches,
    changedFields,
    targetPageId: watch.targetPageId,
    targetPageCreated: false,
    published: false,
    publishError: '',
    steps,
    finalUrl,
  };

  if (options.dryRun) {
    return { ...base, status: 'preview', message: `Matched ${describeMatches(matches)}.` };
  }

  // Every selector coming back empty is the signature of a page that changed
  // shape or failed to render, not of a page whose content was deleted.
  // Overwriting a good draft with blanks is the one unrecoverable mistake here,
  // so it is refused rather than published.
  if (Object.values(values).every((value) => value === '')) {
    return finish(cms, watch, {
      ...base,
      status: 'error',
      message: 'No content matched.',
      error: 'Every selector matched nothing — the page layout may have changed, or it may need browser mode.',
    }, startedAt, options);
  }

  const hash = await hashValues(values);
  const targetExists = watch.targetPageId > 0;
  if (!options.force && targetExists && hash === watch.lastHash) {
    return finish(cms, watch, { ...base, status: 'unchanged', message: 'No change.' }, startedAt, { ...options, hash });
  }

  try {
    const written = await writeTarget(cms, watch, values, meta, options.actingUserId);
    const result: RunResult = {
      ...base,
      status: 'changed',
      message: written.created ? 'Draft page created.' : 'Draft page updated.',
      targetPageId: written.page.id,
      targetPageCreated: written.created,
    };

    if (watch.autoPublish) {
      const { published, errors } = await cms.publish([written.page.id]);
      result.published = published.includes(written.page.id);
      result.publishError = result.published ? '' : errors.join('; ') || 'publish refused';
      result.message = result.published
        ? `${result.message} Published.`
        : `${result.message} Publish failed: ${result.publishError}`;
    }

    return finish(cms, watch, result, startedAt, { ...options, hash });
  } catch (error) {
    const message = error instanceof CmsApiError
      ? `${error.status} ${error.code}`
      : error instanceof Error ? error.message : String(error);
    return finish(cms, watch, {
      ...base,
      status: 'error',
      message: 'Could not update the draft page.',
      error: message,
    }, startedAt, options);
  }
}

// ── Writing the draft ─────────────────────────────────────────────────────────

async function writeTarget(
  cms: CmsClient,
  watch: Watch,
  values: Record<string, string>,
  meta: ContentMeta,
  actingUserId?: string,
): Promise<{ page: CmsPage; created: boolean }> {
  const { patch } = buildPagePatch(values, meta.fields[watch.targetPageType] ?? [], meta.defaultLanguage);

  if (watch.targetPageId > 0) {
    try {
      const page = await cms.updateAs(watch.targetPageId, {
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
  options: RunOptions & { hash?: string },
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
        ...(result.status === 'changed' || result.status === 'unchanged' ? { values: result.values } : {}),
        ...(result.targetPageId ? { targetPageId: result.targetPageId } : {}),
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
    error: '',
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
export async function hashValues(values: Record<string, string>): Promise<string> {
  const canonical = JSON.stringify(
    Object.keys(values).sort().map((key) => [key, values[key]]),
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'watched-page';
}

function describeMatches(matches: Record<string, number>): string {
  const entries = Object.entries(matches);
  if (!entries.length) return 'nothing';
  return entries.map(([field, count]) => `${field}: ${count}`).join(', ');
}
