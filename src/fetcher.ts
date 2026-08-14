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

export interface StepLog {
  action: string;
  detail: string;
  ok: boolean;
  error?: string;
}

export interface FetchOutcome {
  html: string;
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
  return {
    html,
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

  const deadline = Date.now() + MAX_SESSION_MS;
  const logs: StepLog[] = [];
  const browser = await puppeteer.launch(options.browser).catch((error: unknown) => {
    throw new FetchFailedError(`Could not start a browser session: ${describe(error)}`);
  });

  try {
    const page = await browser.newPage();
    if (options.userAgent) await page.setUserAgent(options.userAgent);
    await page.setViewport({ width: 1280, height: 900 });

    await openPage(page, url.toString(), deadline);
    logs.push({ action: 'goto', detail: url.toString(), ok: true });

    for (const step of options.steps) {
      // A step that fails stops the run: later steps almost always depend on
      // it, and silently capturing the wrong page would overwrite the draft
      // with content nobody asked for.
      const log = await runStep(page, step, deadline);
      logs.push(log);
      if (!log.ok) {
        throw new FetchFailedError(`Step "${step.action}" failed: ${log.error ?? 'unknown error'}`);
      }
    }

    const html = await page.content();
    if (html.length > MAX_HTML_BYTES) {
      throw new FetchFailedError(`The rendered page is larger than ${Math.round(MAX_HTML_BYTES / 1024 / 1024)}MB.`);
    }
    return { html, finalUrl: page.url(), status: 200, steps: logs };
  } finally {
    // Browser sessions are a metered, limited resource: never leak one, even
    // when a step threw.
    await browser.close().catch(() => undefined);
  }
}

type BrowserPage = Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.launch>>['newPage']>>;

/** The slice of a page `openPage` drives, so it can be exercised without a browser. */
export interface PageLike {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  waitForNetworkIdle(options?: { idleTime?: number; timeout?: number }): Promise<void>;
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

async function runStep(page: BrowserPage, step: WatchStep, deadline: number): Promise<StepLog> {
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
      case 'scroll': {
        // `value` is how many screens down to go — the usual shape of an
        // infinite-scroll list that loads a page at a time.
        const times = Math.min(20, Math.max(1, Math.floor(Number(step.value)) || 1));
        for (let i = 0; i < times; i++) {
          await page.evaluate('window.scrollTo(0, document.body.scrollHeight)');
          await sleep(Math.min(step.timeout, remaining(deadline, step.timeout)));
        }
        break;
      }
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

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
