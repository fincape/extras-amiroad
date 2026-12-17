/* Controlador da interface. Depende de core.js e store.js. */
(function () {
  'use strict';

  var C = window.HorasCore;
  var Store = window.HorasStore;
  var Drive = window.HorasDrive || null;
  var state = Store.load();
  var recuperadoAuto = false;
  var drivePendingJson = null;
  var driveTimer = null;
  var driveUploading = false;
  var driveSuppressUpload = false;

  var view = { year: 0, month: 0 };
  var editing = null;
  var currentType = 'work';
  var armedDelete = null;
  var ticker = null;
  var currentDay = C.todayKey();

  // ---------------- utilidades ----------------
  function $(id) { return document.getElementById(id); }

  function settings() { return C.mergeSettings(state.settings); }

  function fmtMoney(v) {
    var n = Number(v || 0);
    return n.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
  }

  // Para o calendário, onde o espaço é curto: "28 €" em vez de "28,00 €".
  function eurosCurto(v) {
    var n = Math.round(Number(v || 0) * 100) / 100;
    if (n === Math.round(n)) { return Math.round(n) + ' €'; }
    return n.toFixed(2).replace('.', ',') + ' €';
  }

  function toBase64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) { bin += String.fromCharCode(bytes[i]); }
    return btoa(bin);
  }

  function fromBase64(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
    return new TextDecoder().decode(bytes);
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2400);
  }

  function vibrate(ms) {
    try { if (navigator.vibrate) { navigator.vibrate(ms); } } catch (e) { /* ignorar */ }
  }

  // ---------------- tema ----------------
  var currentTheme = 'auto';

  function systemPrefersDark() {
    // No Android, prefers-color-scheme vem do tema da Activity, não do modo
    // claro/escuro do sistema. Se houver bridge nativa, pergunta-lhe.
    var b = bridge();
    if (b && typeof b.systemDark === 'function') {
      try { return !!b.systemDark(); } catch (e) { /* usar o browser */ }
    }
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function resolveDark(pref) {
    if (pref === 'dark') { return true; }
    if (pref === 'light') { return false; }
    return systemPrefersDark();
  }

  function applyTheme(pref) {
    currentTheme = (pref === 'light' || pref === 'dark') ? pref : 'auto';
    var dark = resolveDark(currentTheme);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    var b = bridge();
    if (b && typeof b.setSystemBars === 'function') {
      try { b.setSystemBars(dark); } catch (e) { /* ignorar */ }
    }
  }

  function markThemeSeg() {
    var seg = $('theme-seg');
    if (!seg) { return; }
    Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      var on = b.dataset.theme === currentTheme;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setTheme(pref) {
    applyTheme(pref);
    state.settings = state.settings || {};
    state.settings.theme = currentTheme;
    Store.save(state);
    markThemeSeg();
  }

  // O Activity avisa quando o modo claro/escuro do sistema muda.
  window.__onSystemThemeChanged = function () {
    if (currentTheme === 'auto') { applyTheme('auto'); }
  };

  // Congela os preços em cada dia e mês: o que foi registado não muda quando
  // as Definições mudarem. Só carimba o que ainda não tem preços próprios.
  function carimbarTaxas() {
    var s = settings();
    state.meses = state.meses || {};
    Object.keys(state.days).forEach(function (k) {
      var e = state.days[k];
      if (!e) { return; }
      if (!e.rates) {
        e.rates = {
          dailyTargetMin: s.dailyTargetMin,
          bonusThresholdMin: s.bonusThresholdMin,
          bonusEur: s.bonusEur,
          extraRateEur: s.extraRateEur,
          diariaPtEur: s.diariaPtEur,
          diariaIntEur: s.diariaIntEur
        };
      }
      var mk = k.slice(0, 7);
      if (!state.meses[mk]) { state.meses[mk] = { folgaEur: s.folgaEur }; }
    });
  }

  function persist() {
    carimbarTaxas();
    Store.save(state);
    renderAll();
  }

  // ---------------- render ----------------
  function renderAll() {
    renderPunch();
    renderMonth();
    renderAlert();
  }

  function renderAlert() {
    var today = C.todayKey();
    var aberto = diaEmAberto();
    var pendentes = [];
    Object.keys(state.days).forEach(function (key) {
      if (key >= today) { return; }
      if (key === aberto) { return; }   // turno a decorrer, não é esquecimento
      var e = state.days[key];
      if (!e || e.type !== 'work') { return; }
      if (e.ignored === true) { return; }
      // Dias importados não têm picagens: não são dias "por fechar".
      if (e.imported === true || e.extraMin != null) { return; }
      if (!e.in || !e.out) { pendentes.push(key); }
    });
    var btn = $('alert-open');
    if (!pendentes.length) { btn.hidden = true; return; }
    pendentes.sort();
    btn.hidden = false;
    btn.dataset.date = pendentes[0];
    btn.textContent = (pendentes.length === 1
      ? 'Falta fechar 1 dia '
      : 'Faltam fechar ' + pendentes.length + ' dias ') + '— toca para corrigir';
  }

  // Turno aberto: o registo com entrada e sem saída que ainda pode estar a
  // decorrer. Um turno que passa da meia-noite continua aberto (o dia fica o
  // de início), mas um esquecimento de há dias não é turno nenhum.
  // 30 horas de folga: cobre turnos longos que atravessam a meia-noite (mesmo
  // com entrada de madrugada) sem tratar como "a decorrer" um dia esquecido.
  function diaEmAberto() {
    var agora = Date.now();
    var melhor = null;
    var melhorIni = 0;
    Object.keys(state.days).forEach(function (k) {
      var d = state.days[k];
      if (!d || d.type !== 'work' || !d.in || d.out) { return; }
      var inMin = C.parseHM(d.in);
      if (inMin == null) { return; }
      var dt = C.parseDateKey(k);
      dt.setHours(Math.floor(inMin / 60), inMin % 60, 0, 0);
      var ini = dt.getTime();
      var desde = agora - ini;
      if (desde < 0 || desde > 30 * 3600000) { return; }
      if (!melhor || ini > melhorIni) { melhor = k; melhorIni = ini; }
    });
    return melhor;
  }

  // Dia que o cartão de cima mostra: o turno em aberto (que pode ter começado
  // ontem) ou, se não houver nenhum, o dia de hoje.
  function diaDoCartao() {
    return diaEmAberto() || C.todayKey();
  }

  function renderPunch() {
    var key = diaDoCartao();
    var e = state.days[key];
    var s = settings();
    var d = C.computeDay(key, e, s);
    var dk = C.parseDateKey(key);

    var ehHoje = key === C.todayKey();
    $('today-label').textContent = (ehHoje
      ? 'hoje'
      : 'turno de ' + dk.getDate() + '/' + (dk.getMonth() + 1))
      + ' · ' + C.WEEKDAYS[dk.getDay()] + ', ' +
      dk.getDate() + ' de ' + C.MONTHS[dk.getMonth()];

    var hasTimes = !!(e && (e.in || e.out));
    var mode = 'idle';
    if (e && e.type === 'work') {
      if (e.in && !e.out) { mode = 'running'; }
      else if (e.in && e.out) { mode = 'done'; }
      else if (!e.in && e.out) { mode = 'partial'; }
    }

    var heading = 'Sem picagem';
    if (e && e.type === 'vacation') { heading = 'Férias'; }
    else if (e && e.type === 'sick') { heading = 'Baixa'; }
    else if (e && e.type === 'holiday') { heading = 'Feriado'; }
    else if (e && e.type === 'off') { heading = 'Folga'; }
    else if (mode === 'running') { heading = 'A trabalhar'; }
    else if (mode === 'done') { heading = 'Dia fechado'; }
    else if (mode === 'partial') { heading = 'Falta a entrada'; }
    $('today-heading').textContent = heading;

    $('today-figures').hidden = !hasTimes;
    $('today-in').textContent = (e && e.in) ? e.in : '—';
    $('today-out').textContent = (e && e.out) ? e.out : '—';

    if (document.activeElement !== $('today-tips')) {
      var th = tipsDoDia(key);
      $('today-tips').value = th.eur > 0 ? th.eur : '';
      $('today-tips-usd').value = th.usd > 0 ? th.usd : '';
      atualizarRotulosDiaria();
    }

    var card = document.querySelector('.punch');
    card.classList.toggle('is-running', mode === 'running');

    var live = $('live');
    var btn = $('btn-punch');
    if (mode === 'running') {
      live.hidden = false;
      $('live-hint').textContent = 'a contar desde ' + e.in
        + (ehHoje ? '' : ' de ' + dk.getDate() + '/' + (dk.getMonth() + 1));
      updateLive();
      btn.dataset.action = 'out';
      btn.textContent = 'Picar saída';
    } else {
      live.hidden = true;
      if (mode === 'done') {
        btn.dataset.action = 'done';
        btn.textContent = 'Dia fechado — corrigir';
      } else if (mode === 'partial') {
        btn.dataset.action = 'done';
        btn.textContent = 'Corrigir entrada';
      } else {
        btn.dataset.action = 'in';
        btn.textContent = 'Picar entrada';
      }
    }

    $('btn-edit-today').hidden = mode === 'idle';
  }

  function liveMinutes() {
    var key = diaDoCartao();
    var e = state.days[key];
    if (!e || e.type !== 'work' || !e.in || e.out) { return null; }
    var inMin = C.parseHM(e.in);
    if (inMin == null) { return null; }
    var base = C.parseDateKey(key);
    base.setHours(Math.floor(inMin / 60), inMin % 60, 0, 0);
    var ms = Date.now() - base.getTime();
    if (ms < 0) { ms = 0; }
    return Math.floor(ms / 60000);
  }

  function updateLive() {
    var mins = liveMinutes();
    if (mins == null) { return; }
    $('live-value').textContent = C.fmtDur(mins);
  }

  // Valores de um mês: quinzenas, folgas não gozadas e totais.
  function valoresDoMes(mm, s) {
    var mesKey = C.monthKey(mm.year, mm.month);

    var q1 = { extra: 0, jantares: 0, tipsEur: 0, tipsUsd: 0 };
    var q2 = { extra: 0, jantares: 0, tipsEur: 0, tipsUsd: 0 };
    mm.days.forEach(function (d) {
      var alvo = Number(d.date.slice(8)) <= 15 ? q1 : q2;
      alvo.tipsEur += d.tipsEur || 0;
      alvo.tipsUsd += d.tipsUsd || 0;
      if (d.type !== 'work') { return; }
      alvo.extra += d.overtimeMin;
      if (d.hasBonus) { alvo.jantares++; }
    });

    // Potencial do mês: manda sempre o da folha da empresa desse mês. Sem
    // folha, é a regra da empresa: 8 folgas base + feriados do mês (os que
    // caem ao fim de semana também contam).
    var potencial = (state.potenciais && state.potenciais[mesKey] != null)
      ? state.potenciais[mesKey]
      : (s.folgasMesBase + C.holidaysInMonth(mm.year, mm.month));
    var folgasNao = Math.max(0, potencial - mm.totals.offDays);
    // Valor da folga congelado no mês (se já existir), senão o das Definições.
    var folgaEur = (state.meses && state.meses[mesKey] && state.meses[mesKey].folgaEur != null)
      ? state.meses[mesKey].folgaEur
      : s.folgaEur;
    // As diárias não entram na divisão por quinzenas: têm um campo só para o mês.
    // As tips também ficam de fora do valor da quinzena: são mostradas à parte
    // (na linha de detalhe e em "Tips do mês"), nunca somadas aos totais.
    var v1 = (q1.extra / 60) * s.extraRateEur + q1.jantares * s.bonusEur;
    var v2 = (q2.extra / 60) * s.extraRateEur + q2.jantares * s.bonusEur
      + folgasNao * folgaEur;

    return {
      q1: q1, q2: q2, folgasNao: folgasNao, v1: v1, v2: v2,
      potencial: potencial,
      extra: mm.totals.overtimeMin,
      jantares: mm.totals.bonusDays,
      folgas: mm.totals.offDays,
      tipsEur: mm.totals.tipsEur,
      tipsUsd: mm.totals.tipsUsd,
      diaria: mm.totals.diariaEur,
      diariaPt: mm.totals.diariaPtDays,
      diariaInt: mm.totals.diariaIntDays
    };
  }

  // Potencial de folgas/feriados lido do ficheiro da empresa (linha "P").
  function potencialDoTsv(tsv) {
    if (typeof tsv !== 'string' || tsv.indexOf('erro') === 0) { return null; }
    var mes = null, pot = null;
    tsv.split('\n').forEach(function (line) {
      var f = line.split('\t');
      if (f[0] === 'M' && f[1]) { mes = f[1]; }
      if (f[0] === 'P' && f[1]) { pot = Number(f[1]); }
    });
    if (!mes || pot == null || !isFinite(pot) || pot <= 0) { return null; }
    return { mes: mes, pot: Math.round(pot) };
  }

  function guardarPotencial(p) {
    if (!p) { return; }
    state.potenciais = state.potenciais || {};
    state.potenciais[p.mes] = p.pot;
    Store.save(state);
  }

  // Uma vez por instalação: recalcula o potencial a partir do ficheiro da
  // empresa. Até à 4.4 o potencial vinha do TOTAL em cache + folgas marcadas,
  // o que duplicava as folgas quando a cache da folha estava desatualizada
  // (ex.: Novembro dava 13 em vez de 9).
  function corrigirPotencialGuardado() {
    if (state.potCorrigido) { return; }
    if (!state.template || !state.template.base64) { return; }
    state.potCorrigido = true;
    var b = bridge();
    if (b && typeof b.readMapa === 'function') {
      try {
        var p = potencialDoTsv(b.readMapa(state.template.base64));
        if (p) { guardarPotencial(p); return; }
      } catch (e) { /* ignorar: fica o que já estava */ }
    }
    Store.save(state);
  }

  function renderMonth() {
    var m = C.computeMonth(state, view.year, view.month, { today: C.todayKey() });
    var s = settings();
    $('month-heading').textContent = m.label;

    $('st-extra').textContent = C.fmtDur(m.totals.overtimeMin);
    $('st-bonus-days').textContent = String(m.totals.bonusDays);
    $('st-off').textContent = String(m.totals.offDays);

    // ---- valores por quinzena ----
    var val = valoresDoMes(m, s);

    $('q1-label').textContent = '1.ª quinzena · 1–15';
    $('q2-label').textContent = '2.ª quinzena · 16–' + C.daysInMonth(view.year, view.month);
    $('q1-total').textContent = fmtMoney(val.v1);
    $('q2-total').textContent = fmtMoney(val.v2);
    $('q1-detail').textContent = C.fmtDur(val.q1.extra) + ' extra · '
      + val.q1.jantares + (val.q1.jantares === 1 ? ' jantar' : ' jantares')
      + tipTexto(val.q1.tipsEur, val.q1.tipsUsd);
    $('q2-detail').textContent = C.fmtDur(val.q2.extra) + ' extra · '
      + val.q2.jantares + (val.q2.jantares === 1 ? ' jantar' : ' jantares')
      + ' · ' + val.folgasNao + (val.folgasNao === 1 ? ' folga não gozada' : ' folgas não gozadas')
      + tipTexto(val.q2.tipsEur, val.q2.tipsUsd);

    var tMes = [];
    if (val.tipsEur > 0) { tMes.push(fmtCur(val.tipsEur, 'eur')); }
    if (val.tipsUsd > 0) { tMes.push(fmtCur(val.tipsUsd, 'usd')); }
    $('tips-mes').textContent = 'Tips do mês: ' + (tMes.length ? tMes.join(' + ') : '—');

    var dPartes = [];
    if (val.diariaPt > 0) { dPartes.push(val.diariaPt + ' PT'); }
    if (val.diariaInt > 0) { dPartes.push(val.diariaInt + ' estr.'); }
    $('diarias-mes').textContent = 'Diárias: ' + (dPartes.length
      ? dPartes.join(' + ') + ' · ' + fmtCur(val.diaria, 'eur')
      : '—');

    var grid = $('cal-grid');
    grid.innerHTML = '';
    var frag = document.createDocumentFragment();
    var todayKey = C.todayKey();

    C.calendarGrid(view.year, view.month).forEach(function (cell) {
      var day = m.byDate[cell.key];
      var raw = state.days[cell.key];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cell';
      btn.dataset.date = cell.key;
      btn.setAttribute('role', 'gridcell');

      if (!cell.inMonth) { btn.classList.add('out'); }
      if (cell.key === todayKey) { btn.classList.add('today'); }

      var dEl = document.createElement('span');
      dEl.className = 'd';
      dEl.textContent = String(cell.day);
      btn.appendChild(dEl);

      var label = cell.day + ' de ' + C.MONTHS[view.month];

      // dias do mês anterior/seguinte só mostram o número
      if (!day) {
        btn.classList.add('out');
        btn.setAttribute('aria-label', label);
        frag.appendChild(btn);
        return;
      }

      var feriadoNome = C.holidayName(cell.key);
      if (feriadoNome) { btn.classList.add('holiday'); }

      if (day.type === 'future') {
        btn.classList.add('future');
      } else if (day.type === 'work' && day.workedMin > 0) {
        btn.classList.add('work');
        var h = document.createElement('span');
        h.className = 'h';
        h.textContent = C.fmtDur(day.workedMin);
        btn.appendChild(h);
        if (day.overtimeMin > 0) {
          var x = document.createElement('span');
          x.className = 'x';
          x.textContent = '+' + C.fmtDur(day.overtimeMin);
          btn.appendChild(x);

          var euros = document.createElement('span');
          euros.className = 'm';
          euros.textContent = eurosCurto((day.overtimeMin / 60) * s.extraRateEur);
          btn.appendChild(euros);
        }
        if (day.hasBonus) { btn.classList.add('has-bonus'); }
        label += ', ' + C.fmtDur(day.workedMin) + ' trabalhadas';
        if (day.overtimeMin > 0) { label += ', ' + C.fmtDur(day.overtimeMin) + ' extraordinárias'; }
        if (day.hasBonus) { label += ', com jantar'; }
      } else if (day.incomplete || day.error) {
        btn.classList.add('work');
        var hb = document.createElement('span');
        hb.className = 'h';
        hb.style.color = 'var(--amber)';
        hb.textContent = 'aberto';
        btn.appendChild(hb);
        label += ', picagem por completar';
      } else if (day.type === 'vacation' || day.type === 'sick' || day.type === 'holiday') {
        btn.classList.add('absent');
        if (day.type === 'holiday') { btn.classList.add('holiday'); }
        var ha = document.createElement('span');
        ha.className = 'h';
        ha.textContent = C.TYPE_LABELS[day.type];
        btn.appendChild(ha);
        label += ', ' + C.TYPE_LABELS[day.type];
      } else if (day.type === 'off') {
        btn.classList.add('empty');
        btn.classList.add('off');
        var hf = document.createElement('span');
        hf.className = 'h';
        hf.textContent = 'Folga';
        btn.appendChild(hf);
        label += ', folga';
      } else {
        btn.classList.add('empty');
        if (feriadoNome) {
          var hh = document.createElement('span');
          hh.className = 'h';
          hh.textContent = 'Feriado';
          btn.appendChild(hh);
          label += ', feriado: ' + feriadoNome;
        } else {
          label += ', sem registo';
        }
      }

      if (raw && raw.note) { label += '. Nota: ' + raw.note; }
      btn.setAttribute('aria-label', label);
      frag.appendChild(btn);
    });

    grid.appendChild(frag);
  }

  // ---------------- tips (gratificações) ----------------
  function guardarTips(key, eur, usd) {
    state.tips = state.tips || {};
    var e = Number(eur), u = Number(usd);
    if (!isFinite(e) || e < 0) { e = 0; }
    if (!isFinite(u) || u < 0) { u = 0; }
    e = Math.round(e * 100) / 100;
    u = Math.round(u * 100) / 100;
    if (e <= 0 && u <= 0) {
      delete state.tips[key];
      return;
    }
    state.tips[key] = { eur: e, usd: u };
  }

  function tipsDoDia(key) {
    var t = state.tips && state.tips[key];
    if (typeof t === 'number') { return { eur: t > 0 ? t : 0, usd: 0 }; }
    if (t && typeof t === 'object') {
      if (typeof t.v === 'number') {              // formato antigo {v, cur}
        return t.cur === 'usd'
          ? { eur: 0, usd: Math.max(0, t.v) }
          : { eur: Math.max(0, t.v), usd: 0 };
      }
      var e = Number(t.eur), u = Number(t.usd);
      return {
        eur: isFinite(e) && e > 0 ? e : 0,
        usd: isFinite(u) && u > 0 ? u : 0
      };
    }
    return { eur: 0, usd: 0 };
  }

  function diariaDoDia(key) {
    var v = state.diarias && state.diarias[key];
    return (v === 'pt' || v === 'int') ? v : '';
  }

  // Mostra os valores atuais nas opções do seletor de diária.
  function atualizarRotulosDiaria() {
    var s = settings();
    var rotPt = 'Portugal · ' + fmtCur(s.diariaPtEur, 'eur');
    var rotInt = 'Estrangeiro · ' + fmtCur(s.diariaIntEur, 'eur');
    ['diaria'].forEach(function (id) {
      var sel = $(id);
      if (!sel) { return; }
      var a = sel.querySelector('option[value="pt"]');
      var b = sel.querySelector('option[value="int"]');
      if (a) { a.textContent = rotPt; }
      if (b) { b.textContent = rotInt; }
    });
  }

  function guardarDiaria(key, valor) {
    state.diarias = state.diarias || {};
    if (valor === 'pt' || valor === 'int') {
      state.diarias[key] = valor;
    } else {
      delete state.diarias[key];
    }
  }

  function fmtCur(v, cur) {
    return Number(v).toFixed(2).replace('.', ',') + ' ' + (cur === 'usd' ? '$' : '€');
  }

  // " · tips 40,00 € + 25,00 $" (ou vazio, se não houver)
  function tipTexto(tEur, tUsd) {
    var partes = [];
    if (tEur > 0) { partes.push(fmtCur(tEur, 'eur')); }
    if (tUsd > 0) { partes.push(fmtCur(tUsd, 'usd')); }
    return partes.length ? ' · tips ' + partes.join(' + ') : '';
  }

  // ---------------- página do resumo ----------------
  function renderResumo() {
    var s = settings();
    var meses = {};
    // Um mês conta para o resumo se tiver dias, tips, diárias ou potencial —
    // assim um mês só com tips/diárias (ou importado) também aparece.
    [state.days, state.tips, state.diarias, state.potenciais, state.meses].forEach(function (obj) {
      if (!obj || typeof obj !== 'object') { return; }
      Object.keys(obj).forEach(function (k) {
        if (/^\d{4}-\d{2}/.test(k)) { meses[k.slice(0, 7)] = true; }
      });
    });
    var chaves = Object.keys(meses).sort().reverse();   // mais recente primeiro

    var lista = $('resumo-lista');
    lista.innerHTML = '';

    var total = 0, totExtra = 0, totJantares = 0, totFolgas = 0, totTips = 0, totTipsUsd = 0, totDiaria = 0;

    chaves.forEach(function (mk) {
      var y = Number(mk.slice(0, 4));
      var mo = Number(mk.slice(5, 7)) - 1;
      var mm = C.computeMonth(state, y, mo, { today: C.todayKey() });
      var val = valoresDoMes(mm, s);
      var v = val.v1 + val.v2 + val.diaria;

      total += v;
      totExtra += (val.extra / 60) * s.extraRateEur;
      totJantares += val.jantares * s.bonusEur;
      totFolgas += val.folgasNao * s.folgaEur;
      totTips += val.tipsEur;
      totTipsUsd += val.tipsUsd;
      totDiaria += val.diaria;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'resumo-row';
      btn.dataset.mes = mk;

      var esq = document.createElement('div');
      var nome = document.createElement('div');
      nome.className = 'rr-mes';
      nome.textContent = C.MONTHS[mo] + ' ' + y;
      var det = document.createElement('div');
      det.className = 'rr-valores';
      det.textContent = C.fmtDur(val.extra) + ' extra · ' + val.jantares
        + (val.jantares === 1 ? ' jantar' : ' jantares') + ' · ' + val.folgas
        + (val.folgas === 1 ? ' folga gozada' : ' folgas gozadas')
        + tipTexto(val.tipsEur, val.tipsUsd);
      esq.appendChild(nome);
      esq.appendChild(det);

      var tParts = [];
      if (val.tipsEur > 0) { tParts.push(fmtCur(val.tipsEur, 'eur')); }
      if (val.tipsUsd > 0) { tParts.push(fmtCur(val.tipsUsd, 'usd')); }
      var li = document.createElement('div');
      li.className = 'rr-valores rr-tips';
      li.textContent = 'Tips: ' + (tParts.length ? tParts.join(' + ') : '—');
      esq.appendChild(li);

      if (val.diaria > 0) {
        var dl = document.createElement('div');
        dl.className = 'rr-valores';
        dl.textContent = 'Diárias: ' + fmtCur(val.diaria, 'eur');
        esq.appendChild(dl);
      }



      var b = document.createElement('b');
      b.textContent = fmtMoney(v);

      btn.appendChild(esq);
      btn.appendChild(b);
      lista.appendChild(btn);
    });

    $('resumo-total').textContent = fmtMoney(total);
    $('resumo-detalhe').textContent = fmtMoney(totExtra) + ' de horas · '
      + fmtMoney(totJantares) + ' de jantares · ' + fmtMoney(totFolgas) + ' de folgas não gozadas · '
      + fmtMoney(totTips) + ' de tips'
      + (totTipsUsd > 0 ? ' · ' + fmtCur(totTipsUsd, 'usd') + ' de tips' : '')
      + ' · ' + fmtMoney(totDiaria) + ' de diárias'
      ;
  }

  function openAjuda() {
    $('page-ajuda').hidden = false;
    document.body.style.overflow = 'hidden';
    notifySheet(true);
  }

  function closeAjuda() {
    $('page-ajuda').hidden = true;
    document.body.style.overflow = '';
    notifySheet(false);
  }

  function openResumo() {
    renderResumo();
    $('page-resumo').hidden = false;
    document.body.style.overflow = 'hidden';
    notifySheet(true);
  }

  function closeResumo() {
    $('page-resumo').hidden = true;
    document.body.style.overflow = '';
    notifySheet(false);
  }

  // ---------------- picar ponto ----------------
  function hhmmNow() {
    var n = new Date();
    return C.pad2(n.getHours()) + ':' + C.pad2(n.getMinutes());
  }

  function clockIn() {
    var aberto = diaEmAberto();
    if (aberto && aberto !== C.todayKey()) {
      toast('Ainda tens o turno de ' + aberto.slice(8) + '/' + aberto.slice(5, 7) +
        ' aberto — pica a saída primeiro.');
      return;
    }
    var key = C.todayKey();
    var e = state.days[key] || {};
    var now = hhmmNow();
    state.days[key] = {
      type: 'work',
      in: now,
      out: '',
      breakMin: e.breakMin == null ? '' : e.breakMin,
      note: e.note || ''
    };
    persist();
    vibrate(15);
    toast('Entrada às ' + now);
    startTicker();
    sincronizarAlarmes();
  }

  function clockOut() {
    var key = diaEmAberto();
    if (!key) { return; }
    var e = state.days[key];
    if (!e || !e.in) { return; }
    var now = hhmmNow();
    e.out = now;
    state.days[key] = e;
    persist();
    vibrate(15);
    var d = C.computeDay(key, e, settings());
    var msg = 'Saída às ' + now + ' · ' + C.fmtDur(d.workedMin);
    if (d.overtimeMin > 0) { msg += ' · ' + C.fmtDur(d.overtimeMin) + ' extra'; }
    // Turno que passou a meia-noite: diz em que dia ficaram as horas.
    if (key !== C.todayKey()) {
      msg += ' · registado em ' + key.slice(8) + '/' + key.slice(5, 7);
    }
    toast(msg);
    stopTicker();
    sincronizarAlarmes();
  }

  function startTicker() {
    stopTicker();
    ticker = setInterval(function () {
      var k = C.todayKey();
      if (k !== currentDay) { currentDay = k; renderAll(); return; }
      updateLive();
    }, 1000);
  }

  function stopTicker() {
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  // ---------------- avisos de horas extra (alarmes do Android) ----------------
  function semAlarmes() {
    var b = bridge();
    if (b && typeof b.alarmesExtras === 'function') {
      try { b.alarmesExtras(false, 0, 0, 0, 0, 0, 0); } catch (e) { /* ignorar */ }
    }
  }

  function sincronizarAlarmes() {
    var b = bridge();
    if (!b || typeof b.alarmesExtras !== 'function') { return; }
    try {
      var key = diaDoCartao();
      var e = state.days[key];
      var s = settings();
      if (!e || e.type !== 'work' || !e.in || e.out) { semAlarmes(); return; }

      var inMin = C.parseHM(e.in);
      if (inMin == null) { semAlarmes(); return; }

      var d = C.parseDateKey(key);
      d.setHours(Math.floor(inMin / 60), inMin % 60, 0, 0);
      b.alarmesExtras(true, d.getTime(), s.dailyTargetMin, 0,
        s.bonusThresholdMin, s.extraRateEur, s.bonusEur);
    } catch (err) {
      // sem alarmes é melhor do que parar a app
    }
  }

  // ---------------- editor de dia ----------------
  function setType(type) {
    currentType = type;
    var seg = $('type-seg');
    Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.dataset.type === type);
      b.setAttribute('aria-pressed', b.dataset.type === type ? 'true' : 'false');
    });
    $('times-fields').hidden = type !== 'work';
    updatePreview();
  }

  function readForm() {
    return {
      type: currentType,
      in: $('in-time').value || '',
      out: $('out-time').value || '',
      noLunch: $('no-lunch').checked,
      ignored: $('ignored').checked,
      note: $('note').value.trim()
    };
  }

  function updatePreview() {
    var draft = readForm();
    var el = $('day-preview');
    if (!editing) { return; }

    var atual = state.days[editing];
    if (atual && atual.extraMin != null && !draft.in && !draft.out) {
      el.textContent = 'Dia importado: ' + C.fmtDur(Number(atual.extraMin)) + ' de extra'
        + (Number(atual.bonus) === 1 ? ' e jantar' : '')
        + '. Preenche as horas para o substituir.';
      hideErrors();
      return;
    }

    if (draft.type !== 'work') {
      el.textContent = 'Dia marcado como ' + C.TYPE_LABELS[draft.type] + '. Não conta horas.';
      hideErrors();
      return;
    }
    var d = C.computeDay(editing, draft, settings());
    if (d.error === 'iguais') {
      el.textContent = 'A entrada e a saída são iguais — não é possível calcular.';
      return;
    }
    if (d.incomplete === 'out') {
      el.textContent = 'Entrada às ' + draft.in + ' · ainda sem saída.';
      return;
    }
    if (d.incomplete === 'in') {
      el.textContent = 'Saída às ' + draft.out + ' · falta a entrada.';
      return;
    }
    if (d.incomplete === 'none') {
      el.textContent = 'Sem horas. Preenche a entrada e a saída, ou marca como folga.';
      return;
    }
    var txt = C.fmtDur(d.workedMin) + ' trabalhadas';
    txt += ' · ' + C.fmtDur(d.overtimeMin) + ' extraordinárias';
    if (d.overtimeMin > 0) {
      txt += ' (' + fmtMoney((d.overtimeMin / 60) * settings().extraRateEur) + ')';
    }
    if (d.noLunch) { txt += ' · sem tempo para refeição'; }
    if (d.hasBonus) {
      txt += ' · jantar ' + fmtMoney(d.bonusEur);
    } else if (d.overtimeMin > 0) {
      var falta = settings().bonusThresholdMin - d.overtimeMin;
      txt += falta > 0
        ? ' · sem jantar (falta ' + C.fmtDur(falta) + ')'
        : ' · sem jantar';
    } else {
      txt += ' · sem jantar';
    }
    el.textContent = txt;
  }

  function hideErrors() {
    var e = $('day-errors');
    e.hidden = true;
    e.textContent = '';
  }

  function showErrors(list) {
    var e = $('day-errors');
    e.textContent = list.join(' ');
    e.hidden = false;
  }

  // Despesas: uma só caixa (a pagar pelo escritório). O formato antigo
  // {toll, park, other} continua a ser lido e somado.
  function despesasDoDia(key) {
    var raw = state.expenses && state.expenses[key];
    var total = 0;
    if (raw && typeof raw === 'object') {
      ['toll', 'park', 'other'].forEach(function (f) {
        var n = Number(raw[f]); if (isFinite(n) && n > 0) { total += n; }
      });
    } else {
      var x = Number(raw); if (isFinite(x) && x > 0) { total = x; }
    }
    return Math.round(total * 100) / 100;
  }

  function guardarDespesas(key) {
    var v = num($('exp-total').value) || 0;
    if (!state.expenses) { state.expenses = {}; }
    if (v <= 0) {
      delete state.expenses[key];
      return;
    }
    state.expenses[key] = Math.round(v * 100) / 100;
  }

  function despesasDoMes(mesKey) {
    var exp = state.expenses || {};
    var total = 0;
    Object.keys(exp).forEach(function (k) {
      if (k.slice(0, 7) !== mesKey) { return; }
      var raw = exp[k];
      if (raw && typeof raw === 'object') {
        ['toll', 'park', 'other'].forEach(function (f) {
          var n = Number(raw[f]); if (isFinite(n) && n > 0) { total += n; }
        });
      } else {
        var n = Number(raw); if (isFinite(n) && n > 0) { total += n; }
      }
    });
    return Math.round(total * 100) / 100;
  }

  // Cobrança do dia: como o cliente pagou (dinheiro, multibanco, link, misto)
  // e quanto. Serve para responder ao escritório dias depois.
  var PAY_LABELS = { cash: 'dinheiro', card: 'multibanco', link: 'link', mixed: 'misto' };

  function cobrancaDoDia(key) {
    var c = (state.collections && state.collections[key]) || {};
    var v = Number(c.amount);
    return {
      method: PAY_LABELS[c.method] ? c.method : '',
      amount: isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0,
      ref: typeof c.ref === 'string' ? c.ref : ''
    };
  }

  function guardarCobranca(key) {
    var m = $('pay-method').value || '';
    if (!PAY_LABELS[m]) { m = ''; }
    var v = num($('pay-amount').value) || 0;
    var ref = ($('pay-ref').value || '').trim();
    if (!state.collections) { state.collections = {}; }
    if (!m && v <= 0 && !ref) {
      delete state.collections[key];
      return;
    }
    state.collections[key] = {
      method: m,
      amount: Math.round(v * 100) / 100,
      ref: ref
    };
  }

  // A referência só aparece quando há cobrança para registar.
  // Secções do editor: só «Horas» abre por omissão; as outras guardam o
  // resumo numa linha para não encher o ecrã.
  function fecharSecoes() {
    arrayFrom(document.querySelectorAll('#sheet-day .sec')).forEach(function (sec) {
      var body = sec.querySelector('.sec-body');
      var head = sec.querySelector('.sec-head');
      var aberta = sec.id === 'sec-time';
      if (body) { body.hidden = !aberta; }
      if (head) { head.setAttribute('aria-expanded', aberta ? 'true' : 'false'); }
    });
  }

  function atualizarResumosSecoes() {
    if (!editing) { return; }
    var tv = [];
    var tEur = num($('tips').value) || 0;
    var tUsd = num($('tips-usd').value) || 0;
    if (tEur > 0) { tv.push(fmtCur(tEur, 'eur')); }
    if (tUsd > 0) { tv.push(fmtCur(tUsd, 'usd')); }
    var d = $('diaria').value;
    if (d === 'pt') { tv.push('diária PT'); }
    else if (d === 'int') { tv.push('diária estr.'); }
    $('sum-values').textContent = tv.join(' · ');

    var mv = [];
    var exp = num($('exp-total').value) || 0;
    if (exp > 0) { mv.push('despesas ' + fmtCur(exp, 'eur')); }
    var m = $('pay-method').value || '';
    var pa = num($('pay-amount').value) || 0;
    if (m || pa > 0) {
      var s = 'cobrança';
      if (pa > 0) { s += ' ' + fmtCur(pa, 'eur'); }
      if (m) { s += ' ' + (PAY_LABELS[m] || m); }
      var ref = ($('pay-ref').value || '').trim();
      if (ref) { s += ' · ref ' + (ref.length > 16 ? ref.slice(0, 15) + '…' : ref); }
      mv.push(s);
    }
    $('sum-money').textContent = mv.join(' · ');
  }

  function atualizarCamposCobranca() {
    var m = $('pay-method').value || '';
    var v = num($('pay-amount').value) || 0;
    var ref = ($('pay-ref').value || '').trim();
    $('pay-ref-wrap').hidden = !(m || v > 0 || ref);
  }

  function cobrancasDoMes(mesKey) {
    var col = state.collections || {};
    var total = 0, dias = 0, porTipo = {};
    Object.keys(col).forEach(function (k) {
      if (k.slice(0, 7) !== mesKey) { return; }
      var c = col[k] || {};
      var m = PAY_LABELS[c.method] ? c.method : '';
      var v = Number(c.amount);
      if (!isFinite(v) || v < 0) { v = 0; }
      if (m || v > 0) { dias += 1; }
      total += v;
      if (m) { porTipo[m] = (porTipo[m] || 0) + v; }
    });
    return { total: Math.round(total * 100) / 100, dias: dias, porTipo: porTipo };
  }

  function openDay(key) {
    editing = key;
    var e = state.days[key] || {};
    var dk = C.parseDateKey(key);
    var dia = C.WEEKDAYS[dk.getDay()] + ', ' + dk.getDate() + ' de ' + C.MONTHS[dk.getMonth()];
    $('day-title').textContent = dia;
    $('day-sub').textContent = key;

    $('in-time').value = e.in || '';
    $('out-time').value = e.out || '';
    $('no-lunch').checked = !!e.noLunch;
    $('ignored').checked = !!e.ignored;
    var td = tipsDoDia(editing);
    $('tips').value = td.eur > 0 ? td.eur : '';
    $('tips-usd').value = td.usd > 0 ? td.usd : '';
    $('diaria').value = diariaDoDia(editing);
    atualizarRotulosDiaria();
    $('ignored-wrap').hidden = !(e.type === 'work' && (e.in || e.out) && !(e.in && e.out));
    $('note').value = e.note || '';
    var despesas = despesasDoDia(editing);
    $('exp-total').value = despesas > 0 ? despesas : '';
    var cob = cobrancaDoDia(editing);
    $('pay-method').value = cob.method;
    $('pay-amount').value = cob.amount > 0 ? cob.amount : '';
    $('pay-ref').value = cob.ref || '';
    atualizarCamposCobranca();

    setType(e.type === 'holiday' ? 'work' : (e.type || 'work'));
    fecharSecoes();
    atualizarResumosSecoes();
    hideErrors();
    resetDelete();
    showSheet('sheet-day');
  }

  function resetDelete() {
    armedDelete = null;
    var b = $('day-delete');
    b.textContent = 'Apagar';
    b.dataset.armed = '';
  }

  function saveDay() {
    if (!editing) { return; }

    // Um dia importado não tem horas: se não se mexeu nelas, fica como está.
    var atual = state.days[editing];
    if (currentType === 'work' && !$('in-time').value && !$('out-time').value
        && atual && atual.extraMin != null) {
      closeSheet('sheet-day');
      return;
    }

    var draft = readForm();

    // Nota sem horas: um dia de trabalho ainda por picar pode guardar só a nota.
    if (currentType === 'work' && !draft.in && !draft.out && draft.note
        && (!atual || (!atual.in && !atual.out))) {
      state.days[editing] = { type: 'work', in: '', out: '', noLunch: false, ignored: false, note: draft.note };
      persist();
      closeSheet('sheet-day');
      toast('Nota guardada');
      return;
    }

    var errs = C.validateEntry(draft);

    // Um dia marcado como "não avisar" pode ficar em aberto sem bloquear.
    if (errs.length && !(draft.ignored && (draft.in || draft.out))) {
      showErrors(errs);
      return;
    }

    // Marcar folga é um registo; só o botão Apagar devolve o dia a "sem registo".
    state.days[editing] = draft;
    guardarTips(editing, $('tips').value, $('tips-usd').value);
    guardarDiaria(editing, $('diaria').value);
    guardarDespesas(editing);
    guardarCobranca(editing);
    persist();
    closeSheet('sheet-day');
    toast('Dia guardado');
    sincronizarAlarmes();
  }

  function deleteDay() {
    if (!editing) { return; }
    if (armedDelete !== editing) {
      armedDelete = editing;
      var b = $('day-delete');
      b.textContent = 'Confirmar?';
      b.dataset.armed = '1';
      return;
    }
    delete state.days[editing];
    if (state.expenses) { delete state.expenses[editing]; }
    if (state.collections) { delete state.collections[editing]; }
    persist();
    resetDelete();
    closeSheet('sheet-day');
    toast('Dia apagado — fica sem registo');
  }

  // ---------------- folhas ----------------
  var SHEET_ANIM_MS = 220;
  var sheetTimers = {};

  function showSheet(id) {
    var sheet = $(id);
    if (!sheet) { return; }
    var panel = sheet.querySelector('.sheet-panel');
    var bd = sheet.querySelector('.sheet-backdrop');
    if (sheetTimers[id]) { clearTimeout(sheetTimers[id]); sheetTimers[id] = null; }
    sheet.dataset.closing = '';
    if (panel) {
      // começa fora do ecrã e sobe (a transição do CSS faz o resto)
      panel.style.transition = 'none';
      panel.style.transform = 'translateY(100%)';
      if (bd) { bd.style.transition = 'none'; bd.style.opacity = '0'; }
    }
    sheet.hidden = false;
    document.body.style.overflow = 'hidden';
    notifySheet(true);
    if (!panel) { return; }
    void panel.offsetHeight;      // força o primeiro frame
    panel.style.transition = '';
    panel.style.transform = '';
    if (bd) { bd.style.transition = ''; bd.style.opacity = ''; }
  }

  function closeSheet(id) {
    var sheet = $(id);
    if (!sheet) { return; }
    var panel = sheet.querySelector('.sheet-panel');
    var bd = sheet.querySelector('.sheet-backdrop');
    notifySheet(false);
    document.body.style.overflow = '';
    if (sheet.hidden || !panel) {
      sheet.hidden = true;
      return;
    }
    sheet.dataset.closing = '1';
    panel.style.transition = 'transform ' + SHEET_ANIM_MS + 'ms cubic-bezier(.22,.9,.28,1)';
    panel.style.transform = 'translateY(100%)';
    if (bd) { bd.style.transition = 'opacity ' + SHEET_ANIM_MS + 'ms ease'; bd.style.opacity = '0'; }
    if (sheetTimers[id]) { clearTimeout(sheetTimers[id]); }
    sheetTimers[id] = setTimeout(function () {
      sheet.hidden = true;
      sheet.dataset.closing = '';
      panel.style.transition = '';
      panel.style.transform = '';
      if (bd) { bd.style.transition = ''; bd.style.opacity = ''; }
      sheetTimers[id] = null;
    }, SHEET_ANIM_MS);
  }

  // Arrastar a folha para baixo com o dedo fecha-a, como nas folhas do telemóvel.
  function initSheetSwipe() {
    arrayFrom(document.querySelectorAll('.sheet-panel')).forEach(function (panel) {
      var backdrop = panel.parentNode.querySelector('.sheet-backdrop');
      var startY = 0, startX = 0, dy = 0, lastY = 0, lastT = 0, vel = 0;
      var dragging = false;

      function reset() {
        panel.style.transition = '';
        panel.style.transform = '';
        if (backdrop) { backdrop.style.transition = ''; backdrop.style.opacity = ''; }
        dy = 0; vel = 0;
      }

      panel.addEventListener('touchstart', function (ev) {
        if (ev.touches.length !== 1 || panel.scrollTop > 0) { return; }
        dragging = false; dy = 0; vel = 0;
        startY = lastY = ev.touches[0].clientY;
        startX = ev.touches[0].clientX;
        lastT = Date.now();
        panel.style.transition = 'none';
      }, { passive: true });

      panel.addEventListener('touchmove', function (ev) {
        if (ev.touches.length !== 1) { return; }
        var y = ev.touches[0].clientY;
        var dx = ev.touches[0].clientX - startX;
        var d = y - startY;
        if (!dragging) {
          if (panel.scrollTop > 0) { return; }
          if (d > 6 && Math.abs(d) > Math.abs(dx)) { dragging = true; }
          else if (Math.abs(dx) > 8 || d < -8) { return; } // gesto é scroll, não arrasto
        }
        if (!dragging) { return; }
        if (d < 0) { d = d / 6; } // resistência a arrastar para cima
        dy = d;
        panel.style.transform = 'translateY(' + dy + 'px)';
        if (backdrop) { backdrop.style.opacity = String(Math.max(0.35, 1 - dy / 420)); }
        ev.preventDefault();
        var now = Date.now();
        if (now > lastT) { vel = (y - lastY) / (now - lastT); }
        lastY = y; lastT = now;
      }, { passive: false });

      function endDrag() {
        if (!dragging) { reset(); return; }
        dragging = false;
        var threshold = Math.min(150, Math.max(70, panel.offsetHeight * 0.28));
        var dismiss = dy > threshold || (dy > 50 && vel > 0.55);
        if (!dismiss) { reset(); return; }
        panel.style.transition = 'transform .2s ease-out';
        panel.style.transform = 'translateY(100%)';
        if (backdrop) { backdrop.style.transition = 'opacity .2s'; backdrop.style.opacity = '0'; }
        setTimeout(function () {
          closeSheet(panel.parentNode.id);
          reset();
        }, 200);
      }

      panel.addEventListener('touchend', endDrag, { passive: true });
      panel.addEventListener('touchcancel', endDrag, { passive: true });
    });
  }

  function notifySheet(open) {
    var b = bridge();
    if (b && typeof b.setSheetOpen === 'function') {
      try { b.setSheetOpen(open); } catch (e) { /* ignorar */ }
    }
  }

  // ---------------- exportação ----------------
  // Formato compacto lido pelo Java (evita JSON no lado do Excel).
  function payloadTsv() {
    var m = C.computeMonth(state, view.year, view.month, { today: C.todayKey() });
    var s = settings();
    var clean = function (v) { return String(v || '').replace(/[\t\r\n]+/g, ' '); };
    var lines = [];
    lines.push(['M', m.key].join('\t'));
    lines.push(['L', clean(m.label)].join('\t'));
    lines.push(['S', s.dailyTargetMin, s.bonusThresholdMin, s.bonusEur].join('\t'));
    lines.push(['T', m.totals.workedMin, m.totals.normalMin, m.totals.overtimeMin,
      m.totals.bonusDays, m.totals.bonusEur].join('\t'));
    m.days.forEach(function (d) {
      if (d.type === 'future' || d.type === 'none') { return; }
      var raw = state.days[d.date] || {};
      lines.push(['D', d.date, d.type, clean(raw.in), clean(raw.out),
        d.breakMin || 0, d.workedMin, d.normalMin, d.overtimeMin, d.bonusEur || 0,
        clean(raw.note)].join('\t'));
    });
    return lines.join('\n');
  }

  function currentMonthFileName(prefix) {
    return prefix + '-' + view.year + '-' + C.pad2(view.month + 1) + '.xlsx';
  }

  function bridge() { return Store.bridge(); }

  function handleExportResult(r, okText) {
    var el = $('export-result');
    if (typeof r !== 'string') { r = ''; }
    if (r.indexOf('erro') === 0) {
      var msg = r.replace(/^erro:\s*/, '');
      toast('Não foi possível: ' + msg);
      if (el) { el.hidden = false; el.textContent = 'Não foi possível: ' + msg; }
      return;
    }
    var detail = r.indexOf('ok\t') === 0 ? r.slice(3) : '';
    toast(okText);
    if (el) {
      el.hidden = false;
      el.textContent = detail || 'Ficheiro pronto.';
    }
  }

  function exportTemplate() {
    if (!state.template || !state.template.base64) {
      toast('Escolhe primeiro a folha da empresa.');
      return;
    }
    // O ficheiro sai com o mesmo nome do original, para voltar ao Drive igual.
    var name = (state.template && state.template.name)
      ? state.template.name
      : currentMonthFileName('folha-empresa');
    var b = bridge();
    if (b && typeof b.fillTemplate === 'function') {
      var r = b.fillTemplate(state.template.base64, payloadTsv(), name);
      handleExportResult(r, 'Folha preenchida: ' + name);
      return;
    }
    toast('O preenchimento da folha só funciona na app Android.');
  }

  // ---------------- importar de uma folha já preenchida ----------------
  var importArmed = false;
  var importTimer = null;

  function resetImportButton() {
    importArmed = false;
    clearTimeout(importTimer);
    $('btn-import').textContent = 'Importar de uma folha já preenchida';
  }

  function importSheet() {
    var b = bridge();
    if (!b || typeof b.readMapa !== 'function') {
      toast('A importação só funciona na app Android.');
      return;
    }
    if (!importArmed) {
      importArmed = true;
      $('btn-import').textContent = 'Substituir os dias de ' + C.MONTHS[view.month] + '? Toca outra vez';
      clearTimeout(importTimer);
      importTimer = setTimeout(resetImportButton, 5000);
      return;
    }
    resetImportButton();

    pickFile().then(function (file) {
      var tsv;
      try { tsv = b.readMapa(file.base64); } catch (e) { tsv = 'erro: ' + e.message; }
      if (!tsv || tsv.indexOf('erro') === 0) {
        toast(tsv ? tsv.replace(/^erro:\s*/, '') : 'Não consegui ler o ficheiro.');
        return;
      }
      applyImport(tsv);
    }).catch(function (err) {
      if (err && err.message !== 'cancelado') {
        toast('Não foi possível ler o ficheiro: ' + (err.message || 'erro'));
      }
    });
  }

  function applyImport(tsv) {
    var mes = null;
    var dias = [];
    String(tsv).split('\n').forEach(function (line) {
      if (!line) { return; }
      var f = line.split('\t');
      if (f[0] === 'M' && f[1]) { mes = f[1]; }
      if (f[0] === 'D') {
        dias.push({
          dia: Number(f[1]),
          extraMin: Number(f[2]) || 0,
          jantar: Number(f[3]) === 1,
          folga: Number(f[4]) === 1
        });
      }
    });

    var alvo = C.monthKey(view.year, view.month);
    if (mes && mes !== alvo) {
      var p = mes.split('-');
      toast('Este ficheiro é de ' + C.MONTHS[Number(p[1]) - 1] + ' de ' + p[0]
        + '. Abre esse mês na app e tenta outra vez.');
      return;
    }
    if (!dias.length) {
      toast('Não encontrei dias preenchidos nessa folha.');
      return;
    }

    var n = 0;
    dias.forEach(function (d) {
      if (d.dia < 1 || d.dia > 31) { return; }
      var key = alvo + '-' + C.pad2(d.dia);
      if (d.folga && !d.jantar && !d.extraMin) {
        state.days[key] = { type: 'off', in: '', out: '', breakMin: '', note: '', imported: true };
        n++;
        return;
      }
      state.days[key] = {
        type: 'work', in: '', out: '', breakMin: '', note: '',
        extraMin: d.extraMin, bonus: d.jantar ? 1 : 0, imported: true
      };
      n++;
    });

    // O ficheiro também diz qual é o potencial de folgas/feriados do mês.
    guardarPotencial(potencialDoTsv(tsv));

    persist();
    closeSheet('sheet-export');
    toast(n + ' dias importados de ' + C.MONTHS[view.month] + ' de ' + view.year);
  }

  // Lê um File escolhido no browser. No iOS, ficheiros do Google Drive podem
  // demorar a chegar; arrayBuffer é o caminho mais direto (com fallback).
  function readPickedFile(f) {
    return new Promise(function (resolve, reject) {
      function viaReader() {
        var reader = new FileReader();
        reader.onload = function () {
          var s = String(reader.result || '');
          resolve(s.slice(s.indexOf(',') + 1));
        };
        reader.onerror = function () { reject(reader.error || new Error('leitura falhou')); };
        try { reader.readAsDataURL(f); } catch (e) { reject(e); }
      }
      if (typeof f.arrayBuffer === 'function') {
        f.arrayBuffer().then(function (buf) {
          var bytes = new Uint8Array(buf);
          if (!bytes.length) { resolve(''); return; }
          var bin = '';
          var CH = 0x8000;
          for (var i = 0; i < bytes.length; i += CH) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
          }
          resolve(btoa(bin));
        }).catch(function () { viaReader(); });
      } else {
        viaReader();
      }
    });
  }

  function pickFile() {
    return new Promise(function (resolve, reject) {
      var b = bridge();
      if (b && typeof b.pickFile === 'function') {
        window.__onFilePicked = function (name, b64) { cleanup(); resolve({ name: name, base64: b64 }); };
        window.__onFileCancelled = function () { cleanup(); reject(new Error('cancelado')); };
        function cleanup() { window.__onFilePicked = null; window.__onFileCancelled = null; }
        try { b.pickFile(); } catch (err) { cleanup(); reject(err); }
        return;
      }
      var input = document.createElement('input');
      input.type = 'file';
      // Sem 'accept': no iOS restringe o seletor e alguns fornecedores
      // (Google Drive) não devolvem o ficheiro. Validamos depois.
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      input.style.opacity = '0';
      input.setAttribute('aria-hidden', 'true');
      function cleanupInput() {
        setTimeout(function () {
          try { if (input.parentNode) { input.parentNode.removeChild(input); } } catch (e) { /* ignorar */ }
        }, 1000);
      }
      input.onchange = function () {
        var f = input.files && input.files[0];
        if (!f) { cleanupInput(); reject(new Error('cancelado')); return; }
        readPickedFile(f).then(function (b64) {
          cleanupInput();
          if (!b64) { reject(new Error('ficheiro vazio')); return; }
          resolve({ name: f.name, base64: b64 });
        }).catch(function (err) {
          cleanupInput();
          reject(err || new Error('leitura falhou'));
        });
      };
      document.body.appendChild(input);
      setTimeout(function () {
        try { if (input.parentNode) { input.parentNode.removeChild(input); } } catch (e) { /* ignorar */ }
      }, 120000);
      input.click();
    });
  }

  function chooseTemplate() {
    pickFile().then(function (file) {
      state.template = { name: file.name, base64: file.base64 };
      Store.save(state);
      renderTemplate();

      // Aproveita para ler o potencial de folgas/feriados desse mês.
      var b = bridge();
      if (b && typeof b.readMapa === 'function') {
        try {
          guardarPotencial(potencialDoTsv(b.readMapa(file.base64)));
          renderMonth();
        } catch (e) { /* ignorar */ }
      }

      toast('Folha da empresa: ' + file.name);
    }).catch(function (err) {
      if (err && err.message !== 'cancelado') {
        toast('Não foi possível ler a folha: ' + (err.message || 'erro'));
      }
    });
  }

  function renderTemplate() {
    var box = $('template-name');
    var btn = $('btn-export-template');
    if (state.template && state.template.name) {
      box.textContent = state.template.name;
      btn.disabled = false;
    } else {
      box.textContent = 'Nenhum ficheiro escolhido';
      btn.disabled = true;
    }
  }

  // ---------------- backup ----------------
  function backup() {
    var json = JSON.stringify(state, null, 2);
    var name = 'horas-extra-copia-' + C.todayKey() + '.json';
    var b = bridge();
    if (b && typeof b.saveFile === 'function') {
      var r = b.saveFile(name, toBase64(json), 'application/json');
      toast(r && r.indexOf('erro') === 0 ? r : 'Cópia guardada: ' + name);
      return;
    }
    try {
      var blob = new Blob([json], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      toast('Cópia descarregada');
    } catch (e) {
      toast('Não foi possível guardar a cópia.');
    }
  }

  function restore() {
    var btn = $('btn-restore');
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Confirmar importação?';
      setTimeout(function () { btn.dataset.armed = ''; btn.textContent = 'Importar cópia'; }, 4000);
      return;
    }
    btn.dataset.armed = '';
    btn.textContent = 'Importar cópia';

    pickFile().then(function (file) {
      var txt = fromBase64(file.base64);
      var data = JSON.parse(txt);
      state = Store.normalise(data);
      Store.save(state);
      view = { year: new Date().getFullYear(), month: new Date().getMonth() };
      renderAll();
      renderTemplate();
      var s = settings();
      $('set-target').value = s.dailyTargetMin / 60;
      $('set-threshold').value = s.bonusThresholdMin / 60;
      $('set-bonus').value = s.bonusEur;
      $('set-rate').value = s.extraRateEur;
      $('set-folgaeur').value = s.folgaEur;
      $('set-diaria-pt').value = s.diariaPtEur;
      $('set-diaria-int').value = s.diariaIntEur;
      closeSheet('sheet-settings');
      toast('Cópia restaurada');
    }).catch(function (err) {
      if (err && err.message !== 'cancelado') { toast('Ficheiro inválido.'); }
    });
  }

  // ---------------- cópia automática no Google Drive ----------------
  function driveConfigured() {
    return !!(Drive && typeof Drive.configured === 'function' && Drive.configured());
  }

  function driveStatusText(st) {
    if (!st || !st.configured) { return ''; }
    if (!st.gisReady && navigator.onLine) { return 'A carregar o login da Google…'; }
    if (!st.gisReady) { return 'Sem ligação para ligar o Google Drive.'; }
    if (!st.enabled) {
      return 'Não ligado. Liga o Google Drive para guardar uma cópia automática na tua conta.';
    }
    if (st.busy) { return 'A guardar cópia no Google Drive…'; }
    if (!st.authorized) { return 'Sessão Google expirada. Toca em Reconectar Google Drive.'; }
    if (st.error) { return 'Cópia automática ligada, mas a última tentativa falhou: ' + st.error; }
    if (st.lastSync) {
      return 'Ligado. Última cópia enviada: ' + new Date(st.lastSync).toLocaleString('pt-PT') + '.';
    }
    return 'Ligado. Ainda não foi enviada nenhuma cópia.';
  }

  function updateDriveUI() {
    var sec = $('drive-section');
    if (!sec) { return; }
    if (!driveConfigured()) { sec.hidden = true; return; }
    sec.hidden = false;
    var st = Drive.getStatus();
    var stEl = $('drive-status');
    if (stEl) { stEl.textContent = driveStatusText(st); }
    var conn = $('btn-drive-connect');
    var sync = $('btn-drive-sync');
    if (conn) {
      conn.hidden = !!st.authorized;
      conn.textContent = st.enabled ? 'Reconectar Google Drive' : 'Ligar Google Drive';
      conn.disabled = !st.gisReady;
    }
    if (sync) {
      var retry = !!(st.enabled && st.authorized && !st.busy && (st.error || drivePendingJson));
      sync.hidden = !retry;
      sync.disabled = !!st.busy;
      sync.textContent = 'Tentar novamente';
    }
  }

  function driveScheduleUpload(delay) {
    if (!driveConfigured() || driveSuppressUpload) { return; }
    if (!Drive.getStatus().enabled) { return; }
    clearTimeout(driveTimer);
    driveTimer = setTimeout(driveUploadPending, (delay == null) ? 2500 : delay);
  }

  function driveUploadPending() {
    if (!driveConfigured() || driveUploading || !drivePendingJson) { return; }
    if (!navigator.onLine) { return; }
    var json = drivePendingJson;
    drivePendingJson = null;
    driveUploading = true;
    Drive.uploadBackup(json).then(function () {
      driveUploading = false;
      updateDriveUI();
      if (drivePendingJson) { driveScheduleUpload(500); }
    }).catch(function () {
      driveUploading = false;
      if (!drivePendingJson) { drivePendingJson = json; }
      updateDriveUI();
    });
  }

  function driveUploadCurrent() {
    if (!driveConfigured() || !Drive.getStatus().enabled) { return Promise.resolve(); }
    if (!Store.hasUserData(state)) { return Promise.resolve(); }
    var json = JSON.stringify(state);
    drivePendingJson = json;
    clearTimeout(driveTimer);
    return Drive.uploadBackup(json).then(function () {
      drivePendingJson = null;
      updateDriveUI();
    }).catch(function (err) {
      updateDriveUI();
      throw err;
    });
  }

  function driveRestoreIfEmpty() {
    if (!driveConfigured() || !Drive.getStatus().enabled) { return Promise.resolve(false); }
    if (Store.hasUserData(state)) { return Promise.resolve(false); }
    return Drive.downloadBackup().then(function (res) {
      if (!res || !res.text) { return false; }
      if (Store.hasUserData(state)) { return false; }
      var remote;
      try { remote = JSON.parse(res.text); } catch (e) { return false; }
      remote = Store.normalise(remote);
      if (!Store.hasUserData(remote)) { return false; }
      driveSuppressUpload = true;
      state = remote;
      try {
        Store.save(state);
      } finally {
        driveSuppressUpload = false;
      }
      renderAll();
      renderTemplate();
      applyTheme(settings().theme);
      toast('Dados restaurados do Google Drive.');
      return true;
    }).catch(function () {
      updateDriveUI();
      return false;
    });
  }

  function driveOnStateSaved(json) {
    if (!driveConfigured() || driveSuppressUpload) { return; }
    if (!Drive.getStatus().enabled) { return; }
    // Nunca substituir a cópia na nuvem por um estado local vazio.
    if (!Store.hasUserData(state)) { return; }
    drivePendingJson = json;
    driveScheduleUpload(2500);
  }

  function driveSyncAfterToken() {
    if (!Store.hasUserData(state)) { return driveRestoreIfEmpty(); }
    return driveUploadCurrent().catch(function () { /* estado mostra o erro */ });
  }

  function driveConnectFromUser() {
    if (!driveConfigured()) { return; }
    Drive.connect().then(function () {
      updateDriveUI();
      if (!Store.hasUserData(state)) {
        return driveRestoreIfEmpty().then(function (restored) {
          if (restored && !$('sheet-settings').hidden) { closeSheet('sheet-settings'); }
          updateDriveUI();
        });
      }
      return driveUploadCurrent().catch(function () { updateDriveUI(); });
    }).catch(function (err) {
      toast(err && err.message ? err.message : 'Não foi possível ligar o Google Drive.');
      updateDriveUI();
    });
  }

  function driveSyncFromUser() {
    if (!driveConfigured()) { return; }
    if (!Drive.getStatus().enabled) { driveConnectFromUser(); return; }
    if (!Store.hasUserData(state)) {
      driveRestoreIfEmpty().then(function () { updateDriveUI(); });
      return;
    }
    driveUploadCurrent().catch(function () { updateDriveUI(); });
  }

  function setupDrive() {
    if (!Drive) { return; }
    Drive.init(window.EXTRAS_GOOGLE_CLIENT_ID || '');
    if (!driveConfigured()) { updateDriveUI(); return; }
    Drive.onStatus(function () { updateDriveUI(); });
    Store.onSave(driveOnStateSaved);
    var conn = $('btn-drive-connect');
    var sync = $('btn-drive-sync');
    if (conn) { conn.addEventListener('click', driveConnectFromUser); }
    if (sync) { sync.addEventListener('click', driveSyncFromUser); }
    updateDriveUI();
    var st = Drive.getStatus();
    if (st.enabled && navigator.onLine) {
      Drive.ensureToken(false).then(driveSyncAfterToken).then(function () {
        updateDriveUI();
      }).catch(function () { updateDriveUI(); });
      if (!Drive.gisReady()) {
        setTimeout(function () {
          var now = Drive.getStatus();
          if (now.enabled && !now.authorized && Drive.gisReady()) {
            Drive.ensureToken(false).then(driveSyncAfterToken).then(function () {
              updateDriveUI();
            }).catch(function () { updateDriveUI(); });
          }
        }, 4000);
      }
    }
    window.addEventListener('online', function () {
      if (!driveConfigured() || !Drive.getStatus().enabled) { return; }
      if (!Drive.getStatus().authorized) {
        Drive.ensureToken(false).then(driveSyncAfterToken).catch(function () {});
      } else if (!Store.hasUserData(state)) {
        driveRestoreIfEmpty();
      } else {
        driveScheduleUpload(500);
      }
      updateDriveUI();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { return; }
      if (!driveConfigured() || !Drive.getStatus().enabled) { return; }
      if (!Drive.getStatus().authorized) {
        Drive.ensureToken(false).then(driveSyncAfterToken).catch(function () {});
      } else if (drivePendingJson) {
        driveScheduleUpload(0);
      }
      updateDriveUI();
    });
  }

  // ---------------- picagem automática por GPS ----------------
  function autoPicagemCfg() {
    var cfg = (state.settings && state.settings.autoPunch) || {};
    var lat = Number(cfg.lat);
    var lng = Number(cfg.lng);
    var radius = Math.round(Number(cfg.radius) || 250);
    var valido = isFinite(lat) && isFinite(lng) && !(lat === 0 && lng === 0);
    return { on: !!cfg.on && valido, lat: valido ? lat : 0, lng: valido ? lng : 0, radius: radius };
  }

  function autoHint(texto) {
    var el = $('auto-hint');
    if (el) { el.textContent = texto || ''; }
  }

  function markAutoSeg() {
    var seg = $('auto-seg');
    if (!seg) { return; }
    var cfg = autoPicagemCfg();
    Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      var on = (b.dataset.auto === 'on') === cfg.on;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var r = $('set-auto-radius');
    if (r && !r.value) { r.value = cfg.radius; }
  }

  function aplicarAutoPicagem(silencioso) {
    var b = bridge();
    var cfg = autoPicagemCfg();
    if (!b || typeof b.setAutoPunch !== 'function') {
      if (!silencioso) { autoHint('A picagem automática só funciona na app Android.'); }
      return false;
    }
    var ok = false;
    try { ok = b.setAutoPunch(cfg.on, cfg.lat, cfg.lng, cfg.radius); } catch (e) { ok = false; }
    if (cfg.on && !ok) {
      autoHint('Aceita a autorização de localização no pedido do Android.');
      return false;
    }
    autoHint(cfg.on
      ? 'Ligada — pica a entrada ao sair do raio e a saída ao voltar.'
      : 'Desligada.');
    return ok;
  }

  function usarLocalizacaoAtual() {
    var b = bridge();
    if (!b || typeof b.lastLocation !== 'function') { autoHint('Só funciona na app Android.'); return; }
    var raw = null;
    try { raw = b.lastLocation(); } catch (e) { raw = null; }
    if (!raw) { autoHint('Ainda sem localização. Tenta ao ar livre, com o GPS ligado.'); return; }
    var o = null;
    try { o = JSON.parse(raw); } catch (e) { o = null; }
    if (!o || o.lat == null || o.lng == null) { autoHint('Ainda sem localização.'); return; }
    var cfg = autoPicagemCfg();
    state.settings.autoPunch = { on: cfg.on, lat: o.lat, lng: o.lng, radius: cfg.radius };
    persist();
    aplicarAutoPicagem(true);
    autoHint('Local guardado: ' + Number(o.lat).toFixed(5) + ', ' + Number(o.lng).toFixed(5)
      + ' (±' + Math.round(Number(o.acc) || 0) + ' m) — já vale para o serviço.');
  }

  window.__onLocalizacaoPermissao = function (ok) {
    if (ok) {
      aplicarAutoPicagem(true);
      autoHint('Localização autorizada. Picagem automática pronta.');
    } else {
      autoHint('Sem autorização de localização a picagem automática não funciona.');
    }
  };

  // ---------------- definições ----------------
  function openSettings() {
    var s = settings();
    $('set-target').value = s.dailyTargetMin / 60;
    $('set-threshold').value = s.bonusThresholdMin / 60;
    $('set-bonus').value = s.bonusEur;
    $('set-rate').value = s.extraRateEur;
    $('set-folgaeur').value = s.folgaEur;
    $('set-diaria-pt').value = s.diariaPtEur;
    $('set-diaria-int').value = s.diariaIntEur;
    markThemeSeg();
    markAutoSeg();
    var bh = $('backup-hint');
    if (bh) {
      var b = bridge();
      var info = '';
      if (b && typeof b.backupInfo === 'function') {
        try { info = JSON.parse(b.backupInfo()).ultima || ''; } catch (e) { info = ''; }
      }
      if (window.__EXTRAS_PWA__) {
        bh.textContent = 'Os dados são gravados automaticamente. Usa Exportar cópia para os salvaguardar fora do iPhone.';
      } else {
        bh.textContent = info
          ? 'Cópia automática: última em ' + info + ' (Downloads/Horas Extra/backups).'
          : 'Cópia automática: ainda não há (guardada em Downloads/Horas Extra/backups).';
      }
    }
    aplicarAutoPicagem(true);
    renderTemplate();
    updateDriveUI();
    showSheet('sheet-settings');
  }

  function num(v) {
    return Number(String(v).replace(',', '.'));
  }

  function lerDefinicoesDoFormulario() {
    var targetRaw = String($('set-target').value).trim();
    var thresholdRaw = String($('set-threshold').value).trim();
    var bonusRaw = String($('set-bonus').value).trim();
    var taxaRaw = String($('set-rate').value).trim();
    var folgaRaw = String($('set-folgaeur').value).trim();
    var diariaPtRaw = String($('set-diaria-pt').value).trim();
    var diariaIntRaw = String($('set-diaria-int').value).trim();

    if (targetRaw === '') { return { erro: 'Hora limite inválida.' }; }
    var target = num(targetRaw);
    if (!isFinite(target) || target < 1 || target > 24) { return { erro: 'Hora limite inválida.' }; }
    if (thresholdRaw === '') { return { erro: 'Limite do jantar inválido.' }; }
    var threshold = num(thresholdRaw);
    if (!isFinite(threshold) || threshold < 0 || threshold > 24) { return { erro: 'Limite do jantar inválido.' }; }
    if (bonusRaw === '') { return { erro: 'Valor do jantar inválido.' }; }
    var bonus = num(bonusRaw);
    if (!isFinite(bonus) || bonus < 0) { return { erro: 'Valor do jantar inválido.' }; }
    if (taxaRaw === '') { return { erro: 'Valor da hora extra inválido.' }; }
    var taxa = num(taxaRaw);
    if (!isFinite(taxa) || taxa < 0) { return { erro: 'Valor da hora extra inválido.' }; }
    if (folgaRaw === '') { return { erro: 'Valor da folga inválido.' }; }
    var folgaEur = num(folgaRaw);
    if (!isFinite(folgaEur) || folgaEur < 0) { return { erro: 'Valor da folga inválido.' }; }
    if (diariaPtRaw === '') { return { erro: 'Diária de Portugal inválida.' }; }
    var diariaPt = num(diariaPtRaw);
    if (!isFinite(diariaPt) || diariaPt < 0) { return { erro: 'Diária de Portugal inválida.' }; }
    if (diariaIntRaw === '') { return { erro: 'Diária do estrangeiro inválida.' }; }
    var diariaInt = num(diariaIntRaw);
    if (!isFinite(diariaInt) || diariaInt < 0) { return { erro: 'Diária do estrangeiro inválida.' }; }

    var cfg = autoPicagemCfg();
    var radius = cfg.radius;
    var r = String($('set-auto-radius').value).trim();
    if (r !== '') {
      var radiusValue = num(r);
      if (isFinite(radiusValue) && radiusValue >= 100) { radius = Math.round(radiusValue); }
    }
    return {
      settings: {
        dailyTargetMin: Math.round(target * 60),
        bonusThresholdMin: Math.round(threshold * 60),
        bonusEur: bonus,
        extraRateEur: taxa,
        folgaEur: folgaEur,
        diariaPtEur: diariaPt,
        diariaIntEur: diariaInt,
        theme: currentTheme,
        autoPunch: { on: cfg.on, lat: cfg.lat, lng: cfg.lng, radius: radius }
      }
    };
  }

  function guardarDefinicoes(mostrarErro, aplicarAuto) {
    var r = lerDefinicoesDoFormulario();
    if (!r.settings) {
      if (mostrarErro && r.erro) { toast(r.erro); }
      return false;
    }
    state.settings = r.settings;
    persist();
    if (aplicarAuto) { aplicarAutoPicagem(false); }
    return true;
  }

  // ---------------- eventos ----------------
  function bind() {
    $('btn-punch').addEventListener('click', function () {
      // O botão age sempre sobre o dia que está no cartão — que, num turno a
      // atravessar a meia-noite, é o dia de ontem e não o dia de hoje.
      var key = diaDoCartao();
      var e = state.days[key];
      var working = !!(e && e.type === 'work' && e.in && !e.out);
      var hasAny = !!(e && e.type === 'work' && (e.in || e.out));
      if (working) { clockOut(); }
      else if (hasAny) { openDay(key); }   // dia já fechado ou picagem incompleta
      else { clockIn(); }
    });

    $('btn-edit-today').addEventListener('click', function () {
      openDay(diaDoCartao());
    });

    $('alert-open').addEventListener('click', function () {
      openDay(this.dataset.date);
    });

    $('prev-month').addEventListener('click', function () {
      view.month--;
      if (view.month < 0) { view.month = 11; view.year--; }
      renderMonth();
    });

    $('next-month').addEventListener('click', function () {
      view.month++;
      if (view.month > 11) { view.month = 0; view.year++; }
      renderMonth();
    });

    $('cal-grid').addEventListener('click', function (ev) {
      var cell = ev.target.closest('.cell');
      if (cell && cell.dataset.date) { openDay(cell.dataset.date); }
    });

    $('type-seg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-type]');
      if (b) { setType(b.dataset.type); }
    });

    ['in-time', 'out-time', 'note'].forEach(function (id) {
      $(id).addEventListener('input', updatePreview);
      $(id).addEventListener('change', updatePreview);
    });
    $('no-lunch').addEventListener('change', updatePreview);

    arrayFrom(document.querySelectorAll('#sheet-day .sec-head')).forEach(function (h) {
      h.addEventListener('click', function () {
        var body = h.parentNode.querySelector('.sec-body');
        if (!body) { return; }
        body.hidden = !body.hidden;
        h.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
      });
    });
    ['tips', 'tips-usd', 'diaria', 'exp-total', 'pay-amount', 'pay-ref', 'note'].forEach(function (id) {
      $(id).addEventListener('input', atualizarResumosSecoes);
      $(id).addEventListener('change', atualizarResumosSecoes);
    });
    $('pay-method').addEventListener('change', atualizarResumosSecoes);

    $('pay-method').addEventListener('change', atualizarCamposCobranca);
    $('pay-amount').addEventListener('input', atualizarCamposCobranca);
    $('pay-ref').addEventListener('input', atualizarCamposCobranca);

    $('day-save').addEventListener('click', saveDay);
    $('day-delete').addEventListener('click', deleteDay);

    arrayFrom(document.querySelectorAll('[data-close]')).forEach(function (el) {
      el.addEventListener('click', function () { closeSheet(el.dataset.close); });
    });

    $('btn-menu').addEventListener('click', function () { showSheet('sheet-menu'); });
    $('btn-settings').addEventListener('click', function () {
      closeSheet('sheet-menu');
      openSettings();
    });
    $('btn-resumo').addEventListener('click', function () {
      closeSheet('sheet-menu');
      openResumo();
    });
    $('btn-ajuda').addEventListener('click', function () {
      closeSheet('sheet-menu');
      openAjuda();
    });
    $('ajuda-back').addEventListener('click', closeAjuda);
    $('resumo-back').addEventListener('click', closeResumo);
    $('resumo-lista').addEventListener('click', function (ev) {
      var row = ev.target.closest('.resumo-row');
      if (!row || !row.dataset.mes) { return; }
      var p = row.dataset.mes.split('-');
      view = { year: Number(p[0]), month: Number(p[1]) - 1 };
      closeResumo();
      renderMonth();
    });
    var settingsTimer = null;
    $('settings-close').addEventListener('click', function () {
      clearTimeout(settingsTimer);
      if (guardarDefinicoes(true, false)) { closeSheet('sheet-settings'); }
    });
    $('btn-backup').addEventListener('click', backup);
    $('btn-restore').addEventListener('click', restore);

    // Definições numéricas gravam automaticamente; o botão Guardar deixou de
    // ser necessário. O evento 'change' também mostra erros de validação.
    var settingsFields = ['set-target', 'set-threshold', 'set-bonus', 'set-rate',
      'set-folgaeur', 'set-diaria-pt', 'set-diaria-int', 'set-auto-radius'];
    settingsFields.forEach(function (id) {
      var el = $(id);
      if (!el) { return; }
      el.addEventListener('input', function () {
        clearTimeout(settingsTimer);
        settingsTimer = setTimeout(function () {
          guardarDefinicoes(false, id === 'set-auto-radius');
        }, 350);
      });
      el.addEventListener('change', function () {
        clearTimeout(settingsTimer);
        guardarDefinicoes(true, id === 'set-auto-radius');
      });
    });

    $('btn-export').addEventListener('click', function () {
      closeSheet('sheet-menu');
      $('export-sub').textContent = C.MONTHS[view.month] + ' ' + view.year;
      renderTemplate();
      showSheet('sheet-export');
    });
    $('btn-pick-template').addEventListener('click', chooseTemplate);
    $('btn-export-template').addEventListener('click', exportTemplate);
    $('btn-import').addEventListener('click', importSheet);

    $('theme-seg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-theme]');
      if (b) { setTheme(b.dataset.theme); }
    });

    var autoSeg = $('auto-seg');
    if (autoSeg) {
      autoSeg.addEventListener('click', function (ev) {
        var b = ev.target.closest('button[data-auto]');
        if (!b) { return; }
        var ligar = b.dataset.auto === 'on';
        var cfg = autoPicagemCfg();
        state.settings.autoPunch = { on: ligar, lat: cfg.lat, lng: cfg.lng, radius: cfg.radius };
        persist();
        markAutoSeg();
        aplicarAutoPicagem(false);
      });
    }
    var workloc = $('btn-workloc');
    if (workloc) { workloc.addEventListener('click', usarLocalizacaoAtual); }

    ['today-tips', 'today-tips-usd'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        guardarTips(diaDoCartao(), $('today-tips').value, $('today-tips-usd').value);
        persist();
      });
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') { return; }
      if (!$('page-resumo').hidden) { closeResumo(); return; }
      if (!$('page-ajuda').hidden) { closeAjuda(); return; }
      ['sheet-day', 'sheet-export', 'sheet-settings', 'sheet-menu'].forEach(function (id) {
        if (!$(id).hidden) { closeSheet(id); }
      });
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        // Grava mais uma vez ao sair para segundo plano; o autosave já é
        // feito a cada alteração, isto é só uma salvaguarda extra.
        Store.save(state);
        return;
      }
      currentDay = C.todayKey();
      renderAll();
    });
    window.addEventListener('pagehide', function () { Store.save(state); });
  }

  function arrayFrom(list) { return Array.prototype.slice.call(list); }

  // Pontos de entrada usados pelo Android (botão voltar / regresso à app)
  window.__closeSheets = function () {
    ['sheet-day', 'sheet-export', 'sheet-settings', 'sheet-menu'].forEach(function (id) {
      if (!$(id).hidden) { closeSheet(id); }
    });
    if (!$('page-resumo').hidden) { closeResumo(); }
    if (!$('page-ajuda').hidden) { closeAjuda(); }
  };

  window.__onResume = function () {
    // O GPS pode ter picado horas com a app fechada: recarrega o ficheiro.
    state = Store.normalise(Store.load());
    currentDay = C.todayKey();
    if (currentTheme === 'auto') { applyTheme('auto'); }
    renderAll();
    if (liveMinutes() != null) { startTicker(); }
    sincronizarAlarmes();
    aplicarAutoPicagem(true);
  };

  // ---------------- arranque ----------------
  function init() {
    var now = new Date();
    view = { year: now.getFullYear(), month: now.getMonth() };
    $('about').textContent = window.__EXTRAS_PWA__
      ? 'Ponto e Extras 6.0.7 · versão PWA · dados guardados neste dispositivo'
      : 'Ponto e Extras 6.0.7 · dados guardados no telemóvel';

    applyTheme(settings().theme);
    markThemeSeg();
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () { if (currentTheme === 'auto') { applyTheme('auto'); } };
      if (mq.addEventListener) { mq.addEventListener('change', onChange); }
      else if (mq.addListener) { mq.addListener(onChange); }
    }

    bind();
    initSheetSwipe();
    corrigirPotencialGuardado();
    renderAll();
    renderTemplate();
    if (liveMinutes() != null) { startTicker(); }
    sincronizarAlarmes();
    aplicarAutoPicagem(true);
    // Fica logo uma cópia automática local deste estado (IndexedDB).
    Store.save(state);
  }

  function arrancar() {
    Store.recover(function (backup) {
      if (backup) {
        state = Store.normalise(backup);
        recuperadoAuto = true;
      }
      init();
      if (recuperadoAuto) { toast('Dados recuperados automaticamente.'); }
      setupDrive();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', arrancar);
  } else {
    arrancar();
  }
})();
