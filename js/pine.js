/* Pine Script subset for StrikeLab: a small interpreter that runs TradingView-style indicator() scripts on the chart's
   own bars. Pine.compile(source) parses and checks a script; Pine.run(compiled, opts) returns a runner whose
   update(bars) executes the script bar by bar, the way TradingView does, and returns plots, shapes, levels, fills and
   background colors for the chart to draw. Only the builtins below are reachable: nothing in a script runs as
   JavaScript. Loaded by index.html (window.Pine) and by the tests (require). */
(function (root) {
'use strict';

class PineError extends Error {
  constructor(msg, line) { super(line ? `Line ${line}: ${msg}` : msg); this.line = line || null; this.msg = msg; }
}
const isNa = v => v === undefined || v === null || (typeof v === 'number' && v !== v);
const truthy = v => v === true || (typeof v === 'number' && v === v && v !== 0);
const num = v => typeof v === 'number' ? v : typeof v === 'boolean' ? +v : NaN;
const nz = (v, d = 0) => isNa(v) ? d : v;
const MAX_STR = 10000, MAX_LOOP = 100000, BUDGET = 25e6;

/* ---------- colors ---------- */
class Col {
  constructor(r, g, b, a) { this.r = r; this.g = g; this.b = b; this.a = a; }
  get css() { return this._c || (this._c = `rgba(${this.r},${this.g},${this.b},${+this.a.toFixed(3)})`); }
  get hex() { return '#' + [this.r, this.g, this.b].map(x => Math.round(x).toString(16).padStart(2, '0')).join(''); }
}
const hexCol = h => { const s = h.slice(1); return new Col(parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16), s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1); };
const withT = (c, t) => c instanceof Col && !isNa(t) ? new Col(c.r, c.g, c.b, Math.min(1, Math.max(0, 1 - num(t) / 100))) : c;
const COLORS = {aqua: '#00BCD4', black: '#363A45', blue: '#2962FF', fuchsia: '#E040FB', gray: '#787B86', green: '#4CAF50', lime: '#00E676', maroon: '#880E4F',
  navy: '#311B92', olive: '#808000', orange: '#FF9800', purple: '#9C27B0', red: '#F23645', silver: '#B2B5BE', teal: '#00897B', white: '#FFFFFF', yellow: '#FFEB3B'};
const CONST = new Map(Object.entries(COLORS).map(([k, v]) => ['color.' + k, hexCol(v)]));
[['math.pi', Math.PI], ['math.e', Math.E], ['math.phi', 1.618033988749895], ['math.rphi', 0.618033988749895],
  ...['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((d, k) => ['dayofweek.' + d, k + 1])].forEach(([k, v]) => CONST.set(k, v));
// Namespaced constants (plot.style_line, shape.triangleup, location.abovebar …) are just their names.
const CONST_NS = /^(input|plot|shape|location|size|hline|display|format|position|text|xloc|yloc|extend|barmerge|alert|font|scale|currency|order|adjustment|session|label|line|dividends|earnings|splits|backadjustment|settlement_as_close)\.[A-Za-z_0-9]+$/;
const SOURCES = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'];
const TYPES = new Set(['float', 'int', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'linefill', 'polyline', 'series', 'simple', 'const']);

/* ---------- lexer: physical lines → tokens → logical lines (indentation blocks, wrapped lines joined) ---------- */
const OP2 = new Set([':=', '+=', '-=', '*=', '/=', '%=', '==', '!=', '<=', '>=', '=>']), OP1 = new Set('+-*/%<>=?:()[],'.split(''));
const KW = new Set(['if', 'else', 'for', 'to', 'by', 'while', 'switch', 'var', 'varip', 'and', 'or', 'not', 'true', 'false', 'break', 'continue', 'in']);
const RE_NUM = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y, RE_ID = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/y, RE_COL = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})(?![0-9a-zA-Z_])/y;
// A line that ends with one of these continues on the next, more indented line.
const CONT_END = new Set(['+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>=', '?', ':', ',', '=', ':=', '+=', '-=', '*=', '/=', '%=', 'and', 'or', 'not']);
function lexLine(text, line, out, depth) {
  let i = 0;
  const n = text.length, at = re => { re.lastIndex = i; const m = re.exec(text); return m && m[0]; };
  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '﻿') { i++; continue; }
    if (ch === '/' && text[i + 1] === '/') break;
    if (ch === '"' || ch === "'") {
      let j = i + 1, s = '';
      while (j < n && text[j] !== ch) {
        if (text[j] === '\\' && j + 1 < n) { const e = text[j + 1]; s += e === 'n' ? '\n' : e === 't' ? '\t' : e; j += 2; } else s += text[j++];
      }
      if (j >= n) throw new PineError('This string is missing its closing quote.', line);
      out.push({t: 'str', v: s, line}); i = j + 1; continue;
    }
    let m;
    if (ch === '#' && (m = at(RE_COL))) { out.push({t: 'col', v: m, line}); i += m.length; continue; }
    if (/[0-9.]/.test(ch) && (m = at(RE_NUM))) { out.push({t: 'num', v: parseFloat(m), line}); i += m.length; continue; }
    if ((m = at(RE_ID))) { out.push({t: KW.has(m) ? 'kw' : 'id', v: m, line}); i += m.length; continue; }
    const two = text.slice(i, i + 2);
    if (OP2.has(two)) { out.push({t: 'op', v: two, line}); i += 2; continue; }
    if (OP1.has(ch)) {
      if (ch === '(' || ch === '[') depth++; else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      out.push({t: 'op', v: ch, line}); i++; continue;
    }
    throw new PineError(`Unexpected character "${ch}".`, line);
  }
  return depth;
}
function logicalLines(src) {
  const lines = [];
  let depth = 0, version = null;
  src.replace(/\r\n?/g, '\n').split('\n').forEach((text, k) => {
    const ln = k + 1, vm = /^\s*\/\/\s*@version\s*=\s*(\d+)/.exec(text);
    if (vm) version = +vm[1];
    const toks = [], open = depth;
    depth = lexLine(text, ln, toks, depth);
    if (!toks.length) return;
    let ind = 0;
    for (const c of text) { if (c === ' ') ind++; else if (c === '\t') ind += 4; else break; }
    const prev = lines[lines.length - 1], last = prev && prev.toks[prev.toks.length - 1];
    if (prev && (open > 0 || ind % 4 !== 0 || (ind > prev.ind && last.t !== 'str' && CONT_END.has(last.v)))) prev.toks.push(...toks);
    else lines.push({ind, lvl: ind / 4, toks, line: ln});
  });
  return {lines, version};
}

/* ---------- parser ---------- */
const ASSIGN = new Set([':=', '+=', '-=', '*=', '/=', '%=']);
class Parser {
  constructor(lines) { this.L = lines; this.li = 0; this.nid = 0; this.lvl = 0; }
  node(k, line, o) { return Object.assign({k, id: ++this.nid, line}, o); }
  setLine(ln) { this.cur = ln; this.toks = ln.toks; this.p = 0; }
  peek(o = 0) { return this.toks[this.p + o]; }
  next() { const t = this.toks[this.p++]; if (!t) this.fail('Unexpected end of the line'); return t; }
  atEnd() { return this.p >= this.toks.length; }
  is(v, o = 0) { const t = this.peek(o); return !!t && (t.t === 'op' || t.t === 'kw') && t.v === v; }
  eat(v) { if (this.is(v)) { this.p++; return true; } return false; }
  expect(v, what) { if (!this.eat(v)) this.fail(`Expected ${what || `"${v}"`}`); }
  endLine() { if (!this.atEnd()) this.fail('Unexpected'); }
  fail(msg, t = this.peek()) {
    throw new PineError(`${msg}${t ? ` at "${t.t === 'str' ? JSON.stringify(t.v) : t.v}"` : ' at the end of the line'}.`, t ? t.line : this.cur?.line);
  }
  block(lvl) {
    const out = [];
    while (this.li < this.L.length) {
      const ln = this.L[this.li];
      if (ln.lvl < lvl) break;
      if (ln.lvl > lvl) throw new PineError('This line is indented more than the code around it. Blocks are indented by 4 spaces.', ln.line);
      this.li++; this.setLine(ln);
      out.push(this.statement(lvl));
    }
    return out;
  }
  // The lines indented one level under a header line (if, for, a function …).
  child(lvl, line) {
    if (this.li >= this.L.length || this.L[this.li].lvl !== lvl + 1) throw new PineError('Expected an indented block on the next line (4 spaces in).', line);
    const keep = [this.cur, this.toks, this.p], b = this.block(lvl + 1);
    [this.cur, this.toks, this.p] = keep;
    return b;
  }
  statement(lvl) {
    const old = this.lvl; this.lvl = lvl;
    const t = this.peek(), line = t.line;
    let s = null;
    if (t.t === 'kw') {
      if (t.v === 'if') s = this.ifX(lvl);
      else if (t.v === 'switch') s = this.switchX(lvl);
      else if (t.v === 'for') s = this.forS(lvl);
      else if (t.v === 'while') { this.p++; const c = this.expr(); this.endLine(); s = this.node('while', line, {c, body: this.child(lvl, line)}); }
      else if (t.v === 'break' || t.v === 'continue') { this.p++; s = this.node(t.v, line); }
      else if (t.v === 'var' || t.v === 'varip') { this.p++; s = this.decl(t.v, line); }
    } else if (t.t === 'id') {
      const nx = this.peek(1);
      if (this.isFnDef()) s = this.fnDef(lvl);
      else if (TYPES.has(t.v) && this.typedAhead()) s = this.decl(null, line);
      else if (nx && nx.t === 'op' && nx.v === '=') s = this.decl(null, line);
      else if (nx && nx.t === 'op' && ASSIGN.has(nx.v)) { this.p += 2; s = this.node('assign', line, {name: t.v, op: nx.v, e: this.expr()}); }
    } else if (this.is('[') && this.isTupleDecl()) s = this.tdecl(line);
    if (!s) s = this.node('expr', line, {e: this.expr()});
    this.endLine();
    this.lvl = old;
    return s;
  }
  skipTypes() { while (this.peek()?.t === 'id' && TYPES.has(this.peek().v) && this.peek(1)?.t === 'id') this.p++; }
  typedAhead() { let k = 0; while (this.peek(k)?.t === 'id' && TYPES.has(this.peek(k).v) && this.peek(k + 1)?.t === 'id') k++; return k > 0 && this.is('=', k + 1); }
  decl(mode, line) {
    this.skipTypes();
    const nm = this.next();
    if (nm.t !== 'id') this.fail('Expected a variable name', nm);
    this.expect('=');
    return this.node('decl', line, {mode, name: nm.v, e: this.expr()});
  }
  match(k) { // index of the bracket closing the one at k
    let d = 0;
    for (let j = k; j < this.toks.length; j++) { const t = this.toks[j]; if (t.t !== 'op') continue; if (t.v === '(' || t.v === '[') d++; else if ((t.v === ')' || t.v === ']') && --d === 0) return j; }
    return -1;
  }
  isFnDef() { if (!this.is('(', 1)) return false; const m = this.match(this.p + 1); return m > 0 && this.toks[m + 1]?.t === 'op' && this.toks[m + 1].v === '=>'; }
  isTupleDecl() { const m = this.match(this.p); return m > 0 && this.toks[m + 1]?.t === 'op' && this.toks[m + 1].v === '='; }
  tdecl(line) {
    this.p++; const names = [];
    for (;;) { const t = this.next(); if (t.t !== 'id') this.fail('Expected a variable name', t); names.push(t.v); if (!this.eat(',')) break; }
    this.expect(']'); this.expect('=');
    return this.node('tdecl', line, {names, e: this.expr()});
  }
  fnDef(lvl) {
    const nm = this.next(), params = [];
    if (lvl) throw new PineError('Functions must be declared at the top level of the script.', nm.line);
    this.expect('(');
    while (!this.is(')')) {
      this.skipTypes();
      const pn = this.next(); if (pn.t !== 'id') this.fail('Expected a parameter name', pn);
      params.push({name: pn.v, def: this.eat('=') ? this.expr() : null});
      if (!this.eat(',')) break;
    }
    this.expect(')'); this.expect('=>');
    const body = this.atEnd() ? this.child(lvl, nm.line) : [this.node('expr', nm.line, {e: this.expr()})];
    return this.node('fn', nm.line, {name: nm.v, params, body});
  }
  ifX(lvl) {
    const keep = [this.cur, this.toks], line = this.next().line, conds = [];
    let els = null;
    const c = this.expr(); this.endLine();
    conds.push({c, body: this.child(lvl, line)});
    while (this.li < this.L.length && this.L[this.li].lvl === lvl && this.L[this.li].toks[0].t === 'kw' && this.L[this.li].toks[0].v === 'else') {
      const ln = this.L[this.li++]; this.setLine(ln); this.p = 1;
      if (this.eat('if')) { const c2 = this.expr(); this.endLine(); conds.push({c: c2, body: this.child(lvl, ln.line)}); }
      else { this.endLine(); els = this.child(lvl, ln.line); break; }
    }
    [this.cur, this.toks] = keep; this.p = this.toks.length;
    return this.node('if', line, {conds, els});
  }
  switchX(lvl) {
    const keep = [this.cur, this.toks], line = this.next().line, subj = this.atEnd() ? null : this.expr(), cases = [];
    this.endLine();
    if (this.li >= this.L.length || this.L[this.li].lvl !== lvl + 1) throw new PineError('Expected the switch cases on the next lines, indented.', line);
    while (this.li < this.L.length && this.L[this.li].lvl === lvl + 1) {
      const ln = this.L[this.li++]; this.setLine(ln);
      const c = this.is('=>') ? null : this.expr();
      this.expect('=>');
      const body = this.atEnd() ? this.child(lvl + 1, ln.line) : [this.statement(lvl + 1)];
      cases.push({c, body});
    }
    [this.cur, this.toks] = keep; this.p = this.toks.length;
    return this.node('switch', line, {subj, cases});
  }
  forS(lvl) {
    const line = this.next().line, v = this.next();
    if (v.t !== 'id') this.fail('Expected the loop variable', v);
    this.expect('=');
    const from = this.expr(); this.expect('to', '"to"');
    const to = this.expr(), by = this.eat('by') ? this.expr() : null;
    this.endLine();
    return this.node('for', line, {v: v.v, from, to, by, body: this.child(lvl, line)});
  }
  expr() { return this.tern(); }
  tern() {
    const c = this.bin(0);
    if (!this.is('?')) return c;
    const line = this.next().line, a = this.tern(); this.expect(':', '":" of the ?: expression');
    return this.node('tern', line, {c, a, b: this.tern()});
  }
  bin(lv) {
    const OPS = [['or'], ['and'], ['==', '!='], ['<', '>', '<=', '>='], ['+', '-'], ['*', '/', '%']];
    if (lv >= OPS.length) return this.unary();
    let a = this.bin(lv + 1);
    while (this.peek() && OPS[lv].some(o => this.is(o))) { const t = this.next(); a = this.node('bin', t.line, {op: t.v, a, b: this.bin(lv + 1)}); }
    return a;
  }
  unary() {
    if (this.is('-') || this.is('+') || this.is('not')) { const t = this.next(); return this.node('un', t.line, {op: t.v, e: this.unary()}); }
    return this.postfix();
  }
  postfix() {
    let e = this.primary();
    for (;;) {
      if (this.is('(') && e.k === 'id') {
        this.p++;
        const args = [], named = Object.create(null);
        if (!this.is(')')) for (;;) {
          const t = this.peek();
          if (t && t.t === 'id' && this.is('=', 1)) { this.p += 2; named[t.v] = this.expr(); }
          else { if (Object.keys(named).length) this.fail('A positional argument can\'t follow a named one'); args.push(this.expr()); }
          if (!this.eat(',')) break;
        }
        this.expect(')', '")" to close the call');
        e = this.node('call', e.line, {fn: e.name, args, named, nk: Object.keys(named)});
      } else if (this.is('[')) {
        const line = this.next().line, n = this.expr(); this.expect(']');
        e = this.node('hist', line, {e, n});
      } else return e;
    }
  }
  primary() {
    const t = this.next();
    if (t.t === 'num') return this.node('num', t.line, {v: t.v});
    if (t.t === 'str') return this.node('str', t.line, {v: t.v});
    if (t.t === 'col') return this.node('col', t.line, {v: hexCol(t.v)});
    if (t.t === 'id') return this.node('id', t.line, {name: t.v});
    if (t.t === 'kw') {
      if (t.v === 'true' || t.v === 'false') return this.node('bool', t.line, {v: t.v === 'true'});
      if (t.v === 'if') { this.p--; return this.ifX(this.lvl); }
      if (t.v === 'switch') { this.p--; return this.switchX(this.lvl); }
    }
    if (t.t === 'op' && t.v === '(') { const e = this.expr(); this.expect(')'); return e; }
    if (t.t === 'op' && t.v === '[') {
      const items = [];
      if (!this.is(']')) for (;;) { items.push(this.expr()); if (!this.eat(',')) break; }
      this.expect(']');
      return this.node('tuple', t.line, {items});
    }
    this.p--; this.fail('Unexpected');
  }
}

