/* Cópia automática no Google Drive (pasta privada da app: appDataFolder).
 *
 * Usa Google Identity Services (modelo de token) e a Drive API v3.
 * O scope é só drive.appdata: a app não vê nem pode tocar noutros ficheiros
 * do Drive do utilizador. Cada pessoa guarda a sua cópia no próprio Drive.
 *
 * A cópia é um JSON com o estado da app (dias, notas, definições e a folha
 * da empresa), por isso o restauro num iPhone novo traz também o template.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.HorasDrive = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var G = (typeof globalThis !== 'undefined') ? globalThis : this;
  var SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  var FILE_NAME = 'ponto-e-extras-backup.json';
  var LS_ENABLED = 'horas-extra:drive:enabled';
  var LS_TOKEN = 'horas-extra:drive:token';
  var LS_LAST = 'horas-extra:drive:lastSync';

  var clientId = '';
  var accessToken = '';
  var tokenExpiresAt = 0;
  var tokenClient = null;
  var pendingAuth = null;
  var silentBlockedUntil = 0;
  var lastError = '';
  var busy = false;
  var listeners = [];

  function storeGet(k, def) {
    try {
      var v = G.localStorage ? G.localStorage.getItem(k) : null;
      return v == null ? def : v;
    } catch (e) { return def; }
  }
  function storeSet(k, v) {
    try { if (G.localStorage) { G.localStorage.setItem(k, v); } } catch (e) { /* quota */ }
  }
  function parse(s) { try { return JSON.parse(s); } catch (e) { return null; } }
  function emit() {
    var st = getStatus();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](st); } catch (e) { /* ignorar */ }
    }
  }
  function configured() { return !!clientId; }
  function gisReady() {
    return !!(G.google && G.google.accounts && G.google.accounts.oauth2
      && typeof G.google.accounts.oauth2.initTokenClient === 'function');
  }
  var gisLoading = false;
  function loadGis() {
    if (gisReady() || gisLoading) { return; }
    gisLoading = true;
    try {
      var s = G.document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = function () { gisLoading = false; emit(); };
      s.onerror = function () {
        gisLoading = false;
        lastError = 'Não foi possível carregar o login da Google.';
        emit();
      };
      G.document.head.appendChild(s);
    } catch (e) {
      gisLoading = false;
    }
  }
  function tokenValid() { return !!accessToken && Date.now() < tokenExpiresAt - 30000; }
  function enabled() { return storeGet(LS_ENABLED, '') === '1'; }
  function setEnabled(v) { storeSet(LS_ENABLED, v ? '1' : '0'); }
  function saveToken() {
    storeSet(LS_TOKEN, JSON.stringify({ access_token: accessToken, expiresAt: tokenExpiresAt }));
  }
  function clearToken() {
    accessToken = '';
    tokenExpiresAt = 0;
    storeSet(LS_TOKEN, '');
  }
  function loadToken() {
    var raw = parse(storeGet(LS_TOKEN, 'null'));
    if (raw && raw.access_token && raw.expiresAt > Date.now() + 30000) {
      accessToken = raw.access_token;
      tokenExpiresAt = raw.expiresAt;
    }
  }
  function getStatus() {
    return {
      configured: configured(),
      enabled: enabled(),
      authorized: tokenValid(),
      gisReady: gisReady(),
      busy: busy,
      lastSync: Number(storeGet(LS_LAST, '0')) || 0,
      error: lastError
    };
  }
  function onStatus(fn) {
    if (typeof fn === 'function') { listeners.push(fn); }
  }

  function waitGis(timeoutMs) {
    if (gisReady()) { return Promise.resolve(); }
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      var timer = setInterval(function () {
        if (gisReady()) { clearInterval(timer); resolve(); }
        else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error('O login da Google ainda não carregou. Verifica a ligação e tenta novamente.'));
        }
      }, 100);
    });
  }

  function friendly(err) {
    if (!err) { return 'Erro desconhecido do Google.'; }
    var t = err.type || err.error || '';
    if (t === 'popup_closed') { return 'Janela do Google fechada.'; }
    if (t === 'popup_failed_to_open') { return 'O navegador bloqueou a janela do Google. Tenta outra vez.'; }
    if (t === 'interaction_required' || t === 'login_required' || t === 'consent_required') {
      return 'Sessão Google expirada. Toca em Ligar/Reconectar Google Drive.';
    }
    if (t === 'access_denied') { return 'Acesso ao Google Drive não foi autorizado.'; }
    if (err.message) { return err.message; }
    if (err.error_description) { return err.error_description; }
    return String(err);
  }

  function handleToken(resp) {
    if (!resp || !resp.access_token) {
      var e = new Error(friendly(resp));
      failPending(e);
      return;
    }
    accessToken = resp.access_token;
    tokenExpiresAt = Date.now() + ((Number(resp.expires_in) || 3600) * 1000);
    saveToken();
    setEnabled(true);
    lastError = '';
    silentBlockedUntil = 0;
    if (pendingAuth) {
      var p = pendingAuth;
      pendingAuth = null;
      clearTimeout(p.timer);
      p.resolve(accessToken);
    }
    emit();
  }
  function handleTokenError(err) {
    failPending(new Error(friendly(err)));
  }
  function failPending(err) {
    if (err && !err.message) { err = new Error(friendly(err)); }
    lastError = friendly(err);
    if (pendingAuth) {
      var p = pendingAuth;
      pendingAuth = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
    emit();
  }

  function startTokenRequest(prompt, timeoutMs) {
    if (!configured()) { return Promise.reject(new Error('Google Drive não está configurado.')); }
    if (tokenValid()) { return Promise.resolve(accessToken); }
    if (pendingAuth) { return pendingAuth.promise; }
    if (!gisReady()) {
      return Promise.reject(new Error('O login da Google ainda não carregou. Tenta novamente.'));
    }
    try {
      if (!tokenClient) {
        tokenClient = G.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: SCOPE,
          callback: handleToken,
          error_callback: handleTokenError
        });
      }
    } catch (e) {
      return Promise.reject(new Error(friendly(e)));
    }
    var p = {};
    p.promise = new Promise(function (resolve, reject) {
      p.resolve = resolve;
      p.reject = reject;
    });
    p.timer = setTimeout(function () {
      if (pendingAuth === p) {
        pendingAuth = null;
        clearTimeout(p.timer);
        p.reject(new Error('Tempo esgotado ao falar com o Google.'));
      }
    }, timeoutMs);
    pendingAuth = p;
    try {
      tokenClient.requestAccessToken({ prompt: prompt });
    } catch (e) {
      if (pendingAuth === p) {
        pendingAuth = null;
        clearTimeout(p.timer);
        p.reject(e);
      }
      emit();
    }
    return p.promise;
  }

  function ensureToken(interactive) {
    if (!configured()) { return Promise.reject(new Error('Google Drive não está configurado.')); }
    if (tokenValid()) { return Promise.resolve(accessToken); }
    if (interactive && !gisReady()) {
      return Promise.reject(new Error('O login da Google ainda não carregou. Tenta novamente dentro de momentos.'));
    }
    if (!interactive && Date.now() < silentBlockedUntil) {
      return Promise.reject(Object.assign(new Error('Sessão Google expirada.'), { needsAuth: true }));
    }
    function fail(err) {
      if (!interactive) { silentBlockedUntil = Date.now() + 5 * 60 * 1000; }
      var e = (err instanceof Error) ? err : new Error(friendly(err));
      if (!interactive) { e.needsAuth = true; }
      lastError = friendly(e);
      emit();
      throw e;
    }
    if (interactive && gisReady()) {
      // Sem espera: mantém o gesto do utilizador para o popup do Google.
      return startTokenRequest('select_account', 180000).catch(fail);
    }
    return waitGis(interactive ? 5000 : 1500).then(function () {
      return startTokenRequest(interactive ? 'select_account' : 'none', interactive ? 180000 : 15000);
    }).catch(fail);
  }

  function connect() {
    return ensureToken(true).then(function () {
      setEnabled(true);
      lastError = '';
      emit();
      return true;
    });
  }

  function disconnect() {
    var t = accessToken;
    clearToken();
    setEnabled(false);
    lastError = '';
    emit();
    if (t && gisReady() && typeof G.google.accounts.oauth2.revoke === 'function') {
      try { G.google.accounts.oauth2.revoke(t, function () { /* ignorar */ }); } catch (e) { /* ignorar */ }
    }
  }

  function needsAuth(msg) {
    var e = new Error(msg || 'Sessão Google expirada.');
    e.needsAuth = true;
    return e;
  }

  function driveFetch(url, opts, retried) {
    if (!enabled()) {
      return Promise.reject(needsAuth('Liga primeiro o Google Drive.'));
    }
    return ensureToken(false).then(function (token) {
      var options = {};
      var k;
      if (opts) { for (k in opts) { if (Object.prototype.hasOwnProperty.call(opts, k)) { options[k] = opts[k]; } } }
      options.headers = options.headers || {};
      var headers = {};
      for (k in options.headers) {
        if (Object.prototype.hasOwnProperty.call(options.headers, k)) { headers[k] = options.headers[k]; }
      }
      headers.Authorization = 'Bearer ' + token;
      options.headers = headers;
      return G.fetch(url, options).then(function (res) {
        if (res.status === 401 && !retried) {
          clearToken();
          return driveFetch(url, opts, true);
        }
        if (!res.ok) {
          return res.text().then(function (txt) {
            var msg = txt || ('HTTP ' + res.status);
            try {
              var j = JSON.parse(txt);
              if (j && j.error && j.error.message) { msg = j.error.message; }
            } catch (e) { /* texto simples */ }
            lastError = 'Google Drive: ' + msg;
            var e = new Error(msg);
            e.status = res.status;
            if (res.status === 401) { e.needsAuth = true; }
            emit();
            throw e;
          });
        }
        return res;
      });
    });
  }

  function findBackupFile() {
    // A pasta appDataFolder é privada desta app. Em vez de depender de um nome
    // fixo, escolhe a cópia válida mais recente (migra automaticamente cópias
    // antigas que tenham sido criadas com outro nome).
    var url = 'https://www.googleapis.com/drive/v3/files?spaces=appDataFolder'
      + '&fields=' + encodeURIComponent('files(id,name,modifiedTime,appProperties)')
      + '&pageSize=100';
    return driveFetch(url, { method: 'GET' }).then(function (res) { return res.json(); })
      .then(function (data) {
        var files = (data.files || []).slice();
        files.sort(function (a, b) {
          return String(b.modifiedTime || '').localeCompare(String(a.modifiedTime || ''));
        });
        return files[0] || null;
      });
  }

  function createFile() {
    var metadata = {
      name: FILE_NAME,
      parents: ['appDataFolder'],
      appProperties: { app: 'ponto-e-extras' }
    };
    var url = 'https://www.googleapis.com/drive/v3/files?fields=' + encodeURIComponent('id,name,modifiedTime');
    return driveFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata)
    }).then(function (res) { return res.json(); });
  }

  function updateMedia(fileId, json) {
    var url = 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId)
      + '?uploadType=media&fields=' + encodeURIComponent('id,modifiedTime');
    return driveFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: json
    }).then(function (res) { return res.json(); });
  }

  function uploadBackup(json) {
    if (!configured()) { return Promise.reject(new Error('Google Drive não está configurado.')); }
    if (!enabled()) { return Promise.reject(needsAuth('Liga primeiro o Google Drive.')); }
    if (busy) { return Promise.reject(new Error('Já há uma cópia a ser enviada.')); }
    busy = true;
    emit();
    return findBackupFile().then(function (file) {
      if (file) { return updateMedia(file.id, json); }
      return createFile().then(function (meta) { return updateMedia(meta.id, json); });
    }).then(function (meta) {
      busy = false;
      lastError = '';
      storeSet(LS_LAST, String(Date.now()));
      emit();
      return meta;
    }).catch(function (err) {
      busy = false;
      lastError = friendly(err);
      var e = (err instanceof Error) ? err : new Error(friendly(err));
      emit();
      throw e;
    });
  }

  function downloadBackup() {
    if (!configured()) { return Promise.reject(new Error('Google Drive não está configurado.')); }
    if (!enabled()) { return Promise.reject(needsAuth('Liga primeiro o Google Drive.')); }
    if (busy) { return Promise.reject(new Error('Já há uma cópia a ser tratada.')); }
    busy = true;
    emit();
    return findBackupFile().then(function (file) {
      if (!file) {
        busy = false;
        emit();
        return null;
      }
      var url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(file.id) + '?alt=media';
      return driveFetch(url, { method: 'GET' }).then(function (res) { return res.text(); })
        .then(function (text) {
          busy = false;
          lastError = '';
          emit();
          return { text: text, modifiedTime: file.modifiedTime, id: file.id, name: file.name };
        });
    }).catch(function (err) {
      busy = false;
      lastError = friendly(err);
      var e = (err instanceof Error) ? err : new Error(friendly(err));
      emit();
      throw e;
    });
  }

  function init(id) {
    clientId = String(id || '').trim();
    loadToken();
    if (configured()) {
      loadGis();
      // Avisa a interface quando o script da Google terminar de carregar.
      var tries = 0;
      var timer = setInterval(function () {
        if (gisReady() || ++tries > 100) { clearInterval(timer); emit(); }
      }, 200);
    }
    emit();
  }

  return {
    init: init,
    configured: configured,
    connect: connect,
    disconnect: disconnect,
    ensureToken: ensureToken,
    uploadBackup: uploadBackup,
    downloadBackup: downloadBackup,
    getStatus: getStatus,
    onStatus: onStatus,
    gisReady: function () { return gisReady(); },
    friendly: friendly
  };
});
