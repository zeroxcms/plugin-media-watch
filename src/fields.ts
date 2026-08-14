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
import { PAGE_COLUMN_FIELDS } from './cms';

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
  if (path === '$name') return 'Page name';
  if (path === '$slug') return 'Page slug (URL)';
  if (path.startsWith('_pointers.')) return `${path.slice('_pointers.'.length)} (reference)`;
  return path;
}

/**
 * Builds the page update for one run's extracted values.
 *
 * A value whose field the host does not report is skipped rather than guessed
 * at: the page type may have changed under the watch, and writing an unknown
 * key would put data somewhere the editor can never see or clear.
 */
export function buildPagePatch(
  values: Record<string, string>,
  specs: FieldSpec[],
  defaultLanguage: string,
): { patch: PagePatch; unknownFields: string[] } {
  const byPath = new Map(selectableFields(specs).map((spec) => [spec.path, spec]));
  const patch: PagePatch = { lect: {} };
  const unknownFields: string[] = [];

  for (const [path, value] of Object.entries(values)) {
    const spec = byPath.get(path);
    if (!spec) {
      unknownFields.push(path);
      continue;
    }
    if (path === '$name') {
      patch.name = value;
      continue;
    }
    if (path === '$slug') {
      patch.slug = value;
      continue;
    }
    switch (spec.kind) {
      case 'localized':
        setPath(patch.lect, path, { [defaultLanguage]: value });
        break;
      case 'pointer':
        // The host already reports pointers as `_pointers.<name>`, so the path
        // is written as-is.
        setPath(patch.lect, path, value);
        break;
      default:
        setPath(patch.lect, path, value);
        break;
    }
  }

  return { patch, unknownFields };
}

/** Keys that would corrupt an ordinary object if a blueprint path carried them. */
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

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