/* ---------- features that stop a script, and ones that are skipped ---------- */
const FATAL = {
  request: 'Only request.security on the chart\'s own symbol is supported; the other request.* calls and ticker.* aren\'t.',
  arrays: 'Arrays, matrices and maps aren\'t supported yet.',
  library: 'Libraries and import aren\'t supported.',
  types: 'User-defined types, methods and enums aren\'t supported.',
};
const SKIP = {drawings: 'labels, lines and boxes', tables: 'tables', alerts: 'alerts', plots: 'plotarrow, plotcandle and plotbar', other: 'logging and max_bars_back'};
function skipKind(name) {
  if (/^(label|line|box|linefill|polyline|chart\.point)\.[a-z_]+$/.test(name)) return 'drawings';
  if (/^table\.[a-z_]+$/.test(name)) return 'tables';
  if (name === 'alert' || name === 'alertcondition') return 'alerts';
  if (name === 'plotarrow' || name === 'plotcandle' || name === 'plotbar') return 'plots';
  if (/^log\.[a-z]+$/.test(name) || name === 'max_bars_back') return 'other';
  return null;
}
function prescan(lines) {
  const fatal = new Map(), note = (k, line) => { if (!fatal.has(k)) fatal.set(k, line); };
  for (const ln of lines) {
    const T = ln.toks, first = T[0];
    if (first.t === 'id' && ['import', 'export'].includes(first.v)) note('library', ln.line);
    if (first.t === 'id' && ['type', 'method', 'enum'].includes(first.v) && T[1]?.t === 'id') note('types', ln.line);
    T.forEach((t, k) => {
      const nx = T[k + 1], call = nx && nx.t === 'op' && nx.v === '(';
      if (t.t === 'kw' && t.v === 'in') note('arrays', t.line);
      if (t.t !== 'id') return;
      if ((/^(request|ticker)\./.test(t.v) && t.v !== 'request.security')) note('request', t.line);
      else if (/^(array|matrix|map)\./.test(t.v) || (/^(array|matrix|map)$/.test(t.v) && nx?.v === '<') || t.v === 'str.split') note('arrays', t.line);
      else if (TYPES.has(t.v) && nx?.v === '[' && T[k + 2]?.v === ']') note('arrays', t.line);
      else if (t.v === 'library' && call) note('library', t.line);
    });
  }
  return [...fatal].map(([k, line]) => ({line, msg: FATAL[k]}));
}

/* ---------- helpers for the builtins ---------- */
const S = (r, key) => { let s = r.st.get(key); if (!s) r.st.set(key, s = {}); return s; };
const A = (s, k) => s[k] || (s[k] = []);
function before(a, i) { for (let k = i - 1; k >= 0; k--) if (a[k] !== undefined) return a[k]; return undefined; } // last value set before bar i
const rec = (r, key, v) => { const h = A(S(r, key), 'h'); h[r.i] = v; return h; };   // keep a series' history
const lenOf = v => { const n = Math.round(num(v)); return n >= 1 ? n : NaN; };
function win(h, i, len, f) { // f over the last len values, or na when there aren't enough
  if (!(len >= 1) || i + 1 < len) return NaN;
  const w = []; for (let k = i - len + 1; k <= i; k++) { const v = h[k]; if (isNa(v)) return NaN; w.push(v); }
  return f(w);
}
function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return String(v);
  if (v instanceof Col) return v.hex;
  if (isNa(v)) return 'NaN';
  if (typeof v === 'number') return String(+v.toFixed(10));
  return '';
}
function fmtNum(v, f) {
  if (isNa(v)) return 'NaN';
  if (f === undefined || isNa(f) || f === 'format.inherit') return str(v);
  f = String(f);
  if (f === 'format.mintick' || f === 'format.price') return v.toFixed(2);
  if (f === 'format.percent') return v.toFixed(2) + '%';
  if (f === 'format.volume') { const a = Math.abs(v); return a >= 1e9 ? (v / 1e9).toFixed(3) + 'B' : a >= 1e6 ? (v / 1e6).toFixed(3) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(3) + 'K' : v.toFixed(0); }
  const m = /^([#0,]*)(?:\.([#0]*))?(%?)$/.exec(f);
  if (!m) return str(v);
  const dec = m[2] || '', keep = dec.replace(/#/g, '').length;
  let s = (m[3] ? v * 100 : v).toFixed(dec.length);
  if (dec.length > keep) { s = s.replace(/0+$/, ''); const d = s.indexOf('.'); if (d >= 0 && s.length - d - 1 < keep) s = s.padEnd(d + 1 + keep, '0'); s = s.replace(/\.$/, ''); }
  if (m[1].includes(',')) { const [a, b] = s.split('.'); s = a.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (b !== undefined ? '.' + b : ''); }
  return s + m[3];
}
const cap = s => s.length > MAX_STR ? s.slice(0, MAX_STR) : s;

/* time zones: bars carry their New York date and minute (e); other zones go through Intl */
const WD = {Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7}, FMT = new Map();
function tzFmt(tz) {
  let f = FMT.get(tz);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}); }
    catch { throw new PineError(`Unknown time zone "${tz}".`); }
    FMT.set(tz, f);
  }
  return f;
}
function parts(ms, tz = 'America/New_York') {
  let off = 0, z = String(tz);
  const g = /^(?:UTC|GMT)\s*([+-])(\d{1,2})(?::?(\d\d))?$/.exec(z);
  if (g) { off = (g[1] === '-' ? -1 : 1) * (+g[2] * 60 + +(g[3] || 0)) * 6e4; z = 'UTC'; }
  else if (z === 'GMT' || z === 'UTC' || z === 'Etc/UTC') z = 'UTC';
  const p = Object.fromEntries(tzFmt(z).formatToParts(ms + off).map(x => [x.type, x.value]));
  return {y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: WD[p.weekday], date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute};
}
const ET = new Set(['America/New_York', 'US/Eastern', 'EST5EDT', 'exchange', 'syminfo.timezone']);
function zoned(y, mo, d, h, mi, s, tz) { // the instant a wall-clock time happens in tz
  const g = Date.UTC(y, mo - 1, d, h, mi, s), p = parts(g, tz);
  return 2 * g - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
}
function sessIn(spec, e) { // "0930-1600", "0930-1200,1300-1600", "0930-1600:23456", "24x7"
  const [ranges, days] = String(spec).split(':');
  if (days && !days.includes(String(e.wd))) return false;
  if (ranges === '24x7') return true;
  return ranges.split(',').some(r => {
    const m = /^(\d\d)(\d\d)-(\d\d)(\d\d)$/.exec(r.trim());
    if (!m) throw new PineError(`"${spec}" isn't a session like "0930-1600".`);
    const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4];
    return a === b ? true : a < b ? e.min >= a && e.min < b : e.min >= a || e.min < b;
  });
}
const TF_MIN = {'1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240};
function tfKey(e, tf, j) { // which bar of timeframe tf a bar belongs to
  const t = String(tf).toUpperCase(), m = /^(\d*)([SDWM]?)$/.exec(t);
  if (!m) throw new PineError(`"${tf}" isn't a timeframe.`);
  const n = +(m[1] || 1), u = m[2];
  if (u === 'S') return j;
  const [y, mo, d] = e.date.split('-').map(Number), days = Date.UTC(y, mo - 1, d) / 864e5;
  if (u === 'D') return Math.floor(days / n);
  if (u === 'W') return Math.floor(Math.floor((days + 3) / 7) / n);
  if (u === 'M') return Math.floor((y * 12 + mo - 1) / n);
  return n >= 1440 ? Math.floor(days / (n / 1440)) : e.date + '|' + Math.floor((e.min - 570) / n);
}

/* ---------- builtin variables: (runner, bar index) → value, so history works on them too ---------- */
const BV = new Map();
const bv = (name, f) => BV.set(name, f);
const B = (r, j) => r.B[j];
bv('open', (r, j) => B(r, j).o); bv('high', (r, j) => B(r, j).h); bv('low', (r, j) => B(r, j).l); bv('close', (r, j) => B(r, j).c);
bv('volume', (r, j) => r.noVol ? NaN : B(r, j).v);
bv('hl2', (r, j) => (B(r, j).h + B(r, j).l) / 2); bv('hlc3', (r, j) => (B(r, j).h + B(r, j).l + B(r, j).c) / 3);
bv('ohlc4', (r, j) => (B(r, j).o + B(r, j).h + B(r, j).l + B(r, j).c) / 4); bv('hlcc4', (r, j) => (B(r, j).h + B(r, j).l + 2 * B(r, j).c) / 4);
bv('time', (r, j) => B(r, j).t); bv('time_close', (r, j) => r.B[j + 1]?.t ?? B(r, j).t + r.step); bv('timenow', () => Date.now());
bv('bar_index', (r, j) => j); bv('last_bar_index', r => r.B.length - 1); bv('last_bar_time', r => r.B[r.B.length - 1].t);
for (const [k, f] of [['hour', e => e.h], ['minute', e => e.mi], ['second', () => 0], ['dayofweek', e => e.wd], ['dayofmonth', e => e.d], ['month', e => e.mo], ['year', e => e.y]]) bv(k, (r, j) => f(r.E[j]));
const live = (r, j) => r.live && j === r.B.length - 1;
bv('barstate.isfirst', (r, j) => j === 0); bv('barstate.islast', (r, j) => j === r.B.length - 1); bv('barstate.isconfirmed', (r, j) => !live(r, j));
bv('barstate.isrealtime', live); bv('barstate.ishistory', (r, j) => !live(r, j)); bv('barstate.isnew', () => true);
bv('barstate.islastconfirmedhistory', (r, j) => j === r.B.length - (r.live ? 2 : 1));
bv('session.ismarket', (r, j) => r.E[j].min >= 570 && r.E[j].min < 960); bv('session.ispremarket', (r, j) => r.E[j].min < 570); bv('session.ispostmarket', (r, j) => r.E[j].min >= 960);
bv('session.isfirstbar', (r, j) => j === 0 || r.E[j].date !== r.E[j - 1].date);
bv('session.islastbar', (r, j) => j === r.B.length - 1 || r.E[j].date !== r.E[j + 1].date);
bv('session.isfirstbar_regular', (r, j) => r.E[j].min >= 570 && r.E[j].min < 960 && (j === 0 || r.E[j - 1].date !== r.E[j].date || r.E[j - 1].min < 570));
bv('session.islastbar_regular', (r, j) => r.E[j].min >= 570 && r.E[j].min < 960 && (j === r.B.length - 1 || r.E[j + 1].date !== r.E[j].date || r.E[j + 1].min >= 960));
bv('timeframe.period', r => r.period); bv('timeframe.main_period', r => r.period); bv('timeframe.multiplier', r => r.mult);
bv('timeframe.isintraday', r => r.mins > 0); bv('timeframe.isminutes', r => r.mins > 0); bv('timeframe.isseconds', () => false); bv('timeframe.isticks', () => false);
bv('timeframe.isdaily', r => r.period === 'D'); bv('timeframe.isweekly', r => r.period === 'W'); bv('timeframe.ismonthly', r => r.period === 'M'); bv('timeframe.isdwm', r => !r.mins);
bv('syminfo.ticker', r => r.sym); bv('syminfo.tickerid', r => 'STRIKELAB:' + r.sym); bv('syminfo.root', r => r.sym); bv('syminfo.description', r => r.sym); bv('syminfo.prefix', () => 'STRIKELAB');
bv('syminfo.mintick', () => 0.01); bv('syminfo.pointvalue', () => 1); bv('syminfo.timezone', () => 'America/New_York'); bv('syminfo.session', () => 'regular');
bv('syminfo.currency', () => 'USD'); bv('syminfo.basecurrency', () => ''); bv('syminfo.type', r => r.noVol ? 'index' : 'stock');

const NOOP_SEC = () => NaN;
// Pine timeframe strings: "5", "15", "60", "D", "1D", "W", "M", "30S"; '' is the chart's own.
const normTf = (v, period) => { const t = String(isNa(v) ? '' : v).trim().toUpperCase().replace(/^1([DWM])$/, '$1'); return t || period; };
function tfMin(tf) {
  const m = /^(\d*)([SDWM]?)$/.exec(String(tf).toUpperCase()); if (!m) return NaN;
  const n = +(m[1] || 1); return m[2] === 'S' ? n / 60 : m[2] === 'D' ? n * 1440 : m[2] === 'W' ? n * 10080 : m[2] === 'M' ? n * 43200 : n;
}
/* ---------- builtin functions: (runner, arg, key, node) where arg(position, name(s), default) reads an argument ---------- */
const FN = new Map();
const fn = (name, f) => FN.set(name, f);
const src0 = r => r.B[r.i].c;
function ema(r, key, src, len, alpha) {
  const s = S(r, key), P = A(s, 'p'), N = A(s, 'n'), Q = A(s, 's'), i = r.i;
  len = lenOf(len); alpha = alpha ?? 2 / (len + 1);
  const pp = before(P, i), pn = before(N, i) ?? 0, ps = before(Q, i) ?? 0;
  if (isNa(src) || !(len >= 1)) { P[i] = pp; N[i] = pn; Q[i] = ps; return NaN; }
  if (isNa(pp)) { const n = pn + 1, sum = ps + src; N[i] = n; Q[i] = sum; P[i] = n >= len ? sum / len : NaN; return P[i]; }
  N[i] = pn + 1; Q[i] = ps;
  return P[i] = alpha * src + (1 - alpha) * pp;
}
const rma = (r, key, src, len) => ema(r, key, src, len, 1 / lenOf(len));
const sma = (r, key, src, len) => win(rec(r, key, src), r.i, lenOf(len), w => w.reduce((a, b) => a + b, 0) / w.length);
const wma = (r, key, src, len) => win(rec(r, key, src), r.i, lenOf(len), w => { let s = 0, d = 0; w.forEach((v, k) => { s += v * (k + 1); d += k + 1; }); return s / d; });
function stdev(r, key, src, len, biased = true) {
  return win(rec(r, key, src), r.i, lenOf(len), w => { const m = w.reduce((a, b) => a + b, 0) / w.length; return Math.sqrt(w.reduce((a, v) => a + (v - m) ** 2, 0) / (biased ? w.length : w.length - 1)); });
}
function tr(r, handleNa) {
  const b = r.B[r.i], p = r.B[r.i - 1];
  return p ? Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)) : handleNa ? b.h - b.l : NaN;
}
const atr = (r, key, len) => rma(r, key, tr(r, true), len);
const past = (h, i, n) => i - n >= 0 ? (h[i - n] ?? NaN) : NaN;
function extreme(r, key, a, b, f, bars) { // ta.highest/lowest(+bars): (len) on high/low, or (src, len)
  const one = b === undefined, src = one ? (f === Math.max ? r.B[r.i].h : r.B[r.i].l) : a, len = lenOf(one ? a : b), h = rec(r, key, src), i = r.i;
  if (!(len >= 1) || i + 1 < len) return NaN;
  let best = NaN, at = -1;
  for (let k = i - len + 1; k <= i; k++) { const v = h[k]; if (isNa(v)) continue; if (isNa(best) || f(v, best) !== best || (v === best && false)) { if (isNa(best) || (f === Math.max ? v >= best : v <= best)) { best = v; at = k; } } }
  return bars ? (at < 0 ? NaN : at - i) : best;
}
function fixnan(r, key, v) { const F = A(S(r, key), 'f'); return F[r.i] = isNa(v) ? (before(F, r.i) ?? NaN) : v; }
function dev(r, key, src, len) { return win(rec(r, key, src), r.i, lenOf(len), w => { const m = w.reduce((a, b) => a + b, 0) / w.length; return w.reduce((a, v) => a + Math.abs(v - m), 0) / w.length; }); }
function vwapOf(r, key, src, anchor) {
  const s = S(r, key), PV = A(s, 'p'), VV = A(s, 'v'), i = r.i, vol = r.noVol ? 0 : r.B[i].v;
  const reset = anchor !== undefined ? truthy(anchor) : i === 0 || r.E[i].date !== r.E[i - 1].date;
  const pv = (reset ? 0 : nz(before(PV, i))) + (isNa(src) ? 0 : src * vol), vv = (reset ? 0 : nz(before(VV, i))) + vol;
  PV[i] = pv; VV[i] = vv;
  return vv > 0 ? pv / vv : NaN;
}

