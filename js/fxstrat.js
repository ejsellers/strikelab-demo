/* No Heroics FX: the directional half of the user's No Heroics desk, for forex, metals, oil and crypto (24-hour markets,
   no options). Shared by the chart (app.js, CH_STRAT.nhfx, as window.FxStrat) and the server's scanner (server.js
   "strategy scanner", with require), so a signal on the chart and an alert on the phone come from the same code.

   A long fires on a closed bar when
     - the EMA stack is up (close > fast > slow > trend),
     - both higher-timeframe biases are up (each the last finished bucket's close > fast > slow EMA, as
       request.security with lookahead off: a bar sees the bucket it finishes, or the one before),
     - price touched the day's VWAP within tagLb bars (within tag × ATR, or a bar's range crossed it),
     - the close reclaims the fast EMA (closes above it after closing at or below it) and stays above VWAP,
     - velocity (|close − close[velLb]| / ATR) is between velMin and velMax: moving, but not a chase,
     - the chop filter isn't on (quiet ATR and a small net move against the range), and no long fired within cool bars.
   Shorts mirror it. The stop goes past the swing low of the last swLb bars plus buf × ATR, kept between slMin and slMax ×
   ATR from the entry (the close), and the target is rr × that distance. A trade is followed bar by bar until its stop
   (checked first) or target is hit, or an opposite signal flips it. The day (for VWAP) is whatever dayOf(bar) returns:
   the FX day from the 5 pm New York close in StrikeLab. Bars are {t, o, h, l, c, v}, oldest first; nothing reads ahead. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FxStrat = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // [key, label, min, max, step, default, group] or [key, label, 'bool', default, group], as CH_STRAT's settings tables.
  const PARAMS = [
    ['fast', 'Fast EMA', 2, 200, 1, 9, 'EMA stack'], ['slow', 'Slow EMA', 2, 200, 1, 21, 'EMA stack'], ['trend', 'Trend EMA', 2, 400, 1, 50, 'EMA stack'],
    ['atr', 'ATR length', 2, 100, 1, 14, 'EMA stack'],
    ['htf1', 'Bias 1 (minutes)', 1, 1440, 1, 15, 'Higher-timeframe bias'], ['htf2', 'Bias 2 (minutes)', 1, 1440, 1, 60, 'Higher-timeframe bias'],
    ['tag', 'VWAP tag distance (× ATR)', 0, 5, 0.05, 0.4, 'VWAP tag and reclaim'], ['tagLb', 'VWAP tag lookback bars', 1, 50, 1, 6, 'VWAP tag and reclaim'],
    ['velLb', 'Velocity lookback bars', 1, 50, 1, 3, 'Velocity'], ['velMin', 'Min velocity (× ATR)', 0, 10, 0.05, 0.5, 'Velocity'], ['velMax', 'Max velocity: no chase (× ATR)', 0.1, 20, 0.05, 2.5, 'Velocity'],
    ['swLb', 'Stop: swing lookback bars', 1, 50, 1, 6, 'Stop and target'], ['buf', 'Stop buffer (× ATR)', 0, 3, 0.05, 0.2, 'Stop and target'],
    ['slMin', 'Min stop (× ATR)', 0.1, 10, 0.1, 1, 'Stop and target'], ['slMax', 'Max stop (× ATR)', 0.2, 20, 0.1, 3, 'Stop and target'], ['rr', 'Target (× stop distance)', 0.5, 10, 0.1, 2, 'Stop and target'],
    ['chop', 'Chop filter', 'bool', true, 'Filters'], ['chopLb', 'Chop lookback', 5, 300, 1, 40, 'Filters'], ['chopAtr', 'Chop ATR ratio', 0.05, 3, 0.05, 0.55, 'Filters'],
    ['cool', 'Bars between same-side signals', 0, 100, 1, 6, 'Filters'],
    ['plots', 'Draw its EMAs and VWAP', 'bool', true, 'Display'], ['labels', 'Chart labels', 'bool', true, 'Display'], ['panel', 'Desk panel', 'bool', true, 'Display'],
    ['alerts', 'Pop up new signals', 'bool', true, 'Display']];
  const isBool = P => P[2] === 'bool';
  function norm(src) {
    const o = {};
    for (const P of PARAMS) {
      const v = src && src[P[0]];
      if (isBool(P)) { o[P[0]] = v == null ? P[3] : !!v; continue; }
      const n = Number(v);
      o[P[0]] = v == null || v === '' || !Number.isFinite(n) ? P[5] : Math.min(P[3], Math.max(P[2], Math.round(n / P[4]) * P[4]));
      o[P[0]] = +o[P[0]].toFixed(6);
    }
    return o;
  }
  function ema(src, len, alpha = 2 / (len + 1)) { // seeded with the SMA of the first len values, as Pine's ta.ema
    const out = src.map(() => null); let n = 0, s = 0, prev = null;
    for (let i = 0; i < src.length; i++) {
      const v = src[i]; if (v == null) continue;
      if (prev == null) { s += v; if (++n === len) out[i] = prev = s / len; continue; }
      out[i] = prev = alpha * v + (1 - alpha) * prev;
    }
    return out;
  }
  const rma = (src, len) => ema(src, len, 1 / len);
  function sma(src, len) {
    const out = [], q = []; let s = 0;
    for (const v of src) { if (v == null) { out.push(null); continue; } q.push(v); s += v; if (q.length > len) s -= q.shift(); out.push(q.length === len ? s / len : null); }
    return out;
  }
  const win = (src, len, f) => src.map((v, i) => i < len - 1 ? null : f(...src.slice(i - len + 1, i + 1)));
  // the day's VWAP from the typical price, time-weighted when there's no volume
  function vwap(b, dayOf) {
    const out = []; let d = null, pv = 0, vv = 0, s = 0, n = 0;
    for (const x of b) {
      const k = dayOf(x), tp = (x.h + x.l + x.c) / 3;
      if (k !== d) { d = k; pv = vv = s = n = 0; }
      pv += tp * (x.v || 0); vv += x.v || 0; s += tp; n++;
      out.push(vv > 0 ? pv / vv : s / n);
    }
    return out;
  }
  // Bias on a higher timeframe from buckets of `mins` (UTC-aligned, so hours start on the hour): 1 up, -1 down, 0 neither.
  function htf(b, c, mins, p) {
    const ms = mins * 6e4, bk = [], cl = []; let key = null;
    for (const x of b) { const k = Math.floor(x.t / ms); if (k !== key) { key = k; cl.push(x.c); } else cl[cl.length - 1] = x.c; bk.push(cl.length - 1); }
    const f = ema(cl, p.fast), s = ema(cl, p.slow), bias = (v, a, z) => a == null || z == null ? 0 : v > a && a > z ? 1 : v < a && a < z ? -1 : 0;
    return b.map((x, i) => { const k = i === b.length - 1 || bk[i + 1] !== bk[i] ? bk[i] : bk[i] - 1; return k < 0 ? 0 : bias(cl[k], f[k], s[k]); });
  }
  function run(b, src, dayOf) {
    const p = norm(src), n = b.length, c = b.map(x => x.c), hi = b.map(x => x.h), lo = b.map(x => x.l);
    const tr = b.map((x, i) => i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l);
    const ef = ema(c, p.fast), es = ema(c, p.slow), et = ema(c, p.trend), atr = rma(tr, p.atr), vw = vwap(b, dayOf || (x => Math.floor(x.t / 864e5)));
    const h1 = htf(b, c, p.htf1, p), h2 = htf(b, c, p.htf2, p), atrAvg = sma(atr, p.chopLb), hh = win(hi, p.chopLb, Math.max), ll = win(lo, p.chopLb, Math.min);
    const S = [], tE = [], tS = [], tT = [];
    let lastL = -1e9, lastS = -1e9, tr0 = null;
    for (let i = 0; i < n; i++) {
      const x = b[i], a = atr[i], v = vw[i];
      // follow the open trade through this bar first: the stop before the target when both are in range
      let exit = null;
      if (tr0 && i > tr0.i) {
        const L = tr0.dir > 0;
        // a bar that opens past a level fills at its open (a gap), worse for a stop and better for a target
        let px = null;
        if (L ? x.l <= tr0.stop : x.h >= tr0.stop) { exit = 'stop'; px = L ? Math.min(tr0.stop, x.o) : Math.max(tr0.stop, x.o); }
        else if (L ? x.h >= tr0.target : x.l <= tr0.target) { exit = 'target'; px = L ? Math.max(tr0.target, x.o) : Math.min(tr0.target, x.o); }
        if (exit) tr0 = {...tr0, exit, exitI: i, px, r: (px - tr0.entry) * tr0.dir / tr0.dist};
      }
      const done = tr0?.exit ? tr0 : null; if (done) tr0 = null;
      if (a == null || et[i] == null || !(a > 0)) { S.push(null); tE.push(null); tS.push(null); tT.push(null); continue; }
      const vel = i >= p.velLb ? Math.abs(x.c - c[i - p.velLb]) / a : 0;
      const up = x.c > ef[i] && ef[i] > es[i] && es[i] > et[i], dn = x.c < ef[i] && ef[i] < es[i] && es[i] < et[i];
      const bull = up && h1[i] === 1 && h2[i] === 1 && x.c > v, bear = dn && h1[i] === -1 && h2[i] === -1 && x.c < v;
      const lowVol = atrAvg[i] ? a / atrAvg[i] < p.chopAtr : false, span = hh[i] == null ? 0 : hh[i] - ll[i];
      const overlap = i >= p.chopLb && span ? Math.abs(x.c - c[i - p.chopLb]) / span < 0.35 : false, chop = p.chop && lowVol && overlap;
      let tagged = false;
      for (let k = 0; k < p.tagLb && k <= i && !tagged; k++) { const j = i - k; tagged = Math.abs(c[j] - vw[j]) <= p.tag * (atr[j] ?? a) || (b[j].h >= vw[j] && b[j].l <= vw[j]); }
      const prevOk = i > 0 && ef[i - 1] != null, reUp = prevOk && x.c > ef[i] && c[i - 1] <= ef[i - 1], reDn = prevOk && x.c < ef[i] && c[i - 1] >= ef[i - 1];
      const slow = vel < p.velMin, fastTape = vel > p.velMax;
      const trigL = bull && tagged && reUp, trigS = bear && tagged && reDn;
      let sig = null;
      if (!chop && !slow && !fastTape) {
        if (trigL && i - lastL > p.cool && !(tr0 && tr0.dir > 0)) sig = 1;
        else if (trigS && i - lastS > p.cool && !(tr0 && tr0.dir < 0)) sig = -1;
      }
      let flipped = null;
      if (sig) {
        if (sig > 0) lastL = i; else lastS = i;
        if (tr0) flipped = {...tr0, exit: 'flip', exitI: i, px: x.c, r: (x.c - tr0.entry) * tr0.dir / tr0.dist};
        const sw = sig > 0 ? Math.min(...lo.slice(Math.max(0, i - p.swLb + 1), i + 1)) - p.buf * a : Math.max(...hi.slice(Math.max(0, i - p.swLb + 1), i + 1)) + p.buf * a;
        const dist = Math.min(p.slMax * a, Math.max(p.slMin * a, Math.abs(x.c - sw)));
        tr0 = {dir: sig, i, t: x.t, entry: x.c, stop: x.c - sig * dist, target: x.c + sig * p.rr * dist, dist};
      }
      const state = sig ? (sig > 0 ? 'LONG' : 'SHORT') : tr0 ? (tr0.dir > 0 ? 'IN_LONG' : 'IN_SHORT') : chop ? 'STAND_DOWN'
        : (trigL || trigS) && fastTape ? 'TOO_FAST' : (trigL || trigS) && slow ? 'TOO_SLOW' : bull ? 'WAIT_LONG' : bear ? 'WAIT_SHORT' : 'NO_EDGE';
      S.push({t: x.t, state, sig, trade: tr0, closed: flipped || done, bias1: h1[i], bias2: h2[i], stack: up ? 1 : dn ? -1 : 0, vwap: v, atr: a, vel, tagged, chop,
        velTxt: fastTape ? 'TOO FAST' : slow ? 'SLOW' : 'OK'});
      tE.push(tr0 ? tr0.entry : null); tS.push(tr0 ? tr0.stop : null); tT.push(tr0 ? tr0.target : null);
    }
    return {p, S, ef, es, et, vw, tE, tS, tT};
  }
  // Every finished trade of a run, oldest first: {dir, t, entry, stop, target, dist, exit (stop | target | flip), exitT, px, r}
  // with r in units of the stop distance; a trade still open at the last bar is `open`, marked at the last close.
  function trades(b, R) {
    const out = [];
    R.S.forEach((s, i) => { const d = s && s.closed; if (d) out.push({dir: d.dir, t: d.t, entry: d.entry, stop: d.stop, target: d.target, dist: d.dist, exit: d.exit, exitT: b[i].t, px: d.px, r: d.r, bars: i - d.i}); });
    const last = R.S[R.S.length - 1], T = last && last.trade;
    const open = T ? {dir: T.dir, t: T.t, entry: T.entry, stop: T.stop, target: T.target, dist: T.dist, px: b[b.length - 1].c, r: (b[b.length - 1].c - T.entry) * T.dir / T.dist, bars: b.length - 1 - T.i} : null;
    return {list: out, open};
  }
  // Per-market numbers from finished trades. cost is the round-trip cost in price (the spread), charged on every trade.
  function stats(list, cost = 0) {
    const rs = list.map(t => t.r), net = list.map(t => t.r - (t.dist > 0 ? cost / t.dist : 0)), sum = a => a.reduce((x, y) => x + y, 0);
    const pos = net.filter(v => v > 0), neg = net.filter(v => v < 0);
    let eq = 0, peak = 0, dd = 0; const curve = [];
    for (const v of net) { eq += v; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); curve.push(+eq.toFixed(3)); }
    const side = d => { const k = list.map((t, i) => t.dir === d ? net[i] : null).filter(v => v != null); return {n: k.length, r: +sum(k).toFixed(2)}; };
    return {n: list.length, wins: pos.length, losses: list.length - pos.length, targets: list.filter(t => t.exit === 'target').length,
      stops: list.filter(t => t.exit === 'stop').length, flips: list.filter(t => t.exit === 'flip').length,
      grossR: +sum(rs).toFixed(2), netR: +sum(net).toFixed(2), avgR: list.length ? +(sum(net) / list.length).toFixed(3) : null,
      costR: list.length ? +((sum(rs) - sum(net)) / list.length).toFixed(3) : null,
      pf: neg.length ? +(sum(pos) / -sum(neg)).toFixed(2) : pos.length ? null : 0, maxDD: +dd.toFixed(2),
      winRate: list.length ? +(list.filter((t, i) => net[i] > 0).length / list.length * 100).toFixed(1) : null,
      avgBars: list.length ? Math.round(sum(list.map(t => t.bars)) / list.length) : null, avgDist: list.length ? sum(list.map(t => t.dist)) / list.length : null,
      long: side(1), short: side(-1), curve};
  }
  return {PARAMS, norm, run, trades, stats, ema, rma};
}));
