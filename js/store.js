/* Armazenamento: no Android guarda em ficheiro (via bridge); no browser usa localStorage.
   Grava sempre nos dois sítios, para o caso de uma falha do bridge.

   Na PWA há ainda uma cópia automática em IndexedDB (últimos snapshots). Se o
   localStorage desaparecer/corromper mas a cópia existir, a app recupera-a
   sozinha no arranque seguinte — sem o utilizador abrir nenhum ficheiro. */
(function (root) {
  'use strict';

  var KEY = 'horas-extra:state:v1';
  var TS_KEY = 'horas-extra:savedAt';
  var DB_NAME = 'horas-extra-backup';
  var DB_VERSION = 1;
  var SNAP = 'snapshots';
  var MAX_SNAPSHOTS = 30;
  var dbPromise = null;
  var saveListeners = [];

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

  function hasUserData(s) {
    if (!s || typeof s !== 'object') { return false; }
    var keys = ['days', 'tips', 'diarias', 'potenciais', 'meses'];
    for (var i = 0; i < keys.length; i++) {
      if (s[keys[i]] && Object.keys(s[keys[i]]).length) { return true; }
    }
    if (s.template && s.template.base64) { return true; }
    if (s.settings && Object.keys(s.settings).length) { return true; }
    return false;
  }

  function openDb() {
    if (dbPromise) { return dbPromise; }
    if (!root.indexedDB) { dbPromise = Promise.resolve(null); return dbPromise; }
    dbPromise = new Promise(function (resolve) {
      var req;
      try { req = root.indexedDB.open(DB_NAME, DB_VERSION); }
      catch (e) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(SNAP)) {
          var st = db.createObjectStore(SNAP, { keyPath: 'id', autoIncrement: true });
          st.createIndex('savedAt', 'savedAt');
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return dbPromise;
  }

  function snapshot(db, json, ts) {
    try {
      var tx = db.transaction(SNAP, 'readwrite');
      var st = tx.objectStore(SNAP);
      st.add({ savedAt: ts, json: json });
      var countReq = st.count();
      countReq.onsuccess = function () {
        var excess = countReq.result - MAX_SNAPSHOTS;
        if (excess > 0) {
          var curReq = st.openCursor();
          var deleted = 0;
          curReq.onsuccess = function () {
            var cur = curReq.result;
            if (!cur || deleted >= excess) { return; }
            cur.delete();
            deleted++;
            cur.continue();
          };
        }
      };
    } catch (e) { /* IndexedDB indisponível: o localStorage continua a funcionar */ }
  }

  var Store = {
    emptyState: emptyState,
    normalise: normalise,
    hasUserData: hasUserData,

    onSave: function (fn) {
      if (typeof fn === 'function') { saveListeners.push(fn); }
    },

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

    reset: function () {
      try { root.localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
      try { root.localStorage.removeItem(TS_KEY); } catch (e) { /* ignore */ }
    },

    save: function (state) {
      var json = JSON.stringify(state);
      var ts = Date.now();
      var ok = true;
      var b = bridge();
      if (b && typeof b.saveState === 'function') {
        try { b.saveState(json); } catch (e) { ok = false; }
      }
      try {
        root.localStorage.setItem(KEY, json);
        root.localStorage.setItem(TS_KEY, String(ts));
      } catch (e) { /* quota */ }
      openDb().then(function (db) {
        if (db) { snapshot(db, json, ts); }
      }).catch(function () { /* sem cópia IndexedDB */ });
      for (var i = 0; i < saveListeners.length; i++) {
        try { saveListeners[i](json); } catch (e) { /* não estragar a gravação */ }
      }
      return ok;
    },

    /* Chamada no arranque. Devolve uma cópia se o localStorage estiver vazio
       (ou se existir uma cópia mais recente do que ele). Callback uma só vez. */
    recover: function (cb) {
      var done = false;
      function finish(s) {
        if (done) { return; }
        done = true;
        clearTimeout(timer);
        try { cb(s); } catch (e) { /* a app continua */ }
      }
      var timer = setTimeout(function () { finish(null); }, 1500);
      if (!root.indexedDB) { finish(null); return; }
      openDb().then(function (db) {
        if (!db) { finish(null); return; }
        var currentRaw = null;
        var currentTs = 0;
        try {
          currentRaw = root.localStorage.getItem(KEY);
          currentTs = Number(root.localStorage.getItem(TS_KEY) || 0) || 0;
        } catch (e) { /* sem localStorage */ }
        var current = normalise(parse(currentRaw));
        var currentHas = hasUserData(current);
        var req;
        try {
          var tx = db.transaction(SNAP, 'readonly');
          req = tx.objectStore(SNAP).openCursor(null, 'prev');
        } catch (e) { finish(null); return; }
        req.onerror = function () { finish(null); };
        req.onsuccess = function () {
          var cur = req.result;
          if (!cur) { finish(null); return; }
          var rec = cur.value;
          var backup = parse(rec && rec.json);
          if (backup) { backup = normalise(backup); }
          if (!backup || !hasUserData(backup)) {
            // Se o último snapshot for vazio mas houver um anterior com dados,
            // continua à procura (ajuda a recuperar de uma gravação acidental).
            if (!currentHas) { cur.continue(); return; }
            finish(null);
            return;
          }
          var use = false;
          if (!currentHas) { use = true; }
          else if (rec.savedAt && rec.savedAt > currentTs + 1500) { use = true; }
          if (!use) { finish(null); return; }
          try {
            root.localStorage.setItem(KEY, rec.json);
            root.localStorage.setItem(TS_KEY, String(rec.savedAt || Date.now()));
          } catch (e) { /* continua em memória */ }
          finish(backup);
        };
      }).catch(function () { finish(null); });
    },

    /* Pede ao sistema para não apagar o armazenamento do site (best-effort). */
    persistStorage: function () {
      try {
        if (root.navigator && navigator.storage && navigator.storage.persist) {
          return navigator.storage.persist().catch(function () { return false; });
        }
      } catch (e) { /* ignorar */ }
      return Promise.resolve(false);
    }
  };

  root.HorasStore = Store;
})(typeof window !== 'undefined' ? window : this);