fn('ta.sma', (r, a, k) => sma(r, k, a(0, 'source'), a(1, 'length')));
fn('ta.ema', (r, a, k) => ema(r, k, a(0, 'source'), a(1, 'length')));
fn('ta.rma', (r, a, k) => rma(r, k, a(0, 'source'), a(1, 'length')));
fn('ta.wma', (r, a, k) => wma(r, k, a(0, 'source'), a(1, 'length')));
fn('ta.vwma', (r, a, k) => { const x = a(0, 'source'), v = r.noVol ? NaN : r.B[r.i].v; return sma(r, k + 'a', x * v, a(1, 'length')) / sma(r, k + 'b', v, a(1, 'length')); });
fn('ta.hma', (r, a, k) => { const x = a(0, 'source'), n = lenOf(a(1, 'length')); return wma(r, k + 'c', 2 * wma(r, k + 'a', x, Math.floor(n / 2)) - wma(r, k + 'b', x, n), Math.floor(Math.sqrt(n))); });
fn('ta.swma', (r, a, k) => win(rec(r, k, a(0, 'source')), r.i, 4, w => (w[0] + 2 * w[1] + 2 * w[2] + w[3]) / 6));
fn('ta.rsi', (r, a, k) => {
  const x = a(0, 'source'), len = a(1, 'length'), h = rec(r, k, x), ch = x - past(h, r.i, 1);
  const u = rma(r, k + 'u', isNa(ch) ? NaN : Math.max(ch, 0), len), d = rma(r, k + 'd', isNa(ch) ? NaN : Math.max(-ch, 0), len);
  return isNa(u) || isNa(d) ? NaN : d === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / d);
});
fn('ta.tr', (r, a) => tr(r, truthy(a(0, 'handle_na', false))));
fn('ta.atr', (r, a, k) => atr(r, k, a(0, 'length')));
fn('ta.stdev', (r, a, k) => stdev(r, k, a(0, 'source'), a(1, 'length'), a(2, 'biased', true) !== false));
fn('ta.variance', (r, a, k) => stdev(r, k, a(0, 'source'), a(1, 'length'), a(2, 'biased', true) !== false) ** 2);
fn('ta.dev', (r, a, k) => dev(r, k, a(0, 'source'), a(1, 'length')));
fn('ta.highest', (r, a, k) => extreme(r, k, a(0, ['source', 'length']), a(1, 'length'), Math.max));
fn('ta.lowest', (r, a, k) => extreme(r, k, a(0, ['source', 'length']), a(1, 'length'), Math.min));
fn('ta.highestbars', (r, a, k) => extreme(r, k, a(0, ['source', 'length']), a(1, 'length'), Math.max, true));
fn('ta.lowestbars', (r, a, k) => extreme(r, k, a(0, ['source', 'length']), a(1, 'length'), Math.min, true));
fn('ta.change', (r, a, k) => { const x = a(0, 'source'), n = Math.round(num(a(1, 'length', 1))); if (typeof x === 'boolean') { const h = rec(r, k, x); return r.i - n >= 0 && x !== h[r.i - n]; } return x - past(rec(r, k, x), r.i, n); });
fn('ta.mom', (r, a, k) => { const x = a(0, 'source'); return x - past(rec(r, k, x), r.i, Math.round(num(a(1, 'length')))); });
fn('ta.roc', (r, a, k) => { const x = a(0, 'source'), p = past(rec(r, k, x), r.i, Math.round(num(a(1, 'length')))); return 100 * (x - p) / p; });
function cross(r, k, x, y) { const ha = rec(r, k + 'a', x), hb = rec(r, k + 'b', y), i = r.i; return [x, y, past(ha, i, 1), past(hb, i, 1)]; }
fn('ta.crossover', (r, a, k) => { const [x, y, px, py] = cross(r, k, a(0, 'source1'), a(1, 'source2')); return x > y && px <= py; });
fn('ta.crossunder', (r, a, k) => { const [x, y, px, py] = cross(r, k, a(0, 'source1'), a(1, 'source2')); return x < y && px >= py; });
fn('ta.cross', (r, a, k) => { const [x, y, px, py] = cross(r, k, a(0, 'source1'), a(1, 'source2')); return (x > y && px <= py) || (x < y && px >= py); });
fn('ta.barssince', (r, a, k) => { const L = A(S(r, k), 'l'), last = truthy(a(0, 'condition')) ? r.i : (before(L, r.i) ?? NaN); L[r.i] = last; return isNa(last) ? NaN : r.i - last; });
fn('ta.valuewhen', (r, a, k) => {
  const C = rec(r, k + 'c', truthy(a(0, 'condition'))), V = rec(r, k + 'v', a(1, 'source')), occ = Math.round(num(a(2, 'occurrence', 0)));
  for (let j = r.i, seen = 0; j >= 0; j--) if (C[j]) { if (seen === occ) return V[j]; seen++; }
  return NaN;
});
fn('ta.cum', (r, a, k) => { const C = A(S(r, k), 'c'); return C[r.i] = nz(before(C, r.i)) + nz(a(0, 'source')); });
fn('ta.vwap', (r, a, k) => vwapOf(r, k, a(0, 'source', (r.B[r.i].h + r.B[r.i].l + r.B[r.i].c) / 3), a(1, 'anchor')));
fn('ta.obv', (r, a, k) => { const C = A(S(r, k), 'c'), i = r.i, p = r.B[i - 1]; return C[i] = nz(before(C, i)) + (p && !r.noVol ? Math.sign(r.B[i].c - p.c) * r.B[i].v : 0); });
fn('ta.macd', (r, a, k) => {
  const x = a(0, 'source'), m = ema(r, k + 'f', x, a(1, 'fastlen')) - ema(r, k + 's', x, a(2, 'slowlen')), s = ema(r, k + 'g', m, a(3, 'siglen'));
  return [m, s, m - s];
});
fn('ta.bb', (r, a, k) => { const x = a(0, 'series'), n = a(1, 'length'), m = num(a(2, 'mult')), b = sma(r, k + 'm', x, n), d = m * stdev(r, k + 'd', x, n); return [b, b + d, b - d]; });
fn('ta.bbw', (r, a, k) => { const x = a(0, 'series'), n = a(1, 'length'), m = num(a(2, 'mult')), b = sma(r, k + 'm', x, n), d = m * stdev(r, k + 'd', x, n); return 2 * d / b * 100; });
fn('ta.kc', (r, a, k) => {
  const x = a(0, 'series'), n = a(1, 'length'), m = num(a(2, 'mult')), b = ema(r, k + 'm', x, n), bar = r.B[r.i];
  const rg = ema(r, k + 'r', a(3, 'useTrueRange', true) !== false ? tr(r, true) : bar.h - bar.l, n);
  return [b, b + rg * m, b - rg * m];
});
fn('ta.supertrend', (r, a, k) => { // the same steps as TradingView's published source
  const f = num(a(0, 'factor')), s = S(r, k), U = A(s, 'u'), L = A(s, 'l'), T = A(s, 't'), AT = A(s, 'a'), i = r.i, b = r.B[i];
  const at = atr(r, k + 'r', a(1, 'atrPeriod')), mid = (b.h + b.l) / 2, pc = i ? r.B[i - 1].c : NaN;
  let ub = mid + f * at, lb = mid - f * at;
  const pl = nz(before(L, i)), pu = nz(before(U, i));
  lb = lb > pl || pc < pl ? lb : pl;
  ub = ub < pu || pc > pu ? ub : pu;
  const pst = before(T, i), pat = before(AT, i);
  const dir = isNa(pat) ? 1 : pst === pu ? (b.c > ub ? -1 : 1) : (b.c < lb ? 1 : -1);
  U[i] = ub; L[i] = lb; AT[i] = at; T[i] = dir === -1 ? lb : ub;
  return [T[i], dir];
});
fn('ta.dmi', (r, a, k) => {
  const i = r.i, b = r.B[i], p = r.B[i - 1], up = p ? b.h - p.h : NaN, dn = p ? p.l - b.l : NaN, len = a(0, 'diLength');
  const pdm = isNa(up) ? NaN : up > dn && up > 0 ? up : 0, mdm = isNa(dn) ? NaN : dn > up && dn > 0 ? dn : 0, t = rma(r, k + 't', tr(r, false), len);
  const plus = fixnan(r, k + 'p', 100 * rma(r, k + 'P', pdm, len) / t), minus = fixnan(r, k + 'm', 100 * rma(r, k + 'M', mdm, len) / t), sum = plus + minus;
  return [plus, minus, 100 * rma(r, k + 'x', Math.abs(plus - minus) / (sum === 0 ? 1 : sum), a(1, 'adxSmoothing'))];
});
fn('ta.stoch', (r, a, k) => {
  const n = a(3, 'length'), hh = extreme(r, k + 'h', a(1, 'high'), n, Math.max), ll = extreme(r, k + 'l', a(2, 'low'), n, Math.min);
  return 100 * (a(0, 'source') - ll) / (hh - ll);
});
fn('ta.cci', (r, a, k) => { const x = a(0, 'source'), n = a(1, 'length'), m = sma(r, k + 'm', x, n); return (x - m) / (0.015 * dev(r, k + 'd', x, n)); });
fn('ta.wpr', (r, a, k) => { const n = a(0, 'length'), hh = extreme(r, k + 'h', n, undefined, Math.max), ll = extreme(r, k + 'l', n, undefined, Math.min); return 100 * (r.B[r.i].c - hh) / (hh - ll); });
fn('ta.linreg', (r, a, k) => {
  const n = lenOf(a(1, 'length')), off = num(a(2, 'offset', 0));
  return win(rec(r, k, a(0, 'source')), r.i, n, w => {
    let sx = 0, sy = 0, sxy = 0, sxx = 0; w.forEach((y, x) => { sx += x; sy += y; sxy += x * y; sxx += x * x; });
    const sl = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1), ic = (sy - sl * sx) / n;
    return ic + sl * (n - 1 - off);
  });
});
function pivot(r, a, k, hi) {
  const three = a(2, 'rightbars') !== undefined, x = three ? a(0, 'source') : (hi ? r.B[r.i].h : r.B[r.i].l);
  const left = Math.round(num(three ? a(1, 'leftbars') : a(0, 'leftbars'))), right = Math.round(num(three ? a(2, 'rightbars') : a(1, 'rightbars')));
  const h = rec(r, k, x), c = r.i - right;
  if (!(left >= 0 && right >= 0) || c - left < 0) return NaN;
  const v = h[c]; if (isNa(v)) return NaN;
  for (let j = c - left; j <= c + right; j++) {
    if (j === c) continue;
    const w = h[j]; if (isNa(w)) return NaN;
    if (hi ? (j < c ? w >= v : w > v) : (j < c ? w <= v : w < v)) return NaN;
  }
  return v;
}
fn('ta.pivothigh', (r, a, k) => pivot(r, a, k, true));
fn('ta.pivotlow', (r, a, k) => pivot(r, a, k, false));
fn('ta.rising', (r, a, k) => { const x = a(0, 'source'), n = lenOf(a(1, 'length')), h = rec(r, k, x); for (let j = 1; j <= n; j++) if (!(x > past(h, r.i, j))) return false; return true; });
fn('ta.falling', (r, a, k) => { const x = a(0, 'source'), n = lenOf(a(1, 'length')), h = rec(r, k, x); for (let j = 1; j <= n; j++) if (!(x < past(h, r.i, j))) return false; return true; });

