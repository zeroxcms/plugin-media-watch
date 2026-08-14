import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd, not node: selector extraction is built on the
// runtime's own HTMLRewriter, and testing it against a stand-in would only
// prove the stand-in works.
//
// Miniflare is configured inline rather than from wrangler.toml on purpose —
// the deployed Worker binds Browser Rendering and a cron trigger, neither of
// which miniflare provides, and neither of which these tests need.
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: '2026-07-14',
        compatibilityFlags: ['nodejs_compat'],
      },
    }),
  ],
});
