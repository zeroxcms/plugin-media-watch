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

`/admin/plugins/media-watch/watches` lists the watches; **a watch is edited at
its own page URL**, `/admin/pages/<id>/edit`, like any other CMS page. The
manifest claims `media_watch` in `editViews`, so the CMS hands that screen to
this plugin: the editor below is what it renders, and its form posts to the
CMS's own save handler, which keeps versioning, auto-publish, page hooks and
the co-authoring presence bar exactly as they are for every other page type.
(`/admin/plugins/media-watch/watches/<id>` redirects there.)

1. **Source** — the link to monitor, how to fetch it, how often to check, an
   optional user agent, and optionally **a link per language**.
2. **Steps before capture** — run in order once the link opens, then the page is
   captured. Browser mode only.
3. **Target page** — the page type to fill in, an optional parent page, and the
   auto-publish switch. The draft page is created on the first change and
   updated from then on.
4. **Pages by match index** — optional. When the link lists several items, bind
   an existing page to each one instead of keeping a single draft.
5. **Fields to capture** — one row per field: a CSS selector, what to take from
   what it matched, and which field of the target page type it goes into. The
   field dropdown is built from the page type you chose, so it lists exactly the
   fields that page type has.
6. **Preview** fetches with the values on screen and reports what each selector
   matched, without writing anything — neither the watch nor the target page.
   The values stay on screen, unsaved, until you press **Save**. **Save & run
   now** does a real run, and stores the definition it ran so the sweep goes on
   using it.

Because the field list depends on the target page type, **save after changing
the page type** and the Field column repopulates.

### Several pages from one link

A source page that lists items — seven services, each with a heading and a price
— can keep a CMS page per item up to date. In **Pages by match index**, add a
row per item: the match index on the left, the existing page on the right.

```
index 0  →  Bridal makeup      (#1042)
index 1  →  Personal perfume   (#1043)
```

While any row is set, those pages are updated instead of the single draft above,
and every **One match** field reads its value at that row's index — so the
mapping rows describe the shape of *one* item and the index says which item. A
field set to **All matches** is not indexed, so every bound page gets the same
value; that is how a shared field (a shop name, a notice) reaches them all.

The link is fetched **once** no matter how many pages it feeds: extraction keeps
every match, and each page reads its own position out of the result.

An index past the end of the matches writes blanks to that page rather than
falling back to the first match — quietly filling a page with another item's
content is the worse failure. Run a preview to see how many matches there are
and what sits at each index; the result panel groups values by index and names
the page each one is headed for.

### One source per language

Page types have localized fields, and a site usually publishes each language at
its own URL. So a watch's main link is the **default language's** page, and
"Other languages" adds a `language + link` row for each of the others. Up to
five pages in total.

Every language is fetched with the *same* steps and the *same* selectors — the
translated page is assumed to have the same shape, which is what a localized
site normally gives you.

What each field kind does with the results:

| Field kind | Filled from |
| --- | --- |
| Localized (`title`, `body`, …) | every language, each into its own slot |
| Scalar, pointer, `$name`, `$slug` | the default language only |

A single-valued field cannot hold two languages, so the other languages' reading
of it is discarded rather than left to whichever happened to be written last.

Languages are fetched in sequence, sharing one time budget, so adding a
translation makes a run slower rather than pushing it past the Worker's limits.
**A language that fails does not sink the run**: the ones that resolved are
still written and the failure is reported per language. Only when *every*
language fails is nothing written.

Change detection covers all languages — an edit to the English page alone is a
change, and the run panel labels it `title (en)`.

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
| `scroll` | value = max passes (blank = 40) | steps down a screen at a time until the page stops growing |
| `press` | value = key name | e.g. `Enter` |

**Infinite scroll.** A `scroll` step walks down the page about a screen at a
time, pausing at the bottom for the next batch, and stops once it is both fully
scrolled and no longer growing. How many passes a list needs is a property of
the data, not something an editor can know in advance, so it is measured rather
than configured; the value is only a ceiling (blank means 40, hard cap 200), with
the session deadline as the other backstop.

It steps rather than jumping because a jump never puts the viewport *through*
the middle of the page, and a section that renders only when scrolled into view
is then skipped entirely.

**Virtualized lists.** Many long lists mount only the rows near the viewport and
drop the rest, so by the time a scroll reaches the bottom the rows at the top no
longer exist in the document — capturing once at the end would return only the
tail. The DOM is therefore captured after every scroll pass (up to 12
snapshots), and extraction merges them in first-seen order. Values are
de-duplicated across snapshots, since the overlap between consecutive captures
is exactly what stitches the list back together; two rows reading identically
therefore collapse into one. A page with no scroll step yields a single
snapshot and is not de-duplicated at all.

A step that fails stops the run: later steps almost always depend on it, and
capturing the wrong page would overwrite the draft with content nobody asked
for. The whole session is capped at 55 seconds.

### Reading the API instead of the page

Most modern pages render from JSON they fetch, and that JSON is a far better
source than the DOM it produces: it is **complete** (no virtualization — every
item is there whether or not it has been scrolled into view) and **correctly
shaped** (each item's fields sit together in one object, so the Nth title and
the Nth price always belong to the same item).