const mathF = (name, f) => fn('math.' + name, (r, a) => f(num(a(0, 'number'))));
for (const n of ['abs', 'ceil', 'floor', 'sqrt', 'exp', 'log', 'log10', 'sign', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan']) mathF(n, Math[n]);
mathF('todegrees', x => x * 180 / Math.PI); mathF('toradians', x => x * Math.PI / 180);
mathF('round_to_mintick', x => Math.round(x * 100) / 100);
fn('math.round', (r, a) => { const x = num(a(0, 'number')), p = a(1, 'precision'), m = isNa(p) || p === undefined ? 1 : 10 ** Math.round(num(p)); return Math.sign(x) * Math.round(Math.abs(x) * m) / m; });
fn('math.pow', (r, a) => num(a(0, 'base')) ** num(a(1, 'exponent')));
const allArgs = (r, a) => { const out = []; for (let k = 0; ; k++) { const v = a(k, k === 0 ? 'number0' : 'number' + k); if (v === undefined) return out; out.push(num(v)); } };
fn('math.max', (r, a) => { const v = allArgs(r, a); return v.some(isNa) ? NaN : Math.max(...v); });
fn('math.min', (r, a) => { const v = allArgs(r, a); return v.some(isNa) ? NaN : Math.min(...v); });
fn('math.avg', (r, a) => { const v = allArgs(r, a); return v.reduce((s, x) => s + x, 0) / v.length; });
fn('math.sum', (r, a, k) => win(rec(r, k, a(0, 'source')), r.i, lenOf(a(1, 'length')), w => w.reduce((s, x) => s + x, 0)));
fn('math.random', (r, a) => { const lo = num(a(0, 'min', 0)), hi = num(a(1, 'max', 1)); return lo + Math.random() * (hi - lo); });

fn('na', (r, a) => isNa(a(0, 'x')));
fn('nz', (r, a) => nz(a(0, 'source'), a(1, 'replacement', 0)));
fn('fixnan', (r, a, k) => fixnan(r, k, a(0, 'source')));
fn('int', (r, a) => { const x = num(a(0, 'x')); return isNa(x) ? NaN : Math.trunc(x); });
fn('float', (r, a) => num(a(0, 'x')));
fn('bool', (r, a) => truthy(a(0, 'x')));
fn('color', (r, a) => a(0, 'x'));
fn('string', (r, a) => str(a(0, 'x')));
fn('iff', (r, a) => truthy(a(0, 'condition')) ? a(1, 'then') : a(2, '_else'));

fn('str.tostring', (r, a) => { const v = a(0, 'value'), f = a(1, 'format'); return typeof v === 'number' ? fmtNum(v, f) : str(v); });
fn('str.format', (r, a) => {
  const f = str(a(0, 'formatString')), args = []; for (let k = 1; ; k++) { const v = a(k, 'arg' + k); if (v === undefined) break; args.push(v); }
  return cap(f.replace(/\{(\d+)(?:,\s*number,\s*([^}]*))?\}/g, (m, n, p) => { const v = args[+n]; return v === undefined ? m : typeof v === 'number' ? fmtNum(v, p?.trim()) : str(v); }));
});
fn('str.length', (r, a) => str(a(0, 'string')).length);
fn('str.contains', (r, a) => str(a(0, 'source')).includes(str(a(1, 'str'))));
fn('str.startswith', (r, a) => str(a(0, 'source')).startsWith(str(a(1, 'str'))));
fn('str.endswith', (r, a) => str(a(0, 'source')).endsWith(str(a(1, 'str'))));
fn('str.pos', (r, a) => { const p = str(a(0, 'source')).indexOf(str(a(1, 'str'))); return p < 0 ? NaN : p; });
fn('str.upper', (r, a) => str(a(0, 'source')).toUpperCase());
fn('str.lower', (r, a) => str(a(0, 'source')).toLowerCase());
fn('str.trim', (r, a) => str(a(0, 'source')).trim());
fn('str.substring', (r, a) => { const s = str(a(0, 'source')), e = a(2, 'end_pos'); return s.substring(num(a(1, 'begin_pos')), e === undefined ? undefined : num(e)); });
fn('str.replace_all', (r, a) => cap(str(a(0, 'source')).split(str(a(1, 'target'))).join(str(a(2, 'replacement')))));
fn('str.replace', (r, a) => {
  const s = str(a(0, 'source')), t = str(a(1, 'target')), rep = str(a(2, 'replacement')), occ = Math.round(num(a(3, 'occurrence', 0)));
  let at = -1; for (let k = 0; k <= occ; k++) { at = s.indexOf(t, at + 1); if (at < 0) return s; }
  return cap(s.slice(0, at) + rep + s.slice(at + t.length));
});
fn('str.tonumber', (r, a) => { const s = str(a(0, 'string')).trim(); return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s) ? +s : NaN; });
fn('str.repeat', (r, a) => cap(str(a(0, 'source')).repeat(Math.max(0, Math.min(MAX_STR, Math.round(num(a(1, 'repeat'))) || 0)))));

fn('color.new', (r, a) => { const c = a(0, 'color'); return c instanceof Col ? withT(c, a(1, 'transp', 0)) : NaN; });
fn('color.rgb', (r, a) => { const v = [a(0, 'red'), a(1, 'green'), a(2, 'blue')].map(num); if (v.some(isNa)) return NaN; const [x, y, z] = v.map(q => Math.max(0, Math.min(255, q))); return withT(new Col(x, y, z, 1), a(3, 'transp', 0)); });
for (const [k, f] of [['r', c => c.r], ['g', c => c.g], ['b', c => c.b], ['t', c => 100 * (1 - c.a)]]) fn('color.' + k, (r, a) => { const c = a(0, 'color'); return c instanceof Col ? f(c) : NaN; });
fn('color.from_gradient', (r, a) => {
  const v = num(a(0, 'value')), lo = num(a(1, 'bottom_value')), hi = num(a(2, 'top_value')), c1 = a(3, 'bottom_color'), c2 = a(4, 'top_color');
  if (!(c1 instanceof Col) || !(c2 instanceof Col) || isNa(v)) return NaN;
  const t = hi === lo ? 1 : Math.max(0, Math.min(1, (v - lo) / (hi - lo))), m = (x, y) => x + (y - x) * t;
  return new Col(Math.round(m(c1.r, c2.r)), Math.round(m(c1.g, c2.g)), Math.round(m(c1.b, c2.b)), m(c1.a, c2.a));
});

const tArg = (r, a, k = 0) => { const t = a(k, 'time'); return t === undefined ? r.B[r.i].t : num(t); };
const tParts = (r, t, tz) => tz === undefined || ET.has(tz) ? (t === r.B[r.i].t ? r.E[r.i] : parts(t)) : parts(t, String(tz));
for (const [k, f] of [['hour', e => e.h], ['minute', e => e.mi], ['second', e => e.s ?? 0], ['dayofweek', e => e.wd], ['dayofmonth', e => e.d], ['month', e => e.mo], ['year', e => e.y]]) {
  fn(k, (r, a) => { const t = tArg(r, a); return isNa(t) ? NaN : f(tParts(r, t, a(1, 'timezone'))); });
}
fn('time', (r, a) => {
  const tf = a(0, 'timeframe'), sess = a(1, 'session'), tz = a(2, 'timezone'), t = r.B[r.i].t;
  if (sess !== undefined && !isNa(sess) && !sessIn(sess, tParts(r, t, tz))) return NaN;
  if (tf !== undefined && !isNa(tf) && String(tf) !== r.period && String(tf) !== '') { // the start of the higher-timeframe bar this one is in
    const key = tfKey(r.E[r.i], tf, r.i);
    let j = r.i; while (j > 0 && tfKey(r.E[j - 1], tf, j - 1) === key) j--;
    return r.B[j].t;
  }
  return t;
});
fn('time_close', (r) => BV.get('time_close')(r, r.i));
fn('timeframe.change', (r, a) => { const tf = str(a(0, 'timeframe')), i = r.i; return i === 0 || tfKey(r.E[i], tf, i) !== tfKey(r.E[i - 1], tf, i - 1); });
fn('timeframe.in_seconds', (r, a) => {
  const t = String(a(0, 'timeframe', r.period)).toUpperCase(), m = /^(\d*)([SDWM]?)$/.exec(t); if (!m) return NaN;
  const n = +(m[1] || 1); return n * ({S: 1, D: 86400, W: 604800, M: 2629800}[m[2]] || 60);
});
fn('timestamp', (r, a) => {
  const first = a(0, 'timezone');
  if (typeof first === 'string' && a(1, 'year') === undefined) { const t = Date.parse(first); return isNaN(t) ? NaN : t; }
  const tzFirst = typeof first === 'string', o = tzFirst ? 1 : 0, v = k => num(a(o + k, ['year', 'month', 'day', 'hour', 'minute', 'second'][k], k > 2 ? 0 : NaN));
  if ([0, 1, 2].some(k => isNa(v(k)))) return NaN;
  return zoned(v(0), v(1), v(2), v(3), v(4), v(5), tzFirst ? first : 'America/New_York');
});
fn('request.security', NOOP_SEC); // handled by Runner.security, which evaluates its expression on other bars
fn('runtime.error', (r, a, k, n) => { throw new PineError(`runtime.error: ${str(a(0, 'message'))}`, n.line); });

