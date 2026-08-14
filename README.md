# plugin-media-watch

Media Watch for 0xCMS — a plugin Worker that monitors a web link and keeps a CMS
draft page in step with it, optionally publishing the moment the link changes.

A **watch** is: a start URL, an optional list of steps to run before the content
is captured (for pages that render with JavaScript, or that need a click or a
scroll first), a target page type, and a table of CSS selectors mapped onto that
page type's fields. When the extracted values change, the draft page is
rewritten. If auto-publish is on, it goes live in the same pass.

The Worker has two entry points: `fetch()` serves the admin UI as client-view
fragments under the host admin chrome, and `scheduled()` runs the polling sweep.

## The editor, end to end

`/admin/plugins/media-watch/watches`

1. **Source** — the link to monitor, how to fetch it, how often to check, an
   optional user agent.
2. **Steps before capture** — run in order once the link opens, then the page is
   captured. Browser mode only.
3. **Target page** — the page type to fill in, an optional parent page, and the
   auto-publish switch. The draft page is created on the first change and
   updated from then on.
4. **Fields to capture** — one row per field: a CSS selector, what to take from
   what it matched, and which field of the target page type it goes into. The
   field dropdown is built from the page type you chose, so it lists exactly the
   fields that page type has.
5. **Save & preview** fetches and reports what each selector matched without
   writing anything. **Save & run now** does a real run.

Because the field list depends on the target page type, **save after changing
the page type** and the Field column repopulates.

### Fetch modes

| Mode | What it does | When |
| --- | --- | --- |
| `http` | one `fetch()`, no JavaScript | the markup is already in the response |
| `browser` | a real Chrome session via Cloudflare Browser Rendering, running the watch's steps, then capturing the DOM | JavaScript-rendered content, or content behind a click / scroll / form |

Browser Rendering is a paid Workers feature and needs the `BROWSER` binding in
`wrangler.toml`. Without it, HTTP-mode watches work normally and a browser-mode
run fails with a message saying so.

Browser mode waits for the page to render **itself** before capturing: the
document load, then up to 15s of network idle. Returning at document load would
capture a single-page app's empty shell and report zero matches everywhere,
which is the whole reason browser mode exists. The idle wait is non-fatal —
analytics beacons, long polling and live chat keep a socket busy indefinitely,
and on those pages the content rendered long before the wait gave up. When the
exact moment matters, add a `wait_for_selector` step rather than relying on
either heuristic.

### Steps

| Action | Uses | Notes |
| --- | --- | --- |
| `goto` | value = URL | move to another page mid-flow |
| `wait` | timing | fixed pause |
| `wait_for_selector` | selector | waits for the element to appear |
| `click` | selector | waits for it, then clicks |
| `type` | selector + value | types into a field |
| `select` | selector + value | picks a `<select>` option |
| `scroll` | value = screens (1–20) | for infinite-scroll lists; pauses between each |
| `press` | value = key name | e.g. `Enter` |

A step that fails stops the run: later steps almost always depend on it, and
capturing the wrong page would overwrite the draft with content nobody asked
for. The whole session is capped at 55 seconds.

### Fields

| Take | Result |
| --- | --- |
| `text` | the element's text, including text in nested elements, whitespace collapsed, entities decoded |
| `html` | the element's inner HTML, markup preserved |
| `attr` | one attribute (`href`, `src`, `content`, …), entity-decoded |
| `count` | how many elements matched |

A selector matches a **list**, exactly like `document.querySelectorAll`, so each
row also says which of the matches it wants:

| Matches | Uses | Result |
| --- | --- | --- |
| One match | **Index** | the match at that position |
| All matches | **Separator** | every match, joined |

The index is 0-based like the `querySelectorAll` result it describes: `0` is the
first match, `2` the third, and a negative index counts back from the end, so
`-1` is the last. An index past either end yields nothing rather than falling
back to the first match — a row asking for the 5th item and silently getting the
1st would write the wrong content into the page. The run and preview panels
always report the **full** match count, so you can see there were 7 and pick
among them.

Several rows may share one selector — `.price` at index 0 into one field and
index 1 into another, or the text of a link into one field and its `href` into
another.

