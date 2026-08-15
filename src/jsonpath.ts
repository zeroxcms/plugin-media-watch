// ============================================================
// JSONPath, without eval.
//
// Workers forbid `eval` and `new Function`, and every off-the-shelf JSONPath
// library compiles filter expressions into one or the other — they throw at
// runtime here. So the filter grammar is parsed and interpreted directly.
//
// Supported:
//   $                 root (optional; a bare `data.items` is rooted implicitly)
//   .name  ['name']   child
//   ..name  ..*       recursive descent
//   [*]  .*           every element or property
//   [2]  [-1]         index, negative counting from the end
//   [1:4]  [:3]       slice
//   [0,2]             union of indexes
//   [?(@.price > 100 && @.name != 'x')]   filter
//
// Filters take @ references, string/number/boolean/null literals, the
// comparisons == != < <= > >=, `&&`, `||`, `!`, and parentheses. A bare
// reference — `[?(@.price)]` — tests that the value exists and is not falsy.
// ============================================================

export type JsonValue = unknown;

interface ChildStep { kind: 'child'; name: string }
interface WildcardStep { kind: 'wildcard' }
interface DescendStep { kind: 'descend'; name: string | null }
interface IndexStep { kind: 'index'; indexes: number[] }
interface SliceStep { kind: 'slice'; start: number | null; end: number | null }
interface FilterStep { kind: 'filter'; expression: FilterNode }

type Step = ChildStep | WildcardStep | DescendStep | IndexStep | SliceStep | FilterStep;

type FilterNode =
  | { kind: 'or' | 'and'; left: FilterNode; right: FilterNode }
  | { kind: 'not'; operand: FilterNode }
  | { kind: 'compare'; op: string; left: FilterNode; right: FilterNode }
  | { kind: 'current'; path: Step[] }
  | { kind: 'literal'; value: JsonValue };

export class JsonPathError extends Error {}