/* outputs: one per call site, kept in source order */
const DEF_PLOT = hexCol('#2962FF');
const css = v => v instanceof Col ? v.css : null;
function colArg(a, pos, name, def) { let c = a(pos, name, def); const t = a(-1, 'transp'); if (c instanceof Col && t !== undefined) c = withT(c, t); return c; }
fn('plot', (r, a, k, n) => {
  const o = r.out(n, 'plot', () => ({title: str(a(1, 'title', 'Plot')), style: str(a(4, 'style', 'plot.style_line')), lw: Math.max(1, Math.min(4, num(a(3, 'linewidth', 1)) || 1)),
    offset: Math.round(num(a(7, 'offset', 0))) || 0, histbase: num(a(6, 'histbase', 0)) || 0, hidden: a(-1, 'display') === 'display.none', vals: [], cols: []}));
  o.vals[r.i] = num(a(0, 'series'));
  o.cols[r.i] = css(colArg(a, 2, 'color', DEF_PLOT));
  return {plot: n.id};
});
function shape(r, a, n, kind) {
  const ch = kind === 'char';
  const o = r.out(n, kind, () => ({title: str(a(1, 'title', ch ? 'Char' : 'Shape')), style: ch ? 'char' : str(a(2, 'style', 'shape.xcross')), char: ch ? str(a(2, 'char', '★')).slice(0, 2) : '',
    loc: str(a(3, 'location', 'location.abovebar')), size: str(a(-1, 'size', 'size.auto')), offset: Math.round(num(a(5, 'offset', 0))) || 0, m: []}));
  const v = a(0, 'series'), show = typeof v === 'boolean' ? v : !isNa(v) && (o.loc === 'location.absolute' || v !== 0);
  o.m[r.i] = show ? {c: css(colArg(a, 4, 'color', DEF_PLOT)), t: str(a(6, 'text', '')).replace(/\n/g, ' '), tc: css(a(7, 'textcolor', undefined)), v: num(v)} : null;
  return NaN;
}
fn('plotshape', (r, a, k, n) => shape(r, a, n, 'shape'));
fn('plotchar', (r, a, k, n) => shape(r, a, n, 'char'));
fn('hline', (r, a, k, n) => {
  r.out(n, 'hline', () => ({title: str(a(1, 'title', 'Level')), price: num(a(0, 'price')), color: css(a(2, 'color', hexCol('#787B86'))) || 'rgba(120,123,134,1)',
    style: str(a(3, 'linestyle', 'hline.style_dashed')), lw: Math.max(1, Math.min(4, num(a(4, 'linewidth', 1)) || 1)), hidden: a(-1, 'display') === 'display.none'}));
  return {hline: n.id};
});
fn('fill', (r, a, k, n) => {
  const p1 = a(0, ['plot1', 'hline1']), p2 = a(1, ['plot2', 'hline2']), ref = p => p && typeof p === 'object' && (p.plot || p.hline) ? p : null;
  if (!ref(p1) || !ref(p2)) throw new PineError('fill() needs two plots or two hlines.', n.line);
  const grad = typeof a(2, 'top_value') === 'number' && a(4, 'top_color') !== undefined;
  const o = r.out(n, 'fill', () => ({a: p1, b: p2, cols: []}));
  o.cols[r.i] = css(grad ? a(4, 'top_color') : colArg(a, 2, 'color', withT(DEF_PLOT, 80)));
  return NaN;
});
fn('bgcolor', (r, a, k, n) => { const o = r.out(n, 'bg', () => ({offset: Math.round(num(a(1, 'offset', 0))) || 0, cols: []})); o.cols[r.i] = css(colArg(a, 0, 'color', NaN)); return NaN; });
fn('barcolor', (r, a, k, n) => { const o = r.out(n, 'bar', () => ({cols: []})); o.cols[r.i] = css(colArg(a, 0, 'color', NaN)); return NaN; });
['input', 'input.int', 'input.float', 'input.price', 'input.bool', 'input.string', 'input.source', 'input.color', 'input.timeframe', 'input.session', 'input.symbol', 'input.text_area', 'input.time']
  .forEach(k => fn(k, (r, a, key, n) => r.input(n, a)));
// Functions that also work as variables (ta.tr, ta.vwap …), and Pine v4 names.
const TA_VAR = new Set(['ta.tr', 'ta.vwap', 'ta.obv']);
const ALIAS = {study: 'indicator', tostring: 'str.tostring', vwap: 'ta.vwap', tr: 'ta.tr', obv: 'ta.obv', security: 'request.security'};
for (const k of FN.keys()) { const m = /^(ta|math)\.(.+)$/.exec(k); if (m && !(m[2] in ALIAS)) ALIAS[m[2]] = k; }
const fnOf = name => FN.get(name) || (Object.hasOwn(ALIAS, name) ? FN.get(ALIAS[name]) : undefined);
const NOOP = () => NaN;

/* ---------- strategies: a broker emulator in the spirit of TradingView's ---------- */
// Orders a script places on a bar fill from the next bar: market orders at its open, limit and stop orders (and
// strategy.exit brackets) where the bar's path reaches them. The path is open → the nearer of high and low → the
// other → close. With process_orders_on_close, market orders fill at the close of the bar that placed them.
// State that a streamed price can roll back is snapshotted for the last two bars; per-bar history (h) is truncated.
const TICK = 0.01;
[['strategy.long', 'long'], ['strategy.short', 'short'], ['strategy.fixed', 'fixed'], ['strategy.cash', 'cash'], ['strategy.percent_of_equity', 'percent_of_equity'],
  ['strategy.commission.percent', 'percent'], ['strategy.commission.cash_per_contract', 'cash_per_contract'], ['strategy.commission.cash_per_order', 'cash_per_order'],
  ['strategy.direction.all', 'all'], ['strategy.direction.long', 'long'], ['strategy.direction.short', 'short'],
  ['strategy.oca.none', 'none'], ['strategy.oca.cancel', 'cancel'], ['strategy.oca.reduce', 'reduce']].forEach(([k, v]) => CONST.set(k, v));
