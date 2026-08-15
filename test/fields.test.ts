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
      { en: { title: 'Hello', status: 'live', '_pointers.author': '42' } },
      SPECS,
      'en',
    );
    expect(patch.lect).toEqual({
      title: { en: 'Hello' },
      status: 'live',
      _pointers: { author: '42' },
    });
  });

  it('writes a localized value under the language it was read from', () => {
    // Not under the default language: the source page a value came from is what
    // decides its slot, which is the whole point of per-language sources.
    const { patch } = buildPagePatch({ en: { title: 'Hello' } }, SPECS, 'zh-hant');
    expect(patch.lect).toEqual({ title: { en: 'Hello' } });
  });

  it('routes the page pseudo-fields to columns, not into lect', () => {
    const { patch } = buildPagePatch(
      { en: { $name: 'A name', $slug: 'a-slug' } }, SPECS, 'en');
    expect(patch).toEqual({ name: 'A name', slug: 'a-slug', lect: {} });
  });

  it('skips a field the host does not report and says which', () => {
    // The target page type can change under a watch; writing an unknown key
    // would put data where no editor can ever see or clear it.
    const { patch, unknownFields } = buildPagePatch(
      { en: { title: 'Hello', gone: 'value' } },
      SPECS,
      'en',
    );
    expect(patch.lect).toEqual({ title: { en: 'Hello' } });
    expect(unknownFields).toEqual(['gone']);
  });

  it('refuses prototype-polluting paths', () => {
    const { patch } = buildPagePatch(
      { en: { '__proto__.polluted': 'x' } },
      [{ path: '__proto__.polluted', kind: 'scalar' }],
      'en',
    );
    expect(patch.lect).toEqual({});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('produces an empty patch for no values', () => {
    expect(buildPagePatch(
      { en: {} }, SPECS, 'en').patch).toEqual({ lect: {} });
  });

  it('fills one slot per language for a localized field', () => {
    const { patch } = buildPagePatch(
      { en: { title: 'Hello' }, 'zh-hant': { title: '你好' } },
      SPECS,
      'en',
    );
    expect(patch.lect).toEqual({ title: { en: 'Hello', 'zh-hant': '你好' } });
  });

  it('takes a single-valued field from the default language only', () => {
    // A scalar, a pointer, the page name and the slug have exactly one value
    // each — without a rule the languages would fight over the same key and the
    // winner would depend on object order.
    const { patch } = buildPagePatch(
      {
        'zh-hant': { status: '售罄', $name: '中文名', $slug: 'zh-slug', title: '你好' },
        en: { status: 'sold out', $name: 'English name', $slug: 'en-slug', title: 'Hello' },
      },
      SPECS,
      'en',
    );
    expect(patch.name).toBe('English name');
    expect(patch.slug).toBe('en-slug');
    expect(patch.lect.status).toBe('sold out');
    // ...while the localized field still gets both.
    expect(patch.lect.title).toEqual({ en: 'Hello', 'zh-hant': '你好' });
  });

  it('still writes the other languages when the default produced nothing', () => {
    const { patch } = buildPagePatch({ 'zh-hant': { title: '你好' } }, SPECS, 'en');
    expect(patch.lect).toEqual({ title: { 'zh-hant': '你好' } });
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
