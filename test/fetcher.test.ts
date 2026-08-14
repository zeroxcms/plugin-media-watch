import { describe, expect, it } from 'vitest';
import { openPage, requireHttpUrl, FetchFailedError } from '../src/fetcher';

function fakePage(overrides: { idle?: () => Promise<void> } = {}) {
  const calls: Array<{ method: string; args: unknown }> = [];
  return {
    calls,
    goto: async (url: string, options?: unknown) => { calls.push({ method: 'goto', args: { url, options } }); },
    waitForNetworkIdle: async (options?: unknown) => {
      calls.push({ method: 'waitForNetworkIdle', args: options });
      if (overrides.idle) await overrides.idle();
    },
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