const dirOf = v => v === 'long' || v === true ? 1 : v === 'short' || v === false ? -1 : 0;
const isMarket = o => o.kind === 'close' || o.kind === 'close_all' || ((o.kind === 'entry' || o.kind === 'order') && isNa(o.limit) && isNa(o.stop));
class Broker {
  constructor(r, c) {
    this.r = r; this.c = c;
    this.s = {open: [], closed: [], orders: [], fills: [], net: 0, gp: 0, gl: 0, peak: c.cap, dd: 0, ddPct: 0, seq: 0, maxHeld: 0,
      risk: {}, day: null, dayEq0: c.cap, dayFills: 0, lossDays: 0, halt: null, haltDay: null, log: []}; // risk: the strategy.risk.* rules in force
    this.h = {pos: [], avg: [], eq: [], op: [], net: []};
    this.snaps = new Map();
  }
  snap(i) { this.snaps.set(i, structuredClone(this.s)); for (const k of this.snaps.keys()) if (k < i - 1) this.snaps.delete(k); }
  restore(i) {
    const s = this.snaps.get(i); if (!s) return false;
    this.s = structuredClone(s);
    for (const a of Object.values(this.h)) if (a.length > i) a.length = i;
    for (const k of this.snaps.keys()) if (k > i) this.snaps.delete(k);
    return true;
  }
  pos() { return this.s.open.reduce((t, x) => t + x.dir * x.qty, 0); }
  avg() { const q = this.s.open.reduce((t, x) => t + x.qty, 0); return q ? this.s.open.reduce((t, x) => t + x.price * x.qty, 0) / q : NaN; }
  openPL(px) { return this.s.open.reduce((t, x) => t + x.dir * x.qty * (px - x.price), 0); }
  equity(px) { return this.c.cap + this.s.net + this.openPL(px); }
  defQty(px) {
    const c = this.c, q = c.qtyType === 'cash' ? c.qty / px : c.qtyType === 'percent_of_equity' ? this.equity(px) * c.qty / 100 / px : c.qty;
    return q >= 1 && c.qtyType !== 'fixed' ? Math.floor(q) : +q.toFixed(6);
  }
  fee(price, qty) { const c = this.c; return !c.comm ? 0 : c.commType === 'cash_per_contract' ? qty * c.comm : c.commType === 'cash_per_order' ? c.comm : price * qty * c.comm / 100; }
  // strategy.entry / order / close / close_all / exit, placed by the script on the current bar
  place(o, line) {
    const S = this.s, i = this.r.i, b = this.r.B[i];
    if ((o.when !== undefined && !truthy(o.when)) || this.halted(i)) return;
    o.id = str(o.id ?? '');
    o.limit = isNa(o.limit) ? NaN : num(o.limit); o.stop = isNa(o.stop) ? NaN : num(o.stop); o.tprice = isNa(o.tprice) ? NaN : num(o.tprice);
    if (o.kind === 'entry' || o.kind === 'order') {
      if (!o.dir) throw new PineError('The direction must be strategy.long or strategy.short.', line);
      o.qty = isNa(o.qty) ? this.defQty(b.c) : num(o.qty);
      if (!(o.qty > 0)) return;
    }
    o.bar = i; o.seq = ++S.seq;
    S.orders = S.orders.filter(x => !(x.kind === o.kind && x.id === o.id && (o.kind !== 'exit' || x.from === o.from)));
    S.orders.push(o);
    if (o.now) this.exec(o, b.c, i); // strategy.close(…, immediately = true)
  }
  cancel(id) { this.s.orders = this.s.orders.filter(o => id !== undefined && o.id !== str(id)); }
  // fills at the start of bar i, before the script sees it
  halted(i) { return !!this.s.halt || this.s.haltDay === this.r.E[i].date; }
  // A risk rule tripped: cancel pending orders, close the position at px, stop trading for the day or for good.
  stopTrading(i, px, scope, why) {
    const S = this.s;
    S.orders = [];
    this.flat = true;
    for (const t of [...S.open]) this.closeTrade(t, t.qty, px, i, 'Risk stop', why);
    this.flat = false;
    if (scope === 'all') S.halt = why; else S.haltDay = this.r.E[i].date;
    S.log.push({i, t: this.r.B[i].t, why, scope});
  }
  begin(i) {
    const b = this.r.B[i], S = this.s, date = this.r.E[i].date;
    if (date !== S.day) { // a new day: score the last one for max_cons_loss_days, and reset the intraday counts
      const last = i ? this.h.eq[i - 1] ?? this.c.cap : this.c.cap;
      if (S.day !== null) S.lossDays = last < S.dayEq0 ? S.lossDays + 1 : 0;
      S.day = date; S.dayEq0 = last; S.dayFills = 0;
      if (S.risk.consLoss > 0 && S.lossDays >= S.risk.consLoss && !S.halt) this.stopTrading(i, b.o, 'all', `${S.lossDays} losing days in a row`);
    }
    if (this.halted(i)) { S.orders = []; return; }
    for (const o of [...S.orders]) if (o.bar < i && isMarket(o) && S.orders.includes(o)) this.exec(o, this.slip(b.o, o), i);
    const pts = b.h - b.o <= b.o - b.l ? [b.o, b.h, b.l, b.c] : [b.o, b.l, b.h, b.c];
    for (let k = 0; k < 3; k++) this.path(pts[k], pts[k + 1], i);
  }
  end(i) {
    const b = this.r.B[i], S = this.s, h = this.h;
    if (this.c.onClose) for (const o of [...S.orders]) if (o.bar === i && isMarket(o) && S.orders.includes(o)) this.exec(o, b.c, i);
    const R = S.risk, cash = v => `$${+v.toFixed(2)}`;
    if (!this.halted(i)) { // risk rules are checked at each bar's close
      const e = this.equity(b.c), peak = Math.max(S.peak, e);
      if (R.dd && peak - e >= (R.dd.cash ? R.dd.v : R.dd.v / 100 * peak)) this.stopTrading(i, b.c, 'all', `max drawdown of ${R.dd.cash ? cash(R.dd.v) : R.dd.v + '%'} reached`);
      else if (R.dayLoss && S.dayEq0 - e >= (R.dayLoss.cash ? R.dayLoss.v : R.dayLoss.v / 100 * S.dayEq0)) this.stopTrading(i, b.c, 'day', `max intraday loss of ${R.dayLoss.cash ? cash(R.dayLoss.v) : R.dayLoss.v + '%'} reached`);
      else if (R.dayFills > 0 && S.dayFills >= R.dayFills) this.stopTrading(i, b.c, 'day', `${R.dayFills} filled orders today`);
    }
    const op = this.openPL(b.c), eq = this.c.cap + S.net + op;
    if (eq > S.peak) S.peak = eq;
    if (S.peak - eq > S.dd) { S.dd = S.peak - eq; S.ddPct = S.peak > 0 ? S.dd / S.peak * 100 : 0; }
    h.pos[i] = this.pos(); h.avg[i] = this.avg(); h.eq[i] = eq; h.op[i] = op; h.net[i] = S.net;
  }
  slip(px, o) { const d = this.sideOf(o); return this.c.slip ? px + d * this.c.slip * TICK : px; }
  sideOf(o) { // +1 buys, -1 sells
    if (o.kind === 'entry' || o.kind === 'order') return o.dir;
    const p = this.pos(); return p > 0 ? -1 : p < 0 ? 1 : 0;
  }
  // The first limit, stop or exit level the price reaches between a and z, filled; then look again from there.
  path(a, z, i) {
    const up = z >= a, a0 = a;
    for (let guard = 0; guard < 500; guard++) {
      let best = null;
      const consider = (px, o, t) => { if (px == null) return; const d = Math.abs(px - a); if (!best || d < best.d - 1e-12 || (Math.abs(d - best.d) <= 1e-12 && o.seq < best.o.seq)) best = {d, px, o, t}; };
      const hit = (side, kind, lv) => { // side +1 buy / -1 sell; kind 'limit' | 'stop'
        if (isNa(lv)) return null;
        const lo = Math.min(a, z), hi = Math.max(a, z);
        if (side > 0 && kind === 'limit') return a <= lv ? a : lo <= lv ? lv : null;
        if (side > 0) return a >= lv ? a : hi >= lv ? lv : null;
        if (kind === 'limit') return a >= lv ? a : hi >= lv ? lv : null;
        return a <= lv ? a : lo <= lv ? lv : null;
      };
      for (const o of this.s.orders) {
        if (o.bar >= i) continue;
        if (o.kind === 'entry' || o.kind === 'order') {
          if (isMarket(o)) continue;
          consider(!isNa(o.stop) ? hit(o.dir, 'stop', o.stop) : hit(o.dir, 'limit', o.limit), o, null);
        } else if (o.kind === 'exit') {
          for (const t of this.s.open) {
            if ((o.from && t.id !== o.from) || t.ex.includes(o.id)) continue;
            const tp = !isNa(o.limit) ? o.limit : o.profit > 0 ? t.price + t.dir * o.profit * TICK : NaN;
            const sl = !isNa(o.stop) ? o.stop : o.loss > 0 ? t.price - t.dir * o.loss * TICK : NaN;
            consider(hit(-t.dir, 'limit', tp), o, t);
            consider(hit(-t.dir, 'stop', sl), o, t);
            consider(hit(-t.dir, 'stop', this.trailStop(o, t, a, z)), o, t);
          }
        }
      }
      if (!best) break;
      // limits fill at their level or better; stop entries pay the slippage
      this.exec(best.o, best.o.kind !== 'exit' && !isNa(best.o.stop) ? this.slip(best.px, best.o) : best.px, i, best.t);
      a = best.px;
      if (up ? a > z : a < z) break;
    }
    this.trailMove(a0, z);
  }
  // Trailing stops (strategy.exit trail_points or trail_price, with trail_offset): off until the price reaches the
  // activation level, then trail_offset ticks behind the best price since, only ever tightening. Kept per trade and exit.
  trailOf(o, t) {
    if (!(o.toff >= 0) || (isNa(o.tprice) && !(o.tpts >= 0))) return null;
    const st = t.tr[o.id] || (t.tr[o.id] = {on: false, best: NaN});
    st.act = !isNa(o.tprice) ? o.tprice : t.price + t.dir * o.tpts * TICK;
    return st;
  }
  // The stop where it now sits, when this stretch can reach it (or null)
  trailStop(o, t, a, z) {
    const st = this.trailOf(o, t); if (!st) return null;
    const d = t.dir, better = (x, y) => d * (x - y) > 0;
    if (!st.on && !better(st.act, a)) { st.on = true; st.best = a; }
    if (st.on && better(a, st.best)) st.best = a;
    if (!st.on) return null;
    const stop = st.best - d * o.toff * TICK;
    return better(a, z) || d * (a - stop) <= 0 ? stop : null; // moving against the trade, or already through the stop (a gap)
  }
  // after a stretch moving with the trade: activate, and move the best price along
  trailMove(a, z) {
    for (const o of this.s.orders) {
      if (o.kind !== 'exit') continue;
      for (const t of this.s.open) {
        if ((o.from && t.id !== o.from) || t.ex.includes(o.id)) continue;
        const st = this.trailOf(o, t); if (!st) continue;
        const d = t.dir, far = d > 0 ? Math.max(a, z) : Math.min(a, z);
        if (!st.on && d * (far - st.act) >= 0) { st.on = true; st.best = far; }
        else if (st.on && d * (far - st.best) > 0) st.best = far;
      }
    }
  }
  exec(o, px, i, trade) {
    const S = this.s, drop = () => { S.orders = S.orders.filter(x => x !== o); };
    if (o.kind === 'entry') {
      drop();
      const p = this.pos(), allow = S.risk.allow || 'all', ok = allow === 'all' || (allow === 'long') === (o.dir > 0);
      if (p * o.dir < 0) { for (const t of [...S.open]) this.closeTrade(t, t.qty, px, i, o.id, o.comment); }
      else if (p !== 0 && S.open.filter(t => t.dir === o.dir).length >= Math.max(1, this.c.pyramiding)) return;
      if (!ok) return; // allow_entry_in: an entry the other way only closes the position
      const q = S.risk.maxPos > 0 ? Math.min(o.qty, S.risk.maxPos - Math.abs(this.pos())) : o.qty;
      if (q > 1e-9) this.openTrade(o, o.dir, q, px, i);
    } else if (o.kind === 'order') {
      drop();
      let q = o.qty;
      for (const t of [...S.open]) { if (q <= 1e-9 || t.dir === o.dir) continue; const c = Math.min(q, t.qty); this.closeTrade(t, c, px, i, o.id, o.comment); q -= c; }
      if (S.risk.maxPos > 0) q = Math.min(q, S.risk.maxPos - Math.abs(this.pos()));
      if (q > 1e-9) this.openTrade(o, o.dir, q, px, i);
    } else if (o.kind === 'close' || o.kind === 'close_all') {
      drop();
      const ts = S.open.filter(t => o.kind === 'close_all' || t.id === o.from);
      let left = !isNa(o.qty) ? num(o.qty) : Infinity;
      const pct = !isNa(o.pct) ? Math.max(0, Math.min(100, num(o.pct))) / 100 : 1;
      for (const t of ts) { const c = Math.min(left, t.qty * pct); if (c <= 1e-9) continue; this.closeTrade(t, c, px, i, o.kind === 'close_all' ? 'Close all' : 'Close ' + o.from, o.comment); left -= c; }
    } else if (o.kind === 'exit' && trade) {
      const q = !isNa(o.qty) ? Math.min(num(o.qty), trade.qty) : trade.qty * (!isNa(o.pct) ? Math.max(0, Math.min(100, num(o.pct))) / 100 : 1);
      trade.ex.push(o.id);
      this.closeTrade(trade, q, px, i, o.id, o.comment);
      if (!S.open.some(t => !o.from || t.id === o.from)) drop();
    }
  }
  openTrade(o, dir, qty, px, i) {
    const S = this.s, b = this.r.B[i];
    S.open.push({id: o.id, dir, qty, qty0: qty, price: px, bar: i, t: b.t, fee: this.fee(px, qty), comment: o.comment == null ? '' : str(o.comment), ex: [], tr: {}});
    S.fills.push({i, side: dir, price: px, qty, id: o.id, entry: true});
    S.dayFills++;
    S.maxHeld = Math.max(S.maxHeld, Math.abs(this.pos()));
  }
  closeTrade(t, qty, px, i, exitId, comment) {
    const S = this.s, part = qty / t.qty, fin = t.fee * part, fout = this.fee(px, qty), b = this.r.B[i];
    const profit = t.dir * qty * (px - t.price) - fin - fout;
    S.closed.push({id: t.id, exit: exitId, dir: t.dir, qty, entry: t.price, exitPrice: px, bar: t.bar, exitBar: i, t: t.t, exitT: b.t, profit, fee: fin + fout,
      pct: t.price ? t.dir * (px - t.price) / t.price * 100 : 0, comment: t.comment, exitComment: comment == null ? '' : str(comment)});
    S.net += profit; if (profit > 0) S.gp += profit; else S.gl += profit;
    S.fills.push({i, side: -t.dir, price: px, qty, id: exitId, from: t.id, profit});
    if (!this.flat) S.dayFills++; // a risk rule's own closing fills don't count
    t.fee -= t.fee * part; t.qty -= qty;
    if (t.qty <= 1e-9) S.open = S.open.filter(x => x !== t);
  }
  report() {
    const S = this.s, C = S.closed, n = C.length, win = C.filter(t => t.profit > 0), loss = C.filter(t => t.profit < 0), last = this.h.eq.length - 1;
    const sum = a => a.reduce((s, t) => s + t.profit, 0), side = d => { const x = C.filter(t => t.dir === d); return {n: x.length, net: sum(x), win: x.filter(t => t.profit > 0).length}; };
    const B = this.r.B, b0 = B[0], b1 = B[B.length - 1];
    return {cfg: this.c, closed: C, open: S.open, fills: S.fills, eq: this.h.eq, risk: S.log, m: {
      net: S.net, netPct: S.net / this.c.cap * 100, gp: S.gp, gl: S.gl, pf: S.gl ? S.gp / -S.gl : S.gp ? Infinity : NaN, trades: n, wins: win.length, losses: loss.length,
      winPct: n ? win.length / n * 100 : NaN, avg: n ? S.net / n : NaN, avgWin: win.length ? sum(win) / win.length : NaN, avgLoss: loss.length ? sum(loss) / loss.length : NaN,
      best: n ? Math.max(...C.map(t => t.profit)) : NaN, worst: n ? Math.min(...C.map(t => t.profit)) : NaN, dd: S.dd, ddPct: S.ddPct,
      bars: n ? C.reduce((s, t) => s + t.exitBar - t.bar, 0) / n : NaN, open: last >= 0 ? this.h.op[last] : 0, equity: last >= 0 ? this.h.eq[last] : this.c.cap,
      fees: C.reduce((s, t) => s + t.fee, 0), maxHeld: S.maxHeld, long: side(1), short: side(-1), hold: b0 && b1 ? (b1.c - b0.o) / b0.o * 100 : NaN}};
  }
}
const sfn = (name, f) => fn('strategy.' + name, (r, a, k, n) => { if (!r.bk) return NaN; return f(r.bk, a, n); });
sfn('entry', (B, a, n) => { B.place({kind: 'entry', id: a(0, 'id'), dir: dirOf(a(1, 'direction')), qty: a(2, 'qty'), limit: a(3, 'limit'), stop: a(4, 'stop'), comment: a(7, 'comment'), when: a(-1, 'when')}, n.line); return NaN; });
sfn('order', (B, a, n) => { B.place({kind: 'order', id: a(0, 'id'), dir: dirOf(a(1, 'direction')), qty: a(2, 'qty'), limit: a(3, 'limit'), stop: a(4, 'stop'), comment: a(7, 'comment'), when: a(-1, 'when')}, n.line); return NaN; });
sfn('close', (B, a, n) => { const id = str(a(0, 'id')); B.place({kind: 'close', id: 'close:' + id, from: id, comment: a(1, 'comment'), qty: a(2, 'qty'), pct: a(3, 'qty_percent'), now: a(5, 'immediately') === true, when: a(-1, 'when')}, n.line); return NaN; });
sfn('close_all', (B, a, n) => { B.place({kind: 'close_all', id: 'close all', comment: a(0, 'comment'), now: a(2, 'immediately') === true, when: a(-1, 'when')}, n.line); return NaN; });
sfn('exit', (B, a, n) => {
  B.place({kind: 'exit', id: a(0, 'id'), from: str(a(1, 'from_entry', '')), qty: a(2, 'qty'), pct: a(3, 'qty_percent'), profit: num(a(4, 'profit')), limit: a(5, 'limit'), loss: num(a(6, 'loss')), stop: a(7, 'stop'),
    tprice: a(8, 'trail_price'), tpts: num(a(9, 'trail_points')), toff: num(a(10, 'trail_offset')), comment: a(12, 'comment'), when: a(-1, 'when')}, n.line);
  return NaN;
});
sfn('cancel', (B, a) => { B.cancel(a(0, 'id')); return NaN; });
sfn('cancel_all', B => { B.s.orders = []; return NaN; });
// strategy.risk.*: each call sets its rule (scripts usually call them on every bar)
const riskFn = (name, f) => sfn('risk.' + name, (B, a) => { f(B.s.risk, a); return NaN; });
const riskLim = (a, t) => { const v = num(a(0, 'value')); return v > 0 ? {v, cash: t === 'cash'} : undefined; };
riskFn('allow_entry_in', (R, a) => { const v = a(0, 'value'); R.allow = v === 'long' || v === 'short' ? v : 'all'; });
riskFn('max_position_size', (R, a) => { const v = num(a(0, 'contracts')); R.maxPos = v > 0 ? v : undefined; });
riskFn('max_drawdown', (R, a) => { R.dd = riskLim(a, a(1, 'type')); });
riskFn('max_intraday_loss', (R, a) => { R.dayLoss = riskLim(a, a(1, 'type')); });
riskFn('max_intraday_filled_orders', (R, a) => { const v = Math.round(num(a(0, 'count'))); R.dayFills = v > 0 ? v : undefined; });
riskFn('max_cons_loss_days', (R, a) => { const v = Math.round(num(a(0, 'count'))); R.consLoss = v > 0 ? v : undefined; });
const sv = (name, live, hist) => bv('strategy.' + name, (r, j) => { const B = r.bk; if (!B) return name === 'initial_capital' ? 0 : name === 'position_entry_name' ? '' : 0; return j === r.i || !hist ? live(B, r) : (B.h[hist][j] ?? NaN); });
const curPx = r => r.B[r.i].c;
sv('position_size', B => B.pos(), 'pos'); sv('position_avg_price', B => B.avg(), 'avg'); sv('equity', (B, r) => B.equity(curPx(r)), 'eq');
sv('openprofit', (B, r) => B.openPL(curPx(r)), 'op'); sv('netprofit', B => B.s.net, 'net'); sv('grossprofit', B => B.s.gp); sv('grossloss', B => -B.s.gl);
sv('closedtrades', B => B.s.closed.length); sv('opentrades', B => B.s.open.length); sv('wintrades', B => B.s.closed.filter(t => t.profit > 0).length);
sv('losstrades', B => B.s.closed.filter(t => t.profit < 0).length); sv('eventrades', B => B.s.closed.filter(t => t.profit === 0).length);
sv('initial_capital', B => B.c.cap); sv('max_drawdown', B => B.s.dd); sv('position_entry_name', B => B.s.open[0]?.id ?? ''); sv('max_contracts_held_all', B => B.s.maxHeld);
const tradeFn = (list, name, f) => fn(`strategy.${list}.${name}`, (r, a) => { const B = r.bk, t = B && B.s[list === 'closedtrades' ? 'closed' : 'open'][Math.round(num(a(0, 'trade_num')))]; return t ? f(t, r) : NaN; });
for (const [k, f] of [['profit', t => t.profit], ['entry_price', t => t.entry], ['exit_price', t => t.exitPrice], ['entry_bar_index', t => t.bar], ['exit_bar_index', t => t.exitBar],
  ['size', t => t.dir * t.qty], ['entry_id', t => t.id], ['exit_id', t => t.exit], ['entry_time', t => t.t], ['exit_time', t => t.exitT], ['commission', t => t.fee],
  ['entry_comment', t => t.comment], ['exit_comment', t => t.exitComment]]) tradeFn('closedtrades', k, f);
for (const [k, f] of [['profit', (t, r) => t.dir * t.qty * (curPx(r) - t.price)], ['entry_price', t => t.price], ['entry_bar_index', t => t.bar], ['size', t => t.dir * t.qty],
  ['entry_id', t => t.id], ['entry_time', t => t.t], ['entry_comment', t => t.comment]]) tradeFn('opentrades', k, f);