/** Whether a path parses — used to validate an editor's input. */
export function jsonPathIsValid(path: string): boolean {
  try {
    parseJsonPath(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every value the path selects, in document order.
 *
 * A path that matches nothing yields an empty list rather than throwing: a
 * mapping whose data has not arrived yet is an ordinary state, not an error.
 * Only a malformed path throws, and that is a mistake worth reporting.
 */
export function queryJsonPath(doc: JsonValue, path: string): JsonValue[] {
  return evaluate(doc, parseJsonPath(path));
}

// ── Parsing ───────────────────────────────────────────────────────────────────

export function parseJsonPath(path: string): Step[] {
  const source = path.trim();
  if (!source) throw new JsonPathError('Empty path');

  const reader = new Reader(source);
  reader.skipSpace();
  // `$` is optional so `data.items[*].name` reads as naturally as `$.data…`.
  if (reader.peek() === '$') reader.next();

  const steps: Step[] = [];
  while (!reader.done()) {
    reader.skipSpace();
    if (reader.done()) break;

    const char = reader.peek();
    if (char === '.') {
      reader.next();
      if (reader.peek() === '.') {
        reader.next();
        steps.push(readDescend(reader));
        continue;
      }
      if (reader.peek() === '*') {
        reader.next();
        steps.push({ kind: 'wildcard' });
        continue;
      }
      if (reader.peek() === '[') continue; // `.[0]` — tolerate and let [ handle it
      steps.push({ kind: 'child', name: readName(reader) });
      continue;
    }
    if (char === '[') {
      steps.push(readBracket(reader));
      continue;
    }
    if (steps.length === 0) {
      // Leading segment with no dot: `data.items`.
      steps.push({ kind: 'child', name: readName(reader) });
      continue;
    }
    throw new JsonPathError(`Unexpected "${char}" at ${reader.position}`);
  }

  if (steps.length === 0) throw new JsonPathError('Path selects nothing');
  return steps;
}

function readDescend(reader: Reader): DescendStep {
  if (reader.peek() === '*') {
    reader.next();
    return { kind: 'descend', name: null };
  }
  if (reader.peek() === '[') {
    // `..[?(…)]` — descend everywhere, then let the bracket step filter.
    return { kind: 'descend', name: null };
  }
  return { kind: 'descend', name: readName(reader) };
}

function readName(reader: Reader): string {
  const start = reader.position;
  while (!reader.done() && /[A-Za-z0-9_$@-]/.test(reader.peek())) reader.next();
  if (reader.position === start) throw new JsonPathError(`Expected a name at ${start}`);
  return reader.slice(start);
}

function readBracket(reader: Reader): Step {
  reader.expect('[');
  reader.skipSpace();

  if (reader.peek() === '*') {
    reader.next();
    reader.skipSpace();
    reader.expect(']');
    return { kind: 'wildcard' };
  }

  if (reader.peek() === '?') {
    reader.next();
    reader.skipSpace();
    reader.expect('(');
    const expression = parseOr(reader);
    reader.skipSpace();
    reader.expect(')');
    reader.skipSpace();
    reader.expect(']');
    return { kind: 'filter', expression };
  }

  if (reader.peek() === "'" || reader.peek() === '"') {
    const name = readString(reader);
    reader.skipSpace();
    reader.expect(']');
    return { kind: 'child', name };
  }

  // Index, union or slice.
  const body = reader.readUntil(']');
  reader.expect(']');
  const text = body.trim();
  if (text.includes(':')) {
    const [rawStart, rawEnd] = text.split(':', 2);
    return {
      kind: 'slice',
      start: rawStart.trim() === '' ? null : asInteger(rawStart),
      end: rawEnd.trim() === '' ? null : asInteger(rawEnd),
    };
  }
  const indexes = text.split(',').map((part) => asInteger(part));
  return { kind: 'index', indexes };
}

function asInteger(text: string): number {
  const value = Number(text.trim());
  if (!Number.isInteger(value)) throw new JsonPathError(`Expected an integer, got "${text.trim()}"`);
  return value;
}

function readString(reader: Reader): string {
  const quote = reader.next();
  let out = '';
  while (!reader.done()) {
    const char = reader.next();
    if (char === '\\' && !reader.done()) {
      out += reader.next();
      continue;
    }
    if (char === quote) return out;
    out += char;
  }
  throw new JsonPathError('Unterminated string');
}

// ── Filter grammar ────────────────────────────────────────────────────────────

function parseOr(reader: Reader): FilterNode {
  let left = parseAnd(reader);
  for (;;) {
    reader.skipSpace();
    if (!reader.startsWith('||')) return left;
    reader.skip(2);
    left = { kind: 'or', left, right: parseAnd(reader) };
  }
}

function parseAnd(reader: Reader): FilterNode {
  let left = parseComparison(reader);
  for (;;) {
    reader.skipSpace();
    if (!reader.startsWith('&&')) return left;
    reader.skip(2);
    left = { kind: 'and', left, right: parseComparison(reader) };
  }
}

const COMPARISONS = ['==', '!=', '<=', '>=', '<', '>'];

function parseComparison(reader: Reader): FilterNode {
  const left = parseOperand(reader);
  reader.skipSpace();
  for (const op of COMPARISONS) {
    if (reader.startsWith(op)) {
      reader.skip(op.length);
      return { kind: 'compare', op, left, right: parseOperand(reader) };
    }
  }
  return left;
}

function parseOperand(reader: Reader): FilterNode {
  reader.skipSpace();
  if (reader.peek() === '!') {
    reader.next();
    return { kind: 'not', operand: parseOperand(reader) };
  }
  if (reader.peek() === '(') {
    reader.next();
    const inner = parseOr(reader);
    reader.skipSpace();
    reader.expect(')');
    return inner;
  }
  if (reader.peek() === '@') {
    reader.next();
    const steps: Step[] = [];
    for (;;) {
      if (reader.peek() === '.') {
        reader.next();
        if (reader.peek() === '.') {
          reader.next();
          steps.push(readDescend(reader));
          continue;
        }
        steps.push({ kind: 'child', name: readName(reader) });
        continue;
      }
      if (reader.peek() === '[') {
        steps.push(readBracket(reader));
        continue;
      }
      break;
    }
    return { kind: 'current', path: steps };
  }
  if (reader.peek() === "'" || reader.peek() === '"') {
    return { kind: 'literal', value: readString(reader) };
  }

  const start = reader.position;
  while (!reader.done() && /[A-Za-z0-9_.+-]/.test(reader.peek())) reader.next();
  const text = reader.slice(start);
  if (text === '') throw new JsonPathError(`Expected a value at ${start}`);
  if (text === 'true') return { kind: 'literal', value: true };
  if (text === 'false') return { kind: 'literal', value: false };
  if (text === 'null') return { kind: 'literal', value: null };
  const numeric = Number(text);
  if (!Number.isNaN(numeric)) return { kind: 'literal', value: numeric };
  return { kind: 'literal', value: text };
}

// ── Evaluation ────────────────────────────────────────────────────────────────

function evaluate(doc: JsonValue, steps: Step[]): JsonValue[] {
  let nodes: JsonValue[] = [doc];
  for (const step of steps) {
    const next: JsonValue[] = [];
    for (const node of nodes) applyStep(node, step, next);
    nodes = next;
  }
  return nodes;
}

function applyStep(node: JsonValue, step: Step, out: JsonValue[]): void {
  switch (step.kind) {
    case 'child': {
      if (isRecord(node) && Object.hasOwn(node, step.name)) out.push(node[step.name]);
      // A child step over an array maps across it, so `items.name` behaves like
      // `items[*].name` — the shape an editor tends to write first.
      else if (Array.isArray(node)) {
        for (const entry of node) {
          if (isRecord(entry) && Object.hasOwn(entry, step.name)) out.push(entry[step.name]);
        }
      }
      return;
    }
    case 'wildcard': {
      if (Array.isArray(node)) out.push(...node);
      else if (isRecord(node)) out.push(...Object.values(node));
      return;
    }
    case 'descend': {
      walk(node, (value) => {
        if (step.name === null) out.push(value);
        else if (isRecord(value) && Object.hasOwn(value, step.name)) out.push(value[step.name]);
      });
      return;
    }
    case 'index': {
      if (!Array.isArray(node)) return;
      for (const index of step.indexes) {
        const position = index < 0 ? node.length + index : index;
        if (position >= 0 && position < node.length) out.push(node[position]);
      }
      return;
    }
    case 'slice': {
      if (!Array.isArray(node)) return;
      const start = step.start === null ? 0 : step.start < 0 ? node.length + step.start : step.start;
      const end = step.end === null ? node.length : step.end < 0 ? node.length + step.end : step.end;
      for (let i = Math.max(0, start); i < Math.min(node.length, end); i++) out.push(node[i]);
      return;
    }
    case 'filter': {
      const candidates = Array.isArray(node) ? node : isRecord(node) ? Object.values(node) : [];
      for (const candidate of candidates) {
        if (truthy(resolve(candidate, step.expression))) out.push(candidate);
      }
      return;
    }
  }
}

/** Visits a node and everything beneath it, parents before children. */
function walk(node: JsonValue, visit: (value: JsonValue) => void): void {
  visit(node);
  if (Array.isArray(node)) {
    for (const entry of node) walk(entry, visit);
  } else if (isRecord(node)) {
    for (const value of Object.values(node)) walk(value, visit);
  }
}

function resolve(current: JsonValue, node: FilterNode): JsonValue {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'current': {
      const found = evaluate(current, node.path);
      return node.path.length === 0 ? current : found.length ? found[0] : undefined;
    }
    case 'not':
      return !truthy(resolve(current, node.operand));
    case 'and':
      return truthy(resolve(current, node.left)) && truthy(resolve(current, node.right));
    case 'or':
      return truthy(resolve(current, node.left)) || truthy(resolve(current, node.right));
    case 'compare': {
      const left = resolve(current, node.left);
      const right = resolve(current, node.right);
      return compare(node.op, left, right);
    }
  }
}

function compare(op: string, left: JsonValue, right: JsonValue): boolean {
  if (op === '==') return looseEquals(left, right);
  if (op === '!=') return !looseEquals(left, right);

  // Ordering only means something for two numbers; anything else is false
  // rather than a surprising string comparison.
  const a = Number(left);
  const b = Number(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  return false;
}

function looseEquals(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  // `@.id == 42` should match the string "42" too: JSON payloads are
  // inconsistent about numeric ids, and an editor should not have to care.
  if (left === null || right === null || left === undefined || right === undefined) return false;
  if (typeof left === 'object' || typeof right === 'object') return false;
  return String(left) === String(right);
}

function truthy(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Reader ────────────────────────────────────────────────────────────────────

class Reader {
  position = 0;

  constructor(private readonly source: string) {}

  done(): boolean {
    return this.position >= this.source.length;
  }

  peek(): string {
    return this.source[this.position] ?? '';
  }

  next(): string {
    return this.source[this.position++] ?? '';
  }

  skip(count: number): void {
    this.position += count;
  }

  skipSpace(): void {
    while (!this.done() && /\s/.test(this.peek())) this.position++;
  }

  startsWith(text: string): boolean {
    return this.source.startsWith(text, this.position);
  }

  slice(from: number): string {
    return this.source.slice(from, this.position);
  }

  expect(char: string): void {
    if (this.peek() !== char) {
      throw new JsonPathError(`Expected "${char}" at ${this.position}`);
    }
    this.position++;
  }

  readUntil(char: string): string {
    const start = this.position;
    while (!this.done() && this.peek() !== char) this.position++;
    return this.source.slice(start, this.position);
  }
}
