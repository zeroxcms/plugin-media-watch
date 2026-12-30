// ============================================================
// Media Watch CMS bridge.
//
// The generic Plugin API client, lect readers and tenant plumbing all live in
// @lionrockjs/worker-cms-plugin. This file keeps the plugin's imports stable
// and adds only what the generic SDK has no opinion about: reading the host's
// content metadata (which page types exist and what fields they carry) and
// publishing pages the watch has just refreshed.
// ============================================================

import {
  CmsClient as BaseCmsClient,
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  items,
  localized,
  signedCmsFetch,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
} from '@lionrockjs/worker-cms-plugin';
import { takesJobToken } from './job-token';

/** Manifest id — must equal MANIFEST.id and the CMS-registered plugin id. */
export const PLUGIN_ID = 'media-watch';

/** Page type of a watch definition. Owned by this plugin's blueprint. */
export const WATCH_PAGE_TYPE = 'media_watch';

/** Where the host proxies this plugin's own admin screens. */
export const ADMIN_BASE = `/admin/plugins/${PLUGIN_ID}`;

export {
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  items,
  localized,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
};

/** One writable field on a target page type, as the host describes it. */
export interface FieldSpec {
  /** Blueprint path, e.g. `title`, `status`, `_pointers.author`. */
  path: string;
  /** How the value has to be shaped in lect. */
  kind: 'scalar' | 'localized' | 'pointer' | string;
}

/** The slice of `/__cms/content-meta` this plugin builds its editor from. */
export interface ContentMeta {
  pageTypes: string[];
  languages: string[];
  defaultLanguage: string;
  /** Writable field specs per page type, repeater paths already removed. */
  fields: Record<string, FieldSpec[]>;
}

/**
 * Page columns a mapping can target directly, alongside blueprint fields.
 * Prefixed with `$` so they can never collide with a blueprint path (those are
 * blueprint field names, which never start with `$`).
 */
export const PAGE_COLUMN_FIELDS: FieldSpec[] = [
  { path: '$name', kind: 'column' },
  { path: '$slug', kind: 'column' },
];

export class CmsClient extends BaseCmsClient {
  private jobProof?: string;

  /** `actingUserToken` is the host's signed proof of who the user is; it goes with interactive requests. */
  constructor(env: CmsClientEnv, actingUserToken?: string) {
    super({
      cmsUrl: env.CMS_URL,
      pluginSecret: env.PLUGIN_SECRET,
      pluginId: PLUGIN_ID,
      actingToken: actingUserToken,
      fetcher: (input, init) => {
        const headers = new Headers(init?.headers);
        // A watch only writes to its target pages. Partly hidden names are enough to pick one by.
        headers.set('x-mask-style', 'partial');
        if (this.jobProof && takesJobToken(init?.method, String(input), false)) headers.set('x-cms-service-token', this.jobProof);
        // Every call carries the plugin secret, so a redirect is never followed.
        return signedCmsFetch(env.PLUGIN_SECRET, input, { ...init, headers, redirect: 'manual' });
      },
    });
  }

  /** Proves the writes of the sweep, which runs for no user (job-token.ts). */
  asJob(token: string | undefined): this {
    this.jobProof = token;
    return this;
  }

  /**
   * Page types this plugin may read/write on this host, with their fields.
   *
   * Only the types an admin has actually approved come back — the manifest's
   * `"*"` is expanded host-side, which is why the editor asks the host rather
   * than trying to interpret the wildcard itself.
   */
  async contentMeta(): Promise<ContentMeta> {
    const body = await this.request<{
      page_types?: unknown;
      languages?: unknown;
      default_language?: unknown;
      path_specs?: unknown;
    }>('GET', '/content-meta');

    const pageTypes = stringArray(body.page_types);
    const specs = (body.path_specs ?? {}) as Record<string, unknown>;
    const fields: Record<string, FieldSpec[]> = {};
    for (const pageType of pageTypes) {
      fields[pageType] = fieldSpecs(specs[pageType]);
    }

    const languages = stringArray(body.languages);
    const defaultLanguage = typeof body.default_language === 'string' && body.default_language
      ? body.default_language
      : languages[0] ?? 'en';

    return { pageTypes, languages, defaultLanguage, fields };
  }

  /**
   * Create/update, attributed to the admin who triggered the run.
   *
   * The base client's `create`/`update` send no acting user, which is right for
   * the cron sweep — nobody pressed anything — but an admin pressing "Run now"
   * should show up in the host's audit trail as themselves.
   */
  async createAs(input: CmsPageInput, actingUserId?: string): Promise<CmsPage> {
    if (!actingUserId) return this.create(input);
    const { page } = await this.request<{ page: CmsPage }>('POST', '/pages', { body: input, actingUserId });
    return page;
  }

  async updateAs(id: number, input: CmsPageInput, actingUserId?: string): Promise<CmsPage> {
    if (!actingUserId) return this.update(id, input);
    const { page } = await this.request<{ page: CmsPage }>('PUT', `/pages/${id}`, { body: input, actingUserId });
    return page;
  }

  /**
   * Publishes draft pages to every configured target. Returns the ids that went
   * live; anything the host refused comes back as an error string so the run
   * record can say *why* auto-publish did not happen.
   */
  async publish(ids: number[]): Promise<{ published: number[]; errors: string[] }> {
    const body = await this.request<{
      published?: unknown;
      errors?: Array<{ id?: unknown; error?: unknown; failed_targets?: unknown }>;
    }>('POST', '/pages/publish', { body: { ids } });

    const published = Array.isArray(body.published)
      ? body.published.filter((id): id is number => typeof id === 'number')
      : [];
    const errors = (body.errors ?? []).map((entry) => {
      const targets = stringArray(entry.failed_targets);
      const code = typeof entry.error === 'string' ? entry.error : 'error';
      return targets.length ? `${code} (${targets.join(', ')})` : code;
    });
    return { published, errors };
  }
}

/**
 * Field specs a mapping may target: blueprint leaves that are a single value.
 *
 * Repeater paths (`gallery[*].caption`) are dropped — writing into one means
 * deciding how many items a selector produces and how they merge with what is
 * already there, which is a different feature from "this selector fills this
 * field".
 */
function fieldSpecs(value: unknown): FieldSpec[] {
  if (!Array.isArray(value)) return [];
  const specs: FieldSpec[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { path, kind } = entry as { path?: unknown; kind?: unknown };
    if (typeof path !== 'string' || !path || path.includes('[*]')) continue;
    specs.push({ path, kind: typeof kind === 'string' ? kind : 'scalar' });
  }
  return specs;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
