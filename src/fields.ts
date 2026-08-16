// ============================================================
// Extracted value → CMS field.
//
// The host tells us each target field's *kind* (`/__cms/content-meta`), and the
// kind decides the shape written into lect: a scalar is a bare string, a
// localized field is a per-language record, a pointer lives under `_pointers`.
// Two pseudo-fields, `$name` and `$slug`, address the page's own columns; they
// start with `$`, which no blueprint path ever does, so they cannot collide.
// ============================================================

import type { FieldSpec } from './cms';
import { I18N } from './i18n';
import { PAGE_COLUMN_FIELDS } from './cms';
import type { LanguageValues } from './watch';

/** A partial page update: columns plus the lect fragment to merge. */
export interface PagePatch {
  name?: string;
  slug?: string;
  lect: Record<string, unknown>;
}

/** Every field a mapping may target, page columns first. */
export function selectableFields(specs: FieldSpec[]): FieldSpec[] {
  return [...PAGE_COLUMN_FIELDS, ...specs];
}

export function fieldLabel(path: string): string {
  return fieldLabelParts(path).label;
}

/**
 * A field's label as a translation key, its English, and the parameter the
 * message interpolates. A blueprint path is its own label — `title` is what the
 * page type calls the field, not a word to translate — so it carries no key and
 * the view renders it verbatim.
 */
export function fieldLabelParts(path: string): { label: string; key: string; param: string } {
  if (path === '$name') return { label: 'Page name', key: `${I18N}.field.name`, param: '' };
  if (path === '$slug') return { label: 'Page slug (URL)', key: `${I18N}.field.slug`, param: '' };
  if (path.startsWith('_pointers.')) {
    const name = path.slice('_pointers.'.length);
    return { label: `${name} (reference)`, key: `${I18N}.field.reference`, param: name };
  }
  return { label: path, key: '', param: '' };
}

/**
 * Builds the page update for one run's extracted values.
 *
 * `values` is keyed by language, because a watch may read one source page per
 * language. Only *localized* fields can hold more than one: a scalar, a pointer
 * and the page's own name and slug have exactly one value each, so they are
 * taken from the default language and the other languages' readings of them are
 * ignored rather than fighting over the same key.
 *
 * A value whose field the host does not report is skipped rather than guessed
 * at: the page type may have changed under the watch, and writing an unknown
 * key would put data somewhere the editor can never see or clear.
 */
export function buildPagePatch(
  values: LanguageValues,
  specs: FieldSpec[],
  defaultLanguage: string,
): { patch: PagePatch; unknownFields: string[] } {
  const byPath = new Map(selectableFields(specs).map((spec) => [spec.path, spec]));
  const patch: PagePatch = { lect: {} };
  const unknown = new Set<string>();

  // Default language first, so a single-valued field always comes from it even
  // when another language also produced one.
  const languages = Object.keys(values).sort((left, right) => {
    if (left === defaultLanguage) return -1;
    if (right === defaultLanguage) return 1;
    return left.localeCompare(right);
  });

  const written = new Set<string>();
  for (const language of languages) {
    for (const [path, value] of Object.entries(values[language] ?? {})) {
      const spec = byPath.get(path);
      if (!spec) {
        unknown.add(path);
        continue;
      }

      if (spec.kind === 'localized') {
        // Merged rather than replaced: each language contributes its own slot.
        const existing = (readPath(patch.lect, path) ?? {}) as Record<string, string>;
        setPath(patch.lect, path, { ...existing, [language]: value });
        continue;
      }

      // Single-valued: first language wins, and the sort above makes that the
      // default one.
      if (written.has(path)) continue;
      written.add(path);
      if (path === '$name') patch.name = value;
      else if (path === '$slug') patch.slug = value;
      else setPath(patch.lect, path, value);
    }
  }

  return { patch, unknownFields: [...unknown] };
}

/** Keys that would corrupt an ordinary object if a blueprint path carried them. */
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function readPath(target: Record<string, unknown>, path: string): unknown {
  let cursor: unknown = target;
  for (const segment of path.split('.').filter(Boolean)) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.').filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => UNSAFE_KEYS.has(segment))) return;

  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (!next || typeof next !== 'object' || Array.isArray(next)) cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}
