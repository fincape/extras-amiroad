/*
 * Núcleo de regras — sem DOM, sem dependências, testável em Node.
 *
 * Regras do utilizador:
 *  - Trabalho acima de 9 h num dia é extraordinário (cálculo POR DIA).
 *  - Se o extraordinário de um dia passar 3,5 h, há um prémio fixo de 12,5 €
 *    (compensação de jantar) nesse dia.
 *  - Dia sem picagem = folga.
 *
 * Tudo em minutos inteiros, para não haver erros de vírgula flutuante.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module === 'object' && module.exports) { module.exports = mod; }
  else { root.HorasCore = mod; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_SETTINGS = {
    dailyTargetMin: 540,      // 9 h de presença é o dia normal
    bonusThresholdMin: 210,   // 3 h 30
    bonusEur: 12.5,
    extraRateEur: 8,          // valor da hora extraordinária
    folgasMesBase: 8,         // folgas por mês (base da fórmula da empresa)
    folgaEur: 80,             // valor de cada folga não gozada
    diariaPtEur: 50,          // diária de um dia em circuito em Portugal
    diariaIntEur: 70,         // diária de um dia em circuito no estrangeiro
    theme: 'auto'
  };

  var TYPE_LABELS = {
    work: 'Trabalho',
    off: 'Folga',
    vacation: 'Férias',
    sick: 'Baixa',
    holiday: 'Feriado',
    future: '',
    none: 'Sem registo'
  };

  var WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  var WEEKDAYS_SHORT = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];
  var MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
                'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // ---------- datas (sempre hora local, nunca UTC) ----------
  function dateKey(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function parseDateKey(key) {
    var p = String(key).split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }

  function todayKey(now) { return dateKey(now || new Date()); }

  function addDays(key, n) {
    var d = parseDateKey(key);
    d.setDate(d.getDate() + n);
    return dateKey(d);
  }

  function monthKey(year, month) { return year + '-' + pad2(month + 1); }

  function daysInMonth(year, month) { return new Date(year, month + 1, 0).getDate(); }

  function monthDateKeys(year, month) {
    var out = [], n = daysInMonth(year, month), i;
    for (i = 1; i <= n; i++) out.push(year + '-' + pad2(month + 1) + '-' + pad2(i));
    return out;
  }

  function weekday(key) { return parseDateKey(key).getDay(); }

  // ---------- horas ----------
  // Aceita "8:30", "08:30", "8h30", "8.30" e "8" (horas certas).
  function parseHM(v) {
    if (typeof v === 'number') { return isFinite(v) ? Math.round(v) : null; }
    if (typeof v !== 'string') { return null; }
    var m = /^\s*(\d{1,2})\s*[:hH.,]\s*(\d{1,2})\s*$/.exec(v);
    if (m) {
      var h = Number(m[1]), mi = Number(m[2]);
      if (mi > 59 || h > 47) { return null; }
      return h * 60 + mi;
    }
    m = /^\s*(\d{1,2})\s*$/.exec(v);
    if (m) {
      var h2 = Number(m[1]);
      return h2 <= 47 ? h2 * 60 : null;
    }
    return null;
  }

  // Minutos -> "HH:MM" (relógio, com volta ao dia).
  function fmtClock(min) {
    var t = ((Math.round(min) % 1440) + 1440) % 1440;
    return pad2(Math.floor(t / 60)) + ':' + pad2(t % 60);
  }

  // Minutos -> duração "8h30" / "9h00".
  function fmtDur(min) {
    if (min == null || isNaN(min)) { return '—'; }
    var neg = min < 0;
    var v = Math.abs(Math.round(min));
    return (neg ? '-' : '') + Math.floor(v / 60) + 'h' + pad2(v % 60);
  }

  // Minutos -> horas decimais com 2 casas ("8.50"), para Excel.
  function toDecimalHours(min) {
    return Math.round((min / 60) * 100) / 100;
  }

  function mergeSettings(s) {
    var out = {}, k;
    for (k in DEFAULT_SETTINGS) { out[k] = DEFAULT_SETTINGS[k]; }
    if (s) {
      if (typeof s.dailyTargetMin === 'number' && s.dailyTargetMin >= 0) { out.dailyTargetMin = Math.round(s.dailyTargetMin); }
      if (typeof s.bonusThresholdMin === 'number' && s.bonusThresholdMin >= 0) { out.bonusThresholdMin = Math.round(s.bonusThresholdMin); }
      if (typeof s.bonusEur === 'number' && s.bonusEur >= 0) { out.bonusEur = s.bonusEur; }
      if (typeof s.breakDefaultMin === 'number' && s.breakDefaultMin >= 0) { out.breakDefaultMin = Math.round(s.breakDefaultMin); }
      if (typeof s.extraRateEur === 'number' && s.extraRateEur >= 0) { out.extraRateEur = s.extraRateEur; }
      if (typeof s.folgasMesBase === 'number' && s.folgasMesBase >= 0) { out.folgasMesBase = Math.round(s.folgasMesBase); }
      if (typeof s.folgaEur === 'number' && s.folgaEur >= 0) { out.folgaEur = s.folgaEur; }
      if (typeof s.diariaPtEur === 'number' && s.diariaPtEur >= 0) { out.diariaPtEur = s.diariaPtEur; }
      if (typeof s.diariaIntEur === 'number' && s.diariaIntEur >= 0) { out.diariaIntEur = s.diariaIntEur; }
      if (s.theme === 'light' || s.theme === 'dark' || s.theme === 'auto') { out.theme = s.theme; }
    }
    return out;
  }

  // ---------- cálculo de um dia ----------
  function blankDay(key) {
    return {
      date: key, type: 'none', inMin: null, outMin: null, breakMin: 0, spanMin: 0,
      workedMin: 0, normalMin: 0, overtimeMin: 0, bonusEur: 0, hasBonus: false,
      incomplete: null, error: null, imported: false
    };
  }

  function computeDay(key, entry, settings) {
    var s = mergeSettings(settings);
    var res = blankDay(key);
    if (!entry) { return res; }

    // Dia vindo de uma folha já preenchida: só se conhece o extra, não as horas.
    if (entry.extraMin != null && entry.extraMin !== '') {
      var extra = Math.round(Number(entry.extraMin));
      if (!isFinite(extra) || extra < 0) { extra = 0; }
      res.type = 'work';
      res.imported = true;
      res.overtimeMin = extra;
      res.normalMin = s.dailyTargetMin;
      res.workedMin = s.dailyTargetMin + extra;
      if (Number(entry.bonus) === 1 || (entry.bonus == null && extra >= s.bonusThresholdMin)) {
        res.hasBonus = true;
        res.bonusEur = s.bonusEur;
      }
      return res;
    }

    // Preços congelados no dia (se existirem) em vez dos que estão nas Definições.
    if (entry.rates && typeof entry.rates === 'object') {
      var rr = entry.rates;
      var pis = function (v, fb) { return (typeof v === 'number' && isFinite(v)) ? v : fb; };
      s = {
        dailyTargetMin: pis(rr.dailyTargetMin, s.dailyTargetMin),
        bonusThresholdMin: pis(rr.bonusThresholdMin, s.bonusThresholdMin),
        bonusEur: pis(rr.bonusEur, s.bonusEur),
        extraRateEur: pis(rr.extraRateEur, s.extraRateEur)
      };
    }

    var type = entry.type || 'work';
    if (type !== 'work') {
      res.type = type;
      return res;
    }

    var inMin = parseHM(entry.in);
    var outMin = parseHM(entry.out);

    if (inMin == null && outMin == null) {
      res.incomplete = 'none';
      return res;
    }
    if (inMin == null) {
      res.incomplete = 'in';
      res.outMin = outMin;
      return res;
    }
    if (outMin == null) {
      res.incomplete = 'out';
      res.inMin = inMin;
      return res;
    }

    var span = outMin - inMin;
    if (span === 0) {
      res.error = 'iguais';
      res.inMin = inMin;
      res.outMin = outMin;
      return res;
    }
    if (span < 0) { span += 1440; } // turno que atravessa a meia-noite

    // Dia normal = 9 h de presença, sem descontar pausa. Sem tempo para refeição ganha
    // mais uma hora de extraordinária nesse dia.
    var noLunch = (entry.noLunch === true || entry.noLunch === 1);
    // A hora de refeição conta como trabalhada: só gera extra se o dia passar
    // das 9 horas. Num dia de 5 h não inventa uma hora extra.
    var exactOvertime = Math.max(0, span + (noLunch ? 60 : 0) - s.dailyTargetMin);

    // A empresa conta as horas extra em meias horas. Arredonda-se aqui, para a
    // app mostrar exatamente o que vai para a folha (o total tem de bater).
    var overtime = Math.round(exactOvertime / 30) * 30;

    res.type = 'work';
    res.inMin = inMin;
    res.outMin = outMin;
    res.breakMin = 0;
    res.spanMin = span;
    res.noLunch = noLunch;
    res.workedMin = span;
    res.normalMin = Math.min(span, s.dailyTargetMin);
    res.overtimeMin = overtime;

    // O jantar conta assim que o extra arredondado chega ao limite (3h30).
    if (overtime >= s.bonusThresholdMin) {
      res.hasBonus = true;
      res.bonusEur = s.bonusEur;
    }
    return res;
  }

  // ---------- cálculo do mês ----------
  function computeMonth(state, year, month, options) {
    var opts = options || {};
    var s = mergeSettings(state && state.settings);
    var days = (state && state.days) || {};
    var today = opts.today || todayKey();
    var keys = monthDateKeys(year, month);

    var totals = {
      workDays: 0, overtimeDays: 0, bonusDays: 0,
      workedMin: 0, normalMin: 0, overtimeMin: 0,
      bonusEur: 0, tipsEur: 0, tipsUsd: 0, diariaEur: 0,
      diariaPtDays: 0, diariaIntDays: 0,
      incompleteDays: 0, offDays: 0, emptyDays: 0, absentDays: 0
    };

    var list = keys.map(function (key) {
      var entry = days[key];
      var day = computeDay(key, entry, s);
      var isFuture = key > today;

      // Tips são do dia, não do registo de horas: contam mesmo em folgas.
      // Um dia pode ter euros e dólares ao mesmo tempo; nunca se somam.
      var t = (state.tips && state.tips[key]) ? state.tips[key] : null;
      var tEur = 0, tUsd = 0;
      if (typeof t === 'number') {
        tEur = t;
      } else if (t && typeof t === 'object') {
        if (typeof t.v === 'number') {           // formato antigo {v, cur}
          if (t.cur === 'usd') { tUsd = t.v; } else { tEur = t.v; }
        } else {
          tEur = Number(t.eur);
          tUsd = Number(t.usd);
        }
      }
      if (!isFinite(tEur) || tEur < 0) { tEur = 0; }
      if (!isFinite(tUsd) || tUsd < 0) { tUsd = 0; }
      day.tipsEur = tEur;
      day.tipsUsd = tUsd;
      totals.tipsEur += tEur;
      totals.tipsUsd += tUsd;

      // Diárias: dia de circuito em Portugal (50 €) ou no estrangeiro (70 €).
      var dr = (entry && entry.rates && typeof entry.rates === 'object') ? entry.rates : null;
      var ptEur = (dr && typeof dr.diariaPtEur === 'number' && isFinite(dr.diariaPtEur))
        ? dr.diariaPtEur : s.diariaPtEur;
      var intEur = (dr && typeof dr.diariaIntEur === 'number' && isFinite(dr.diariaIntEur))
        ? dr.diariaIntEur : s.diariaIntEur;
      var dg = (state.diarias && state.diarias[key]) ? state.diarias[key] : '';
      var dEur = 0;
      if (dg === 'pt') { dEur = ptEur; totals.diariaPtDays++; }
      else if (dg === 'int') { dEur = intEur; totals.diariaIntDays++; }
      day.diaria = dg;
      day.diariaEur = dEur;
      totals.diariaEur += dEur;

      if (!entry && isFuture) {
        day.type = 'future';
      } else if (day.type === 'work' && day.workedMin > 0) {
        totals.workDays++;
        totals.workedMin += day.workedMin;
        totals.normalMin += day.normalMin;
        totals.overtimeMin += day.overtimeMin;
        if (day.overtimeMin > 0) { totals.overtimeDays++; }
        if (day.hasBonus) { totals.bonusDays++; totals.bonusEur += day.bonusEur; }
      } else if (day.incomplete || day.error) {
        totals.incompleteDays++;
      } else if (day.type === 'none') {
        totals.emptyDays++;          // dia sem registo: não é folga
      } else if (day.type === 'off') {
        totals.offDays++;
      } else if (day.type === 'vacation' || day.type === 'sick' || day.type === 'holiday') {
        totals.absentDays++;
      }
      return day;
    });

    totals.bonusEur = Math.round(totals.bonusEur * 100) / 100;

    return {
      key: monthKey(year, month),
      year: year,
      month: month,
      label: MONTHS[month] + ' ' + year,
      days: list,
      byDate: list.reduce(function (acc, d) { acc[d.date] = d; return acc; }, {}),
      totals: totals,
      settings: s
    };
  }

  // ---------- validação para o formulário ----------
  function validateEntry(entry) {
    var errors = [];
    if (!entry) { return errors; }
    var type = entry.type || 'work';
    if (type !== 'work') { return errors; }

    var hasIn = entry.in != null && entry.in !== '';
    var hasOut = entry.out != null && entry.out !== '';

    if (!hasIn && !hasOut) {
      errors.push('Sem horas: preenche a entrada e a saída, ou marca como folga.');
      return errors;
    }
    if (hasIn && parseHM(entry.in) == null) { errors.push('Hora de entrada inválida.'); }
    if (hasOut && parseHM(entry.out) == null) { errors.push('Hora de saída inválida.'); }
    if (hasIn && hasOut) {
      var a = parseHM(entry.in), b = parseHM(entry.out);
      if (a != null && b != null && a === b) {
        errors.push('A entrada e a saída não podem ser iguais.');
      }
    }
    // Entrada sem saida = dia em aberto (ainda a trabalhar): pode gravar.
    return errors;
  }

  // ---------- utilidades de calendário para a UI ----------
  // Grelha do mês começada à segunda-feira, com dias do mês anterior/seguinte.
  function calendarGrid(year, month) {
    var first = new Date(year, month, 1);
    var offset = (first.getDay() + 6) % 7; // segunda = 0
    var start = new Date(year, month, 1 - offset);
    var cells = [];
    for (var i = 0; i < 42; i++) {
      var d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      cells.push({
        key: dateKey(d),
        day: d.getDate(),
        inMonth: d.getMonth() === month,
        weekday: d.getDay()
      });
    }
    return cells;
  }

  // ---------- feriados nacionais (Portugal) ----------
  var holidayCache = {};

  // Algoritmo gregoriano anónimo da Páscoa.
  function easter(year) {
    var a = year % 19, b = Math.floor(year / 100), c = year % 100;
    var d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    var g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    var i = Math.floor(c / 4), k = c % 4;
    var l = (32 + 2 * e + 2 * i - h - k) % 7;
    var m = Math.floor((a + 11 * h + 22 * l) / 451);
    var month = Math.floor((h + l - 7 * m + 114) / 31);
    var day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(year, month - 1, day);
  }

  function holidays(year) {
    if (holidayCache[year]) { return holidayCache[year]; }
    var out = {};
    var e = easter(year);
    var add = function (d, name) { out[dateKey(d)] = name; };
    var shift = function (days) {
      return new Date(e.getFullYear(), e.getMonth(), e.getDate() + days);
    };
    add(new Date(year, 0, 1), 'Ano Novo');
    add(shift(-2), 'Sexta-feira Santa');
    add(shift(0), 'Domingo de Páscoa');
    add(new Date(year, 3, 25), 'Dia da Liberdade');
    add(new Date(year, 4, 1), 'Dia do Trabalhador');
    add(shift(60), 'Corpo de Deus');
    add(new Date(year, 5, 10), 'Dia de Portugal');
    add(new Date(year, 7, 15), 'Assunção');
    add(new Date(year, 9, 5), 'Implantação da República');
    add(new Date(year, 10, 1), 'Todos os Santos');
    add(new Date(year, 11, 1), 'Restauração');
    add(new Date(year, 11, 8), 'Imaculada Conceição');
    add(new Date(year, 11, 25), 'Natal');
    holidayCache[year] = out;
    return out;
  }

  // Feriados nacionais de um mês (contam todos, mesmo os que caem ao fim de
  // semana) — é assim que as folhas da empresa calculam o potencial.
  function holidaysInMonth(year, month) {
    var feriados = holidays(year);
    var n = daysInMonth(year, month);
    var total = 0;
    for (var d = 1; d <= n; d++) {
      if (feriados[monthKey(year, month) + '-' + pad2(d)]) { total++; }
    }
    return total;
  }

  function holidayName(key) {
    var y = Number(String(key).slice(0, 4));
    if (!y) { return null; }
    return holidays(y)[key] || null;
  }

  return {
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    TYPE_LABELS: TYPE_LABELS,
    WEEKDAYS: WEEKDAYS,
    WEEKDAYS_SHORT: WEEKDAYS_SHORT,
    MONTHS: MONTHS,
    pad2: pad2,
    dateKey: dateKey,
    parseDateKey: parseDateKey,
    todayKey: todayKey,
    addDays: addDays,
    monthKey: monthKey,
    daysInMonth: daysInMonth,
    monthDateKeys: monthDateKeys,
    weekday: weekday,
    parseHM: parseHM,
    fmtClock: fmtClock,
    fmtDur: fmtDur,
    toDecimalHours: toDecimalHours,
    mergeSettings: mergeSettings,
    computeDay: computeDay,
    computeMonth: computeMonth,
    validateEntry: validateEntry,
    calendarGrid: calendarGrid,
    holidays: holidays,
    holidayName: holidayName,
    holidaysInMonth: holidaysInMonth,
    easter: easter
  };
});