/* ---------- compile: parse, check what the script uses, collect indicator() and its inputs ---------- */
const NOCONST = Symbol('noconst');
function constOf(n) {
  if (!n) return undefined;
  switch (n.k) {
    case 'num': case 'str': case 'bool': return n.v;
    case 'col': return n.v;
    case 'un': { const v = constOf(n.e); return n.op === '-' && typeof v === 'number' ? -v : n.op === '+' ? v : NOCONST; }
    case 'tuple': { const v = n.items.map(constOf); return v.includes(NOCONST) ? NOCONST : v; }
    case 'id': return n.name === 'na' ? NaN : CONST.has(n.name) ? CONST.get(n.name) : CONST_NS.test(n.name) || SOURCES.includes(n.name) ? n.name : NOCONST;
    case 'call': if (n.fn === 'color.new') { const c = constOf(n.args[0]), t = constOf(n.args[1] ?? n.named.transp); return c instanceof Col && typeof t === 'number' ? withT(c, t) : NOCONST; } return NOCONST;
  }
  return NOCONST;
}
function walk(x, f) {
  if (Array.isArray(x)) { for (const y of x) walk(y, f); return; }
  if (!x || typeof x !== 'object' || x instanceof Col) return;
  if (x.k) f(x);
  for (const k in x) if (k !== 'v') walk(x[k], f);
}
const IN_TYPE = {input: null, 'input.int': 'int', 'input.float': 'float', 'input.price': 'float', 'input.bool': 'bool', 'input.string': 'string', 'input.source': 'source', 'input.color': 'color',
  'input.timeframe': 'timeframe', 'input.session': 'session', 'input.symbol': 'symbol', 'input.text_area': 'text', 'input.time': 'time'};
const V4_TYPE = {'input.integer': 'int', 'input.float': 'float', 'input.bool': 'bool', 'input.string': 'string', 'input.source': 'source', 'input.resolution': 'timeframe', 'input.session': 'session', 'input.color': 'color', 'input.symbol': 'symbol'};
function inputMeta(n, varName, used) {
  const arg = (pos, name) => pos >= 0 && pos < n.args.length ? n.args[pos] : n.named[name];
  const c = (pos, name) => { const x = arg(pos, name); return x === undefined ? undefined : constOf(x); };
  let def = c(0, 'defval'), type = IN_TYPE[n.fn];
  if (!type) { // input(defval, title, type=…)
    const t = arg(2, 'type');
    type = t && t.k === 'id' && V4_TYPE[t.name] ? V4_TYPE[t.name]
      : typeof def === 'boolean' ? 'bool' : typeof def === 'string' ? (SOURCES.includes(def) && arg(0, 'defval').k === 'id' ? 'source' : 'string') : def instanceof Col ? 'color'
      : typeof def === 'number' ? (Number.isInteger(def) && arg(0, 'defval').k === 'num' && !/\./.test(String(arg(0, 'defval').v)) ? 'int' : 'float') : 'float';
  }
  const title = c(1, 'title'), opts = arg(2, 'options')?.k === 'tuple' ? c(2, 'options') : c(-1, 'options');
  let key = typeof title === 'string' && title.trim() ? title.trim() : varName || `Input ${used.size + 1}`;
  for (let k = 2; used.has(key); k++) key = `${typeof title === 'string' && title.trim() ? title.trim() : varName || 'Input'} (${k})`;
  used.add(key);
  const numOr = v => typeof v === 'number' && v === v ? v : null;
  const m = {key, type, line: n.line, title: typeof title === 'string' ? title : key, dynamic: def === NOCONST || def === undefined,
    min: numOr(c(-1, 'minval') ?? (type === 'int' || type === 'float' ? (arg(2, 'minval')?.k !== 'tuple' ? c(2, 'minval') : undefined) : undefined)),
    max: numOr(c(-1, 'maxval') ?? (type === 'int' || type === 'float' ? (arg(2, 'options')?.k !== 'tuple' ? c(3, 'maxval') : undefined) : undefined)),
    step: numOr(c(-1, 'step') ?? (type === 'int' || type === 'float' ? (arg(2, 'options')?.k !== 'tuple' ? c(4, 'step') : undefined) : undefined)),
    options: Array.isArray(opts) ? opts.filter(o => typeof o === 'string' || typeof o === 'number') : null,
    group: typeof c(-1, 'group') === 'string' ? c(-1, 'group') : '', tooltip: typeof c(-1, 'tooltip') === 'string' ? c(-1, 'tooltip') : ''};
  if (type === 'string' && !m.options && arg(2, 'options')?.k === 'tuple') m.options = c(2, 'options');
  m.def = m.dynamic ? null : type === 'color' ? (def instanceof Col ? def.hex : '#2962ff') : type === 'source' ? (SOURCES.includes(def) ? def : 'close') : def;
  return m;
}
function compile(src) {
  const res = {ok: false, errors: [], warnings: [], meta: {title: 'Script', short: '', overlay: false, version: null}, inputs: [], prog: null};
  const bad = e => { res.errors.push({line: e.line || null, msg: e.msg || e.message}); return res; };
  if (typeof src !== 'string' || !src.trim()) return bad({msg: 'The script is empty.'});
  if (src.length > 200000) return bad({msg: 'The script is over 200,000 characters.'});
  let L, body;
  try { L = logicalLines(src); } catch (e) { return bad(e); }
  res.meta.version = L.version;
  const fatal = prescan(L.lines);
  if (fatal.length) { res.errors = fatal; return res; }
  try { body = new Parser(L.lines).block(0); } catch (e) { return bad(e); }
  const fns = new Map(), inputs = new Map(), used = new Set(), skipped = new Map(), unknown = new Map(), names = new Map();
  for (const s of body) if (s.k === 'fn') { if (fns.has(s.name)) return bad({line: s.line, msg: `The function ${s.name}() is declared twice.`}); fns.set(s.name, s); }
  walk(body, n => { if ((n.k === 'decl') && n.e.k === 'call') names.set(n.e.id, n.name); });
  let ind = null, stratAt = 0;
  walk(body, n => {
    if (n.k !== 'call') return;
    if (n.fn === 'indicator' || n.fn === 'study' || n.fn === 'strategy') { if (!ind) ind = n; n.impl = NOOP; return; }
    if (/^strategy\./.test(n.fn) && !stratAt) stratAt = n.line;
    if (fns.has(n.fn)) return;
    if (Object.hasOwn(IN_TYPE, n.fn)) inputs.set(n.id, inputMeta(n, names.get(n.id), used));
    const f = fnOf(n.fn);
    if (f) { n.impl = f; return; }
    const sk = skipKind(n.fn);
    if (sk) { n.impl = NOOP; if (!skipped.has(sk)) skipped.set(sk, n.line); return; }
    if (!unknown.has(n.fn)) unknown.set(n.fn, n.line);
  });
  if (unknown.size) { for (const [f, line] of unknown) res.errors.push({line, msg: `${f}() isn't a function StrikeLab knows.`}); return res; }
  if (!ind) return bad({msg: 'Start the script with indicator("Name", overlay=true) (or overlay=false for its own pane), or strategy("Name", overlay=true) for a backtest.'});
  if (stratAt && ind.fn !== 'strategy') return bad({line: stratAt, msg: 'strategy.* calls only work in a script that starts with strategy(…), not indicator(…).'});
  const ia = (pos, name) => { const x = pos < ind.args.length ? ind.args[pos] : ind.named[name]; return x === undefined ? undefined : constOf(x); };
  const title = ia(0, 'title'), short = ia(1, 'shorttitle'), ov = ia(2, 'overlay');
  Object.assign(res.meta, {title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : 'Script', short: typeof short === 'string' ? short.slice(0, 40) : '', overlay: ov === true});
  if (ind.fn === 'strategy') { // strategy(…) properties; the chart can override them
    const v = k => { const x = ind.named[k]; return x === undefined ? undefined : constOf(x); }, nb = (k, d) => typeof v(k) === 'number' && Number.isFinite(v(k)) ? v(k) : d;
    res.meta.strategy = {cap: nb('initial_capital', 1e6), qtyType: ['fixed', 'cash', 'percent_of_equity'].includes(v('default_qty_type')) ? v('default_qty_type') : 'fixed', qty: nb('default_qty_value', 1),
      pyramiding: Math.max(0, Math.round(nb('pyramiding', 0))), commType: ['percent', 'cash_per_contract', 'cash_per_order'].includes(v('commission_type')) ? v('commission_type') : 'percent',
      comm: nb('commission_value', 0), slip: Math.max(0, nb('slippage', 0)), onClose: v('process_orders_on_close') === true, dirAllowed: 'all'};
  }
  res.warnings = [...skipped].map(([k, line]) => `Skipped ${SKIP[k]} (line ${line}): StrikeLab doesn't support them yet.`);
  res.inputs = [...inputs.values()];
  res.prog = {body, fns, inputs};
  res.ok = true;
  return res;
}

