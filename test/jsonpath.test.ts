import { describe, expect, it } from 'vitest';
import { JsonPathError, jsonPathIsValid, parseJsonPath, queryJsonPath } from '../src/jsonpath';

const DOC = {
  data: {
    venue: { name: 'Colorholic', id: 2907954 },
    services: [
      { name: 'Bridal', price: 4480, duration: '5 小時', tags: ['makeup', 'hair'] },
      { name: 'Ladies', price: 2330, duration: '2 小時', tags: ['makeup'] },
      { name: 'Mens', price: 2330, tags: [] },
      { name: 'Perfume', price: 880, duration: '1 小時 30 分鐘', tags: ['workshop'] },
    ],
  },
};

const q = (path: string) => queryJsonPath(DOC, path);

describe('queryJsonPath', () => {
  it('reads a plain path, with or without the root', () => {
    expect(q('$.data.venue.name')).toEqual(['Colorholic']);
    expect(q('data.venue.name')).toEqual(['Colorholic']);
  });

  it('maps a field across an array', () => {
    expect(q('$.data.services[*].name')).toEqual(['Bridal', 'Ladies', 'Mens', 'Perfume']);
  });

  it('treats a child step over an array as a map, which is what people write first', () => {
    expect(q('data.services.name')).toEqual(['Bridal', 'Ladies', 'Mens', 'Perfume']);
  });

  it('indexes, including from the end', () => {
    expect(q('$.data.services[1].name')).toEqual(['Ladies']);
    expect(q('$.data.services[-1].name')).toEqual(['Perfume']);
    expect(q('$.data.services[0,2].name')).toEqual(['Bridal', 'Mens']);
  });

  it('slices', () => {
    expect(q('$.data.services[1:3].name')).toEqual(['Ladies', 'Mens']);
    expect(q('$.data.services[:2].name')).toEqual(['Bridal', 'Ladies']);
    expect(q('$.data.services[2:].name')).toEqual(['Mens', 'Perfume']);
  });

  it('descends recursively', () => {
    expect(q('$..name')).toEqual(['Colorholic', 'Bridal', 'Ladies', 'Mens', 'Perfume']);
  });

  it('keeps document order across the whole result', () => {
    expect(q('$.data.services[*].price')).toEqual([4480, 2330, 2330, 880]);
  });

  it('yields nothing for a path that matches nothing', () => {
    // Data that has not arrived yet is an ordinary state, not an error.
    expect(q('$.data.missing[*].name')).toEqual([]);
    expect(q('$.data.services[99].name')).toEqual([]);
  });

  it('skips items missing the field rather than emitting a hole', () => {
    // The alignment trap in reverse: reading `duration` alone loses which item
    // it belonged to, which is exactly why a row-shaped path is the right one.
    expect(q('$.data.services[*].duration')).toEqual(['5 小時', '2 小時', '1 小時 30 分鐘']);
  });

  it('quotes keys that are not plain identifiers', () => {
    const doc = { 'a b': { 'c.d': 1 } };
    expect(queryJsonPath(doc, "$['a b']['c.d']")).toEqual([1]);
  });

  it('wildcards over object values', () => {
    expect(q('$.data.venue.*')).toEqual(['Colorholic', 2907954]);
  });
});

describe('filters', () => {
  it('compares numbers', () => {
    expect(q('$.data.services[?(@.price > 2000)].name')).toEqual(['Bridal', 'Ladies', 'Mens']);
    expect(q('$.data.services[?(@.price >= 2330)].name')).toEqual(['Bridal', 'Ladies', 'Mens']);
    expect(q('$.data.services[?(@.price < 1000)].name')).toEqual(['Perfume']);
  });

  it('compares strings', () => {
    expect(q("$.data.services[?(@.name == 'Ladies')].price")).toEqual([2330]);
    expect(q("$.data.services[?(@.name != 'Ladies')].name")).toEqual(['Bridal', 'Mens', 'Perfume']);
  });

  it('combines with && and ||', () => {
    expect(q("$.data.services[?(@.price == 2330 && @.name == 'Mens')].name")).toEqual(['Mens']);
    expect(q("$.data.services[?(@.name == 'Mens' || @.name == 'Perfume')].name")).toEqual(['Mens', 'Perfume']);
  });

  it('tests existence with a bare reference, and negates it', () => {
    expect(q('$.data.services[?(@.duration)].name')).toEqual(['Bridal', 'Ladies', 'Perfume']);
    expect(q('$.data.services[?(!@.duration)].name')).toEqual(['Mens']);
  });

  it('treats an empty array as absent', () => {
    expect(q('$.data.services[?(@.tags)].name')).toEqual(['Bridal', 'Ladies', 'Perfume']);
  });

  it('honours parentheses', () => {
    const names = q("$.data.services[?((@.price < 1000 || @.name == 'Bridal') && @.duration)].name");
    expect(names).toEqual(['Bridal', 'Perfume']);
  });

  it('matches a numeric id written as a string, and vice versa', () => {
    // Payloads are inconsistent about id types; an editor should not have to care.
    const doc = { items: [{ id: 42 }, { id: '7' }] };
    expect(queryJsonPath(doc, "$.items[?(@.id == '42')].id")).toEqual([42]);
    expect(queryJsonPath(doc, '$.items[?(@.id == 7)].id')).toEqual(['7']);
  });

  it('refuses to order non-numbers instead of comparing them as strings', () => {
    expect(q("$.data.services[?(@.name > 'A')].name")).toEqual([]);
  });

  it('filters after a recursive descent', () => {
    expect(q('$..services[?(@.price < 1000)].name')).toEqual(['Perfume']);
  });
});

describe('parseJsonPath', () => {
  it('rejects malformed paths', () => {
    expect(() => parseJsonPath('')).toThrow(JsonPathError);
    expect(() => parseJsonPath('$.items[')).toThrow(JsonPathError);
    expect(() => parseJsonPath('$.items[?(@.a ==)]')).toThrow(JsonPathError);
    expect(() => parseJsonPath("$.items[?(@.a == 'x']")).toThrow(JsonPathError);
  });

  it('reports validity without throwing', () => {
    expect(jsonPathIsValid('$.data.services[*].name')).toBe(true);
    expect(jsonPathIsValid("$.a[?(@.b == 'c')]")).toBe(true);
    expect(jsonPathIsValid('$.items[')).toBe(false);
    expect(jsonPathIsValid('   ')).toBe(false);
  });
});

describe('runtime constraints', () => {
  it('never reaches for eval or new Function', () => {
    // Workers forbid both, and every off-the-shelf JSONPath library compiles
    // its filters into one of them — which is why this engine exists.
    const source = queryJsonPath.toString() + parseJsonPath.toString();
    expect(source).not.toContain('eval(');
    expect(source).not.toContain('new Function');
  });

  it('does not choke on a deeply nested document', () => {
    let doc: unknown = { name: 'leaf' };
    for (let i = 0; i < 200; i++) doc = { nested: doc };
    expect(queryJsonPath(doc, '$..name')).toEqual(['leaf']);
  });
});
