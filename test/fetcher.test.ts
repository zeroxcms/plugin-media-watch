import { describe, expect, it } from 'vitest';
import { openPage, requireHttpUrl, scrollCount, scrollToBottom, FetchFailedError } from '../src/fetcher';

function fakePage(overrides: { idle?: () => Promise<void> } = {}) {
  const calls: Array<{ method: string; args: unknown }> = [];
  return {
    calls,
    goto: async (url: string, options?: unknown) => { calls.push({ method: 'goto', args: { url, options } }); },
    waitForNetworkIdle: async (options?: unknown) => {
      calls.push({ method: 'waitForNetworkIdle', args: options });
      if (overrides.idle) await overrides.idle();
    },
    evaluate: async () => 0,
  };
}

describe('openPage', () => {
  it('waits for the page to settle after the document loads', async () => {
    // Browser mode exists for content that only appears once the page's own
    // JavaScript has run. Capturing at domcontentloaded returns an SPA's empty
    // shell, and every selector then reports zero matches.
    const page = fakePage();
    await openPage(page, 'https://example.com/', Date.now() + 55_000);

    expect(page.calls.map((call) => call.method)).toEqual(['goto', 'waitForNetworkIdle']);
    expect((page.calls[0].args as { options: { waitUntil: string } }).options.waitUntil).toBe('domcontentloaded');
  });

  it('carries on when the network never goes idle', async () => {
    // Analytics beacons, long polling and live chat keep a socket busy forever;
    // the content is long since rendered by then, so a timeout here must not
    // fail the run.
    const page = fakePage({ idle: () => Promise.reject(new Error('Timeout')) });
    await expect(openPage(page, 'https://example.com/', Date.now() + 55_000)).resolves.toBeUndefined();
  });

  it('bounds the settle wait by the session deadline', async () => {
    const page = fakePage();
    await openPage(page, 'https://example.com/', Date.now() + 2_000);
    const idle = page.calls[1].args as { timeout: number };
    expect(idle.timeout).toBeLessThanOrEqual(2_000);
    expect(idle.timeout).toBeGreaterThan(0);
  });
});

describe('requireHttpUrl', () => {
  it('accepts http and https', () => {
    expect(requireHttpUrl('https://example.com/a').host).toBe('example.com');
    expect(requireHttpUrl('http://example.com/a').host).toBe('example.com');
  });

  it('refuses anything else with a readable message', () => {
    expect(() => requireHttpUrl('file:///etc/passwd')).toThrow(FetchFailedError);
    expect(() => requireHttpUrl('')).toThrow(/Not a valid URL/);
    expect(() => requireHttpUrl('javascript:alert(1)')).toThrow(/http and https/);
  });
});

describe('scrollToBottom', () => {
  /**
   * A page a screen tall per section, which appends another section each time
   * the viewport reaches the bottom — an infinite list, in miniature.
   */
  function scrollingPage(sections: number) {
    const view = 900;
    let height = view * 2;
    let y = 0;
    let appended = 1;
    let scrolls = 0;
    return {
      get scrolls() { return scrolls; },
      get y() { return y; },
      evaluate: async (script: string) => {
        if (script.startsWith('window.scrollBy')) {
          scrolls++;
          y = Math.min(y + Math.round(view * 0.8), Math.max(0, height - view));
          // A new section only loads once the bottom is actually reached.
          if (y + view >= height - 2 && appended < sections) {
            appended++;
            height += view * 2;
          }
          return undefined;
        }
        return { y, view, height };
      },
      goto: async () => undefined,
      waitForNetworkIdle: async () => undefined,
    };
  }

  it('walks down the page rather than jumping to the bottom', async () => {
    // A jump never puts the viewport through the middle of the page, so a
    // section that renders when scrolled into view is skipped entirely.
    const page = scrollingPage(1);
    await scrollToBottom(page, { maxScrolls: 40, pauseMs: 0, deadline: Date.now() + 30_000 });
    expect(page.scrolls).toBeGreaterThan(1);
  });

  it('keeps going while reaching the bottom loads more', async () => {
    const page = scrollingPage(3);
    await scrollToBottom(page, { maxScrolls: 60, pauseMs: 0, deadline: Date.now() + 30_000 });
    // Three sections of two screens each, stepped 0.8 of a screen at a time.
    expect(page.y + 900).toBeGreaterThanOrEqual(900 * 6 - 2);
  });

  it('stops once it is at the bottom and nothing more loads', async () => {
    const page = scrollingPage(1);
    const scrolls = await scrollToBottom(page, { maxScrolls: 60, pauseMs: 0, deadline: Date.now() + 30_000 });
    expect(scrolls).toBeLessThan(10);
  });

  it('never exceeds the configured maximum', async () => {
    const page = scrollingPage(Number.MAX_SAFE_INTEGER);
    expect(await scrollToBottom(page, { maxScrolls: 4, pauseMs: 0, deadline: Date.now() + 30_000 })).toBe(4);
  });

  it('gives up when the session deadline has passed', async () => {
    const page = scrollingPage(Number.MAX_SAFE_INTEGER);
    expect(await scrollToBottom(page, { maxScrolls: 50, pauseMs: 0, deadline: Date.now() - 1 })).toBe(1);
  });
});

describe('scrollCount', () => {
  it('defaults a blank or unusable value to a sensible number of passes', () => {
    expect(scrollCount('')).toBe(40);
    expect(scrollCount('0')).toBe(40);
    expect(scrollCount('lots')).toBe(40);
  });

  it('honours a number and caps it', () => {
    expect(scrollCount('3')).toBe(3);
    expect(scrollCount('9999')).toBe(200);
  });
});
