// ============================================================
// Getting the HTML.
//
// Two modes, one output. `http` is a plain fetch — right for pages whose
// markup is already in the response. `browser` drives a real Chrome session
// through Cloudflare Browser Rendering, running the watch's steps (click,
// type, scroll, wait for a selector…) before capturing the DOM, which is what
// a JavaScript-rendered page or a multi-step flow needs.
//
// Both return the serialized document, so selector extraction downstream is
// identical either way.
// ============================================================

import puppeteer, { type BrowserWorker } from '@cloudflare/puppeteer';
import type { FetchMode, WatchStep } from './watch';

/** Refuses a document large enough to be a denial of service by itself. */
const MAX_HTML_BYTES = 5 * 1024 * 1024;

/** Ceiling on one browser session, well inside the Worker's own budget. */
const MAX_SESSION_MS = 55_000;

/** How long to let a page's own scripts settle before capturing it. */
const SETTLE_MS = 15_000;

/**
 * Scroll passes when the step does not say. A pass is about one screen, not a
 * jump to the bottom, so a long page needs a good few — it stops early anyway.
 */
const DEFAULT_MAX_SCROLLS = 40;

/** Hard ceiling, for a page that keeps generating content forever. */
const MAX_SCROLLS = 200;

/** Pause between mid-page scroll steps, where nothing is being fetched yet. */
const STEP_SCROLL_PAUSE_MS = 350;

/** Cap on captured snapshots, so a long scroll cannot exhaust memory. */
const MAX_SNAPSHOTS = 12;

/** Cap on captured JSON responses, and on the size of each. */
const MAX_JSON_RESPONSES = 24;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

export interface StepLog {
  action: string;
  detail: string;
  ok: boolean;
  error?: string;
}

/** A JSON response the page fetched while it rendered. */
export interface JsonResponse {
  url: string;
  /** Parsed body. */
  body: unknown;
}

export interface FetchOutcome {
  /** The final DOM. */
  html: string;
  /**
   * The DOM as it looked at each point during the fetch, oldest first, ending
   * with `html`.
   *
   * A virtualized list keeps only the rows near the viewport mounted and drops
   * the rest, so the document at the bottom of a long list no longer contains
   * the items at the top. Capturing along the way is the only way to see all of
   * them; extraction merges the snapshots.
   */
  snapshots: string[];
  /**
   * JSON the page fetched for itself, newest last.
   *
   * Modern pages render from an API rather than from their HTML, and that JSON
   * is both complete — no virtualization, every row present — and correctly
   * shaped, with each item's fields together in one object. Reading it beats
   * scraping the DOM it produced, and capturing what the page requests anyway
   * avoids having to reconstruct the request (Fresha's, for one, is a POST with
   * a persisted-query hash that changes on every deploy).
   */
  json: JsonResponse[];
  finalUrl: string;
  status: number;
  steps: StepLog[];
}

export interface FetchOptions {
  url: string;
  mode: FetchMode;
  steps: WatchStep[];
  userAgent?: string;
  browser?: BrowserWorker;
  /**
   * Wall-clock ceiling for this fetch. A run with several language sources
   * divides one budget between them, so a translated watch stays inside the
   * Worker's own limits instead of multiplying by the number of languages.
   */
  budgetMs?: number;
}

export class FetchFailedError extends Error {}

export async function fetchWatchContent(options: FetchOptions): Promise<FetchOutcome> {
  const url = requireHttpUrl(options.url);
  return options.mode === 'browser'
    ? fetchWithBrowser(url, options)
    : fetchOverHttp(url, options);
}

/**
 * A watch may only point at an absolute http(s) URL. The Worker also runs with
 * `global_fetch_strictly_public`, so private and loopback addresses are refused
 * by the runtime as well — this check is about giving the admin a readable
 * error instead of a runtime one.
 */
