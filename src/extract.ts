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
  /**
   * Which match to take, indexed like the `querySelectorAll` result the
   * selector describes: 0 is the first, and a negative index counts back from
   * the end. Ignored when `multiple` is set.
   */
  index?: number;
  multiple?: boolean;
  separator?: string;
  transform?: Transform;
}

export interface ExtractResult {
  key: string;
  /** The final, transformed value written to the field. */
  value: string;
  /**
   * Every match, transformed, in document order. `value` is one of these (or
   * all of them joined) — this is what lets a single fetch feed several target
   * pages, one per index, without re-parsing the document for each.
   */
  values: string[];
  /** How many elements the selector matched, before `multiple` was applied. */
  matches: number;
}

interface Frame {
  key: string;
  extract: ExtractKind;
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

  // Frames currently capturing. `pendingOpens` holds the ones opened by the
  // element being handled right now, which the universal handler below adopts.
  const frames: Frame[] = [];
  let pendingOpens: Frame[] = [];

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

  const closeFrames = (opened: Frame[]): void => {
    for (const frame of opened) {
      const index = frames.indexOf(frame);
      if (index !== -1) frames.splice(index, 1);
      collected.get(frame.key)!.push(frame.extract === 'html' ? frame.html : frame.text);
    }
  };

  const needsCapture = requests.some((request) => request.extract === 'text' || request.extract === 'html');

  let rewriter = new HTMLRewriter();

  // Matched-element handlers are registered before the universal one, and
  // handlers run in registration order, so an element's frames are always
  // queued in `pendingOpens` by the time the universal handler sees it.
  //
  // Selectors are validated up front so one unusable row cannot take the whole
  // run down: it is reported as zero matches and the other fields still update.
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

          // Only queued here. Closing is the universal handler's job: workerd
          // keeps ONE end-tag callback per element, so a second `onEndTag` on
          // the same element REPLACES the first — two mapping rows sharing a
          // selector would leave the earlier row's frame open forever, and it
          // would collect nothing at all.
          const frame: Frame = { key: request.key, extract: request.extract, html: '', text: '', truncated: false };
          frames.push(frame);
          pendingOpens.push(frame);
        },
      });
    } catch {
      invalid.add(request.key);
    }
  }

  if (needsCapture) {
    rewriter = rewriter.on('*', {
      element(element) {
        const tagName = element.tagName.toLowerCase();
        const isVoid = VOID_ELEMENTS.has(tagName);

        if (pendingOpens.length) {
          // This element is the capture root for those frames, so its own start
          // tag is not part of their inner HTML.
          const opened = pendingOpens;
          pendingOpens = [];
          // A void element fires no end tag; waiting for one would leave the
          // frame open and swallow the rest of the page.
          if (isVoid) closeFrames(opened);
          else element.onEndTag(() => closeFrames(opened));
          return;
        }

        if (frames.length === 0) return;
        appendToFrames(serializeStartTag(element, tagName), '');
        if (!isVoid) element.onEndTag(() => appendToFrames(`</${tagName}>`, ''));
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
    if (invalid.has(request.key)) return { key: request.key, value: '', values: [], matches: 0 };
    const matches = counts.get(request.key) ?? 0;
    if (request.extract === 'count') {
      return { key: request.key, value: String(matches), values: [String(matches)], matches };
    }
    // Transformed per match rather than after joining, so the Nth value means
    // the same thing whether it is read on its own or as part of a joined list.
    const values = (collected.get(request.key) ?? [])
      .map((value) => applyTransform(normalize(value, request.extract), request.transform ?? 'none'));
    // Every match is kept either way, so `matches` still reports the true total
    // — an editor picking an index needs to see how many there were.
    return { key: request.key, value: chooseValue(values, request), values, matches };
  });
}

/**
 * Picks the value a request wants out of its full list of matches.
 *
 * Separated from the extraction pass so a merged list — one assembled from
 * several snapshots of a virtualized page — can be reduced the same way a
 * single pass is.
 */
export function chooseValue(
  values: string[],
  request: Pick<ExtractRequest, 'index' | 'multiple' | 'separator'>,
): string {
  const chosen = request.multiple ? values : valueAt(values, request.index ?? 0);
  return chosen.join(request.separator ?? '\n');
}

/**
 * Combines per-snapshot results into one, in first-seen order.
 *
 * A virtualized list mounts only the rows near the viewport, so no single
 * snapshot holds them all and the same row appears in several. Values are
 * therefore de-duplicated: two rows that render identical text are
 * indistinguishable to a selector, and collapsing them is far better than
 * repeating the overlap between every pair of snapshots.
 *
 * With one snapshot nothing is merged or de-duplicated, so an ordinary page
 * keeps exactly the behaviour it had.
 */
export function mergeExtractResults(
  perSnapshot: ExtractResult[][],
  requests: ExtractRequest[],
): ExtractResult[] {
  if (perSnapshot.length === 0) {
    return requests.map((request) => ({ key: request.key, value: '', values: [], matches: 0 }));
  }

  // De-duplication is what makes overlapping snapshots add up, and it is also
  // the one thing that would corrupt a normal page — where two rows may
  // legitimately read the same. So it applies only when there is more than one
  // snapshot to reconcile.
  const overlapping = perSnapshot.length > 1;

  return requests.map((request, position) => {
    if (request.extract === 'count') {
      // Nothing to de-duplicate: report the most the page ever showed at once.
      const most = Math.max(...perSnapshot.map((results) => results[position]?.matches ?? 0));
      return { key: request.key, value: String(most), values: [String(most)], matches: most };
    }

    const seen = new Set<string>();
    const values: string[] = [];
    for (const results of perSnapshot) {
      for (const value of results[position]?.values ?? []) {
        if (overlapping) {
          if (seen.has(value)) continue;
          seen.add(value);
        }
        values.push(value);
      }
    }
    return { key: request.key, value: chooseValue(values, request), values, matches: values.length };
  });
}

/**
 * The single match an index selects, as a 0- or 1-element list.
 *
 * Indexing follows the `querySelectorAll` result the selector describes, with
 * negatives counting back from the end. An index past either end yields
 * nothing rather than silently falling back to the first match — a mapping
 * that asks for the 5th item and gets the 1st would quietly write the wrong
 * content into the page.
 */
function valueAt(values: string[], index: number): string[] {
  const position = index < 0 ? values.length + index : index;
  return position >= 0 && position < values.length ? [values[position]] : [];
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
