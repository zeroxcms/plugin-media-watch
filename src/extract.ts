// ============================================================
// Selector extraction — "which part of the fetched page goes into this field".
//
// Runs on the HTML string, using the runtime's own HTMLRewriter, so a watch
// behaves identically whether the HTML came from a plain fetch or from a
// browser session. One selector language, one set of results, and the whole
// thing is testable without a browser.
//
// HTMLRewriter only ever hands a text handler the chunks whose *direct* parent
// matched, so `.title` would miss `<h1 class="title"><span>Hi</span></h1>`.
// Everything therefore goes through capture frames: a matched element pushes a
// frame, a universal `*` handler appends every descendant tag and text chunk
// into whatever frames are open, and the frame closes with the element. That
// gives inner text and inner HTML from one pass.
// ============================================================

import type { ExtractKind, Transform } from './watch';

/** HTML elements with no closing tag, so nothing tries to emit one. */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** Guards a runaway capture on a pathological page. */
const MAX_CAPTURE_CHARS = 200_000;

export interface ExtractRequest {
  /** Identifies the result — the target field path, in practice. */
  key: string;
  selector: string;
  extract: ExtractKind;
  /** Attribute to read when `extract` is `attr`. */
  attribute?: string;
  multiple?: boolean;
  separator?: string;
  transform?: Transform;
}

export interface ExtractResult {
  key: string;
  /** The final, transformed value written to the field. */
  value: string;
  /** How many elements the selector matched, before `multiple` was applied. */
  matches: number;
}

interface Frame {
  html: string;
  text: string;
  truncated: boolean;
}

/**
 * Runs every request against one HTML document in a single streaming pass.
 *
 * A selector the runtime rejects yields an empty value rather than failing the
 * whole run — one bad row in the mapping table must not stop the other fields
 * from updating — and is reported through `matches: 0`.
 */
export async function extractFromHtml(
  html: string,
  requests: ExtractRequest[],
): Promise<ExtractResult[]> {
  if (requests.length === 0) return [];

  const collected = new Map<string, string[]>();
  const counts = new Map<string, number>();
  for (const request of requests) {
    collected.set(request.key, []);
    counts.set(request.key, 0);
  }

  // Frames open while their element is being streamed. `skipNextElement`
  // stops the universal handler from writing a matched element's own start tag
  // into the frame that element just opened — a field wants inner HTML.
  const frames: Frame[] = [];
  let skipNextElement = false;

  const appendToFrames = (htmlChunk: string, textChunk: string): void => {
    for (const frame of frames) {
      if (frame.truncated) continue;
      if (frame.html.length + htmlChunk.length > MAX_CAPTURE_CHARS) {
        frame.truncated = true;
        continue;
      }
      frame.html += htmlChunk;
      frame.text += textChunk;
    }
  };

  const needsCapture = requests.some((request) => request.extract === 'text' || request.extract === 'html');

  let rewriter = new HTMLRewriter();

  // Matched-element handlers first, so a matched element pushes its frame
  // before the universal handler sees it and can flag itself to be skipped.
  // Selectors are validated up front so one unusable row cannot take the
  // whole run down: it is reported as zero matches and the other fields still
  // update.
  const invalid = new Set<string>();
  for (const request of requests) {
    if (!selectorIsValid(request.selector)) {
      invalid.add(request.key);
      continue;
    }
    try {
      rewriter = rewriter.on(request.selector, {
        element(element) {
          counts.set(request.key, (counts.get(request.key) ?? 0) + 1);

          if (request.extract === 'attr') {
            const name = (request.attribute ?? '').trim();
            const value = name ? element.getAttribute(name) : null;
            // Attribute values arrive as raw source, so `?a=1&amp;b=2` needs
            // decoding before it is stored as a field value.
            collected.get(request.key)!.push(value === null ? '' : decodeEntities(value));
            return;
          }
          if (request.extract === 'count') return;

          const frame: Frame = { html: '', text: '', truncated: false };
          frames.push(frame);
          skipNextElement = true;

          const finish = (): void => {
            const index = frames.indexOf(frame);
            if (index !== -1) frames.splice(index, 1);
            collected.get(request.key)!.push(request.extract === 'html' ? frame.html : frame.text);
          };

          // A void element never fires an end tag, so waiting for one would
          // leave the frame open and swallow the rest of the page.
          if (VOID_ELEMENTS.has(element.tagName.toLowerCase())) {
            skipNextElement = false;
            finish();
            return;
          }
          element.onEndTag(() => finish());
        },
      });
    } catch {
      invalid.add(request.key);
    }
  }

  if (needsCapture) {
    rewriter = rewriter.on('*', {
      element(element) {
        if (skipNextElement) {
          skipNextElement = false;
          return;
        }
        if (frames.length === 0) return;

        const tagName = element.tagName.toLowerCase();
        appendToFrames(serializeStartTag(element, tagName), '');
        if (!VOID_ELEMENTS.has(tagName)) {
          element.onEndTag(() => appendToFrames(`</${tagName}>`, ''));
        }
      },
      text(chunk) {
        if (frames.length === 0) return;
        // Chunks are raw source: already-escaped markup for the HTML capture,
        // and something that still needs decoding for the text capture.
        appendToFrames(chunk.text, decodeEntities(chunk.text));
      },
    });
  }

  // `transform` walks the document; the body is discarded, only the handler
  // side effects matter. A parse failure leaves whatever was collected before
  // it, which is still better than losing every field.
  try {
    await rewriter.transform(new Response(html)).arrayBuffer();
  } catch {
    frames.length = 0;
  }

  return requests.map((request) => {
    if (invalid.has(request.key)) return { key: request.key, value: '', matches: 0 };
    const matches = counts.get(request.key) ?? 0;
    if (request.extract === 'count') {
      return { key: request.key, value: String(matches), matches };
    }
    const values = (collected.get(request.key) ?? []).map((value) => normalize(value, request.extract));
    const chosen = request.multiple ? values : values.slice(0, 1);
    const joined = chosen.join(request.separator ?? '\n');
    return { key: request.key, value: applyTransform(joined, request.transform ?? 'none'), matches };
  });
}