Separators take `\n` for a newline. Each row can also apply a transform
(`lower`, `upper`, `number`, `strip_tags`); `number` pulls the first number out
of surrounding text, so `US$ 1,234.50 / night` becomes `1234.50`.

Targets are the chosen page type's fields, plus two page columns: `$name` (the
page name) and `$slug` (its URL). Localized fields are written in the host's
default language; pointers are written under `_pointers`.

Selectors are evaluated with the runtime's own `HTMLRewriter`, in both modes, so
a selector behaves identically whichever way the page was fetched. That covers
tags, classes, ids, attribute selectors, descendant and child combinators and
`:nth-child()`; it does not cover `:has()` or other selectors HTMLRewriter
rejects. A selector it rejects reports zero matches and leaves the other rows
working.

## What counts as a change

The hash is over the **extracted values**, not the fetched page — a page full of
ad slots and "generated at" stamps changes on every fetch, while the fields an
editor mapped are the only thing whose change should produce a new draft.

Two refusals are deliberate:

- **Every selector matching nothing is treated as an error, not as empty
  content.** It is the signature of a page that changed shape or failed to
  render, and overwriting a good draft with blanks is the one unrecoverable
  mistake here.
- **Deleting a watch never deletes the page it produced.** By then it is
  ordinary content: an editor may have written on top of it, and it may be
  published.

If the target page has been deleted, the next run recreates it.

## Scheduling

The cron sweep runs every 5 minutes and picks up watches whose own interval has
elapsed, oldest check first, at most 8 per tenant per sweep. A watch missed on
one tick is picked up on the next, because "due" is derived from the watch's own
`last_checked_at` and never from a queue. 5 minutes is therefore the finest
interval any watch can have.

## Setup

```bash
npm install
npm run kv:setup            # creates the TENANTS namespace, fills in wrangler.toml
npm run kv:setup:preview
npx wrangler secret put PLUGIN_SECRET
npm run deploy
```

Then in the CMS admin:

1. Register the plugin (disabled), review the manifest, and connect it — the
   manifest sets `autoTenant`, so the CMS enrolls itself.
2. **Approve the page types** under Plugins → Media Watch → Page types. The
   manifest requests `readTypes`/`writeTypes` of `"*"`, which is only a request:
   nothing is readable or writable until an admin approves it. Until then the
   admin screens show "the CMS refused the request".
3. Approve `/assets/watch-editor.js` under Plugins → Media Watch → assets. The
   script is cosmetic only (it dims the inputs a row does not use), so the editor
   is fully usable while it is unapproved — and it needs re-approval after every
   deploy that changes its bytes.
4. Enable the plugin.

For local development, copy `.dev.vars.example` to `.dev.vars`; `CMS_URL` and
`PLUGIN_SECRET` must match the host CMS's own `.dev.vars` or every Plugin API
call 403s.

## Permissions

| Permission | Grants |
| --- | --- |
| `media-watch:view` | see watches and their run history |
| `media-watch:write` | create, edit and delete watches |
| `media-watch:run` | run a watch on demand |

Running is separate from editing on purpose: a run writes (and may publish) a
content page, so an editor can be trusted to press Run without being trusted to
repoint the watch at a different link. `admin` and `editor` roles get everything.

## Development

```bash
npm run typecheck
npm test
```

Tests run inside workerd (`@cloudflare/vitest-pool-workers`), not node —
extraction is built on the runtime's own `HTMLRewriter`, and testing it against
a stand-in would only prove the stand-in works. Miniflare is configured inline
in `vitest.config.mts` rather than from `wrangler.toml`, because the deployed
Worker binds Browser Rendering and a cron trigger that the tests neither have
nor need.

## Known limits

- **One target page per watch.** A watch keeps a single draft in step with a
  link; it does not create a page per item in a list.
- **No repeater fields.** Field targets are single-value blueprint leaves; paths
  inside repeating blocks (`gallery[*].caption`) are not offered, because writing
  into one means deciding how many items a selector produces and how they merge
  with what is already there.
- **Selector coverage is HTMLRewriter's**, not a full browser's — see above.
- Captures are capped at 5 MB per page and 200 000 characters per field.
