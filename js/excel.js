/* Motor Excel (porta do motor Java puro da app Android).
 * - Preenche a folha da empresa: primeiro o mapa horizontal (dias nas colunas),
 *   depois o preenchimento genérico de tabelas verticais.
 * - Lê um mapa já preenchido (importação de meses antigos).
 * Usa fflate para ler/escrever o ZIP do .xlsx, sem mais dependências.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.HorasExcel = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var F = (typeof globalThis !== 'undefined' && globalThis.fflate) ? globalThis.fflate : null;
  if (!F && typeof fflate !== 'undefined') { F = fflate; }

  var td = new TextDecoder('utf-8');
  var te = new TextEncoder();

  function bytes(s) { return te.encode(s); }
  function str(b) { return td.decode(b); }
  function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // ------------------------------------------------------------------
  // ZIP
  // ------------------------------------------------------------------
  function unzip(data) {
    var raw = F.unzipSync(data);
    var out = new Map();
    Object.keys(raw).forEach(function (k) {
      if (k.charAt(k.length - 1) === '/') { return; }
      out.set(k, raw[k]);
    });
    return out;
  }

  function zip(parts) {
    var obj = {};
    parts.forEach(function (v, k) { obj[k] = v; });
    return F.zipSync(obj, { level: 6 });
  }

  // ------------------------------------------------------------------
  // Payload (TSV)
  // ------------------------------------------------------------------
  function at(a, i) { return i < a.length ? a[i] : ''; }
  function toInt(s, def) {
    if (s == null) { return def; }
    var t = String(s).trim();
    if (!/^[+-]?\d+$/.test(t)) { return def; }
    var n = parseInt(t, 10);
    return Number.isFinite(n) ? n : def;
  }
  function toDouble(s, def) {
    if (s == null) { return def; }
    var t = String(s).trim().replace(',', '.');
    if (t === '') { return def; }
    var n = Number(t);
    return Number.isFinite(n) ? n : def;
  }

  function parsePayload(tsv) {
    var p = { month: '', label: '', targetMin: 540, thresholdMin: 210, bonusEur: 12.5,
      workedMin: 0, normalMin: 0, overtimeMin: 0, bonusDays: 0, bonusTotal: 0, rows: [] };
    if (tsv == null) { return p; }
    var lines = String(tsv).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li];
      if (line === '') { continue; }
      var f = line.split('\t');
      var tag = f[0];
      try {
        if (tag === 'M') { p.month = at(f, 1); }
        else if (tag === 'L') { p.label = at(f, 1); }
        else if (tag === 'S') {
          p.targetMin = toInt(at(f, 1), 540);
          p.thresholdMin = toInt(at(f, 2), 210);
          p.bonusEur = toDouble(at(f, 3), 12.5);
        } else if (tag === 'T') {
          p.workedMin = toInt(at(f, 1), 0);
          p.normalMin = toInt(at(f, 2), 0);
          p.overtimeMin = toInt(at(f, 3), 0);
          p.bonusDays = toInt(at(f, 4), 0);
          p.bonusTotal = toDouble(at(f, 5), 0);
        } else if (tag === 'D') {
          p.rows.push({
            date: at(f, 1), type: at(f, 2), in: at(f, 3), out: at(f, 4),
            breakMin: toInt(at(f, 5), 0), workedMin: toInt(at(f, 6), 0),
            normalMin: toInt(at(f, 7), 0), overtimeMin: toInt(at(f, 8), 0),
            bonusEur: toDouble(at(f, 9), 0), note: at(f, 10)
          });
        }
      } catch (e) { /* linha inválida: ignorar */ }
    }
    return p;
  }

  // ------------------------------------------------------------------
  // Datas (UTC, como o LocalDate do Java)
  // ------------------------------------------------------------------
  var DAY_MS = 86400000;
  function ymd(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) { return null; }
    if (m < 1 || m > 12 || d < 1 || d > 31) { return null; }
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) { return null; }
    return { y: y, m: m, d: d };
  }
  function parseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    return m ? ymd(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)) : null;
  }
  function epochDay(d) { return Math.floor(Date.UTC(d.y, d.m - 1, d.d) / DAY_MS); }
  function fromEpochDay(day) {
    var dt = new Date(day * DAY_MS);
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  }
  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }
  function monthOf(monthKey) {
    var n = parseInt(String(monthKey).substring(5, 7), 10);
    return Number.isFinite(n) ? n : 1;
  }
  function yearOf(monthKey) {
    var n = parseInt(String(monthKey).substring(0, 4), 10);
    return Number.isFinite(n) ? n : 2026;
  }
  var WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  function weekdayPt(d) {
    return WEEKDAYS[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()];
  }

  // ------------------------------------------------------------------
  // XML helpers
  // ------------------------------------------------------------------
  function attr(attrs, name) {
    var re = new RegExp('(?:^|\\s)' + escRe(name) + '\\s*=\\s*"([^"]*)"');
    var m = re.exec(attrs || '');
    return m ? m[1] : null;
  }
  function escXml(s) {
    if (s == null) { return ''; }
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      var ch = s.charAt(i);
      if (ch === '&') { out += '&amp;'; }
      else if (ch === '<') { out += '&lt;'; }
      else if (ch === '>') { out += '&gt;'; }
      else if (ch === '"') { out += '&quot;'; }
      else if (ch === "'") { out += '&apos;'; }
      else if (c < 0x20 && c !== 9 && c !== 10) { /* ignora */ }
      else { out += ch; }
    }
    return out;
  }
  function unescapeXml(s) {
    if (s == null || s.indexOf('&') < 0) { return s; }
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (c !== '&') { out += c; continue; }
      var semi = s.indexOf(';', i + 1);
      if (semi < 0 || semi - i > 10) { out += c; continue; }
      var ent = s.substring(i + 1, semi);
      try {
        if (ent === 'lt') { out += '<'; }
        else if (ent === 'gt') { out += '>'; }
        else if (ent === 'quot') { out += '"'; }
        else if (ent === 'apos') { out += "'"; }
        else if (ent === 'amp') { out += '&'; }
        else if (ent.charAt(0) === '#') {
          var num = ent.substring(1);
          var code = (num.charAt(0) === 'x' || num.charAt(0) === 'X')
            ? parseInt(num.substring(1), 16) : parseInt(num, 10);
          if (!Number.isFinite(code)) { throw new Error('bad'); }
          out += String.fromCodePoint(code);
        } else { out += c; continue; }
        i = semi;
      } catch (e) { out += c; }
    }
    return out;
  }
  function col(index) {
    var sg = '';
    var n = index + 1;
    while (n > 0) {
      var r = (n - 1) % 26;
      sg = String.fromCharCode(65 + r) + sg;
      n = (n - 1) / 26;
      n = Math.floor(n);
    }
    return sg;
  }
  function colIndex(letters) {
    var n = 0;
    for (var i = 0; i < letters.length; i++) {
      var c = letters.charCodeAt(i);
      if (c >= 65 && c <= 90) { n = n * 26 + (c - 64); }
      else if (c >= 97 && c <= 122) { n = n * 26 + (c - 96); }
    }
    return n - 1;
  }
  function num(v) {
    if (Number.isInteger(v) && Math.abs(v) < 1e15) { return String(v); }
    var s = Number(v).toFixed(10);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    if (s === '' || s === '-') { return '0'; }
    return s;
  }
  function norm(s) {
    if (s == null) { return ''; }
    var d;
    try { d = String(s).normalize('NFD').replace(/\p{M}+/gu, ''); }
    catch (e) { d = String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
    return d.toLowerCase().replace(/\n/g, ' ').trim();
  }

  // ------------------------------------------------------------------
  // Nós simplificados de célula/linha (como XlsxFill.XCell / XRow)
  // ------------------------------------------------------------------
  function XCell() {
    this.ref = null; this.col = 0; this.row = 0; this.attrs = '';
    this.inner = ''; this.selfClose = true; this.hasFormula = false;
    this.type = null; this.style = null; this.dirty = false; this.value = null;
    this.innerText = '';
  }
  XCell.prototype.setValue = function (v) {
    this.value = v; this.dirty = true;
    this.attrs = this.attrs.replace(/\s+t="[^"]*"/g, '');
  };
  XCell.prototype.isNumeric = function () {
    if (this.type == null) { return true; }
    return !(this.type === 's' || this.type === 'inlineStr' || this.type === 'str'
      || this.type === 'b' || this.type === 'e');
  };
  XCell.prototype.toXml = function () {
    if (!this.dirty) {
      if (this.selfClose) { return '<c' + this.attrs + '/>'; }
      return '<c' + this.attrs + '>' + this.inner + '</c>';
    }
    var sb = '<c' + this.attrs;
    if (this.value == null || (typeof this.value === 'string' && this.value === '')) {
      return sb + '/>';
    }
    if (typeof this.value === 'number') {
      return sb + '><v>' + num(this.value) + '</v></c>';
    }
    return sb + ' t="inlineStr"><is><t xml:space="preserve">' + escXml(String(this.value)) + '</t></is></c>';
  };

  function XRow() {
    this.r = 0; this.attrs = ''; this.cells = []; this.rawExtra = '';
  }
  XRow.prototype.cell = function (colNum) {
    for (var i = 0; i < this.cells.length; i++) {
      if (this.cells[i].col === colNum) { return this.cells[i]; }
    }
    return null;
  };
  XRow.prototype.sort = function () {
    this.cells.sort(function (a, b) { return a.col - b.col; });
  };
  XRow.prototype.toXml = function () {
    var sb = '<row' + this.attrs;
    if (this.cells.length === 0) { return sb + '/>'; }
    sb += '>';
    for (var i = 0; i < this.cells.length; i++) { sb += this.cells[i].toXml(); }
    return sb + '</row>';
  };

  function parseRows(body, shared) {
    var rows = [];
    var reRow = /<row\b([^>]*?)(?:\/>|>(.*?)<\/row>)/gs;
    var rm;
    while ((rm = reRow.exec(body)) !== null) {
      var row = new XRow();
      row.attrs = rm[1] == null ? '' : rm[1];
      var rAttr = attr(row.attrs, 'r');
      row.r = rAttr == null ? rows.length + 1 : parseInt(rAttr.trim(), 10);
      var inner = rm[2];
      if (inner != null) {
        var reCell = /<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)/gs;
        var cm;
        while ((cm = reCell.exec(inner)) !== null) {
          var c = new XCell();
          c.attrs = cm[1] == null ? '' : cm[1];
          var ref = attr(c.attrs, 'r');
          c.ref = ref;
          c.col = ref == null ? row.cells.length : colIndex(ref.replace(/\d+$/, ''));
          c.row = row.r;
          c.style = attr(c.attrs, 's');
          c.type = attr(c.attrs, 't');
          c.inner = cm[2];
          c.selfClose = (cm[2] == null);
          c.hasFormula = (c.inner != null && c.inner.indexOf('<f') >= 0);
          c.innerText = cellText(c, shared);
          row.cells.push(c);
        }
        row.sort();
      }
      rows.push(row);
    }
    return rows;
  }

  function cellText(c, shared) {
    if (c.inner == null) { return ''; }
    var m = /<v[^>]*>(.*?)<\/v>/s.exec(c.inner);
    var v = m ? m[1] : null;
    if (c.type === 's' && v != null) {
      var idx = parseInt(v.trim(), 10);
      return (idx >= 0 && idx < shared.length) ? shared[idx] : '';
    }
    if (c.type === 'inlineStr') {
      var t = /<t[^>]*>(.*?)<\/t>/s.exec(c.inner);
      return t ? unescapeXml(t[1]) : '';
    }
    return v == null ? '' : unescapeXml(v);
  }

  function readSharedStrings(parts) {
    var out = [];
    var raw = parts.get('xl/sharedStrings.xml');
    if (raw == null) { return out; }
    var s = str(raw);
    var re = /<si>(.*?)<\/si>/gs;
    var m;
    while ((m = re.exec(s)) !== null) {
      var inner = m[1];
      var txt = '';
      var reT = /<t[^>]*>(.*?)<\/t>/gs;
      var t;
      while ((t = reT.exec(inner)) !== null) { txt += unescapeXml(t[1]); }
      if (txt.length === 0) {
        var reR = /<r>.*?<t[^>]*>(.*?)<\/t>.*?<\/r>/gs;
        var rt;
        while ((rt = reR.exec(inner)) !== null) { txt += unescapeXml(rt[1]); }
      }
      out.push(txt);
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Deteção de folha / colunas
  // ------------------------------------------------------------------
  function pickSheet(parts) {
    var wb = str(parts.get('xl/workbook.xml') || new Uint8Array());
    var rels = parts.has('xl/_rels/workbook.xml.rels') ? str(parts.get('xl/_rels/workbook.xml.rels')) : '';
    var relTarget = {};
    var reRel = /<Relationship\b([^>]*?)\/?>/gs;
    var rm;
    while ((rm = reRel.exec(rels)) !== null) {
      var id = attr(rm[1], 'Id');
      var target = attr(rm[1], 'Target');
      if (id != null && target != null) { relTarget[id] = target; }
    }
    var list = [];
    var reSheet = /<sheet\b([^>]*?)\/?>/gs;
    var sm;
    while ((sm = reSheet.exec(wb)) !== null) {
      var name = attr(sm[1], 'name');
      var rid = attr(sm[1], 'r:id');
      if (name == null || rid == null) { continue; }
      var tgt = relTarget[rid];
      if (tgt == null) { continue; }
      var path = tgt.charAt(0) === '/' ? tgt.substring(1) : ('xl/' + tgt);
      if (parts.has(path)) { list.push({ name: name, path: path }); }
    }
    if (!list.length) { throw new Error('O ficheiro não tem folhas de cálculo.'); }
    var prefs = ['hora', 'mapa', 'mes', 'folha', 'registo', 'ponto'];
    for (var i = 0; i < prefs.length; i++) {
      for (var j = 0; j < list.length; j++) {
        if (norm(list[j].name).indexOf(prefs[i]) >= 0) { return list[j]; }
      }
    }
    return list[0];
  }

  function forceCalc(wbXml) {
    if (wbXml.indexOf('<calcPr') >= 0) {
      if (wbXml.indexOf('fullCalcOnLoad') >= 0) { return wbXml; }
      return wbXml.replace('<calcPr', '<calcPr fullCalcOnLoad="1"');
    }
    return wbXml.replace('</workbook>', '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>');
  }

  // ------------------------------------------------------------------
  // Mapa horizontal de extras (MapaExtras)
  // ------------------------------------------------------------------
  var HORAS = 'horas', JANTARES = 'jantares', FOLGAS = 'folgas', FERIADOS = 'feriados';
  var MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

  function meiaHora(minutos) {
    return Math.round(minutos / 30) * 30 / 60;
  }
  function dayHeader(row) {
    var m = new Map();
    var expect = 1;
    for (var i = 0; i < row.cells.length; i++) {
      var c = row.cells[i];
      var t = c.innerText == null ? '' : c.innerText.trim().replace(',', '.');
      if (t === '') { continue; }
      var dv = Number(t);
      if (!Number.isFinite(dv)) { continue; }
      var v = Math.round(dv);
      if (Math.abs(dv - v) > 0.0001 || v < 0) { continue; }
      if (v === expect) { m.set(v, c.col); expect++; }
      else if (v === 1) { m.clear(); m.set(1, c.col); expect = 2; }
    }
    return m.size >= 10 ? m : null;
  }
  function rowLabel(row) {
    for (var i = 0; i < row.cells.length; i++) {
      var c = row.cells[i];
      if (c.col > 3) { break; }
      var t = c.innerText == null ? '' : c.innerText.trim();
      if (t !== '') { return t; }
    }
    return '';
  }
  function kindOf(label) {
    var n = norm(label);
    if (n.indexOf('jantar') >= 0) { return JANTARES; }
    if (n.indexOf('extra') >= 0) { return HORAS; }
    if (n.indexOf('folga') >= 0 && n.indexOf('feriado') >= 0) { return null; }
    if (n.indexOf('folga') >= 0) { return FOLGAS; }
    if (n.indexOf('feriado') >= 0) { return FERIADOS; }
    return null;
  }
  function rowCellText(row, colNum) {
    if (row == null) { return ''; }
    var c = row.cell(colNum);
    if (c == null || c.innerText == null) { return ''; }
    return c.innerText.trim();
  }
  function numOr(t, fallback) {
    if (t == null || String(t).trim() === '') { return fallback; }
    var n = Number(String(t).trim().replace(',', '.'));
    return Number.isFinite(n) ? n : fallback;
  }
  function isOn(t) {
    return t != null && t !== '' && t !== '0' && t !== '0.0';
  }
  function put(row, colNum, value) {
    if (row == null) { return 0; }
    var cell = row.cell(colNum);
    if (cell != null && cell.hasFormula) { return 0; }
    if (cell == null) {
      cell = new XCell();
      cell.col = colNum;
      cell.row = row.r;
      cell.ref = col(colNum) + row.r;
      cell.attrs = ' r="' + cell.ref + '"';
      row.cells.push(cell);
      row.sort();
    }
    cell.setValue(value);
    return 1;
  }

  function fillMapa(tpl, p) {
    var parts = unzip(tpl);
    var ref = pickSheet(parts);
    var xml = str(parts.get(ref.path));
    var open = xml.indexOf('<sheetData');
    var close = xml.indexOf('</sheetData>');
    if (open < 0 || close < 0) { return null; }
    var dataStart = xml.indexOf('>', open) + 1;
    var head = xml.substring(0, dataStart);
    var body = xml.substring(dataStart, close);
    var tail = xml.substring(close);

    var shared = readSharedStrings(parts);
    var rows = parseRows(body, shared);

    var header = null, dayCol = null;
    for (var i = 0; i < rows.length; i++) {
      var m = dayHeader(rows[i]);
      if (m != null) { header = rows[i]; dayCol = m; break; }
    }
    if (header == null || dayCol == null) { return null; }

    var labels = new Map();
    var start = rows.indexOf(header) + 1;
    for (var j = start; j < rows.length; j++) {
      var r = rows[j];
      var label = rowLabel(r);
      if (label == null || label.trim() === '') { break; }
      var kind = kindOf(label);
      if (kind != null && !labels.has(kind)) { labels.set(kind, r); }
    }
    if (!labels.has(HORAS)) { return null; }

    var dias = 0, valores = 0;
    var month = p.month;
    for (var k = 0; k < p.rows.length; k++) {
      var day = p.rows[k];
      var d = parseDate(day.date);
      if (d == null) { continue; }
      var cnum = dayCol.get(d.d);
      if (cnum == null) { continue; }
      var type = day.type == null ? '' : day.type;
      if (type === 'work') {
        var horas = meiaHora(day.overtimeMin);
        valores += put(labels.get(HORAS), cnum, horas);
        if (day.bonusEur > 0) { valores += put(labels.get(JANTARES), cnum, 1); }
        dias++;
      } else if (type === 'off') {
        valores += put(labels.get(FOLGAS), cnum, 1);
        dias++;
      }
    }
    if (dias === 0) {
      throw new Error('A folha foi reconhecida mas não havia dias para preencher. '
        + 'Confirma o mês escolhido na app.');
    }

    var sb = '';
    for (var q = 0; q < rows.length; q++) { sb += rows[q].toXml(); }
    var newXml = head + sb + tail;
    var wbXml = forceCalc(str(parts.get('xl/workbook.xml')));
    var out = new Map(parts);
    out.set(ref.path, bytes(newXml));
    out.set('xl/workbook.xml', bytes(wbXml));

    var resumo = 'Folha "' + ref.name + '": ' + dias + ' dias, ' + valores + ' valores · Horas Extras';
    if (labels.has(JANTARES)) { resumo += ', Jantares'; }
    if (labels.has(FOLGAS)) { resumo += ', Folgas'; }
    resumo += ' · feriados e totais intocados';
    return { bytes: zip(out), summary: resumo };
  }

  function findMonth(rows) {
    var lim = Math.min(rows.length, 8);
    for (var i = 0; i < lim; i++) {
      var cells = rows[i].cells;
      for (var j = 0; j < cells.length; j++) {
        var t = norm(cells[j].innerText);
        if (t === '') { continue; }
        for (var m = 0; m < MESES.length; m++) {
          if (t.indexOf(MESES[m]) < 0) { continue; }
          var mm = /(20\d{2})/.exec(t);
          if (mm) {
            var mes = m + 1;
            return mm[1] + '-' + (mes < 10 ? '0' : '') + mes;
          }
        }
      }
    }
    return null;
  }

  function readMapa(tpl) {
    var parts = unzip(tpl);
    var ref = pickSheet(parts);
    var xml = str(parts.get(ref.path));
    var open = xml.indexOf('<sheetData');
    var close = xml.indexOf('</sheetData>');
    if (open < 0 || close < 0) { throw new Error('A folha não tem dados.'); }
    var dataStart = xml.indexOf('>', open) + 1;
    var body = xml.substring(dataStart, close);

    var shared = readSharedStrings(parts);
    var rows = parseRows(body, shared);

    var mes = findMonth(rows);
    var header = null, dayCol = null;
    for (var i = 0; i < rows.length; i++) {
      var m = dayHeader(rows[i]);
      if (m != null) { header = rows[i]; dayCol = m; break; }
    }
    if (header == null || dayCol == null) {
      throw new Error('Não reconheci os dias (1..31) nesta folha.');
    }

    var labels = new Map();
    var start = rows.indexOf(header) + 1;
    for (var j = start; j < rows.length; j++) {
      var r = rows[j];
      var label = rowLabel(r);
      if (label == null || label.trim() === '') { break; }
      var kind = kindOf(label);
      if (kind != null && !labels.has(kind)) { labels.set(kind, r); }
    }
    if (!labels.has(HORAS)) {
      throw new Error('Não encontrei a linha "Horas Extras" nesta folha.');
    }

    var sb = 'M\t' + (mes == null ? '' : mes) + '\n';
    var colTotal = -1;
    for (var c = 0; c < header.cells.length; c++) {
      if (norm(header.cells[c].innerText).indexOf('total') >= 0) {
        colTotal = header.cells[c].col;
        break;
      }
    }

    var marcadas = 0, n = 0;
    dayCol.forEach(function (colNum, dia) {
      var extraTxt = rowCellText(labels.get(HORAS), colNum);
      var jantar = isOn(rowCellText(labels.get(JANTARES), colNum));
      var folga = isOn(rowCellText(labels.get(FOLGAS), colNum));
      if (folga) { marcadas++; }
      if (extraTxt === '' && !jantar && !folga) { return; }
      var extraMin = 0;
      if (extraTxt !== '') {
        var nv = Number(extraTxt.replace(',', '.'));
        extraMin = Number.isFinite(nv) ? Math.round(nv * 60) : 0;
      }
      if (extraMin < 0) { extraMin = 0; }
      sb += 'D\t' + dia + '\t' + extraMin + '\t' + (jantar ? 1 : 0) + '\t' + (folga ? 1 : 0) + '\n';
      n++;
    });
    if (n === 0) { throw new Error('Não há dias preenchidos nessa folha.'); }

    var potencial = 0;
    var feriadosRow = labels.get(FERIADOS);
    var baseFolgas = -1;
    var feriadosMes = -1;
    if (colTotal >= 0 && feriadosRow != null) {
      feriadosMes = Math.max(0, Math.round(numOr(rowCellText(feriadosRow, colTotal), 0)));
      var contados = 0;
      dayCol.forEach(function (colNum) {
        var t = rowCellText(feriadosRow, colNum);
        if (t !== '' && t !== '0' && t !== '0.0') { contados++; }
      });
      feriadosMes = Math.max(feriadosMes, contados);
      for (var fc = 0; fc < feriadosRow.cells.length; fc++) {
        var cc = feriadosRow.cells[fc];
        if (cc.col <= colTotal || cc.hasFormula) { continue; }
        var v = numOr(cc.innerText, -1);
        if (v > 0) { baseFolgas = v; break; }
      }
    }
    if (baseFolgas > 0 && Math.round(baseFolgas) >= marcadas) {
      potencial = Math.round(baseFolgas) + Math.max(0, feriadosMes);
    } else if (colTotal >= 0 && labels.has(FOLGAS)) {
      var vv = numOr(rowCellText(labels.get(FOLGAS), colTotal), 0);
      potencial = Math.round(vv) + marcadas;
    }
    if (potencial > 0) { sb += 'P\t' + potencial + '\n'; }
    return sb;
  }

  // ------------------------------------------------------------------
  // Preenchimento genérico de tabelas (XlsxFill)
  // ------------------------------------------------------------------
  var F_NONE = 0, F_DATE = 1, F_IN = 2, F_OUT = 3, F_BREAK = 4, F_WORKED = 5,
    F_OVERTIME = 6, F_BONUS = 7, F_NOTE = 8, F_TYPE = 9;
  var FIELD_NAMES = ['', 'data', 'entrada', 'saída', 'pausa', 'horas', 'extra', 'prémio', 'nota', 'tipo'];

  function fieldOf(header) {
    var h = norm(header);
    if (h === '') { return F_NONE; }
    if (h.indexOf('premio') >= 0 || h.indexOf('subsidio') >= 0 || h.indexOf('compensa') >= 0
      || h.indexOf('jantar') >= 0 || h.indexOf('premio') >= 0) { return F_BONUS; }
    if (h.indexOf('extra') >= 0 || h.indexOf('suplement') >= 0 || h.indexOf('adicional') >= 0) { return F_OVERTIME; }
    if (h.indexOf('pausa') >= 0 || h.indexOf('intervalo') >= 0 || h.indexOf('almoco') >= 0
      || h.indexOf('refeicao') >= 0) { return F_BREAK; }
    if (h.indexOf('entrada') >= 0 || h.indexOf('inicio') >= 0 || h.indexOf('inicio turno') >= 0) { return F_IN; }
    if (h.indexOf('saida') >= 0 || h.indexOf('fim') >= 0 || h.indexOf('termino') >= 0) { return F_OUT; }
    if (h.indexOf('data') === 0 || h === 'dia' || h.indexOf(' data') >= 0) { return F_DATE; }
    if (h.indexOf('hora') >= 0 || h.indexOf('trabalh') >= 0) { return F_WORKED; }
    if (h.indexOf('nota') >= 0 || h.indexOf('obs') >= 0 || h.indexOf('coment') >= 0) { return F_NOTE; }
    if (h.indexOf('tipo') >= 0 || h.indexOf('codigo') >= 0) { return F_TYPE; }
    return F_NONE;
  }

  function mapRow(row) {
    var map = new Map();
    var has = {};
    for (var i = 0; i < row.cells.length; i++) {
      var f = fieldOf(row.cells[i].innerText);
      if (f !== F_NONE && !has[f]) { map.set(row.cells[i].col, f); has[f] = true; }
    }
    return map;
  }
  function firstHeaders(rows) {
    var sb = '';
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var cells = rows[i].cells;
      for (var j = 0; j < cells.length; j++) {
        var t = cells[j].innerText == null ? '' : cells[j].innerText.trim();
        if (t === '') { continue; }
        if (sb.length > 0) { sb += ' | '; }
        sb += t; n++;
        if (n >= 12) { return sb; }
      }
      if (n >= 12) { break; }
    }
    return sb;
  }

  function parseTime(t) {
    var m = /(\d{1,2})\s*[:hH.,]\s*(\d{2})/.exec(t);
    if (m) { return parseInt(m[1], 10) * 60 + parseInt(m[2], 10); }
    var m2 = /^(\d{1,2})$/.exec(String(t).trim());
    if (m2) { return parseInt(m2[1], 10) * 60; }
    return -1;
  }
  function asDate(c, monthKey) {
    if (c == null) { return null; }
    var v = c.innerText;
    if (v == null) { return null; }
    v = String(v).trim();
    if (v === '') { return null; }
    var m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(v);
    if (m) {
      var day = parseInt(m[1], 10), mon = parseInt(m[2], 10), year = parseInt(m[3], 10);
      if (year < 100) { year += 2000; }
      return ymd(year, mon, day);
    }
    m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m) {
      return ymd(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    }
    var serial = Number(v);
    if (Number.isFinite(serial)) {
      if (serial > 10000 && serial < 80000) {
        return fromEpochDay(Math.trunc(serial) - 25569);
      }
      if (serial >= 1 && serial <= 31) {
        return ymd(yearOf(monthKey), monthOf(monthKey), Math.trunc(serial));
      }
    }
    return null;
  }
  function round2(v) { return Math.round(v * 100) / 100; }
  function hours(min) { return Math.round((min / 60.0) * 100) / 100; }

  function valueFor(field, day, d, existing) {
    var numeric = existing == null || existing.isNumeric();
    var dd = d.d, mm = d.m, yy = d.y;
    switch (field) {
      case F_DATE:
        return numeric ? (epochDay(d) + 25569)
          : (String(dd).padStart(2, '0') + '/' + String(mm).padStart(2, '0') + '/' + yy);
      case F_IN:
      case F_OUT: {
        var t = field === F_IN ? day.in : day.out;
        if (t == null || t.trim() === '') { return ''; }
        var mins = parseTime(t);
        if (mins < 0) { return null; }
        return numeric ? (mins / 1440.0) : t;
      }
      case F_BREAK:
        return day.breakMin === 0 ? '' : day.breakMin;
      case F_WORKED:
        return day.workedMin === 0 ? '' : round2(day.workedMin / 60.0);
      case F_OVERTIME:
        return day.overtimeMin === 0 ? '' : round2(day.overtimeMin / 60.0);
      case F_BONUS:
        return day.bonusEur === 0 ? '' : day.bonusEur;
      case F_NOTE:
        return day.note == null ? '' : day.note;
      default:
        return null;
    }
  }

  function fillGeneric(tpl, p) {
    var parts = unzip(tpl);
    var ref = pickSheet(parts);
    var xml = str(parts.get(ref.path));
    var shared = readSharedStrings(parts);

    var open = xml.indexOf('<sheetData');
    var close = xml.indexOf('</sheetData>');
    if (open < 0 || close < 0) { throw new Error('A folha não tem dados (sheetData).'); }
    var dataStart = xml.indexOf('>', open) + 1;
    var head = xml.substring(0, dataStart);
    var body = xml.substring(dataStart, close);
    var tail = xml.substring(close);

    var rows = parseRows(body, shared);

    var headerIdx = -1;
    var bestScore = 0;
    var bestMap = null;
    var limit = Math.min(rows.length, 25);
    for (var i = 0; i < limit; i++) {
      var map = mapRow(rows[i]);
      var score = 0;
      map.forEach(function (v) {
        if (v === F_DATE) { score += 4; }
        else if (v === F_IN) { score += 2; }
        else if (v === F_OUT) { score += 2; }
        else if (v === F_WORKED) { score += 2; }
        else if (v === F_OVERTIME) { score += 2; }
        else if (v === F_BONUS) { score += 1; }
      });
      if (score > bestScore) { bestScore = score; headerIdx = i; bestMap = map; }
    }
    if (headerIdx < 0 || bestMap == null || bestScore < 4) {
      throw new Error('Não reconheci as colunas da folha. Cabeçalhos encontrados: ' + firstHeaders(rows));
    }
    var colMap = bestMap;
    var headerRowNum = rows[headerIdx].r;
    var dateCol = -1;
    colMap.forEach(function (v, k) { if (v === F_DATE) { dateCol = k; } });
    if (dateCol < 0) { throw new Error('A folha não tem coluna de data.'); }

    var dayToRow = new Map();
    var dataRows = rows.slice(headerIdx + 1);
    var keyedByDay = new Map();
    var parsedDates = 0;
    for (var di = 0; di < dataRows.length; di++) {
      var rr = dataRows[di];
      var dc = rr.cell(dateCol);
      if (dc == null) { continue; }
      var d = asDate(dc, p.month);
      if (d != null && d.m === monthOf(p.month)) {
        keyedByDay.set(d.d, rr.r);
        parsedDates++;
      }
    }
    var keyed = parsedDates >= 5;
    var firstDataRow = dataRows.length ? dataRows[0].r
      : (rows.length ? rows[rows.length - 1].r + 1 : 2);
    var days = daysInMonth(yearOf(p.month), monthOf(p.month));
    for (var day = 1; day <= days; day++) {
      if (keyed) {
        var rn = keyedByDay.get(day);
        if (rn == null) { continue; }
        dayToRow.set(day, rn);
      } else {
        dayToRow.set(day, firstDataRow + day - 1);
      }
    }

    var byRowNum = new Map();
    for (var bi = 0; bi < rows.length; bi++) { byRowNum.set(rows[bi].r, rows[bi]); }

    var written = 0, skippedFormulas = 0, usedFields = [];
    for (var pi = 0; pi < p.rows.length; pi++) {
      var prow = p.rows[pi];
      var pd = parseDate(prow.date);
      if (pd == null) { continue; }
      var rowNum = dayToRow.get(pd.d);
      if (rowNum == null) { continue; }
      var row = byRowNum.get(rowNum);
      var isNew = false;
      if (row == null) {
        row = new XRow();
        row.r = rowNum;
        row.attrs = ' r="' + rowNum + '"';
        byRowNum.set(rowNum, row);
        rows.push(row);
        isNew = true;
      }
      var touched = false;
      var entries = [];
      colMap.forEach(function (v, k) { entries.push([k, v]); });
      for (var ei = 0; ei < entries.length; ei++) {
        var colNum = entries[ei][0];
        var field = entries[ei][1];
        if (field === F_NONE || field === F_TYPE) { continue; }
        var cell = row.cell(colNum);
        if (cell != null && cell.hasFormula) { skippedFormulas++; continue; }
        var value = valueFor(field, prow, pd, cell);
        if (value == null) { continue; }
        if (cell == null) {
          cell = new XCell();
          cell.col = colNum;
          cell.row = rowNum;
          cell.ref = col(colNum) + rowNum;
          cell.attrs = ' r="' + cell.ref + '"';
          row.cells.push(cell);
          row.sort();
        }
        cell.setValue(value);
        touched = true;
        var fname = FIELD_NAMES[field];
        if (usedFields.indexOf(fname) < 0) { usedFields.push(fname); }
      }
      if (touched) { written++; }
      if (isNew && row.cells.length === 0) {
        var at = rows.indexOf(row);
        if (at >= 0) { rows.splice(at, 1); }
      }
    }

    rows.sort(function (a, b) { return a.r - b.r; });
    var sb = '';
    for (var ri = 0; ri < rows.length; ri++) { sb += rows[ri].toXml(); }
    var newXml = head + sb + tail;
    var wbXml = forceCalc(str(parts.get('xl/workbook.xml')));
    var out = new Map(parts);
    out.set(ref.path, bytes(newXml));
    out.set('xl/workbook.xml', bytes(wbXml));

    var cols = '';
    colMap.forEach(function (v, k) {
      if (v === F_NONE) { return; }
      if (cols.length > 0) { cols += ', '; }
      cols += FIELD_NAMES[v] + '=' + col(k);
    });
    var summary = 'Folha "' + ref.name + '": ' + written + ' dias preenchidos'
      + ' (cabeçalho na linha ' + headerRowNum + ')'
      + ' · ' + cols;
    if (skippedFormulas > 0) { summary += ' · ' + skippedFormulas + ' fórmulas preservadas'; }
    if (!keyed) { summary += ' · sem datas na folha, preenchido por ordem dos dias'; }
    return { bytes: zip(out), summary: summary };
  }

  // ------------------------------------------------------------------
  // API pública
  // ------------------------------------------------------------------
  function fillTemplate(tplBytes, payloadTsv) {
    var p = parsePayload(payloadTsv);
    var res = fillMapa(tplBytes, p);
    if (res == null) { res = fillGeneric(tplBytes, p); }
    return res;
  }

  return {
    parsePayload: parsePayload,
    fillTemplate: fillTemplate,
    readMapa: readMapa
  };
});