/* ---------- runner ---------- */
const BRK = {brk: 1}, CNT = {cnt: 1};
class Scope { constructor(p) { this.p = p; this.v = new Map(); } }
const PERIOD = {'1m': ['1', 1], '5m': ['5', 5], '15m': ['15', 15], '30m': ['30', 30], '1h': ['60', 60], '4h': ['240', 240], D: ['D', 0], W: ['W', 0], M: ['M', 0]};
class Runner {
  // opts: {inputs: {key: value}, tf: '5m', sym: 'SPX', live: bool}
  constructor(comp, opts = {}) {
    if (!comp?.ok) throw new Error('Compile the script first.');
    this.prog = comp.prog; this.comp = comp; this.inputs = opts.inputs || {}; this.sym = String(opts.sym || 'SPX');
    const P = opts.period ? [opts.period, tfMin(opts.period) < 1440 ? tfMin(opts.period) : 0] : PERIOD[opts.tf] || ['5', 5];
    this.period = P[0]; this.mins = P[1]; this.mult = P[1] || 1; this.step = (P[1] || 1440) * 6e4; this.tfm = tfMin(this.period);
    this.secTf = opts.secTf; // set on the extra runs that serve request.security for a higher timeframe
    this.props = opts.props || {}; // strategy properties set on the chart, over the script's own
    this.B = []; this.E = []; this.n = 0; this.reset();
  }
  reset() { this.st = new Map(); this.vars = new Map(); this.outs = new Map(); this.subs = new Map(); this.err = null; this.n = 0; }
  // Runs the bars that are new or changed since the last update. incremental: the caller's bar list only grew or
  // changed its last bar (a streamed price); otherwise every bar runs again.
  update(bars, {incremental = false, live = false} = {}) {
    const n = bars.length;
    this.live = live;
    let from = 0;
    if (incremental && !this.err && this.n && n >= this.n && n <= this.n + 1 && bars[0].t === this.t0 && bars[this.n - 1].t === this.tLast) from = this.n - 1;
    if (from && this.bk && !this.bk.snaps.has(from)) from = 0;
    this.B = bars;
    if (from === 0) {
      this.reset(); this.E = []; this.noVol = !bars.some(b => b.v > 0);
      const cfg = this.comp.meta.strategy;
      this.bk = cfg && this.secTf === undefined ? new Broker(this, {...cfg, ...this.props}) : null;
    } else { this.rollback(from); if (this.bk) this.bk.restore(from); }
    for (let j = from; j < n; j++) { const e = bars[j].e; this.E[j] = e && e.date ? Object.assign(e.y ? e : etx(e), {}) : parts(bars[j].t); }
    this.E.length = n;
    if (from) for (const [tf, s] of this.subs) this.subRun(s, tf, true);
    this.ops = 0;
    for (let i = from; i < n && !this.err; i++) {
      try {
        if (this.bk) { if (i >= n - 2) this.bk.snap(i); this.i = i; this.bk.begin(i); }
        this.bar(i);
        if (this.bk) this.bk.end(i);
      } catch (e) {
        if (!(e instanceof PineError)) e = new PineError(e instanceof RangeError ? 'The script nests too deeply.' : `Internal error: ${e.message}`);
        this.err = {msg: e.msg, line: e.line, bar: i};
      }
    }
    this.n = n; this.t0 = bars[0]?.t; this.tLast = bars[n - 1]?.t;
    return this.result();
  }
  rollback(i) { // forget bar i onwards, so it runs again from the state the bar before left
    const cut = o => { for (const k in o) { const a = o[k]; if (Array.isArray(a) && a.length > i) a.length = i; } };
    for (const s of this.st.values()) cut(s);
    for (const v of this.vars.values()) { if (v.s.length > i) v.s.length = i; if (v.init >= i) v.init = undefined; }
    for (const o of this.outs.values()) cut(o);
  }
  // request.security for a higher timeframe of the same symbol: the whole script runs again on bars built from the
  // chart's (bk maps each chart bar to its higher-timeframe bar), and records the expression's value there.
  subRun(s, tf, incremental) {
    const agg = [], bk = [];
    let key = null;
    this.B.forEach((b, j) => {
      const k = tfKey(this.E[j], tf, j);
      if (k !== key || !agg.length) { key = k; agg.push({t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, e: this.E[j]}); }
      else { const a = agg[agg.length - 1]; a.h = Math.max(a.h, b.h); a.l = Math.min(a.l, b.l); a.c = b.c; a.v += b.v; }
      bk.push(agg.length - 1);
    });
    s.bk = bk;
    s.r.update(agg, {incremental, live: this.live});
  }
  security(n, sc, ctx) {
    const as = n.args, arg = (i, name) => i < as.length ? as[i] : n.named[name], ex = arg(2, 'expression');
    if (!ex || !arg(0, 'symbol')) throw new PineError('request.security needs a symbol, a timeframe and an expression.', n.line);
    const na = () => ex.k === 'tuple' ? ex.items.map(() => NaN) : NaN;
    const sym = str(this.ev(arg(0, 'symbol'), sc, ctx)), tfArg = arg(1, 'timeframe');
    if (sym.split(':').pop().toUpperCase() !== this.sym.toUpperCase()) throw new PineError(`request.security can only read the chart's own symbol (${this.sym}) for now, not ${sym}.`, n.line);
    const tf = normTf(tfArg ? this.ev(tfArg, sc, ctx) : '', this.period), m = tfMin(tf);
    if (!(m > 0)) throw new PineError(`"${tf}" isn't a timeframe.`, n.line);
    const flag = (i, name, on) => { const x = arg(i, name); return x ? this.ev(x, sc, ctx) === on : false; };
    const gaps = flag(3, 'gaps', 'barmerge.gaps_on'), ahead = flag(4, 'lookahead', 'barmerge.lookahead_on'), key = 'sec' + ctx + '/' + n.id;
    if (this.secTf !== undefined) { // inside a higher-timeframe run: its own timeframe is recorded; others aren't needed
      if (tf !== this.secTf && m > this.tfm) return na();
      const v = this.ev(ex, sc, ctx);
      if (tf === this.secTf) A(S(this, key), 'v')[this.i] = v;
      return v;
    }
    if (m <= this.tfm) return this.ev(ex, sc, ctx); // the chart's timeframe, or a lower one, which the chart's bars stand in for
    let s = this.subs.get(tf);
    if (!s) { s = {r: new Runner(this.comp, {inputs: this.inputs, sym: this.sym, period: tf, secTf: tf}), bk: []}; this.subs.set(tf, s); this.subRun(s, tf, false); }
    if (s.r.err) throw new PineError(`On the ${tf} timeframe: ${s.r.err.msg}`, s.r.err.line);
    // lookahead off: a bar sees the last finished higher-timeframe bar, or the one it finishes (and, live, the forming one)
    const i = this.i, k = s.bk[i], done = i === this.B.length - 1 || s.bk[i + 1] !== k;
    if (gaps && !done) return na();
    const j = ahead || done ? k : k - 1, v = j >= 0 ? s.r.st.get(key)?.v?.[j] : undefined;
    return v === undefined ? na() : v;
  }
  bar(i) {
    this.i = i; this.depth = 0;
    this.g = new Scope(null);
    this.block(this.prog.body, this.g, '');
  }
  out(n, kind, make) { let o = this.outs.get(n.id); if (!o) this.outs.set(n.id, o = Object.assign({id: n.id, kind, line: n.line}, make())); return o; }
  result() {
    const o = [...this.outs.values()].sort((a, b) => a.id - b.id), of = (...k) => o.filter(x => k.includes(x.kind));
    return {error: this.err, title: this.comp.meta.title, overlay: this.comp.meta.overlay, plots: of('plot'), shapes: of('shape', 'char'), hlines: of('hline'), fills: of('fill'), bgs: of('bg'), bars: of('bar'), n: this.n, strategy: this.bk ? this.bk.report() : null};
  }
  input(n, a) {
    const m = this.prog.inputs.get(n.id), v = this.inputs[m.key], i = this.i;
    let x = v;
    switch (m.type) {
      case 'int': case 'float': {
        x = typeof v === 'number' && Number.isFinite(v) ? v : m.dynamic ? num(a(0, 'defval')) : m.def;
        if (m.min != null) x = Math.max(m.min, x);
        if (m.max != null) x = Math.min(m.max, x);
        if (m.type === 'int') x = Math.round(x);
        if (m.options && !m.options.includes(x)) x = m.def;
        return x;
      }
      case 'bool': return typeof v === 'boolean' ? v : m.dynamic ? truthy(a(0, 'defval')) : m.def;
      case 'source': { const s = SOURCES.includes(v) ? v : m.def || 'close'; return BV.get(s)(this, i); }
      case 'color': return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? hexCol(v) : m.dynamic ? a(0, 'defval') : hexCol(m.def);
      case 'time': return m.dynamic ? num(a(0, 'defval')) : m.def;
      default: {
        if (typeof v === 'string' && v.length <= 500 && (!m.options || m.options.includes(v))) return v;
        return m.dynamic ? a(0, 'defval') : m.def;
      }
    }
  }
  tick(n) {
    if (++this.ops > BUDGET) throw new PineError('The script took too long to run. Loops that run many times on every bar are the usual cause.', n.line);
  }
  read(v, j) {
    if (j < 0) return NaN;
    const x = v.s[j];
    if (x !== undefined) return x;
    if (v.init !== undefined && j >= v.init) { const y = before(v.s, j); return y === undefined ? NaN : y; }
    return NaN;
  }
  find(sc, name) { for (let s = sc; s; s = s.p) { const v = s.v.get(name); if (v) return v; } return null; }
  bind(sc, name, key) { let v = this.vars.get(key); if (!v) this.vars.set(key, v = {s: [], init: undefined}); sc.v.set(name, v); return v; }
  block(stmts, sc, ctx) {
    let last = NaN;
    for (const s of stmts) { last = this.exec(s, sc, ctx); if (last === BRK || last === CNT) return last; }
    return last;
  }
  exec(s, sc, ctx) {
    this.tick(s);
    const i = this.i;
    switch (s.k) {
      case 'decl': {
        const v = this.bind(sc, s.name, ctx + '#' + s.id);
        if (s.mode) {
          if (v.init === undefined) { v.s[i] = this.ev(s.e, sc, ctx); v.init = i; }
          else if (v.s[i] === undefined) { const p = before(v.s, i); v.s[i] = p === undefined ? NaN : p; }
          return v.s[i];
        }
        return v.s[i] = this.ev(s.e, sc, ctx);
      }
      case 'tdecl': {
        const t = this.ev(s.e, sc, ctx);
        if (!Array.isArray(t)) throw new PineError('The right side of [a, b] = … must return several values (a tuple).', s.line);
        s.names.forEach((nm, k) => { if (nm !== '_') this.bind(sc, nm, ctx + '#' + s.id + ':' + k).s[i] = t[k] === undefined ? NaN : t[k]; });
        return NaN;
      }
      case 'assign': {
        const v = this.find(sc, s.name);
        if (!v) throw new PineError(`${s.name} isn't declared yet. Declare it with = before changing it with ${s.op}.`, s.line);
        const x = this.ev(s.e, sc, ctx);
        if (v.s[i] === undefined) { const p = before(v.s, i); v.s[i] = p === undefined ? NaN : p; }
        return v.s[i] = s.op === ':=' ? x : arith(s.op[0], v.s[i], x);
      }
      case 'expr': return this.ev(s.e, sc, ctx);
      case 'if': case 'switch': return this.ev(s, sc, ctx);
      case 'fn': return NaN;
      case 'break': return BRK;
      case 'continue': return CNT;
      case 'for': {
        let a = num(this.ev(s.from, sc, ctx)), b = num(this.ev(s.to, sc, ctx));
        if (isNa(a) || isNa(b)) return NaN;
        const step = s.by ? Math.abs(num(this.ev(s.by, sc, ctx))) : 1, dir = b >= a ? 1 : -1;
        if (!(step > 0)) throw new PineError('A for loop\'s step must be more than 0.', s.line);
        let last = NaN;
        for (let x = a, k = 0; dir > 0 ? x <= b : x >= b; x += dir * step, k++) {
          if (k >= MAX_LOOP) throw new PineError(`This loop ran more than ${MAX_LOOP.toLocaleString('en-US')} times on one bar.`, s.line);
          const sc2 = new Scope(sc); this.bind(sc2, s.v, ctx + '#' + s.id).s[i] = x;
          const r = this.block(s.body, sc2, ctx);
          if (r === BRK) break;
          if (r !== CNT) last = r;
        }
        return last;
      }
      case 'while': {
        let last = NaN;
        for (let k = 0; truthy(this.ev(s.c, sc, ctx)); k++) {
          if (k >= MAX_LOOP) throw new PineError(`This loop ran more than ${MAX_LOOP.toLocaleString('en-US')} times on one bar.`, s.line);
          const r = this.block(s.body, new Scope(sc), ctx);
          if (r === BRK) break;
          if (r !== CNT) last = r;
        }
        return last;
      }
    }
    throw new PineError('Unexpected statement.', s.line);
  }
  ev(n, sc, ctx) {
    this.tick(n);
    switch (n.k) {
      case 'num': case 'str': case 'bool': case 'col': return n.v;
      case 'id': {
        const v = this.find(sc, n.name);
        if (v) return this.read(v, this.i);
        return this.global(n, this.i, ctx);
      }
      case 'hist': {
        const off = Math.round(num(this.ev(n.n, sc, ctx)));
        if (!(off >= 0)) throw new PineError('A history reference like x[1] needs an offset of 0 or more.', n.line);
        const j = this.i - off, e = n.e;
        if (e.k === 'id') {
          const v = this.find(sc, e.name);
          if (v) return this.read(v, j);
          const name = Object.hasOwn(ALIAS, e.name) && !BV.has(e.name) && !TA_VAR.has(e.name) ? ALIAS[e.name] : e.name;
          if (BV.has(name)) return j < 0 ? NaN : BV.get(name)(this, j);
        }
        const h = A(S(this, ctx + '/h' + n.id), 'h'); h[this.i] = this.ev(e, sc, ctx);
        return j < 0 ? NaN : (h[j] === undefined ? NaN : h[j]);
      }
      case 'un': {
        const v = this.ev(n.e, sc, ctx);
        return n.op === 'not' ? !truthy(v) : n.op === '-' ? -num(v) : num(v);
      }
      case 'bin': {
        if (n.op === 'and') return truthy(this.ev(n.a, sc, ctx)) && truthy(this.ev(n.b, sc, ctx));
        if (n.op === 'or') return truthy(this.ev(n.a, sc, ctx)) || truthy(this.ev(n.b, sc, ctx));
        const a = this.ev(n.a, sc, ctx), b = this.ev(n.b, sc, ctx);
        switch (n.op) {
          case '==': return eq(a, b);
          case '!=': return !isNa(a) && !isNa(b) && !eq(a, b);
          case '<': return !isNa(a) && !isNa(b) && a < b;
          case '>': return !isNa(a) && !isNa(b) && a > b;
          case '<=': return !isNa(a) && !isNa(b) && a <= b;
          case '>=': return !isNa(a) && !isNa(b) && a >= b;
        }
        return arith(n.op, a, b);
      }
      case 'tern': return truthy(this.ev(n.c, sc, ctx)) ? this.ev(n.a, sc, ctx) : this.ev(n.b, sc, ctx);
      case 'tuple': return n.items.map(x => this.ev(x, sc, ctx));
      case 'if': {
        for (const c of n.conds) if (truthy(this.ev(c.c, sc, ctx))) return this.block(c.body, new Scope(sc), ctx);
        return n.els ? this.block(n.els, new Scope(sc), ctx) : NaN;
      }
      case 'switch': {
        const subj = n.subj ? this.ev(n.subj, sc, ctx) : undefined;
        for (const c of n.cases) {
          if (c.c === null || (n.subj ? eq(subj, this.ev(c.c, sc, ctx)) : truthy(this.ev(c.c, sc, ctx)))) return this.block(c.body, new Scope(sc), ctx);
        }
        return NaN;
      }
      case 'call': return this.call(n, sc, ctx);
    }
    throw new PineError('Unexpected expression.', n.line);
  }
  global(n, j, ctx) {
    const name = n.name;
    if (name === 'na') return NaN;
    const ta = TA_VAR.has(name) ? name : Object.hasOwn(ALIAS, name) && TA_VAR.has(ALIAS[name]) ? ALIAS[name] : null;
    if (ta) return FN.get(ta)(this, (p, k, d) => d, ctx + '/v' + n.id, n);
    if (BV.has(name)) return BV.get(name)(this, j);
    if (CONST.has(name)) return CONST.get(name);
    if (CONST_NS.test(name)) return name;
    throw new PineError(`${name} isn't defined.`, n.line);
  }
  call(n, sc, ctx) {
    const u = this.prog.fns.get(n.fn);
    if (u) return this.callUser(u, n, sc, ctx);
    if (n.impl === NOOP_SEC) return this.security(n, sc, ctx);
    const args = n.args.map(x => this.ev(x, sc, ctx));
    let nv = null;
    if (n.nk.length) { nv = Object.create(null); for (const k of n.nk) nv[k] = this.ev(n.named[k], sc, ctx); }
    const a = (pos, name, d) => {
      if (pos >= 0 && pos < args.length) return args[pos];
      if (nv) for (const k of Array.isArray(name) ? name : [name]) if (k in nv) return nv[k];
      return d;
    };
    return n.impl(this, a, ctx + '/' + n.id, n);
  }
  callUser(f, n, sc, ctx) {
    if (++this.depth > 40) throw new PineError(`${f.name}() calls itself or nests too deeply. Pine functions can't be recursive.`, n.line);
    try {
      if (n.args.length > f.params.length) throw new PineError(`${f.name}() takes ${f.params.length} argument${f.params.length === 1 ? '' : 's'}.`, n.line);
      const c2 = ctx + '/' + n.id, fs = new Scope(this.g), vals = [];
      f.params.forEach((p, k) => {
        const x = k < n.args.length ? n.args[k] : Object.hasOwn(n.named, p.name) ? n.named[p.name] : null;
        if (x) vals.push(this.ev(x, sc, ctx));
        else if (p.def) vals.push(this.ev(p.def, this.g, c2));
        else throw new PineError(`${f.name}() is missing its ${p.name} argument.`, n.line);
      });
      f.params.forEach((p, k) => { this.bind(fs, p.name, c2 + '#p' + k).s[this.i] = vals[k]; });
      const r = this.block(f.body, fs, c2);
      if (r === BRK || r === CNT) throw new PineError('break and continue only work inside a loop.', n.line);
      return r;
    } finally { this.depth--; }
  }
}
function etx(e) { // complete a bar's New York info (date, minute, weekday) with the fields the time functions use
  const [y, mo, d] = e.date.split('-').map(Number);
  return {date: e.date, min: e.min, y, mo, d, h: Math.floor(e.min / 60), mi: e.min % 60, s: 0, wd: WD[e.wd] || new Date(Date.UTC(y, mo - 1, d)).getUTCDay() + 1};
}
function eq(a, b) {
  if (isNa(a) || isNa(b)) return false;
  if (a instanceof Col && b instanceof Col) return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
  return a === b || (typeof a !== typeof b && num(a) === num(b));
}
function arith(op, a, b) {
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) return cap(str(a) + str(b));
  const x = num(a), y = num(b);
  switch (op) {
    case '+': return x + y;
    case '-': return x - y;
    case '*': return x * y;
    case '/': return y === 0 ? NaN : x / y;
    case '%': return y === 0 ? NaN : x % y;
  }
  return NaN;
}

const Pine = {compile, run: (comp, opts) => new Runner(comp, opts), PineError, SOURCES, isNa};
if (typeof module === 'object' && module.exports) module.exports = Pine; else root.Pine = Pine;
})(typeof window !== 'undefined' ? window : globalThis);