export function requireHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchFailedError(`Not a valid URL: ${raw || '(empty)'}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchFailedError(`Only http and https links can be monitored (got ${url.protocol}).`);
  }
  return url;
}

// ── Plain HTTP ────────────────────────────────────────────────────────────────

async function fetchOverHttp(url: URL, options: FetchOptions): Promise<FetchOutcome> {
  const response = await fetch(url.toString(), {
    redirect: 'follow',
    headers: {
      'user-agent': options.userAgent || defaultUserAgent(),
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  }).catch((error: unknown) => {
    throw new FetchFailedError(`Could not reach the link: ${describe(error)}`);
  });

  if (!response.ok) {
    throw new FetchFailedError(`The link returned HTTP ${response.status}.`);
  }

  const html = await readCapped(response);
  // A link that answers with JSON is itself a data source; no browser needed.
  const asJson = /\bjson\b/i.test(response.headers.get('content-type') ?? '')
    ? parseJson(response.url || url.toString(), html)
    : [];
  return {
    html,
    snapshots: [html],
    json: asJson,
    finalUrl: response.url || url.toString(),
    status: response.status,
    steps: [{ action: 'fetch', detail: url.toString(), ok: true }],
  };
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_HTML_BYTES) {
    throw new FetchFailedError(`The page is larger than ${Math.round(MAX_HTML_BYTES / 1024 / 1024)}MB.`);
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_HTML_BYTES) {
    throw new FetchFailedError(`The page is larger than ${Math.round(MAX_HTML_BYTES / 1024 / 1024)}MB.`);
  }
  return new TextDecoder().decode(buffer);
}

// ── Browser Rendering ─────────────────────────────────────────────────────────

async function fetchWithBrowser(url: URL, options: FetchOptions): Promise<FetchOutcome> {
  if (!options.browser) {
    throw new FetchFailedError(
      'Browser rendering is not configured on this plugin Worker. Bind BROWSER in wrangler.toml, or set the watch to HTTP mode.',
    );
  }

  const deadline = Date.now() + Math.min(options.budgetMs ?? MAX_SESSION_MS, MAX_SESSION_MS);
  const logs: StepLog[] = [];
  const snapshots: string[] = [];
  const json: JsonResponse[] = [];
  const pending: Array<Promise<void>> = [];
  const browser = await puppeteer.launch(options.browser).catch((error: unknown) => {
    throw new FetchFailedError(`Could not start a browser session: ${describe(error)}`);
  });

  try {
    const page = await browser.newPage();
    if (options.userAgent) await page.setUserAgent(options.userAgent);
    await page.setViewport({ width: 1280, height: 900 });

    // Bodies have to be read while the response is still live, so each one is
    // collected as a promise and awaited before the session closes.
    page.on('response', (response) => {
      if (json.length + pending.length >= MAX_JSON_RESPONSES) return;
      const type = response.headers()['content-type'] ?? '';
      if (!/\bjson\b/i.test(type)) return;
      pending.push((async () => {
        const text = await response.text().catch(() => '');
        if (!text || text.length > MAX_JSON_BYTES) return;
        json.push(...parseJson(response.url(), text));
      })());
    });

    await openPage(page, url.toString(), deadline);
    logs.push({ action: 'goto', detail: url.toString(), ok: true });

    for (const step of options.steps) {
      // A step that fails stops the run: later steps almost always depend on
      // it, and silently capturing the wrong page would overwrite the draft
      // with content nobody asked for.
      const log = await runStep(page, step, deadline, snapshots);
      logs.push(log);
      if (!log.ok) {
        throw new FetchFailedError(`Step "${step.action}" failed: ${log.error ?? 'unknown error'}`);
      }
    }

    const html = await page.content();
    if (html.length > MAX_HTML_BYTES) {
      throw new FetchFailedError(`The rendered page is larger than ${Math.round(MAX_HTML_BYTES / 1024 / 1024)}MB.`);
    }
    await Promise.all(pending).catch(() => undefined);
    return {
      html,
      snapshots: [...snapshots, html],
      json,
      finalUrl: page.url(),
      status: 200,
      steps: logs,
    };
  } finally {
    // Browser sessions are a metered, limited resource: never leak one, even
    // when a step threw.
    await browser.close().catch(() => undefined);
  }
}

type BrowserPage = Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.launch>>['newPage']>>;

/** The slice of a page this module drives, so it can be exercised without a browser. */
export interface PageLike {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  waitForNetworkIdle(options?: { idleTime?: number; timeout?: number }): Promise<void>;
  evaluate(script: string): Promise<unknown>;
}

/**
 * Opens a URL and waits for the page to finish rendering *itself*.
 *
 * The whole point of browser mode is content that only exists after the page's
 * own JavaScript has run, so returning at `domcontentloaded` — when the
 * document is parsed but a single-page app has rendered nothing but its shell —
 * captures an empty page and every selector reports zero matches.
 *
 * Network idle is therefore waited for as a separate, *non-fatal* step: plenty
 * of real pages keep a socket busy forever (analytics beacons, long polling,
 * live chat), and on those the content is long since rendered by the time the
 * wait gives up. A watch that needs to be exact about the moment should add a
 * `wait_for_selector` step instead of relying on either heuristic.
 */
export async function openPage(page: PageLike, url: string, deadline: number): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: remaining(deadline, 30_000) });
  await page
    .waitForNetworkIdle({ idleTime: 500, timeout: remaining(deadline, SETTLE_MS) })
    .catch(() => undefined);
}

/** Max scrolls for one `scroll` step: blank means "keep going until it stops". */
export function scrollCount(value: string): number {
  const times = Math.floor(Number(value));
  if (!Number.isFinite(times) || times <= 0) return DEFAULT_MAX_SCROLLS;
  return Math.min(MAX_SCROLLS, times);
}

/**
 * Scrolls to the bottom repeatedly, stopping as soon as the page stops growing.
 *
 * Infinite-scroll lists load the next batch when the bottom comes into view, so
 * the number of scrolls needed is a property of the data, not something an
 * editor can know in advance. A fixed count is wrong in both directions — too
 * few silently truncates the list, too many spends the whole session waiting on
 * a page that finished ages ago. Measuring the document height after each
 * scroll answers it directly: unchanged height means nothing more loaded.
 *
 * `maxScrolls` and the session deadline remain as backstops, because a page
 * that generates content forever would otherwise never let the run finish.
 */
export async function scrollToBottom(
  page: PageLike,
  options: {
    maxScrolls: number;
    pauseMs: number;
    deadline: number;
    /** Called after each pass, while the rows just scrolled past still exist. */
    onPass?: () => Promise<void>;
  },
): Promise<number> {
  const metrics = async (): Promise<{ y: number; view: number; height: number }> => {
    const value = await page.evaluate(
      '({ y: window.scrollY, view: window.innerHeight, height: document.body.scrollHeight })',
    );
    const raw = (value ?? {}) as { y?: unknown; view?: unknown; height?: unknown };
    return {
      y: Number(raw.y) || 0,
      view: Number(raw.view) || 0,
      height: Number(raw.height) || 0,
    };
  };

  let previousHeight = (await metrics()).height;
  let scrolls = 0;

  for (let i = 0; i < options.maxScrolls; i++) {
    // Stepped down roughly a screen at a time rather than jumped straight to
    // the bottom. A list that renders a section only once it scrolls into view
    // is skipped entirely by a jump — the viewport never passes through it —
    // and whole blocks of content go missing from the capture.
    await page.evaluate('window.scrollBy(0, Math.round(window.innerHeight * 0.8))');
    scrolls++;

    const after = await metrics();
    const atBottom = after.y + after.view >= after.height - 2;

    // The long pause is only worth paying at the bottom, where the next batch
    // is actually being fetched; mid-page steps just need a moment to paint.
    await sleep(Math.min(atBottom ? options.pauseMs : STEP_SCROLL_PAUSE_MS, Math.max(0, options.deadline - Date.now())));
    if (atBottom) {
      await page
        .waitForNetworkIdle({ idleTime: 500, timeout: remaining(options.deadline, SETTLE_MS) })
        .catch(() => undefined);
    }

    await options.onPass?.();

    const height = (await metrics()).height;
    // Only a page that is both fully scrolled and no longer growing is done.
    if (atBottom && height <= previousHeight) break;
    previousHeight = Math.max(previousHeight, height);
    if (Date.now() >= options.deadline) break;
  }

  return scrolls;
}

async function runStep(
  page: BrowserPage,
  step: WatchStep,
  deadline: number,
  snapshots: string[] = [],
): Promise<StepLog> {
  const timeout = remaining(deadline, step.timeout);
  const detail = step.selector || step.value || String(step.timeout);
  try {
    switch (step.action) {
      case 'goto':
        await openPage(page, requireHttpUrl(step.value).toString(), deadline);
        break;
      case 'wait':
        await sleep(Math.min(step.timeout, timeout));
        break;
      case 'wait_for_selector':
        await page.waitForSelector(step.selector, { timeout });
        break;
      case 'click':
        await page.waitForSelector(step.selector, { timeout });
        await page.click(step.selector);
        break;
      case 'type':
        await page.waitForSelector(step.selector, { timeout });
        await page.type(step.selector, step.value);
        break;
      case 'select':
        await page.waitForSelector(step.selector, { timeout });
        await page.select(step.selector, step.value);
        break;
      case 'scroll':
        await scrollToBottom(page, {
          maxScrolls: scrollCount(step.value),
          pauseMs: step.timeout,
          deadline,
          // Rows a virtualized list has already dropped are only recoverable
          // from a snapshot taken while they were still on screen.
          onPass: async () => {
            if (snapshots.length >= MAX_SNAPSHOTS) return;
            const html = await page.content().catch(() => '');
            if (html && html.length <= MAX_HTML_BYTES) snapshots.push(html);
          },
        });
        break;
      case 'press':
        await page.keyboard.press(step.value as never);
        break;
      default:
        return { action: step.action, detail, ok: false, error: 'unknown action' };
    }
    return { action: step.action, detail, ok: true };
  } catch (error) {
    return { action: step.action, detail, ok: false, error: describe(error) };
  }
}

function remaining(deadline: number, requested: number): number {
  return Math.max(1000, Math.min(requested, deadline - Date.now()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function defaultUserAgent(): string {
  return 'Mozilla/5.0 (compatible; 0xCMS-MediaWatch/0.1; +https://github.com/lionrockjs)';
}

/**
 * Parses a captured body, tolerating the streaming formats real pages use.
 *
 * A GraphQL endpoint may answer with several JSON documents separated by
 * newlines (`application/json-seq`, incremental delivery). Each line is tried
 * on its own so one unparseable chunk does not lose the rest.
 */
function parseJson(url: string, text: string): JsonResponse[] {
  const whole = tryParse(text);
  if (whole !== undefined) return [{ url, body: whole }];

  const parts: JsonResponse[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) continue;
    const value = tryParse(trimmed);
    if (value !== undefined) parts.push({ url, body: value });
  }
  return parts;
}

function tryParse(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
