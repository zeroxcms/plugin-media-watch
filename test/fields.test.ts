import { describe, expect, it } from 'vitest';
import { buildPagePatch, fieldLabel, selectableFields } from '../src/fields';
import type { FieldSpec } from '../src/cms';

const SPECS: FieldSpec[] = [
  { path: 'title', kind: 'localized' },
  { path: 'status', kind: 'scalar' },
  { path: '_pointers.author', kind: 'pointer' },
];

describe('selectableFields', () => {
  it('offers the page columns ahead of the blueprint fields', () => {
    expect(selectableFields(SPECS).map((field) => field.path)).toEqual([
      '$name', '$slug', 'title', 'status', '_pointers.author',
    ]);
  });
});

describe('buildPagePatch', () => {
  it('shapes each value according to its field kind', () => {
    const { patch } = buildPagePatch(
      { title: 'Hello', status: 'live', '_pointers.author': '42' },
      SPECS,
      'en',
    );
    expect(patch.lect).toEqual({
      title: { en: 'Hello' },
      status: 'live',
      _pointers: { author: '42' },
    });
  });

  it('uses the host default language for localized fields', () => {
    const { patch } = buildPagePatch({ title: 'Hello' }, SPECS, 'zh-hant');
    expect(patch.lect).toEqual({ title: { 'zh-hant': 'Hello' } });
  });

  it('routes the page pseudo-fields to columns, not into lect', () => {
    const { patch } = buildPagePatch({ $name: 'A name', $slug: 'a-slug' }, SPECS, 'en');
    expect(patch).toEqual({ name: 'A name', slug: 'a-slug', lect: {} });
  });

  it('skips a field the host does not report and says which', () => {
    // The target page type can change under a watch; writing an unknown key
    // would put data where no editor can ever see or clear it.
    const { patch, unknownFields } = buildPagePatch(
      { title: 'Hello', gone: 'value' },
      SPECS,
      'en',
    );
    expect(patch.lect).toEqual({ title: { en: 'Hello' } });
    expect(unknownFields).toEqual(['gone']);
  });

  it('refuses prototype-polluting paths', () => {
    const { patch } = buildPagePatch(
      { '__proto__.polluted': 'x' },
      [{ path: '__proto__.polluted', kind: 'scalar' }],
      'en',
    );
    expect(patch.lect).toEqual({});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('produces an empty patch for no values', () => {
    expect(buildPagePatch({}, SPECS, 'en').patch).toEqual({ lect: {} });
  });
});

describe('fieldLabel', () => {
  it('names the page columns and pointers readably', () => {
    expect(fieldLabel('$name')).toBe('Page name');
    expect(fieldLabel('$slug')).toBe('Page slug (URL)');
    expect(fieldLabel('_pointers.author')).toBe('author (reference)');
    expect(fieldLabel('title')).toBe('title');
  });
});
