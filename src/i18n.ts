// ============================================================
// Translation keys for the admin UI.
//
// The plugin ships `views/locales/<locale>.json`, which the CMS's client
// renderer loads for any plugin whose manifest says `i18n: true`. Templates
// look a string up with the host's `t` filter, always passing the English as
// the fallback:
//
//   {{ "plugins.media-watch.common.save" | t: "Save" }}
//
// so an untranslated locale reads correctly instead of showing a raw key. The
// core catalog is merged over the plugin's, which is why every key here is
// namespaced under the plugin id.
//
// Strings this Worker builds rather than the template — a step's label, a run
// outcome, a flash — travel as a key AND its English, and the template applies
// the filter: `{{ step.labelKey | t: step.label }}`.
// ============================================================

/** Translation-key prefix for everything this plugin renders. */
export const I18N = 'plugins.media-watch';

/**
 * Flash messages this plugin raises, keyed by their translation key.
 *
 * A flash crosses a redirect as a query parameter, so what travels is the key;
 * `flashParts` turns it back into key + English on the way into a view. A flash
 * the host wrote (its own "Page updated successfully") is not in this table and
 * passes through untranslated, which is what the host does with it too.
 */
const FLASHES: Record<string, string> = {
  [`${I18N}.flash.created`]: 'Watch created — add the fields to capture.',
  [`${I18N}.flash.paused`]: 'Watch paused.',
  [`${I18N}.flash.resumed`]: 'Watch resumed.',
  [`${I18N}.flash.deleted`]: 'Watch deleted. The page it produced was kept.',
};

/** A flash as `{ key, message }` — a blank key means "render it verbatim". */
export function flashParts(raw: string): { key: string; message: string } {
  const english = FLASHES[raw];
  return english ? { key: raw, message: english } : { key: '', message: raw };
}
