// Media watch editor — progressive enhancement only.
//
// Everything this file does is cosmetic: it dims the inputs a row does not use
// (a "Wait" step has no selector; only "attr" needs an attribute name). Adding
// and removing rows is a server round-trip through the `op` submit buttons, so
// the editor is fully usable while this asset is unapproved or drifted — which
// it will be after every deploy that changes these bytes.
(function () {
  'use strict';

  var STEP_USES = {
    goto: { selector: false, value: true },
    wait: { selector: false, value: false },
    wait_for_selector: { selector: true, value: false },
    click: { selector: true, value: false },
    type: { selector: true, value: true },
    select: { selector: true, value: true },
    scroll: { selector: false, value: true },
    press: { selector: false, value: true }
  };

  function setUsed(input, used) {
    if (!input) return;
    input.disabled = false; // never block submission — the value still posts
    input.style.opacity = used ? '' : '0.4';
    if (!used && input.value === '') input.placeholder = '—';
  }

  function bindStep(row) {
    if (row.dataset.bound === '1') return;
    row.dataset.bound = '1';
    var select = row.querySelector('[data-step-action]');
    if (!select) return;

    var apply = function () {
      var uses = STEP_USES[select.value] || { selector: true, value: true };
      setUsed(row.querySelector('[data-step-selector]'), uses.selector);
      setUsed(row.querySelector('[data-step-value]'), uses.value);
    };
    select.addEventListener('change', apply);
    apply();
  }

  function bindField(row) {
    if (row.dataset.bound === '1') return;
    row.dataset.bound = '1';
    var extract = row.querySelector('[data-map-extract]');
    var multiple = row.querySelector('[data-map-multiple]');
    if (!extract && !multiple) return;

    var apply = function () {
      if (extract) setUsed(row.querySelector('[data-map-attribute]'), extract.value === 'attr');
      if (multiple) {
        // Index picks one of the matches; separator joins them all. Exactly
        // one of the two is meaningful at a time.
        var all = multiple.value !== '';
        setUsed(row.querySelector('[data-map-index]'), !all);
        setUsed(row.querySelector('[data-map-separator]'), all);
      }
    };
    if (extract) extract.addEventListener('change', apply);
    if (multiple) multiple.addEventListener('change', apply);
    apply();
  }

  function scan(root) {
    var scope = root || document;
    var steps = scope.querySelectorAll('[data-watch-step]');
    for (var i = 0; i < steps.length; i++) bindStep(steps[i]);
    var fields = scope.querySelectorAll('[data-watch-field]');
    for (var j = 0; j < fields.length; j++) bindField(fields[j]);
  }

  scan(document);
  // The admin shell re-renders plugin views client-side, so expose an
  // idempotent rescan for anything that replaces the fragment.
  window.mediaWatchEditorScan = scan;
}());