Set a field row's source to **JSON** and its selector becomes a JSONPath:

```
$..items[*].name              every item's name
$..items[*].price.formatted   the matching price
$.data.services[2].name       one specific item
$..items[?(@.price > 100)].name   filtered
```

Supported: `$`, `.name`, `['name']`, `..name` (recursive descent), `[*]`, `[2]`,
`[-1]`, `[0,2]`, `[1:4]`, and `[?(…)]` filters with `==` `!=` `<` `<=` `>` `>=`,
`&&`, `||`, `!` and parentheses. Written from scratch rather than taken off the
shelf, because Workers forbid `eval` and `new Function` and every JSONPath
library compiles its filters into one of them.

Where the JSON comes from:

- **`browser` mode** records every JSON response the page fetches for itself
  (up to 24, 2MB each). Nothing has to be reverse-engineered — the page makes
  its own request, however exotic; Fresha's, for instance, is a POST to
  `/graphql` carrying a persisted-query hash that changes on every deploy.
  After a run the panel lists the URLs it captured, so you can see what is
  available; the **from** box on a row pins it to one of them by URL substring.
- **`http` mode** treats a link that answers with `content-type: json` as a data
  source directly — no browser at all.

A row whose path matches nothing in the first response is tried against the
next, so the common case needs no `from` at all. Responses are *not* merged: a
page often fetches the same shape twice (a prefetch, then the real thing), and
concatenating them would silently double every list.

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
page name) and `$slug` (its URL). Localized fields are written into the slot of
the language whose source page produced the value (see "One source per
language"); pointers are written under `_pointers`.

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

## Languages

The admin UI is translated: the manifest sets `i18n: true`, and the catalogs
live in `views/locales/<locale>.json` (`en`, `zh-hant`, `zh-hans`). The CMS
fetches them for the signed-in editor's interface language and merges its own
catalog on top, so every key is namespaced `plugins.media-watch.*` — and an
administrator can override any string at **Settings → Languages →
Translations** without touching this plugin.

Templates ask for a string with the host's `t` filter and always pass the
English as the fallback:

```liquid
{{ "plugins.media-watch.common.save" | t: "Save" }}
```

so a locale that has not been translated yet reads correctly instead of showing
a raw key. Strings this Worker builds rather than the template — a step's
label, a run outcome, a flash message — travel as a key *and* its English, and
the template applies the filter: `{{ step.labelKey | t: step.label }}`. Adding
one means adding it to all three catalogs; the test suite fails on a key that
exists in one and not another, on a missing `{count}`-style placeholder, and on
a template key with no catalog entry.

Two things stay English: the browser tab title (the CMS's layout renders a
plugin's title without the filter) and technical values shown as data — a
field's blueprint path, a selector, the per-field match counts in a preview.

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
   admin screens show "the CMS refused the request". The page picker shows partly
   hidden names for types that hold contact details. A watch needs no more than
   that, so it asks for no approval to see them.
3. Approve `/assets/watch-editor.js` under Plugins → Media Watch → assets. The
   script is cosmetic only (it dims the inputs a row does not use), so the editor
   is fully usable while it is unapproved — and it needs re-approval after every
   deploy that changes its bytes.
4. Enable the plugin.

### Service token

The sweep runs with no signed-in user. The manifest requires `scoped-service-identity`,
so the CMS refuses every write that has neither a proven user nor a service token.
Issue one grant for each CMS (job `sweep`), as described in `docs/plugin-service-grants.md`
of the CMS:

- `actions`: `page-update`, `page-create`, and `page-publish` if a watch publishes its
  pages or fills in their dates
- `types` and `wholeTypes`: `media_watch` and every page type the watches write to

Keep the token with the CMS it belongs to:

- A CMS enrolled in `TENANTS`: add `SERVICE_TOKEN_SWEEP` to `vars` in the KV record
  `tenant:<CMS origin>`, and leave the rest of the record as it is.
- A single CMS set with `CMS_URL`: `wrangler secret put SERVICE_TOKEN_SWEEP`. The Worker never
  uses this secret for a CMS in `TENANTS`.

Without the token no watch is checked on schedule, and the Worker log names `SERVICE_TOKEN_SWEEP`. Install the grant, the
token and this version of the plugin together: the CMS takes the token only once it
has seen this manifest, and refuses unproven writes from then on. It then also checks
the CMS role of signed-in users: saving or running a watch needs
`content:write`, and `content:publish` when it publishes.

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
- **Every language shares one set of steps and selectors**, so a translated page
  built from different markup needs its own watch.
- **Five language sources per watch**, the default language included.
- **No repeater fields.** Field targets are single-value blueprint leaves; paths
  inside repeating blocks (`gallery[*].caption`) are not offered, because writing
  into one means deciding how many items a selector produces and how they merge
  with what is already there.
- **Selector coverage is HTMLRewriter's**, not a full browser's — see above.
  A JSON row sidesteps this entirely.
- **DOM rows on a list page can misalign.** Each selector matches across the
  whole document independently, so an item missing one field shifts every later
  item for that field alone. JSON rows do not have this problem, and are the
  right choice for anything list-shaped.
- Captures are capped at 5 MB per page and 200 000 characters per field.
