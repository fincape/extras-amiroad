/* Armazenamento: no Android guarda em ficheiro (via bridge); no browser usa localStorage.
   Grava sempre nos dois sítios, para o caso de uma falha do bridge. */
(function (root) {
  'use strict';

  var KEY = 'horas-extra:state:v1';

  function bridge() {
    return (typeof root.AndroidHost !== 'undefined' && root.AndroidHost) ? root.AndroidHost : null;
  }

  function parse(json) {
    if (!json) { return null; }
    try { return JSON.parse(json); } catch (e) { return null; }
  }

  function emptyState() {
    return { version: 1, settings: {}, days: {}, template: null };
  }

  function normalise(s) {
    if (!s || typeof s !== 'object') { return emptyState(); }
    if (!s.days || typeof s.days !== 'object') { s.days = {}; }
    if (!s.settings || typeof s.settings !== 'object') { s.settings = {}; }
    s.version = 1;
    return s;
  }

  var Store = {
    emptyState: emptyState,
    normalise: normalise,

    isNative: function () { return !!bridge(); },
    bridge: bridge,

    load: function () {
      var b = bridge();
      var raw = null;
      if (b && typeof b.loadState === 'function') {
        try { raw = b.loadState(); } catch (e) { raw = null; }
      }
      var s = parse(raw);
      if (!s) {
        try { s = parse(root.localStorage.getItem(KEY)); } catch (e) { s = null; }
      }
      return normalise(s);
    },

    save: function (state) {
      var json = JSON.stringify(state);
      var ok = true;
      var b = bridge();
      if (b && typeof b.saveState === 'function') {
        try { b.saveState(json); } catch (e) { ok = false; }
      }
      try { root.localStorage.setItem(KEY, json); } catch (e) { /* quota */ }
      return ok;
    },

    reset: function () {
      try { root.localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
    }
  };

  root.HorasStore = Store;
})(typeof window !== 'undefined' ? window : this);
