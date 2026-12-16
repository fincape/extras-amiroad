/* Ponte "web" para a versão PWA.
 *
 * A app original chama window.AndroidHost (injetado pelo WebView Android).
 * No browser esse objeto não existe: criamos um com as funções de Excel em
 * JavaScript e deixamos o resto cair nas alternativas que a app já tem
 * (localStorage, <input type=file>, downloads).
 */
(function () {
  'use strict';

  // App Android nativa: o bridge já existe; não mexer.
  if (window.AndroidHost) { return; }

  window.__EXTRAS_PWA__ = true;

  var XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  function bytesToBase64(bytes) {
    var bin = '';
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    var bin = atob(String(b64).replace(/\s+/g, ''));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
    return out;
  }

  function downloadFile(name, data, mime) {
    try {
      var bytes = (data instanceof Uint8Array) ? data : new Uint8Array(data);
      var blob = new Blob([bytes], { type: mime });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { document.body.removeChild(a); } catch (e) { /* já saiu */ }
        URL.revokeObjectURL(url);
      }, 8000);
    } catch (e) {
      // último recurso: abrir numa janela nova (o utilizador guarda de lá)
      try {
        var blob2 = new Blob([(data instanceof Uint8Array) ? data : new Uint8Array(data)], { type: mime });
        window.open(URL.createObjectURL(blob2), '_blank');
      } catch (e2) { /* nada a fazer */ }
    }
  }

  /* No iPhone (Safari/PWA) o "download" pode não funcionar em modo standalone;
     o menu de partilha do sistema é o caminho mais fiável para guardar nos
     Ficheiros, abrir no Excel ou enviar para o Drive. */
  function deliverFile(name, bytes, mime) {
    try {
      if (navigator.share && typeof File !== 'undefined') {
        var file;
        try { file = new File([bytes], name, { type: mime }); }
        catch (e) { file = null; }
        if (file) {
          var can = true;
          if (navigator.canShare) {
            try { can = navigator.canShare({ files: [file] }); } catch (e) { can = false; }
          }
          if (can) {
            navigator.share({ files: [file], title: name }).catch(function (err) {
              if (err && err.name === 'AbortError') { return; }
              downloadFile(name, bytes, mime);
            });
            return true;
          }
        }
      }
    } catch (e) { /* cai no download */ }
    downloadFile(name, bytes, mime);
    return true;
  }

  var bridge = {
    fillTemplate: function (templateBase64, payloadTsv, fileName) {
      try {
        if (!templateBase64) {
          return 'erro: escolhe primeiro a folha da empresa.';
        }
        if (!window.HorasExcel) {
          return 'erro: motor Excel não carregado.';
        }
        var tpl = base64ToBytes(templateBase64);
        var res = window.HorasExcel.fillTemplate(tpl, payloadTsv);
        deliverFile(fileName || 'folha.xlsx', res.bytes, XLSX_MIME);
        return 'ok\t' + res.summary;
      } catch (e) {
        return 'erro: ' + (e && e.message ? e.message : String(e));
      }
    },

    readMapa: function (templateBase64) {
      try {
        if (!templateBase64) {
          return 'erro: escolhe primeiro o ficheiro.';
        }
        if (!window.HorasExcel) {
          return 'erro: motor Excel não carregado.';
        }
        return window.HorasExcel.readMapa(base64ToBytes(templateBase64));
      } catch (e) {
        return 'erro: ' + (e && e.message ? e.message : String(e));
      }
    },

    saveFile: function (fileName, base64, mime) {
      try {
        var bytes = base64ToBytes(base64);
        deliverFile(fileName, bytes, mime || 'application/octet-stream');
        return 'ok';
      } catch (e) {
        return 'erro: ' + (e && e.message ? e.message : String(e));
      }
    }
  };

  window.AndroidHost = bridge;

  function hideAndroidOnly() {
    var auto = document.getElementById('auto-punch-section');
    if (auto) { auto.hidden = true; }
    var note = document.getElementById('pwa-note');
    if (note) { note.hidden = false; }
    var ios = /iPhone|iPad|iPod/i.test(navigator.userAgent || '')
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var iosHint = document.getElementById('ios-files-hint');
    if (iosHint && ios) { iosHint.hidden = false; }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hideAndroidOnly);
  } else {
    hideAndroidOnly();
  }

  if (window.HorasStore && typeof window.HorasStore.persistStorage === 'function') {
    // Pede armazenamento persistente; em PWAs instaladas o iOS costuma conceder.
    // Também se volta a tentar no primeiro toque (alguns browsers exigem gesto).
    window.addEventListener('load', function () { window.HorasStore.persistStorage(); });
    document.addEventListener('pointerdown', function once() {
      document.removeEventListener('pointerdown', once);
      window.HorasStore.persistStorage();
    });
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        // Quando a app volta a primeiro plano (ou recupera rede), procurar
        // uma versão nova do service worker. Assim o ícone do Ecrã Principal
        // também atualiza, sem ser preciso abrir no Safari.
        function procurarAtualizacao() {
          if (!navigator.onLine) { return; }
          try { reg.update(); } catch (e) { /* ignorar */ }
        }
        procurarAtualizacao();
        window.addEventListener('online', procurarAtualizacao);
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) { procurarAtualizacao(); }
        });
      }).catch(function (e) {
        // Sem HTTPS (ou em alguns WebViews) fica simplesmente sem offline.
        if (window.console) { console.warn('Service worker:', e); }
      });
    });
  }
})();
