/* The FX strategy lab: well-known rule sets for forex, metals, oil and crypto, a shared trade engine, and the grids the
   overnight backtest (tools/fxlab.js) tries. Like fxstrat.js it's one UMD module (window.FxLab in the browser, require in
   Node), pure, and reads no later bar: each strategy's prep() returns sig(i), and optionally exit(i, trade) and
   trail(i, trade), all from bars 0..i. Entries are at the signal bar's close; a stop or target is checked from the next
   bar (the stop first when both are in range), and a bar that opens past a level fills at its open. R is the initial
   stop distance. A rule exit may also give goal(i): where it expects to get out, for the chart's trade boxes only. Sources for each rule set are in `src` (rules as published; the details that vary between sources are
   parameters here). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./fxstrat.js'));
  else root.FxLab = factory(root.FxStrat);
}(typeof self !== 'undefined' ? self : this, function (FxStrat) {
  'use strict';
  /* ---------- indicators (arrays the length of the bars, null until warm) ---------- */
  const ema = (a, n) => FxStrat.ema(a, n), rma = (a, n) => FxStrat.rma(a, n);
  function sma(a, n) { const out = new Array(a.length).fill(null); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
  function stdev(a, n, m) { const out = new Array(a.length).fill(null); for (let i = n - 1; i < a.length; i++) { let s = 0; for (let k = i - n + 1; k <= i; k++) s += (a[k] - m[i]) ** 2; out[i] = Math.sqrt(s / n); } return out; }
  function hiLo(a, n, f, skip = 0) { // max/min of a[i-skip-n+1 .. i-skip]
    const out = new Array(a.length).fill(null);
    for (let i = n - 1 + skip; i < a.length; i++) { let v = a[i - skip]; for (let k = i - skip - n + 1; k < i - skip; k++) v = f(v, a[k]); out[i] = v; }
    return out;
  }
  function rsi(c, n) {
    const up = c.map((v, i) => i ? Math.max(v - c[i - 1], 0) : null), dn = c.map((v, i) => i ? Math.max(c[i - 1] - v, 0) : null);
    const au = rma(up, n), ad = rma(dn, n);
    return au.map((u, i) => u == null || ad[i] == null ? null : ad[i] === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / ad[i]));
  }
  function adx(b, n, tr) {
    const pd = b.map((x, i) => i ? (x.h - b[i - 1].h > b[i - 1].l - x.l && x.h - b[i - 1].h > 0 ? x.h - b[i - 1].h : 0) : null);
    const md = b.map((x, i) => i ? (b[i - 1].l - x.l > x.h - b[i - 1].h && b[i - 1].l - x.l > 0 ? b[i - 1].l - x.l : 0) : null);
    const tr1 = tr.map((v, i) => i ? v : null), st = rma(tr1, n), sp = rma(pd, n), sm = rma(md, n);
    const dx = st.map((t, i) => t == null || sp[i] == null || sm[i] == null || !t ? null : (() => { const p = sp[i] / t * 100, m = sm[i] / t * 100; return p + m ? Math.abs(p - m) / (p + m) * 100 : 0; })());
    return rma(dx, n);
  }
  // local day and minute in a time zone, cached per UTC hour (so daylight saving is right)
  const TZ = {};
  function tzClock(tz) {
    if (TZ[tz]) return TZ[tz];
    const f = new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric'}), cache = new Map();
    return (TZ[tz] = t => {
      const h = Math.floor(t / 36e5); let off = cache.get(h);
      if (off == null) { const p = Object.fromEntries(f.formatToParts(h * 36e5).map(x => [x.type, x.value])); off = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - h * 36e5; cache.set(h, off); }
      const lt = t + off, day = Math.floor(lt / 864e5);
      return {day, min: Math.floor((lt - day * 864e5) / 6e4), wd: ((day + 4) % 7 + 7) % 7}; // wd 0 = Sunday
    });
  }
  // bars and memoized indicators for one series
  function ctx(b) {
    const c = b.map(x => x.c), h = b.map(x => x.h), l = b.map(x => x.l), m = {};
    const tr = b.map((x, i) => i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l);
    const memo = (k, f) => m[k] || (m[k] = f());
    return {b, c, h, l, tr, ema: n => memo('e' + n, () => ema(c, n)), sma: n => memo('s' + n, () => sma(c, n)), atr: n => memo('a' + n, () => rma(tr, n)),
      rsi: n => memo('r' + n, () => rsi(c, n)), adx: n => memo('x' + n, () => adx(b, n, tr)), sd: n => memo('d' + n, () => stdev(c, n, sma(c, n))),
      hh: (n, skip) => memo(`hh${n}|${skip}`, () => hiLo(h, n, Math.max, skip)), ll: (n, skip) => memo(`ll${n}|${skip}`, () => hiLo(l, n, Math.min, skip)),
      ldn: memo('ldn', () => b.map(x => tzClock('Europe/London')(x.t))), ny: memo('ny', () => b.map(x => tzClock('America/New_York')(x.t)))};
  }

  /* ---------- the strategies ---------- */
  const S = {};
  // Session range breakout: the high and low of a morning window, then the first close outside it in the entry window;
  // stop at the other side (or the middle), target rr × that, flat at a set time. One trade a day.
  function sessionBreak(C, p, clock, r0, r1, e1, flat) {
    const b = C.b, perDay = 864e5 / Math.max(6e4, Math.min(...b.slice(1, 60).map((x, i) => x.t - b[i].t).filter(v => v > 0)));
    let day = null, H = -Infinity, L = Infinity, n = 0, done = false;
    return {
      sig(i) {
        const k = clock[i], x = b[i];
        if (k.day !== day) { day = k.day; H = -Infinity; L = Infinity; n = 0; done = false; }
        if (k.wd === 0 || k.wd === 6) return null;
        if (k.min >= r0 && k.min < r1) { H = Math.max(H, x.h); L = Math.min(L, x.l); n++; return null; }
        if (done || !n || k.min < r1 || k.min >= e1 || !(H > L)) return null;
        const a = C.atr(14)[i]; if (a == null) return null;
        if (p.maxW && H - L > p.maxW * a * Math.sqrt(perDay)) return null; // a range that already used up a day's move (ATR × √bars a day, a rough daily range)
        const dir = x.c > H ? 1 : x.c < L ? -1 : 0; if (!dir) return null;
        done = true;
        const stop = p.stopAt === 'mid' ? (H + L) / 2 : dir > 0 ? L : H;
        return {dir, stop, rr: p.rr};
      },
      exit: (i, tr) => clock[i].min >= flat || clock[i].day !== clock[tr.i].day
    };
  }
  S.london = {name: 'London breakout (Asian range)', tfs: ['5m', '15m'],
    desc: 'High and low from midnight to 8 am London; the first close outside it between 8 am and noon London enters, stop at the other side (or the middle), target rr × the stop, flat at 5 pm London.',
    src: ['https://www.forexcracked.com/trading-lab/london-session-breakout/', 'https://www.dailyforex.com/forex-articles/london-breakout-strategy/210474', 'https://traderssecondbrain.com/strategies/london-breakout-gbpusd-asian-range'],
    grid: {rr: [1, 1.5, 2], stopAt: ['opp', 'mid'], maxW: [0, 1.5]},
    prep: (C, p) => sessionBreak(C, p, C.ldn, 0, 480, 720, 1020)};
  S.nyorb = {name: 'New York opening range breakout', tfs: ['5m', '15m'],
    desc: 'High and low of the first orMins minutes after 8 am New York; the first close outside it before noon enters, stop at the other side (or the middle), target rr × the stop, flat at 4 pm New York.',
    src: ['https://www.dailyforex.com/forex-articles/london-breakout-strategy/210474'],
    grid: {orMins: [15, 30, 60], rr: [1, 2], stopAt: ['opp', 'mid']},
    prep: (C, p) => sessionBreak(C, {...p, maxW: 0}, C.ny, 480, 480 + p.orMins, 720, 960)};
  S.turtle = {name: 'Turtle (Donchian breakout)', tfs: ['1h', '4h'],
    desc: 'A close above the highest high of the last n bars buys (below the lowest low sells), stop 2 × ATR(20); out when price closes through the opposite exitN-bar channel. No target.',
    src: ['https://www.tradingview.com/script/ISobuO8l/', 'https://tr.tradingview.com/chart/EURUSD/72x1YqG6-TURTLE-TRADING-STRATEGY-EXPLAINED'],
    grid: {n: [20, 55], exitN: [10, 20], stopAtr: [2]},
    prep: (C, p) => {
      const hh = C.hh(p.n, 1), ll = C.ll(p.n, 1), xh = C.hh(p.exitN, 1), xl = C.ll(p.exitN, 1), a = C.atr(20), c = C.c;
      return {sig: i => a[i] == null || hh[i] == null ? null : c[i] > hh[i] ? {dir: 1, stop: c[i] - p.stopAtr * a[i]} : c[i] < ll[i] ? {dir: -1, stop: c[i] + p.stopAtr * a[i]} : null,
        exit: (i, t) => t.dir > 0 ? xl[i] != null && c[i] < xl[i] : xh[i] != null && c[i] > xh[i]};
    }};
  S.rsi2 = {name: 'RSI(2) mean reversion (Connors)', tfs: ['15m', '1h', '4h'],
    desc: 'With the close above its trend SMA, RSI(2) under lo buys a dip (above 100 − lo, under the SMA, sells a rally); out on a close back past the 5 SMA, or at a protective 3 ATR stop.',
    src: ['https://chartschool.stockcharts.com/table-of-contents/trading-strategies-and-models/trading-strategies/rsi-2', 'https://backtrex.com/en/backtests/connors-rsi-2-eur-usd', 'https://www.mql5.com/en/articles/17636'],
    grid: {lo: [5, 10], trend: [100, 200]},
    prep: (C, p) => {
      const r = C.rsi(2), t = C.sma(p.trend), s5 = C.sma(5), a = C.atr(14), c = C.c;
      return {sig: i => r[i] == null || t[i] == null || a[i] == null ? null : r[i] < p.lo && c[i] > t[i] ? {dir: 1, stop: c[i] - 3 * a[i]} : r[i] > 100 - p.lo && c[i] < t[i] ? {dir: -1, stop: c[i] + 3 * a[i]} : null,
        exit: (i, tr) => tr.dir > 0 ? c[i] > s5[i] : c[i] < s5[i], goal: i => s5[i]};
    }};
  S.squeeze = {name: 'Squeeze breakout (Bollinger inside Keltner)', tfs: ['15m', '1h', '4h'],
    desc: 'Bollinger(20, 2) inside Keltner(20, 1.5 ATR) for minBars bars, then the bands widen out: trade in the direction of momentum (close against the middle of the 20-bar range and SMA), optionally only with the 50 EMA; stop 2 ATR, out when momentum turns.',
    src: ['https://www.barchart.com/education/technical-indicators/ttm_squeeze', 'https://trendspider.com/learning-center/introduction-to-ttm-squeeze/', 'https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/ttm-squeeze'],
    grid: {minBars: [1, 6], trend: [0, 1]},
    prep: (C, p) => {
      const m = C.sma(20), sd = C.sd(20), e = C.ema(20), a20 = C.atr(20), a = C.atr(14), hh = C.hh(20, 0), ll = C.ll(20, 0), e50 = C.ema(50), c = C.c;
      const on = c.map((_, i) => m[i] == null || a20[i] == null || e[i] == null ? null : m[i] + 2 * sd[i] < e[i] + 1.5 * a20[i] && m[i] - 2 * sd[i] > e[i] - 1.5 * a20[i]);
      const mom = c.map((v, i) => m[i] == null || hh[i] == null ? null : v - ((hh[i] + ll[i]) / 2 + m[i]) / 2);
      let run = 0;
      return {sig: i => {
        const was = run; run = on[i] ? run + 1 : 0;
        if (on[i] !== false || was < p.minBars || mom[i] == null || a[i] == null) return null;
        const dir = Math.sign(mom[i]); if (!dir || (p.trend && (e50[i] == null || (dir > 0 ? c[i] < e50[i] : c[i] > e50[i])))) return null;
        return {dir, stop: c[i] - dir * 2 * a[i]};
      }, exit: (i, tr) => mom[i] != null && Math.sign(mom[i]) === -tr.dir};
    }};
  S.emax = {name: 'EMA crossover with ADX and a chandelier stop', tfs: ['1h', '4h'],
    desc: 'The fast EMA crossing the slow one enters when ADX(14) is above 20; the stop trails k × ATR(14) behind the best price since entry; an opposite cross reverses.',
    src: ['https://www.tradingview.com/script/7wtz3qsR/'],
    grid: {pair: ['20/50', '50/200'], k: [2, 3]},
    prep: (C, p) => {
      const [fn, sn] = p.pair.split('/').map(Number), f = C.ema(fn), s = C.ema(sn), x = C.adx(14), a = C.atr(14), c = C.c;
      return {sig: i => {
        if (!i || s[i - 1] == null || x[i] == null || x[i] < 20) return null;
        const up = f[i] > s[i] && f[i - 1] <= s[i - 1], dn = f[i] < s[i] && f[i - 1] >= s[i - 1];
        return up ? {dir: 1, stop: c[i] - p.k * a[i]} : dn ? {dir: -1, stop: c[i] + p.k * a[i]} : null;
      }, trail: (i, tr) => { tr.best = tr.dir > 0 ? Math.max(tr.best ?? tr.entry, C.h[i]) : Math.min(tr.best ?? tr.entry, C.l[i]); return tr.best - tr.dir * p.k * a[i]; }};
    }};
  S.bbrev = {name: 'Bollinger band fade (ranging markets)', tfs: ['15m', '1h'],
    desc: 'With ADX(14) under adxMax (no trend), a close below the lower Bollinger band (20, dev) buys and above the upper sells; out at the middle band, stop 1.5 ATR past the entry.',
    src: ['https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/ttm-squeeze'],
    grid: {dev: [2, 2.5], adxMax: [20, 25]},
    prep: (C, p) => {
      const m = C.sma(20), sd = C.sd(20), x = C.adx(14), a = C.atr(14), c = C.c;
      return {sig: i => m[i] == null || x[i] == null || a[i] == null || x[i] >= p.adxMax ? null
        : c[i] < m[i] - p.dev * sd[i] ? {dir: 1, stop: c[i] - 1.5 * a[i]} : c[i] > m[i] + p.dev * sd[i] ? {dir: -1, stop: c[i] + 1.5 * a[i]} : null,
        exit: (i, tr) => tr.dir > 0 ? c[i] >= m[i] : c[i] <= m[i], goal: i => m[i]};
    }};
  // No Heroics FX runs through its own module (fxstrat.js); the grid varies its exits
  S.nhfx = {name: 'No Heroics FX', tfs: ['5m', '15m'], own: true,
    desc: 'StrikeLab’s No Heroics FX (EMA stack, 15m/1h bias, VWAP tag and reclaim, velocity), stop past the swing, target rr × the stop.',
    src: [], grid: {rr: [1.5, 2, 3], slMin: [1, 2]}};

  /* ---------- the engine ---------- */
  const fxDayFmt = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'});
  const fxDay = x => fxDayFmt.format(x.t + 7 * 36e5);
  function trades(b, id, p, C) {
    const T = S[id];
    if (T.own) { const R = FxStrat.run(b, p, fxDay); return FxStrat.trades(b, R).list.map(t => ({dir: t.dir, t: t.t, exitT: t.exitT, entry: t.entry, px: t.px, dist: t.dist, r: t.r, exit: t.exit, bars: t.bars})); }
    C = C || ctx(b);
    const st = T.prep(C, p), out = [];
    let tr = null;
    const close = (i, px, why) => { out.push({dir: tr.dir, t: tr.t, exitT: b[i].t, entry: tr.entry, px, dist: tr.dist, r: (px - tr.entry) * tr.dir / tr.dist, exit: why, bars: i - tr.i, i: tr.i, xi: i, stop0: tr.stop0, target: tr.target, goal: tr.goal}); tr = null; };
    for (let i = 0; i < b.length; i++) {
      const x = b[i];
      if (tr && i > tr.i) {
        const L = tr.dir > 0;
        if (L ? x.l <= tr.stop : x.h >= tr.stop) close(i, L ? Math.min(tr.stop, x.o) : Math.max(tr.stop, x.o), 'stop');
        else if (tr.target != null && (L ? x.h >= tr.target : x.l <= tr.target)) close(i, L ? Math.max(tr.target, x.o) : Math.min(tr.target, x.o), 'target');
        else if (st.exit && st.exit(i, tr)) close(i, x.c, 'rule');
        else if (st.trail) { const ns = st.trail(i, tr); if (ns != null && (L ? ns > tr.stop : ns < tr.stop)) tr.stop = ns; }
      }
      const s = st.sig(i);
      if (!s || (tr && tr.dir === s.dir)) continue;
      if (s.dir > 0 ? !(s.stop < x.c) : !(s.stop > x.c)) continue;
      if (tr) close(i, x.c, 'flip');
      const dist = Math.abs(x.c - s.stop);
      tr = {dir: s.dir, i, t: x.t, entry: x.c, stop: s.stop, stop0: s.stop, dist, target: s.rr ? x.c + s.dir * s.rr * dist : null, goal: st.goal ? st.goal(i) : null};
    }
    out.open = tr; // the trade still open at the last bar, if any (the scanner alerts when it opened on that bar)
    return out;
  }
  // every combination of a grid
  function combos(grid) {
    let out = [{}];
    for (const [k, vs] of Object.entries(grid)) out = out.flatMap(o => vs.map(v => ({...o, [k]: v})));
    return out;
  }
  // 4-hour bars from 1-hour bars (UTC-aligned buckets)
  function agg(b, mins) {
    const out = [], ms = mins * 6e4;
    for (const x of b) {
      const k = Math.floor(x.t / ms) * ms, y = out[out.length - 1];
      if (y && y.t === k) { y.h = Math.max(y.h, x.h); y.l = Math.min(y.l, x.l); y.c = x.c; y.v += x.v || 0; }
      else out.push({t: k, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v || 0});
    }
    return out;
  }
  return {S, trades, combos, agg, ctx, tzClock, fxDay, sma, rsi, adx};
}));
