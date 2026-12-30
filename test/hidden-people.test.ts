import { afterEach, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import { actingUserToken } from '../src/permissions';

afterEach(() => vi.unstubAllGlobals());

it('proves the user it writes for, and only ever asks for partly hidden names', async () => {
  const calls: Array<{ headers: Headers; redirect?: string }> = [];
  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ headers: new Headers(init?.headers), redirect: init?.redirect });
    return Response.json({ page: { id: 1 }, pages: [], total: 0 });
  });
  const request = (user: string) => new Request('https://plugin.test/', { headers: { 'x-cms-user': user } });
  const cms = new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' }, actingUserToken(request('{"id":"7","acting_token":"signed"}')));
  await cms.createAs({ page_type: 'news', name: 'New' }, '7');
  await cms.updateAs(1, { name: 'New' }, '7');
  await cms.list('news');
  await cms.create({ page_type: 'news', name: 'New' });
  expect(calls.map(({ headers }) => [headers.get('x-acting-user-id'), headers.get('x-acting-user-token')])).toEqual([['7', 'signed'], ['7', 'signed'], [null, 'signed'], [null, 'signed']]);
  for (const { headers, redirect } of calls) expect([headers.get('x-mask-style'), redirect]).toEqual(['partial', 'manual']);
  expect(actingUserToken(request('{"id":"7"}'))).toBeUndefined();
  expect(actingUserToken(request('nonsense'))).toBeUndefined();
});