/** Whether the runtime accepts a selector — used to validate the editor's input. */
export function selectorIsValid(selector: string): boolean {
  if (!selector.trim()) return false;
  try {
    new HTMLRewriter().on(selector, { element() {} });
    return true;
  } catch {
    return false;
  }
}

export function applyTransform(value: string, transform: Transform): string {
  switch (transform) {
    case 'lower':
      return value.toLowerCase();
    case 'upper':
      return value.toUpperCase();
    case 'strip_tags':
      return collapse(value.replace(/<[^>]*>/g, ' '));
    case 'number': {
      // Keeps the first number in the text, so "US$ 1,234.50 / night" reads as
      // 1234.50 rather than as nothing at all.
      const match = value.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
      return match ? match[0] : '';
    }
    case 'none':
    default:
      return value;
  }
}

/**
 * Text is collapsed to single spaces because HTML source indentation is not
 * content; captured HTML is only trimmed, since its whitespace may matter.
 */
function normalize(value: string, extract: ExtractKind): string {
  return extract === 'html' ? value.trim() : collapse(value);
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Rebuilds a start tag for the HTML capture.
 *
 * Attribute values are the raw source, so anything that needed escaping in the
 * document is still escaped here — re-escaping would double it. A literal `"`
 * cannot appear in a raw value for the same reason, so double quotes are safe.
 */
function serializeStartTag(element: Element, tagName: string): string {
  let tag = `<${tagName}`;
  for (const [name, value] of element.attributes) {
    tag += ` ${name}="${value}"`;
  }
  return `${tag}>`;
}

/** The named references worth carrying; everything numeric is handled below. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', deg: '°', middot: '·', bull: '•',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', times: '×',
  divide: '÷', pound: '£', euro: '€', yen: '¥', cent: '¢', sect: '§',
  para: '¶', dagger: '†', permil: '‰', prime: '′', Prime: '″',
};

/**
 * Turns HTML source text into the characters a reader sees.
 *
 * Deliberately not a complete entity table: the named set above plus every
 * numeric reference covers what appears in real page text, and an unrecognized
 * `&something;` is left exactly as written rather than mangled.
 */
export function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, reference: string) => {
    if (reference.startsWith('#')) {
      const isHex = reference[1] === 'x' || reference[1] === 'X';
      const code = Number.parseInt(isHex ? reference.slice(2) : reference.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[reference] ?? match;
  });
}
