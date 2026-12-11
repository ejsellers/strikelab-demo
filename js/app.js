(() => {
'use strict';

/* ============ utilities ============ */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// Browser storage. These must come before anything that reads storage while the script loads (the chart's CH does).
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };
/* Color themes. The colors are tokens in app.css; data-theme on <html> picks the set (index.html's inline script applies the
   saved one before the page paints). Canvas drawing can't use CSS variables, so it reads the tokens through thc(). */
const THEMES = [['navy', 'Navy', '#0a0f2e'], ['charcoal', 'Charcoal', '#202226'], ['black', 'Black', '#000'], ['light', 'Light', '#eef1f7']];
const TH = {name: THEMES.some(t => t[0] === lsGet('strikelab.theme')) ? lsGet('strikelab.theme') : 'navy', c: {}};
function thRead() { const cs = getComputedStyle(document.documentElement); for (const k of ['bg', 'panel', 'line3', 'muted', 'soft', 'text', 'hi', 'ink']) TH.c[k] = cs.getPropertyValue(`--${k}-c`).trim().split(/\s+/).join(','); }
const thc = (k, a = 1) => { if (!TH.c.bg) thRead(); return `rgba(${TH.c[k]},${a})`; };
const DAY = 864e5, YEAR = 365 * DAY, RATE = 0.04;
let NOW = new Date(); // the builder refreshes this on every update so same-day time value stays current
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const WD = ['Su','M','T','W','Th','F','Sa'];
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const money = (v, dp = 0) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', {minimumFractionDigits: dp, maximumFractionDigits: dp});
const compact = v => { const a = Math.abs(v); if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M'; if (a >= 1e4) return (v / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'k'; return String(Math.round(v)); };
const bigMoney = v => v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + Math.round(v / 1e3) + 'K' : '$' + Math.round(v);
const signPct = (v, dp = 1) => (v > 0 ? '+' : '') + v.toFixed(dp) + '%';
const fmtK = k => Number.isInteger(k) ? String(k) : (Math.round(k * 2) === k * 2 ? k.toFixed(1) : k.toFixed(2));
const fmtDate = d => MONTHS[d.getMonth()] + ' ' + d.getDate() + (d.getFullYear() !== NOW.getFullYear() ? " '" + String(d.getFullYear()).slice(2) : '');
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function toast(msg, ms = 2200) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), ms); }
function niceTicks(min, max, n) {
  const span = max - min; if (!(span > 0)) return [min];
  const raw = span / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag, out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

/* ============ pricing model ============ */
function ncdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}
const npdf = x => 0.3989422804014327 * Math.exp(-x * x / 2);
function bs(kind, S, K, T, v) {
  if (T <= 1e-7 || v <= 0) return kind === 'C' ? Math.max(S - K, 0) : Math.max(K - S, 0);
  const sq = v * Math.sqrt(T), d1 = (Math.log(S / K) + (RATE + v * v / 2) * T) / sq, d2 = d1 - sq, df = Math.exp(-RATE * T);
  return kind === 'C' ? S * ncdf(d1) - K * df * ncdf(d2) : K * df * ncdf(-d2) - S * ncdf(-d1);
}
function bsGreeks(kind, S, K, T, v) {
  if (T <= 1e-7) { const itm = kind === 'C' ? S > K : S < K; return {delta: itm ? (kind === 'C' ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0, rho: 0}; }
  const sT = Math.sqrt(T), sq = v * sT, d1 = (Math.log(S / K) + (RATE + v * v / 2) * T) / sq, d2 = d1 - sq, df = Math.exp(-RATE * T), pd = npdf(d1);
  const decay = -S * pd * v / (2 * sT);
  return kind === 'C'
    ? {delta: ncdf(d1), gamma: pd / (S * sq), theta: (decay - RATE * K * df * ncdf(d2)) / 365, vega: S * pd * sT / 100, rho: K * T * df * ncdf(d2) / 100}
    : {delta: ncdf(d1) - 1, gamma: pd / (S * sq), theta: (decay + RATE * K * df * ncdf(-d2)) / 365, vega: S * pd * sT / 100, rho: -K * T * df * ncdf(-d2) / 100};
}

/* ============ simulated market ============ */
// [name, last price, % change, base implied vol]
const TICKERS = {
  SPY:['SPDR S&P 500 ETF',772.39,0.35,0.13], QQQ:['Invesco QQQ Trust',628.47,0.52,0.18], IWM:['iShares Russell 2000 ETF',246.12,-0.21,0.21],
  AAPL:['Apple',268.36,0.84,0.24], MSFT:['Microsoft',531.62,0.31,0.22], NVDA:['NVIDIA',191.28,1.92,0.42], TSLA:['Tesla',452.15,-1.37,0.54],
  AMZN:['Amazon',232.84,0.44,0.31], META:['Meta Platforms',742.30,-0.62,0.33], AMD:['Advanced Micro Devices',248.91,2.81,0.51],
  GOOGL:['Alphabet',265.70,0.12,0.28], PLTR:['Palantir',182.44,3.12,0.62], COIN:['Coinbase',341.05,-2.04,0.66], NFLX:['Netflix',1104.20,-0.38,0.36], AVGO:['Broadcom',352.67,1.05,0.38]
};
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const cleanSym = s => (s || '').toUpperCase().replace(/[^A-Z.]/g, '').slice(0, 6);
function quote(sym) {
  sym = cleanSym(sym) || 'SPY';
  const t = TICKERS[sym];
  if (t) return {sym, name: t[0], price: t[1], chg: t[2], iv: t[3]};
  const h = hashStr(sym);
  return {sym, name: sym, price: +(12 + (h % 45000) / 100).toFixed(2), chg: ((h >>> 9) % 500 - 250) / 100, iv: 0.24 + ((h >>> 5) % 40) / 100};
}
const strikeStep = S => S < 25 ? 0.5 : S < 100 ? 1 : S < 250 ? 2.5 : S < 1000 ? 5 : 10;
const roundTo = (v, s) => +(Math.round(v / s) * s).toFixed(2);
function ivFor(q, K) { const m = Math.log(K / q.price); return Math.max(0.04, q.iv * (1 - 0.55 * m + 2.2 * m * m)); }

// The instant it is h:m in New York on d's calendar date, whatever the viewer's time zone.
const NY = new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric'});
function nyTime(d, h, m = 0) {
  d = new Date(d);
  const g = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), h, m), p = Object.fromEntries(NY.formatToParts(g).map(x => [x.type, +x.value]));
  return new Date(2 * g - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute));
}
// Options stop trading at the 4:00 pm New York close.
const at16 = d => nyTime(d, 16);
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
const isWeekday = d => d.getDay() > 0 && d.getDay() < 6;
function buildExpiries() {
  const m = new Map(), today = at16(NOW);
  const add = d => { d = at16(d); if (d > NOW && isWeekday(d)) m.set(+d, d); };
  for (let i = 0; i <= 13; i++) add(addDays(today, i));                       // dailies
  for (let i = 14; i <= 75; i++) { const x = addDays(today, i); if (x.getDay() === 5) add(x); } // weeklies
  for (let k = 1; k <= 27; k++) {                                              // monthlies, then quarterlies
    const first = new Date(today.getFullYear(), today.getMonth() + k, 1);
    const third = new Date(first.getFullYear(), first.getMonth(), 1 + ((5 - first.getDay() + 7) % 7) + 14);
    if (third - today <= 75 * DAY) continue;
    if (k > 9 && ![0, 2, 5, 8, 11].includes(third.getMonth())) continue;
    add(third);
  }
  return [...m.values()].sort((a, b) => a - b);
}
const SIM_EXPS = buildExpiries();
let EXPS = SIM_EXPS; // the builder swaps in a symbol's real expirations when live data is on
const expIndex = e => EXPS.findIndex(x => +x === +e);
function expIdxForDays(days) { const t = +NOW + days * DAY, i = EXPS.findIndex(e => +e >= t); return i < 0 ? EXPS.length - 1 : i; }
const dte = e => Math.max(0, Math.round((at16(e) - at16(NOW)) / DAY));
const nearestExp = d => EXPS.reduce((b, e) => Math.abs(e - d) < Math.abs(b - d) ? e : b, EXPS[0]);

/* ============ live market data (Tradier, through the local server) ============ */
const LIVE = {on: false, env: '', delayed: false, status: null, chains: new Map()};
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return at16(new Date(y, m - 1, d)); };
// GET when payload is undefined; otherwise POST JSON with the header the server requires for order routes.
async function api(path, payload) {
  const r = await fetch(path, payload === undefined ? {headers: {Accept: 'application/json'}}
    : {method: 'POST', headers: {Accept: 'application/json', 'Content-Type': 'application/json', 'X-StrikeLab': '1'}, body: JSON.stringify(payload)});
  const body = await r.json().catch(() => ({}));
  if (r.status === 401 && body.locked) { lockApp(); throw new Error(body.error); }
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
  return body;
}
// The server only answers browsers that opened its sign-in link (it sets a cookie). Until then, every page says how.
let LOCKED = false;
function lockApp() {
  if (LOCKED) return;
  LOCKED = true; LIVE.on = false;
  STREAM.es?.close(); STREAM.es = null; STREAM.key = '';
  route();
}
function pageLocked() {
  document.title = 'Sign in — StrikeLab';
  app.innerHTML = `<section class="wrap lock"><div class="lock-card"><h1>Sign in to StrikeLab</h1>
    <p>This StrikeLab server only answers browsers that have signed in, so other programs and websites can't reach your account through it.</p>
    <p>Open the sign-in link printed in the window where you started StrikeLab. It looks like <code>http://localhost:${location.port || 80}/?key=…</code>. You only need to do it once in each browser.</p>
    <p class="muted">If you just restarted StrikeLab and deleted <code>data/session-key</code>, the old link stopped working; the window shows the new one.</p></div></section>`;
}
// The published demo (npm run site): no StrikeLab server answered and the page isn't served from this machine.
const isDemo = () => !!LIVE.status?.noServer && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
async function initLive() {
  const fx = fxLoad();
  try { LIVE.status = await api('/api/status'); } catch (e) { LIVE.status = {configured: false, noServer: !LOCKED, locked: LOCKED}; }
  await fx;
  const s = LIVE.status;
  // env is the account orders go to; delayed describes the market data, which can come from a different token.
  Object.assign(LIVE, {on: !!(s.configured && s.ok), env: s.env || '', delayed: !!s.delayed});
  STREAM.state = s.stream || null;
  renderPill();
  if (s.configured && !s.ok) toast(s.error);
}
function renderPill() {
  const s = LIVE.status || {}, p = STREAM.state?.prices, o = STREAM.state?.orders, paper = LIVE.env !== 'live';
  let txt, cls, tip;
  if (LIVE.on) {
    const streaming = p?.state === 'streaming';
    txt = (LIVE.delayed ? 'Tradier sandbox · delayed' : paper ? 'Live data · paper account' : 'Tradier live') + (streaming ? ' · streaming' : '');
    cls = LIVE.delayed ? 'warn' : 'ok';
    tip = [LIVE.delayed ? 'Prices: Tradier sandbox, about 15 minutes delayed.' : 'Prices: real-time from Tradier.',
      streaming ? 'Prices stream in as they change.' : `Prices refresh every 5 seconds${p?.detail ? ` (streaming: ${p.detail})` : ''}.`,
      `Orders: ${paper ? 'sandbox paper account' : 'your live account'}.`,
      o?.state === 'streaming' ? 'Order updates stream in as they happen.' : o?.detail ? `Order updates: ${o.detail}.` : '',
      FX.st?.seen ? `MetaTrader 5: ${fxOn() ? 'connected' : 'not connected'} (FX desk).` : ''].filter(Boolean).join('\n');
  } else if (!LOCKED && fxOn()) [txt, cls, tip] = ['MetaTrader 5', 'ok', 'Forex and CFDs from your MetaTrader 5 terminal (FX desk). Add a Tradier token to .env for US stocks and options.'];
  else [txt, cls, tip] = LOCKED ? ['Signed out', 'warn', 'Open the sign-in link printed where StrikeLab started.'] : s.configured ? ['Tradier error', 'bad', s.error || 'Could not reach Tradier.']
    : ['Simulated data', '', isDemo() ? 'This demo runs in your browser on simulated prices.' : s.noServer ? 'Start the StrikeLab server (npm start) to use Tradier prices.' : 'Add a Tradier token to .env and restart the server to use live prices.'];
  const pill = $('#dataPill');
  pill.textContent = txt; pill.className = 'data-pill ' + cls; pill.title = tip;
}
async function liveQuote(sym) {
  const q = (await api('/api/quotes?symbols=' + encodeURIComponent(sym))).quotes[0];
  if (!q) throw new Error(`Tradier doesn't recognize ${sym}`);
  const price = q.last || (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.prevClose);
  if (!price) throw new Error(`Tradier has no price for ${sym}`);
  return {sym: q.symbol, name: q.name || q.symbol, price, chg: q.changePct ?? 0, prev: q.prevClose, bid: q.bid, ask: q.ask, iv: 0.3, live: true};
}
const chainKey = (sym, exp) => sym + '|' + ymd(exp);
async function loadChain(sym, exp) {
  const r = await api(`/api/chain?symbol=${encodeURIComponent(sym)}&expiration=${ymd(exp)}`);
  const map = new Map();
  for (const o of r.options) {
    if (o.iv > 5) o.iv /= 100; // guard against a percentage-style IV
    const k = o.kind + o.strike, prev = map.get(k);
    if (prev && (prev.root === sym || o.root !== sym)) continue; // prefer the standard root when roots overlap
    map.set(k, o);
  }
  const c = {map, strikes: [...new Set([...map.values()].map(o => o.strike))].sort((a, b) => a - b)};
  LIVE.chains.set(chainKey(sym, exp), c);
  return c;
}
const chainOf = (sym, exp) => exp ? LIVE.chains.get(chainKey(sym, exp)) : null;
const chainOpt = (sym, exp, kind, K) => chainOf(sym, exp)?.map.get(kind + K) || null;
const optMid = o => o.bid > 0 && o.ask > 0 ? (o.bid + o.ask) / 2 : o.last > 0 ? o.last : null;
function snapK(sym, exp, K) {
  const s = chainOf(sym, exp)?.strikes;
  return s && s.length ? s.reduce((b, k) => Math.abs(k - K) < Math.abs(b - K) ? k : b, s[0]) : K;
}
function atmIV(c, S) {
  if (!c.strikes.length) return null;
  const k = c.strikes.reduce((b, x) => Math.abs(x - S) < Math.abs(b - S) ? x : b, c.strikes[0]);
  const ivs = ['C', 'P'].map(t => c.map.get(t + k)?.iv).filter(v => v > 0);
  return ivs.length ? ivs.reduce((a, b) => a + b) / ivs.length : null;
}
async function loadLiveSymbol(sym) {
  const [q, r] = await Promise.all([liveQuote(sym), api('/api/expirations?symbol=' + encodeURIComponent(sym))]);
  const exps = r.expirations.map(parseYmd).filter(d => d > Date.now());
  if (!exps.length) throw new Error(`${q.sym} has no listed options`);
  EXPS = exps;
  const e0 = EXPS[expIdxForDays(30)];
  const [c] = await Promise.all([loadChain(q.sym, e0), loadChain(q.sym, laterExp(e0))]);
  q.iv = atmIV(c, q.price) || 0.3;
  return q;
}

/* MetaTrader 5: forex, metals and CFDs from the user's own terminal, through the StrikeLab Bridge EA (server.js "MetaTrader
   5 bridge"). FX.syms is the terminal's Market Watch; those symbols' bars and prices come from MetaTrader, with or without Tradier. */
const FX = {st: null, syms: new Map(), onStatus: null};
const fxSym = s => !!s && FX.syms.has(s);
const fxDigits = s => s ? FX.syms.get(s)?.digits : undefined;
const fxOn = () => !!FX.st?.connected;
async function fxLoad(lite) {
  try {
    const r = await api('/api/mt5/status' + (lite ? '?lite=1' : ''));
    if (!lite) FX.syms = new Map(r.symbols.map(x => [x.sym, x]));
    FX.st = {...FX.st, ...r};
  } catch { if (!lite) { FX.st = null; FX.syms = new Map(); } }
  return FX.st;
}
function fxStatusEvent(on) {
  if (on == null || !FX.st || FX.st.connected === on) return;
  FX.st.connected = on;
  if (on) fxLoad().then(() => FX.onStatus?.()); else FX.onStatus?.();
}
// Forex quotes count pips (the 4th decimal, the 2nd for yen pairs); metals, indices and other CFDs count points.
// Brokers (LHFX among them) put metals on the forex calculation mode too, so those are left out by name and folder.
const fxForex = i => !/^X(AU|AG|PT|PD)/.test(i.sym || i.mt || '') && !/metal/i.test(i.path || '') && (i.calc === 0 || i.calc === 5 || /^(fx|forex)/i.test(i.path || ''));
const fxPip = i => fxForex(i) && (i.digits === 3 || i.digits === 5) ? i.point * 10 : i.point;
const fxUnit = i => fxForex(i) ? 'pip' : 'point';
const fxPipValue = i => i?.tickValue > 0 && i.tickSize > 0 ? i.tickValue * fxPip(i) / i.tickSize : null; // account currency, per lot
// The FX day runs from the 5 pm New York close, so a bar's date (and minute, from 0) is New York time plus 7 hours.
const fxInfo = ms => ({...etInfo(ms + 7 * 36e5), fx: true});
const fxTrading = ms => { const e = etInfo(ms); return !(e.wd === 'Sat' || (e.wd === 'Fri' && e.min >= 1020) || (e.wd === 'Sun' && e.min < 1020)); };
// The four main sessions, by each city's own clock (so their daylight saving is right).
const FX_SESS = [['Sydney', 'Australia/Sydney', 7, 16], ['Tokyo', 'Asia/Tokyo', 9, 18], ['London', 'Europe/London', 8, 17], ['New York', 'America/New_York', 8, 17]];
const FX_TZF = {};
function tzClock(ms, tz) {
  const f = FX_TZF[tz] || (FX_TZF[tz] = new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit'}));
  const p = Object.fromEntries(f.formatToParts(ms).map(x => [x.type, x.value]));
  return {min: +p.hour * 60 + +p.minute, wd: p.weekday};
}
const fxSessions = ms => FX_SESS.map(([name, tz, a, z]) => {
  const c = tzClock(ms, tz), from = ms - ms % 6e4 - (c.min - a * 60) * 6e4;
  return {name, tz, from, to: from + (z - a) * 36e5, open: fxTrading(ms) && !['Sat', 'Sun'].includes(c.wd) && c.min >= a * 60 && c.min < z * 60};
});
const fxNote = () => fxOn() ? `MetaTrader 5${FX.st.term?.company ? ` (${FX.st.term.company})` : ''}: bid prices and tick volume, streaming.` : 'From MetaTrader 5 (the bridge isn’t connected now).';
const FX_IV = {'1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '4h': '4h', D: 'daily', W: 'weekly', M: 'monthly'};
const chIv = (sym, tf) => fxSym(sym) ? [FX_IV[tf], 0, true] : CH_TF[tf]; // [interval, minutes to build from 15m bars, MetaTrader]

/* ============ streaming (Server-Sent Events from the local server) ============ */
// Each page says which symbols it wants prices for and which account's order updates it wants;
// the connection is reopened (debounced) whenever that changes.
const STREAM = {es: null, key: '', t: 0, ticks: new Map(), state: null, onQuotes: null};
const streamOn = kind => !!STREAM.state && !['unavailable', 'error'].includes(STREAM.state[kind]?.state);
const priceStreaming = () => STREAM.es?.readyState === 1 && STREAM.state?.prices?.state === 'streaming';
function streamWant(symbols, account, onQuotes, flow = false) {
  STREAM.onQuotes = onQuotes || null;
  if ((!LIVE.on && !FX.syms.size) || typeof EventSource !== 'function') return;
  const syms = [...new Set(symbols.filter(s => s && (streamOn('prices') || fxSym(s))))].sort().slice(0, 100); // MetaTrader symbols come from the bridge
  const acct = streamOn('orders') ? account || '' : '';
  const fl = flow && streamOn('prices');
  const key = syms.join(',') + '|' + acct + '|' + fl;
  if (key === STREAM.key) return;
  STREAM.key = key;
  clearTimeout(STREAM.t);
  STREAM.t = setTimeout(() => {
    STREAM.es?.close(); STREAM.es = null;
    if (!syms.length && !acct && !fl) return;
    const es = STREAM.es = new EventSource('/api/stream?' + new URLSearchParams({symbols: syms.join(','), ...(acct ? {account: acct} : {}), ...(fl ? {flow: '1'} : {})}));
    es.addEventListener('flow', e => FLOW.onLive?.(JSON.parse(e.data)));
    es.addEventListener('quotes', e => {
      const got = JSON.parse(e.data);
      for (const t of got) STREAM.ticks.set(t.symbol, t);
      STREAM.onQuotes?.(got.map(t => t.symbol));
    });
    es.addEventListener('order', e => onOrderEvent(JSON.parse(e.data)));
    es.addEventListener('status', e => { STREAM.state = JSON.parse(e.data); fxStatusEvent(STREAM.state.mt5); renderPill(); if ($('#acFoot')) $('#acFoot').textContent = acctFootText(); });
  }, 300);
}
// Calls fn at most once per ms, trailing.
function throttled(fn, ms) {
  let t = 0, last = 0;
  return () => { if (!t) t = setTimeout(() => { t = 0; last = Date.now(); fn(); }, Math.max(0, last + ms - Date.now())); };
}
const tickPx = t => t.last ?? (t.bid > 0 && t.ask > 0 ? (t.bid + t.ask) / 2 : null);
const ORDER_NEWS = {filled: 'filled', partially_filled: 'partly filled', canceled: 'canceled', rejected: 'rejected', expired: 'expired'};
function onOrderEvent(ev) {
  const news = ORDER_NEWS[ev.status];
  if (news) toast(`Order #${ev.id} ${news}${/filled/.test(ev.status) && ev.avgFill != null ? ` at ${money(Math.abs(ev.avgFill), 2)}${ev.avgFill < 0 ? ' credit' : ''}` : ''}`);
  if (TK.done && String(TK.done.id) === String(ev.id) && $('#ticket').classList.contains('open')) { TK.done.status = ev.status; renderTicket(); }
  if ($('#acCards')) {
    refreshAccount();
    if (ev.status === 'filled') setTimeout(() => { if ($('#acCards')) { refreshAccount(); plLoad(true); } }, 3000); // positions can lag the fill by a moment
  }
}

/* ============ strategy library ============ */
// legs: [kind C|P|S, side +1 buy / -1 sell, strike offset in widths, qty, 1 = later expiration]
const LEVELS = ['Novice', 'Intermediate', 'Advanced', 'Expert'];
const RAW = [
  ['Long Call','Novice','Basic','bull','Pay a premium for the right to buy shares at the strike. Gains build as the stock climbs, and the premium is the most you can lose.',[['C',1,0]]],
  ['Long Put','Novice','Basic','bear','Pay a premium for the right to sell shares at the strike. Profits as the stock falls, with risk limited to the premium paid.',[['P',1,0]]],
  ['Covered Call','Novice','Income','neutral','Own the shares and sell a call above the market. The premium cushions small dips, but gains above the strike are given up.',[['S',1,0],['C',-1,1]]],
  ['Cash-Secured Put','Novice','Income','bull','Sell a put below the market while holding enough cash to buy the shares. Keep the premium if the stock stays above the strike.',[['P',-1,-1]]],
  ['Protective Put','Novice','Hedging','bull','Hold shares and buy a put under them as insurance. Upside stays open while the downside is floored at the put strike.',[['S',1,0],['P',1,-1]]],
  ['Bull Put Spread','Intermediate','Credit Spreads','bull','Sell a put and buy a cheaper put further down. You collect a credit and keep it if the stock finishes above the short strike.',[['P',-1,0],['P',1,-2]]],
  ['Bear Call Spread','Intermediate','Credit Spreads','bear','Sell a call and buy a higher call as protection. The credit is yours if the stock stays below the short strike.',[['C',-1,0],['C',1,2]]],
  ['Bull Call Spread','Intermediate','Debit Spreads','bull','Buy a call and sell a higher one to cut the cost. Both the reward and the risk are capped, and the spread pays most above the upper strike.',[['C',1,0],['C',-1,2]]],
  ['Bear Put Spread','Intermediate','Debit Spreads','bear','Buy a put and sell a lower put to lower the price of the trade. Pays most if the stock sinks below the lower strike.',[['P',1,0],['P',-1,-2]]],
  ['Iron Condor','Intermediate','Neutral','neutral','Combine a bull put spread with a bear call spread. The position earns its credit while the stock stays between the short strikes.',[['P',1,-4],['P',-1,-2],['C',-1,2],['C',1,4]]],
  ['Iron Butterfly','Intermediate','Neutral','neutral','Sell an at-the-money call and put, then buy wings on both sides. The best outcome is the stock pinned at the middle strike.',[['P',1,-3],['P',-1,0],['C',-1,0],['C',1,3]]],
  ['Long Call Butterfly','Intermediate','Neutral','neutral','Buy one low call, sell two middle calls and buy one high call. An inexpensive bet that the stock lands near the center.',[['C',1,-2],['C',-1,0,2],['C',1,2]]],
  ['Long Put Butterfly','Intermediate','Neutral','neutral','The put version of the butterfly: one high put bought, two middle puts sold, one low put bought.',[['P',1,2],['P',-1,0,2],['P',1,-2]]],
  ['Calendar Call Spread','Intermediate','Calendar Spreads','neutral','Sell a near-term call and buy a later call at the same strike. Profits from the front month decaying faster than the back month.',[['C',-1,0,1,0],['C',1,0,1,1]]],
  ['Calendar Put Spread','Intermediate','Calendar Spreads','neutral','Sell a near-term put and buy a longer-dated put at the same strike to harvest time decay.',[['P',-1,0,1,0],['P',1,0,1,1]]],
  ['Diagonal Call Spread','Intermediate','Calendar Spreads','bull','Buy a longer-dated call and sell a nearer, higher-strike call against it, like a covered call on a cheaper base.',[['C',1,-1,1,1],['C',-1,2,1,0]]],
  ['Diagonal Put Spread','Intermediate','Calendar Spreads','bear','Buy a longer-dated put and sell a nearer, lower-strike put against it for a bearish tilt with decay income.',[['P',1,1,1,1],['P',-1,-2,1,0]]],
  ['Long Straddle','Intermediate','Volatility','vol','Buy a call and a put at the same strike. Pays off on a large move in either direction, or a jump in volatility.',[['C',1,0],['P',1,0]]],
  ['Long Strangle','Intermediate','Volatility','vol','Buy an out-of-the-money call and an out-of-the-money put. Cheaper than a straddle, but the stock has to travel further.',[['C',1,2],['P',1,-2]]],
  ['Inverse Iron Butterfly','Intermediate','Volatility','vol','Buy the at-the-money straddle and sell wings to finance it. Profits from a breakout with capped risk and reward.',[['P',-1,-3],['P',1,0],['C',1,0],['C',-1,3]]],
  ['Inverse Iron Condor','Intermediate','Volatility','vol','Buy a strangle and sell further strikes against it. A defined-risk bet that the stock escapes the range.',[['P',-1,-4],['P',1,-2],['C',1,2],['C',-1,4]]],
  ['Short Call Butterfly','Intermediate','Volatility','vol','Sell the outer calls and buy two middle calls. Collects a small credit and profits if the stock moves away from the center.',[['C',-1,-2],['C',1,0,2],['C',-1,2]]],
  ['Short Put Butterfly','Intermediate','Volatility','vol','Sell the outer puts and buy two middle puts. Wins on a move away from the middle strike.',[['P',-1,2],['P',1,0,2],['P',-1,-2]]],
  ['Collar','Intermediate','Hedging','bull','Own shares, buy a protective put and pay for it by selling a covered call. The stock is boxed between the two strikes.',[['S',1,0],['P',1,-2],['C',-1,2]]],
  ['Short Call','Advanced','Naked','bear','Sell a call without owning the stock. Keep the premium if shares stay below the strike; losses are open-ended above it.',[['C',-1,1]]],
  ['Short Put','Advanced','Naked','bull','Sell a put without setting aside the cash. Keeps the premium above the strike but can lose heavily in a selloff.',[['P',-1,-1]]],
  ['Short Straddle','Advanced','Neutral','neutral','Sell a call and a put at the same strike. Maximum income if the stock stays still; exposed to big moves both ways.',[['C',-1,0],['P',-1,0]]],
  ['Short Strangle','Advanced','Neutral','neutral','Sell an out-of-the-money call and put. A wider profit zone than the straddle, with the same open-ended risk.',[['C',-1,2],['P',-1,-2]]],
  ['Long Call Condor','Advanced','Neutral','neutral','Four calls at ascending strikes: buy, sell, sell, buy. A broader, flatter version of the butterfly.',[['C',1,-3],['C',-1,-1],['C',-1,1],['C',1,3]]],
  ['Long Put Condor','Advanced','Neutral','neutral','Four puts at descending strikes: buy, sell, sell, buy. Profits if the stock settles in the middle band.',[['P',1,3],['P',-1,1],['P',-1,-1],['P',1,-3]]],
  ['Call Ratio Backspread','Advanced','Ratio Spreads','bull','Sell one call and buy two higher calls. Little cost to enter, with explosive upside if the stock rallies hard.',[['C',-1,0],['C',1,2,2]]],
  ['Put Ratio Backspread','Advanced','Ratio Spreads','bear','Sell one put and buy two lower puts. Built to profit from a sharp drop.',[['P',-1,0],['P',1,-2,2]]],
  ['Call Broken Wing','Advanced','Ratio Spreads','bull','A call butterfly with an uneven upper wing, often entered for a credit to remove risk below.',[['C',1,-2],['C',-1,0,2],['C',1,3]]],
  ['Put Broken Wing','Advanced','Ratio Spreads','bear','A put butterfly with a stretched lower wing, removing risk on the upside.',[['P',1,2],['P',-1,0,2],['P',1,-3]]],
  ['Inverse Call Broken Wing','Advanced','Ratio Spreads','vol','The reverse of the call broken wing: wins on a big move, loses near the middle strike.',[['C',-1,-2],['C',1,0,2],['C',-1,3]]],
  ['Inverse Put Broken Wing','Advanced','Ratio Spreads','vol','The reverse of the put broken wing: benefits from movement away from the middle.',[['P',-1,2],['P',1,0,2],['P',-1,-3]]],
  ['Covered Short Straddle','Advanced','Income','bull','Own shares and sell both a call and a put at the money for heavy premium income.',[['S',1,0],['C',-1,0],['P',-1,0]]],
  ['Covered Short Strangle','Advanced','Income','bull','Own shares and sell an out-of-the-money call and put around them.',[['S',1,0],['C',-1,2],['P',-1,-2]]],
  ['Short Call Condor','Advanced','Volatility','vol','Sell the outer calls and buy the inner ones. Profits if the stock breaks out of the range.',[['C',-1,-3],['C',1,-1],['C',1,1],['C',-1,3]]],
  ['Short Put Condor','Advanced','Volatility','vol','Sell the outer puts and buy the inner ones for a defined-risk breakout bet.',[['P',-1,3],['P',1,1],['P',1,-1],['P',-1,-3]]],
  ['Bull Call Ladder','Advanced','Ladders','neutral','A bull call spread with an extra short call above. Cheaper, but risk reopens if the stock runs too far.',[['C',1,0],['C',-1,2],['C',-1,4]]],
  ['Bear Call Ladder','Advanced','Ladders','vol','Sell a call and buy two higher calls. Earns on a quiet drop or a strong rally.',[['C',-1,0],['C',1,2],['C',1,4]]],
  ['Bull Put Ladder','Advanced','Ladders','vol','Sell a put and buy two lower puts. Benefits from a mild rise or a deep fall.',[['P',-1,0],['P',1,-2],['P',1,-4]]],
  ['Bear Put Ladder','Advanced','Ladders','neutral','A bear put spread with an extra short put below. Lower cost, with risk returning on a crash.',[['P',1,0],['P',-1,-2],['P',-1,-4]]],
  ['Jade Lizard','Advanced','Other','bull','Sell a put and a bear call spread. When the credit exceeds the call spread width there is no upside risk.',[['P',-1,-2],['C',-1,2],['C',1,4]]],
  ['Reverse Jade Lizard','Advanced','Other','bear','Sell a call and a bull put spread so the downside is protected by the long put.',[['C',-1,2],['P',-1,-2],['P',1,-4]]],
  ['Call Ratio Spread','Expert','Ratio Spreads','neutral','Buy one call and sell two higher calls. Profits up to the short strike, with open risk beyond it.',[['C',1,0],['C',-1,2,2]]],
  ['Put Ratio Spread','Expert','Ratio Spreads','neutral','Buy one put and sell two lower puts. Pays most at the short strike; exposed if the stock collapses.',[['P',1,0],['P',-1,-2,2]]],
  ['Long Synthetic Future','Expert','Synthetic','bull','Buy a call and sell a put at the same strike to mimic owning the shares.',[['C',1,0],['P',-1,0]]],
  ['Short Synthetic Future','Expert','Synthetic','bear','Sell a call and buy a put at the same strike to mimic a short stock position.',[['C',-1,0],['P',1,0]]],
  ['Synthetic Put','Expert','Synthetic','bear','Short the shares and buy a call to cap the risk, creating a put-like payoff.',[['S',-1,0],['C',1,0]]],
  ['Long Combo','Expert','Synthetic','bull','Buy an upper call and sell a lower put. Stock-like exposure with a flat zone between the strikes.',[['C',1,1],['P',-1,-1]]],
  ['Short Combo','Expert','Synthetic','bear','Sell an upper call and buy a lower put for bearish stock-like exposure.',[['C',-1,1],['P',1,-1]]],
  ['Strip','Expert','Volatility','vol','A straddle with an extra put: profits from big moves, more so to the downside.',[['C',1,0],['P',1,0,2]]],
  ['Strap','Expert','Volatility','vol','A straddle with an extra call: profits from big moves, more so to the upside.',[['C',1,0,2],['P',1,0]]],
  ['Long Guts','Expert','Volatility','vol','Buy an in-the-money call and an in-the-money put. Behaves like a strangle with higher cost and intrinsic value.',[['C',1,-2],['P',1,2]]],
  ['Short Guts','Expert','Volatility','neutral','Sell an in-the-money call and put for a large credit that pays if the stock stays between the strikes.',[['C',-1,-2],['P',-1,2]]],
  ['Double Diagonal','Expert','Calendar Spreads','neutral','Sell a near-term strangle and buy a further-dated, wider strangle. A calendar-flavored iron condor.',[['P',1,-3,1,1],['P',-1,-2,1,0],['C',-1,2,1,0],['C',1,3,1,1]]]
];
const DEFS = RAW.map(([name, level, group, outlook, desc, legs]) => ({name, level, group, outlook, desc, legs, slug: slugify(name)}));
const BY_SLUG = Object.fromEntries(DEFS.map(d => [d.slug, d]));
const OUTLOOK = {bull: ['Bullish', 't-bull'], bear: ['Bearish', 't-bear'], neutral: ['Neutral', 't-neu'], vol: ['Volatility', 't-vol']};

/* ============ positions & analysis ============ */
let legSeq = 0;
// Mark a leg to market: the chain's bid/ask mid and IV when live, the model otherwise.
function reprice(l, q) {
  l.custom = false;
  if (l.kind === 'S') { l.cost = q.price; return; }
  const o = q.live ? chainOpt(q.sym, l.exp, l.kind, l.K) : null, mid = o && optMid(o);
  l.quote = o;
  l.iv = o?.iv || ivFor(q, l.K);
  l.cost = mid ? +mid.toFixed(2) : Math.max(0.01, +bs(l.kind, q.price, l.K, Math.max(0, (l.exp - NOW) / YEAR), l.iv).toFixed(2));
}
// Like reprice, but a leg with a user-entered cost keeps it and only picks up the new quote and IV.
function remark(l, q) {
  if (!l.custom) return reprice(l, q);
  const o = q.live && l.kind !== 'S' ? chainOpt(q.sym, l.exp, l.kind, l.K) : null;
  if (o) { l.quote = o; if (o.iv) l.iv = o.iv; }
}
function makeLeg(q, kind, side, qty, K, exp) { const l = {id: ++legSeq, kind, side, qty, K, exp: kind === 'S' ? null : exp, iv: 0, cost: 0}; reprice(l, q); return l; }
function laterExp(e) { const t = +e + 27 * DAY; return EXPS.find(x => +x >= t) || EXPS[EXPS.length - 1]; }
function instantiate(def, q, e0, e1, u) {
  const step = strikeStep(q.price), snap = (K, e) => q.live ? snapK(q.sym, e, K) : K;
  const atm = q.live ? snapK(q.sym, e0, q.price) : roundTo(q.price, step);
  u = u || Math.max(1, Math.round(q.price * 0.012 / step));
  return def.legs.map(([k, s, o, n = 1, eo = 0]) => {
    const e = eo ? e1 : e0;
    return makeLeg(q, k, s, n, k === 'S' ? null : snap(+(atm + o * u * step).toFixed(2), e), e);
  });
}
// A leg can be excluded (l.off: left out of every figure) or closed (l.closed.price: its P/L is locked in at
// that price, and it no longer counts toward cost, value, greeks or expirations).
const isOpen = l => !l.off && !l.closed;
function firstExp(legs) { let m = null; for (const l of legs) if (l.kind !== 'S' && isOpen(l) && (!m || l.exp < m)) m = l.exp; return m || EXPS[expIdxForDays(30)]; }
function legVal(l, P, d, ivm) { return l.closed ? l.closed.price : l.kind === 'S' ? P : bs(l.kind, P, l.K, Math.max(0, (l.exp - d) / YEAR), l.iv * ivm); }
function pl(legs, P, d, ivm = 1) { let s = 0; for (const l of legs) if (!l.off) s += 100 * l.qty * l.side * (legVal(l, P, d, ivm) - l.cost); return s; }
function posValue(legs, P, d, ivm = 1) { let s = 0; for (const l of legs) if (isOpen(l)) s += 100 * l.qty * l.side * legVal(l, P, d, ivm); return s; }
// How many of the structure the position holds (2 iron condors: 2), so a contract value is per one of them.
const unitLots = legs => legs.filter(isOpen).map(l => Math.round(l.qty)).filter(n => n > 0).reduce((a, b) => gcdi(a, b), 0) || 1;
const netCost = legs => legs.reduce((s, l) => s + (isOpen(l) ? 100 * l.qty * l.side * l.cost : 0), 0);
const realized = legs => legs.reduce((s, l) => s + (l.closed && !l.off ? 100 * l.qty * l.side * (l.closed.price - l.cost) : 0), 0);

function analyze(legs, q, ivm = 1) {
  const d = firstExp(legs), S0 = q.price;
  const multi = legs.some(l => l.kind !== 'S' && isOpen(l) && +l.exp !== +d);
  const pts = new Set([0.01, S0 * 3, S0 * 4]);
  for (const l of legs) if (l.K) pts.add(l.K);
  if (multi) for (let i = 0; i <= 360; i++) pts.add(S0 * Math.exp(-2.4 + 4.8 * i / 360));
  const xs = [...pts].sort((a, b) => a - b), ys = xs.map(x => pl(legs, x, d, ivm)), n = xs.length;
  const slope = (ys[n - 1] - ys[n - 2]) / (xs[n - 1] - xs[n - 2]);
  const maxProfit = slope > 0.5 ? Infinity : Math.max(...ys);
  const maxLoss = slope < -0.5 ? -Infinity : Math.min(...ys);
  const bes = [];
  for (let i = 0; i < n - 1; i++) { const a = ys[i], b = ys[i + 1]; if ((a < 0 && b > 0) || (a > 0 && b < 0)) bes.push(xs[i] + (xs[i + 1] - xs[i]) * (-a) / (b - a)); }
  // chance of profit at the first expiration under a lognormal model
  const T = Math.max(0, (d - NOW) / YEAR), v = q.iv * ivm, sd = v * Math.sqrt(T), mu = Math.log(S0) + (RATE - v * v / 2) * T;
  const cdf = x => sd < 1e-9 ? (x >= S0 ? 1 : 0) : ncdf((Math.log(x) - mu) / sd);
  const bounds = [0, ...bes, Infinity];
  let pop = 0;
  for (let i = 0; i < bounds.length - 1; i++) {
    const lo = bounds[i], hi = bounds[i + 1];
    const mid = hi === Infinity ? Math.max(lo * 1.5, S0 * 5) : lo === 0 ? hi / 2 : (lo + hi) / 2;
    if (pl(legs, mid, d, ivm) > 0) pop += (hi === Infinity ? 1 : cdf(hi)) - (lo === 0 ? 0 : cdf(lo));
  }
  return {d, maxProfit, maxLoss, bes, pop, net: netCost(legs), realized: realized(legs)};
}
function sumGreeks(legs, q, ivm) {
  const g = {delta: 0, gamma: 0, theta: 0, vega: 0, rho: 0};
  for (const l of legs) {
    if (!isOpen(l)) continue;
    const m = 100 * l.qty * l.side;
    if (l.kind === 'S') { g.delta += m; continue; }
    const x = bsGreeks(l.kind, q.price, l.K, Math.max(0, (l.exp - NOW) / YEAR), l.iv * ivm);
    for (const k in g) g[k] += m * x[k];
  }
  return g;
}

/* ============ reference payoff (library cards) ============ */
const REF_Q = {sym: 'REF', price: 100, iv: 0.3};
const refCache = {};
function refInfo(def) {
  if (refCache[def.slug]) return refCache[def.slug];
  const e0 = at16(addDays(NOW, 30)), e1 = at16(addDays(NOW, 58));
  const legs = instantiate(def, REF_Q, e0, e1, 4 / strikeStep(REF_Q.price)); // 4-point strike spacing
  const a = analyze(legs, REF_Q);
  const strikes = [...new Set(legs.filter(l => l.K).map(l => l.K))].sort((x, y) => x - y);
  const letter = k => 'ABCD'[strikes.indexOf(k)];
  const steps = def.legs.map(([k, s, , n = 1, eo = 0], i) => {
    if (k === 'S') return `${s > 0 ? 'Buy' : 'Short'} ${n * 100} shares`;
    const noun = (k === 'C' ? 'call' : 'put') + (n > 1 ? 's' : '');
    return `${s > 0 ? 'Buy' : 'Sell'} ${n > 1 ? n : 'a'} ${noun} at strike ${letter(legs[i].K)}${eo ? ' (later expiration)' : ''}`;
  });
  return (refCache[def.slug] = {legs, a, steps, unlP: a.maxProfit === Infinity, unlL: a.maxLoss === -Infinity,
    markers: strikes.map(k => ({x: k, label: letter(k)}))});
}
function tagsHTML(def) {
  const r = refInfo(def), o = OUTLOOK[def.outlook];
  return `<div class="tags"><span class="tag ${o[1]}">${o[0]}</span><span class="tag ${r.unlP ? 't-good' : 't-warn'}">${r.unlP ? 'Unlimited profit' : 'Capped profit'}</span><span class="tag ${r.unlL ? 't-bad' : 't-good'}">${r.unlL ? 'Unlimited loss' : 'Capped loss'}</span></div>`;
}
let svgSeq = 0;
function payoffSVG(legs, lo, hi, w, h, o = {}) {
  const d = firstExp(legs), N = 140, xs = [], ys = [];
  for (let i = 0; i <= N; i++) { const x = lo + (hi - lo) * i / N; xs.push(x); ys.push(pl(legs, x, d, 1)); }
  let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys); const pad = (y1 - y0) * 0.14 || 1; y0 -= pad; y1 += pad;
  const X = x => (x - lo) / (hi - lo) * w, Y = y => (y1 - y) / (y1 - y0) * h;
  const line = xs.map((x, i) => (i ? 'L' : 'M') + X(x).toFixed(1) + ' ' + Y(ys[i]).toFixed(1)).join('');
  const z = +Y(0).toFixed(1), id = 'ps' + (++svgSeq);
  const area = line + `L${w} ${z}L0 ${z}Z`;
  const vl = (x, cls) => `<line x1="${X(x).toFixed(1)}" x2="${X(x).toFixed(1)}" y1="0" y2="${h}" class="${cls}"/>`;
  const marks = (o.markers || []).map(m => vl(m.x, 'mk') + `<text x="${X(m.x).toFixed(1)}" y="${h - 4}" class="mkl">${m.label}</text>`).join('')
    + (o.spot ? vl(o.spot, 'spt') : '') + [].concat(o.target || []).map(t => vl(t, 'tgt')).join('');
  return `<svg class="payoff" viewBox="0 0 ${w} ${h}" role="img" aria-label="Profit and loss at expiration"><defs>
<clipPath id="${id}a"><rect width="${w}" height="${z}"/></clipPath><clipPath id="${id}b"><rect y="${z}" width="${w}" height="${Math.max(0, h - z)}"/></clipPath>
<linearGradient id="${id}g" x1="0" y1="0" x2="0" y2="${z}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#16b851" stop-opacity=".55"/><stop offset="1" stop-color="#16b851" stop-opacity=".04"/></linearGradient>
<linearGradient id="${id}r" x1="0" y1="${z}" x2="0" y2="${h}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#d11f3c" stop-opacity=".04"/><stop offset="1" stop-color="#d11f3c" stop-opacity=".6"/></linearGradient></defs>
<path d="${area}" fill="url(#${id}g)" clip-path="url(#${id}a)"/><path d="${area}" fill="url(#${id}r)" clip-path="url(#${id}b)"/>${marks}
<line x1="0" x2="${w}" y1="${z}" y2="${z}" class="zero"/><path d="${line}" class="pl-up" clip-path="url(#${id}a)"/><path d="${line}" class="pl-dn" clip-path="url(#${id}b)"/></svg>`;
}
const refSVG = (def, w = 300, h = 140) => payoffSVG(refInfo(def).legs, 64, 136, w, h, {markers: refInfo(def).markers});

/* ============ heatmap ============ */
// Trading sessions (9:30 am–4:00 pm New York) left before the expiration close. Holidays aren't modeled.
function sessionsLeft(end) {
  const out = [];
  for (let d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate()); d <= end; d = addDays(d, 1)) {
    if (!isWeekday(d)) continue;
    const open = +nyTime(d, 9, 30), a = Math.max(open, +NOW), b = Math.min(+at16(d), +end);
    if (b > a) out.push([a, b, open]);
  }
  return out;
}
// Heatmap and graph columns: one per trading day, or, with three sessions or fewer left, times of day
// (marked .intraday): now, then round marks counted from the open, each session's close, and the expiration.
const COL_STEPS = [1, 2, 3, 5, 10, 15, 30, 60, 130, 195, 390]; // minutes; 130 and 195 split the 6.5-hour session evenly
function dateCols(end, max) {
  const ss = sessionsLeft(end);
  if (ss.length && ss.length <= clamp(Math.floor(max / 5), 1, 3)) {
    let out;
    for (const s of COL_STEPS) {
      const first = ss[0][0], gap = s * 3e4; // skip a mark within half a step of the first column
      out = [Math.floor(first / 6e4) * 6e4];
      for (const [a, b, open] of ss) {
        for (let t = open; t < b; t += s * 6e4) if (a === first ? t > a + gap : t >= a) out.push(t);
        out.push(b);
      }
      if (out.length <= max) break;
    }
    out = out.map(t => new Date(t));
    out.intraday = true;
    return out;
  }
  const endD = at16(end), days = [];
  for (let x = at16(NOW); x <= endD; x = at16(addDays(x, 1))) if (isWeekday(x)) days.push(x);
  if (!days.length || +days[days.length - 1] !== +endD) days.push(endD);
  if (days.length <= max) return days;
  const out = [];
  for (let i = 0; i < max; i++) out.push(days[Math.round(i * (days.length - 1) / (max - 1))]);
  return out;
}
const fmtTime = d => d.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'}).replace(/\s+/, '').toLowerCase();
const colName = c => B.cols.intraday ? fmtDate(c) + ' ' + fmtTime(c) : fmtDate(c);
function heat(v, hi, lo) {
  if (v > 0.5 && hi > 0) return `rgba(20,178,76,${(0.16 + 0.74 * Math.min(1, v / hi)).toFixed(3)})`;
  if (v < -0.5 && lo < 0) return `rgba(206,26,56,${(0.16 + 0.74 * Math.min(1, v / lo)).toFixed(3)})`;
  return 'rgb(var(--ink-c) / .05)';
}
function heatmap(legs, q, o) {
  const cols = dateCols(firstExp(legs), o.maxCols), S0 = q.price, n = o.rows, prices = [];
  for (let i = 0; i < n; i++) prices.push(S0 * (1 + o.range / 100 * (1 - 2 * i / (n - 1))));
  const vals = prices.map(p => cols.map(c => pl(legs, p, c, o.ivm)));
  let hi = 0, lo = 0;
  for (const r of vals) for (const v of r) { if (v > hi) hi = v; if (v < lo) lo = v; }
  const net = Math.abs(o.a.net), risk = o.a.maxLoss === -Infinity ? null : Math.abs(Math.min(0, o.a.maxLoss)), lots = unitLots(legs);
  const cell = (v, p, c) => {
    if (o.unit === 'pct') return net > 0.5 ? Math.round(v / net * 100) + '%' : '—';
    if (o.unit === 'value') return compact(posValue(legs, p, c, o.ivm));
    if (o.unit === 'contract') { const cv = posValue(legs, p, c, o.ivm) / 100 / lots; return Math.abs(cv) < 0.005 ? '0' : cv.toFixed(2); }
    if (o.unit === 'risk') return risk ? Math.round(v / risk * 100) + '%' : '—';
    return compact(v);
  };
  const group = (key, label) => { const g = []; for (const c of cols) { const k = key(c), m = g[g.length - 1]; if (m && m.k === k) m.n++; else g.push({k, n: 1, label: label(c)}); } return g; };
  const ths = (gs, cls) => gs.map(g => `<th colspan="${g.n}" class="${cls}">${g.label}</th>`).join('');
  const months = ths(group(c => c.getFullYear() * 12 + c.getMonth(), c => MONTHS[c.getMonth()]), 'mon'), day = c => `${c.getDate()}<small>${WD[c.getDay()]}</small>`;
  // Near expiration the columns are times of day, grouped under their date.
  const head = cols.intraday
    ? `<tr><th rowspan="3"></th>${months}</tr><tr>${ths(group(ymd, day), 'day')}</tr><tr>${cols.map(c => `<th class="tm">${fmtTime(c)}</th>`).join('')}</tr>`
    : `<tr><th rowspan="2"></th>${months}</tr><tr>${cols.map(c => `<th class="day">${day(c)}</th>`).join('')}</tr>`;
  let h = `<table class="hm${o.mini ? ' mini' : ''}"><thead>${head}</thead><tbody>`;
  // Show cents once rows are less than a dollar apart (tight ranges near expiration).
  const rowStep = S0 * 2 * o.range / 100 / (n - 1), pdp = S0 < 100 || rowStep < 1 ? 2 : 0;
  prices.forEach((p, i) => {
    const ch = (p / S0 - 1) * 100;
    h += `<tr${i === (n - 1) / 2 ? ' class="spot"' : ''}><th class="px">${money(p, pdp)}<small>${Math.abs(ch) < 0.005 ? '0%' : signPct(ch, o.range < 1 ? 2 : Math.abs(ch) < 10 ? 1 : 0)}</small></th>`
      + vals[i].map((v, j) => `<td style="background:${heat(v, hi, lo)}">${cell(v, p, cols[j])}</td>`).join('') + '</tr>';
  });
  return h + '</tbody></table>';
}

/* ============ builder ============ */
const B = {q: null, def: null, name: '', legs: [], ivm: 1, range: null, unit: 'pl', mode: 'table', dateIdx: 0, a: null, cols: [], g: null, rul: null, qtyLink: true};
let lastSym = 'SPY', pendingLegs = null, routeSeq = 0;
const maxCols = () => innerWidth < 640 ? 9 : innerWidth < 1100 ? 14 : 19;
// About two standard deviations of the move expected by the front expiration; tenths of a percent below 2%.
function autoRange() {
  const T = Math.max(1 / (365 * 24), (firstExp(B.legs) - NOW) / YEAR), r = B.q.iv * B.ivm * Math.sqrt(T) * 200;
  return r < 2 ? clamp(Math.round(r * 10) / 10, 0.3, 2) : clamp(Math.round(r * 2) / 2, 2, 60);
}
const curRange = () => B.range ?? autoRange();

function pageBuild(slug, sym) {
  buildPage(slug, sym, routeSeq);
  return () => { clearInterval(B.poll); B.poll = 0; };
}
async function buildPage(slug, sym, seq) {
  const def = BY_SLUG[slug] || null, pending = pendingLegs;
  let q = quote(sym || lastSym);
  pendingLegs = null; EXPS = SIM_EXPS;
  if (LIVE.on) {
    app.innerHTML = `<section class="wrap builder"><div class="empty"><h3>Loading ${esc(q.sym)} from Tradier…</h3><p>Quote, expirations and option chain.</p></div></section>`;
    try { q = await loadLiveSymbol(q.sym); }
    catch (e) { EXPS = SIM_EXPS; toast(`${e.message}. Showing simulated prices.`); }
    if (seq !== routeSeq) return; // the user navigated away while this loaded
  }
  lastSym = q.sym;
  Object.assign(B, {q, def, name: def ? def.name : 'Custom Strategy', ivm: 1, range: null, dateIdx: 0, expSel: null, updated: q.live ? new Date() : null, pollErr: false, pollN: 0, saved: pending?.saved || null});
  if (pending) {
    B.legs = pending.legs; B.name = pending.name;
    for (const l of B.legs) {
      if (l.kind !== 'S') { l.exp = nearestExp(l.exp); if (!l.custom) l.K = snapK(q.sym, l.exp, l.K); }
      remark(l, q);
    }
  }
  else if (def) { const e0 = EXPS[expIdxForDays(30)]; B.legs = instantiate(def, q, e0, laterExp(e0)); }
  else B.legs = [];
  document.title = `${B.name} on ${q.sym} — StrikeLab`;
  app.innerHTML = `<section class="builder wrap">
  <div class="b-top">
    <div class="b-title"><h1 id="bName"></h1><button class="icon-btn" data-act="toggle-mega" title="Choose a different strategy">Change &#9662;</button></div>
    <div class="b-actions">
      <div class="dd"><button class="btn sm blue" data-act="dd">Add +</button><div class="dd-panel">
        <button data-add="C,1">Buy Call</button><button data-add="C,-1">Sell Call</button><button data-add="P,1">Buy Put</button><button data-add="P,-1">Sell Put</button><button data-add="S,1">Buy 100 Shares</button><button data-add="S,-1">Short 100 Shares</button>
      </div></div>
      <div class="dd"><button class="btn sm blue" data-act="dd" id="posBtn">Positions</button><div class="dd-panel wide" id="posPanel"></div></div>
      <button class="btn sm green" data-act="trade" id="tradeBtn" hidden>Trade</button>
      <button class="btn sm blue" data-act="save">Save Trade</button>
      <a class="btn sm blue" href="#/saved" id="savedBtn" title="Your saved trades, open and expired, with how each has done">Saved</a>
    </div>
  </div>
  <div class="sv-bar" id="svBar" hidden></div>
  <div class="b-quote">
    ${sbHtml('tkr', q.sym, 'aria-label="Ticker symbol"', 'tkr-dd')}
    <span class="px" id="px"></span><span class="chg" id="chg"></span>
    <span class="muted sim" id="qSrc"></span>
  </div>
  <div class="lbl"><span id="expWord">EXPIRATION</span>: <b id="dteLbl"></b></div>
  <div class="exp-strip" id="expStrip"></div>
  <div class="lbl">STRIKES: <span class="lbl-hint" id="rulerHint"></span></div>
  <div class="ruler" id="ruler"></div>
  <div class="stats" id="stats"></div>
  <div class="greeks" id="greeks"></div>
  <div id="view"></div>
  <div class="sliders">
    <label>Price range: <b id="rangeLbl"></b><input type="range" id="rangeIn" min="0.2" max="60" step="0.1"></label>
    <label>Implied volatility: <b id="ivLbl"></b><input type="range" id="ivIn" min="0.2" max="3" step="0.05" value="1"></label>
    <label id="dateWrap" hidden>Dashed curve date: <b id="dateLbl"></b><input type="range" id="dateIn" min="0" value="0"></label>
  </div>
  <div class="toolbar">
    <div class="seg" id="modeSeg"><button data-mode="table">Table</button><button data-mode="graph">Graph</button></div>
    <div class="seg" id="unitSeg"><button data-unit="pl">Profit / Loss $</button><button data-unit="pct">Profit / Loss %</button><button data-unit="value">Position Value</button><button data-unit="contract" title="What one of this structure is worth per share, the price you'd enter to close it. Negative: a credit you'd pay back.">Contract Value</button><button data-unit="risk">% of Max Risk</button></div>
  </div>
  <div class="about" id="about"></div>
</section>`;
  renderSaved(); trLoad();
  updateBuilder(true);
  if (q.live) { refineLegs(); clearInterval(B.poll); B.poll = setInterval(pollLive, 5000); }
}

// Load chains for leg expirations that aren't cached yet, then snap and re-price those legs.
async function refineLegs() {
  if (!B.q?.live) return;
  // the selected expiration too, even with no legs on it, for the ruler's open-interest bars
  const sym = B.q.sym, exps = [...B.legs.filter(l => l.kind !== 'S').map(l => l.exp), curExp()];
  const need = [...new Set(exps.filter(e => !chainOf(sym, e)).map(e => +e))];
  if (!need.length) return;
  try { await Promise.all(need.map(t => loadChain(sym, new Date(t)))); }
  catch (e) { return toast('Could not load the option chain: ' + e.message); }
  if (B.q?.sym !== sym || !$('#ruler')) return;
  for (const l of B.legs) if (l.kind !== 'S' && !l.custom) { l.K = snapK(sym, l.exp, l.K); reprice(l, B.q); }
  updateBuilder(true);
}
async function pollLive() {
  if (document.hidden || !B.q?.live || B.dragging || $('#ticket').classList.contains('open') || $('#posPanel')?.contains(document.activeElement)) return;
  if (priceStreaming() && ++B.pollN % 6) return; // prices stream in; IV and greeks still refresh every 30 s
  const sym = B.q.sym, exps = [...new Set(B.legs.filter(l => l.kind !== 'S').map(l => +l.exp))];
  try {
    const [q] = await Promise.all([liveQuote(sym), ...exps.map(t => loadChain(sym, new Date(t)))]);
    if (B.q?.sym !== sym || !$('#ruler') || B.dragging) return;
    Object.assign(B.q, {price: q.price, chg: q.chg, prev: q.prev, bid: q.bid, ask: q.ask});
    for (const l of B.legs) remark(l, B.q);
    B.updated = new Date(); B.pollErr = false;
    renderRuler(); updateBuilder(false);
  } catch (e) {
    if (!B.pollErr) toast('Live update failed: ' + e.message);
    B.pollErr = true;
  }
}
// Streamed prices: the underlying's quote and each leg's bid/ask (IV comes from the chain poll).
const eventsAccount = () => ACCT.id || TK.account || lsGet(ACCT_KEY) || null;
function builderStream() {
  streamWant(B.q?.live ? [B.q.sym, ...B.legs.map(l => l.quote?.symbol)] : [], eventsAccount(), builderOnQuotes);
}
function builderOnQuotes() {
  const q = B.q;
  if (!q?.live) return;
  const t = STREAM.ticks.get(q.sym);
  if (t) {
    const px = tickPx(t);
    if (px) q.price = px;
    if (t.bid != null) q.bid = t.bid;
    if (t.ask != null) q.ask = t.ask;
    if (t.prevClose) q.prev = t.prevClose;
    if (q.prev) q.chg = (q.price - q.prev) / q.prev * 100;
  }
  for (const l of B.legs) {
    const x = l.quote?.symbol && STREAM.ticks.get(l.quote.symbol);
    if (x) for (const k of ['bid', 'ask', 'last']) if (x[k] != null) l.quote[k] = x[k];
  }
  B.streamAt = new Date();
  if ($('#ticket').classList.contains('open')) ticketQuotes(); else builderRender();
}
const builderRender = throttled(() => {
  if (!B.q?.live || !$('#ruler') || B.dragging || $('#ticket').classList.contains('open') || $('#posPanel')?.contains(document.activeElement)) return;
  for (const l of B.legs) remark(l, B.q);
  B.updated = B.streamAt || new Date();
  renderRuler(); updateBuilder(false);
}, 1000);

// Time to expiration: hours and minutes on expiration day, otherwise days.
function timeLeft(e) {
  const ms = e - NOW;
  if (ms <= 0) return 'expired';
  if (dte(e) > 0) return dte(e) + 'd';
  const m = Math.ceil(ms / 6e4), h = Math.floor(m / 60);
  return h ? h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '') : m + 'm';
}
function updateBuilder(full) {
  NOW = new Date();
  const q = B.q;
  $('#bName').textContent = B.name;
  renderSavedBar();
  $('#posBtn').textContent = `Positions (${B.legs.length})`;
  $('#tradeBtn').hidden = !canTrade();
  $('#px').textContent = money(q.price, 2);
  $('#chg').innerHTML = `<span class="${q.chg >= 0 ? 'up' : 'dn'}">${signPct(q.chg, 2)}<br>${q.chg >= 0 ? '+' : '-'}$${Math.abs(q.price * q.chg / 100).toFixed(2)}</span>`;
  const src = $('#qSrc');
  const streaming = q.live && priceStreaming();
  src.innerHTML = q.live
    ? `<span class="${LIVE.delayed ? 'warn' : 'up'}">&#9679;</span> Tradier ${LIVE.delayed ? 'sandbox · ~15 min delayed' : 'live'}${streaming ? ' · streaming' : ''}${B.updated ? ' · updated ' + B.updated.toLocaleTimeString() : ''} · ${esc(q.name)}`
    : `&#9679; Simulated quote · ${esc(q.name)}`;
  src.title = !q.live ? 'Prices come from a pricing model, not a market feed'
    : streaming ? 'Quote and leg prices stream from Tradier as they change; implied volatility refreshes every 30 seconds'
    : 'Quotes and option chains from Tradier, refreshed every 5 seconds';
  B.a = B.legs.length ? analyze(B.legs, q, B.ivm) : null;
  const fe = B.legs.some(l => l.kind !== 'S' && !l.closed) ? firstExp(B.legs) : curExp(), exps = legExps();
  $('#expWord').textContent = exps.length > 1 ? 'EXPIRATIONS' : 'EXPIRATION';
  $('#dteLbl').textContent = exps.length > 1 ? exps.map(timeLeft).join(', ') : timeLeft(fe);
  const r = curRange();
  $('#rangeIn').value = r; $('#rangeLbl').textContent = '±' + r + '%';
  $('#ivIn').value = B.ivm; $('#ivLbl').textContent = (q.iv * B.ivm * 100).toFixed(1) + '% (base ' + (q.iv * 100).toFixed(1) + '%)';
  $$('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === B.mode));
  $$('#unitSeg button').forEach(b => b.classList.toggle('on', b.dataset.unit === B.unit));
  $('#unitSeg').classList.toggle('dim', B.mode === 'graph');
  if (full) { renderExpStrip(); renderRuler(); renderAbout(); }
  renderStats(); renderView(); renderPositions();
  builderStream();
}

// Calendars and diagonals: each expiration in use gets a color, and one of them is selected.
// The expiration strip moves the selected expiration's legs.
const EXP_COLORS = ['#2f6fe4', '#8a3ffc', '#e2622a', '#13a39a', '#d6458f', '#b8961e'];
const legExps = () => [...new Set(B.legs.filter(l => l.kind !== 'S' && !l.closed).map(l => +l.exp))].sort((a, b) => a - b);
const expColor = (t, exps = legExps()) => EXP_COLORS[Math.max(0, exps.indexOf(+t)) % EXP_COLORS.length];
// With no option legs the strip keeps the date picked, so new legs (Add +) and the open-interest bars use it.
function selExp() {
  const exps = legExps();
  if (!exps.length) return EXPS.some(e => +e === B.expSel) ? B.expSel : null;
  if (!exps.includes(B.expSel)) B.expSel = exps[0] ?? null;
  return B.expSel;
}
const curExp = () => EXPS.find(e => +e === selExp()) || firstExp(B.legs); // where new legs go
function renderExpStrip() {
  const el = $('#expStrip'), exps = legExps(), multi = exps.length > 1, sel = selExp();
  const groups = [];
  EXPS.forEach((e, i) => { const k = e.getFullYear() * 12 + e.getMonth(), g = groups[groups.length - 1]; if (g && g.k === k) g.items.push(i); else groups.push({k, e, items: [i]}); });
  const day = i => {
    const t = +EXPS[i], g = exps.indexOf(t), used = g >= 0 || (!exps.length && t === sel);
    const cls = !multi ? (used ? 'on' : '') : used ? 'grp' + (t === sel ? ' sel' : '') : '';
    const tip = `${fmtDate(EXPS[i])} · ${dte(EXPS[i])} days` + (!multi ? '' : !used ? ` · move the ${fmtDate(new Date(sel))} legs here` : t === sel ? ' · selected: pick another date to move these legs' : ' · select these legs');
    return `<button data-exp="${i}" class="${cls}"${multi && used ? ` style="--g:${EXP_COLORS[g % EXP_COLORS.length]}"` : ''} title="${tip}">${EXPS[i].getDate()}</button>`;
  };
  el.innerHTML = groups.map(g => `<div class="exp-group"><div class="exp-month">${MONTHS[g.e.getMonth()]}${g.e.getFullYear() !== NOW.getFullYear() ? " '" + String(g.e.getFullYear()).slice(2) : ''}</div><div class="exp-days">${g.items.map(day).join('')}</div></div>`).join('');
  const on = el.querySelector('.on, .sel');
  if (on) el.scrollLeft = on.offsetLeft - el.clientWidth / 2 + 20;
}
function selectExp(t) { B.expSel = t; renderExpStrip(); renderRuler(); }
// One expiration: every leg moves to the date. Several: a date in use selects those legs; any other date moves them there.
function setExp(i) {
  const exps = legExps(), t = +EXPS[i];
  if (exps.length > 1) {
    if (exps.includes(t)) return selectExp(t);
    const from = selExp();
    for (const l of B.legs) if (l.kind !== 'S' && !l.closed && +l.exp === from) { l.exp = EXPS[i]; reprice(l, B.q); }
    if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
  } else for (const l of B.legs) if (l.kind !== 'S' && !l.closed) { l.exp = EXPS[i]; reprice(l, B.q); }
  B.expSel = t; B.range = null; B.dateIdx = 0;
  updateBuilder(true);
  refineLegs();
}

function renderRuler() {
  const el = $('#ruler'), S0 = B.q.price, step = strikeStep(S0), Ks = B.legs.filter(l => l.kind !== 'S').map(l => l.K);
  const R = Math.max(curRange(), 5) / 100;
  let lo = Math.min(S0 * (1 - R), ...Ks.map(k => k - 2 * step)), hi = Math.max(S0 * (1 + R), ...Ks.map(k => k + 2 * step));
  lo = Math.max(step, Math.floor(lo / step) * step); hi = Math.ceil(hi / step) * step;
  B.rul = {lo, hi, step};
  const W = el.clientWidth || 900, count = Math.round((hi - lo) / step), per = W / count;
  const every = [1, 2, 4, 5, 10, 20, 25, 50, 100].find(k => per * k >= 52) || 200;
  const tickEvery = per < 3 ? Math.ceil(3 / per) : 1;
  const pos = k => ((k - lo) / (hi - lo) * 100).toFixed(3) + '%';
  const exps = legExps(), multi = exps.length > 1, sel = selExp(), bars = oiBars(lo, hi, W, step, curExp(), pos);
  let h = '<div class="axis"></div>' + bars;
  for (let i = 0; i <= count; i++) {
    const k = +(lo + i * step).toFixed(2), maj = i % every === 0;
    if (!maj && i % tickEvery) continue;
    h += `<div class="tk${maj ? ' maj' : ''}" style="left:${pos(k)}"></div>` + (maj ? `<div class="tl" style="left:${pos(k)}">${fmtK(k)}</div>` : '');
  }
  h += `<div class="spot" style="left:${pos(S0)}"><span>${B.q.sym} ${S0.toFixed(2)}</span></div>`;
  if (B.menuK != null) h += `<div class="guide" style="left:${pos(B.menuK)}"></div>`;
  // Calls are green and puts red; bought legs sit above the line, sold legs below.
  const stack = {};
  for (const l of B.legs) {
    if (l.kind === 'S') continue;
    const long = l.side > 0, call = l.kind === 'C', key = (long ? 'L' : 'S') + l.K, n = stack[key] = (stack[key] || 0) + 1;
    const off = 4 + (n - 1) * 26;
    // with several expirations, a date tag in that expiration's color; tapping it selects the expiration
    const tag = multi && !l.closed ? `<i class="xb${+l.exp === sel ? ' sel' : ''}" data-expsel="${+l.exp}" style="background:${expColor(l.exp, exps)}" title="Expires ${fmtDate(l.exp)}. Tap to select this expiration, then pick a date above to move it.">${l.exp.getMonth() + 1}/${l.exp.getDate()}</i>` : '';
    const px = v => v == null ? '—' : v.toFixed(2), o = l.quote, wide = !l.closed && spreadPct(o) >= WIDE_SPREAD;
    const quoteTxt = o ? ` · bid ${px(o.bid)} / ask ${px(o.ask)} · IV ${(l.iv * 100).toFixed(1)}% · OI ${o.oi == null ? '—' : o.oi.toLocaleString()}` : '';
    // closed: a check mark; excluded: a crossed-out eye; a wide bid/ask spread: a warning sign
    const icon = l.closed ? '<i class="ci">&#10003;</i>' : l.off ? `<i class="ci">${ICON.eyeOff}</i>` : wide ? '<i class="ci warn">&#9888;</i>' : l.custom ? '<i class="ci pxlock">$</i>' : '';
    const state = l.closed ? ` · closed at ${l.closed.price.toFixed(2)}` : l.off ? ' · excluded' : wide ? ` · wide bid/ask spread (${Math.round(spreadPct(o))}%)` : l.custom ? ` · entry price locked at ${l.cost.toFixed(2)}` : '';
    h += `<button class="chip ${long ? 'long' : 'short'} ${call ? 'call' : 'put'}${l.closed ? ' closed' : l.off ? ' off' : ''}" data-leg="${l.id}" style="left:${pos(l.K)};${long ? 'top' : 'bottom'}:${off}px" title="${long ? 'Long' : 'Short'} ${l.qty} × ${fmtK(l.K)} ${call ? 'call' : 'put'} · ${fmtDate(l.exp)}${quoteTxt}${state} — click for details${l.closed ? '' : ', drag to change strike, Shift-drag to move every leg'}">${l.qty > 1 ? l.qty + '× ' : ''}${fmtK(l.K)}${l.kind}${icon}${tag}</button>`;
  }
  el.innerHTML = h;
  const hint = $('#rulerHint');
  if (hint) hint.textContent = (multi ? 'Tap a date tag, then a date above, to move those legs. ' : '') + (bars ? 'Bars: open interest, calls above · puts below. ' : '') + 'Click a leg for its details; Shift-drag one to move them all; right-click a strike to add an option.';
  refreshLegMenu();
}
// Open interest by strike for the front expiration (live chains only): calls above the line, puts below.
function oiBars(lo, hi, W, step, exp, pos) {
  const c = B.q.live && chainOf(B.q.sym, exp); if (!c) return '';
  const ks = c.strikes.filter(k => k >= lo && k <= hi), oi = (kind, k) => c.map.get(kind + k)?.oi || 0;
  const vals = ks.flatMap(k => [oi('C', k), oi('P', k)]).filter(v => v > 0).sort((a, b) => a - b);
  if (!vals.length) return '';
  // Square-root heights, capped at the 98th percentile so one huge strike doesn't flatten the rest.
  const cap = vals[Math.floor(0.98 * (vals.length - 1))], bar = v => Math.max(1, 20 * Math.sqrt(Math.min(v, cap) / cap)).toFixed(1);
  const gaps = ks.slice(1).map((k, i) => k - ks[i]), gap = gaps.length ? Math.min(...gaps) : step;
  const w = clamp(gap * W / (hi - lo) * 0.6, 1.5, 8).toFixed(1);
  let h = '';
  for (const k of ks) {
    const cv = oi('C', k), pv = oi('P', k);
    if (cv) h += `<div class="oi call" style="left:${pos(k)};width:${w}px;height:${bar(cv)}px" title="${fmtK(k)} calls · open interest ${cv.toLocaleString()}"></div>`;
    if (pv) h += `<div class="oi put" style="left:${pos(k)};width:${w}px;height:${bar(pv)}px" title="${fmtK(k)} puts · open interest ${pv.toLocaleString()}"></div>`;
  }
  return h;
}

/* right-click a strike on the ruler to add an option there */
function openStrikeMenu(e) {
  const {lo, hi, step} = B.rul, rect = $('#ruler').getBoundingClientRect(), q = B.q, fe = curExp();
  const raw = lo + clamp((e.clientX - rect.left) / rect.width, 0, 1) * (hi - lo);
  const K = q.live && chainOf(q.sym, fe) ? snapK(q.sym, fe, raw) : clamp(roundTo(raw, step), step, hi);
  closeMenus();
  const mid = kind => { const o = q.live && chainOpt(q.sym, fe, kind, K), m = o && optMid(o); return m ? `<small>${m.toFixed(2)}</small>` : ''; };
  const item = (kind, side) => `<button role="menuitem" data-add="${kind},${side},${K}">${side > 0 ? 'Buy' : 'Sell'} ${fmtK(K)} <span class="${kind === 'C' ? 'up' : 'dn'}">${kind === 'C' ? 'Call' : 'Put'}</span>${mid(kind)}</button>`;
  let m = $('#strikeMenu');
  if (!m) { m = document.createElement('div'); m.id = 'strikeMenu'; m.className = 'smenu'; m.setAttribute('role', 'menu'); document.body.append(m); }
  m.innerHTML = `<b>Add Option</b>${item('C', 1)}${item('C', -1)}${item('P', 1)}${item('P', -1)}`;
  m.hidden = false;
  m.style.left = Math.max(8, Math.min(e.clientX + 2, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(e.clientY + 2, innerHeight - m.offsetHeight - 8)) + 'px';
  B.menuK = K; renderRuler();
  m.querySelector('button').focus({preventScroll: true});
}
function hideStrikeMenu() {
  const m = $('#strikeMenu'); if (!m || m.hidden) return;
  m.hidden = true; B.menuK = null;
  if ($('#ruler') && B.rul) renderRuler();
}

/* click or right-click a leg on the ruler: its quote and greeks, quantity, price, and what-if actions */
const WIDE_SPREAD = 10; // % of the mid; flagged on the chip and in the menu
const spreadPct = o => o && o.bid > 0 && o.ask > 0 ? (o.ask - o.bid) / ((o.ask + o.bid) / 2) * 100 : 0;
const svgI = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON = {
  bulb: svgI('<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1V16h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z"/>'),
  link: svgI('<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>'),
  unlink: svgI('<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/><path d="M3 3l18 18"/>'),
  swap: svgI('<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>'),
  check: svgI('<path d="M20 6L9 17l-5-5"/>'),
  cal: svgI('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
  eye: svgI('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svgI('<path d="M17.9 17.9A10 10 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.1-5.9M9.9 4.2A9 9 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2"/><path d="M1 1l22 22"/>'),
  undo: svgI('<path d="M1 4v6h6"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L1 10"/>'),
  x: svgI('<path d="M18 6L6 18M6 6l12 12"/>')
};
const LM = {id: null, mode: null, closeN: 1, closePx: null}; // mode: null, 'close' (closing form) or 'exp' (date picker)
const menuLeg = () => LM.id && $('#ruler') ? B.legs.find(l => String(l.id) === LM.id) || null : null;
// What the leg is worth now: the bid/ask mid when live, the model otherwise.
function legMark(l) {
  const m = l.quote && optMid(l.quote);
  return m ? +m.toFixed(2) : Math.max(0.01, +bs(l.kind, B.q.price, l.K, Math.max(0, (l.exp - NOW) / YEAR), l.iv).toFixed(2));
}
// The menu's live figures. Greeks are per share, signed for this leg's side and quantity.
function legQuoteVals(l) {
  const o = l.quote, g = bsGreeks(l.kind, B.q.price, l.K, Math.max(0, (l.exp - NOW) / YEAR), l.iv), m = l.side * l.qty, sp = spreadPct(o), e = l.exp;
  const px = v => v == null ? '—' : v.toFixed(2), n = v => v == null ? '—' : v.toLocaleString();
  return {head: `${o?.root || B.q.sym} ${fmtK(l.K)}${l.kind} ${e.getMonth() + 1}/${e.getDate()}/${String(e.getFullYear()).slice(2)}`, // root: SPXW for SPX weeklies
    bid: px(o?.bid), ask: px(o?.ask), volume: n(o?.volume), oi: n(o?.oi), iv: (l.iv * 100).toFixed(1) + '%',
    delta: (g.delta * m).toFixed(3), gamma: (g.gamma * m).toFixed(4), theta: (g.theta * m).toFixed(2), vega: (g.vega * m).toFixed(2), rho: (g.rho * m).toFixed(2),
    warn: !l.closed && sp >= WIDE_SPREAD ? `Wide bid/ask spread (${Math.round(sp)}%)` : ''};
}
function openLegMenu(id) { closeMenus(); Object.assign(LM, {id: String(id), mode: null}); renderLegMenu(true); }
function toggleLegMenu(id) { if (LM.id === String(id)) hideLegMenu(); else openLegMenu(id); }
function hideLegMenu() { LM.id = null; LM.mode = null; const m = $('#legMenu'); if (m) m.hidden = true; }
function renderLegMenu(focus) {
  const l = menuLeg(); if (!l || l.kind === 'S') return hideLegMenu();
  let m = $('#legMenu');
  if (!m) { m = document.createElement('div'); m.id = 'legMenu'; m.className = 'smenu lmenu'; m.setAttribute('role', 'dialog'); m.tabIndex = -1; document.body.append(m); }
  const v = legQuoteVals(l), call = l.kind === 'C', closeWord = l.side > 0 ? 'Sell to Close' : 'Buy to Close';
  const cell = (k, lbl, cls) => `<span>${lbl}</span><b${cls ? ` class="${cls}"` : ''} data-lq="${k}">${v[k]}</b>`;
  const grid = `<div class="lm-grid">${cell('bid', 'Bid', 'up')}${cell('ask', 'Ask', 'dn')}${cell('volume', 'Volume')}${cell('oi', 'OI')}${cell('iv', 'IV')}${cell('delta', 'Delta')}${cell('theta', 'Theta')}${cell('gamma', 'Gamma')}${cell('vega', 'Vega')}${cell('rho', 'Rho')}</div>`;
  const item = (k, icon, label) => `<button data-lm="${k}">${icon}${label}</button>`;
  const tail = item('off', l.off ? ICON.eye : ICON.eyeOff, l.off ? 'Include' : 'Exclude') + item('remove', ICON.x, 'Remove');
  let body;
  if (l.closed) {
    const d = l.closed.price - l.cost, p = 100 * l.qty * l.side * d, pct = l.cost > 0 ? d / l.cost * l.side * 100 : 0;
    body = `<div class="lm-qp"><div><div class="lm-lbl">Open Price</div><b class="lm-big">${l.cost.toFixed(2)}</b></div>`
      + `<div><div class="lm-lbl">Close Price</div><b class="lm-big">${l.closed.price.toFixed(2)}</b><div class="lm-pl ${p > 0 ? 'up' : p < 0 ? 'dn' : 'muted'}">${money(p)} (${signPct(pct, 0)})</div></div></div>`
      + grid + item('reopen', ICON.undo, 'Re-Open') + tail;
  } else {
    const link = B.legs.filter(x => !x.closed).length > 1
      ? `<button class="lm-link${B.qtyLink ? ' on' : ''}" data-lm="link" title="${B.qtyLink ? 'Linked: the arrows resize every leg together and keep their ratio. Click to change only this leg.' : 'Unlinked: the arrows change only this leg; stepping past 1 switches it between buy and sell. Click to link the legs.'}">${B.qtyLink ? ICON.link : ICON.unlink}</button>` : '';
    body = `<div class="lm-warn"${v.warn ? '' : ' hidden'}>&#9888; <span data-lq="warn">${v.warn}</span></div>`
      + `<div class="lm-qp"><div><div class="lm-lbl">Quantity ${link}</div><div class="lm-step"><button data-lm="qty" data-d="-1" aria-label="Decrease quantity">&lsaquo;</button><b>${l.side * l.qty}</b><button data-lm="qty" data-d="1" aria-label="Increase quantity">&rsaquo;</button></div></div>`
      + `<div><div class="lm-lbl">Price</div><input id="lmPx" type="number" step="0.01" min="0" value="${l.cost.toFixed(2)}" aria-label="Price" title="${l.custom ? 'Your cost basis' : 'Bid/ask mid'}. Type the price you got to use it as your cost basis."></div></div>`
      + grid + `<button data-lm="switch">${ICON.swap}<span>Switch to <span class="${call ? 'dn' : 'up'}">${call ? 'Put' : 'Call'}</span></span></button>`
      + item('close', ICON.check, closeWord) + (LM.mode === 'close' ? closeForm(l, closeWord) : '')
      + item('exp', ICON.cal, 'Change Expiration') + (LM.mode === 'exp' ? expPicker(l) : '') + tail;
  }
  m.innerHTML = `<div class="lm-h" data-lq="head">${esc(v.head)}</div>` + body;
  m.hidden = false;
  placeLegMenu();
  const on = m.querySelector('.lm-exps .on'); if (on) on.parentElement.scrollLeft = on.offsetLeft - on.parentElement.clientWidth / 2;
  if (focus) m.focus({preventScroll: true});
}
const closeForm = (l, word) => `<div class="lm-form"><div class="lm-qp">`
  + `<div><div class="lm-lbl">Closing Price</div><input id="lmClosePx" type="number" step="0.01" min="0" value="${(LM.closePx ?? legMark(l)).toFixed(2)}" aria-label="Closing price"></div>`
  + `<div><div class="lm-lbl">Closing Quantity</div><div class="lm-step">${l.qty > 1 ? `<button data-lm="cqty" data-d="-1" aria-label="Close fewer">&lsaquo;</button><b>${LM.closeN >= l.qty ? 'All' : LM.closeN}</b><button data-lm="cqty" data-d="1" aria-label="Close more">&rsaquo;</button>` : '<b>All</b>'}</div></div></div>`
  + `<div class="lm-btns"><button class="btn sm blue" data-lm="close-ok">${word}</button><button class="btn sm" data-lm="close-x">Cancel</button></div>`
  + `<p class="lm-note">Marks the leg closed here in the builder, with its P/L locked in. No order is sent.</p></div>`;
function expPicker(l) {
  let h = '', mon = -1;
  EXPS.forEach((x, i) => {
    if (x.getMonth() !== mon) { mon = x.getMonth(); h += `<span class="lm-mon">${MONTHS[mon]}${x.getFullYear() !== NOW.getFullYear() ? " '" + String(x.getFullYear()).slice(2) : ''}</span>`; }
    h += `<button data-lm="setexp" data-i="${i}"${+x === +l.exp ? ' class="on"' : ''} title="${fmtDate(x)} · ${dte(x)} days">${x.getDate()}</button>`;
  });
  return `<div class="lm-exps">${h}</div>`;
}
// Below the leg's chip, kept on screen horizontally; it scrolls with the page.
function placeLegMenu() {
  const m = $('#legMenu'), chip = LM.id && $(`#ruler .chip[data-leg="${LM.id}"]`);
  if (!m || m.hidden) return;
  if (!chip) return hideLegMenu();
  const r = chip.getBoundingClientRect();
  m.style.left = (scrollX + clamp(r.left - 8, 8, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = (scrollY + r.bottom + 8) + 'px';
}
// After the ruler redraws (prices stream in): follow the chip and update the figures in place, so buttons
// under the pointer and a price being typed aren't replaced.
function refreshLegMenu() {
  if (!LM.id) return;
  const l = menuLeg(), m = $('#legMenu'); if (!l || !m) return hideLegMenu();
  const v = legQuoteVals(l);
  for (const el of m.querySelectorAll('[data-lq]')) { el.textContent = v[el.dataset.lq]; if (el.dataset.lq === 'warn') el.parentElement.hidden = !v.warn; }
  const px = $('#lmPx'), cp = $('#lmClosePx');
  if (px && document.activeElement !== px) px.value = l.cost.toFixed(2);
  if (cp && document.activeElement !== cp && LM.closePx == null) cp.value = legMark(l).toFixed(2);
  placeLegMenu();
}
function legEdited(refine) {
  if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
  LM.mode = null;
  updateBuilder(true);
  if (LM.id) renderLegMenu();
  if (refine) refineLegs();
}
function legMenuClick(t) {
  const b = t.closest('[data-lm]'); if (!b) return;
  const l = menuLeg(); if (!l) return hideLegMenu();
  const k = b.dataset.lm, d = +b.dataset.d || 0;
  if (k === 'link') { B.qtyLink = !B.qtyLink; return renderLegMenu(); }
  if (k === 'qty') return stepQty(l, d);
  if (k === 'switch') { l.kind = l.kind === 'C' ? 'P' : 'C'; reprice(l, B.q); return legEdited(); }
  if (k === 'close') { Object.assign(LM, {mode: LM.mode === 'close' ? null : 'close', closeN: l.qty, closePx: null}); return renderLegMenu(); }
  if (k === 'cqty') { LM.closeN = clamp(LM.closeN + d, 1, l.qty); return renderLegMenu(); }
  if (k === 'close-x') { LM.mode = null; return renderLegMenu(); }
  if (k === 'close-ok') return closeLeg(l);
  if (k === 'reopen') { l.closed = null; return legEdited(); }
  if (k === 'exp') { LM.mode = LM.mode === 'exp' ? null : 'exp'; return renderLegMenu(); }
  if (k === 'setexp') {
    const e = EXPS[+b.dataset.i]; if (!e) return;
    l.exp = e; l.K = snapK(B.q.sym, e, l.K); reprice(l, B.q);
    B.expSel = +e; B.range = null; B.dateIdx = 0;
    return legEdited(true);
  }
  if (k === 'off') { l.off = !l.off; return legEdited(); }
  if (k === 'remove') { B.legs = B.legs.filter(x => x !== l); hideLegMenu(); return legEdited(); }
}
// Linked: every leg not closed keeps its ratio and the shared multiple steps (2:4 -> 3:6).
// Unlinked: only this leg, with -1 -> +1 switching it from sell to buy.
function stepQty(l, d) {
  const legs = B.legs.filter(x => !x.closed);
  if (B.qtyLink && legs.length > 1 && legs.every(x => Number.isInteger(x.qty))) {
    const g = legs.reduce((a, x) => gcdi(a, x.qty), 0), m = g + (d === l.side ? 1 : -1);
    if (m < 1) return toast('Unlink the quantities to switch this leg between buy and sell');
    if (legs.some(x => x.qty / g * m > 99)) return;
    for (const x of legs) x.qty = x.qty / g * m;
  } else {
    let s = l.side * l.qty + d;
    if (!s) s += d;
    if (Math.abs(s) > 99) return;
    l.side = Math.sign(s); l.qty = Math.abs(s);
  }
  legEdited();
}
// Close all of the leg, or split off the part being closed.
function closeLeg(l) {
  const px = +Math.max(0, LM.closePx ?? legMark(l)).toFixed(2), n = clamp(LM.closeN || l.qty, 1, l.qty);
  let c = l;
  if (n < l.qty) { c = {...l, id: ++legSeq, qty: n}; l.qty -= n; B.legs.splice(B.legs.indexOf(l) + 1, 0, c); }
  c.closed = {price: px}; c.custom = true; // the open price stays as the cost basis
  LM.id = String(c.id);
  legEdited();
}

function renderStats() {
  const s = $('#stats'), g = $('#greeks');
  if (!B.a) { s.innerHTML = ''; g.innerHTML = ''; return; }
  const a = B.a, S0 = B.q.price;
  const lossTxt = a.maxLoss === -Infinity ? 'Unlimited' : a.maxLoss >= 0 ? 'None' : money(-a.maxLoss);
  const profTxt = a.maxProfit === Infinity ? 'Unlimited' : a.maxProfit <= 0 ? 'None' : money(a.maxProfit);
  let be = '—';
  const bp = b => money(b, 2) + ` <span class="muted">(${signPct((b / S0 - 1) * 100)})</span>`;
  if (a.bes.length === 1) be = (pl(B.legs, a.bes[0] * 1.002, a.d, B.ivm) > 0 ? 'Above ' : 'Below ') + bp(a.bes[0]);
  else if (a.bes.length === 2) be = pl(B.legs, (a.bes[0] + a.bes[1]) / 2, a.d, B.ivm) > 0 ? `Between ${money(a.bes[0], 2)} – ${money(a.bes[1], 2)}` : `Below ${money(a.bes[0], 2)} or above ${money(a.bes[1], 2)}`;
  else if (a.bes.length > 2) be = a.bes.map(b => money(b, 2)).join(', ');
  s.innerHTML = [
    [a.net >= 0 ? 'Net debit' : 'Net credit', `<span style="color:${a.net >= 0 ? 'var(--amb-74)' : 'var(--grn-58)'}">&#9679;</span> ${money(Math.abs(a.net))}`],
    ['Max loss', `<span class="dn">&#8600;</span> ${lossTxt}`],
    ['Max profit', `<span class="up">&#8599;</span> ${profTxt}`],
    ['Chance of profit', `${Math.round(a.pop * 100)}%`],
    ['Breakeven', be]
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('');
  const gr = sumGreeks(B.legs, B.q, B.ivm);
  g.innerHTML = `<span>Delta <b>${gr.delta.toFixed(1)}</b></span><span>Gamma <b>${gr.gamma.toFixed(2)}</b></span><span>Theta <b>${money(gr.theta, 2)}/day</b></span><span>Vega <b>${money(gr.vega, 2)}/vol pt</b></span><span>Rho <b>${money(gr.rho, 2)}</b></span>`;
}

function renderView() {
  const v = $('#view');
  if (!B.legs.length) {
    v.innerHTML = `<div class="empty"><h3>No positions yet</h3><p>Use <b>Add +</b> to drop in calls, puts or shares, or pick a ready-made strategy from the <b>Build</b> menu.</p></div>`;
    $('#dateWrap').hidden = true; return;
  }
  const range = curRange();
  if (B.mode === 'table') {
    $('#dateWrap').hidden = true;
    v.innerHTML = `<div class="hm-wrap">${heatmap(B.legs, B.q, {rows: innerWidth < 640 ? 19 : 25, maxCols: maxCols(), range, ivm: B.ivm, unit: B.unit, a: B.a})}</div>`;
    return;
  }
  B.cols = dateCols(firstExp(B.legs), 40);
  B.dateIdx = Math.min(B.dateIdx, B.cols.length - 1);
  const di = $('#dateIn'); di.max = B.cols.length - 1; di.value = B.dateIdx;
  $('#dateWrap').hidden = false; $('#dateLbl').textContent = colName(B.cols[B.dateIdx]) + (B.dateIdx === 0 && !B.cols.intraday ? ' (today)' : '');
  const w = Math.max(320, v.clientWidth || 900), h = innerWidth < 640 ? 300 : 420;
  v.innerHTML = `<div class="graph" id="graph">${graphSVG(w - 2, h, range)}<div class="tip" id="tip" hidden></div></div>
  <div class="legend"><span><i></i>At expiration (${colName(firstExp(B.legs))})</span><span><i class="d"></i>On ${colName(B.cols[B.dateIdx])}</span><span><span style="color:var(--cta-t)">&#9679;</span> Breakeven</span></div>`;
}

function graphSVG(W, H, range) {
  const legs = B.legs, S0 = B.q.price, lo = S0 * (1 - range / 100), hi = S0 * (1 + range / 100), N = 220, end = firstExp(legs), cd = B.cols[B.dateIdx];
  const xs = [], ya = [], yb = [];
  for (let i = 0; i <= N; i++) { const x = lo + (hi - lo) * i / N; xs.push(x); ya.push(pl(legs, x, end, B.ivm)); yb.push(pl(legs, x, cd, B.ivm)); }
  let y0 = Math.min(0, ...ya, ...yb), y1 = Math.max(0, ...ya, ...yb); const pad = (y1 - y0) * 0.08 || 50; y0 -= pad; y1 += pad;
  const L = 72, R = 18, T = 14, Bt = 36;
  const X = x => L + (x - lo) / (hi - lo) * (W - L - R), Y = y => T + (y1 - y) / (y1 - y0) * (H - T - Bt);
  B.g = {lo, hi, L, R, W, H, T, Bt, X, Y, end, cd};
  const P = ys => ys.map((y, i) => (i ? 'L' : 'M') + X(xs[i]).toFixed(1) + ' ' + Y(y).toFixed(1)).join('');
  const z = Y(0), id = 'gr' + (++svgSeq), la = P(ya);
  const area = la + `L${X(hi).toFixed(1)} ${z.toFixed(1)}L${X(lo).toFixed(1)} ${z.toFixed(1)}Z`;
  const yt = niceTicks(y0, y1, 6).map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="grid"/><text x="${L - 8}" y="${(Y(v) + 4).toFixed(1)}" class="axl" text-anchor="end">${money(v)}</text>`).join('');
  const xt = niceTicks(lo, hi, W < 600 ? 4 : 8).map(v => `<line x1="${X(v).toFixed(1)}" x2="${X(v).toFixed(1)}" y1="${T}" y2="${H - Bt}" class="grid"/><text x="${X(v).toFixed(1)}" y="${H - Bt + 18}" class="axl" text-anchor="middle">$${S0 >= 100 ? Math.round(v) : v.toFixed(2)}</text>`).join('');
  const strikes = [...new Set(legs.filter(l => l.K).map(l => l.K))].filter(k => k > lo && k < hi).map(k => `<line x1="${X(k).toFixed(1)}" x2="${X(k).toFixed(1)}" y1="${T}" y2="${H - Bt}" class="strike"/>`).join('');
  const bes = B.a.bes.filter(b => b > lo && b < hi).map(b => `<circle cx="${X(b).toFixed(1)}" cy="${z.toFixed(1)}" r="4.5" class="be"/>`).join('');
  return `<svg class="gsvg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Profit and loss chart"><defs>
<clipPath id="${id}a"><rect x="${L}" y="${T}" width="${W - L - R}" height="${(z - T).toFixed(1)}"/></clipPath>
<clipPath id="${id}b"><rect x="${L}" y="${z.toFixed(1)}" width="${W - L - R}" height="${(H - Bt - z).toFixed(1)}"/></clipPath></defs>
${yt}${xt}<path d="${area}" fill="rgba(22,184,81,.22)" clip-path="url(#${id}a)"/><path d="${area}" fill="rgba(209,31,60,.22)" clip-path="url(#${id}b)"/>
<line x1="${L}" x2="${W - R}" y1="${z.toFixed(1)}" y2="${z.toFixed(1)}" class="zero"/>${strikes}
<line x1="${X(S0).toFixed(1)}" x2="${X(S0).toFixed(1)}" y1="${T}" y2="${H - Bt}" class="spotl"/>
<path d="${P(yb)}" class="g-date"/><path d="${la}" class="g-up" clip-path="url(#${id}a)"/><path d="${la}" class="g-dn" clip-path="url(#${id}b)"/>${bes}
<g id="xh" style="display:none"><line id="xhl" y1="${T}" y2="${H - Bt}" class="xh"/><circle id="xhb" r="4" class="xhb"/><circle id="xha" r="4" class="xha"/></g>
<rect id="gOverlay" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - Bt}" fill="transparent"/></svg>`;
}
function graphHover(e) {
  const g = B.g, svg = $('#graph svg'); if (!g || !svg) return;
  const r = svg.getBoundingClientRect(), x = clamp(e.clientX - r.left, g.L, g.W - g.R);
  const price = g.lo + (x - g.L) / (g.W - g.L - g.R) * (g.hi - g.lo);
  const a = pl(B.legs, price, g.end, B.ivm), b = pl(B.legs, price, g.cd, B.ivm);
  $('#xh').style.display = '';
  $('#xhl').setAttribute('x1', x); $('#xhl').setAttribute('x2', x);
  $('#xha').setAttribute('cx', x); $('#xha').setAttribute('cy', g.Y(a));
  $('#xhb').setAttribute('cx', x); $('#xhb').setAttribute('cy', g.Y(b));
  const tip = $('#tip'); tip.hidden = false;
  tip.innerHTML = `<b>${money(price, 2)}</b> <span class="muted">${signPct((price / B.q.price - 1) * 100)}</span><br>At expiration: <b class="${a >= 0 ? 'up' : 'dn'}">${money(a)}</b><br>On ${colName(g.cd)}: <b class="${b >= 0 ? 'up' : 'dn'}">${money(b)}</b>`;
  const tw = tip.offsetWidth;
  tip.style.left = (x + 14 + tw > g.W ? x - tw - 14 : x + 14) + 'px';
  tip.style.top = (g.T + 8) + 'px';
}
function graphLeave() { const xh = $('#xh'); if (xh) xh.style.display = 'none'; const t = $('#tip'); if (t) t.hidden = true; }

function renderPositions() {
  const p = $('#posPanel'); if (!p) return;
  if (!B.legs.length) { p.innerHTML = '<div class="pos-head">No positions. Use Add + to create one.</div>'; return; }
  const S0 = B.q.price, step = strikeStep(S0);
  const strikeOpts = (K, exp) => {
    const ks = new Set([K]), c = B.q.live && chainOf(B.q.sym, exp);
    if (c) c.strikes.forEach(k => ks.add(k));
    else for (let k = Math.ceil(S0 * 0.6 / step) * step; k <= S0 * 1.4; k += step) ks.add(+k.toFixed(2));
    return [...ks].sort((a, b) => a - b).map(k => `<option value="${k}"${k === K ? ' selected' : ''}>${fmtK(k)}</option>`).join('');
  };
  const expOpts = e => EXPS.map((x, i) => `<option value="${i}"${+x === +e ? ' selected' : ''}>${fmtDate(x)} (${dte(x)}d)</option>`).join('');
  p.innerHTML = `<div class="pos-head"><span>Edit legs — change the price to enter your real cost basis.</span><span>Net ${B.a.net >= 0 ? 'debit' : 'credit'} <b style="color:var(--hi)">${money(Math.abs(B.a.net))}</b></span></div>`
    + B.legs.map(l => { // a closed leg's contract and size are fixed until it's re-opened (leg menu on the ruler)
      const dis = l.closed ? ' disabled title="Closed: re-open it from its menu on the strike ruler to change it"' : '';
      return `<div class="pos-row${l.closed || l.off ? ' dim' : ''}" data-id="${l.id}">
      <button class="side ${l.side > 0 ? 'buy' : 'sell'}" data-pos="side"${dis}>${l.side > 0 ? 'Buy' : 'Sell'}</button>
      <div class="qty"><button data-pos="dec" aria-label="Decrease quantity"${dis}>&minus;</button><span>${l.qty}</span><button data-pos="inc" aria-label="Increase quantity"${dis}>+</button></div>
      <span class="kind">${l.kind === 'C' ? 'Call' : l.kind === 'P' ? 'Put' : '100 sh'}${l.closed ? ' · closed' : l.off ? ' · excluded' : ''}</span>
      ${l.kind === 'S' ? '<span class="muted">Shares</span><span></span>' : `<select data-pos="strike" aria-label="Strike"${dis}>${strikeOpts(l.K, l.exp)}</select><select data-pos="exp" aria-label="Expiration"${dis}>${expOpts(l.exp)}</select>`}
      <label class="cost" title="${l.quote ? `Bid ${l.quote.bid ?? '—'} / Ask ${l.quote.ask ?? '—'}` : 'Model price'}${l.custom ? ' · your cost basis' : ''}">$<input type="number" step="0.01" min="0" value="${l.cost.toFixed(2)}" data-pos="cost" aria-label="Cost basis"></label>
      <button class="rm" data-pos="remove" title="Remove leg">&times;</button></div>`;
    }).join('');
}

function renderAbout() {
  const el = $('#about'), d = B.def;
  if (!d) { el.innerHTML = ''; return; }
  const r = refInfo(d);
  el.innerHTML = `<div class="about-grid"><div><h2>How the ${esc(d.name.toLowerCase())} works</h2>${tagsHTML(d)}<p>${esc(d.desc)}</p><p class="muted">${d.level} · ${d.group}</p></div>
  <div>${refSVG(d, 320, 140)}<ul class="leg-list">${r.steps.map(s => `<li>${s}</li>`).join('')}</ul></div></div>`;
}

/* saved trades: kept on the StrikeLab server (data/saved-trades.json), or in this browser on the demo site. Saving locks
   each leg's price at that moment (the bid/ask mid when live), so a saved or shared trade shows its result since then.
   A share link carries the whole trade in the URL (#/t/…). */
const LS_KEY = 'strikelab.saved.v1';
const TR = {list: [], groups: [], ready: false, local: false, err: null, moved: false};
const LS_GROUPS = 'strikelab.savedGroups';
function loadSaved() { try { const v = JSON.parse(localStorage.getItem(LS_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
function loadGroups() { try { const v = JSON.parse(localStorage.getItem(LS_GROUPS) || '[]'); return Array.isArray(v) ? v.filter(g => g && typeof g.id === 'string' && typeof g.name === 'string') : []; } catch { return []; } }
function trSet(r) { TR.list = Array.isArray(r?.trades) ? r.trades : []; TR.groups = Array.isArray(r?.groups) ? r.groups : []; TR.ready = true; TR.err = null; renderSaved(); }
async function trLoad() {
  TR.local = !!LIVE.status?.noServer;
  if (TR.local) return trSet({trades: loadSaved(), groups: loadGroups()});
  try {
    trSet(await api('/api/trades'));
    // trades saved in this browser before they moved to the server go up once, then leave the browser
    const old = loadSaved();
    if (old.length && !TR.moved) {
      TR.moved = true;
      let n = 0;
      for (const s of old) { try { trSet(await api('/api/trades/save', s)); n++; } catch { /* a trade the server can't read stays behind */ } }
      if (n === old.length) { try { localStorage.removeItem(LS_KEY); } catch { /* storage unavailable */ } }
      if (n) toast(`Moved ${n} saved trade${n === 1 ? '' : 's'} from this browser to your StrikeLab server`, 4000);
    }
  } catch (e) { TR.err = e.message; renderSaved(); }
}
// save (a trade) answers with its new id; delete {id}; clear {}; group {op: add|rename|delete, id, name} (add answers
// with the group's id); move {ids, group}. Without a server, the same rules in this browser.
async function trCall(op, body) {
  if (!TR.local) { const r = await api('/api/trades/' + op, body); trSet(r); return r.saved ?? r.group; }
  let list = loadSaved(), groups = loadGroups(), out = null;
  const gName = (self) => {
    const n = String(body.name || '').trim().replace(/\s+/g, ' ');
    if (!n || n.length > 40 || /[<>]/.test(n)) throw new Error('Name the group in 1 to 40 characters (no < or >).');
    if (groups.some(g => g.id !== self && g.name.toLowerCase() === n.toLowerCase())) throw new Error(`There's already a group called ${n}.`);
    return n;
  };
  if (op === 'save') { out = String(Date.now()); list.push({...body, id: out}); list = list.slice(-200); }
  else if (op === 'delete') list = list.filter(x => String(x.id) !== String(body.id));
  else if (op === 'clear') list = [];
  else if (op === 'group') {
    const g = groups.find(x => x.id === body.id);
    if (body.op === 'add') { if (groups.length >= 30) throw new Error('You have 30 groups. Delete one first.'); out = Date.now().toString(16); groups.push({id: out, name: gName()}); }
    else if (!g) throw new Error('That group no longer exists.');
    else if (body.op === 'rename') g.name = gName(g.id);
    else { groups = groups.filter(x => x !== g); for (const x of list) if (x.group === g.id) delete x.group; }
  } else if (op === 'move') { const ids = new Set(body.ids.map(String)); for (const x of list) if (ids.has(String(x.id))) { if (body.group == null) delete x.group; else x.group = body.group; } }
  try { localStorage.setItem(LS_KEY, JSON.stringify(list)); localStorage.setItem(LS_GROUPS, JSON.stringify(groups)); } catch { throw new Error('This browser couldn\'t save it (storage is full or blocked).'); }
  trSet({trades: list, groups});
  return out;
}
const netWord = v => v < 0 ? `${money(-v)} credit` : `${money(v)} debit`;
const whenTxt = at => { const d = new Date(at); return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}, ${fmtTime(d)}`; };
function renderSaved() {
  const b = $('#savedBtn'); if (b) b.textContent = TR.ready ? `Saved (${TR.list.length})` : 'Saved';
  if ($('#svpList')) svpRender();
}
const legRow = l => ({kind: l.kind, side: l.side, qty: l.qty, K: l.K, exp: l.exp ? l.exp.toISOString() : null, cost: l.cost, closed: l.closed?.price ?? null, off: !!l.off});
async function saveTrade() {
  if (!B.legs.length) return toast('Add a position first');
  // lock the prices of legs that aren't locked yet; a reopened trade keeps its original entry prices and time
  const fresh = B.legs.filter(l => !l.custom && !l.closed);
  for (const l of fresh) { l.cost = l.kind === 'S' ? B.q.price : legMark(l); l.custom = true; }
  const at = B.saved && !fresh.length ? B.saved.at : new Date().toISOString();
  const grp = svpCurGroup(); // saved into the group last shown on the Saved page
  const rec = {name: B.name, sym: B.q.sym, at, net: Math.round(netCost(B.legs) * 100) / 100, legs: B.legs.map(legRow), ...(grp ? {group: grp} : {})};
  let err = null;
  try { rec.id = await trCall('save', rec); } catch (e) { err = e.message; }
  B.saved = {at};
  updateBuilder(false); renderRuler();
  openSaveDialog(rec, err);
}
// The share link: the trade as compact JSON, base64url-encoded into the hash.
function tradeLink(rec) {
  const d = {v: 1, n: rec.name, s: rec.sym, a: rec.at, l: rec.legs.map(x => [x.kind, x.side, x.qty, x.K, x.exp ? Date.parse(x.exp) : 0, x.cost, x.closed, x.off ? 1 : 0])};
  const bytes = new TextEncoder().encode(JSON.stringify(d));
  let bin = ''; bytes.forEach(b => { bin += String.fromCharCode(b); });
  return `${location.origin}${location.pathname}#/t/${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}
function readTradeLink(code) {
  try {
    const bin = atob(code.replace(/-/g, '+').replace(/_/g, '/')), d = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
    const fin = v => typeof v === 'number' && Number.isFinite(v);
    if (d?.v !== 1 || typeof d.s !== 'string' || !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(d.s) || !Array.isArray(d.l) || !d.l.length || d.l.length > 20) return null;
    const legs = d.l.map(([kind, side, qty, K, exp, cost, closed, off]) => {
      if (!['C', 'P', 'S'].includes(kind) || (side !== 1 && side !== -1) || !fin(qty) || qty <= 0 || qty > 10000 || !fin(cost) || cost < 0) throw new Error('bad leg');
      if (kind !== 'S' && (!fin(K) || K <= 0 || !fin(exp) || exp <= 0)) throw new Error('bad leg');
      return {kind, side, qty, K: kind === 'S' ? null : K, exp: kind === 'S' ? null : new Date(exp).toISOString(), cost, closed: fin(closed) ? closed : null, off: off === 1};
    });
    const at = typeof d.a === 'string' && !isNaN(Date.parse(d.a)) ? d.a : new Date().toISOString();
    return {name: typeof d.n === 'string' ? d.n.slice(0, 80) : 'Shared trade', sym: d.s, at, legs};
  } catch { return null; }
}
function loadTrade(s) {
  const q = quote(s.sym);
  const legs = s.legs.map(x => {
    const l = {id: ++legSeq, kind: x.kind, side: x.side, qty: x.qty, K: x.K, exp: x.exp ? nearestExp(new Date(x.exp)) : null, cost: x.cost, iv: 0, custom: true,
      closed: x.closed != null ? {price: x.closed} : null, off: !!x.off};
    if (l.kind !== 'S') l.iv = ivFor(q, l.K);
    return l;
  });
  pendingLegs = {name: s.name, legs, saved: {at: s.at}};
}
function openSaved(id) {
  const s = TR.list.find(x => String(x.id) === String(id)); if (!s) return;
  loadTrade(s);
  go(`#/build/custom/${s.sym}`);
}
function openTradeLink(code) {
  const s = readTradeLink(code || '');
  if (!s) { toast('That trade link is damaged or incomplete.', 5000); return location.replace('#/'); }
  loadTrade(s);
  location.replace(`#/build/custom/${encodeURIComponent(s.sym)}`);
}
// "SPX Dec 1 7355/7380/7430/7455 Iron Condor · +$45 since Dec 1, 2026, 11:43am": the result at today's marks.
function renderSavedBar() {
  const el = $('#svBar'); if (!el) return;
  if (!B.saved || !B.legs.length) { el.hidden = true; return; }
  const open = B.legs.filter(isOpen), opts = B.legs.filter(l => l.kind !== 'S');
  const ret = open.reduce((s, l) => s + 100 * l.qty * l.side * ((l.kind === 'S' ? B.q.price : legMark(l)) - l.cost), 0) + realized(B.legs);
  const ks = [...new Set(opts.map(l => l.K))].sort((a, b) => a - b).map(fmtK).join('/'), e = opts.length ? firstExp(opts) : null;
  el.hidden = false;
  el.innerHTML = `<div><b>${esc(B.q.sym)}${e ? ' ' + fmtDate(e) : ''} ${ks} ${esc(B.name)}</b><span><b class="${ret >= 0 ? 'up' : 'dn'}">${ret >= 0 ? '+' : '-'}${money(Math.abs(ret))}</b> return since ${whenTxt(B.saved.at)} · entered at ${netWord(netCost(B.legs))}</span></div>
    <button class="x" data-act="sv-hide" title="Hide">&times;</button>`;
}
function openSaveDialog(rec, err) {
  let el = $('#saveDlg');
  if (!el) { el = document.createElement('div'); el.className = 'modal-back'; el.id = 'saveDlg'; document.body.append(el); el.addEventListener('click', e => { if (e.target === el) el.classList.remove('open'); }); }
  const link = tradeLink(rec), local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  el.innerHTML = `<div class="modal" role="dialog" aria-label="Save and share this trade"><div class="modal-head"><h3>Save &amp; share this trade</h3><button class="x" data-act="sv-close" aria-label="Close">&times;</button></div>
    <div class="modal-body">
      <div class="${err ? 'sv-bad' : 'sv-ok'}">${err ? `${esc(err)} The link below still works.` : `&#10003; Saved ${TR.local ? 'in this browser' : 'on your StrikeLab server'} with its prices locked: ${netWord(rec.net)} at ${whenTxt(rec.at)}. Open it from <b>Saved</b> to see how it has done since.`}</div>
      ${err || !rec.id ? '' : `<label class="sv-link">Group <select id="svGroup" data-trade="${esc(String(rec.id))}">${svpGroupOpts(rec.group || '')}</select></label>`}
      <label class="sv-link">Link <input id="svLink" readonly value="${esc(link)}"></label>
      <div class="sv-btns"><button class="btn sm blue" data-act="sv-copy">Copy link</button><button class="btn sm" data-act="sv-list">View saved trades</button><button class="btn sm" data-act="sv-close">Back to the builder</button></div>
      <p class="muted sv-note">The link carries the legs and their locked prices, so it opens this trade in any StrikeLab${local ? '. This one is on your computer, so to share it with someone else, change the start of the link to the demo site (https://ejsellers.github.io/strikelab-demo/), which uses simulated prices' : ''}.</p>
    </div></div>`;
  el.classList.add('open');
}

/* The saved-trades page (#/saved): every saved trade and how it has done. Open legs are marked at the chain's bid/ask mid
   (the model when there's no market, or on simulated data); a leg past its expiration settles at the underlying's close
   that day (Tradier's daily bars, so SPX AM-settled monthlies count at the close too, as everywhere else). */
const SVP_KEY = 'strikelab.savedPage';
// group: 'all', 'none' (ungrouped) or a group's id; sel: the trades ticked in Edit list.
const SVP = {px: new Map(), settle: new Map(), busy: false, err: null, sim: false, edit: false, open: null, sym: '', sel: new Set(),
  ...(() => { let o = {}; try { o = JSON.parse(lsGet(SVP_KEY) || '{}') || {}; } catch { /* bad saved value */ }
    return {show: ['active', 'done', 'all'].includes(o.show) ? o.show : 'active', sort: ['exp', 'saved', 'sym', 'name', 'pl'].includes(o.sort) ? o.sort : 'exp',
      group: typeof o.group === 'string' && o.group ? o.group : 'all'}; })()};
const SV_NYD = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'});
const svpSave = () => lsSet(SVP_KEY, JSON.stringify({show: SVP.show, sort: SVP.sort, group: SVP.group}));
const svpGroupOf = s => s.group ? TR.groups.find(g => g.id === s.group) || null : null;
// The group new trades go into: the one shown on the Saved page, if it still exists.
const svpCurGroup = () => TR.groups.some(g => g.id === SVP.group) ? SVP.group : null;
async function svpNewGroup() {
  const name = prompt('Name the new group (for example 0DTE, Earnings or Income):');
  if (name == null || !name.trim()) return null;
  try { const id = await trCall('group', {op: 'add', name}); toast(`Group ${name.trim()} added`); return id; } catch (e) { toast(e.message, 4000); return null; }
}
async function svpMove(ids, group) {
  if (!ids.length) return;
  try { await trCall('move', {ids, group}); const g = TR.groups.find(x => x.id === group); toast(`${ids.length === 1 ? 'Trade' : ids.length + ' trades'} moved ${g ? 'to ' + g.name : ids.length === 1 ? 'out of its group' : 'out of their groups'}`); }
  catch (e) { toast(e.message, 4000); }
}
// The group <select> options; "new" adds a "New group…" choice.
const svpGroupOpts = (cur, none = 'No group', add = true) => `<option value=""${cur ? '' : ' selected'}>${none}</option>`
  + TR.groups.map(g => `<option value="${esc(g.id)}"${g.id === cur ? ' selected' : ''}>${esc(g.name)}</option>`).join('') + (add ? '<option value="+">New group…</option>' : '');
function svpSettle(sym, ms) {
  const d = SV_NYD.format(ms), v = SVP.settle.get(sym)?.get(d);
  if (v != null) return v;
  return SVP.sim || d === SV_NYD.format(Date.now()) ? SVP.px.get(sym) ?? null : null; // today's bar comes later; use the last price
}
// The trade's shape: its expirations, whether it's over (last expiration passed or every leg closed), its title.
function svpInfo(s) {
  const legs = s.legs.filter(l => !l.off), opts = legs.filter(l => l.kind !== 'S'), now = Date.now();
  const exps = [...new Set(opts.map(l => Date.parse(l.exp)).filter(Number.isFinite))].sort((a, b) => a - b);
  const last = exps.length ? exps[exps.length - 1] : null, closed = legs.every(l => l.closed != null);
  const done = !legs.length || closed || (last != null && last <= now);
  const ks = [...new Set(opts.map(l => l.K))].sort((a, b) => a - b).map(fmtK).join('/');
  const ex = exps.length ? new Date(exps[0]) : null, exTxt = ex ? `${MONTHS[ex.getMonth()]} ${ex.getDate()}${ex.getFullYear() !== new Date().getFullYear() ? ` '${String(ex.getFullYear()).slice(2)}` : ''}` : '';
  return {legs, exps, first: exps[0] ?? null, last, done, closed, title: [s.sym, exTxt, ks, s.name].filter(Boolean).join(' ')};
}
// One leg's value per share now: {v, how}. v is null while the price it needs hasn't loaded.
function svpLeg(s, l, I) {
  const now = Date.now();
  if (l.closed != null) return {v: l.closed, how: 'closed'};
  if (l.kind === 'S') return {v: I.done && I.last != null ? svpSettle(s.sym, I.last) : SVP.px.get(s.sym) ?? null, how: 'stock'};
  const t = Date.parse(l.exp);
  if (t <= now) { const S = svpSettle(s.sym, t); return {v: S == null ? null : Math.max(0, l.kind === 'C' ? S - l.K : l.K - S), how: 'settled', S}; }
  const o = !SVP.sim && chainOpt(s.sym, new Date(t), l.kind, l.K), mid = o && optMid(o);
  if (mid) return {v: mid, how: 'mark'};
  const S = SVP.px.get(s.sym); if (S == null) return {v: null, how: 'model'};
  const c = !SVP.sim && chainOf(s.sym, new Date(t)), iv = o?.iv > 0 ? o.iv : (c && atmIV(c, S)) || ivFor(SVP.sim ? quote(s.sym) : {price: S, iv: 0.3}, l.K);
  return {v: bs(l.kind, S, l.K, (t - now) / YEAR, iv), how: 'model'};
}
// The result: pl in dollars, entry (signed: + debit, − credit), pct of the entry, and whether any price is missing or modeled.
function svpValue(s, I = svpInfo(s)) {
  let pl = 0, entry = 0, miss = false, model = false;
  for (const l of I.legs) {
    const m = 100 * l.qty * l.side, r = svpLeg(s, l, I);
    entry += m * l.cost;
    if (r.v == null) { miss = true; continue; }
    if (r.how === 'model') model = true;
    pl += m * (r.v - l.cost);
  }
  return {pl, entry, pct: Math.abs(entry) >= 1 ? pl / Math.abs(entry) * 100 : null, miss, model};
}
async function svpLoad(full) {
  const seq = routeSeq, list = TR.list, now = Date.now();
  SVP.sim = !LIVE.on;
  if (SVP.sim) { for (const s of list) SVP.px.set(s.sym, quote(s.sym).price); return svpRender(); }
  SVP.busy = true; svpRender();
  const syms = [...new Set(list.map(s => s.sym))], tasks = [];
  for (let i = 0; i < syms.length; i += 20) tasks.push(api('/api/quotes?symbols=' + encodeURIComponent(syms.slice(i, i + 20).join(','))).then(r => {
    for (const q of r.quotes) { const p = q.last || (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.prevClose); if (p) SVP.px.set(q.symbol, p); }
  }));
  if (full) { // daily closes back to each symbol's oldest passed expiration
    const old = new Map();
    for (const s of list) for (const l of s.legs) { const t = Date.parse(l.exp); if (l.kind !== 'S' && t <= now) old.set(s.sym, Math.min(old.get(s.sym) ?? Infinity, t)); }
    for (const [sym, t] of old) tasks.push(api('/api/bars?' + new URLSearchParams({symbol: sym, interval: 'daily', days: Math.min(20000, Math.ceil((now - t) / DAY) + 7)}))
      .then(r => SVP.settle.set(sym, new Map(r.bars.map(b => [b.d, b.c])))));
  }
  const ch = new Map();
  for (const s of list) for (const l of s.legs) { const t = Date.parse(l.exp); if (l.kind !== 'S' && !l.off && l.closed == null && t > now) ch.set(chainKey(s.sym, new Date(t)), [s.sym, new Date(t)]); }
  for (const [sym, e] of ch.values()) tasks.push(loadChain(sym, e));
  const res = await Promise.allSettled(tasks);
  if (seq !== routeSeq) return;
  SVP.busy = false; SVP.err = res.find(r => r.status === 'rejected')?.reason?.message || null;
  svpRender();
}
function pageSaved() {
  document.title = 'Saved trades — StrikeLab';
  SVP.edit = false; SVP.open = null; SVP.sel.clear();
  app.innerHTML = `<section class="wrap page-head svp"><h1>Saved trades</h1><p class="muted" id="svpSub"></p>
    <div class="svp-bar svp-gbar"><label class="svp-ctl">Group <select id="svpGroup"></select></label>
      <button class="btn sm" data-act="svp-gadd" title="New group" aria-label="New group">+ New group</button><span id="svpGact"></span></div>
    <div class="svp-bar"><div class="seg" id="svpShow"></div>
      <label class="svp-ctl">Sort <select id="svpSort">${[['exp', 'Expiration'], ['saved', 'Date saved'], ['sym', 'Symbol'], ['name', 'Name'], ['pl', 'Profit / loss']].map(([k, v]) => `<option value="${k}"${k === SVP.sort ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      <input id="svpSym" class="svp-sym" placeholder="Symbol" maxlength="6" value="${esc(SVP.sym)}" aria-label="Filter by symbol" autocomplete="off">
      <span class="svp-gap"></span>
      <button class="btn sm" data-act="svp-edit" id="svpEdit">Edit list</button><button class="btn sm blue" data-act="svp-csv">Export CSV</button></div>
    <div class="svp-sum" id="svpSum"></div><div class="svp-list" id="svpList"></div></section>`;
  if (!TR.ready) trLoad().then(() => svpLoad(true)); else svpLoad(true);
  const poll = setInterval(() => { if (!document.hidden && LIVE.on) svpLoad(false); }, 60e3);
  return () => clearInterval(poll);
}
function svpRows() {
  const now = Date.now(), rows = TR.list.map(s => { const I = svpInfo(s); return {s, I, V: svpValue(s, I)}; });
  if (SVP.group !== 'all' && SVP.group !== 'none' && !TR.groups.some(g => g.id === SVP.group)) SVP.group = 'all'; // deleted elsewhere
  const inG = rows.filter(r => SVP.group === 'all' || (SVP.group === 'none' ? !svpGroupOf(r.s) : r.s.group === SVP.group));
  const n = {active: inG.filter(r => !r.I.done).length, done: inG.filter(r => r.I.done).length};
  const shown = inG.filter(r => (SVP.show === 'all' || (SVP.show === 'done') === r.I.done) && (!SVP.sym || r.s.sym.startsWith(SVP.sym)));
  const exp = r => r.I.done ? -(r.I.last ?? Date.parse(r.s.at)) : (r.I.first ?? now); // open: soonest first; expired: latest first
  const by = {exp: (a, b) => (a.I.done - b.I.done) || exp(a) - exp(b), saved: (a, b) => Date.parse(b.s.at) - Date.parse(a.s.at),
    sym: (a, b) => a.s.sym.localeCompare(b.s.sym) || exp(a) - exp(b), name: (a, b) => a.s.name.localeCompare(b.s.name) || exp(a) - exp(b), pl: (a, b) => b.V.pl - a.V.pl};
  return {n, shown: shown.sort(by[SVP.sort])};
}
const svpMoney = v => (v >= 0 ? '+' : '-') + money(Math.abs(v), Math.abs(v) < 1000 && Math.round(v * 100) % 100 ? 2 : 0);
function svpRender() {
  const el = $('#svpList'); if (!el) return;
  const {n, shown} = svpRows(), where = TR.local ? 'in this browser' : 'on your StrikeLab server';
  const cnt = id => TR.list.filter(s => id === 'none' ? !svpGroupOf(s) : s.group === id).length, gs = $('#svpGroup');
  if (gs && document.activeElement !== gs) gs.innerHTML = `<option value="all"${SVP.group === 'all' ? ' selected' : ''}>All trades (${TR.list.length})</option>`
    + TR.groups.map(g => `<option value="${esc(g.id)}"${g.id === SVP.group ? ' selected' : ''}>${esc(g.name)} (${cnt(g.id)})</option>`).join('')
    + (TR.groups.length ? `<option value="none"${SVP.group === 'none' ? ' selected' : ''}>Not in a group (${cnt('none')})</option>` : '');
  const cg = TR.groups.find(g => g.id === SVP.group);
  $('#svpGact').innerHTML = cg ? `<button class="btn sm" data-act="svp-gren">Rename</button><button class="btn sm" data-act="svp-gdel">Delete group</button>` : '';
  for (const id of SVP.sel) if (!TR.list.some(s => String(s.id) === id)) SVP.sel.delete(id);
  $('#svpShow').innerHTML = [['active', `Open (${n.active})`], ['done', `Expired or closed (${n.done})`], ['all', 'All']].map(([k, v]) => `<button data-svp-show="${k}" class="${k === SVP.show ? 'on' : ''}">${v}</button>`).join('');
  $('#svpEdit').textContent = SVP.edit ? 'Done' : 'Edit list';
  $('#svpSub').innerHTML = !TR.ready ? (TR.err ? esc(`Couldn't load saved trades: ${TR.err}`) : 'Loading saved trades…')
    : `${TR.list.length} saved ${where}. ${SVP.sim ? 'Open trades are priced on simulated data.' : 'Open trades are marked at the bid/ask mid; expired ones settle at that day’s close.'}${SVP.busy ? ' <span class="muted">Updating…</span>' : ''}${SVP.err ? ` <span class="dn">${esc(SVP.err)}</span>` : ''}`;
  // totals for what's shown
  const ok = shown.filter(r => !r.V.miss), tot = ok.reduce((a, r) => a + r.V.pl, 0), wins = ok.filter(r => r.V.pl > 0).length;
  const best = ok.length ? ok.reduce((a, r) => r.V.pl > a.V.pl ? r : a) : null, worst = ok.length ? ok.reduce((a, r) => r.V.pl < a.V.pl ? r : a) : null;
  const tile = (k, v, cls = '') => `<div class="svp-tile"><small>${k}</small><b class="${cls}">${v}</b></div>`;
  $('#svpSum').innerHTML = shown.length ? tile(SVP.show === 'active' ? 'Open P&L' : 'Total P&L', ok.length ? svpMoney(tot) : '—', tot >= 0 ? 'up' : 'dn')
    + tile('Winners', ok.length ? `${wins} of ${ok.length} <i>(${Math.round(wins / ok.length * 100)}%)</i>` : '—')
    + tile('Best', best ? svpMoney(best.V.pl) : '—', best?.V.pl < 0 ? 'dn' : 'up') + tile('Worst', worst ? svpMoney(worst.V.pl) : '—', worst?.V.pl < 0 ? 'dn' : 'up') : '';
  if (!TR.ready) { el.innerHTML = ''; return; }
  if (TR.list.length && cg && !TR.list.some(s => s.group === cg.id)) { el.innerHTML = `<div class="empty slim">${esc(cg.name)} is empty. Add trades to it with <b>Edit list</b> (tick them, then <b>Move to</b>), from a trade's details, or by saving from the builder while this group is shown.</div>`; return; }
  if (!TR.list.length) { el.innerHTML = `<div class="empty slim">Nothing saved yet. In the <a href="#/build/bull-call-spread">builder</a>, Save Trade keeps a trade ${where} with its prices locked, and it shows up here.</div>`; return; }
  if (!shown.length) {
    el.innerHTML = `<div class="empty slim">${SVP.sym ? `No ${SVP.show === 'all' ? '' : SVP.show === 'active' ? 'open ' : 'expired or closed '}${esc(SVP.sym)} trades.`
      : SVP.show === 'active' ? `No open trades. ${n.done ? `<button class="btn sm" data-svp-show="done">Show the ${n.done} expired or closed</button>` : ''}` : 'Nothing here.'}</div>`;
    return;
  }
  const ids = shown.map(r => String(r.s.id)), nSel = ids.filter(x => SVP.sel.has(x)).length;
  const bar = SVP.edit ? `<div class="svp-edit"><label class="svp-ck"><input type="checkbox" data-svp-all${nSel && nSel === ids.length ? ' checked' : ''}> ${nSel ? `${nSel} selected` : 'Select all'}</label>
    <label class="svp-ctl">Move to <select id="svpMoveTo"${nSel ? '' : ' disabled'}><option value="" selected disabled>Choose a group…</option>${TR.groups.map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}<option value="-">No group</option><option value="+">New group…</option></select></label>
    <button class="btn sm red" data-act="svp-delsel"${nSel ? '' : ' disabled'}>Delete selected</button><span class="svp-gap"></span><button class="btn sm red" data-act="clear-saved">Delete all ${TR.list.length}</button></div>` : '';
  el.innerHTML = bar + shown.map(({s, I, V}) => {
    const id = esc(String(s.id)), open = SVP.open === String(s.id), now = Date.now(), grp = svpGroupOf(s);
    let st;
    if (I.closed) st = `<span class="svp-tag">Closed</span>`;
    else if (I.done) { const S = I.last != null ? svpSettle(s.sym, I.last) : null; st = `<span class="svp-tag">Expired</span> ${I.last != null ? whenTxt(new Date(I.last)) : ''}${S != null ? ` · settled at ${S.toLocaleString('en-US', {maximumFractionDigits: 2})}` : ''}`; }
    else { const d = Math.round((at16(new Date(I.first)) - at16(new Date())) / DAY); st = `<span class="svp-tag on">Open</span> ${I.first != null ? (d <= 0 ? 'expires today' : `expires in ${d} day${d === 1 ? '' : 's'}`) : 'shares'}`; }
    const pill = V.miss ? `<span class="svp-pl wait">${SVP.busy ? '…' : '—'}</span>`
      : `<span class="svp-pl ${V.pl >= 0 ? 'up' : 'dn'}"${V.model ? ' title="Some legs have no market now, so they are priced with the model"' : ''}>${svpMoney(V.pl)}${V.pct != null ? ` <i>(${V.pct >= 0 ? '+' : ''}${Math.round(V.pct)}%)</i>` : ''}${V.model ? '<sup>*</sup>' : ''}</span>`;
    const det = open ? `<div class="svp-det"><table><thead><tr><th>Leg</th><th>Entry</th><th>${I.done ? 'Exit' : 'Now'}</th><th>P&amp;L</th></tr></thead><tbody>${I.legs.map(l => {
        const r = svpLeg(s, l, I), m = 100 * l.qty * l.side, e = l.exp ? new Date(l.exp) : null;
        const name = l.kind === 'S' ? `${l.side > 0 ? 'Buy' : 'Sell'} ${l.qty * 100} shares` : `${l.side > 0 ? 'Buy' : 'Sell'} ${l.qty} ${fmtK(l.K)}${l.kind === 'C' ? 'C' : 'P'} ${e.getMonth() + 1}/${e.getDate()}`;
        const how = {closed: 'closed', settled: 'at expiration', model: 'model'}[r.how] || '';
        return `<tr><td>${name}</td><td>${l.cost.toFixed(2)}</td><td>${r.v == null ? '—' : r.v.toFixed(2)}${how ? ` <small class="muted">${how}</small>` : ''}</td><td class="${r.v == null ? '' : m * (r.v - l.cost) >= 0 ? 'up' : 'dn'}">${r.v == null ? '—' : svpMoney(m * (r.v - l.cost))}</td></tr>`;
      }).join('')}</tbody></table>
      <p class="muted">Saved ${whenTxt(s.at)} for ${netWord(V.entry)}.${now > (I.last ?? Infinity) ? ' Opening it in the builder moves its legs to the nearest listed expiration.' : ''}</p>
      <div class="svp-btns"><button class="btn sm blue" data-load="${id}">Open in builder</button><button class="btn sm" data-svp-link="${id}">Copy share link</button>
        <label class="svp-ctl">Group <select data-svp-mv="${id}">${svpGroupOpts(s.group || '')}</select></label><button class="btn sm red" data-trdel="${id}">Delete</button></div></div>` : '';
    const chip = grp && SVP.group === 'all' ? ` <span class="svp-chip" title="Group">${esc(grp.name)}</span>` : '';
    return `<div class="svp-row${open ? ' open' : ''}"><div class="svp-head" data-svp-open="${id}" role="button" tabindex="0" aria-expanded="${open}">
      ${SVP.edit ? `<input type="checkbox" class="svp-cb" data-svp-sel="${id}" aria-label="Select"${SVP.sel.has(String(s.id)) ? ' checked' : ''}>` : ''}
      <div class="svp-main"><b>${esc(I.title)}${chip}</b><small>${st}</small></div>${pill}${SVP.edit ? `<button class="tpl-ic" data-trdel="${id}" title="Delete">&times;</button>` : ''}</div>${det}</div>`;
  }).join('');
}
// Edit list's ticked trades that are still on the page.
const svpSelIds = () => svpRows().shown.map(r => String(r.s.id)).filter(x => SVP.sel.has(x));
function svpCsv() {
  const {shown} = svpRows();
  if (!shown.length) return toast('No trades to export');
  const q = v => v == null ? '' : /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const csv = [['Saved', 'Group', 'Symbol', 'Trade', 'Strategy', 'First expiration', 'Last expiration', 'Status', 'Entry (debit + / credit -)', 'P&L', 'P&L %', 'Settle'],
    ...shown.map(({s, I, V}) => [s.at, svpGroupOf(s)?.name || '', s.sym, I.title, s.name,I.first ? ymd(new Date(I.first)) : '', I.last ? ymd(new Date(I.last)) : '', I.closed ? 'Closed' : I.done ? 'Expired' : 'Open',
      V.entry.toFixed(2), V.miss ? '' : V.pl.toFixed(2), V.miss || V.pct == null ? '' : V.pct.toFixed(1), I.done && !I.closed && I.last ? svpSettle(s.sym, I.last) ?? '' : ''])].map(a => a.map(q).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv + '\r\n'], {type: 'text/csv'}));
  const g = TR.groups.find(x => x.id === SVP.group);
  a.download = `saved-trades${g ? '-' + g.name.replace(/[^\w-]+/g, '-').toLowerCase() : ''}-${SVP.show}-${ymd(new Date())}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function addLeg(kind, side, K) {
  const q = B.q, exp = curExp();
  if (K == null) K = q.live ? snapK(q.sym, exp, q.price) : roundTo(q.price, strikeStep(q.price));
  B.legs.push(makeLeg(q, kind, side, 1, kind === 'S' ? null : K, exp));
  if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
  updateBuilder(true);
  refineLegs();
}
async function changeSymbol(sym) {
  const s = cleanSym(sym), old = B.q;
  if (!s || s === old.sym) { $('#tkr').value = old.sym; return; }
  let q;
  if (LIVE.on) {
    const box = $('#qSrc'), prevExps = EXPS; if (box) box.textContent = `Loading ${s} from Tradier…`;
    try { q = await loadLiveSymbol(s); }
    catch (e) { toast(e.message); EXPS = prevExps; if ($('#tkr')) { $('#tkr').value = old.sym; updateBuilder(false); } return; }
    if (!$('#ruler')) return;
  } else q = quote(s);
  const step = strikeStep(q.price);
  for (const l of B.legs) {
    l.closed = null; // a new underlying means new contracts
    if (l.kind !== 'S') {
      l.K = roundTo(l.K / old.price * q.price, step);
      if (q.live) { l.exp = nearestExp(l.exp); l.K = snapK(q.sym, l.exp, l.K); }
    }
    reprice(l, q);
  }
  B.q = q; lastSym = q.sym; B.range = null; B.updated = q.live ? new Date() : null;
  $('#tkr').value = q.sym;
  history.replaceState(null, '', `#/build/${B.def ? B.def.slug : 'custom'}/${q.sym}`);
  document.title = `${B.name} on ${q.sym} — StrikeLab`;
  updateBuilder(true);
  refineLegs();
}

/* strike dragging: one leg, or with Shift held every open leg by the same amount, keeping the spacing */
let dragRAF = 0;
document.addEventListener('pointerdown', e => {
  // right-click opens the leg menu, and a date tag selects its expiration, instead of dragging
  const chip = e.target.closest('.chip'); if (!chip || e.button !== 0 || e.target.closest('.xb')) return;
  const leg = B.legs.find(l => String(l.id) === chip.dataset.leg); if (!leg || leg.closed) return; // a closed leg's strike is fixed
  e.preventDefault();
  const rect = $('#ruler').getBoundingClientRect();
  chip.setPointerCapture(e.pointerId); chip.classList.add('drag');
  B.dragging = true;
  let moved = false, group = false, from = new Map();
  // Shift can be pressed before or during the drag; spacing is kept from where the legs are at that moment.
  const startGroup = () => { group = true; from = new Map(B.legs.map(l => [l, l.K])); $$('#ruler .chip:not(.closed)').forEach(c => c.classList.add('drag')); };
  if (e.shiftKey) startGroup();
  // live: snap to strikes that actually trade for the leg's expiration
  const snap = (l, raw, top) => B.q.live && chainOf(B.q.sym, l.exp) ? snapK(B.q.sym, l.exp, raw) : clamp(+(Math.round(raw / B.rul.step) * B.rul.step).toFixed(2), B.rul.step, top);
  const move = ev => {
    if (ev.shiftKey && !group) startGroup();
    const {lo, hi} = B.rul, f = clamp((ev.clientX - rect.left) / rect.width, 0, 1), K = snap(leg, lo + f * (hi - lo), hi);
    const next = group ? B.legs.filter(l => l.kind !== 'S' && !l.closed).map(l => [l, l === leg ? K : snap(l, from.get(l) + K - from.get(leg), Infinity)]) : [[leg, K]];
    if (next.every(([l, k]) => k === l.K)) return;
    if (!moved) { moved = true; hideLegMenu(); }
    for (const [l, k] of next) {
      if (k === l.K) continue;
      l.K = k; reprice(l, B.q);
      const c = l === leg ? chip : $(`#ruler .chip[data-leg="${l.id}"]`); if (!c) continue;
      c.style.left = clamp((k - lo) / (hi - lo) * 100, 0, 100) + '%'; // the ruler widens to fit on release
      c.firstChild.textContent = (l.qty > 1 ? l.qty + '× ' : '') + fmtK(k) + l.kind;
    }
    if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
    cancelAnimationFrame(dragRAF);
    dragRAF = requestAnimationFrame(() => updateBuilder(false));
  };
  // A press without a drag is a click, which opens the leg menu; after a drag, redraw and ignore that click.
  const up = () => {
    B.dragging = false; $$('#ruler .chip.drag').forEach(c => c.classList.remove('drag')); chip.removeEventListener('pointermove', move);
    if (moved) { B.dragEnd = Date.now(); renderRuler(); renderExpStrip(); }
  };
  chip.addEventListener('pointermove', move);
  chip.addEventListener('pointerup', up, {once: true});
  chip.addEventListener('pointercancel', up, {once: true});
});

/* ============ strategy library page ============ */
const LIB = {outlook: 'all', level: 'all'};
function libCard(d, sym = '') {
  return `<a class="lib-card" href="#/build/${d.slug}${sym ? '/' + sym : ''}"><h4>${esc(d.name)}</h4>${tagsHTML(d)}${refSVG(d, 260, 110)}<span class="muted" style="font-size:12px">${d.level} · ${d.group}</span></a>`;
}
function pageStrategies() {
  document.title = 'Strategy Library — StrikeLab';
  app.innerHTML = `<section class="wrap page-head"><h1>Strategy Library</h1><p class="muted">${DEFS.length} pre-built structures. Pick one to open it in the builder with live pricing.</p>
  <div class="filters"><div class="seg" id="libOut">${[['all', 'All'], ['bull', 'Bullish'], ['bear', 'Bearish'], ['neutral', 'Neutral'], ['vol', 'Volatility']].map(([k, v]) => `<button data-lib-out="${k}">${v}</button>`).join('')}</div>
  <div class="seg" id="libLvl">${['all', ...LEVELS].map(k => `<button data-lib-lvl="${k}">${k === 'all' ? 'All levels' : k}</button>`).join('')}</div></div>
  <div class="lib-grid" id="libGrid"></div></section>`;
  renderLib();
}
function renderLib() {
  $$('#libOut button').forEach(b => b.classList.toggle('on', b.dataset.libOut === LIB.outlook));
  $$('#libLvl button').forEach(b => b.classList.toggle('on', b.dataset.libLvl === LIB.level));
  const list = DEFS.filter(d => (LIB.outlook === 'all' || d.outlook === LIB.outlook) && (LIB.level === 'all' || d.level === LIB.level));
  $('#libGrid').innerHTML = list.map(d => libCard(d)).join('') || '<p class="muted">No strategies match.</p>';
}

/* ============ optimizer ============ */
// With live data on, the optimizer prices from the symbol's Tradier chain (bid/ask mids and each option's IV)
// and refreshes every 15 s; otherwise it uses the simulated market.
// look: the outlook button picked (its target follows the expected move); null when a target was typed or linked.
// bias: the return-to-chance slider, 0 (max return) to 10 (max chance). budget: max risk per idea, null for no limit.
const OPT_KEY = 'strikelab.optimizer', OPT_SAVED = (() => { try { return JSON.parse(lsGet(OPT_KEY)) || {}; } catch { return {}; } })();
const OPT = {sym: 'SPY', target: null, tgtSym: null, exp: null, q: null, res: [], updated: null, poll: 0, err: false,
  look: 'bull', bias: Number.isInteger(OPT_SAVED.bias) && OPT_SAVED.bias >= 0 && OPT_SAVED.bias <= 10 ? OPT_SAVED.bias : 5,
  budget: OPT_SAVED.budget === null ? null : OPT_SAVED.budget > 0 ? +OPT_SAVED.budget : 1000};
const optSave = () => lsSet(OPT_KEY, JSON.stringify({bias: OPT.bias, budget: OPT.budget}));
// Outlooks: [key, label, move in expected moves (1σ to the expiration, from the at-the-money IV), arrow angle, color class]
const OPT_LOOKS = [['vbear', 'Very bearish', -1, 55, 'dn'], ['bear', 'Bearish', -.5, 25, 'dn'], ['flat', 'Neutral', 0, 0, 'flat'],
  ['move', 'Big move', 1, null, 'move'], ['bull', 'Bullish', .5, -25, 'up'], ['vbull', 'Very bullish', 1, -55, 'up']];
const OPT_BIAS = ['Max return', 'Mostly return', 'Mostly return', 'Leaning return', 'Leaning return', 'Balanced', 'Leaning chance', 'Leaning chance', 'Mostly chance', 'Mostly chance', 'Max chance'];
// #/optimize/SYM/TARGET/YYYY-MM-DD: the chart, the watchlist and links can open it with a symbol, a target price and an expiration.
function pageOptimize(sym, tgt, exp) {
  document.title = 'Strategy Optimizer — StrikeLab';
  OPT.q = null; OPT.res = [];
  if (sym && cleanSym(sym)) { if (cleanSym(sym) !== OPT.sym) OPT.exp = null; OPT.sym = cleanSym(sym); }
  if (tgt != null && +tgt > 0) { OPT.target = +(+tgt).toFixed(2); OPT.tgtSym = OPT.sym; OPT.look = null; }
  if (exp && /^\d{4}-\d\d-\d\d$/.test(exp)) OPT.exp = parseYmd(exp);
  if (sym) history.replaceState(null, '', '#/optimize/' + OPT.sym);
  const arrow = a => `<path d="M2.5 8h10M9 4.5 12.5 8 9 11.5" transform="rotate(${a} 8 8)"/>`;
  app.innerHTML = `<section class="wrap page-head"><h1>Strategy Optimizer</h1><p class="muted">Pick an outlook and an expiration. The optimizer prices thousands of options, spreads, condors, butterflies, straddles and strangles and ranks the ones that pay if you're right.</p>
  <p class="muted" id="oSrc" style="margin-top:-6px;font-size:14px"></p>
  <div class="opt-panel">
    <div class="op-top"><label class="op-sym">Symbol${sbHtml('oSym', OPT.sym, '', 'o-sym')}</label><div class="op-q" id="oQuote"></div><a class="btn sm" id="oChart" href="#/chart/${OPT.sym}" title="Chart this symbol">Chart &rsaquo;</a></div>
    <div class="op-look" id="oLook" role="group" aria-label="Outlook">${OPT_LOOKS.map(([k, n, , a, c]) => `<button class="lk-${c}" data-look="${k}"><svg viewBox="0 0 16 16" aria-hidden="true">${a == null ? '<path d="M2.5 8 7 8M7 8l5.5-4.5M9 3.2l3.5.3-.4 3.4M7 8l5.5 4.5M9 12.8l3.5-.3-.4-3.4"/>' : arrow(a)}</svg><b>${n}</b><small data-lt="${k}">—</small></button>`).join('')}</div>
    <div class="op-mid">
      <label>Target price<input id="oTarget" type="number" step="0.5" value="${OPT.look ? '' : OPT.target ?? ''}"><span class="muted" id="oSpot"></span></label>
      <label>Max risk per idea<input id="oBudget" type="number" min="50" step="50" placeholder="No limit" value="${OPT.budget ?? ''}"><span class="muted">Ideas are sized to fit; blank means one of each</span></label>
    </div>
    <div class="op-exps" id="oExps" role="group" aria-label="Expiration"></div>
    <div class="op-bias"><span>Max return</span><input id="oBias" type="range" min="0" max="10" step="1" value="${OPT.bias}" aria-label="Rank by return or by chance of profit"><span>Max chance</span><b id="oBiasTxt"></b></div>
  </div>
  <div class="opt-meta"><span class="muted" id="oCount"></span></div>
  <div class="opt-grid" id="oResults"></div></section>`;
  optLoad(routeSeq);
  return () => { clearInterval(OPT.poll); OPT.poll = 0; };
}
// Load the symbol (quote, expirations, chain for the chosen expiration), then rank.
async function optLoad(seq) {
  clearInterval(OPT.poll); OPT.poll = 0;
  let q = quote(OPT.sym);
  EXPS = SIM_EXPS;
  if (LIVE.on) {
    $('#oSrc').textContent = `Loading ${q.sym} from Tradier…`;
    $('#oResults').innerHTML = '';
    try {
      const sym = q.sym;
      q = await loadLiveSymbol(sym);
      const e = optPickExp();
      if (!chainOf(q.sym, e)) await loadChain(q.sym, e);
    } catch (e) { EXPS = SIM_EXPS; q = quote(OPT.sym); toast(`${e.message}. Showing simulated prices.`); }
    if (seq !== routeSeq) return; // navigated away or picked another symbol while this loaded
  }
  OPT.sym = q.sym; OPT.q = q; OPT.updated = q.live ? new Date() : null; OPT.err = false;
  if ($('#oSym')) $('#oSym').value = q.sym;
  if ($('#oChart')) $('#oChart').href = '#/chart/' + q.sym;
  // a typed target set for another symbol (or against simulated prices) gives way to the Bullish outlook
  if (!OPT.look && (OPT.target == null || OPT.tgtSym !== q.sym || Math.abs(OPT.target / q.price - 1) > 0.5)) OPT.look = 'bull';
  optPickExp(); optExpsRender();
  runOpt();
  if (q.live) OPT.poll = setInterval(optPoll, 15000);
}
// The chosen expiration if this symbol lists it, else the nearest one (30 days out the first time).
function optPickExp() { OPT.exp = OPT.exp ? nearestExp(OPT.exp) : EXPS[expIdxForDays(30)]; return OPT.exp; }
async function optPoll() {
  const q = OPT.q;
  if (document.hidden || !q?.live || !$('#oResults')) return;
  try {
    const [n] = await Promise.all([liveQuote(q.sym), loadChain(q.sym, OPT.exp)]);
    if (OPT.q !== q) return;
    Object.assign(q, {price: n.price, chg: n.chg, prev: n.prev, bid: n.bid, ask: n.ask});
    OPT.updated = new Date(); OPT.err = false;
    runOpt();
  } catch (e) {
    if (!OPT.err) toast('Live update failed: ' + e.message);
    OPT.err = true;
  }
}
// The expiration strip: days grouped under their month, the monthly (third Friday) in bold.
function optExpsRender() {
  const el = $('#oExps'); if (!el) return;
  const yr = new Date().getFullYear(); let m = '', h = '';
  for (const x of EXPS) {
    const d = new Date(x), mm = d.toLocaleString('en-US', {month: 'short'}) + (d.getFullYear() !== yr ? ` '${String(d.getFullYear()).slice(2)}` : '');
    if (mm !== m) { h += `${m ? '</div></div>' : ''}<div class="oe-m"><span>${mm}</span><div>`; m = mm; }
    const mo = d.getDay() === 5 && d.getDate() >= 15 && d.getDate() <= 21;
    h += `<button data-oexp="${+x}" class="${+x === +OPT.exp ? 'on' : ''}${mo ? ' mo' : ''}" title="${fmtDate(x)} · ${dte(x)} days${mo ? ' · monthly' : ''}"><b>${d.getDate()}</b><small>${dte(x)}d</small></button>`;
  }
  el.innerHTML = h + (m ? '</div></div>' : '');
  const on = el.querySelector('.on'); if (on) el.scrollLeft = on.offsetLeft - el.clientWidth / 2 + on.offsetWidth / 2;
}
async function optSetExp(t) {
  OPT.exp = EXPS.find(x => +x === t) || OPT.exp;
  $$('#oExps button').forEach(b => b.classList.toggle('on', +b.dataset.oexp === +OPT.exp));
  const q = OPT.q;
  if (q?.live && !chainOf(q.sym, OPT.exp)) {
    $('#oSrc').textContent = `Loading the ${fmtDate(OPT.exp)} chain…`;
    try { await loadChain(q.sym, OPT.exp); OPT.updated = new Date(); } catch (e) { return toast('Could not load the option chain: ' + e.message); }
    if (OPT.q !== q) return;
  }
  runOpt();
}
let optResults = [];
// One expected move (1σ) to the expiration, from the at-the-money option's IV; at least an hour of time is assumed.
function optSigma(q, e) {
  const K = q.live ? snapK(q.sym, e, q.price) : roundTo(q.price, strikeStep(q.price)), l = makeLeg(q, 'C', 1, 1, K, e);
  return q.price * (l.iv || q.iv || .3) * Math.sqrt(Math.max(3600e3, at16(e) - Date.now()) / YEAR);
}
// The prices a trade has to pay at: one target, or both sides for Big move.
function optTargets(q, s1) {
  if (!OPT.look) return [OPT.target];
  const m = OPT_LOOKS.find(l => l[0] === OPT.look)[2], r = x => +x.toFixed(2);
  if (OPT.look === 'move') return [r(q.price - s1), r(q.price + s1)];
  OPT.target = r(q.price + m * s1); OPT.tgtSym = q.sym;
  return [OPT.target];
}
function runOpt() {
  const q = OPT.q; if (!q) return;
  const e = OPT.exp, step = strikeStep(q.price), live = !!q.live, s1 = optSigma(q, e), tg = optTargets(q, s1);
  $$('#oLook [data-look]').forEach(b => b.classList.toggle('on', b.dataset.look === OPT.look));
  $$('#oLook [data-lt]').forEach(el => { const m = OPT_LOOKS.find(l => l[0] === el.dataset.lt)[2]; el.textContent = el.dataset.lt === 'move' ? '±' + money(s1, 2) : money(q.price + m * s1, 2); });
  const ti = $('#oTarget'); if (ti && document.activeElement !== ti) { ti.value = OPT.look === 'move' ? '' : tg[0]; ti.placeholder = OPT.look === 'move' ? 'Either way' : ''; }
  $('#oSpot').textContent = tg.length > 1 ? `either ${money(tg[0], 2)} or ${money(tg[1], 2)} (±${(s1 / q.price * 100).toFixed(1)}%)` : `${signPct((tg[0] / q.price - 1) * 100)} from ${money(q.price, 2)}`;
  $('#oQuote').innerHTML = `<b>${money(q.price, 2)}</b> <span class="${q.chg >= 0 ? 'up' : 'dn'}">${q.chg >= 0 ? '+' : ''}${(+q.chg || 0).toFixed(2)} (${signPct(q.prev ? q.chg / q.prev * 100 : 0)})</span>`;
  $('#oSrc').textContent = live ? `Priced from Tradier's ${q.sym} chain at the natural price (buy at the ask, sell at the bid)${OPT.updated ? ` · updated ${OPT.updated.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit', second: '2-digit'})}` : ''}`
    : LIVE.on ? 'Simulated prices (Tradier data couldn\'t be loaded for this symbol).' : 'Simulated prices.';
  let full = [];
  if (live) full = (chainOf(q.sym, e)?.strikes || []).filter(k => k >= q.price * 0.82 && k <= q.price * 1.18);
  else for (let k = Math.ceil(q.price * 0.82 / step) * step; k <= q.price * 1.18; k += step) full.push(+k.toFixed(2));
  // Anchor strikes are thinned to about 56, but spread partners come from every strike, so narrow
  // spreads (the high-chance credit spreads on SPX, say) stay in reach of the risk budget.
  const s = Math.max(1, Math.ceil(full.length / 56)), anchors = full.map((_, j) => j).filter(j => j % s === 0);
  const widths = [...new Set([1, 2, 3, 5, 8, 13, 21, 34, ...[1, 2, 3, 4, 5, 6].map(w => w * s)])].filter(d => d <= 6 * s).sort((a, b) => a - b);
  const near = x => full.reduce((b, k, j) => Math.abs(k - x) < Math.abs(full[b] - x) ? j : b, 0);
  // Live: only options with a two-sided market, priced at the natural fill (buy at the ask, sell at the bid).
  // Mids of wide deep-in-the-money markets made spreads look nearly riskless.
  const cache = {}, leg = (kind, side, K, qty = 1) => {
    if (K == null) return null;
    if (!(kind + K in cache)) { const o = live ? chainOpt(q.sym, e, kind, K) : null; cache[kind + K] = live && !(o?.bid > 0 && o.ask > 0) ? null : makeLeg(q, kind, 1, 1, K, e); }
    const c = cache[kind + K]; if (!c) return null;
    return live ? {...c, side, qty, cost: side > 0 ? c.quote.ask : c.quote.bid} : {...c, side, qty};
  };
  const cands = [], add = (name, legs) => { if (legs.every(Boolean)) cands.push({name, legs}); };
  anchors.forEach(j => {
    const K = full[j];
    add('Long Call', [leg('C', 1, K)]); add('Long Put', [leg('P', 1, K)]);
    if (Math.abs(K / q.price - 1) < .06) add('Long Straddle', [leg('C', 1, K), leg('P', 1, K)]);
    // iron condors: a short put at the anchor below spot, the short call about as far above, the same wings
    if (K < q.price) {
      const c = near(2 * q.price - K);
      if (full[c] > q.price) for (const w of widths.slice(0, 6)) add('Iron Condor', [leg('P', 1, full[j - w]), leg('P', -1, K), leg('C', -1, full[c]), leg('C', 1, full[c + w])]);
    }
    for (const d of widths) {
      if (j + d >= full.length) break;
      const a = K, b = full[j + d];
      add('Bull Call Spread', [leg('C', 1, a), leg('C', -1, b)]);
      add('Bear Put Spread', [leg('P', 1, b), leg('P', -1, a)]);
      add('Bull Put Spread', [leg('P', -1, b), leg('P', 1, a)]);
      add('Bear Call Spread', [leg('C', -1, a), leg('C', 1, b)]);
      if (a < q.price && b > q.price) add('Long Strangle', [leg('P', 1, a), leg('C', 1, b)]);
      // butterflies centered on the anchor, with even wings
      if (j - d >= 0 && Math.abs(b - K - (K - full[j - d])) < 1e-6) {
        add('Long Call Butterfly', [leg('C', 1, full[j - d]), leg('C', -1, K, 2), leg('C', 1, b)]);
        add('Iron Butterfly', [leg('P', 1, full[j - d]), leg('P', -1, K), leg('C', -1, K), leg('C', 1, b)]);
        if (Math.abs(K / q.price - 1) < .06) add('Inverse Iron Butterfly', [leg('P', -1, full[j - d]), leg('P', 1, K), leg('C', 1, K), leg('C', -1, b)]);
      }
    }
  });
  const res = [];
  for (const c of cands) {
    const a = analyze(c.legs, q, 1);
    if (a.maxLoss === -Infinity) continue;
    const risk = -a.maxLoss; if (risk < 1) continue;
    // a spread risking under 1% of its strike span is a stale or crossed quote, not a real trade
    const ks = c.legs.map(l => l.K); if (c.legs.length > 1 && risk < Math.max(...ks) - Math.min(...ks)) continue;
    const n = OPT.budget ? Math.floor(OPT.budget / risk) : 1; if (n < 1) continue;
    const p = Math.min(...tg.map(t => pl(c.legs, t, e, 1))); if (p <= 0) continue;
    // Big move: the trade has to do better at both targets than if the price stays put (an iron condor wide enough
    // to cover both would otherwise count)
    if (tg.length > 1 && pl(c.legs, q.price, e, 1) >= p) continue;
    res.push({...c, n, risk: risk * n, profit: p * n, ret: p / risk, pop: a.pop, net: a.net * n, maxProfit: a.maxProfit * n});
  }
  OPT.res = res; OPT.tg = tg; OPT.cands = cands.length;
  optRank();
}
// Ranking only, so the slider doesn't reprice. Return is scaled as log(1 + return) against the best one and blended
// with chance of profit by the slider. Trades returning under 10% of their risk (scaled by the slider) are left out
// when there are others: far-out credit spreads risk $999 to make $1 at 99%.
function optRank() {
  const q = OPT.q, res = OPT.res, tg = OPT.tg, e = OPT.exp; if (!q || !tg || !$('#oResults')) return;
  const w = OPT.bias / 10, lr = r => Math.log1p(r.ret), mx = res.reduce((m, r) => Math.max(m, lr(r)), 1e-9);
  const score = r => (1 - w) * lr(r) / mx + w * r.pop + 1e-6 * lr(r);
  res.sort((x, y) => score(y) - score(x));
  const floor = res.some(r => r.ret >= .1 * w) ? .1 * w : 0, per = {}; optResults = [];
  for (const r of res) { if (r.ret < floor || (per[r.name] = (per[r.name] || 0) + 1) > 3) continue; optResults.push(r); if (optResults.length === 12) break; }
  $('#oBiasTxt').textContent = OPT_BIAS[OPT.bias];
  $('#oCount').textContent = `${OPT.cands.toLocaleString()} candidates priced · ${res.length.toLocaleString()} pay ${tg.length > 1 ? 'on a move either way' : 'at the target'}`;
  const lo = Math.min(q.price, ...tg) * 0.9, hi = Math.max(q.price, ...tg) * 1.1;
  $('#oResults').innerHTML = optResults.length ? optResults.map((r, i) => `<div class="opt-card${i === 0 ? ' top' : ''}">
    <div class="oc-head"><h3>${r.name}</h3><span class="rank">#${i + 1}${r.n > 1 ? ' · ×' + r.n : ''}</span></div>
    <div class="oc-legs">${r.legs.map(l => `${l.side > 0 ? 'Buy' : 'Sell'} ${l.qty > 1 ? l.qty + '× ' : ''}${fmtK(l.K)}${l.kind}`).join(' · ')} · ${fmtDate(e)}</div>
    <div class="oc-metrics"><div><small>Return on risk</small><b class="up">${signPct(r.ret * 100, 0)}</b></div><div><small>Chance of profit</small><b>${Math.round(r.pop * 100)}%</b></div>
    <div><small>Profit at target</small><b class="up">${money(r.profit)}</b></div><div><small>Max loss</small><b class="dn">${money(r.risk)}</b></div></div>
    ${payoffSVG(r.legs.map(l => ({...l, qty: l.qty * r.n})), lo, hi, 300, 110, {target: tg, spot: q.price})}
    <button class="btn sm blue" data-open-opt="${i}">Open in Builder &rsaquo;</button></div>`).join('')
    : `<div class="empty" style="grid-column:1/-1"><h3>No trades fit</h3><p>${OPT.budget && tg.length > 1 ? `Trades that win on a big move either way cost more than ${money(OPT.budget)} here. Try a larger max risk, or clear it.` : 'Try a larger max risk, a later expiration or a milder outlook.'}</p></div>`;
}

/* ============ flow tape ============ */
// Live: today's large prints on the server's Tradier watchlist, streamed in. Otherwise a simulated tape.
// live means "not paused"; real is set when the page shows Tradier prints.
// Days to expiration on the Flow page's slider; the last stop means no upper limit.
const DTE_STOPS = [0, 1, 2, 3, 4, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 180, 270, 365, Infinity], DTE_MAX = DTE_STOPS.length - 1;
const dteIdx = d => DTE_STOPS.indexOf(d);
const DTE_CHIPS = [['0DTE', 0, 0], ['1–7 days', 1, 7], ['Up to 30 days', 0, 30], ['30+ days', 30, Infinity], ['All', 0, Infinity]];
const FLOW_F0 = () => ({q: '', kind: 'all', sent: 'all', min: 0, type: 'all', side: 'all', uoa: false, dte: [0, DTE_MAX], preset: null});
const FLOW_PRESETS = [
  {key: 'short', name: 'Short-dated bets', color: '#f5a524', desc: 'Bought at the ask · expires within 3 days', f: {side: 'Ask', dte: [0, dteIdx(3)]}},
  {key: 'opening', name: 'Likely opening', color: '#22a3e8', desc: 'At the ask · size above open interest · 2 weeks or less', f: {side: 'Ask', uoa: true, dte: [0, dteIdx(14)]}},
  {key: 'big', name: 'Big money', color: '#c45cf2', desc: '$500K+ premium · size above open interest', f: {min: 500000, uoa: true}}
];
const FLOW = {trades: [], sim: [], real: [], isReal: false, status: null, onLive: null, live: true, f: FLOW_F0()};
const FSYMS = [['SPY', 16], ['QQQ', 10], ['NVDA', 10], ['TSLA', 9], ['AAPL', 6], ['AMZN', 5], ['META', 5], ['AMD', 5], ['MSFT', 4], ['IWM', 4], ['PLTR', 4], ['COIN', 3], ['GOOGL', 3], ['AVGO', 3], ['NFLX', 2]];
let flowSeq = 0;
function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = mulberry(hashStr(NOW.toDateString()));
function pickW(arr) { const tot = arr.reduce((s, a) => s + a[1], 0); let x = rnd() * tot; for (const a of arr) if ((x -= a[1]) < 0) return a[0]; return arr[0][0]; }
function genTrade(time) {
  const sym = pickW(FSYMS), q = quote(sym), kind = rnd() < 0.57 ? 'C' : 'P';
  const exp = EXPS[Math.min(EXPS.length - 1, Math.floor(Math.pow(rnd(), 2.2) * EXPS.length))];
  const step = strikeStep(q.price), K = roundTo(q.price * (1 + (rnd() - 0.5) * 0.14 + (kind === 'C' ? 0.015 : -0.015)), step);
  const mid = Math.max(0.03, bs(kind, q.price, K, Math.max(1 / 2190, (exp - time) / YEAR), ivFor(q, K))), spr = Math.max(0.01, mid * 0.03);
  const sr = rnd(), side = sr < 0.52 ? 'Ask' : sr < 0.84 ? 'Bid' : 'Mid';
  const price = Math.max(0.01, +(side === 'Ask' ? mid + spr / 2 : side === 'Bid' ? mid - spr / 2 : mid).toFixed(2));
  const size = Math.round(Math.exp(4 + rnd() * 5.2)), prem = size * price * 100;
  const type = prem > 8e5 && rnd() < 0.45 ? 'Block' : rnd() < 0.6 ? 'Sweep' : 'Split';
  const sent = side === 'Mid' ? 'neutral' : (kind === 'C') === (side === 'Ask') ? 'bull' : 'bear';
  const oi = Math.round(size * (0.3 + rnd() * 6));
  return {id: ++flowSeq, time, sym, kind, exp, K, spot: q.price, side, price, size, prem, type, sent, oi, unusual: size > oi};
}
function seedFlow() {
  if (FLOW.sim.length) return;
  let d = new Date(NOW), s, e;
  for (let i = 0; i < 7; i++, d = addDays(d, -1)) {
    if (!isWeekday(d)) continue;
    s = new Date(d); s.setHours(9, 30, 0, 0); e = new Date(d); e.setHours(16, 0, 0, 0);
    if (i === 0 && NOW < s) continue;
    if (i === 0 && NOW < e) e = new Date(NOW);
    break;
  }
  const times = Array.from({length: 120}, () => new Date(+s + rnd() * (e - s))).sort((a, b) => b - a);
  FLOW.sim = times.map(genTrade);
}
let flowTimer = 0;
const liveFlowRow = r => ({...r, time: new Date(r.t), exp: parseYmd(r.exp)});
function onLiveFlow(d) {
  if (d.status) { FLOW.status = d.status; renderFlowStat(); }
  if (d.reset) FLOW.real = d.rows.map(liveFlowRow).reverse(); // the server sends oldest first; the tape is newest first
  else if (d.rows.length) {
    FLOW.real.unshift(...d.rows.map(r => ({...liveFlowRow(r), flash: true})));
    FLOW.real.sort((a, b) => b.time - a.time); // a sweep is sent when its second closes, so it can trail later prints
    FLOW.real.length = Math.min(FLOW.real.length, 3000);
  }
  FLOW.trades = FLOW.real;
  if (FLOW.live || d.reset) renderFlow(); // while paused, keep collecting and show them on resume
}
function renderFlowStat() {
  const el = $('#fStat'), s = FLOW.status; if (!el || !s) return;
  const tickers = s.tickers.join(', '), min = bigMoney(s.minPremium);
  el.innerHTML = s.state === 'live'
    ? `<span class="up">&#9679;</span> Watching the ${s.contracts} most active contracts on ${esc(tickers)}${s.since ? ` since ${fmtTime(new Date(s.since))}` : ''}. Prints of ${min}+; a sweep is fills on several exchanges within a second.`
    : `<span class="${s.state === 'error' ? 'dn' : 'warn'}">&#9679;</span> ${esc(s.detail)}${FLOW.real.length ? ' Showing today’s prints so far.' : ''}`;
  if ($('#fTickers') && document.activeElement !== $('#fTickers')) $('#fTickers').value = tickers;
}
async function saveFlowTickers(e) {
  e.preventDefault();
  const btn = $('#fWatch button'); btn.disabled = true;
  try { FLOW.status = await api('/api/flow/tickers', {tickers: $('#fTickers').value}); renderFlowStat(); toast(`Flow watchlist: ${FLOW.status.tickers.join(', ')}`); }
  catch (err) { toast(err.message); }
  btn.disabled = false;
}
function pageFlow(preset) {
  document.title = 'Options Flow — StrikeLab';
  const st = LIVE.on ? LIVE.status?.flow : null;
  FLOW.isReal = !!st && st.state !== 'off';
  if (FLOW.isReal) { FLOW.status = st; FLOW.trades = FLOW.real; } else { seedFlow(); FLOW.trades = FLOW.sim; }
  FLOW.f = FLOW_F0();
  if (preset === 'sweeps') FLOW.f.type = 'Sweep';
  if (preset === 'blocks') FLOW.f.type = 'Block';
  if (preset === 'bullish') FLOW.f.sent = 'bull';
  if (preset === 'bearish') FLOW.f.sent = 'bear';
  if (preset === '0dte') FLOW.f.dte = [0, 0];
  if (FLOW_PRESETS.some(p => p.key === preset)) flowPreset(preset);
  const why = !LIVE.on ? ' Connect Tradier for live flow.' : st?.state === 'off' ? ` Live flow is off: ${esc(st.detail)}.` : '';
  const intro = FLOW.isReal
    ? `<p class="muted" style="margin:.3em 0 0">Large prints on your watchlist, live from Tradier. <span id="fStat"></span></p>
    <form class="flow-watch" id="fWatch"><input id="fTickers" aria-label="Flow watchlist tickers" spellcheck="false" autocomplete="off" placeholder="SPY, QQQ, NVDA"><button class="btn sm blue">Save watchlist</button></form>`
    : `<p class="muted" style="margin:.3em 0 0">Large and unusual prints across popular tickers. <b class="warn">Simulated feed — these are generated, not real trades.</b>${why}</p>`;
  app.innerHTML = `<section class="wrap">
  <div class="flow-head"><div><h1>Options Flow</h1>${intro}</div>
  <div class="flow-acts"><a class="btn sm" href="#/flow/guide">How to read flow</a><button class="pill${FLOW.live ? ' on' : ''}" data-act="flow-live">&#9679; ${FLOW.live ? 'Live' : 'Paused'}</button></div></div>
  <div class="flow-sum" id="fSum"></div>
  <div class="flow-presets">${FLOW_PRESETS.map(p => `<button class="fp" data-fp="${p.key}" style="--c:${p.color}"><b>${p.name}</b><span>${p.desc}</span></button>`).join('')}</div>
  <div class="flow-filters">
    <input id="fQ" placeholder="Filter symbols (e.g. NVDA, TSLA)" aria-label="Filter symbols">
    <div class="seg" data-f="kind"><button data-v="all">All</button><button data-v="C">Calls</button><button data-v="P">Puts</button></div>
    <div class="seg" data-f="sent"><button data-v="all">Any sentiment</button><button data-v="bull">Bullish</button><button data-v="bear">Bearish</button></div>
    <div class="seg" data-f="type"><button data-v="all">All types</button><button data-v="Sweep">Sweeps</button><button data-v="Block">Blocks</button></div>
    <select id="fMin" aria-label="Minimum premium"><option value="0">Any premium</option><option value="100000">$100K+</option><option value="500000">$500K+</option><option value="1000000">$1M+</option></select>
  </div>
  <div class="flow-filters flow-f2">
    <div class="dte-box"><div class="dte-h">Expiration: <b id="fDteLbl"></b></div>
      <div class="dual" id="fDte"><i id="fDteFill"></i><input type="range" id="fDteLo" min="0" max="${DTE_MAX}" step="1" aria-label="Fewest days to expiration"><input type="range" id="fDteHi" min="0" max="${DTE_MAX}" step="1" aria-label="Most days to expiration"></div></div>
    <div class="seg dte-chips">${DTE_CHIPS.map(([l, a, b]) => `<button data-dte="${dteIdx(a)},${dteIdx(b)}">${l}</button>`).join('')}</div>
    <div class="seg" data-f="side"><button data-v="all">Any side</button><button data-v="Ask" title="Filled near the ask: likely a buyer">At ask</button><button data-v="Bid" title="Filled near the bid: likely a seller">At bid</button></div>
    <label class="chk" title="Only prints tagged Opening: more contracts than the open interest, so at least part of each opened a new position"><input type="checkbox" id="fUoa"> Opening only</label>
    <button class="btn xs" data-act="flow-clear">Clear filters</button>
  </div>
  <div class="flow-wrap"><table class="flow-t"><thead><tr><th>Time</th><th>Symbol</th><th>Expiry</th><th>Strike</th><th>C/P</th><th>Spot</th><th>Size @ Price</th><th>Type</th><th>Premium</th><th>Sentiment</th></tr></thead><tbody id="fBody"></tbody></table></div></section>`;
  renderFlow();
  if (FLOW.isReal) {
    renderFlowStat();
    $('#fWatch').addEventListener('submit', saveFlowTickers);
    FLOW.onLive = onLiveFlow;
    streamWant([], eventsAccount(), null, true);
    return () => { FLOW.onLive = null; };
  }
  const tick = () => { flowTimer = setTimeout(() => { if (FLOW.live) { const t = genTrade(new Date()); t.flash = true; FLOW.sim.unshift(t); FLOW.sim.length = Math.min(FLOW.sim.length, 500); renderFlow(); } tick(); }, 1500 + rnd() * 1800); };
  tick();
  return () => clearTimeout(flowTimer);
}
function flowFiltered() {
  const f = FLOW.f, syms = f.q.toUpperCase().split(/[\s,]+/).filter(Boolean), today = at16(new Date()), [dLo, dHi] = f.dte.map(i => DTE_STOPS[i]);
  return FLOW.trades.filter(t => {
    t.dte = Math.max(0, Math.round((t.exp - today) / DAY)); // both are 4 pm New York, so this counts calendar days
    return (!syms.length || syms.some(s => t.sym.startsWith(s))) && (f.kind === 'all' || t.kind === f.kind) && (f.sent === 'all' || t.sent === f.sent) && (f.type === 'all' || t.type === f.type)
      && (f.side === 'all' || t.side === f.side) && (!f.uoa || t.unusual) && t.dte >= dLo && t.dte <= dHi && t.prem >= f.min;
  });
}
function dteLabel([lo, hi]) {
  const a = DTE_STOPS[lo], b = DTE_STOPS[hi], d = n => n === 1 ? '1 day' : n + ' days';
  if (lo === 0 && hi === DTE_MAX) return 'All expirations';
  if (a === b) return a === 0 ? '0DTE (expires today)' : d(a);
  return b === Infinity ? d(a) + ' or more' : a === 0 ? 'Up to ' + d(b) : `${a}–${d(b)}`;
}
function flowPreset(key) {
  const p = FLOW_PRESETS.find(x => x.key === key);
  FLOW.f = {...FLOW_F0(), q: FLOW.f.q, ...(p && FLOW.f.preset !== key ? {...p.f, preset: key} : {})}; // a second click clears it
}
function renderFlowFilters() {
  const f = FLOW.f;
  $$('.flow-filters .seg[data-f]').forEach(s => $$('button', s).forEach(b => b.classList.toggle('on', b.dataset.v === f[s.dataset.f])));
  $$('[data-dte]').forEach(b => b.classList.toggle('on', b.dataset.dte === f.dte.join()));
  $$('[data-fp]').forEach(b => b.classList.toggle('on', b.dataset.fp === f.preset));
  const lo = $('#fDteLo'), hi = $('#fDteHi');
  lo.value = f.dte[0]; hi.value = f.dte[1];
  lo.classList.toggle('top', f.dte[0] === f.dte[1] && f.dte[0] > DTE_MAX / 2); // so two thumbs at the right end can be pulled apart
  $('#fDteFill').style.cssText = `left:${f.dte[0] / DTE_MAX * 100}%;right:${100 - f.dte[1] / DTE_MAX * 100}%`;
  $('#fDteLbl').textContent = dteLabel(f.dte);
  $('#fUoa').checked = f.uoa;
  $('#fMin').value = String(f.min);
  if (document.activeElement !== $('#fQ')) $('#fQ').value = f.q;
}
// Trades don't say whether they open or close. Only size above open interest proves a print opened something (the
// Opening tag). A sale at the bid without it gets a "?": it's just as likely someone closing options they bought.
const flowMaybeClose = t => !t.unusual && t.side === 'Bid' && t.sent !== 'neutral';
function flowSentTip(t) {
  const k = t.kind === 'C' ? 'call' : 'put', what = `${cap(k)} ${t.side === 'Ask' ? 'bought at the ask' : t.side === 'Bid' ? 'sold at the bid' : 'filled mid-spread'}`;
  if (t.sent === 'neutral') return `${what}: no clear buyer or seller.`;
  const s = t.sent === 'bull' ? 'bullish' : 'bearish';
  if (t.unusual) return `${what}: ${s}. Size is above open interest, so at least part of it opened a new position.`;
  if (t.side === 'Bid') return `${what}: ${s} if it opened a short ${k}. It may instead be someone closing a ${k} they bought; flow can't tell which.`;
  return `${what}: ${s}. It could also be someone buying back a short ${k}, which is less common.`;
}
const flowOpenTip = t => `${t.size.toLocaleString()} contracts against open interest of ${t.oi == null ? '?' : t.oi.toLocaleString()}: there weren't enough open contracts for all of it to be closing, so at least part of this trade opened a new position.`;
function renderFlow() {
  if (!$('#fBody')) return;
  renderFlowFilters();
  const list = flowFiltered();
  const tot = list.reduce((s, t) => s + t.prem, 0), bull = list.filter(t => t.sent === 'bull').reduce((s, t) => s + t.prem, 0), bear = list.filter(t => t.sent === 'bear').reduce((s, t) => s + t.prem, 0);
  const calls = list.filter(t => t.kind === 'C').reduce((s, t) => s + t.prem, 0), puts = tot - calls;
  const by = {};
  for (const t of list) { const b = by[t.sym] || (by[t.sym] = {bull: 0, bear: 0, tot: 0}); b.tot += t.prem; if (t.sent === 'bull') b.bull += t.prem; if (t.sent === 'bear') b.bear += t.prem; }
  const top = Object.entries(by).sort((a, b) => b[1].tot - a[1].tot).slice(0, 5), mx = top.length ? top[0][1].tot : 1;
  $('#fSum').innerHTML = `<div class="fs-card"><small>Total premium</small><b>${bigMoney(tot)}</b><div class="muted" style="font-size:12.5px">${list.length} prints</div></div>
  <div class="fs-card"><small>Sentiment</small><div class="bar"><i style="width:${bull + bear ? bull / (bull + bear) * 100 : 50}%"></i></div><div class="bar-lbl"><span class="up">Bull ${bigMoney(bull)}</span><span class="dn">Bear ${bigMoney(bear)}</span></div></div>
  <div class="fs-card"><small>Call / put premium</small><b>${(calls / Math.max(1, puts)).toFixed(2)}</b><div class="muted" style="font-size:12.5px">${bigMoney(calls)} calls · ${bigMoney(puts)} puts</div></div>
  <div class="fs-card"><small>Top tickers by premium</small>${top.map(([s, b]) => `<div class="tt-row"><b>${s}</b><div class="tt-bar" style="width:${(b.tot / mx * 100).toFixed(1)}%"><i style="width:${b.bull / b.tot * 100}%;background:#13a548"></i><i style="width:${b.bear / b.tot * 100}%;background:#c81b39"></i><i style="flex:1;background:#4a5287"></i></div><span>${bigMoney(b.tot)}</span></div>`).join('') || '<span class="muted">—</span>'}</div>`;
  const tf = d => d.toLocaleTimeString('en-US', {hour12: false});
  $('#fBody').innerHTML = list.slice(0, 160).map(t => `<tr${t.flash ? ' class="flash"' : ''}><td>${tf(t.time)}</td><td><a class="sym" href="#/build/long-${t.kind === 'C' ? 'call' : 'put'}/${t.sym}" title="Model this in the builder">${t.sym}</a></td><td>${fmtDate(t.exp)}<span class="dte-b${t.dte === 0 ? ' z' : t.dte <= 7 ? ' wk' : ''}" title="${t.dte === 0 ? 'Expires today' : t.dte + ' calendar day' + (t.dte === 1 ? '' : 's') + ' to expiration'}">${t.dte === 0 ? '0DTE' : t.dte + 'd'}</span></td><td>${fmtK(t.K)}</td><td><span class="cp ${t.kind}">${t.kind === 'C' ? 'Call' : 'Put'}</span></td><td>${t.spot ? money(t.spot, 2) : '—'}</td><td>${t.size.toLocaleString()} @ ${t.price.toFixed(2)}<span class="sidep">${t.side}</span></td><td><span class="ty ${t.type}"${t.exchanges ? ` title="${t.exchanges} exchange${t.exchanges > 1 ? 's' : ''}"` : ''}>${t.type}</span>${t.unusual ? `<span class="unu" title="${esc(flowOpenTip(t))}">Opening</span>` : ''}</td><td class="prem${t.prem >= 1e6 ? ' big' : ''}">${bigMoney(t.prem)}</td><td><span class="sent ${t.sent}${flowMaybeClose(t) ? ' maybe' : ''}" title="${esc(flowSentTip(t))}">${t.sent === 'bull' ? 'Bullish' : t.sent === 'bear' ? 'Bearish' : 'Neutral'}${flowMaybeClose(t) ? '?' : ''}</span></td></tr>`).join('')
    || `<tr><td colspan="10" class="muted" style="text-align:center;padding:30px">${FLOW.isReal && !FLOW.trades.length ? `No prints of ${bigMoney(FLOW.status?.minPremium || 0)}+ yet today.` : 'No prints match these filters.'}</td></tr>`;
  for (const t of FLOW.trades) t.flash = false;
}
function pageFlowGuide() {
  document.title = 'How to read options flow — StrikeLab';
  const st = FLOW.status || (LIVE.on ? LIVE.status?.flow : null), min = bigMoney(st?.minPremium || 25000);
  const tf = [
    ['0DTE', 'Same-day speculation, hedges and dealers adjusting their books.', 'Positions are often opened and closed within hours, and the time value is gone by the close, so even the right direction needs a fast move. Be most skeptical of big size here.'],
    ['1–7 days', 'Bets on a near-term catalyst: earnings, an economic report, a Fed decision.', 'Check what is on the calendar. Implied volatility usually drops right after the event, which can sink a long option even when the stock moves the right way.'],
    ['8–30 days', 'Swing trades and short-term hedges.', 'Time decay still matters but leaves room for a move to develop. The same strikes printing day after day carry more weight than one print.'],
    ['30+ days', 'Longer-term positioning and portfolio hedges.', 'Fewer, larger trades with time for a thesis to play out. Live flow watches each ticker’s nearest three expirations, so on tickers with daily or weekly expirations these rarely show up.']];
  app.innerHTML = `<section class="wrap guide">
  <a class="back" href="#/flow">&lsaquo; Back to the flow</a>
  <h1>How to read options flow</h1>
  <p class="lead">The Flow page lists large option trades as they print, so you can see where money is going on the tickers you follow. This guide covers what each column means, how to narrow the tape by days to expiration, and what to keep in mind before reading too much into one row.</p>
  <h2>1. Where the rows come from</h2>
  <p>With live data, StrikeLab streams Tradier's time &amp; sales for the most active contracts on your watchlist: each ticker's nearest three expirations, at strikes within 15% of the stock price. Prints on one contract within a second of each other become one row, and rows under ${min} in premium are dropped. Without live data the page shows a simulated tape, clearly marked, so you can learn the layout.</p>
  <h2>2. Reading a row</h2>
  <dl class="g-dl">
    <dt>Time</dt><dd>When the trade printed, in your local time.</dd>
    <dt>Symbol</dt><dd>Click it to open that option in the builder and see what the bet needs to pay off.</dd>
    <dt>Expiry</dt><dd>The expiration date and the calendar days left: <span class="dte-b z">0DTE</span> expires today, <span class="dte-b wk">5d</span> marks a week or less, and <span class="dte-b">28d</span> anything longer.</dd>
    <dt>Strike, C/P, Spot</dt><dd>The contract and the stock price when it printed. Comparing strike with spot tells you how far out of the money the bet is.</dd>
    <dt>Size @ Price</dt><dd>Contracts and the average fill. <b>Ask</b> means it filled in the top quarter of the bid–ask spread (likely a buyer), <b>Bid</b> the bottom quarter (likely a seller), <b>Mid</b> in between.</dd>
    <dt>Type</dt><dd><b>Sweep</b>: fills on two or more exchanges within a second, a sign someone wanted the size fast. <b>Split</b>: several fills on one exchange. <b>Block</b>: one large print. <b>Single</b>: one smaller print.</dd>
    <dt>Opening</dt><dd>More contracts than the open interest at the start of the day. There weren't enough open contracts for all of it to be closing, so at least part of the trade opened a new position. It's the only way flow can be sure: a trade smaller than open interest could be either.</dd>
    <dt>Premium</dt><dd>Contracts × price × 100: the dollars that changed hands.</dd>
    <dt>Sentiment</dt><dd>Calls at the ask and puts at the bid read bullish; puts at the ask and calls at the bid read bearish; mid fills are neutral. A <b>?</b> (Bullish?, Bearish?) marks a sale at the bid without the Opening tag: it reads that way if someone opened a short option, but selling at the bid is also how someone who bought options takes profits or cuts a loss. Hover any sentiment for the reasoning.</dd>
  </dl>
  <h2>3. Adjusting for days to expiration</h2>
  <p>The same premium means very different things at different expirations. Drag either end of the <b>Expiration</b> slider, or use the buttons next to it (0DTE, 1–7 days, up to 30 days, 30+ days), to look at one time frame at a time.</p>
  <div class="flow-wrap"><table class="flow-t g-t"><thead><tr><th>Time frame</th><th>What it often is</th><th>What to look out for</th></tr></thead><tbody>
    ${tf.map(([a, b, c]) => `<tr><td><b>${a}</b></td><td>${b}</td><td>${c}</td></tr>`).join('')}</tbody></table></div>
  <p>A few habits help. Compare a print with others in the same time frame rather than with the whole tape. Weigh a short-dated, far out-of-the-money print as a lottery ticket, not a forecast. And when a ticker shows size across several expirations on the same side, that's a stronger signal than any single row.</p>
  <h2>4. Quick filters</h2>
  <ul>${FLOW_PRESETS.map(p => `<li><b style="color:${p.color}">${p.name}</b> · ${p.desc}.</li>`).join('')}</ul>
  <p>Click a quick filter again, or <b>Clear filters</b>, to see everything. The Flow menu also has a 0DTE view.</p>
  <h2>5. Before you act on it</h2>
  <ul><li>The tags are inferred from price, timing and exchange. StrikeLab can't see who traded or why, so one leg of a spread, or a hedge on a stock position, can look like a one-sided bet.</li>
    <li>Trades don't say whether they open or close a position. Be most careful with sales late on a big day: after a sharp drop, puts sold at the bid are often put buyers cashing in, not new bulls. Tomorrow's open interest settles it (up means opened, down means closed), except for 0DTE, which is gone by then.</li>
    <li>It only sees the contracts it watches, not the whole market.</li>
    <li>Use flow to find tickers worth a closer look or to test your own idea, then model the trade in the builder. Copying trades blindly rarely works.</li></ul>
  <p class="g-acts"><a class="btn blue sm" href="#/flow">Back to the flow</a><a class="btn sm" href="#/flow/0dte">See 0DTE prints</a></p>
  </section>`;
}

/* ============ charts ============ */
// Candles from Tradier bars (or simulated without a token), drawn on one canvas: price pane, optional lower pane,
// overlays, drawings, crosshair. Live prices update the last bar. Drawings are kept per symbol in this browser.
const CH_KEY = 'strikelab.chart';
const CH_TF = {'1m': ['1min', 1], '5m': ['5min', 5], '15m': ['15min', 15], '30m': ['15min', 30], '1h': ['15min', 60], '4h': ['15min', 240], D: ['daily'], W: ['weekly'], M: ['monthly']};
const CH_RANGES = [['1D', '1m', 4, {sessions: 1}], ['5D', '5m', 8, {sessions: 5}], ['1M', '30m', 31, {days: 31}], ['3M', 'D', 92, {days: 92}], ['6M', 'D', 183, {days: 183}],
  ['YTD', 'D', 'ytd'], ['1Y', 'D', 365, {days: 365}], ['5Y', 'W', 1827, {days: 1827}], ['All', 'M', 14600, {days: 14600}]];
const CHC = {up: '#3ad37a', dn: '#ff5470', get grid() { return thc('muted', .12); }, get axis() { return thc('muted'); }, get cross() { return thc('soft', .55); }, rsi: '#e879f9', sig: '#f59e0b', draw: '#ffd60a', avwap: '#f0abfc', bid: '#3b82f6', ask: '#f43f5e'};
// Indicator types. Each p entry is [key, label, min, max, step, default]; intra means it needs intraday bars.
const CH_OV = {
  ema: {name: 'EMA', color: '#3b82f6', p: [['len', 'Length', 2, 500, 1, 21]]},
  sma: {name: 'SMA', color: '#22d3ee', p: [['len', 'Length', 2, 500, 1, 50]]},
  wma: {name: 'WMA', color: '#f472b6', p: [['len', 'Length', 2, 500, 1, 20]]},
  vwap: {name: 'VWAP', color: '#c084fc', p: [['anchor', 'Anchor', 'sel', [['D', 'Session'], ['W', 'Week'], ['M', 'Month'], ['Q', 'Quarter']], 'D'],
    ['b1', 'Band 1 ×σ', 0, 5, 0.1, 0], ['b2', 'Band 2 ×σ', 0, 5, 0.1, 0], ['b3', 'Band 3 ×σ', 0, 5, 0.1, 0]], intra: it => it.anchor === 'D'},
  bb: {name: 'Bollinger Bands', color: '#22a3e8', p: [['len', 'Length', 2, 500, 1, 20], ['mult', 'Std dev', 0.5, 5, 0.1, 2]]},
  kc: {name: 'Keltner Channels', color: '#2dd4bf', p: [['len', 'Length', 2, 500, 1, 20], ['mult', '× range', 0.5, 5, 0.1, 2]]},
  st: {name: 'Supertrend', color: '#3ad37a', p: [['len', 'ATR length', 2, 200, 1, 10], ['mult', 'Factor', 0.5, 10, 0.1, 3]]},
  atrb: {name: 'ATR Bands', color: '#fbbf24', p: [['len', 'ATR length', 2, 200, 1, 14], ['mult', '× ATR', 0.5, 10, 0.1, 1.5]]},
  pdl: {name: 'Prior day high/low/close', color: '#94a3b8', p: [], intra: true},
  orb: {name: 'Opening range', color: '#f97316', p: [['mins', 'Minutes', 1, 120, 1, 15]], intra: true},
  piv: {name: 'Pivots (prior day)', color: '#a78bfa', p: [], intra: true},
  vp: {name: 'Volume profile', color: '#60a5fa', p: [['mode', 'Range', 'sel', [['vis', 'Visible range'], ['sess', 'Each session']], 'vis'],
    ['rows', 'Rows', 6, 200, 1, 40], ['va', 'Value area %', 10, 100, 1, 70], ['wid', 'Width %', 5, 60, 1, 25]], intra: it => it.mode === 'sess'},
};
// Whether an overlay needs intraday bars (a VWAP anchored to the session does; one anchored to the month doesn't).
const ovIntra = it => { const v = CH_OV[it.type]?.intra; return typeof v === 'function' ? v(it) : !!v; };
const CH_LOWMAX = 4; // lower panes shown at once
const CH_LOW = {
  volume: {name: 'Volume', p: []},
  rsi: {name: 'RSI', p: [['len', 'Length', 2, 200, 1, 14]]},
  macd: {name: 'MACD', p: [['fast', 'Fast', 2, 200, 1, 12], ['slow', 'Slow', 2, 400, 1, 26], ['sig', 'Signal', 2, 200, 1, 9]]},
  stoch: {name: 'Stoch', p: [['k', '%K', 2, 200, 1, 14], ['smooth', 'Smooth', 1, 50, 1, 1], ['d', '%D', 1, 50, 1, 3]]},
  adx: {name: 'ADX', p: [['len', 'Length', 2, 200, 1, 14]]},
  atr: {name: 'ATR', p: [['len', 'Length', 2, 200, 1, 14]]},
};
/* Chart strategies: the user's own rule sets, ported from their Pine scripts and run on the chart's bars (see nhRun).
   Settings ride along in CH.ind.strat, so templates carry them. Desk inputs are per symbol and per ET day (CH.desk).
   Each p entry is [key, label, min, max, step, default, group], or [key, label, 'bool' | 'time', default, group];
   a time is minutes after midnight ET. */
const NH_REGIMES = ['AUTO', 'PIN', 'TREND', 'NEUTRAL', 'STAND_DOWN'];
// Lab strategy settings; the defaults are the lab's picks (data/fxlab/results.json, 2026-12-08) on each one's best timeframe.
const LAB_RR = ['rr', 'Target (× the stop)', 0.5, 5, 0.25, 0, 'Rules'], LAB_AT = d => ['stopAt', 'Stop at', 'sel', [['opp', 'Other side of the range'], ['mid', 'Middle of the range']], d, 'Rules'];
const LAB_P = {
  london: [[...LAB_RR.slice(0, 5), 1, 'Rules'], LAB_AT('mid'), ['maxW', 'Skip ranges wider than (× a day’s ATR, 0 = off)', 0, 5, 0.25, 0, 'Rules']],
  nyorb: [['orMins', 'Opening range (minutes from 8 am NY)', 5, 120, 5, 15, 'Rules'], [...LAB_RR.slice(0, 5), 2, 'Rules'], LAB_AT('opp')],
  turtle: [['n', 'Breakout channel (bars)', 5, 200, 1, 55, 'Rules'], ['exitN', 'Exit channel (bars)', 2, 100, 1, 20, 'Rules'], ['stopAtr', 'Stop (× ATR 20)', 0.5, 10, 0.5, 2, 'Rules']],
  rsi2: [['lo', 'RSI(2) below (above 100 − it sells)', 1, 30, 1, 5, 'Rules'], ['trend', 'Trend SMA', 20, 400, 1, 200, 'Rules']],
  squeeze: [['minBars', 'Squeeze bars needed', 0, 30, 1, 6, 'Rules'], ['trend', 'Only with the 50 EMA', 'bool', true, 'Rules']],
  emax: [['pair', 'EMAs', 'sel', [['20/50', '20 / 50'], ['50/200', '50 / 200']], '20/50', 'Rules'], ['k', 'Chandelier stop (× ATR 14)', 1, 6, 0.5, 2, 'Rules']],
  bbrev: [['dev', 'Band width (standard deviations)', 1, 4, 0.1, 2.5, 'Rules'], ['adxMax', 'Only when ADX(14) is under', 5, 50, 1, 20, 'Rules']],
};
const LAB_SHORT = {london: 'London breakout', nyorb: 'NY opening range', turtle: 'Turtle', rsi2: 'RSI(2)', squeeze: 'Squeeze', emax: 'EMA crossover', bbrev: 'Bollinger fade'};
const LAB_BOXES = ['boxes', 'Trade boxes (entry, stop, target)', 'bool', true, 'Display'];
const LAB_DISP = [['plots', 'Draw its lines', 'bool', true, 'Display'], ['labels', 'Chart labels', 'bool', true, 'Display'], ['panel', 'Desk panel', 'bool', true, 'Display'], ['alerts', 'Pop up new signals', 'bool', true, 'Display']];
const CH_STRAT = {
  noheroics: {name: 'No Heroics trade desk v1.3', short: 'No Heroics', run: nhRun, p: [
    ['fast', 'Fast EMA', 2, 200, 1, 9, 'Core'], ['slow', 'Slow EMA', 2, 200, 1, 21, 'Core'], ['trend', 'Trend EMA', 2, 400, 1, 50, 'Core'], ['atr', 'ATR length', 2, 100, 1, 14, 'Core'],
    ['htf1', 'Bias 1 (minutes)', 1, 240, 1, 5, 'Higher-timeframe bias'], ['htf2', 'Bias 2 (minutes)', 1, 240, 1, 15, 'Higher-timeframe bias'],
    ['velLb', 'Velocity lookback bars', 1, 50, 1, 3, 'Velocity and structure'], ['hiVel', 'High velocity (debit spread)', 0.05, 10, 0.05, 1.25, 'Velocity and structure'],
    ['flyMin', 'Fly min velocity', 0, 10, 0.05, 0.2, 'Velocity and structure'], ['flyMax', 'Fly max velocity', 0, 10, 0.05, 1.05, 'Velocity and structure'],
    ['nearVw', 'Near VWAP zone (× ATR)', 0.05, 10, 0.05, 0.75, 'Velocity and structure'], ['pinBars', 'AUTO: bars a pin must hold', 1, 30, 1, 3, 'Velocity and structure'], ['step', 'Strike step', 0.5, 100, 0.5, 5, 'Velocity and structure'],
    ['wTight', 'Tight width', 1, 200, 1, 5, 'Widths'], ['wStd', 'Standard width (debits, condor wings)', 1, 200, 1, 10, 'Widths'], ['wWide', 'Wide width', 1, 200, 1, 15, 'Widths'],
    ['wVWide', 'Very wide width', 1, 300, 1, 20, 'Widths'], ['ironWing', 'Iron fly wing', 1, 500, 1, 50, 'Widths'],
    ['emS', 'Small EM (pts)', 0, 500, 0.5, 6, 'Widths'], ['emL', 'Large EM (pts)', 0, 500, 0.5, 14, 'Widths'], ['emH', 'Huge EM (pts)', 0, 500, 0.5, 22, 'Widths'],
    ['tag', 'VWAP tag distance (× ATR)', 0, 5, 0.05, 0.4, 'Reclaim / reject trigger'], ['tagLb', 'VWAP tag lookback bars', 1, 50, 1, 6, 'Reclaim / reject trigger'],
    ['confirm', 'Trigger valid for (bars)', 0, 50, 1, 5, 'Reclaim / reject trigger'],
    ['rth', 'Regular hours only', 'bool', true, 'Filters'], ['chop', 'Chop filter', 'bool', true, 'Filters'],
    ['chopLb', 'Chop lookback', 5, 300, 1, 40, 'Filters'], ['chopAtr', 'Chop ATR ratio', 0.05, 3, 0.05, 0.55, 'Filters'],
    ['lock', 'No new short premium after', 'time', 900, 'Time discipline (ET)'], ['flat', 'Hard flat all short premium', 'time', 930, 'Time discipline (ET)'],
    ['plots', 'Draw its EMAs and VWAP', 'bool', true, 'Display'], ['labels', 'Chart labels', 'bool', true, 'Display'], ['panel', 'Desk panel', 'bool', true, 'Display'],
    ['alerts', 'Pop up new signals', 'bool', true, 'Display'],
  ]},
  // public/js/fxstrat.js, shared with the server's scanner (FX desk › Signals)
  nhfx: {name: 'No Heroics FX (forex, metals, oil, crypto)', short: 'No Heroics FX', run: nhfxRun, desk: false, rows: nhfxRows, alert: nhfxAlert, p: [...FxStrat.PARAMS.map(P => P.slice()), LAB_BOXES]},
  // the strategy lab's rule sets (public/js/fxlab.js): the same rules and trade engine as the lab and the scanner
  ...Object.fromEntries(Object.entries(LAB_P).map(([id, p]) => [id, {name: `${FxLab.S[id].name} · lab, ${FxLab.S[id].tfs.join('/')}`, short: LAB_SHORT[id], lab: id,
    run: (b, st) => labRun(id, b, st), desk: false, rows: labRows, alert: labAlert, p: [...p, LAB_BOXES, ...LAB_DISP]}])),
};
const stKind = P => typeof P[2] === 'string' ? P[2] : 'num', stGroup = P => ({num: P[6], sel: P[5]})[stKind(P)] ?? P[4];
function stParam(P, v) {
  const k = stKind(P);
  if (k === 'sel') return P[3].some(o => o[0] === v) ? v : P[4];
  if (k === 'bool') return v == null ? P[3] : !!v;
  if (k === 'time') { const n = Math.round(+v); return v == null || v === '' || !Number.isFinite(n) ? P[3] : clamp(n, 0, 1439); }
  return v == null ? P[5] : chParam(P, v);
}
const stNorm = (id, src = {}) => Object.hasOwn(CH_STRAT, id) ? {id, ...Object.fromEntries(CH_STRAT[id].p.map(P => [P[0], stParam(P, src[P[0]])]))} : null;
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const CH_TYPES = [['candles', 'Candles'], ['hollow', 'Hollow candles'], ['bars', 'Bars (OHLC)'], ['ha', 'Heikin Ashi'], ['line', 'Line'], ['area', 'Area']];
// Drawing tools: points to place (n), menu group, icon and default color. Long/short store three points (entry, stop, target).
const DR = {
  t: {name: 'Trend line', n: 2, g: 'Lines', ic: '&#10187;', c: '#ffd60a'}, ray: {name: 'Ray', n: 2, g: 'Lines', ic: '&#8599;', c: '#ffd60a'},
  xl: {name: 'Extended line', n: 2, g: 'Lines', ic: '&#8596;', c: '#ffd60a'}, h: {name: 'Horizontal line', n: 1, g: 'Lines', ic: '&#8213;', c: '#ffd60a'},
  hr: {name: 'Horizontal ray', n: 1, g: 'Lines', ic: '&#8614;', c: '#ffd60a'}, vl: {name: 'Vertical line', n: 1, g: 'Lines', ic: '&#10072;', c: '#9aa3c7'},
  rect: {name: 'Rectangle', n: 2, g: 'Shapes', ic: '&#9645;', c: '#a78bfa', fill: true}, ch: {name: 'Parallel channel (3 clicks)', n: 3, g: 'Shapes', ic: '&#8741;', c: '#38bdf8', fill: true},
  fib: {name: 'Fib retracement', n: 2, g: 'Fibonacci', ic: '&#966;', c: '#9aa3c7', fill: true}, txt: {name: 'Text', n: 1, g: 'Notes', ic: 'T', c: '#e6e9f8'},
  v: {name: 'Anchored VWAP', n: 1, g: 'Volume', ic: '&#9875;', c: '#f0abfc'},
  fvp: {name: 'Fixed range volume profile', n: 2, g: 'Volume', ic: '&#9636;', c: '#60a5fa', fill: true},
  avp: {name: 'Anchored volume profile (to the latest bar)', n: 1, g: 'Volume', ic: '&#9637;', c: '#a78bfa', fill: true},
  long: {name: 'Long position', n: 1, g: 'Positions', ic: '&#9650;', c: '#3ad37a'}, short: {name: 'Short position', n: 1, g: 'Positions', ic: '&#9660;', c: '#ff5470'},
};
const DR_DASH = [[], [6, 4], [2, 3]], FIB = [[0, '#9aa3c7'], [0.236, '#f87171'], [0.382, '#fb923c'], [0.5, '#4ade80'], [0.618, '#2dd4bf'], [0.786, '#60a5fa'], [1, '#9aa3c7']];
const CH_PAL = ['#3b82f6', '#f59e0b', '#9aa3c7', '#22d3ee', '#f472b6', '#a3e635', '#fb923c', '#e879f9', '#2dd4bf'];
const HEX6 = /^#[0-9a-f]{6}$/i;
const chParam = (P, v) => { const [, , mn, mx, st, def] = P, n = +v; return Number.isFinite(n) ? +clamp(Math.round(n / st) * st, mn, mx).toFixed(st < 1 ? 2 : 0) : def; };
// A setting's value: a number in range, or for a choice ([key, label, 'sel', [[value, text]…], default]) one of its values.
const chPv = (P, v) => P[2] === 'sel' ? (P[3].some(o => o[0] === v) ? v : P[4]) : v == null ? P[5] : chParam(P, v);
const chParams = (T, src = {}) => Object.fromEntries(T.p.map(P => [P[0], chPv(P, src[P[0]])]));
function chItem(type, src = {}) {
  if (type === 'pine') return typeof src.sid === 'string' && /^[a-z0-9]{1,24}$/.test(src.sid) ? {type, sid: src.sid, on: src.on !== false, in: pinIns(src.in), props: pinProps(src.props)} : null;
  if (!Object.hasOwn(CH_OV, type)) return null;
  const T = CH_OV[type];
  return {type, on: src.on !== false, color: HEX6.test(src.color) ? src.color : T.color, ...chParams(T, src)};
}
// A Pine item's input values, as the user set them: short keys, plain values.
const pinIns = o => !o || typeof o !== 'object' || Array.isArray(o) ? {} : Object.fromEntries(Object.entries(o).slice(0, 80)
  .filter(([k, v]) => k.length <= 80 && ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 500))));
const CH_IND0 = () => ({list: [chItem('ema', {len: 9, color: '#3b82f6'}), chItem('ema', {len: 21, color: '#f59e0b'}), chItem('ema', {len: 50, color: '#9aa3c7'}), chItem('vwap')],
  lower: ['volume'], low: Object.fromEntries(Object.entries(CH_LOW).map(([k, T]) => [k, chParams(T)])), ext: false, strat: null, ctype: 'candles', scale: 'lin', inv: false, ba: true, cd: true, opt: {em: false, prof: 'off', walls: false, pos: false, exp: ''}});
// Compare symbols: lines of other symbols over the chart, [{sym, color}], saved with the chart (not with templates).
const CMP_MAX = 4, CMP_PAL = ['#f59e0b', '#22d3ee', '#f472b6', '#a3e635'], CMP_SYM = /^[A-Z][A-Z0-9.\-]{0,20}$/;
function cmpNorm(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const c of raw) if (c && CMP_SYM.test(c.sym) && !out.some(o => o.sym === c.sym) && out.length < CMP_MAX) out.push({sym: c.sym, color: HEX6.test(c.color) ? c.color : CMP_PAL[out.length]});
  return out;
}
// Checks saved or template settings (they come from storage or the server), and converts the older {ema: [...], vwap, bb} form.
function chNorm(raw) {
  const o = CH_IND0(); if (!raw || typeof raw !== 'object') return o;
  let list = raw.list;
  if (!Array.isArray(list) && Array.isArray(raw.ema)) list = [...raw.ema.map(m => ({...m, type: 'ema'})), ...(raw.vwap ? [{type: 'vwap'}] : []), ...(raw.bb ? [{type: 'bb'}] : [])];
  if (Array.isArray(list)) o.list = list.slice(0, 24).map(x => x && chItem(x.type, x)).filter(Boolean);
  const lw = Array.isArray(raw.lower) ? raw.lower : typeof raw.lower === 'string' ? [raw.lower] : null; // one pane was a string ('none' for no pane)
  if (lw) o.lower = [...new Set(lw.filter(k => typeof k === 'string' && Object.hasOwn(CH_LOW, k)))].slice(0, CH_LOWMAX);
  for (const k in o.low) o.low[k] = chParams(CH_LOW[k], raw.low && typeof raw.low[k] === 'object' ? raw.low[k] : {});
  o.ext = !!raw.ext;
  if (CH_TYPES.some(t => t[0] === raw.ctype)) o.ctype = raw.ctype;
  if (['lin', 'log', 'pct'].includes(raw.scale)) o.scale = raw.scale;
  o.inv = raw.inv === true; o.ba = raw.ba !== false; o.cd = raw.cd !== false;
  const op = raw.opt && typeof raw.opt === 'object' ? raw.opt : {};
  o.opt = {em: op.em === true, prof: ['off', 'oi', 'vol', 'gex'].includes(op.prof) ? op.prof : 'off', walls: op.walls === true, pos: op.pos === true, exp: typeof op.exp === 'string' && /^\d{4}-\d\d-\d\d$/.test(op.exp) ? op.exp : ''};
  o.strat = raw.strat && typeof raw.strat === 'object' ? stNorm(raw.strat.id, raw.strat) : null;
  return o;
}
let CH = (() => {
  let s = {}; try { s = JSON.parse(lsGet(CH_KEY) || '{}') || {}; } catch { /* bad saved value */ }
  return {sym: s.sym || 'SPX', tf: CH_TF[s.tf] ? s.tf : '5m', days: null, fit: null, ind: chNorm(s.ind), draw: drLoad(s.draw), bars: [], sim: false, view: {right: 0, n: 150},
    mag: ['off', 'weak', 'strong'].includes(s.mag) ? s.mag : 'off', drawDef: s.drawDef && typeof s.drawDef === 'object' && !Array.isArray(s.drawDef) ? s.drawDef : {}, hideDr: s.hideDr === true, hist: {u: [], r: []},
    rr: {acct: +s.rr?.acct > 0 ? +s.rr.acct : 10000, risk: +s.rr?.risk > 0 ? +s.rr.risk : 1, mult: +s.rr?.mult > 0 ? +s.rr.mult : 1},
    cmp: cmpNorm(s.cmp), cmpBars: {},
    desk: s.desk && typeof s.desk === 'object' ? s.desk : {}, deskHtml: null, deskMin: false, nhSeen: null, nhSetOpen: false,
    auto: true, y: null, tool: null, pend: null, hover: null, sel: null, err: null, key: '', seq: 0, busy: false, bias: null, calc: {}, geo: null, raf: 0, range: null,
    fresh: !s.ind, pid: 1}; // fresh: this browser has no chart setup yet, so the default template applies
})();
/* multi-chart layouts: every chart in the layout is its own state object, and CH points at the one being worked on (the
   active chart, LY.act, outlined on screen). Code that runs for another chart (drawing it, its data arriving, a streamed
   price) goes through chWith(pane, fn), which points CH and the element ids (#chCv, #chWrap, …) at that chart for the
   call. What belongs to the symbol or the user rather than to one chart (drawings, drawing styles, the magnet, the tool
   being placed, the No Heroics desk inputs) is shared: those fields are accessors on every chart, onto CH_SH. */
const CH_SHARED = ['draw', 'drawDef', 'mag', 'rr', 'desk', 'hideDr', 'tool', 'deskHtml', 'deskMin', 'nhSeen', 'nhSetOpen', 'fresh'];
const CH_SH = Object.fromEntries(CH_SHARED.map(k => [k, CH[k]]));
function chShare(o) { for (const k of CH_SHARED) Object.defineProperty(o, k, {get: () => CH_SH[k], set: v => { CH_SH[k] = v; }, enumerable: true, configurable: true}); return o; }
chShare(CH);
let chPid = 1;
// A chart for the layout: a saved one ({sym, tf, ind, cmp}), or a copy of the current chart on a timeframe not yet shown.
function chPaneNew(s, used) {
  s = s && typeof s === 'object' ? s : {};
  const sym = typeof s.sym === 'string' && /^[A-Z][A-Z0-9.\-]{0,20}$/.test(s.sym) ? s.sym : CH.sym;
  const tf = CH_TF[s.tf] ? s.tf : ['D', '1h', '15m', '5m', 'W'].find(t => !used?.has(t)) || 'D';
  return chShare({sym, tf, days: null, fit: null, ind: chNorm(s.ind || JSON.parse(JSON.stringify(CH.ind))), bars: [], sim: false, view: {right: 0, n: 150}, hist: {u: [], r: []},
    cmp: cmpNorm(s.cmp), cmpBars: {}, auto: true, y: null, pend: null, hover: null, sel: null, err: null, key: '', seq: 0, busy: false, bias: null, calc: {}, geo: null,
    raf: 0, range: null, replay: null, meas: null, pid: ++chPid});
}
const LY_KEY = 'strikelab.chart.layout', LY_N = {1: 1, '2h': 2, '2v': 2, 3: 3, 4: 4};
const LY_MODES = [['1', 'One chart'], ['2h', 'Two side by side'], ['2v', 'Two stacked'], ['3', 'One large, two small'], ['4', 'Four in a grid']];
const LY = (() => {
  let s = {}; try { s = JSON.parse(lsGet(LY_KEY) || '{}') || {}; } catch { /* bad saved value */ }
  const mode = LY_N[s.mode] ? String(s.mode) : '1', k = LY_N[mode], act = Number.isInteger(s.act) ? Math.max(0, Math.min(k - 1, s.act)) : 0;
  const specs = Array.isArray(s.panes) ? s.panes : [], used = new Set([CH.tf]), panes = [];
  for (let i = 0; i < k; i++) { const p = i === act ? CH : chPaneNew(specs[i], used); used.add(p.tf); panes.push(p); }
  const y = s.sync || {};
  return {mode, panes, act: CH, sync: {sym: y.sym === true, tf: y.tf === true, cross: y.cross !== false, time: y.time === true}, hover: null, rightT: null};
})();
const lySave = () => lsSet(LY_KEY, JSON.stringify({mode: LY.mode, sync: LY.sync, act: LY.panes.indexOf(LY.act), panes: LY.panes.map(p => ({sym: p.sym, tf: p.tf, ind: p.ind, cmp: p.cmp}))}));
const CH_IDS = ['chWrap', 'chCv', 'chLegend', 'chMsg', 'chLatest'];
function chIds(p) { // the ids go on this chart's elements (none, if it has no elements on the page)
  for (const k of CH_IDS) { const cur = document.getElementById(k), el = p.el?.[k]; if (cur && cur !== el) cur.removeAttribute('id'); if (el) el.id = k; }
}
function chWith(p, fn) {
  if (p === CH) return fn();
  if (!LY.panes.includes(p)) return; // a chart the layout no longer has
  const prev = CH; CH = p; chIds(p);
  try { return fn(); } finally { CH = prev; chIds(prev); }
}
const chRedrawAll = () => LY.panes.forEach(p => chWith(p, chRedraw));
// Make another chart the active one: the toolbar, panels and keys follow it.
function chActivate(p) {
  if (p === LY.act || !LY.panes.includes(p)) return;
  const prev = LY.act;
  Object.assign(prev, {pend: null, hover: null, meas: null, sel: null}); chMenuClose();
  CH = LY.act = p; chIds(p);
  for (const id of ['chMenu', 'chDtb', 'chReplay', 'chDesk']) { const el = document.getElementById(id); if (el && p.el) p.el.chWrap.insertBefore(el, p.el.chLatest); }
  $$('#chGrid .ch-pane').forEach(el => el.classList.toggle('act', el === p.el?.chWrap));
  CH.deskHtml = null; TEST.html = ''; CHO.sym = null; CHO.calc = null;
  if ($('#chSym')) $('#chSym').value = CH.sym;
  if ($('#chExt')) $('#chExt').checked = !!CH.ind.ext;
  history.replaceState(null, '', '#/chart/' + CH.sym); document.title = `${CH.sym} chart — StrikeLab`;
  if ($('#chBuild')) $('#chBuild').href = `#/build/long-call/${chUnderlying()}`;
  chToolbar(); chStratRender(); chDtbRender(); rpRender(); chTplRender(); chOptRender(); chAlertsRender(); chBiasRender(); chBias(); chDeskRender(); chTestRender();
  if (optOn()) choLoad(true);
  chSave(); wlRows();
  chWith(prev, chRedraw); chRedraw();
}
// The sync options: a new symbol or timeframe on the active chart goes to the others too.
function lySyncSym(sym) {
  if (!LY.sync.sym) return;
  for (const p of LY.panes) if (p !== CH && p.sym !== sym) chWith(p, () => { Object.assign(CH, {sym, sel: null, pend: null, bias: null, bars: [], hist: {u: [], r: []}}); dsLoad(sym); chLoad(); });
  lySave();
}
function lySyncTf() {
  if (!LY.sync.tf) return;
  const tf = CH.tf;
  for (const p of LY.panes) if (p !== CH && p.tf !== tf) chWith(p, () => { Object.assign(CH, {tf, days: null, fit: null, range: null}); chLoad(); });
  lySave();
}
// The crosshair's time on the chart under the mouse, which the other charts show as a vertical line.
function lyHover(p, t) {
  if ((LY.hover?.p ?? null) === p && LY.hover?.t === t) return;
  LY.hover = p ? {p, t} : null;
  for (const o of LY.panes) if (o !== p) chWith(o, chRedraw);
}
function lySet(mode) {
  if (!LY_N[mode] || mode === LY.mode) return closeMenus();
  const k = LY_N[mode];
  while (LY.panes.length < k) LY.panes.push(chPaneNew(null, new Set(LY.panes.map(p => p.tf))));
  for (const p of LY.panes.splice(k)) { clearInterval(p.replay?.timer); cancelAnimationFrame(p.raf); p.raf = 0; }
  if (!LY.panes.includes(LY.act)) CH = LY.act = LY.panes[0];
  LY.mode = mode; LY.hover = null; LY.rightT = null;
  lySave(); closeMenus(); route();
}
const LY_ICON = {1: [[0, 0, 22, 16]], '2h': [[0, 0, 10.5, 16], [11.5, 0, 10.5, 16]], '2v': [[0, 0, 22, 7.5], [0, 8.5, 22, 7.5]], 3: [[0, 0, 13, 16], [14, 0, 8, 7.5], [14, 8.5, 8, 7.5]],
  4: [[0, 0, 10.5, 7.5], [11.5, 0, 10.5, 7.5], [0, 8.5, 10.5, 7.5], [11.5, 8.5, 10.5, 7.5]]};
const lyIcon = m => `<svg width="22" height="16" viewBox="0 0 22 16" aria-hidden="true">${LY_ICON[m].map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5"/>`).join('')}</svg>`;
function lyRender() {
  const el = $('#chLy'); if (!el) return;
  el.innerHTML = `<div class="ci-h">Layout</div><div class="ly-modes">${LY_MODES.map(([k, l]) => `<button data-lymode="${k}" class="${LY.mode === k ? 'on' : ''}" title="${l}" aria-label="${l}">${lyIcon(k)}</button>`).join('')}</div>
    <div class="ci-h">Sync across charts</div>${[['sym', 'Symbol'], ['tf', 'Interval'], ['cross', 'Crosshair'], ['time', 'Date range']].map(([k, l]) => `<label class="chk"><input type="checkbox" data-lysync="${k}"${LY.sync[k] ? ' checked' : ''}> ${l}</label>`).join('')}
    <p class="muted ci-note">Click a chart to work on it: the toolbar, indicators and keys act on the outlined one. Drawings belong to the symbol, so they show on every chart of it.</p>`;
}
const chSave = () => {
  CH.fresh = false;
  const today = nhToday(), desk = Object.fromEntries(Object.entries(CH.desk).filter(([, d]) => d?.date === today)); // yesterday's brief is stale
  const A = LY.act; // the active chart is the one a reload opens on
  lsSet(CH_KEY, JSON.stringify({sym: A.sym, tf: A.tf, ind: A.ind, draw: CH.draw, desk, mag: CH.mag, drawDef: CH.drawDef, hideDr: CH.hideDr, rr: CH.rr, cmp: A.cmp}));
  lySave();
  dsTouch(); // and to the server, if this symbol's drawings changed
  for (const p of LY.panes) if (p !== CH && p.sym === CH.sym) chWith(p, chRedraw); // the symbol's drawings show on its other charts
};
const chDraws = () => CH.draw[CH.sym] || (CH.draw[CH.sym] = []);
const ETF = new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
function etInfo(ms) {
  const p = Object.fromEntries(ETF.formatToParts(ms).map(x => [x.type, x.value]));
  return {date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute, wd: p.weekday};
}
const nhToday = () => etInfo(Date.now()).date;
const chIntraday = () => !!CH_TF[CH.tf][1];
const chRedraw = () => { const P = CH; if (!P.raf) P.raf = requestAnimationFrame(() => { P.raf = 0; chWith(P, chDraw); }); };

function pageChart(sym) {
  if (sym && /^[A-Z][A-Z0-9.\-]{0,20}$/i.test(sym)) CH.sym = sym.toUpperCase();
  CH.key = ''; // a full load each time the page opens (the first visit may have run before live data was known)
  document.title = `${CH.sym} chart — StrikeLab`;
  history.replaceState(null, '', '#/chart/' + CH.sym);
  app.innerHTML = `<section class="chart-page">
    <div class="ch-bar">
      ${sbHtml('chSym', CH.sym, 'aria-label="Symbol" title="A ticker, or an option contract in OCC form (SPXW261120C06900000). Enter opens it; the arrow lists recent and popular symbols."')}
      <div class="seg" id="chTf">${Object.keys(CH_TF).map(k => `<button data-chtf="${k}">${k}</button>`).join('')}</div>
      <select id="chType" class="ch-type" aria-label="Chart type">${CH_TYPES.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
      <div class="dd" id="chIndDd"><button class="btn sm" data-act="dd">Indicators &#9662;</button><div class="dd-panel ch-ind" id="chInd"></div></div>
      <div class="dd" id="chTplDd"><button class="btn sm" data-act="dd">Templates &#9662;</button><div class="dd-panel ch-ind ch-tpl" id="chTpl"></div></div>
      <div class="dd" id="chStratDd"><button class="btn sm" data-act="dd">Strategy &#9662;</button><div class="dd-panel ch-ind ch-strat" id="chStrat"></div></div>
      <div class="dd" id="chOptDd"><button class="btn sm" data-act="dd">Options &#9662;</button><div class="dd-panel ch-ind ch-opt" id="chOpt"></div></div>
      <div class="seg ch-tools">${[['', 'Crosshair', '&#10010;'], ['t', 'Trend line (two clicks)', '&#10187;'], ['h', 'Horizontal line', '&#8213;'], ['m', 'Measure (drag; or Shift+drag any time)', '&#128207;']].map(([k, t, i]) => `<button data-chtool="${k}" title="${t}">${i}</button>`).join('')}
        <div class="dd" id="chDrawDd"><button data-act="dd" title="All drawing tools">Draw &#9662;</button><div class="dd-panel ch-drawdd" id="chDrawMenu"></div></div>
        <button data-act="ch-mag" id="chMag" title="Magnet">&#129522;</button><button data-act="ch-undo" title="Undo (Ctrl+Z)">&#8630;</button><button data-act="ch-redo" title="Redo (Ctrl+Y)">&#8631;</button>
        <div class="dd" id="chAlertDd"><button data-act="dd" id="chAlertBtn" title="Alerts">&#128276;</button><div class="dd-panel ch-ind ch-alerts" id="chAlerts"></div></div>
        <div class="dd" id="chRpDd"><button data-act="dd" id="chRpBtn" title="Bar replay">&#9194;</button><div class="dd-panel ch-ind ch-rpmenu" id="chRpMenu"></div></div>
        <div class="dd" id="chLyDd"><button data-act="dd" id="chLyBtn" title="Layout: several charts">${lyIcon(LY.mode)}</button><div class="dd-panel ch-ind ch-ly" id="chLy"></div></div></div>
      <span class="ch-bias" id="chBias"></span>
      <button class="btn sm" id="chWlBtn" data-wl-toggle title="Watchlist (W)">&#9776; Watchlist</button>
      <button class="btn sm" id="chCpBtn" data-cp="toggle" title="Copilot: ask Claude about this chart">&#10022; Copilot</button>
      <a class="btn sm blue" id="chBuild" href="#/build/long-call/${esc(chUnderlying())}">Options builder &rsaquo;</a>
    </div>
    <div class="ch-body"><div class="ch-grid" id="chGrid" data-ly="${LY.mode}">${LY.panes.map((p, i) => `<div class="ch-wrap ch-pane${p === LY.act ? ' act' : ''}" data-pane="${i}"><canvas></canvas><div class="ch-legend"></div><div class="ch-msg"></div>${p === LY.act ? '<div class="ch-menu" id="chMenu" hidden></div><div class="ch-dtb" id="chDtb" hidden></div><div class="ch-replay" id="chReplay" hidden></div><div class="ch-desk" id="chDesk" hidden></div>' : ''}<button class="ch-latest" hidden title="Scroll to the latest bar">&raquo;</button></div>`).join('')}
      <aside class="ch-cp" id="chCp" hidden aria-label="Copilot"></aside></div>
      <aside class="ch-wl" id="chWl" hidden aria-label="Watchlist"></aside></div>
    <div class="ch-test" id="chTest" hidden></div>
    <div class="ch-foot"><div class="seg" id="chRange">${CH_RANGES.map(([k]) => `<button data-chrange="${k}">${k}</button>`).join('')}</div>
      <label class="chk"><input type="checkbox" id="chExt"${CH.ind.ext ? ' checked' : ''}> Extended hours</label><span class="muted" id="chNote"></span><span id="chClock"></span></div>
  </section>`;
  const root = $('.chart-page');
  $$('#chGrid .ch-pane').forEach((w, i) => { LY.panes[i].el = {chWrap: w, chCv: w.querySelector('canvas'), chLegend: w.querySelector('.ch-legend'), chMsg: w.querySelector('.ch-msg'), chLatest: w.querySelector('.ch-latest')}; });
  chIds(CH); lyRender();
  $('#chLy').addEventListener('change', e => { const k = e.target.dataset.lysync; if (!k) return; LY.sync[k] = e.target.checked; LY.hover = null; LY.rightT = null; lySave(); if (k === 'sym') lySyncSym(CH.sym); if (k === 'tf') lySyncTf(); chRedrawAll(); });
  root.addEventListener('click', chClick);
  $('#chInd').addEventListener('change', chIndChange);
  $('#chStrat').addEventListener('change', chStratChange);
  $('#chOpt').addEventListener('change', chOptChange);
  $('#chAlerts').addEventListener('change', chAlertsChange);
  $('#chReplay').addEventListener('change', e => { const R = CH.replay; if (R && e.target.dataset.rp === 'speed') { R.speed = +e.target.value; if (R.play) rpPlay(); } if (R && e.target.dataset.rp === 'unit') rpSub(e.target.value === 'sub'); });
  LY.panes.forEach(p => { p.replay = null; }); chAlertsRender();
  $('#chCp').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'cpIn') { e.preventDefault(); cpSend(e.target.value); } });
  $('#chCp').addEventListener('change', e => { if (e.target.id === 'cpPos') { CP.pos = e.target.checked; cpSave(); cpRender(); }
    if (e.target.id === 'cpSd') { CP.sd = e.target.checked; cpSave(); cpRender(); }
    if (e.target.id === 'cpModel') { CP.model = e.target.value; cpSave(); }
    if (e.target.id === 'cpEffort') { CP.effort = e.target.value; cpSave(); } });
  cpRender(); if (CP.open) cpStatus();
  dsLoad(CH.sym);
  wlWire(); wlRender(); if (WL.open) (WL.ready ? Promise.resolve() : wlLoad()).then(() => { wlRender(); wlQuotes(); });
  CHO.sym = null; CHO.calc = null; chOptRender();
  $('#chTest').addEventListener('change', e => { if (e.target.dataset.cttest !== undefined) { TEST.k = +e.target.value; chTestRender(); } });
  TEST.html = '';
  $('#chTpl').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'chTplName') tplSaveCur(); });
  rcLoad();
  $('#chDtb').addEventListener('change', chDtbChange);
  $('#chType').addEventListener('change', e => { CH.ind.ctype = e.target.value; chSave(); chCalc(); chRedraw(); });
  $('#chExt').addEventListener('change', e => { CH.ind.ext = e.target.checked; chSave(); chLoad(true); });
  LY.panes.forEach(p => chPointer(p.el.chCv));
  const ro = new ResizeObserver(chRedrawAll); ro.observe($('#chGrid'));
  addEventListener('pagehide', dsFlushNow);
  CH.deskHtml = null; chToolbar(); chStratRender(); chLoad();
  for (const p of LY.panes) if (p !== CH) chWith(p, () => chLoad(true)); // the other charts: their bars, or a refresh of the ones they have
  TPL.ready = false; chTplRender(); psLoad();
  tplLoad().then(() => { // a browser with no chart setup of its own starts from the default template
    const d = CH.fresh && TPL.list.find(x => x.name === TPL.def);
    if (d && $('#chCv')) tplApply(d, true);
    CH.fresh = false;
  });
  const seq = routeSeq;
  streamWant(chStreamSyms(), eventsAccount(), chOnQuotes);
  let n = 0;
  const t = setInterval(() => {
    chClock();
    if (document.hidden || seq !== routeSeq) return;
    n++;
    // Streaming keeps the last bar current; reloading fills gaps and corrects it. Without a stream, reload more often.
    for (const p of LY.panes) chWith(p, () => {
      const every = chIntraday() ? (priceStreaming() ? 60 : 20) : 300;
      if (n % every === 0) chLoad(true);
      if (CH.ind.cd && (chIntraday() || CH.tf === 'D')) chRedraw(); // the countdown to the bar's close
    });
    if (n % 60 === 0) chBias();
    if (n % 60 === 30 && optOn()) choLoad(); // the chain (and positions) about once a minute
    if (n % 30 === 15) new Set(LY.panes.map(p => p.sym)).forEach(sym => dsLoad(sym)); // drawings changed in another window
    if (WL.open && n % (priceStreaming() ? 60 : 20) === 5) wlQuotes(); // the watchlist's quotes (streamed prices move them in between)
  }, 1000);
  chClock();
  return () => { dsFlush(); removeEventListener('pagehide', dsFlushNow); clearInterval(t); ro.disconnect(); LY.panes.forEach(p => { cancelAnimationFrame(p.raf); p.raf = 0; }); LY.hover = null; };
}
/* recent symbols: the chart's symbol box is a dropdown of the symbols opened lately (newest first, up to 30), then
   popular ones. The list lives in data/recent-symbols.json (each add or remove is one server-side change, so windows
   don't overwrite each other) or, without a server, in localStorage. A symbol is added once its bars load, so typos
   that load nothing stay out. */
const RC = {syms: [], local: false, ready: null, hi: -1, all: false};
const RC_KEY = 'strikelab.recent', RC_MAX = 30;
const RC_POP = [...new Set(['SPX', 'SPY', 'QQQ', 'IWM', 'NDX', 'RUT', 'VIX', ...Object.keys(TICKERS)])];
const rcName = s => { // an option contract reads as its root, expiration, strike and side
  const o = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(s);
  if (o) return `${o[1]} ${new Date(Date.UTC(2000 + +o[2], o[3] - 1, +o[4])).toLocaleDateString('en-US', {month: 'short', day: 'numeric', timeZone: 'UTC'})} '${o[2]} ${+o[6] / 1000} ${o[5] === 'C' ? 'call' : 'put'}`;
  return TICKERS[s]?.[0] || MK_NAMES[s] || FX.syms.get(s)?.desc || '';
};
function rcLoad(fresh) {
  if (RC.ready && !fresh) return RC.ready;
  return RC.ready = api('/api/recent').then(r => { RC.local = false; RC.syms = r.syms; }, () => {
    RC.local = true; // no server: this browser's list
    try { const j = JSON.parse(lsGet(RC_KEY) || '[]'); RC.syms = Array.isArray(j) ? j.filter(x => typeof x === 'string').slice(0, RC_MAX) : []; } catch { RC.syms = []; }
  });
}
async function rcEdit(sym, add) {
  await rcLoad();
  if (add && RC.syms[0] === sym) return;
  RC.syms = [...(add ? [sym] : []), ...RC.syms.filter(x => x !== sym)].slice(0, RC_MAX);
  if (RC.local) lsSet(RC_KEY, JSON.stringify(RC.syms));
  else try { RC.syms = (await api(add ? '/api/recent/add' : '/api/recent/remove', {symbol: sym})).syms; } catch { /* kept here; the next load brings the server's list back */ }
  if (RC.box && rcIsOpen(RC.box)) rcRender();
}
const rcAdd = sym => rcEdit(sym, true);
// Every symbol box (chart, builder, optimizer, compare, watchlist) is this combobox: sbHtml() writes it, SB[id] says
// what the box holds (cur), what a pick does (pick), and whether leaving it restores the current symbol (keep;
// the add boxes keep what's typed instead). Events are delegated in sbWire(), so boxes re-rendered by innerHTML work.
const SB = {};
const sbHtml = (id, val, attrs = '', cls = '') => `<div class="dd sym-dd ${cls}" id="${id}Dd"><input id="${id}" class="sb-in" value="${esc(val || '')}" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${id}List" spellcheck="false" autocomplete="off" ${attrs}><button class="sym-arrow" type="button" tabindex="-1" aria-label="Recent and popular symbols" title="Recent and popular symbols">&#9662;</button><div class="dd-panel sym-list" id="${id}List" role="listbox"></div></div>`;
const sbBox = id => SB[id] && $('#' + id) ? {id, inp: $('#' + id), dd: $('#' + id + 'Dd'), list: $('#' + id + 'List'), ...SB[id]} : null;
// The rows to show: everything when the list was opened with the arrow (or the box still holds its current symbol),
// otherwise the symbols starting with what's typed, then names containing it.
function rcRows(b) {
  const q = b.inp.value.trim().toUpperCase(), all = RC.all || !q || q === b.cur();
  const rows = [...RC.syms.map(sym => ({sym, rec: true})), ...RC_POP.filter(x => !RC.syms.includes(x)).map(sym => ({sym, rec: false})),
    ...[...FX.syms.keys()].filter(x => !RC.syms.includes(x)).sort().map(sym => ({sym, rec: 'fx'}))]; // MetaTrader's Market Watch
  if (all) return rows;
  const pre = rows.filter(r => r.sym.startsWith(q)), nm = rows.filter(r => !r.sym.startsWith(q) && rcName(r.sym).toUpperCase().includes(q));
  return [...pre.sort((a, b) => (b.sym === q) - (a.sym === q)), ...nm];
}
function rcRender() {
  const b = RC.box && sbBox(RC.box); if (!b?.list) return;
  const rows = rcRows(b), cur = b.cur(); RC.rows = rows;
  RC.hi = Math.min(RC.hi, rows.length - 1);
  let html = '', sec = null;
  rows.forEach((r, i) => {
    if (r.rec !== sec) { sec = r.rec; html += `<div class="sym-head">${r.rec === 'fx' ? 'MetaTrader 5' : r.rec ? 'Recent' : 'Popular'}</div>`; }
    html += `<div class="sym-row${i === RC.hi ? ' hi' : ''}${r.sym === cur ? ' cur' : ''}" role="option" id="${b.id}Opt${i}" aria-selected="${i === RC.hi}" data-symi="${i}"><b>${esc(r.sym)}</b><span>${esc(rcName(r.sym))}</span>`
      + (r.rec === true ? `<button class="ci-x" data-symx="${esc(r.sym)}" title="Remove from recent" aria-label="Remove ${esc(r.sym)} from recent">&times;</button>` : '') + '</div>';
  });
  b.list.innerHTML = html || `<div class="sym-none muted">Press Enter to use ${esc(b.inp.value.trim().toUpperCase())}.</div>`;
  if (RC.hi >= 0) $(`#${b.id}Opt${RC.hi}`)?.scrollIntoView({block: 'nearest'});
  b.inp.setAttribute('aria-activedescendant', RC.hi >= 0 ? `${b.id}Opt${RC.hi}` : '');
}
const rcIsOpen = id => !!$('#' + id + 'Dd')?.classList.contains('open');
function rcOpen(id, all) {
  const b = sbBox(id); if (!b) return;
  if (RC.box && RC.box !== id) rcClose(RC.box);
  RC.box = id; RC.all = all; RC.hi = all ? -1 : RC.hi;
  if (!b.dd.classList.contains('open')) { closeMenus(b.dd); b.dd.classList.add('open'); b.inp.setAttribute('aria-expanded', 'true'); rcLoad(true).then(() => { if (rcIsOpen(id) && RC.box === id) rcRender(); }); }
  rcRender();
}
function rcClose(id, restore) {
  const b = sbBox(id); if (!b) return;
  b.dd.classList.remove('open'); b.inp.setAttribute('aria-expanded', 'false'); RC.hi = -1;
  if (RC.box === id) RC.box = null;
  if (restore && b.keep) b.inp.value = b.cur();
}
function rcPick(id, v) {
  const b = sbBox(id); if (!b) return;
  const s = String(v || '').trim().toUpperCase();
  rcClose(id);
  // the box shows the pick while it loads (a builder symbol can take a moment), so leaving it mustn't restore the old one
  if (b.keep) { b.inp.value = s || b.cur(); RC.picking = true; b.inp.blur(); RC.picking = false; if (s && s !== b.cur()) b.pick(s); }
  else if (s) { b.inp.value = ''; b.pick(s); }
}
Object.assign(SB, {
  chSym: {cur: () => CH.sym, pick: s => chSetSym(s), keep: true},
  tkr: {cur: () => B.q?.sym || '', pick: s => changeSymbol(s), keep: true},
  oSym: {cur: () => OPT.sym, pick: s => { s = cleanSym(s) || 'SPY'; $('#oSym').value = s; if (s !== OPT.sym || !OPT.q) { OPT.sym = s; OPT.q = null; optLoad(++routeSeq); } }, keep: true},
  chCmpIn: {cur: () => '', pick: s => cmpAdd(s), keep: false},
  wlAdd: {cur: () => '', pick: s => wlAdd(s), keep: false}
});
sbWire();
function sbWire() {
  const box = e => e.target.closest?.('.sym-dd')?.querySelector('.sb-in')?.id;
  document.addEventListener('mousedown', e => {
    const id = box(e); if (!id || !SB[id]) return;
    const inp = $('#' + id);
    if (e.target.closest('.sym-arrow')) { e.preventDefault(); if (rcIsOpen(id)) rcClose(id, true); else { inp.focus(); inp.select(); rcOpen(id, true); } return; }
    if (!e.target.closest('.sym-list')) return;
    // rows act on mousedown with the default prevented, so the box keeps focus (its blur would close the list first)
    e.preventDefault();
    const x = e.target.closest('[data-symx]'); if (x) return rcEdit(x.dataset.symx, false);
    const r = e.target.closest('[data-symi]'); if (r && RC.rows?.[+r.dataset.symi]) rcPick(id, RC.rows[+r.dataset.symi].sym);
  });
  const inBox = e => e.target.classList?.contains('sb-in') && SB[e.target.id] ? e.target.id : null;
  document.addEventListener('focusin', e => { const id = inBox(e); if (id && SB[id].keep) { e.target.select(); RC.sel = true; } });
  document.addEventListener('mouseup', e => { if (inBox(e) && RC.sel) { e.preventDefault(); RC.sel = false; } }); // keep the selection the focus made
  document.addEventListener('focusout', e => { const id = inBox(e); if (id) { RC.sel = false; rcClose(id, !RC.picking); } }); // leaving without Enter or a pick keeps the current symbol
  document.addEventListener('input', e => {
    const id = inBox(e); if (!id) return;
    RC.hi = -1; rcOpen(id, false);
    const q = e.target.value.trim().toUpperCase(); if (RC.rows?.[0]?.sym === q) { RC.hi = 0; rcRender(); }
  });
  document.addEventListener('keydown', e => {
    const id = inBox(e); if (!id) return;
    const open = rcIsOpen(id) && RC.box === id, inp = e.target;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      if (!open) return rcOpen(id, true);
      const k = RC.rows?.length || 0; if (!k) return;
      RC.hi = e.key === 'ArrowDown' ? (RC.hi + 1) % k : RC.hi <= 0 ? k - 1 : RC.hi - 1; rcRender();
    } else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); rcPick(id, open && RC.hi >= 0 ? RC.rows[RC.hi].sym : inp.value); }
    else if (e.key === 'Escape') { e.stopPropagation(); if (open) rcClose(id, true); else if (SB[id].keep) { inp.value = SB[id].cur(); inp.blur(); } }
  }, true);
}

// The chart shows an option contract (OCC symbol), not a stock or index.
const chOcc = () => /^[A-Z.]{1,6}\d{6}[CP]\d{8}$/.test(CH.sym);
// Opens the optimizer for the chart's underlying with a target price (and the options overlays' expiration, if one is picked).
const chOptimize = p => go(`#/optimize/${encodeURIComponent(chUnderlying())}/${(+p).toFixed(2)}${CH.ind.opt.exp ? '/' + CH.ind.opt.exp : ''}`);
const chUnderlying = () => (/^([A-Z.]{1,6})\d{6}[CP]\d{8}$/.exec(CH.sym)?.[1] || CH.sym).replace(/^(SPX|NDX|RUT|VIX)W$|^(NDX)P$/, '$1$2');
function chSetSym(v) {
  const s = String(v || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,20}$/.test(s)) { toast('Type a ticker like SPY, or an OCC option symbol'); $('#chSym').value = CH.sym; return; }
  dsFlush();
  Object.assign(CH, {sym: s, sel: null, pend: null, bias: null, bars: [], hist: {u: [], r: []}});
  dsLoad(s);
  chDtbRender();
  history.replaceState(null, '', '#/chart/' + s);
  document.title = `${s} chart — StrikeLab`;
  $('#chBuild').href = `#/build/long-call/${chUnderlying()}`;
  chSave(); chStratRender(); chLoad(); lySyncSym(s); streamWant(chStreamSyms(), eventsAccount(), chOnQuotes); wlRows();
}
function chToolbar() {
  $$('[data-chtf]').forEach(b => b.classList.toggle('on', b.dataset.chtf === CH.tf));
  $$('[data-chrange]').forEach(b => b.classList.toggle('on', b.dataset.chrange === CH.range));
  $$('[data-chtool]').forEach(b => b.classList.toggle('on', b.dataset.chtool === (CH.tool || '')));
  if ($('#chType')) $('#chType').value = CH.ind.ctype;
  rpMenuRender(); $('#chRpBtn')?.classList.toggle('on', !!CH.replay || CH.tool === 'replay');
  const mag = $('#chMag');
  if (mag) { mag.classList.toggle('on', CH.mag !== 'off'); mag.title = `Magnet: ${CH.mag === 'off' ? 'off' : CH.mag === 'weak' ? 'weak (snaps within 10 px)' : 'strong (always snaps)'} to the bar's open, high, low or close. Click to change; hold Ctrl to flip it while drawing.`; }
  const dm = $('#chDrawMenu'), groups = [...new Set(Object.values(DR).map(T => T.g))], n = chDraws().length;
  if (dm) dm.innerHTML = groups.map(gp => `<div class="ci-h">${gp}</div>${Object.entries(DR).filter(([, T]) => T.g === gp).map(([k, T]) => `<button data-chtool="${k}" class="${CH.tool === k ? 'on' : ''}"><i>${T.ic}</i>${T.name}</button>`).join('')}`).join('')
    + (dsNote() ? `<p class="muted ci-note dr-sync">${dsNote()}</p>` : '') + `<hr><button data-act="ch-hide"><i>${CH.hideDr ? '&#128065;' : '&#9711;'}</i>${CH.hideDr ? 'Show drawings' : 'Hide drawings'}</button><button data-act="ch-clear"${n ? '' : ' disabled'}><i>&times;</i>Remove all drawings (${n})</button>`;
  const I = CH.ind, intra = chIntraday();
  const num = (P, v, attr) => P[2] === 'sel' ? `<label class="ci-p"><span>${P[1]}</span><select ${attr}="${P[0]}">${P[3].map(([k, t]) => `<option value="${k}"${k === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`
    : `<label class="ci-p"><span>${P[1]}</span><input type="number" min="${P[2]}" max="${P[3]}" step="${P[4]}" value="${v}" ${attr}="${P[0]}"></label>`;
  const rows = I.list.map((it, k) => {
    if (it.type === 'pine') return pineRow(it, k);
    const T = CH_OV[it.type], off = ovIntra(it) && !intra;
    return `<div class="ci-row${off ? ' off' : ''}${T.p.length > 2 ? ' wide' : ''}" data-chi="${k}"${off ? ' title="Shows on intraday timeframes"' : ''}>
      <input type="checkbox" data-chon${it.on ? ' checked' : ''} aria-label="Show ${T.name}"><input type="color" data-chcolor value="${it.color}" aria-label="${T.name} color">
      <span class="ci-name">${T.name}</span>${T.p.map(P => num(P, it[P[0]], 'data-chp')).join('')}<button class="ci-x" data-chdel title="Remove">&times;</button></div>`;
  }).join('');
  $('#chInd').innerHTML = `<div class="ci-h">Indicators</div>${rows || '<p class="muted ci-note">None. Add one below.</p>'}
    <select id="chAdd" aria-label="Add an indicator"><option value="">+ Add indicator…</option>${Object.entries(CH_OV).map(([k, T]) => `<option value="${k}">${T.name}${T.intra === true ? ' (intraday)' : ''}</option>`).join('')}
      ${PS.list.length ? `<optgroup label="Your Pine scripts">${PS.list.map(x => `<option value="pine:${esc(x.id)}">${esc(x.name)}</option>`).join('')}</optgroup>` : ''}</select>
    <div class="ci-h">Pine scripts</div>${pineList()}
    <div class="ci-h">Lower panes <span class="muted">(up to ${CH_LOWMAX}, click to show or hide)</span></div><div class="seg ci-lows">${Object.entries(CH_LOW).map(([k, T]) => `<button data-chlow="${k}" class="${I.lower.includes(k) ? 'on' : ''}">${T.name}</button>`).join('')}</div>
    ${I.lower.filter(k => CH_LOW[k].p.length).map(k => `<div class="ci-row ci-lowp" data-chlk="${k}"><span class="ci-name">${CH_LOW[k].name}</span>${CH_LOW[k].p.map(P => num(P, I.low[k][P[0]], 'data-chlp')).join('')}</div>`).join('')}
    <div class="ci-h">Compare symbols <span class="muted">(percent change from the left edge)</span></div>
    ${CH.cmp.map((c, k) => `<div class="ci-row" data-cmpk="${k}"><input type="color" data-cmpcolor value="${c.color}" aria-label="${esc(c.sym)} color"><span class="ci-name">${esc(c.sym)}</span>
      <span class="muted ci-cmperr">${esc(CH.cmpBars[c.sym]?.err || '')}</span><button class="ci-x" data-cmpdel title="Remove">&times;</button></div>`).join('')}
    ${CH.cmp.length < CMP_MAX ? `<div class="ci-row ci-cmpadd">${sbHtml('chCmpIn', '', 'placeholder="Symbol, e.g. QQQ or VIX" aria-label="Symbol to compare"')}<button class="btn xs" data-act="ch-cmp-add">Add</button></div>` : ''}
    <p class="muted ci-note">Same formulas as Pine Script. Indexes like SPX have no volume, so their VWAP is time-weighted, the volume pane stays empty and the volume profile counts time at each price instead. Use &#9875; in the toolbar for an anchored VWAP.</p>
    <button class="btn xs" data-act="ch-ind-reset">${TPL.def ? `Reset to “${esc(TPL.def)}”` : 'Reset to defaults'}</button>`;
}
function chClick(e) {
  const t = e.target;
  const cm = t.closest('[data-cm]'); if (cm) return chMenuAct(cm.dataset.cm);
  if (t.closest('[data-cp="toggle"]')) return cpToggle();
  if (wlClick(t)) return;
  if (t.closest('#chCp')) return cpClick(t);
  if (!t.closest('#chMenu, #chCv')) chMenuClose();
  const del = t.closest('[data-chdel]');
  if (del) { CH.ind.list.splice(+del.closest('[data-chi]').dataset.chi, 1); PS.open.clear(); chSave(); chToolbar(); chCalc(); return chRedraw(); }
  const pa = t.closest('[data-pinadd]'); if (pa) return pineAdd(pa.dataset.pinadd);
  const pe = t.closest('[data-pined]'); if (pe) return pineEdit(pe.dataset.pined);
  const pd = t.closest('[data-pindel]'); if (pd) return pineDel(pd.dataset.pindel);
  const pl = t.closest('[data-peline]'); if (pl) return pineGoLine(+pl.dataset.peline);
  if (t.closest('[data-act="pine-new"]')) return pineEdit(null);
  if (t.closest('[data-act="pine-close"]')) return pineClose();
  if (t.closest('[data-act="pine-save"]')) return pineSave(false);
  if (t.closest('[data-act="pine-save-add"]')) return pineSave(true);
  const pr = t.closest('[data-pinreset]');
  if (pr) { const it = CH.ind.list[+pr.closest('[data-chi]').dataset.chi]; if (it) { it.in = {}; chSave(); chToolbar(); chCalc(); chRedraw(); } return; }
  const pp = t.closest('.ci-pin[data-props] > summary'); if (pp) { const k = +pp.closest('[data-chi]').dataset.chi; if (PS.openP.has(k)) PS.openP.delete(k); else PS.openP.add(k); return; }
  const prr = t.closest('[data-propreset]');
  if (prr) { const it = CH.ind.list[+prr.closest('[data-chi]').dataset.chi]; if (it) { it.props = {}; chSave(); chCalc(); chToolbar(); chRedraw(); } return; }
  const ctab = t.closest('[data-cttab]'); if (ctab) { TEST.tab = ctab.dataset.cttab; TEST.open = true; return chTestRender(); }
  if (t.closest('[data-cttoggle]')) { TEST.open = !TEST.open; chTestRender(); return chRedraw(); }
  const cgo = t.closest('[data-ctgo]'); if (cgo) { CH.view.right = Math.min(CH.bars.length + 2, +cgo.dataset.ctgo + CH.view.n * 0.3); CH.auto = true; return chRedraw(); }
  const ps = t.closest('.ci-pin > summary'); if (ps) { const k = +ps.closest('[data-chi]').dataset.chi; if (PS.open.has(k)) PS.open.delete(k); else PS.open.add(k); return; }
  const ta = t.closest('[data-chtpl]'); if (ta) { const tp = TPL.list[+ta.dataset.chtpl]; if (tp) tplApply(tp); return; }
  const td = t.closest('[data-chtpldef]');
  if (td) { const tp = TPL.list[+td.dataset.chtpldef]; if (tp) tplCall('default', {name: tp.name === TPL.def ? null : tp.name}).catch(er => toast(er.message)); return; }
  const tx = t.closest('[data-chtpldel]');
  if (tx) { const tp = TPL.list[+tx.dataset.chtpldel]; if (tp && confirm(`Delete the template “${tp.name}”?`)) tplCall('delete', {name: tp.name}).then(() => toast(`Deleted ${tp.name}`), er => toast(er.message)); return; }
  if (t.closest('[data-act="ch-tpl-save"]')) return tplSaveCur();
  const nl = t.closest('[data-nh-load]'); if (nl) return nhLoad(nl.dataset.nhLoad);
  if (t.closest('[data-act="nh-min"]')) { CH.deskMin = !CH.deskMin; return chDeskRender(); }
  if (t.closest('.nh-set > summary')) { CH.nhSetOpen = !t.closest('details').open; return; }
  if (t.closest('[data-act="nh-reset"]') && CH.ind.strat) { CH.ind.strat = stNorm(CH.ind.strat.id); chSave(); chStratRender(); chCalc(); return chRedraw(); }
  const tf = t.closest('[data-chtf]'); if (tf) { CH.tf = tf.dataset.chtf; CH.days = null; CH.fit = null; CH.range = null; chSave(); chToolbar(); lySyncTf(); return chLoad(); }
  const lm = t.closest('[data-lymode]'); if (lm) return lySet(lm.dataset.lymode);
  const rg = t.closest('[data-chrange]');
  if (rg) {
    const [k, tfk, days, fit] = CH_RANGES.find(r => r[0] === rg.dataset.chrange), now = new Date();
    Object.assign(CH, {tf: tfk, range: k, days: days === 'ytd' ? Math.ceil((now - new Date(now.getFullYear(), 0, 1)) / DAY) + 1 : days,
      fit: fit || {days: Math.ceil((now - new Date(now.getFullYear(), 0, 1)) / DAY) + 1}});
    chToolbar(); return chLoad();
  }
  if (rpClick(t)) return;
  if (t.closest('#chAlerts') && chAlertsClick(t)) return;
  const tl = t.closest('[data-chtool]');
  if (tl) { CH.tool = tl.dataset.chtool || null; CH.pend = null; if (tl.closest('#chDrawMenu, #chRpMenu')) closeMenus(); chToolbar(); return chRedraw(); }
  const dta = t.closest('[data-dta]'); if (dta) return drAct(dta.dataset.dta);
  const opr = t.closest('[data-optprof]');
  if (opr && !opr.disabled) { CH.ind.opt.prof = opr.dataset.optprof; chSave(); if (optOn()) choLoad(); else { chOptRender(); chRedraw(); } return; }
  if (t.closest('[data-act="opt-desk"]')) return optDesk();
  if (t.closest('[data-act="ch-mag"]')) { CH.mag = {off: 'weak', weak: 'strong', strong: 'off'}[CH.mag]; chSave(); chToolbar(); return toast(`Magnet ${CH.mag}`); }
  if (t.closest('[data-act="ch-undo"]')) return drUndo(false);
  if (t.closest('[data-act="ch-redo"]')) return drUndo(true);
  if (t.closest('[data-act="ch-hide"]')) { CH.hideDr = !CH.hideDr; CH.sel = null; closeMenus(); chSave(); chToolbar(); chDtbRender(); return chRedraw(); }
  const lw = t.closest('[data-chlow]');
  if (lw) {
    const L = CH.ind.lower, k = lw.dataset.chlow, j = L.indexOf(k);
    if (j >= 0) L.splice(j, 1); else if (L.length >= CH_LOWMAX) return toast(`Up to ${CH_LOWMAX} lower panes. Hide one first.`); else L.push(k);
    chSave(); chToolbar(); chCalc(); return chRedraw();
  }
  if (t.closest('[data-act="ch-cmp-add"]')) return cmpAdd($('#chCmpIn')?.value);
  const cdel = t.closest('[data-cmpdel]');
  if (cdel) { const c = CH.cmp.splice(+cdel.closest('[data-cmpk]').dataset.cmpk, 1)[0]; if (c) delete CH.cmpBars[c.sym]; chSave(); chToolbar(); chCalc(); chRedraw(); return streamWant(chStreamSyms(), eventsAccount(), chOnQuotes); }
  if (t.closest('[data-act="ch-clear"]')) { const n = chDraws().length; if (!n) return; drBefore(); CH.draw[CH.sym] = []; CH.sel = null; closeMenus(); chSave(); chToolbar(); chDtbRender(); toast(`Removed ${n} drawing${n === 1 ? '' : 's'}. Ctrl+Z brings them back.`, 3500); return chRedraw(); }
  if (t.closest('[data-act="ch-ind-reset"]')) {
    const d = TPL.list.find(x => x.name === TPL.def);
    if (d) return tplApply(d);
    const {ext, strat, ctype, scale, inv, ba, cd, opt} = CH.ind;
    CH.ind = {...CH_IND0(), ext, strat, ctype, scale, inv, ba, cd, opt}; chSave(); chToolbar(); chCalc(); return chRedraw();
  }
  const lt = t.closest('.ch-latest'); if (lt) { const p = LY.panes.find(q => q.el?.chLatest === lt); if (p) { chActivate(p); CH.view.right = CH.bars.length + 2; chRedraw(); } return; }
}
function chIndChange(e) {
  const el = e.target, I = CH.ind;
  if (el.id === 'chCmpIn') return;
  if (el.id === 'chAdd') {
    if (!el.value) return;
    if (el.value.startsWith('pine:')) return pineAdd(el.value.slice(5));
    const used = I.list.map(x => x.color), ma = /^(ema|sma|wma)$/.test(el.value);
    // a new VWAP comes with two bands (saved ones without band settings keep none)
    I.list.push(chItem(el.value, ma ? {color: CH_PAL.find(c => !used.includes(c)) || CH_OV[el.value].color} : el.value === 'vwap' ? {b1: 1, b2: 2} : {}));
    chSave(); chToolbar(); chCalc(); return chRedraw();
  }
  const row = el.closest('[data-chi]'), it = row && I.list[+row.dataset.chi];
  if (it && el.dataset.chprop !== undefined) pinePropSet(it, el);
  else if (it && el.dataset.chpin !== undefined) pineInputSet(it, el);
  else if (it) {
    if (el.hasAttribute('data-chon')) it.on = el.checked;
    else if (el.hasAttribute('data-chcolor')) { if (HEX6.test(el.value)) it.color = el.value; }
    else if (el.dataset.chp) {
      const P = CH_OV[it.type].p.find(p => p[0] === el.dataset.chp), wasOff = ovIntra(it) && !chIntraday();
      el.value = it[P[0]] = chPv(P, el.value);
      if (wasOff !== (ovIntra(it) && !chIntraday())) chToolbar(); // the anchor decides whether it shows on this timeframe
    }
  }
  const lk = el.closest('[data-chlk]')?.dataset.chlk;
  if (el.dataset.chlp && lk && CH_LOW[lk]) { const P = CH_LOW[lk].p.find(p => p[0] === el.dataset.chlp); el.value = I.low[lk][P[0]] = chParam(P, el.value); }
  const ck = el.closest('[data-cmpk]');
  if (ck && el.hasAttribute('data-cmpcolor') && HEX6.test(el.value)) CH.cmp[+ck.dataset.cmpk].color = el.value;
  chSave(); chCalc(); chRedraw();
}

/* chart templates: named indicator setups, kept on the StrikeLab server (data/chart-templates.json) so every browser
   sees them; the demo site has no server, so there they stay in this browser */
const CH_TPL_KEY = 'strikelab.chartTemplates';
const TPL = {list: [], def: null, ready: false, local: false, err: null};
function tplSet(r) {
  TPL.list = Array.isArray(r?.templates) ? r.templates.filter(x => x && typeof x.name === 'string') : [];
  TPL.def = TPL.list.some(x => x.name === r?.default) ? r.default : null;
  TPL.ready = true; TPL.err = null;
  chTplRender(); if ($('#chInd')) chToolbar();
}
async function tplLoad() {
  TPL.local = !!LIVE.status?.noServer;
  if (TPL.local) { let r = {}; try { r = JSON.parse(lsGet(CH_TPL_KEY) || '{}') || {}; } catch { /* bad saved value */ } return tplSet(r); }
  try { tplSet(await api('/api/chart/templates')); } catch (e) { TPL.err = e.message; chTplRender(); }
}
// save {name, ind, tf?}, delete {name}, default {name | null}; the server answers with the whole list.
async function tplCall(op, body) {
  if (!TPL.local) return tplSet(await api('/api/chart/templates/' + op, body));
  const r = {templates: [...TPL.list], default: TPL.def}, name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  if (op === 'save') {
    if (!name || name.length > 40 || /[<>]/.test(name)) throw new Error('Name the template in 1 to 40 characters (no < or >).');
    const i = r.templates.findIndex(x => x.name.toLowerCase() === name.toLowerCase()), row = {name, ind: body.ind, ...(body.tf ? {tf: body.tf} : {}), saved: new Date().toISOString()};
    if (i < 0) r.templates.push(row); else { if (r.default === r.templates[i].name) r.default = name; r.templates[i] = row; }
  } else if (op === 'delete') { r.templates = r.templates.filter(x => x.name !== name); if (r.default === name) r.default = null; }
  else if (op === 'default') r.default = body.name == null ? null : name;
  lsSet(CH_TPL_KEY, JSON.stringify(r)); tplSet(r);
}
function tplApply(t, quiet) {
  const keep = !(t.ind && Object.hasOwn(t.ind, 'strat')); // templates saved before strategies existed leave the strategy alone
  const old = CH.ind, nn = chNorm(t.ind);
  for (const k of ['ctype', 'scale', 'inv', 'ba', 'cd', 'opt']) if (!(t.ind && Object.hasOwn(t.ind, k))) nn[k] = old[k]; // older templates keep the chart's look
  CH.ind = {...nn, ext: old.ext, ...(keep ? {strat: old.strat} : {})}; chStratRender();
  if (t.tf && CH_TF[t.tf] && t.tf !== CH.tf) { Object.assign(CH, {tf: t.tf, days: null, fit: null, range: null}); chSave(); chToolbar(); chLoad(); }
  else { chSave(); chToolbar(); chCalc(); chRedraw(); }
  if (!quiet) toast(`Applied ${t.name}`);
}
async function tplSaveCur() {
  const inp = $('#chTplName'), name = inp.value.trim().replace(/\s+/g, ' ');
  if (!name) { inp.focus(); return toast('Name the template first'); }
  const ex = TPL.list.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (ex && !confirm(`Replace the template “${ex.name}”?`)) return;
  const {list, lower, low, strat, ctype, scale, inv, opt} = CH.ind;
  try { await tplCall('save', {name, ind: JSON.parse(JSON.stringify({list, lower, low, strat, ctype, scale, inv, opt: {...opt, exp: ''}})), ...($('#chTplTf').checked ? {tf: CH.tf} : {})}); toast(`Saved ${name}`); }
  catch (e) { toast(e.message); }
}
function chTplRender() {
  const el = $('#chTpl'); if (!el) return;
  if (!TPL.ready) { el.innerHTML = `<p class="muted ci-note">${TPL.err ? esc(`Couldn't load templates: ${TPL.err}`) : 'Loading templates…'}</p>`; return; }
  el.innerHTML = `<div class="ci-h">Templates</div>${TPL.list.length ? TPL.list.map((t, k) => {
    const d = t.name === TPL.def;
    return `<div class="tpl-row"><button class="tpl-go" data-chtpl="${k}" title="Apply">${esc(t.name)}${t.tf ? ` <span class="muted">${esc(t.tf)}</span>` : ''}</button>
      <button class="tpl-ic${d ? ' on' : ''}" data-chtpldef="${k}" title="${d ? 'The default: Reset uses it, and so does a browser with no chart setup yet. Click to clear.' : 'Make this the default'}">${d ? '&#9733;' : '&#9734;'}</button>
      <button class="tpl-ic" data-chtpldel="${k}" title="Delete">&times;</button></div>`;
  }).join('') : '<p class="muted ci-note">None yet. Set up your indicators, then save them here.</p>'}
    <div class="ci-h">Save the current setup</div>
    <div class="tpl-save"><input id="chTplName" maxlength="40" placeholder="Template name" aria-label="Template name" autocomplete="off"><button class="btn xs blue" data-act="ch-tpl-save">Save</button></div>
    <label class="chk tpl-tf"><input type="checkbox" id="chTplTf"> Include the timeframe</label>
    <p class="muted ci-note">${TPL.local ? 'Saved in this browser.' : 'Saved on your StrikeLab server, so every browser you sign in with sees them.'} Saving under an existing name replaces it.</p>`;
}

/* Pine scripts: the user's own indicators, compiled and run in the browser by public/js/pine.js. They're saved on the
   StrikeLab server (data/pine-scripts.json); the demo site keeps them in this browser. A chart item {type: 'pine', sid,
   on, in} points at a script by id and holds its input values. */
const PINE_KEY = 'strikelab.pineScripts';
const PS = {list: [], ready: false, local: false, err: null, comp: new Map(), run: new Map(), open: new Set(), openP: new Set()};
const psGet = id => PS.list.find(x => x.id === id);
const pineErrText = e => `${e.line ? `Line ${e.line}: ` : ''}${e.msg}`;
function psComp(s) { // compiled once per version of the source
  let c = PS.comp.get(s.id);
  if (!c || c.src !== s.source) {
    c = {src: s.source, r: window.Pine ? Pine.compile(s.source) : {ok: false, errors: [{msg: 'The Pine interpreter (js/pine.js) didn\'t load.'}], inputs: [], warnings: []}};
    PS.comp.set(s.id, c);
  }
  return c.r;
}
function psSet(r) {
  PS.list = Array.isArray(r?.scripts) ? r.scripts.filter(x => x && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.source === 'string') : [];
  PS.ready = true; PS.err = null;
  if ($('#chInd')) { chCalc(); chToolbar(); chRedraw(); }
}
async function psLoad() {
  PS.local = !!LIVE.status?.noServer;
  if (PS.local) { let r = {}; try { r = JSON.parse(lsGet(PINE_KEY) || '{}') || {}; } catch { /* bad saved value */ } return psSet(r); }
  try { psSet(await api('/api/pine/scripts')); } catch (e) { PS.err = e.message; if ($('#chInd')) chToolbar(); }
}
// save {id?, name, source} answers with the saved script's id; delete {id}. Without a server, the same rules apply here.
async function psCall(op, body) {
  if (!PS.local) { const r = await api('/api/pine/' + op, body); psSet(r); return r.saved; }
  const r = {scripts: [...PS.list]};
  let saved = null;
  if (op === 'save') {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 60 || /[<>]/.test(name)) throw new Error('Name the script in 1 to 60 characters (no < or >).');
    if (r.scripts.some(x => x.id !== body.id && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`You already have a script named ${name}.`);
    if (!body.id && r.scripts.length >= 40) throw new Error('You have 40 scripts. Delete one first.');
    const row = {id: body.id || Math.random().toString(16).slice(2, 14).padEnd(12, '0'), name, source: body.source, saved: new Date().toISOString()};
    const i = r.scripts.findIndex(x => x.id === row.id);
    if (i < 0) r.scripts.push(row); else r.scripts[i] = row;
    saved = row.id;
  } else r.scripts = r.scripts.filter(x => x.id !== body.id);
  try { localStorage.setItem(PINE_KEY, JSON.stringify(r)); } catch { throw new Error('This browser couldn\'t save it (storage is full or blocked).'); }
  psSet(r);
  return saved;
}
// Runs one chart item. A streamed price (same bar list, last bar moved or one added) only reruns the last bar.
function pineRun(it) {
  if (!PS.ready) return null;
  const s = psGet(it.sid);
  if (!s) return {err: 'This script was deleted.', name: 'Deleted script'};
  const c = psComp(s);
  if (!c.ok) return {err: pineErrText(c.errors[0]), name: s.name};
  const key = CH.pid + '|' + pineKey(it), sig = `${CH.sym}|${CH.tf}|${CH.ind.ext}`; // one runner per chart
  let R = PS.run.get(key);
  if (!R || R.comp !== c || R.sig !== sig) PS.run.set(key, R = {comp: c, sig, r: Pine.run(c, {inputs: it.in, props: it.props, tf: CH.tf, sym: CH.sym}), ref: null, last: null});
  const same = R.ref === CH.bars || pineSameHistory(R.ref, CH.bars);
  if (!(same && R.r.err && R.last)) R.last = R.r.update(CH.bars, {incremental: same, live: !CH.sim && chIntraday()});
  R.ref = CH.bars;
  return {res: R.last, meta: c.meta, name: s.name};
}
// A reload that only changed the last bar or added one (the usual minute refresh) can rerun just the end too.
function pineSameHistory(a, b) {
  if (!a || !b || b.length < a.length || b.length > a.length + 1) return false;
  for (let j = 0; j < a.length - 1; j++) { const x = a[j], y = b[j]; if (x.t !== y.t || x.o !== y.o || x.h !== y.h || x.l !== y.l || x.c !== y.c || x.v !== y.v) return false; }
  return true;
}
function pinePrune() {
  const keep = new Set(LY.panes.flatMap(p => p.ind.list.filter(x => x.type === 'pine').map(it => p.pid + '|' + pineKey(it))));
  for (const k of PS.run.keys()) if (!keep.has(k)) PS.run.delete(k);
}
function pineAdd(id) {
  const s = psGet(id); if (!s) return;
  if (CH.ind.list.length >= 24) return toast('That\'s 24 indicators. Remove one first.');
  CH.ind.list.push(chItem('pine', {sid: id}));
  chSave(); chCalc(); chToolbar(); chRedraw();
  toast(`Added ${s.name}`);
}
async function pineDel(id) {
  const s = psGet(id); if (!s || !confirm(`Delete the Pine script “${s.name}”? It comes off the chart too.`)) return;
  try {
    await psCall('delete', {id});
    CH.ind.list = CH.ind.list.filter(x => x.sid !== id); PS.open.clear();
    chSave(); chCalc(); chToolbar(); chRedraw();
    toast(`Deleted ${s.name}`);
  } catch (e) { toast(e.message); }
}
function pineList() {
  if (!PS.ready) return `<p class="muted ci-note">${PS.err ? esc(`Couldn't load your scripts: ${PS.err}`) : 'Loading your scripts…'}</p>`;
  return (PS.list.length ? PS.list.map(s => {
    const c = psComp(s);
    return `<div class="tpl-row"><button class="tpl-go" data-pinadd="${esc(s.id)}" title="Add to the chart">${esc(s.name)} <span class="muted">${c.ok ? (c.meta.strategy ? 'strategy' : c.meta.overlay ? 'price' : 'own pane') : 'has errors'}</span></button>
      <button class="tpl-ic" data-pined="${esc(s.id)}" title="Edit">&#9998;</button><button class="tpl-ic" data-pindel="${esc(s.id)}" title="Delete">&times;</button></div>`;
  }).join('') : '<p class="muted ci-note">None yet.</p>')
    + `<button class="btn xs" data-act="pine-new">+ New Pine script</button>
    <p class="muted ci-note">Paste an indicator() script from TradingView. ${PS.local ? 'Saved in this browser.' : 'Saved on your StrikeLab server.'}</p>`;
}
function pineRow(it, k) {
  const s = psGet(it.sid), c = s && psComp(s), run = CH.calc.pine?.[k];
  const name = !PS.ready ? 'Loading…' : !s ? 'Deleted script' : c.ok ? c.meta.title : s.name;
  const err = !PS.ready ? '' : !s ? 'This script was deleted. Remove it here.' : !c.ok ? pineErrText(c.errors[0]) : run?.res?.error ? pineErrText(run.res.error) : '';
  const ins = c?.ok ? c.inputs.filter(m => m.type !== 'time') : [];
  return `<div class="ci-row ci-pine" data-chi="${k}"><input type="checkbox" data-chon${it.on ? ' checked' : ''} aria-label="Show ${esc(name)}">
    <span class="ci-name">${esc(name)} <span class="muted">${c?.ok ? (c.meta.strategy ? 'Pine strategy' : c.meta.overlay ? 'Pine · price' : 'Pine · own pane') : 'Pine'}</span></span>
    ${s ? `<button class="ci-x" data-pined="${esc(s.id)}" title="Edit the script">&#9998;</button>` : ''}<button class="ci-x" data-chdel title="Remove">&times;</button>
    ${err ? `<p class="ci-err">${esc(err)}</p>` : ''}
    ${ins.length ? `<details class="ci-pin"${PS.open.has(k) ? ' open' : ''}><summary>Inputs (${ins.length})</summary><div class="nh-grid">${ins.map(m => pineInput(m, it.in[m.key])).join('')}</div>
      <button class="btn xs" data-pinreset>Reset inputs</button></details>` : ''}${c?.ok && c.meta.strategy ? pinePropsForm(it, c, k) : ''}</div>`;
}
function pineInput(m, v) {
  const val = v ?? m.def, at = `data-chpin="${esc(m.key)}"`, lab = `<span${m.tooltip ? ` title="${esc(m.tooltip)}"` : ''}>${esc(m.title)}</span>`;
  if (m.options?.length) return `<label class="ci-p">${lab}<select ${at}>${m.options.map(o => `<option${String(o) === String(val) ? ' selected' : ''}>${esc(String(o))}</option>`).join('')}</select></label>`;
  switch (m.type) {
    case 'bool': return `<label class="chk ci-p"><input type="checkbox" ${at}${val ? ' checked' : ''}> ${esc(m.title)}</label>`;
    case 'int': case 'float':
      return `<label class="ci-p">${lab}<input type="number" ${at} value="${val ?? ''}"${val == null ? ' placeholder="auto"' : ''}${m.min != null ? ` min="${m.min}"` : ''}${m.max != null ? ` max="${m.max}"` : ''} step="${m.step ?? (m.type === 'int' ? 1 : 'any')}"></label>`;
    case 'source': return `<label class="ci-p">${lab}<select ${at}>${Pine.SOURCES.map(o => `<option${o === val ? ' selected' : ''}>${o}</option>`).join('')}</select></label>`;
    case 'color': return `<label class="ci-p">${lab}<input type="color" ${at} value="${HEX6.test(val) ? val : '#2962ff'}"></label>`;
    default: return `<label class="ci-p">${lab}<input type="text" class="ci-txt" ${at} maxlength="200" value="${esc(val ?? '')}"></label>`;
  }
}
function pineInputSet(it, el) {
  const s = psGet(it.sid), c = s && psComp(s), m = c?.ok && c.inputs.find(q => q.key === el.dataset.chpin);
  if (!m) return;
  let v = m.type === 'bool' ? el.checked : m.type === 'int' || m.type === 'float' ? (el.value === '' ? undefined : +el.value) : el.value;
  if (m.type === 'int' && typeof v === 'number') v = Math.round(v);
  if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) delete it.in[m.key];
  else it.in = pinIns({...it.in, [m.key]: v});
}

/* Pine strategies: properties set on the chart, trade markers, and the strategy tester under the chart */
const STRAT_PROPS = {cap: [1, 1e12], qty: [1e-6, 1e9], pyramiding: [0, 100], comm: [0, 1e6], slip: [0, 10000]};
function pinProps(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  for (const [k, [a, z]] of Object.entries(STRAT_PROPS)) if (typeof o[k] === 'number' && Number.isFinite(o[k])) out[k] = k === 'pyramiding' ? Math.round(clamp(o[k], a, z)) : clamp(o[k], a, z);
  if (['fixed', 'cash', 'percent_of_equity'].includes(o.qtyType)) out.qtyType = o.qtyType;
  if (['percent', 'cash_per_contract', 'cash_per_order'].includes(o.commType)) out.commType = o.commType;
  if (typeof o.onClose === 'boolean') out.onClose = o.onClose;
  return out;
}
const pineKey = it => it.sid + '|' + JSON.stringify(it.in) + '|' + JSON.stringify(it.props || {});
function pinePropsForm(it, c, k) {
  const d = {...c.meta.strategy, ...it.props}, numIn = (key, label, step, title) => `<label class="ci-p"${title ? ` title="${title}"` : ''}><span>${label}</span><input type="number" min="0" step="${step}" value="${+d[key]}" data-chprop="${key}"></label>`;
  return `<details class="ci-pin"${PS.openP.has(k) ? ' open' : ''} data-props><summary>Strategy properties</summary><div class="nh-grid">
    ${numIn('cap', 'Initial capital', 'any')}
    <label class="ci-p"><span>Order size</span><input type="number" min="0" step="any" value="${+d.qty}" data-chprop="qty"><select data-chprop="qtyType">${[['fixed', 'contracts'], ['cash', 'dollars'], ['percent_of_equity', '% of equity']].map(([v, l]) => `<option value="${v}"${d.qtyType === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    ${numIn('pyramiding', 'Pyramiding', 1, 'Entries allowed in the same direction')}
    <label class="ci-p"><span>Commission</span><input type="number" min="0" step="any" value="${+d.comm}" data-chprop="comm"><select data-chprop="commType">${[['percent', '%'], ['cash_per_contract', '$ per contract'], ['cash_per_order', '$ per order']].map(([v, l]) => `<option value="${v}"${d.commType === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    ${numIn('slip', 'Slippage (ticks)', 1)}
    <label class="chk ci-p"><input type="checkbox" data-chprop="onClose"${d.onClose ? ' checked' : ''}> Fill orders on the bar's close</label></div>
    <button class="btn xs" data-propreset>Use the script's properties</button></details>`;
}
function pinePropSet(it, el) {
  const k = el.dataset.chprop, v = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : el.value === '' ? undefined : +el.value;
  const next = {...it.props}; if (v === undefined) delete next[k]; else next[k] = v;
  it.props = pinProps(next);
}
// Entries and exits on the price chart: arrows with their order ids, and a dotted line from each entry to its exit.
function pineTradeMarks(g, s, o) {
  const {i0, i1, x, y} = o, b = CH.bars, marks = [];
  for (const t of s.closed) {
    if (t.exitBar < i0 || t.bar > i1) continue;
    g.strokeStyle = t.profit >= 0 ? 'rgba(58,211,122,.8)' : 'rgba(255,84,112,.8)'; g.setLineDash([3, 3]); g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(x(t.bar), y(t.entry)); g.lineTo(x(t.exitBar), y(t.exitPrice)); g.stroke();
  }
  const last = b.length - 1;
  for (const t of s.open) { if (t.bar > i1) continue; g.strokeStyle = thc('muted', .7); g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x(t.bar), y(t.price)); g.lineTo(x(last), y(b[last].c)); g.stroke(); }
  g.setLineDash([]); g.lineWidth = 1;
  for (const f of s.fills) {
    if (f.i < i0 || f.i > i1) continue;
    const buy = f.side > 0, txt = `${f.id}${f.qty !== 1 ? ' ' + (buy ? '+' : '−') + +f.qty.toFixed(4) : ''}`.slice(0, 22);
    marks.push({i: f.i, at: buy ? 'below' : 'above', shape: 'tri', dir: buy ? 1 : -1, text: txt, color: f.entry ? (buy ? '#3b82f6' : '#f43f5e') : '#c084fc'});
  }
  chMarks(g, marks, {...o, legend: true});
}
const TEST = {k: null, tab: 'overview', open: true, html: ''};
function chTestRender() {
  const el = $('#chTest'); if (!el) return;
  const all = (CH.calc.pine || []).map((p, k) => p?.res?.strategy && !p.res.error ? {k, p} : null).filter(Boolean);
  if (!all.length) { if (!el.hidden) { el.hidden = true; el.innerHTML = ''; TEST.html = ''; chRedraw(); } return; }
  const cur = all.find(a => a.k === TEST.k) || all[0]; TEST.k = cur.k;
  const S = cur.p.res.strategy, M = S.m, cap = S.cfg.cap, sgn = v => v == null || v !== v ? '—' : `<b class="${v > 0 ? 'up' : v < 0 ? 'dn' : ''}">${v > 0 ? '+' : ''}${money(v, 2)}</b>`;
  const pc = (v, dp = 2) => v == null || v !== v ? '—' : v === Infinity ? '∞' : v.toFixed(dp) + '%', nb = (v, dp = 2) => v == null || v !== v ? '—' : v === Infinity ? '∞' : v.toFixed(dp);
  const sel = all.length > 1 ? `<select data-cttest aria-label="Strategy">${all.map(a => `<option value="${a.k}"${a.k === cur.k ? ' selected' : ''}>${esc(a.p.meta.title)}</option>`).join('')}</select>` : `<b>${esc(cur.p.meta.title)}</b>`;
  const head = `<div class="ct-h"><span class="ct-t">Strategy tester</span>${sel}
    <span class="ct-sum">Net ${sgn(M.net)} <i>(${pc(M.netPct)})</i> · ${M.trades} trade${M.trades === 1 ? '' : 's'} · ${pc(M.winPct, 1)} won · PF ${nb(M.pf)} · Max DD <b class="dn">${money(M.dd, 2)}</b>${S.open.length ? ` · Open ${sgn(M.open)}` : ''}${S.risk?.length ? ` · <b class="warn" title="${esc(S.risk.map(r => r.why).join('; '))}">Risk rule stopped trading${S.risk.length > 1 ? ` (${S.risk.length}×)` : ''}</b>` : ''}</span>
    <span class="seg ct-tabs">${[['overview', 'Overview'], ['trades', `Trades (${M.trades + S.open.length})`]].map(([k, l]) => `<button data-cttab="${k}" class="${TEST.tab === k ? 'on' : ''}">${l}</button>`).join('')}</span>
    <button class="ci-x" data-cttoggle title="${TEST.open ? 'Collapse' : 'Expand'}">${TEST.open ? '&#9662;' : '&#9652;'}</button></div>`;
  let body = '';
  if (TEST.open && TEST.tab === 'overview') {
    const cell = (l, v) => `<div><small>${l}</small><span>${v}</span></div>`;
    body = `<div class="ct-body ct-ov"><div class="ct-grid">${[
      ['Net profit', `${sgn(M.net)} <i>${pc(M.netPct)}</i>`], ['Gross profit / loss', `${sgn(M.gp)} / ${sgn(M.gl)}`], ['Closed trades', `${M.trades} <i>(${M.wins} won, ${M.losses} lost)</i>`],
      ['Percent profitable', pc(M.winPct, 1)], ['Profit factor', nb(M.pf)], ['Max drawdown', `<b class="dn">${money(M.dd, 2)}</b> <i>${pc(M.ddPct)}</i>`],
      ['Average trade', sgn(M.avg)], ['Average win / loss', `${sgn(M.avgWin)} / ${sgn(M.avgLoss)}`], ['Win / loss ratio', nb(M.avgWin / -M.avgLoss)],
      ['Largest win / loss', `${sgn(M.best)} / ${sgn(M.worst)}`], ['Average bars in a trade', nb(M.bars, 1)], ['Commission paid', money(M.fees, 2)],
      ['Long trades', `${M.long.n} · ${sgn(M.long.net)} · ${M.long.n ? pc(M.long.win / M.long.n * 100, 0) : '—'} won`], ['Short trades', `${M.short.n} · ${sgn(M.short.net)} · ${M.short.n ? pc(M.short.win / M.short.n * 100, 0) : '—'} won`],
      ['Open P/L', sgn(M.open)], ['Buy & hold (this range)', pc(M.hold)], ['Initial capital', money(cap, 0)], ['Equity now', money(M.equity, 2)],
      ...(S.risk?.length ? [['Risk rules', S.risk.slice(-3).map(r => { const d = new Date(r.t); return `${MONTHS[d.getMonth()]} ${d.getDate()} ${d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false})}: ${esc(r.why)}${r.scope === 'day' ? ' (rest of the day)' : ''}`; }).join('<br>')]] : []),
    ].map(([l, v]) => cell(l, v)).join('')}</div><canvas class="ct-eq" id="ctEq" aria-label="Equity curve"></canvas></div>`;
  } else if (TEST.open) {
    const b = CH.bars, when = i => { const d = new Date(b[i]?.t); return b[i] ? `${MONTHS[d.getMonth()]} ${d.getDate()} ${d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false})}` : ''; };
    const last = b[b.length - 1]?.c, rows = [...S.open.map(t => ({o: t, open: true})), ...S.closed.slice().reverse().map(t => ({o: t}))].slice(0, 300);
    body = `<div class="ct-body"><table class="ct-tbl"><thead><tr><th>#</th><th>Type</th><th>Entry</th><th>Exit</th><th>Qty</th><th>Profit</th><th>Bars</th></tr></thead><tbody>${rows.map(({o: t, open}, n) => {
      const pl = open ? t.dir * t.qty * (last - t.price) : t.profit, num = open ? 'Open' : S.closed.length - (n - S.open.length);
      return `<tr data-ctgo="${open ? t.bar : t.exitBar}"><td>${num}</td><td class="${t.dir > 0 ? 'up' : 'dn'}">${t.dir > 0 ? 'Long' : 'Short'}</td>
        <td>${esc(t.id)} <span class="muted">${when(t.bar)}</span> ${chFmt(open ? t.price : t.entry)}</td>
        <td>${open ? '<span class="muted">open</span>' : `${esc(t.exit)} <span class="muted">${when(t.exitBar)}</span> ${chFmt(t.exitPrice)}`}</td>
        <td>${+t.qty.toFixed(4)}</td><td>${sgn(pl)}${open ? '' : ` <i>${pc(t.pct)}</i>`}</td><td>${(open ? b.length - 1 : t.exitBar) - t.bar}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">No trades in this range yet.</td></tr>'}</tbody></table>${S.closed.length + S.open.length > 300 ? '<p class="muted ci-note">Showing the latest 300.</p>' : ''}</div>`;
  }
  const html = head + body, wasHidden = el.hidden;
  el.hidden = false;
  if (html !== TEST.html) { TEST.html = html; el.innerHTML = html; }
  const cv = $('#ctEq'); if (cv) chTestEq(cv, S.eq, cap);
  if (wasHidden) chRedraw();
}
function chTestEq(cv, eq, cap) {
  const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1; if (!W || !H) return;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const v = eq.filter(x => x != null && x === x); if (v.length < 2) return;
  const lo = Math.min(cap, ...v), hi = Math.max(cap, ...v), y = p => 6 + (hi - p) / (hi - lo || 1) * (H - 12), x = i => i / (eq.length - 1) * (W - 2) + 1;
  g.strokeStyle = thc('muted', .4); g.setLineDash([3, 3]); g.beginPath(); g.moveTo(0, y(cap)); g.lineTo(W, y(cap)); g.stroke(); g.setLineDash([]);
  g.lineWidth = 1.6; g.beginPath(); let pen = false;
  eq.forEach((p, i) => { if (p == null || p !== p) return; pen ? g.lineTo(x(i), y(p)) : g.moveTo(x(i), y(p)); pen = true; });
  g.strokeStyle = v[v.length - 1] >= cap ? '#3ad37a' : '#ff5470'; g.stroke();
  g.fillStyle = CHC.axis; g.font = '11px Inter, system-ui, sans-serif'; g.textBaseline = 'top'; g.fillText(`Equity ${money(v[v.length - 1], 0)}`, 6, 4);
}

/* the script editor: a panel over the chart */
const PE = {id: null, dirty: false, t: 0};
const PINE_NEW = '//@version=6\nindicator("My indicator", overlay=true)\nlength = input.int(20, "Length", minval=1)\nplot(ta.sma(close, length), "SMA", color=color.orange, linewidth=2)\n';
function pineEdit(id) {
  const s = id ? psGet(id) : null;
  if (id && !s) return;
  if ($('#pineEd') && !$('#pineEd').hidden && PE.dirty && !confirm('Discard the changes to the script that\'s open?')) return;
  closeMenus();
  let el = $('#pineEd');
  if (!el) {
    el = document.createElement('div'); el.id = 'pineEd'; el.className = 'pine-ed'; $('.chart-page').append(el);
    el.addEventListener('input', () => { PE.dirty = true; clearTimeout(PE.t); PE.t = setTimeout(pineCheck, 400); });
    el.addEventListener('keydown', pineEdKey);
  }
  PE.id = s ? s.id : null; PE.dirty = false;
  const onChart = s && CH.ind.list.some(x => x.sid === s.id);
  el.innerHTML = `<div class="pe-h"><b>${s ? 'Edit Pine script' : 'New Pine script'}</b><span class="muted">Pine v5/v6 indicators</span><button class="ci-x" data-act="pine-close" title="Close">&times;</button></div>
    <label class="pe-name"><span>Name</span><input id="peName" maxlength="60" value="${esc(s ? s.name : '')}" placeholder="Uses the indicator() title if empty" autocomplete="off"></label>
    <textarea id="peSrc" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" aria-label="Pine Script source">${esc(s ? s.source : PINE_NEW)}</textarea>
    <div class="pe-st" id="peSt"></div>
    <div class="pe-b"><button class="btn sm blue" data-act="pine-save">Save</button><button class="btn sm" data-act="pine-save-add">${onChart ? 'Save and close' : 'Save and add to chart'}</button><span class="muted">Ctrl+S saves · Tab indents</span></div>`;
  el.hidden = false;
  pineCheck();
  $('#peSrc').focus();
}
function pineClose(force) {
  const el = $('#pineEd'); if (!el) return;
  if (!force && PE.dirty && !confirm('Close without saving your changes?')) return;
  el.hidden = true; PE.dirty = false; clearTimeout(PE.t);
}
function pineEdKey(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); return pineSave(false); }
  if (e.key === 'Escape') { e.stopPropagation(); return; }
  if (e.key === 'Tab' && e.target.id === 'peSrc' && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    const ta = e.target, a = ta.selectionStart, z = ta.selectionEnd, v = ta.value;
    if (!e.shiftKey && a === z) { if (!document.execCommand('insertText', false, '    ')) ta.setRangeText('    ', a, z, 'end'); }
    else { // indent or outdent the selected lines
      const ls = v.lastIndexOf('\n', a - 1) + 1, block = v.slice(ls, z), out = block.split('\n').map(l => e.shiftKey ? l.replace(/^ {1,4}/, '') : '    ' + l).join('\n');
      ta.setSelectionRange(ls, z);
      if (!document.execCommand('insertText', false, out)) ta.setRangeText(out, ls, z, 'select');
      ta.setSelectionRange(ls, ls + out.length);
    }
    PE.dirty = true; clearTimeout(PE.t); PE.t = setTimeout(pineCheck, 400);
  }
}
// Compiles the editor's script and runs it on the chart's bars, so mistakes show before saving.
function pineCheck() {
  const st = $('#peSt'), ta = $('#peSrc'); if (!st || !ta) return;
  if (!window.Pine) { st.innerHTML = '<div class="pe-err">The Pine interpreter (js/pine.js) didn\'t load.</div>'; return; }
  const c = Pine.compile(ta.value), line = e => e.line ? ` data-peline="${e.line}"` : '';
  if (!c.ok) { st.innerHTML = `<div class="pe-err">${c.errors.map(e => `<div${line(e)}>${esc(pineErrText(e))}</div>`).join('')}</div>`; return; }
  let run = null;
  if (CH.bars.length) { try { run = Pine.run(c, {tf: CH.tf, sym: CH.sym}).update(CH.bars); } catch (e) { run = {error: {msg: e.message}}; } }
  const er = run?.error, n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  st.innerHTML = (er ? `<div class="pe-err"><div${line(er)}>${esc(pineErrText(er))}${er.bar != null ? ` (on bar ${er.bar + 1} of ${CH.bars.length})` : ''}</div></div>`
    : `<div class="pe-ok">&#10003; ${esc(c.meta.title)} ${c.meta.overlay ? 'draws on the price chart' : 'draws in its own pane'}${run ? `: ${n(run.plots.length, 'plot')}, ${n(run.shapes.length, 'shape series')}, ${n(run.hlines.length, 'level')}` : ''}${c.inputs.length ? `, ${n(c.inputs.length, 'input')}` : ''}.</div>`)
    + c.warnings.map(w => `<div class="pe-warn">${esc(w)}</div>`).join('');
}
function pineGoLine(n) {
  const ta = $('#peSrc'); if (!ta || !(n > 0)) return;
  const lines = ta.value.split('\n'), a = lines.slice(0, n - 1).reduce((s, l) => s + l.length + 1, 0);
  ta.focus(); ta.setSelectionRange(a, a + (lines[n - 1] || '').length);
  ta.scrollTop = Math.max(0, (n - 4) * parseFloat(getComputedStyle(ta).lineHeight || '18'));
}
async function pineSave(add) {
  const ta = $('#peSrc'), nm = $('#peName'); if (!ta) return;
  const src = ta.value, c = window.Pine ? Pine.compile(src) : {ok: false};
  const name = nm.value.trim() || (c.ok ? c.meta.title : '');
  if (!name) { toast('Name the script first'); return nm.focus(); }
  try {
    PE.id = await psCall('save', {id: PE.id, name, source: src}) || PE.id;
    PE.dirty = false; nm.value = name;
    if (add) { if (!CH.ind.list.some(x => x.sid === PE.id)) pineAdd(PE.id); pineClose(true); }
    toast(c.ok ? `Saved ${name}` : `Saved ${name}. It has errors, so it won't draw until they're fixed.`, c.ok ? 2200 : 5000);
  } catch (e) { toast(e.message, 5000); }
}

/* the Strategy menu and the desk panel */
function chStratRender() {
  const el = $('#chStrat'); if (!el) return;
  const st = CH.ind.strat, T = st && CH_STRAT[st.id];
  let h = `<div class="ci-h">Strategy</div><select id="chStratSel" aria-label="Strategy"><option value="">None</option>${Object.entries(CH_STRAT).map(([k, S]) => `<option value="${k}"${st?.id === k ? ' selected' : ''}>${S.name}</option>`).join('')}</select>`;
  if (T) {
    const D = deskGet(), num = (P, v) => {
      const k = stKind(P);
      if (k === 'bool') return `<label class="chk ci-p"><input type="checkbox" data-nhp="${P[0]}"${v ? ' checked' : ''}> ${P[1]}</label>`;
      if (k === 'time') return `<label class="ci-p"><span>${P[1]}</span><input type="time" step="60" value="${hm(v)}" data-nhp="${P[0]}"></label>`;
      if (k === 'sel') return `<label class="ci-p"><span>${P[1]}</span><select data-nhp="${P[0]}">${P[3].map(([o, t]) => `<option value="${o}"${o === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
      return `<label class="ci-p"><span>${P[1]}</span><input type="number" min="${P[2]}" max="${P[3]}" step="${P[4]}" value="${v}" data-nhp="${P[0]}"></label>`;
    };
    const groups = [...new Set(T.p.map(stGroup))].map(g => [g, T.p.filter(P => stGroup(P) === g)]);
    h += T.desk === false ? `<details class="nh-set"${CH.nhSetOpen ? ' open' : ''}><summary>Settings</summary>${groups.map(([g, ps]) => `<div class="ci-h">${g}</div><div class="nh-grid">${ps.map(P => num(P, st[P[0]])).join('')}</div>`).join('')}
      <button class="btn xs" data-act="nh-reset">Reset settings</button></details>` : `<div class="ci-h">Desk inputs · ${esc(CH.sym)} today</div>
      <div class="ci-row nh-desk"><label class="ci-p"><span>Regime</span><select data-nhd="regime">${NH_REGIMES.map(r => `<option${D.regime === r ? ' selected' : ''}>${r}</option>`).join('')}</select></label>
      ${[['magnet', 'Magnet / knot', 5], ['em', '1σ EM ±', 0.5], ['flip', 'Gamma flip', 5]].map(([k, l, s]) => `<label class="ci-p"><span>${l}</span><input type="number" min="0" step="${s}" value="${D[k] || ''}" placeholder="off" data-nhd="${k}"></label>`).join('')}</div>
      <p class="muted ci-note">From the morning GEX brief. They apply to today's bars only and clear tomorrow${D.old ? ` (the last ones were for ${esc(D.old)})` : ''}. Flies and BWBs center on the magnet, or on spot without one. AUTO is a price-only estimate of the regime, the weakest mode. Below the gamma flip there's no short premium.</p>
      <details class="nh-set"${CH.nhSetOpen ? ' open' : ''}><summary>Settings</summary>${groups.map(([g, ps]) => `<div class="ci-h">${g}</div><div class="nh-grid">${ps.map(P => num(P, st[P[0]])).join('')}</div>`).join('')}
      <button class="btn xs" data-act="nh-reset">Reset settings</button></details>`;
  }
  el.innerHTML = h + `<p class="muted ci-note">Runs on intraday charts. No Heroics is your own rule set; the ones marked lab are the Strategy lab's (each lists the timeframes it was tested on). Each trade shows as a long/short box sized from your long/short account settings. They suggest; you place every trade yourself.</p>`;
}
function chStratChange(e) {
  const el = e.target, I = CH.ind;
  if (el.id === 'chStratSel') { I.strat = el.value ? stNorm(el.value, I.strat?.id === el.value ? I.strat : {}) : null; CH.nhSeen = null; chSave(); chStratRender(); chCalc(); return chRedraw(); }
  if (el.dataset.nhd) {
    const k = el.dataset.nhd, D = deskGet(), d = {date: D.date, regime: D.regime, magnet: D.magnet, em: D.em, flip: D.flip};
    d[k] = k === 'regime' ? (NH_REGIMES.includes(el.value) ? el.value : 'AUTO') : Math.max(0, +el.value || 0);
    if (k !== 'regime') el.value = d[k] || '';
    CH.desk[CH.sym] = d;
  } else if (el.dataset.nhp && I.strat) {
    const P = CH_STRAT[I.strat.id].p.find(q => q[0] === el.dataset.nhp); if (!P) return;
    const k = stKind(P), tm = /^(\d{1,2}):(\d{2})/.exec(el.value);
    I.strat[P[0]] = stParam(P, k === 'bool' ? el.checked : k === 'time' ? (tm ? +tm[1] * 60 + +tm[2] : null) : el.value);
    if (k !== 'bool' && k !== 'sel') el.value = k === 'time' ? hm(I.strat[P[0]]) : I.strat[P[0]];
  }
  chSave(); chCalc(); chRedraw();
}
// The panel shows the last bar, like the script's table (barstate.islast).
function chDeskRender() {
  const el = $('#chDesk'); if (!el) return;
  const st = CH.ind.strat, T = st && CH_STRAT[st.id], R = CH.calc.st;
  let h = '';
  if (T && st.panel && CH.bars.length) {
    const head = sub => `<div class="dk-h"><span>${T.short}</span><span class="muted">${sub}</span><button data-act="nh-min" title="${CH.deskMin ? 'Expand' : 'Collapse'}">${CH.deskMin ? '&#9662;' : '&#9652;'}</button></div>`;
    const s = R?.S[R.S.length - 1];
    if (!chIntraday()) h = head('') + `<p class="dk-p muted">Runs on intraday charts. Pick 1m or 5m.</p>`;
    else if (!s) h = head('') + `<p class="dk-p muted">Warming up: it needs ${st.trend || st.slow} bars for the ${st.trend ? 'trend' : 'slow'} EMA.</p>`;
    else if (T.rows) {
      const rows = T.rows(s, st), tc = rows[0][2];
      h = head(`${new Date(s.t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})} bar`) + (CH.deskMin ? `<div class="dk-p"><b class="dk-tag ${tc}">${esc(rows[0][1])}</b></div>`
        : `<table class="dk-t">${rows.map(([k, v, c]) => `<tr><th>${k}</th><td class="${c || ''}">${esc(v)}</td></tr>`).join('')}</table>`);
    } else {
      const e = etInfo(s.t), cls = t => /CALL/.test(t) ? 'k-up' : /PUT/.test(t) || t === 'FLAT_ALL' ? 'k-dn' : t === 'EM_CONDOR' ? 'k-y' : /STAND|LOCKED/.test(t) ? 'k-m' : 'k-g', tc = cls(s.type);
      const rows = [['Regime', `${s.regime} (${s.regSrc})`, s.regSrc === 'BRIEF' ? 'k-b' : 'k-g'], ['Clock', s.clock, /FLAT/.test(s.clock) ? 'k-dn' : /NO NEW/.test(s.clock) ? 'k-o' : 'k-ok'],
        ['Bias', s.bias, s.bias === 'BULLISH' ? 'k-up' : s.bias === 'BEARISH' ? 'k-dn' : 'k-g'], ['Best', s.type, tc], ['Suggested', s.sug, tc], ['Backup', s.bak], ['Avoid', s.avoid, 'k-m'], ['Manage', s.manage],
        ['Magnet', `${Math.round(s.center)}${s.spotC ? '  ⚠ SPOT — SET MAGNET' : ' (knot)'}`, s.spotC ? 'k-warn' : ''], ['1σ EM', `±${s.em.toFixed(1)} (${s.emSrc}) / ${s.prof}`],
        ['Velocity', `${s.velTxt} / ${s.vel.toFixed(2)}`], ['Confidence', `${s.conf} / 100`], ['Rule', `NO RESCUE · FLAT ${hm(st.flat)}`, 'k-k']];
      h = head(`${hm(e.min)} ET bar`) + (CH.deskMin ? `<div class="dk-p"><b class="dk-tag ${tc}">${s.type}</b> ${esc(s.sug)}</div>` : `<table class="dk-t">${rows.map(([k, v, c]) => `<tr><th>${k}</th><td class="${c || ''}">${esc(v)}</td></tr>`).join('')}</table>`)
        + (s.legs || s.bLegs ? `<div class="dk-b">${s.legs ? `<button class="btn xs blue" data-nh-load="main" title="Opens ${esc(NH_LABEL[s.type])} in the builder on today's expiration, priced from the chain. Nothing is sent.">Open in builder</button>` : ''}${s.bLegs ? '<button class="btn xs" data-nh-load="bak">Backup in builder</button>' : ''}</div>` : '');
    }
  }
  if (h === CH.deskHtml) return;
  CH.deskHtml = h; el.innerHTML = h; el.hidden = !h;
}
// Load the suggested (or backup) structure on the nearest expiration, 0DTE during the session, priced from the chain.
function nhLoad(which) {
  const R = CH.calc.st, s = R?.S[R.S.length - 1], legs = s && (which === 'bak' ? s.bLegs : s.legs); if (!legs) return;
  const exp = at16(new Date());
  pendingLegs = {name: `No Heroics: ${which === 'bak' ? ({EM_CONDOR: 'Iron fly', CALL_DEBIT: 'Long call', PUT_DEBIT: 'Long put'}[s.type] || 'EM iron condor') + ' (backup)' : NH_LABEL[s.type]}`,
    legs: legs.map(([kind, q, K]) => ({id: ++legSeq, kind, side: Math.sign(q), qty: Math.abs(q), K, exp, iv: 0, cost: 0}))};
  go(`#/build/custom/${chUnderlying()}`);
}

// A full load (new symbol, timeframe or range) refits the view; a refresh keeps it. The newest load always wins.
async function chLoad(keepView) {
  const P = CH;
  if (keepView && CH.busy) return; // a full load is on its way
  if (CH.replay) { if (keepView) return; clearInterval(CH.replay.timer); CH.replay = null; rpRender(); } // live reloads wait for the replay; a new symbol or timeframe ends it
  const [iv, mins, fx] = chIv(CH.sym, CH.tf), key = `${CH.sym}|${CH.tf}|${CH.days}|${CH.ind.ext}`, seq = ++CH.seq, full = !keepView || key !== CH.key;
  CH.key = key;
  if (full) { CH.busy = true; CH.bars = []; CH.err = null; chMsg('Loading…'); chRedraw(); }
  let raw, sim = false, err = null;
  try {
    if (LIVE.on || fx) raw = (await api('/api/bars?' + new URLSearchParams({symbol: CH.sym, interval: iv, ...(CH.days ? {days: CH.days} : {}), ...(CH.ind.ext ? {session: 'all'} : {})}))).bars;
    else { raw = chSim(CH.sym, iv, CH.days || CH_SIMDAYS[iv]); sim = true; }
  } catch (e) { err = e; }
  chWith(P, () => chLoaded(raw, sim, err, seq, key, full, mins, fx));
}
function chLoaded(raw, sim, e, seq, key, full, mins, fx) {
  const P = CH, act = CH === LY.act;
  if (e) {
    if (seq !== CH.seq || !$('#chCv')) return;
    CH.busy = false; CH.err = e.message;
    // A failed refresh keeps the chart; a failed first load tries again a few times (Tradier is sometimes slow).
    if (!full && CH.bars.length) { if (act) $('#chNote').textContent = `Couldn't refresh: ${e.message}`; return; }
    if (CH.triesKey !== key) { CH.triesKey = key; CH.tries = 0; } // count tries per symbol and timeframe
    CH.tries++;
    chMsg(CH.tries <= 3 ? `${e.message} Trying again…` : e.message);
    if (CH.tries <= 3) setTimeout(() => chWith(P, () => { if (seq === CH.seq && $('#chCv')) { CH.key = ''; chLoad(); } }), 3000 * CH.tries);
    return;
  }
  if (seq !== CH.seq || !$('#chCv')) return;
  CH.busy = false; CH.tries = 0;
  const end = CH.bars.length - 1 - CH.view.right;
  CH.bars = chAgg(raw, mins, fx); CH.sim = sim; CH.err = null;
  chCalc();
  if (full) chFit(); else CH.view.right = CH.bars.length - 1 - end;
  if (full && CH.goT && CH.bars.length) { CH.view.right = Math.max(chIdxOf(CH.goT), 0) + Math.max(24, CH.view.n * 0.35); CH.goT = null; } // opened from a signal: room for its 20-bar box
  if (optOn()) choLoad(full); // the options overlays follow the bars (and a new symbol)
  if (full && CH.bars.length && act) rcAdd(CH.sym); // a symbol that loaded goes to the top of the recent list
  chMsg(CH.bars.length ? '' : `No ${CH.tf} bars for ${CH.sym}${chIntraday() ? '. Intraday bars only go back a few weeks.' : '.'}`);
  if (act) $('#chNote').textContent = fx ? fxNote() : sim ? 'Simulated prices: connect Tradier for real bars.' : LIVE.delayed ? 'Sandbox data, about 15 minutes delayed.' : priceStreaming() ? 'Live from Tradier, streaming.' : 'From Tradier.';
  chRedraw();
  if (full && act) chBias();
  cmpLoad();
}
const chMsg = s => { const el = $('#chMsg'); if (el) el.textContent = s; };
// 30m, 1h and 4h bars are built from 15-minute ones, counted from the 9:30 open like the exchange's own sessions.
// MetaTrader sends every timeframe as it is (fx), dated by the FX day (fxInfo).
function chAgg(raw, mins, fx) {
  const out = []; let cur = null, key = '';
  for (const b of raw) {
    const e = fx ? fxInfo(b.t) : etInfo(b.t), k = fx || !mins || mins <= 15 ? b.t : e.date + '|' + Math.floor((e.min - 570) / mins);
    if (k !== key || !cur) { key = k; cur = {...b, e}; out.push(cur); }
    else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v; }
  }
  return out;
}
// Without Tradier: a seeded random walk on weekday sessions that ends at the simulated quote.
const CH_SIMDAYS = {'1min': 5, '5min': 20, '15min': 40, daily: 730, weekly: 3650, monthly: 14600};
function chSim(sym, iv, days, ref = chUnderlying()) {
  const rnd = mulberry(hashStr(sym + iv)), mins = {'1min': 1, '5min': 5, '15min': 15}[iv], now = Date.now(), ts = [];
  let lastKey = '';
  for (let d = days; d >= 0; d--) {
    const day = addDays(new Date(), -d); if (!isWeekday(day)) continue;
    if (mins) { for (let m = 570; m < 960; m += mins) { const t = +nyTime(day, Math.floor(m / 60), m % 60); if (t <= now) ts.push(t); } continue; }
    const t = +nyTime(day, 9, 30), k = iv === 'weekly' ? Math.floor((day / DAY + 3) / 7) : iv === 'monthly' ? day.getFullYear() * 12 + day.getMonth() : t;
    if (t <= now && k !== lastKey) { ts.push(t); lastKey = k; }
  }
  const vol = (mins ? 0.0012 * Math.sqrt(mins) : 0.011) * (iv === 'weekly' ? 2.2 : iv === 'monthly' ? 4.6 : 1);
  let p = 100;
  const out = ts.map(t => { const o = p, c = o * (1 + (rnd() - 0.5) * 2 * vol), r = () => rnd() * vol * 0.6; p = c; return {t, o, h: Math.max(o, c) * (1 + r()), l: Math.min(o, c) * (1 - r()), c, v: Math.round(2e5 * (0.4 + rnd()))}; });
  const k = quote(ref).price / p;
  return out.map(b => ({...b, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k}));
}
/* compare symbols: bars for each loaded like the chart's (same timeframe, days and session), lined up by time
   (each chart bar takes the compare symbol's last bar at or before it) and drawn scaled to start at the chart's price */
const chStreamSyms = () => [...new Set(LY.panes.flatMap(p => [p.sym, ...p.cmp.map(c => c.sym)]))].concat(WL.open ? wlSyms() : []);
const cmpKey = () => `${CH.tf}|${CH.days}|${CH.ind.ext}`;
function cmpAdd(v) {
  const s = String(v || '').trim().toUpperCase();
  if (!CMP_SYM.test(s)) return toast('Type a ticker like QQQ or VIX');
  if (s === CH.sym || CH.cmp.some(c => c.sym === s)) return toast(`${s} is already on the chart`);
  if (CH.cmp.length >= CMP_MAX) return toast(`Up to ${CMP_MAX} compare symbols`);
  const used = CH.cmp.map(c => c.color);
  CH.cmp.push({sym: s, color: CMP_PAL.find(c => !used.includes(c)) || CMP_PAL[0]});
  if (CH.ind.scale !== 'pct') { CH.ind.scale = 'pct'; CH.auto = true; toast('Percent scale on, so every line starts together at the left edge (right-click the price axis to change it)', 4000); }
  chSave(); chToolbar(); $('#chCmpIn')?.focus();
  streamWant(chStreamSyms(), eventsAccount(), chOnQuotes);
  cmpLoad();
}
async function cmpLoad() {
  const P = CH;
  if (!P.cmp.length) return;
  const key = cmpKey(), seq = P.seq, errs = () => P.cmp.map(c => P.cmpBars[c.sym]?.err || '').join('|'), before = errs();
  await Promise.all(P.cmp.map(async ({sym}) => {
    let bars = null, err = null;
    const [iv, mins, fx] = chIv(sym, P.tf);
    try {
      const raw = LIVE.on || fx ? (await api('/api/bars?' + new URLSearchParams({symbol: sym, interval: iv, ...(P.days ? {days: P.days} : {}), ...(P.ind.ext ? {session: 'all'} : {})}))).bars
        : chSim(sym, iv, P.days || CH_SIMDAYS[iv], sym);
      bars = chAgg(raw, mins, fx); if (!bars.length) err = `No ${P.tf} bars`;
    } catch (e) { err = e.message; }
    const old = P.cmpBars[sym];
    if (err && old?.key === key && old.bars.length) return; // a failed refresh keeps the line
    P.cmpBars[sym] = {key, bars: bars || [], err};
  }));
  chWith(P, () => {
    if (seq !== CH.seq || !$('#chCv')) return;
    if (errs() !== before && CH === LY.act) chToolbar();
    chCalc(); chRedraw();
  });
}
function cmpAlign(cb, b) {
  if (!cb?.length) return null;
  const out = new Array(b.length).fill(null); let j = -1;
  for (let i = 0; i < b.length; i++) { while (j + 1 < cb.length && cb[j + 1].t <= b[i].t) j++; if (j >= 0) out[i] = cb[j].c; }
  return out;
}
/* volume profile: volume (or, without volume, bar count: time at price) by price row over bars i0..i1, each bar's share
   spread evenly over the rows its high-low range covers; up bars and down bars kept apart. The value area grows from the
   point of control (POC) toward the busier neighbor until it holds va% of the total. */
function vpCalc(b, i0, i1, rows, va) {
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) { lo = Math.min(lo, b[i].l); hi = Math.max(hi, b[i].h); }
  if (!(hi > lo)) return null;
  let vol = false; for (let i = i0; i <= i1 && !vol; i++) vol = b[i].v > 0;
  const st = (hi - lo) / rows, up = new Array(rows).fill(0), dn = new Array(rows).fill(0);
  for (let i = i0; i <= i1; i++) {
    const x = b[i], w = vol ? x.v : 1; if (!w) continue;
    const a = Math.min(rows - 1, Math.floor((x.l - lo) / st)), z = Math.min(rows - 1, Math.floor((x.h - lo) / st)), per = w / (z - a + 1), arr = x.c >= x.o ? up : dn;
    for (let k = a; k <= z; k++) arr[k] += per;
  }
  const tot = up.map((u, k) => u + dn[k]), sum = tot.reduce((s, v) => s + v, 0);
  let poc = 0; tot.forEach((v, k) => { if (v > tot[poc]) poc = k; });
  let a = poc, z = poc, acc = tot[poc];
  while (acc < sum * va / 100 && (a > 0 || z < rows - 1)) { const dA = a > 0 ? tot[a - 1] : -1, dZ = z < rows - 1 ? tot[z + 1] : -1; acc += dZ >= dA ? tot[++z] : tot[--a]; }
  return {lo, st, rows, up, dn, tot, max: tot[poc] || 1, poc, a, z, vol, pocPx: lo + (poc + 0.5) * st, vah: lo + (z + 1) * st, val: lo + a * st};
}
function vpLeg(o, i) {
  const P = o.sess ? o.sess.find(s => s.i0 <= i && i <= s.i1)?.P : o.vis;
  if (!P) return 'Volume profile';
  return `${P.vol ? 'Volume profile' : 'Time at price'} (${o.sess ? 'session' : 'visible'}) POC ${chFmt(P.pocPx)} VA ${chFmt(P.val)}–${chFmt(P.vah)}`;
}
// Draws a profile's rows: from the price axis leftward (visible range) or from each session's first bar rightward.
// Paints a profile's rows growing from x0 (dir 1 rightward, -1 leftward, w wide at the busiest row), with its POC
// and value-area lines from xa to xb. Shared by the volume profile indicator and the profile drawings.
function vpPaint(g, P, col, x0, w, dir, xa, xb, y = CH.geo.y) {
  if (!P) return;
  for (let k = 0; k < P.rows; k++) {
    if (!P.tot[k]) continue;
    const ya = y(P.lo + (k + 1) * P.st), yb = y(P.lo + k * P.st), top = Math.min(ya, yb) + 0.5, h = Math.max(1, Math.abs(yb - ya) - 1);
    const inVa = k >= P.a && k <= P.z, wu = P.up[k] / P.max * w, wd = P.dn[k] / P.max * w;
    g.fillStyle = hexA(col, inVa ? .5 : .22); g.fillRect(dir > 0 ? x0 : x0 - wu, top, wu, h);
    g.fillStyle = hexA(col, inVa ? .28 : .12); g.fillRect(dir > 0 ? x0 + wu : x0 - wu - wd, top, wd, h);
  }
  const hl = (p, c, wd, dash) => { const yy = Math.round(y(p)) + 0.5; g.strokeStyle = c; g.lineWidth = wd; g.setLineDash(dash); g.beginPath(); g.moveTo(xa, yy); g.lineTo(xb, yy); g.stroke(); g.setLineDash([]); g.lineWidth = 1; };
  hl(P.pocPx, hexA(col, .95), 1.5, []); hl(P.vah, hexA(col, .5), 1, [4, 4]); hl(P.val, hexA(col, .5), 1, [4, 4]);
}
function chVpDraw(g, o, G) {
  const it = o.vp, col = it.color, one = (P, x0, w, dir, xa, xb) => vpPaint(g, P, col, x0, w, dir, xa, xb, G.y);
  if (o.sess) {
    for (const s of o.sess) {
      if (s.i1 < G.i0 || s.i0 > G.i1) continue;
      const xa = G.x(s.i0) - G.bw / 2, xb = G.x(s.i1) + G.bw / 2;
      one(s.P, xa, (xb - xa) * it.wid / 100, 1, xa, xb);
    }
    return;
  }
  o.vis = vpCalc(G.b, G.i0, G.i1, it.rows, it.va);
  const w = G.plotW * it.wid / 100;
  if (CH.ind.opt.prof !== 'off') one(o.vis, 0, w, 1, 0, G.plotW); // the options profile already sits on the price axis
  else one(o.vis, G.plotW, w, -1, 0, G.plotW);
}
function chFit() {
  const b = CH.bars; if (!b.length) return;
  let first = Math.max(0, b.length - 150);
  if (CH.fit?.sessions) { const days = [...new Set(b.map(x => x.e.date))].slice(-CH.fit.sessions); first = Math.max(0, b.findIndex(x => x.e.date === days[0])); }
  else if (CH.fit?.days) { const from = b[b.length - 1].t - CH.fit.days * DAY; first = Math.max(0, b.findIndex(x => x.t >= from)); }
  CH.view.n = Math.max(20, b.length - first + 3); CH.view.right = b.length + 2; CH.auto = true;
}

/* indicators (the same definitions Pine Script uses: SMA-seeded EMA, Wilder's RMA for ATR and RSI) */
function emaArr(src, len, alpha = 2 / (len + 1)) {
  const out = src.map(() => null); let n = 0, s = 0, prev = null;
  for (let i = 0; i < src.length; i++) {
    const v = src[i]; if (v == null) continue;
    if (prev == null) { s += v; if (++n === len) out[i] = prev = s / len; continue; }
    out[i] = prev = alpha * v + (1 - alpha) * prev;
  }
  return out;
}
const rmaArr = (src, len) => emaArr(src, len, 1 / len);
function smaArr(src, len) {
  const out = [], q = []; let s = 0;
  for (const v of src) { if (v == null) { out.push(null); continue; } q.push(v); s += v; if (q.length > len) s -= q.shift(); out.push(q.length === len ? s / len : null); }
  return out;
}
function wmaArr(src, len) {
  const w = len * (len + 1) / 2;
  return src.map((v, i) => { if (i < len - 1) return null; let s = 0; for (let k = 0; k < len; k++) { const x = src[i - k]; if (x == null) return null; s += x * (len - k); } return s / w; });
}
const stdevArr = (src, len, m) => src.map((v, i) => { if (m[i] == null) return null; let s = 0; for (let k = 0; k < len; k++) s += (src[i - k] - m[i]) ** 2; return Math.sqrt(s / len); });
const windowArr = (src, len, f) => src.map((v, i) => i < len - 1 ? null : f(...src.slice(i - len + 1, i + 1)));
const zipArr = (a, b, f) => a.map((v, i) => v == null || b[i] == null ? null : f(v, b[i]));
function rsiArr(c, len) {
  const ch = c.map((v, i) => i ? v - c[i - 1] : null), au = rmaArr(ch.map(v => v == null ? null : Math.max(v, 0)), len), ad = rmaArr(ch.map(v => v == null ? null : Math.max(-v, 0)), len);
  return au.map((u, i) => u == null || ad[i] == null ? null : ad[i] === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / ad[i]));
}
// ta.supertrend: bands around hl2 that only tighten until price closes through them. dir -1 is an uptrend, as in Pine.
function superArr(b, f, atr) {
  const up = [], dn = []; let pu = null, pl = null, pst = null;
  for (let i = 0; i < b.length; i++) {
    const a = atr[i]; if (a == null) { up.push(null); dn.push(null); continue; }
    const src = (b[i].h + b[i].l) / 2, pc = b[i - 1]?.c;
    let ub = src + f * a, lb = src - f * a;
    if (pl != null && !(lb > pl || pc < pl)) lb = pl;
    if (pu != null && !(ub < pu || pc > pu)) ub = pu;
    const dir = pst == null ? 1 : pst === pu ? (b[i].c > ub ? -1 : 1) : (b[i].c < lb ? 1 : -1), st = dir === -1 ? lb : ub;
    up.push(dir === -1 ? st : null); dn.push(dir === 1 ? st : null);
    pu = ub; pl = lb; pst = st;
  }
  return {up, dn};
}
// ta.dmi: +DI, -DI and ADX, all smoothed with RMA.
function dmiArr(b, len, tr) {
  const pd = b.map((x, i) => { if (!i) return null; const u = x.h - b[i - 1].h, d = b[i - 1].l - x.l; return u > d && u > 0 ? u : 0; });
  const md = b.map((x, i) => { if (!i) return null; const u = x.h - b[i - 1].h, d = b[i - 1].l - x.l; return d > u && d > 0 ? d : 0; });
  const t = rmaArr(tr.map((v, i) => i ? v : null), len), di = a => zipArr(rmaArr(a, len), t, (v, r) => r ? 100 * v / r : 0);
  const plus = di(pd), minus = di(md);
  return {plus, minus, adx: rmaArr(zipArr(plus, minus, (p, m) => 100 * Math.abs(p - m) / (p + m || 1)), len)};
}
// Per bar: the previous regular session's high, low and close (from the bars on the chart).
function chSessions(b) {
  const days = new Map();
  for (const x of b) {
    if (!x.e.fx && (x.e.min < 570 || x.e.min >= 960)) continue; // FX: the whole day, from the 5 pm New York open
    const d = days.get(x.e.date);
    if (!d) days.set(x.e.date, {h: x.h, l: x.l, c: x.c}); else { d.h = Math.max(d.h, x.h); d.l = Math.min(d.l, x.l); d.c = x.c; }
  }
  const order = [...days.keys()], prev = new Map(order.map((d, i) => [d, i ? days.get(order[i - 1]) : null]));
  return b.map(x => prev.get(x.e.date) || null);
}
// The high and low of each session's first minutes, drawn once that range is complete.
function chOrb(b, mins) {
  const H = [], L = []; let day = '', h = null, l = null;
  for (const x of b) {
    if (x.e.date !== day) { day = x.e.date; h = l = null; }
    const m = x.e.fx ? x.e.min + 570 : x.e.min; // FX: from the 5 pm New York day start
    if (m >= 570 && m < 570 + mins) { h = h == null ? x.h : Math.max(h, x.h); l = l == null ? x.l : Math.min(l, x.l); H.push(null); L.push(null); continue; }
    const ok = m >= 570 + mins && (x.e.fx || m < 960) && h != null; H.push(ok ? h : null); L.push(ok ? l : null);
  }
  return {H, L};
}
// VWAP of (H+L+C)/3 reset each session, week (from Monday), month or quarter (ET dates), with the weighted standard
// deviation around it for bands. Where a bar has no volume (indexes like SPX) it is time-weighted instead.
const vwapKey = (e, anchor) => anchor === 'M' ? e.date.slice(0, 7) : anchor === 'Q' ? e.date.slice(0, 4) + 'Q' + Math.floor((+e.date.slice(5, 7) - 1) / 3)
  : anchor === 'W' ? String(Math.floor((Date.UTC(+e.date.slice(0, 4), +e.date.slice(5, 7) - 1, +e.date.slice(8, 10)) / DAY + 3) / 7)) : e.date;
function chVwapX(b, anchor = 'D') {
  const v = [], sd = [], keys = b.map(x => vwapKey(x.e, anchor));
  let pv = 0, vv = 0, p2 = 0, s = 0, s2 = 0, k = 0;
  b.forEach((x, i) => {
    if (!i || keys[i] !== keys[i - 1]) pv = vv = p2 = s = s2 = k = 0;
    const tp = (x.h + x.l + x.c) / 3; pv += tp * x.v; vv += x.v; p2 += tp * tp * x.v; s += tp; s2 += tp * tp; k++;
    const w = x.v > 0 && vv > 0, m = w ? pv / vv : s / k;
    v.push(m); sd.push(Math.sqrt(Math.max(0, (w ? p2 / vv : s2 / k) - m * m)));
  });
  return {v, sd, brk: i => keys[i] !== keys[i - 1]};
}
const chVwap = b => chVwapX(b).v; // session VWAP
const hexA = (h, a) => `rgba(${parseInt(h.slice(1, 3), 16)},${parseInt(h.slice(3, 5), 16)},${parseInt(h.slice(5, 7), 16)},${a})`;
const chNum = (v, dp) => v == null ? '—' : dp == null ? chFmt(v) : v.toFixed(dp);
// One overlay on the price pane: lines {a, color, w, day (break at each session), dash, lab}, an optional band fill, and its legend text.
function chOverlay(it, b, C) {
  const c = C.c, f = it.color, L = (a, o = {}) => ({a, color: f, w: 1.4, ...o}), n = chNum;
  switch (it.type) {
    case 'ema': case 'sma': case 'wma': {
      const a = ({ema: emaArr, sma: smaArr, wma: wmaArr})[it.type](c, it.len);
      return {lines: [L(a)], leg: i => `${CH_OV[it.type].name} ${it.len} ${n(a[i])}`};
    }
    case 'vwap': {
      const {v, sd, brk} = chVwapX(b, it.anchor), day = it.anchor === 'D' || brk, ls = [L(v, {w: 2, day})], bd = [it.b1, it.b2, it.b3].filter(m => m > 0);
      bd.forEach((m, j) => { const o = {w: 1, day, color: hexA(f, 0.75 - j * 0.15), dash: j ? [4, 4] : null}; ls.push(L(zipArr(v, sd, (a, d) => a + m * d), o), L(zipArr(v, sd, (a, d) => a - m * d), o)); });
      const nm = (C.hasVol ? 'VWAP' : 'TWAP') + ({W: ' week', M: ' month', Q: ' quarter'}[it.anchor] || '');
      return {lines: ls, leg: i => `${nm} ${n(v[i])}${bd.length ? ` ±${bd[0]}σ ${n(v[i] + bd[0] * sd[i])} / ${n(v[i] - bd[0] * sd[i])}` : ''}`};
    }
    case 'vp': { // drawn by chVpDraw; the visible-range profile is worked out as the chart draws, since it depends on the view
      const o = {vp: it, leg: i => vpLeg(o, i)};
      if (it.mode === 'sess') { o.sess = []; for (let i = 1, s0 = 0; i <= b.length; i++) if (i === b.length || b[i].e.date !== b[i - 1].e.date) { o.sess.push({i0: s0, i1: i - 1, P: vpCalc(b, s0, i - 1, it.rows, it.va)}); s0 = i; } }
      return o;
    }
    case 'bb': case 'kc': { // Bollinger: SMA ± k standard deviations; Keltner (ta.kc): EMA ± k × EMA of true range
      const bb = it.type === 'bb', m = bb ? smaArr(c, it.len) : emaArr(c, it.len), r = bb ? stdevArr(c, it.len, m) : emaArr(C.tr, it.len);
      const u = zipArr(m, r, (v, d) => v + it.mult * d), l = zipArr(m, r, (v, d) => v - it.mult * d), edge = {color: hexA(f, .75), w: 1};
      return {fill: {u, l, color: hexA(f, .07)}, lines: [L(u, edge), L(l, edge), L(m, {color: hexA(f, .45), w: 1})],
        leg: i => `${bb ? 'BB' : 'KC'} ${it.len} ${it.mult} ${n(u[i])} / ${n(l[i])}`};
    }
    case 'st': {
      const {up, dn} = superArr(b, it.mult, rmaArr(C.tr, it.len));
      return {lines: [L(up, {w: 1.8}), L(dn, {color: CHC.dn, w: 1.8})], leg: i => `Supertrend ${it.len} ${it.mult} ${n(up[i] ?? dn[i])}`};
    }
    case 'atrb': {
      const atr = rmaArr(C.tr, it.len), u = zipArr(c, atr, (v, a) => v + it.mult * a), l = zipArr(c, atr, (v, a) => v - it.mult * a), o = {w: 1, dash: [4, 4]};
      return {lines: [L(u, o), L(l, o)], leg: i => `ATR bands ${it.len} ${it.mult} ${n(u[i])} / ${n(l[i])}`};
    }
    case 'pdl': {
      const s = C.sess, H = s.map(d => d?.h ?? null), Lo = s.map(d => d?.l ?? null), Cl = s.map(d => d?.c ?? null), o = {day: true, w: 1.2, dash: [6, 4]};
      return {lines: [L(H, {...o, lab: 'PDH'}), L(Lo, {...o, lab: 'PDL'}), L(Cl, {...o, dash: [2, 3], lab: 'PDC'})], leg: i => `PDH ${n(H[i])} PDL ${n(Lo[i])} PDC ${n(Cl[i])}`};
    }
    case 'orb': {
      const {H, L: Lo} = chOrb(b, it.mins);
      return {lines: [L(H, {day: true, lab: 'ORH'}), L(Lo, {day: true, lab: 'ORL'})], leg: i => `OR ${it.mins}m ${n(H[i])} / ${n(Lo[i])}`};
    }
    case 'piv': { // classic floor pivots from the prior session
      const s = C.sess, P = s.map(d => d ? (d.h + d.l + d.c) / 3 : null), at = g => P.map((p, i) => p == null ? null : g(p, s[i]));
      const lv = [['R2', at((p, d) => p + d.h - d.l)], ['R1', at((p, d) => 2 * p - d.l)], ['S1', at((p, d) => 2 * p - d.h)], ['S2', at((p, d) => p - (d.h - d.l))]];
      return {lines: [L(P, {day: true, lab: 'P'}), ...lv.map(([k, a]) => L(a, {day: true, w: 1, dash: [5, 4], color: hexA(f, .8), lab: k}))],
        leg: i => `P ${n(P[i])} R1 ${n(lv[1][1][i])} S1 ${n(lv[2][1][i])}`};
    }
  }
  return null;
}
// The hover tip for line k of an overlay (in chOverlay's order): [name, what it means].
function ovTip(it, k, C) {
  const L = it.len, m = it.mult, side = k % 2 ? 'lower' : 'upper';
  switch (it.type) {
    case 'ema': return [`EMA ${L}`, `Exponential moving average of the last ${L} closes, weighted toward the newest. Price holding above a rising line reads as an uptrend.`];
    case 'sma': return [`SMA ${L}`, `Simple average of the last ${L} closes. Slower than an EMA; often watched as support or resistance.`];
    case 'wma': return [`WMA ${L}`, `Average of the last ${L} closes, weighted in a straight line toward the newest.`];
    case 'vwap': {
      const nm = C.hasVol ? 'VWAP' : 'TWAP', since = {W: 'the start of the week', M: 'the start of the month', Q: 'the start of the quarter'}[it.anchor] || 'the session open (it resets each day)';
      if (!k) return [nm, `${C.hasVol ? 'Volume-weighted average price' : 'Time-weighted average price (this symbol has no volume)'} since ${since}. Above it, buyers have the upper hand on average; below it, sellers.`];
      const bd = [it.b1, it.b2, it.b3].filter(v => v > 0)[(k - 1) >> 1];
      return [`${nm} ${(k - 1) % 2 ? 'lower' : 'upper'} band ${bd}σ`, `The ${nm} ${(k - 1) % 2 ? 'minus' : 'plus'} ${bd} standard deviations of price around it. Price out at a band is stretched from the average.`];
    }
    case 'bb': return k === 2 ? [`Bollinger basis (SMA ${L})`, 'The middle of the Bollinger Bands: a simple moving average.']
      : [`Bollinger ${side} band`, `SMA ${L} ${k ? 'minus' : 'plus'} ${m} standard deviations of the closes. The bands widen when price swings more.`];
    case 'kc': return k === 2 ? [`Keltner basis (EMA ${L})`, 'The middle of the Keltner Channels: an exponential moving average.']
      : [`Keltner ${side} channel`, `EMA ${L} ${k ? 'minus' : 'plus'} ${m} × the average true range. A close outside it is a strong move.`];
    case 'st': return k ? ['Supertrend (downtrend)', `A trailing stop above price, ${m} × ATR ${L} from the bar's midpoint. A close above it flips the trend up.`]
      : ['Supertrend (uptrend)', `A trailing stop below price, ${m} × ATR ${L} from the bar's midpoint. A close below it flips the trend down.`];
    case 'atrb': return [`ATR band (${side})`, `Close ${k ? 'minus' : 'plus'} ${m} × ATR ${L}: about how far price travels in ${m === 1 ? 'one bar' : `${m} bars' worth of range`} at the current volatility.`];
    case 'pdl': return [['Prior day high', 'Prior day low', 'Prior day close'][k], ['Yesterday\'s high. Often resistance the first time price comes back to it.', 'Yesterday\'s low. Often support the first time price comes back to it.', 'Yesterday\'s close: today\'s change is measured from here.'][k]];
    case 'orb': return [k ? 'Opening range low' : 'Opening range high', `The ${k ? 'low' : 'high'} of the first ${it.mins} minutes after the 9:30 open. A break ${k ? 'below' : 'above'} it is a common breakout signal.`];
    case 'piv': return [['Pivot (P)', 'Resistance 2 (R2)', 'Resistance 1 (R1)', 'Support 1 (S1)', 'Support 2 (S2)'][k],
      ['Floor pivot: the prior session\'s (high + low + close) / 3. Above it the day leans bullish, below it bearish.', 'P plus the prior session\'s range.', 'Twice P minus the prior session\'s low.', 'Twice P minus the prior session\'s high.', 'P minus the prior session\'s range.'][k]];
  }
  return null;
}
// The lower pane: lines, an optional histogram, a fixed or automatic scale (zero: include 0), guide levels.
function chLower(k, p, b, C) {
  const c = C.c;
  if (k === 'rsi') { const a = rsiArr(c, p.len); return {lines: [{a, color: CHC.rsi}], fixed: [0, 100], levels: [30, 70], leg: i => `RSI ${p.len} ${chNum(a[i], 1)}`}; }
  if (k === 'macd') {
    const m = zipArr(emaArr(c, p.fast), emaArr(c, p.slow), (x, y) => x - y), s = emaArr(m, p.sig), h = zipArr(m, s, (x, y) => x - y);
    return {hist: h, lines: [{a: m, color: '#3b82f6'}, {a: s, color: CHC.sig}], zero: true, leg: i => `MACD ${p.fast} ${p.slow} ${p.sig} ${chNum(m[i], 2)} / ${chNum(s[i], 2)}`};
  }
  if (k === 'stoch') {
    const hh = windowArr(b.map(x => x.h), p.k, Math.max), ll = windowArr(b.map(x => x.l), p.k, Math.min);
    const raw = c.map((v, i) => hh[i] == null ? null : hh[i] === ll[i] ? 50 : 100 * (v - ll[i]) / (hh[i] - ll[i])), K = smaArr(raw, p.smooth), D = smaArr(K, p.d);
    return {lines: [{a: K, color: '#3b82f6'}, {a: D, color: CHC.sig}], fixed: [0, 100], levels: [20, 80], leg: i => `Stoch ${p.k} ${p.smooth} ${p.d} ${chNum(K[i], 1)} / ${chNum(D[i], 1)}`};
  }
  if (k === 'adx') {
    const d = dmiArr(b, p.len, C.tr);
    return {lines: [{a: d.adx, color: thc('text')}, {a: d.plus, color: CHC.up}, {a: d.minus, color: CHC.dn}], zero: true, levels: [25],
      leg: i => `ADX ${p.len} ${chNum(d.adx[i], 1)} +DI ${chNum(d.plus[i], 1)} −DI ${chNum(d.minus[i], 1)}`};
  }
  if (k === 'atr') { const a = rmaArr(C.tr, p.len); return {lines: [{a, color: '#fbbf24'}], leg: i => `ATR ${p.len} ${chNum(a[i])}`}; }
  return null;
}
/* No Heroics trade desk v1.3, ported from the user's Pine script. The chart is the timing and discipline layer; the
   regime, magnet, 1σ expected move and gamma flip come from the morning GEX brief (the desk inputs). Time rules outrank
   everything: hard flat at 15:30 ET and no new short premium after 15:00. Debit spreads need a recent VWAP reclaim or
   reject; flies and BWBs center on the magnet, never spot, when one is set. */
const NH_LABEL = {CALL_DEBIT: 'Call debit spread', PUT_DEBIT: 'Put debit spread', EM_CONDOR: 'EM iron condor', CALL_BWB: 'Call broken-wing fly', PUT_BWB: 'Put broken-wing fly'};
const NH_ALERT = new Set(['CALL_DEBIT', 'PUT_DEBIT', 'EM_CONDOR', 'CALL_BWB', 'PUT_BWB', 'FLAT_ALL', 'STAND_DOWN']);
const NH_MARK = {CALL_DEBIT: ['below', 'CALL DEBIT', '#16a34a'], PUT_DEBIT: ['above', 'PUT DEBIT', '#dc2626'], EM_CONDOR: ['bottom', 'EM CONDOR', '#facc15', '#111'],
  CALL_BWB: ['below', 'CALL BWB', '#0d9488'], PUT_BWB: ['above', 'PUT BWB', '#f97316', '#111'], FLAT_ALL: ['top', 'FLAT', '#dc2626'], STAND_DOWN: ['top', 'NO HERO', '#7f1d1d']};
// The desk inputs for a symbol, if they were set today (ET). Anything else reads as not set.
function deskGet(sym = CH.sym) {
  const d = Object.hasOwn(CH.desk, sym) ? CH.desk[sym] : null, today = nhToday(), ok = d?.date === today, pos = v => Number.isFinite(+v) && +v > 0 ? +v : 0;
  return {date: today, set: ok, old: d && !ok ? String(d.date) : null, regime: ok && NH_REGIMES.includes(d.regime) ? d.regime : 'AUTO',
    magnet: ok ? pos(d.magnet) : 0, em: ok ? pos(d.em) : 0, flip: ok ? pos(d.flip) : 0};
}
// request.security(…, lookahead_off) on a higher timeframe: each chart bar sees the bias of the last finished
// higher-timeframe bar, or of the one it finishes. Buckets count from the 9:30 open. Up: close > fast EMA > slow EMA.
function nhHtf(b, c, mins, p) {
  const bias = (cl, f, s) => f == null || s == null ? 0 : cl > f && f > s ? 1 : cl < f && f < s ? -1 : 0;
  if (mins <= (CH_TF[CH.tf][1] || 0)) { const f = emaArr(c, p.fast), s = emaArr(c, p.slow); return c.map((v, i) => bias(v, f[i], s[i])); }
  const bk = [], cl = []; let key = null;
  for (const x of b) { const k = x.e.date + '|' + Math.floor((x.e.min - 570) / mins); if (k !== key) { key = k; cl.push(x.c); } else cl[cl.length - 1] = x.c; bk.push(cl.length - 1); }
  const f = emaArr(cl, p.fast), s = emaArr(cl, p.slow);
  return b.map((x, i) => { const k = i === b.length - 1 || bk[i + 1] !== bk[i] ? bk[i] : bk[i] - 1; return k < 0 ? 0 : bias(cl[k], f[k], s[k]); });
}
function nhRun(b, p, C) {
  const c = C.c, n = b.length, ef = emaArr(c, p.fast), es = emaArr(c, p.slow), et = emaArr(c, p.trend), atr = rmaArr(C.tr, p.atr), vw = chVwap(b);
  const h1 = nhHtf(b, c, p.htf1, p), h2 = nhHtf(b, c, p.htf2, p), atrAvg = smaArr(atr, p.chopLb);
  const hh = windowArr(b.map(x => x.h), p.chopLb, Math.max), ll = windowArr(b.map(x => x.l), p.chopLb, Math.min);
  const D = deskGet(), st = p.step, f = Math.round, rnd = v => Math.round(v / st) * st, flr = v => Math.floor(v / st) * st, cel = v => Math.ceil(v / st) * st;
  const S = [], mag = [], flip = [], emU = [], emD = [];
  let lastL = -Infinity, lastS = -Infinity, pinRun = 0;
  for (let i = 0; i < n; i++) {
    const x = b[i], a = atr[i], v = vw[i], dk = D.set && x.e.date === D.date ? D : null; // today's brief only applies to today's bars
    const m0 = dk?.magnet ? rnd(dk.magnet) : null;
    mag.push(m0); flip.push(dk?.flip || null); emU.push(m0 != null && dk.em ? m0 + dk.em : null); emD.push(m0 != null && dk.em ? m0 - dk.em : null);
    if (a == null || es[i] == null) { S.push(null); continue; }
    const m = x.e.min, timeOK = !p.rth || (m >= 570 && m < 960), premLocked = m >= p.lock, pastFlat = m >= p.flat;
    const vel = i >= p.velLb && a ? Math.abs(x.c - c[i - p.velLb]) / a : 0;
    const bull = h1[i] === 1 && h2[i] === 1 && x.c > v && ef[i] > es[i], bear = h1[i] === -1 && h2[i] === -1 && x.c < v && ef[i] < es[i];
    // chop: quiet ATR and a net move that's small against the range
    const lowVol = atrAvg[i] ? a / atrAvg[i] < p.chopAtr : false, span = hh[i] == null ? 0 : hh[i] - ll[i];
    const overlap = i >= p.chopLb && span ? Math.abs(x.c - c[i - p.chopLb]) / span < 0.35 : false, standDown = (p.chop && lowVol && overlap) || !timeOK;
    let tagged = false;
    for (let k = 0; k < p.tagLb && k <= i && !tagged; k++) { const j = i - k; tagged = Math.abs(c[j] - vw[j]) <= p.tag * a || (b[j].h >= vw[j] && b[j].l <= vw[j]); }
    const prevOk = i > 0 && ef[i - 1] != null, up = prevOk && x.c > ef[i] && c[i - 1] <= ef[i - 1], dn = prevOk && x.c < ef[i] && c[i - 1] >= ef[i - 1];
    const longT = bull && tagged && up && x.c > v, shortT = bear && tagged && dn && x.c < v;
    if (longT) lastL = i;
    if (shortT) lastS = i;
    const nearVw = Math.abs(x.c - v) <= a * p.nearVw, slowFly = vel >= p.flyMin && vel <= p.flyMax, fast = vel > p.hiVel, medium = vel > p.flyMax && vel <= p.hiVel;
    const em = dk?.em || a * Math.max(1, vel), emSrc = dk?.em ? 'BRIEF' : 'ATR-EST';
    const prof = em <= p.emS ? 'TIGHT' : em >= p.emH ? 'VERY_WIDE' : em >= p.emL ? 'WIDE' : 'STANDARD';
    const width = {TIGHT: p.wTight, VERY_WIDE: p.wVWide, WIDE: p.wWide, STANDARD: p.wStd}[prof];
    const regIn = dk?.regime || 'AUTO', regSrc = regIn === 'AUTO' ? 'PRICE-EST' : 'BRIEF';
    // AUTO only calls a pin once it has held for a few bars, so a quiet bar or two doesn't flip it to short premium
    pinRun = !fast && (slowFly || medium) && nearVw ? pinRun + 1 : 0;
    const regime = regIn !== 'AUTO' ? regIn : fast ? 'TREND' : pinRun >= p.pinBars ? 'PIN' : 'NEUTRAL';
    const belowFlip = !!dk?.flip && x.c < dk.flip, center = m0 ?? rnd(x.c), spotC = m0 == null;
    // strikes: debit spreads from spot (a momentum trade); the condor's shorts at magnet ± 1σ, rounded out
    const cL = cel(x.c), cS = cL + width, pL = flr(x.c), pS = pL - width, emPts = Math.max(em, st);
    const cps = flr(center - emPts), ccs = cel(center + emPts), cpl = cps - p.wStd, ccl = ccs + p.wStd;
    const condor = [['P', -1, cps], ['C', -1, ccs], ['P', 1, cpl], ['C', 1, ccl]];
    let type = 'WAIT', play = 'NO_EDGE';
    if (pastFlat) [type, play] = ['FLAT_ALL', 'SETTLEMENT_WINDOW'];
    else if (standDown || regime === 'STAND_DOWN') [type, play] = ['STAND_DOWN', 'NO_TRADE'];
    else if (regime === 'TREND') [type, play] = bull && i - lastL <= p.confirm ? ['CALL_DEBIT', 'TREND_BULL_TRIGGERED'] : bear && i - lastS <= p.confirm ? ['PUT_DEBIT', 'TREND_BEAR_TRIGGERED'] : ['WAIT_TRIGGER', 'TREND_AWAIT_RECLAIM_REJECT'];
    else if (regime === 'PIN') {
      [type, play] = premLocked ? ['PREM_LOCKED', 'TOO_LATE_FOR_NEW_PREMIUM'] : belowFlip ? ['WAIT', 'BELOW_FLIP_NO_PREMIUM'] : fast ? ['WAIT', 'PIN_BUT_FAST_TAPE_RECHECK']
        : bull && medium ? ['CALL_BWB', 'PIN_DRIFT_BULL'] : bear && medium ? ['PUT_BWB', 'PIN_DRIFT_BEAR'] : ['EM_CONDOR', 'PIN_PREMIUM'];
    } else play = regime === 'NEUTRAL' ? 'NEUTRAL_WAIT_FOR_BREAK' : 'NO_EDGE';
    let sug = 'WAIT', bak = 'WAIT', avoid = 'NO EDGE', legs = null, bLegs = null;
    if (type === 'CALL_DEBIT') { sug = `BUY ${f(cL)}C / SELL ${f(cS)}C`; legs = [['C', 1, cL], ['C', -1, cS]]; bak = `BUY ${f(cL)}C`; bLegs = [['C', 1, cL]]; avoid = 'FLY / SHORT PREMIUM'; }
    else if (type === 'PUT_DEBIT') { sug = `BUY ${f(pL)}P / SELL ${f(pS)}P`; legs = [['P', 1, pL], ['P', -1, pS]]; bak = `BUY ${f(pL)}P`; bLegs = [['P', 1, pL]]; avoid = 'FLY / SHORT PREMIUM'; }
    else if (type === 'EM_CONDOR') {
      const w = p.ironWing; sug = `SELL ${f(cps)}P / ${f(ccs)}C, BUY ${f(cpl)}P / ${f(ccl)}C`; legs = condor;
      bak = `IRON FLY ${f(center - w)} / ${f(center)} / ${f(center + w)} (size tiny)`; bLegs = [['P', 1, center - w], ['P', -1, center], ['C', -1, center], ['C', 1, center + w]]; avoid = 'DIRECTIONAL CHASE';
    } else if (type === 'CALL_BWB' || type === 'PUT_BWB') {
      const k = type[0], lo = center - (k === 'C' ? p.wStd : p.wWide), hi = center + (k === 'C' ? p.wWide : p.wStd);
      sug = `${k === 'C' ? 'CALL' : 'PUT'} BWB ${f(lo)} / ${f(center)} / ${f(hi)}`; legs = [[k, 1, lo], [k, -2, center], [k, 1, hi]];
      bak = `SELL ${f(cps)}P / ${f(ccs)}C EM CONDOR`; bLegs = condor; avoid = 'DEBIT CHASE';
    } else if (type === 'FLAT_ALL') { sug = 'CLOSE ALL SHORT PREMIUM — NOW'; bak = 'NONE'; avoid = 'HOLDING TO SETTLE'; }
    else if (type === 'PREM_LOCKED') { sug = 'NO NEW PREMIUM — window closed'; bak = 'MANAGE EXISTING ONLY'; avoid = 'LATE-DAY ADDS'; }
    else if (type === 'STAND_DOWN') { sug = 'NO TRADE'; avoid = 'ALL HERO TRADES'; }
    else if (type === 'WAIT_TRIGGER') { sug = 'BIAS SET — WAIT FOR RECLAIM/REJECT'; avoid = 'CHASING WITHOUT TRIGGER'; }
    const manage = /DEBIT/.test(type) ? 'Debit ≤ 0.6× width. Stop −50%. No fly rescue.' : type === 'EM_CONDOR' ? `Credit ≥ 0.2× width or SKIP. Flat ${hm(p.flat)}.`
      : /BWB/.test(type) ? `Drift trade. Watch speed. Flat ${hm(p.flat)}.` : type === 'FLAT_ALL' ? 'Pin has no enforcement at expiry. CLOSE.' : type === 'PREM_LOCKED' ? 'Window closed. Manage only.'
      : type === 'STAND_DOWN' ? 'No trade. Hands off.' : type === 'WAIT_TRIGGER' ? 'Let the trigger come to you.' : 'Wait.';
    // confidence rewards brief-fed inputs, not vibes
    const conf = clamp((regSrc === 'BRIEF' ? 30 : 10) + (/EM_CONDOR|BWB/.test(type) ? (spotC ? 0 : 20) : 10) + (/DEBIT/.test(type) ? 20 : 0) + (bull || bear ? 15 : 5) + (standDown ? -40 : 15), 0, 100);
    S.push({t: x.t, type, play, regime, regSrc, bias: bull ? 'BULLISH' : bear ? 'BEARISH' : 'NEUTRAL', vel, em, emSrc, prof, center, spotC, sug, bak, avoid, manage, conf, legs, bLegs, longT, shortT,
      velTxt: fast ? 'FAST' : medium ? 'MEDIUM' : slowFly ? 'SLOW / FLY OK' : 'SLOW', clock: pastFlat ? 'FLAT — SETTLEMENT WINDOW' : premLocked ? 'NO NEW PREMIUM' : 'OPEN', vwap: v});
  }
  // markers: L / S at each trigger, and a label when the trade type changes
  const marks = [], warned = new Set();
  if (p.labels) S.forEach((s, i) => {
    if (!s) return;
    if (s.longT) marks.push({i, at: 'below', shape: 'tri', text: 'L', color: CHC.up});
    if (s.shortT) marks.push({i, at: 'above', shape: 'tri', text: 'S', color: CHC.dn});
    if (!S[i - 1] || S[i - 1].type === s.type) return;
    const L = NH_MARK[s.type];
    if (L) marks.push({i, at: L[0], text: s.type === 'FLAT_ALL' ? `FLAT ${hm(p.flat)}` : L[1], color: L[2], fg: L[3] || '#fff'});
    if (s.spotC && /EM_CONDOR|BWB/.test(s.type) && !warned.has(b[i].e.date)) { warned.add(b[i].e.date); marks.push({i, at: 'top', shape: 'x', color: CHC.dn}); } // once a day
  });
  const em1 = 'Magnet ± the 1σ expected move from your morning brief. The EM condor\'s short strikes go at or just outside these.';
  const lines = p.plots ? [
    {a: ef, color: '#3b82f6', w: 1.3, tip: [`No Heroics fast EMA ${p.fast}`, `A close crossing this line, after a recent touch of VWAP, is the reclaim (up) or reject (down) that triggers a debit spread.`]},
    {a: es, color: '#f59e0b', w: 1.3, tip: [`No Heroics slow EMA ${p.slow}`, `Fast EMA above this one, price above VWAP and both the ${p.htf1}m and ${p.htf2}m bias up makes the bull setup; the reverse is the bear setup.`]},
    {a: et, color: thc('muted', .75), w: 1.3, tip: [`No Heroics trend EMA ${p.trend}`, 'The longer trend, for reference. The desk\'s rules don\'t use it.']},
    {a: vw, color: '#a855f7', w: 2, day: true, tip: ['No Heroics VWAP (session)', `Bull setups need price above it, bear setups below. A debit spread needs a touch within ${p.tagLb} bars, and slow tape sitting near it reads as a pin (premium selling).`]}] : [];
  lines.push({a: mag, color: '#e879f9', w: 2, day: true, lab: 'Magnet', tip: ['Magnet', 'The pin level from your morning brief (the desk inputs), rounded to the strike step. Flies and condors center here.']},
    {a: flip, color: 'rgba(255,84,112,.75)', w: 1, day: true, lab: 'Flip', tip: ['Gamma flip (brief)', 'The gamma flip from your morning brief. Below it the desk sells no premium.']},
    {a: emU, color: thc('muted', .55), w: 1, day: true, dash: [4, 4], lab: '+1σ', tip: ['+1σ from the magnet', em1]}, {a: emD, color: thc('muted', .55), w: 1, day: true, dash: [4, 4], lab: '−1σ', tip: ['−1σ from the magnet', em1]});
  return {S, lines, marks, leg: i => { const s = S[i]; return s ? `No Heroics ${s.type} · ${s.regime} · ${s.bias} · VWAP ${chNum(s.vwap)}` : 'No Heroics: warming up'; }};
}
// No Heroics FX (public/js/fxstrat.js): its signals, trade levels and exits as chart lines and markers.
function nhfxRun(b, p) {
  const R = FxStrat.run(b, p, x => x.e.date), S = R.S, marks = [];
  if (p.labels) S.forEach((s, i) => {
    if (!s) return;
    if (s.sig) marks.push({i, at: s.sig > 0 ? 'below' : 'above', shape: 'tri', text: s.sig > 0 ? 'L' : 'S', color: s.sig > 0 ? CHC.up : CHC.dn});
    const d = s.closed; if (!d || d.exit === 'flip') return;
    const win = d.exit === 'target';
    marks.push({i, at: (d.dir > 0) === win ? 'above' : 'below', text: win ? `TP +${p.rr}R` : 'SL −1R', color: win ? CHC.up : CHC.dn, fg: '#fff'});
  });
  const lines = p.plots ? [
    {a: R.ef, color: '#3b82f6', w: 1.3, tip: [`No Heroics FX fast EMA ${p.fast}`, 'A close back above it (below, for shorts) after touching VWAP is the trigger.']},
    {a: R.es, color: '#f59e0b', w: 1.3, tip: [`No Heroics FX slow EMA ${p.slow}`, `Close > fast > slow > trend EMA is the long stack; the reverse is the short stack.`]},
    {a: R.et, color: thc('muted', .75), w: 1.3, tip: [`No Heroics FX trend EMA ${p.trend}`, 'The bottom of the EMA stack.']},
    {a: R.vw, color: '#a855f7', w: 2, day: true, tip: ['No Heroics FX VWAP (FX day)', `Resets at 5 pm New York. Longs need price above it and a touch within ${p.tagLb} bars; shorts the reverse.`]}] : [];
  lines.push({a: R.tE, color: thc('muted', .9), w: 1, dash: [2, 3], lab: 'Entry', tip: ['Entry', 'The close of the signal bar.']},
    {a: R.tS, color: '#ef4444', w: 1.2, lab: 'Stop', tip: ['Stop', `Past the swing of the last ${p.swLb} bars plus ${p.buf} ATR, kept between ${p.slMin} and ${p.slMax} ATR.`]},
    {a: R.tT, color: '#22c55e', w: 1.2, lab: 'Target', tip: ['Target', `${p.rr} × the stop distance.`]});
  const T = FxStrat.trades(b, R);
  return {S, lines, marks, boxes: stBoxes(T.list, T.open && {...T.open, i: b.length - 1 - T.open.bars}, b, p), leg: i => { const s = S[i]; return s ? `No Heroics FX ${s.state.replace(/_/g, ' ')} · VWAP ${chNum(s.vwap)}` : 'No Heroics FX: warming up'; }};
}
const NHFX_CLS = {LONG: 'k-up', IN_LONG: 'k-up', SHORT: 'k-dn', IN_SHORT: 'k-dn', WAIT_LONG: 'k-g', WAIT_SHORT: 'k-g', STAND_DOWN: 'k-m', TOO_FAST: 'k-o', TOO_SLOW: 'k-m', NO_EDGE: 'k-m'};
function nhfxRows(s, st) {
  const i = FX.syms.get(CH.sym), pip = i ? fxPip(i) : null, u = i ? fxUnit(i) : 'point', dist = v => pip ? `${(v / pip).toFixed(1)} ${u}s` : chFmt(v);
  const B = v => v > 0 ? 'UP' : v < 0 ? 'DOWN' : 'MIXED', bc = v => v > 0 ? 'k-up' : v < 0 ? 'k-dn' : 'k-g', T = s.trade;
  return [['State', s.state.replace(/_/g, ' '), NHFX_CLS[s.state]], ['Bias', `${st.htf1}m ${B(s.bias1)} · ${st.htf2}m ${B(s.bias2)}`, s.bias1 === s.bias2 ? bc(s.bias1) : 'k-g'],
    ['EMA stack', B(s.stack), bc(s.stack)], ['VWAP', `${chFmt(s.vwap)}${s.tagged ? ' · tagged' : ''}`], ['Velocity', `${s.vel.toFixed(2)} ATR (${s.velTxt})`, s.velTxt === 'OK' ? 'k-ok' : 'k-m'],
    ...(T ? [['Trade', `${T.dir > 0 ? 'LONG' : 'SHORT'} from ${chFmt(T.entry)}`, T.dir > 0 ? 'k-up' : 'k-dn'], ['Stop', `${chFmt(T.stop)} (${dist(T.dist)})`, 'k-dn'], ['Target', `${chFmt(T.target)} (${dist(T.dist * st.rr)})`, 'k-up']] : []),
    ['Rule', 'SIGNALS ONLY · YOU PLACE EVERY TRADE', 'k-k']];
}
/* The strategy lab's rule sets on the chart (FxLab.trades, the lab's own engine: entry at the signal bar's close, stop or
   target from the next bar, rule exits at a close). S holds, per bar, the trade in force (pos), a new entry (sig) and a
   trade that ended there (closed). Trades show as long/short boxes (stBoxes) that drDrawAll paints like the drawing. */
function labRun(id, b, p) {
  const C = FxLab.ctx(b), L = FxLab.trades(b, id, p, C), open = L.open, S = b.map(x => ({t: x.t, pos: null, sig: 0, closed: null})), marks = [];
  const lastR = b.length ? b[b.length - 1].c : 0, rs = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(v > -10 && v < 10 ? 1 : 0)}R`;
  for (const tr of L) { S[tr.i].sig = tr.dir; S[tr.xi].closed = tr; for (let i = tr.i; i < tr.xi; i++) S[i].pos = tr; }
  if (open) { open.px = lastR; open.r = (lastR - open.entry) * open.dir / open.dist; S[open.i].sig = open.dir; for (let i = open.i; i < b.length; i++) S[i].pos = open; }
  if (p.labels) {
    for (const tr of [...L, ...(open ? [open] : [])]) marks.push({i: tr.i, at: tr.dir > 0 ? 'below' : 'above', shape: 'tri', text: tr.dir > 0 ? 'L' : 'S', color: tr.dir > 0 ? CHC.up : CHC.dn});
    for (const tr of L) if (tr.exit !== 'flip') marks.push({i: tr.xi, at: (tr.dir > 0) === (tr.r > 0) ? 'above' : 'below', text: tr.exit === 'target' ? `TP ${rs(tr.r)}` : tr.exit === 'stop' ? `SL ${rs(tr.r)}` : rs(tr.r), color: tr.r > 0 ? CHC.up : CHC.dn, fg: '#fff'});
  }
  const lines = [], ln = (a, color, name, text, o = {}) => lines.push({a, color, w: 1.2, ...o, tip: [name, text]});
  if (p.plots) switch (id) {
    case 'bbrev': { const m = C.sma(20), sd = C.sd(20); ln(m, '#f59e0b', 'Middle band (SMA 20)', 'Trades fade back to it: the exit.'); for (const k of [1, -1]) ln(m.map((v, i) => v == null ? null : v + k * p.dev * sd[i]), '#60a5fa', `${k > 0 ? 'Upper' : 'Lower'} band (${p.dev} sd)`, `A close ${k > 0 ? 'above it sells' : 'below it buys'} while ADX(14) is under ${p.adxMax}.`); break; }
    case 'rsi2': ln(C.sma(p.trend), thc('muted', .8), `Trend SMA ${p.trend}`, 'Above it only dips are bought; below it only rallies are sold.'); ln(C.sma(5), '#f59e0b', 'SMA 5', 'The exit: a close back past it.'); break;
    case 'turtle': ln(C.hh(p.n, 1), '#22c55e', `${p.n}-bar high`, 'A close above it buys.'); ln(C.ll(p.n, 1), '#ef4444', `${p.n}-bar low`, 'A close below it sells.');
      ln(C.hh(p.exitN, 1), thc('muted', .7), `${p.exitN}-bar high`, 'Shorts get out on a close above it.', {dash: [3, 3], w: 1}); ln(C.ll(p.exitN, 1), thc('muted', .7), `${p.exitN}-bar low`, 'Longs get out on a close below it.', {dash: [3, 3], w: 1}); break;
    case 'squeeze': { const m = C.sma(20), sd = C.sd(20), e = C.ema(20), a = C.atr(20);
      for (const k of [1, -1]) { ln(m.map((v, i) => v == null ? null : v + k * 2 * sd[i]), '#60a5fa', 'Bollinger band (20, 2)', 'The squeeze is on while both Bollinger bands sit inside the Keltner channel.', {w: 1}); ln(e.map((v, i) => v == null || a[i] == null ? null : v + k * 1.5 * a[i]), '#f472b6', 'Keltner channel (20, 1.5 ATR)', 'The squeeze is on while both Bollinger bands sit inside it.', {w: 1, dash: [3, 3]}); }
      if (p.trend) ln(C.ema(50), thc('muted', .8), 'EMA 50', 'Longs only above it, shorts only below.'); break; }
    case 'emax': { const [f, sl] = p.pair.split('/').map(Number); ln(C.ema(f), '#3b82f6', `EMA ${f}`, `Crossing the ${sl} EMA enters when ADX(14) is above 20.`); ln(C.ema(sl), '#f59e0b', `EMA ${sl}`, 'The slow EMA.'); break; }
    case 'london': case 'nyorb': { // the morning range, drawn through the entry window
      const ck = id === 'london' ? C.ldn : C.ny, r0 = id === 'london' ? 0 : 480, r1 = id === 'london' ? 480 : 480 + p.orMins, hi = [], lo = [];
      let day = null, H = -Infinity, Lo = Infinity;
      b.forEach((x, i) => { const k = ck[i]; if (k.day !== day) { day = k.day; H = -Infinity; Lo = Infinity; } if (k.min >= r0 && k.min < r1) { H = Math.max(H, x.h); Lo = Math.min(Lo, x.l); } const on = k.min >= r1 && k.min < 720 && H > Lo; hi.push(on ? H : null); lo.push(on ? Lo : null); });
      const nm = id === 'london' ? 'Asian range (midnight to 8 am London)' : `Opening range (8 am NY + ${p.orMins} min)`;
      ln(hi, '#22c55e', `${nm} high`, 'The first close above it before noon buys.'); ln(lo, '#ef4444', `${nm} low`, 'The first close below it before noon sells.'); break; }
  }
  return {S, lines, marks, boxes: stBoxes(L, open, b, p), stats: FxStrat.stats(L), open,
    leg: i => { const s = S[i], t = s?.pos; return `${LAB_SHORT[id]} · ${t ? `${t.dir > 0 ? 'long' : 'short'} from ${chFmt(t.entry)}` : 'flat'}`; }};
}
// Long/short boxes for a strategy's trades: entry to exit (an open trade runs 10 bars past the last), the first stop, and
// the target, else where a rule exit expects to get out (goal), else the exit of a winner, else a 2R mark for scale.
function stBoxes(list, open, b, p) {
  if (!p.boxes || !b.length) return [];
  const rs = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}R`;
  const box = (tr, live) => {
    const stop = tr.stop0 ?? tr.stop, goal = tr.goal != null && (tr.goal - tr.entry) * tr.dir > 0 ? tr.goal : null, t1 = live ? drShiftT(b[b.length - 1].t, 10) : tr.exitT;
    const [tp, tname] = tr.target != null ? [tr.target, 'Target'] : goal != null ? [goal, 'Expected exit'] : !live && tr.r > 0 ? [tr.px, 'Exit'] : [tr.entry + tr.dir * 2 * tr.dist, '2R mark'];
    const res = live ? `open ${rs(tr.r)}` : tr.exit === 'target' ? 'hit target' : tr.exit === 'stop' ? (tr.r <= -0.99 ? 'hit stop' : `stopped ${rs(tr.r)}`) : `${tr.exit === 'flip' ? 'reversed' : 'closed'} ${rs(tr.r)}`;
    return {type: tr.dir > 0 ? 'long' : 'short', vt: true, live, res, tone: live ? null : tr.r > 0 ? 'target' : tr.r < 0 ? 'stop' : null, tname, pts: [{t: tr.t, p: tr.entry}, {t: t1, p: stop}, {t: t1, p: tp}], s: {c: '#3ad37a', w: 1, dash: 0}};
  };
  return [...list.map(tr => box(tr, false)), ...(open ? [box(open, true)] : [])];
}
function labRows(s) {
  const R = CH.calc.st, st = R.stats, t = s.pos, i = FX.syms.get(CH.sym), pip = i ? fxPip(i) : null, u = i ? fxUnit(i) : 'point', dist = v => pip ? `${(v / pip).toFixed(1)} ${u}s` : chFmt(v);
  const last = [...CH.calc.st.S].reverse().find(x => x.closed)?.closed, rs = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}R`;
  const goal = t && t.goal != null && (t.goal - t.entry) * t.dir > 0 ? t.goal : null;
  return [['State', t ? `IN ${t.dir > 0 ? 'LONG' : 'SHORT'}` : 'FLAT', t ? (t.dir > 0 ? 'k-up' : 'k-dn') : 'k-g'],
    ...(t ? [['Trade', `${t.dir > 0 ? 'LONG' : 'SHORT'} from ${chFmt(t.entry)}`, t.dir > 0 ? 'k-up' : 'k-dn'], ['Stop', `${chFmt(t.stop)} (${dist(Math.abs(t.entry - t.stop))})`, 'k-dn'],
      ['Target', t.target != null ? `${chFmt(t.target)} (${dist(Math.abs(t.target - t.entry))})` : goal != null ? `rule exit, now ≈ ${chFmt(goal)}` : 'rule exit, no fixed target', 'k-up'],
      ...(t === R.open ? [['Now', rs(t.r), t.r >= 0 ? 'k-up' : 'k-dn']] : [])] : []),
    ...(last ? [['Last trade', `${last.dir > 0 ? 'Long' : 'Short'} ${rs(last.r)} (${last.exit})`, last.r >= 0 ? 'k-up' : 'k-dn']] : []),
    ['These bars', st.n ? `${st.n} trades · ${st.winRate}% won · ${st.grossR >= 0 ? '+' : ''}${st.grossR}R before spreads` : 'no finished trades', st.grossR > 0 ? 'k-up' : st.grossR < 0 ? 'k-dn' : 'k-g'],
    ['Rule', 'SIGNALS ONLY · YOU PLACE EVERY TRADE', 'k-k']];
}
function labAlert(s) {
  const t = s.sig && s.pos; if (!t) return null;
  return `${CH_STRAT[CH.ind.strat.id].short} · ${CH.sym}: ${t.dir > 0 ? 'LONG' : 'SHORT'} at ${chFmt(t.entry)}, stop ${chFmt(t.stop0 ?? t.stop)}, ${t.target != null ? `target ${chFmt(t.target)}` : 'rule exit'}`;
}
function nhfxAlert(s) { return s.sig ? `No Heroics FX · ${CH.sym}: ${s.sig > 0 ? 'LONG' : 'SHORT'} at ${chFmt(s.trade.entry)}, stop ${chFmt(s.trade.stop)}, target ${chFmt(s.trade.target)}` : null; } // a declaration: CH_STRAT reads it while the script loads
// A popup when the last finished bar changes the trade type to one worth acting on (Pine: state change, on bar close).
function nhAlert(R) {
  const b = CH.bars, n = b.length; if (n < 3) return;
  const t = b[n - 2].t;
  if (CH.nhSeen?.key !== CH.key) { CH.nhSeen = {key: CH.key, t}; return; } // not for the history a load brings in
  if (t <= CH.nhSeen.t) return;
  CH.nhSeen.t = t;
  const s = R.S[n - 2], prev = R.S[n - 3], T = CH_STRAT[CH.ind.strat.id];
  const msg = !s || !prev ? null : T.alert ? T.alert(s, prev) : s.type !== prev.type && NH_ALERT.has(s.type) ? `No Heroics · ${CH.sym}: ${s.type.replace(/_/g, ' ')} — ${s.sug}` : null;
  if (CH.ind.strat.alerts && msg) toast(msg, 9000);
}
// Triangles and labels above or below a bar, or pinned to the top or bottom of the price pane; several on one bar stack.
// Markers for a strategy or a Pine script: above or below a bar, pinned to the top or bottom of the pane, or at a value
// (abs). Several on one bar stack. o: {i0, i1, x, y, top, bot, legend (leave room for the legend at the top)}.
function chMarks(g, marks, o) {
  const b = CH.bars, used = new Map(), {i0, i1, x, y, top, bot} = o;
  g.font = '600 9.5px Inter, system-ui, sans-serif'; g.textAlign = 'center';
  for (const mk of marks) {
    if (mk.i < i0 || mk.i > i1 || !b[mk.i]) continue;
    const at = mk.at, k = mk.i + at, st = used.get(k) || 0, xx = x(mk.i), away = at === 'below' || at === 'top' ? 1 : -1;
    let yy;
    if (at === 'abs') { if (mk.v == null || mk.v !== mk.v) continue; yy = y(mk.v); }
    else yy = (at === 'below' ? y(b[mk.i].l) + 10 : at === 'above' ? y(b[mk.i].h) - 10 : at === 'top' ? top + (o.legend ? 58 : 12) : bot - 12) + away * st;
    const up = mk.dir ? mk.dir > 0 : away > 0, d = up ? 1 : -1;
    g.fillStyle = g.strokeStyle = mk.color;
    let room = 18;
    switch (mk.shape) {
      case 'tri':
        g.beginPath(); g.moveTo(xx, yy - 5 * d); g.lineTo(xx - 5, yy + 4 * d); g.lineTo(xx + 5, yy + 4 * d); g.fill();
        if (mk.text) { g.fillText(mk.text, xx, yy + 13 * away); room = 26; } else room = 14;
        break;
      case 'x': g.lineWidth = 2; g.beginPath(); g.moveTo(xx - 4, yy - 4); g.lineTo(xx + 4, yy + 4); g.moveTo(xx + 4, yy - 4); g.lineTo(xx - 4, yy + 4); g.stroke(); g.lineWidth = 1; room = 14; break;
      case 'dot': g.beginPath(); g.arc(xx, yy, 3.5, 0, 7); g.fill(); room = 12; break;
      case 'diamond': g.beginPath(); g.moveTo(xx, yy - 5); g.lineTo(xx + 5, yy); g.lineTo(xx, yy + 5); g.lineTo(xx - 5, yy); g.closePath(); g.fill(); room = 14; break;
      case 'square': g.fillRect(xx - 3.5, yy - 3.5, 7, 7); room = 12; break;
      case 'char': g.font = '13px Inter, system-ui, sans-serif'; g.fillText(mk.text, xx, yy); g.font = '600 9.5px Inter, system-ui, sans-serif'; room = 16; break;
      default: {
        const w = Math.max(12, g.measureText(mk.text || '').width + 10);
        g.beginPath(); g.roundRect ? g.roundRect(xx - w / 2, yy - 7, w, 14, 3) : g.rect(xx - w / 2, yy - 7, w, 14); g.fill();
        if (mk.text) { g.fillStyle = mk.fg; g.fillText(mk.text, xx, yy + 0.5); }
      }
    }
    if (mk.label && mk.shape !== 'label' && mk.shape !== 'tri') { g.fillStyle = mk.fg || mk.color; g.fillText(mk.label, xx, yy + (room - 2) * away); room += 12; }
    used.set(k, st + room);
  }
  g.font = '11px Inter, system-ui, sans-serif';
}
// A Pine script's plotshape / plotchar calls as chart markers. In a pane of its own, above/below a bar mean top/bottom.
function pineMarks(r, i0, i1, pane) {
  const out = [], LOC = {'location.abovebar': 'above', 'location.belowbar': 'below', 'location.top': 'top', 'location.bottom': 'bottom', 'location.absolute': 'abs'};
  for (const s of r.shapes) {
    const st = s.style, shape = st === 'char' ? 'char' : /label/.test(st) ? 'label' : /triangle|arrow|flag/.test(st) ? 'tri' : /cross/.test(st) ? 'x'
      : /circle/.test(st) ? 'dot' : /diamond/.test(st) ? 'diamond' : /square/.test(st) ? 'square' : 'x';
    let at = LOC[s.loc] || 'above';
    if (pane && (at === 'above' || at === 'below')) at = at === 'above' ? 'top' : 'bottom';
    for (let i = i0; i <= i1; i++) {
      const m = s.m[i - s.offset]; if (!m) continue;
      out.push({i, at, v: m.v, shape, dir: /down/.test(st) ? -1 : /up/.test(st) ? 1 : 0, text: shape === 'char' ? s.char : shape === 'label' || shape === 'tri' ? m.t : '',
        label: shape === 'char' || (shape !== 'label' && shape !== 'tri') ? m.t : '', color: m.c || '#2962ff', fg: m.tc || (shape === 'label' ? '#fff' : m.c || '#fff')});
    }
  }
  return out;
}
function chCalc() {
  const b = CH.bars, I = CH.ind, intra = chIntraday(), C = CH.calc = {c: b.map(x => x.c)};
  C.hasVol = b.some(x => x.v > 0);
  C.tr = b.map((x, i) => i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l);
  C.atr = rmaArr(C.tr, 14);
  if (I.ctype === 'ha') { // Heikin Ashi: averaged candles for display; indicators still use the real bars
    C.ha = [];
    b.forEach((x, i) => { const p = C.ha[i - 1], c = (x.o + x.h + x.l + x.c) / 4, o = p ? (p.o + p.c) / 2 : (x.o + x.c) / 2; C.ha.push({o, h: Math.max(x.h, o, c), l: Math.min(x.l, o, c), c}); });
  }
  C.sess = intra ? chSessions(b) : null;
  C.ov = I.list.map(it => it.type !== 'pine' && it.on && (intra || !ovIntra(it)) ? chOverlay(it, b, C) : null);
  C.pine = I.list.map(it => it.type === 'pine' && it.on && b.length ? pineRun(it) : null);
  pinePrune(); if (CH === LY.act) chTestRender();
  C.low = I.lower.map(k => { // one entry per lower pane; volume only when the symbol has some
    if (k === 'volume') return C.hasVol ? {k, vol: true, leg: i => `Volume ${compact(b[i].v)}`} : null;
    const P = chLower(k, I.low[k], b, C); return P && {k, ...P};
  });
  const ck = cmpKey(); C.cmp = CH.cmp.map(c => { const d = CH.cmpBars[c.sym]; return d?.key === ck ? cmpAlign(d.bars, b) : null; });
  const st = I.strat, T = st && CH_STRAT[st.id];
  C.st = T && intra && b.length ? T.run(b, st, C) : null;
  if (CH === LY.act) { if (C.st) nhAlert(C.st); chDeskRender(); } // the desk and its alerts follow the active chart
}
// Anchored VWAP from the first bar at or after t (time-weighted without volume).
function chAvwap(t) {
  const b = CH.bars, s = b.findIndex(x => x.t >= t); if (s < 0) return null;
  const a = new Array(b.length).fill(null); let pv = 0, vv = 0, sum = 0, n = 0;
  for (let i = s; i < b.length; i++) { const x = b[i], tp = (x.h + x.l + x.c) / 3; pv += tp * x.v; vv += x.v; sum += tp; n++; a[i] = vv > 0 ? pv / vv : sum / n; }
  return a;
}
// 5m and 15m trend: price above the 9 EMA and the 9 above the 21 is up; the reverse is down.
async function chBias() {
  const P = CH;
  if (!LIVE.on && !fxSym(CH.sym)) { CH.bias = null; return chBiasRender(); }
  const sym = CH.sym, read = async (iv, days) => {
    const c = (await api(`/api/bars?symbol=${encodeURIComponent(sym)}&interval=${iv}&days=${days}`)).bars.map(x => x.c), f = emaArr(c, 9), s = emaArr(c, 21), i = c.length - 1;
    return i < 21 ? 0 : c[i] > f[i] && f[i] > s[i] ? 1 : c[i] < f[i] && f[i] < s[i] ? -1 : 0;
  };
  try { const [a, b] = await Promise.all([read('5min', 5), read('15min', 10)]); if (sym === P.sym) P.bias = {m5: a, m15: b}; }
  catch { P.bias = null; }
  if (P === LY.act) chBiasRender();
}
function chBiasRender() {
  const el = $('#chBias'), B2 = CH.bias; if (!el) return;
  const chip = (k, v) => `<b class="${v > 0 ? 'up' : v < 0 ? 'dn' : ''}" title="${k}: ${v > 0 ? 'price > EMA 9 > EMA 21' : v < 0 ? 'price < EMA 9 < EMA 21' : 'mixed'}">${k} ${v > 0 ? '&#9650;' : v < 0 ? '&#9660;' : '&ndash;'}</b>`;
  el.innerHTML = B2 ? `<span class="muted">Trend</span>${chip('5m', B2.m5)}${chip('15m', B2.m15)}` : '';
}
// A streamed price moves the last bar, or starts a new one when its period has begun.
function chOnQuotes() { wlTick(); LY.panes.forEach(p => chWith(p, chOnQuote)); }
function chOnQuote() {
  const tk = STREAM.ticks.get(CH.sym), px = tk && tickPx(tk), b = CH.bars;
  if (px) alCheck(CH.sym, px);
  let moved = false; // compare symbols: a streamed price moves their last bar (the minute reload adds new ones)
  if (!CH.sim && !CH.replay) for (const c of CH.cmp) {
    const t2 = STREAM.ticks.get(c.sym), p2 = t2 && tickPx(t2), cb = CH.cmpBars[c.sym]?.bars, l = cb?.[cb.length - 1];
    if (p2 && l && l.c !== p2) { Object.assign(l, {h: Math.max(l.h, p2), l: Math.min(l.l, p2), c: p2}); moved = true; }
  }
  if (!px || !b.length || CH.sim || CH.replay) { if (moved && b.length) { chCalc(); chRedraw(); } return; }
  const now = Date.now(), fx = !!b[b.length - 1].e?.fx, e = fx ? fxInfo(now) : etInfo(now), last = b[b.length - 1], mins = CH_TF[CH.tf][1];
  if (!fx && (e.wd === 'Sat' || e.wd === 'Sun')) return; // FX prices only arrive while it trades
  let start = null; // set when a new bar begins
  if (mins) {
    if (!fx && !CH.ind.ext && (e.min < 570 || e.min >= 960)) return;
    const s = now - now % 6e4 - (((e.min - (fx ? 0 : 570)) % mins + mins) % mins) * 6e4; // bars count from the 9:30 open (FX: the 5 pm New York day start)
    if (s > last.t) start = s;
  } else if (CH.tf === 'D' && e.date !== last.e.date) {
    if (!fx && (e.min < 570 || e.min >= 960)) return; // today's bar starts at the open
    start = now;
  }
  if (start) {
    const follow = CH.view.right >= b.length - 1;
    b.push({t: start, o: px, h: px, l: px, c: px, v: 0, e: fx ? fxInfo(start) : etInfo(start)});
    if (follow) CH.view.right++;
  } else Object.assign(last, {h: Math.max(last.h, px), l: Math.min(last.l, px), c: px});
  chCalc(); chRedraw();
}
function chClock() {
  const el = $('#chClock'); if (!el) return;
  if (fxSym(CH.sym)) { const op = fxSessions(Date.now()).filter(x => x.open).map(x => x.name); el.textContent = `${new Date().toLocaleTimeString([], {hour12: false})} · FX ${!fxTrading(Date.now()) ? 'closed for the weekend' : op.length ? op.join(' + ') : 'between sessions'}`; return; }
  const now = new Date(), e = etInfo(+now), weekend = e.wd === 'Sat' || e.wd === 'Sun';
  const st = weekend ? 'Closed' : e.min >= 570 && e.min < 960 ? 'Regular hours' : e.min >= 240 && e.min < 570 ? 'Pre-market' : e.min >= 960 && e.min < 1200 ? 'After hours' : 'Closed';
  el.textContent = `${now.toLocaleTimeString([], {hour12: false})} · ${String(Math.floor(e.min / 60)).padStart(2, '0')}:${String(e.min % 60).padStart(2, '0')} ET · ${st}`;
}

/* drawing the chart */
const chFmt = p => { const d = fxDigits(CH?.sym); return d != null ? p.toFixed(d) : Math.abs(p) >= 1 ? p.toFixed(2) : p.toFixed(4); };
// Bar index for a time, interpolated between bars and extended past either end at the usual spacing.
function chIdxOf(t) {
  const b = CH.bars, n = b.length; if (!n) return 0;
  const sp = n > 1 ? Math.min(...b.slice(-6).map((x, i, a) => i ? x.t - a[i - 1].t : Infinity)) : 6e4;
  if (t <= b[0].t) return (t - b[0].t) / sp;
  if (t >= b[n - 1].t) return n - 1 + (t - b[n - 1].t) / sp;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (b[m].t <= t) lo = m; else hi = m; }
  return lo + (t - b[lo].t) / (b[hi].t - b[lo].t);
}
function chTimeAt(idx) {
  const b = CH.bars, n = b.length, i = Math.floor(idx);
  const sp = n > 1 ? Math.min(...b.slice(-6).map((x, k, a) => k ? x.t - a[k - 1].t : Infinity)) : 6e4;
  if (i < 0) return b[0].t + idx * sp;
  if (i >= n - 1) return b[n - 1].t + (idx - (n - 1)) * sp;
  return b[i].t + (idx - i) * (b[i + 1].t - b[i].t);
}
function chDraw() {
  const cv = $('#chCv'), wrap = $('#chWrap'); if (!cv || !wrap) return;
  const W = wrap.clientWidth, H = wrap.clientHeight, dpr = devicePixelRatio || 1;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = W + 'px'; cv.style.height = H + 'px'; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const b = CH.bars, C = CH.calc, I = CH.ind;
  $('#chLatest').hidden = !b.length || CH.view.right >= b.length - 1;
  if (!b.length) { CH.geo = null; $('#chLegend').innerHTML = ''; return; }
  const AX = 74, TX = 24, lowP = (C.low || []).filter(Boolean);
  // Pine scripts without overlay=true get a pane each, under the built-in lower pane
  const pine = (C.pine || []).filter(p => p?.res && !p.res.error), ovP = pine.filter(p => p.meta.overlay).map(p => p.res), paneP = pine.filter(p => !p.meta.overlay);
  const nPanes = lowP.length + paneP.length, paneH = nPanes ? Math.round((H - TX) * Math.min(0.24, 0.52 / nPanes)) : 0;
  const plotW = W - AX, mainH = H - TX - paneH * nPanes, lowH = paneH;
  const n = CH.view.n = clamp(CH.view.n, 10, Math.max(40, b.length * 1.6)), right = CH.view.right = clamp(CH.view.right, 3, b.length - 1 + n * 0.8);
  // bar i is centered at x(i); idxF is the (fractional) bar index at a pixel
  const bw = plotW / n, x = i => plotW - (right - i + 0.5) * bw, idxF = xx => right + 0.5 - (plotW - xx) / bw;
  const i0 = Math.max(0, Math.floor(right - n)), i1 = Math.min(b.length - 1, Math.ceil(right));
  const hv0 = CH.hover, hiIdx = hv0 && hv0.x < plotW && hv0.y < H - TX ? clamp(Math.round(idxF(hv0.x)), 0, b.length - 1) : b.length - 1;
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) { lo = Math.min(lo, b[i].l); hi = Math.max(hi, b[i].h); }
  if (!isFinite(lo)) { lo = b[b.length - 1].l; hi = b[b.length - 1].h; }
  // compare symbols, scaled to meet the chart at the first bar in view where they have a price
  const cmpL = (C.cmp || []).map((a, j) => {
    if (!a) return null; let k = i0; while (k <= i1 && a[k] == null) k++; if (k > i1) return null;
    const f = b[k].c / a[k], s = []; for (let i = k; i <= i1; i++) if (a[i] != null) { s[i] = a[i] * f; lo = Math.min(lo, s[i]); hi = Math.max(hi, s[i]); }
    return {a, k, s, ...CH.cmp[j]};
  }).filter(Boolean);
  if (CH.auto || !CH.y) { const pad = (hi - lo) * 0.08 || hi * 0.002 || 1; CH.y = {lo: lo - pad, hi: hi + pad}; }
  ({lo, hi} = CH.y);
  // price scale: regular, logarithmic, or percent from the first bar in view; optionally upside down
  const SC = I.scale === 'log' && lo > 0 ? 'log' : I.scale === 'pct' ? 'pct' : 'lin', inv = I.inv, base = b[i0].c;
  const F = SC === 'log' ? Math.log : p => p, FI = SC === 'log' ? Math.exp : v => v, fl = F(lo), fh = F(hi);
  const y = p => { const r = (fh - F(p)) / (fh - fl || 1); return 6 + (inv ? 1 - r : r) * (mainH - 12); };
  const pAt = yy => { let r = (yy - 6) / (mainH - 12); if (inv) r = 1 - r; return FI(fh - r * (fh - fl)); };
  const fmtP = p => SC === 'pct' ? signPct((p / base - 1) * 100, 2) : chFmt(p);
  CH.geo = {W, H, plotW, mainH, lowH, bw, x, y, pAt, lo, hi, idxF, inv, fmtP, cmp: cmpL};
  g.font = '11px Inter, system-ui, sans-serif'; g.textBaseline = 'middle';
  // grid and price axis
  const nT = Math.max(3, Math.floor(mainH / 60));
  const ticks = SC === 'pct' ? niceTicks((lo / base - 1) * 100, (hi / base - 1) * 100, nT).map(v => base * (1 + v / 100)) : niceTicks(lo, hi, nT);
  g.strokeStyle = CHC.grid; g.lineWidth = 1; g.fillStyle = CHC.axis; g.textAlign = 'left';
  for (const t of ticks) { const yy = Math.round(y(t)) + 0.5; if (yy < 2 || yy > mainH - 2) continue; g.beginPath(); g.moveTo(0, yy); g.lineTo(plotW, yy); g.stroke(); g.fillText(SC === 'pct' ? `${((t / base - 1) * 100).toFixed(Math.abs(hi / lo - 1) < 0.02 ? 2 : 1)}%` : chFmt(t), plotW + 8, yy); }
  // time axis: labels on round times (local clock), a date at each new day, months and years for longer bars
  const intra = chIntraday(), mins = CH_TF[CH.tf][1], gap = 80;
  const perBar = intra ? mins : CH.tf === 'D' ? 1 / 21 : CH.tf === 'W' ? 1 / 4.33 : 1; // minutes per bar, or months per bar
  const step = intra ? [5, 10, 15, 30, 60, 120, 240].find(m => m >= mins && m / mins * bw >= gap) : [1, 3, 6, 12, 24, 60, 120].find(m => m / perBar * bw >= gap) || 120;
  const daily = CH.tf === 'D' && bw * 5 >= gap; // zoomed in far enough to label weeks
  g.textAlign = 'center'; g.fillStyle = CHC.axis;
  let lastX = -Infinity;
  for (let i = Math.max(i0, 1); i <= i1; i++) {
    const d = new Date(b[i].t), p = new Date(b[i - 1].t), newDay = b[i].e.date !== b[i - 1].e.date, xx = x(i);
    if (intra && newDay) { g.strokeStyle = thc('muted', .22); g.setLineDash([3, 4]); g.beginPath(); g.moveTo(Math.round(xx - bw / 2) + 0.5, 0); g.lineTo(Math.round(xx - bw / 2) + 0.5, H - TX); g.stroke(); g.setLineDash([]); }
    let lbl = null;
    if (intra) lbl = newDay ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : step && (d.getHours() * 60 + d.getMinutes()) % step === 0 ? d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false}) : null;
    else if (daily) lbl = d.getDay() < p.getDay() || d - p > 3 * DAY ? (d.getMonth() !== p.getMonth() ? MONTHS[d.getMonth()] : `${MONTHS[d.getMonth()]} ${d.getDate()}`) : null;
    else if (d.getMonth() !== p.getMonth()) {
      const mi = d.getFullYear() * 12 + d.getMonth();
      if (step < 12 ? mi % step === 0 : d.getMonth() === 0 && d.getFullYear() % (step / 12) === 0) lbl = d.getMonth() === 0 ? String(d.getFullYear()) : MONTHS[d.getMonth()];
    }
    if (!lbl || (xx - lastX < gap * 0.75 && !newDay) || xx - lastX < 40) continue;
    g.fillText(lbl, xx, H - TX / 2); lastX = xx;
  }
  // extended-hours shading
  if (intra && I.ext) { g.fillStyle = thc('muted', .06); for (let i = i0; i <= i1; i++) if (!b[i].e.fx && (b[i].e.min < 570 || b[i].e.min >= 960)) g.fillRect(x(i) - bw / 2, 0, bw + 0.5, mainH); }
  g.save(); g.beginPath(); g.rect(0, 0, plotW, mainH); g.clip();
  // band fills under everything
  for (const o of C.ov) {
    if (!o?.fill) continue;
    const {u, l, color} = o.fill; g.fillStyle = color; g.beginPath(); let started = false;
    for (let i = i0; i <= i1; i++) if (u[i] != null) { started ? g.lineTo(x(i), y(u[i])) : g.moveTo(x(i), y(u[i])); started = true; }
    for (let i = i1; i >= i0; i--) if (l[i] != null) g.lineTo(x(i), y(l[i]));
    g.fill();
  }
  for (const o of C.ov) if (o?.vp) chVpDraw(g, o, {b, i0, i1, x, y, bw, plotW});
  // Pine drawing helpers (Y maps a value to a pixel in the pane being drawn)
  const cw = Math.max(1, Math.min(bw * 0.72, 24)), isN = v => v == null || v !== v;
  const refVals = (r, ref) => {
    if (ref.plot) { const p = r.plots.find(q => q.id === ref.plot); return p ? i => p.vals[i - p.offset] : null; }
    const h = r.hlines.find(q => q.id === ref.hline); return h ? () => h.price : null;
  };
  const pineFills = (r, Y) => {
    for (const f of r.fills) {
      const fa = refVals(r, f.a), fb = refVals(r, f.b); if (!fa || !fb) continue;
      for (let i = Math.max(1, i0); i <= i1; i++) {
        const c = f.cols[i], a0 = fa(i - 1), a1 = fa(i), b0 = fb(i - 1), b1 = fb(i);
        if (!c || [a0, a1, b0, b1].some(isN)) continue;
        g.fillStyle = c; g.beginPath(); g.moveTo(x(i - 1), Y(a0)); g.lineTo(x(i), Y(a1)); g.lineTo(x(i), Y(b1)); g.lineTo(x(i - 1), Y(b0)); g.closePath(); g.fill();
      }
    }
  };
  const pineBg = (r, top, h) => { for (const o of r.bgs) for (let i = i0; i <= i1; i++) { const c = o.cols[i - o.offset]; if (c) { g.fillStyle = c; g.fillRect(x(i) - bw / 2, top, bw + 0.5, h); } } };
  const pineHl = (r, Y, top, bot) => {
    for (const h of r.hlines) {
      if (h.hidden || isN(h.price)) continue;
      const yy = Math.round(Y(h.price)) + 0.5; if (yy < top || yy > bot) continue;
      g.strokeStyle = h.color; g.lineWidth = h.lw; g.setLineDash(/dotted/.test(h.style) ? [2, 3] : /solid/.test(h.style) ? [] : [6, 4]);
      g.beginPath(); g.moveTo(0, yy); g.lineTo(plotW, yy); g.stroke(); g.setLineDash([]); g.lineWidth = 1;
    }
  };
  const pinePlot = (p, Y) => {
    if (p.hidden) return;
    const st = p.style, V = i => p.vals[i - p.offset], K = i => p.cols[i - p.offset];
    if (/histogram|columns/.test(st)) {
      const w = /columns/.test(st) ? Math.max(1, Math.round(cw)) : Math.max(1, Math.min(Math.round(cw), p.lw * 2)), yb = Y(p.histbase);
      for (let i = i0; i <= i1; i++) { const v = V(i), c = K(i); if (isN(v) || !c) continue; const yv = Y(v); g.fillStyle = c; g.fillRect(Math.round(x(i) - w / 2), Math.min(yb, yv), w, Math.max(1, Math.abs(yv - yb))); }
      return;
    }
    if (/circles|cross/.test(st)) {
      for (let i = i0; i <= i1; i++) {
        const v = V(i), c = K(i); if (isN(v) || !c) continue;
        const xx = x(i), yy = Y(v), r = p.lw + 1.5; g.fillStyle = g.strokeStyle = c;
        if (/circles/.test(st)) { g.beginPath(); g.arc(xx, yy, r, 0, 7); g.fill(); } else { g.beginPath(); g.moveTo(xx - r, yy); g.lineTo(xx + r, yy); g.moveTo(xx, yy - r); g.lineTo(xx, yy + r); g.stroke(); }
      }
      return;
    }
    const br = /linebr/.test(st), step = /step/.test(st), area = /area/.test(st);
    if (area) {
      const yb = Y(p.histbase);
      for (let i = Math.max(1, i0); i <= i1; i++) {
        const v0 = V(i - 1), v1 = V(i), c = K(i); if (isN(v0) || isN(v1) || !c) continue;
        g.fillStyle = c.replace(/[\d.]+\)$/, m => (parseFloat(m) * 0.25).toFixed(3) + ')');
        g.beginPath(); g.moveTo(x(i - 1), Y(v0)); g.lineTo(x(i), Y(v1)); g.lineTo(x(i), yb); g.lineTo(x(i - 1), yb); g.closePath(); g.fill();
      }
    }
    g.lineWidth = p.lw;
    let px = null, py = null, cur = null;
    const flush = () => { if (cur) g.stroke(); cur = null; };
    for (let i = Math.max(0, i0 - 1); i <= Math.min(b.length - 1, i1 + 1); i++) {
      const v = V(i), c = K(i);
      if (isN(v)) { if (br) { flush(); px = null; } continue; }
      const xx = x(i), yy = Y(v);
      if (px !== null && c) {
        if (c !== cur) { flush(); g.strokeStyle = c; g.beginPath(); g.moveTo(px, py); cur = c; }
        if (step) g.lineTo(xx, py);
        g.lineTo(xx, yy);
      } else flush();
      px = xx; py = yy;
    }
    flush(); g.lineWidth = 1;
  };
  for (const r of ovP) { pineBg(r, 0, mainH); pineFills(r, y); }
  // candles (a Pine barcolor() can recolor them)
  const barC = [];
  for (const r of ovP) for (const o of r.bars) for (let i = i0; i <= i1; i++) if (o.cols[i]) barC[i] = o.cols[i];
  const ct = I.ctype;
  if (ct === 'line' || ct === 'area') { // closes only
    const up = b[i1].c >= b[i0].c, col = up ? CHC.up : CHC.dn;
    g.beginPath(); for (let i = i0; i <= i1; i++) i === i0 ? g.moveTo(x(i), y(b[i].c)) : g.lineTo(x(i), y(b[i].c));
    if (ct === 'area') {
      g.save(); g.lineTo(x(i1), mainH); g.lineTo(x(i0), mainH); g.closePath();
      const gr = g.createLinearGradient(0, 0, 0, mainH); gr.addColorStop(0, hexA(up ? '#3ad37a' : '#ff5470', .28)); gr.addColorStop(1, hexA(up ? '#3ad37a' : '#ff5470', 0));
      g.fillStyle = gr; g.fill(); g.restore();
      g.beginPath(); for (let i = i0; i <= i1; i++) i === i0 ? g.moveTo(x(i), y(b[i].c)) : g.lineTo(x(i), y(b[i].c));
    }
    g.strokeStyle = col; g.lineWidth = 1.8; g.stroke(); g.lineWidth = 1;
  } else for (let i = i0; i <= i1; i++) {
    const k = ct === 'ha' && C.ha ? C.ha[i] : b[i], up = k.c >= k.o, xx = Math.round(x(i));
    const col = barC[i] || (ct === 'hollow' ? (i && b[i].c < b[i - 1].c ? CHC.dn : CHC.up) : up ? CHC.up : CHC.dn);
    g.strokeStyle = g.fillStyle = col;
    if (ct === 'bars') { // OHLC bars: open to the left, close to the right
      const t = Math.max(2, Math.round(cw / 2)); g.lineWidth = Math.max(1, Math.min(2, cw / 6));
      g.beginPath(); g.moveTo(xx + 0.5, y(k.h)); g.lineTo(xx + 0.5, y(k.l)); g.moveTo(xx + 0.5 - t, y(k.o)); g.lineTo(xx + 0.5, y(k.o)); g.moveTo(xx + 0.5, y(k.c)); g.lineTo(xx + 0.5 + t, y(k.c)); g.stroke();
      g.lineWidth = 1; continue;
    }
    const top = Math.min(y(k.o), y(k.c)), h = Math.max(1, Math.abs(y(k.o) - y(k.c))), bx = Math.round(xx - cw / 2) + 0.5, bwd = Math.max(1, Math.round(cw));
    g.beginPath(); g.moveTo(xx + 0.5, y(k.h)); g.lineTo(xx + 0.5, y(k.l)); g.stroke();
    if (ct === 'hollow' && up && bwd > 2) { g.fillStyle = thc('bg'); g.fillRect(bx, top, bwd, h); g.strokeRect(bx, top, bwd - 1, h); }
    else g.fillRect(bx, top, bwd, h);
  }
  const line = (arr, color, width = 1.4, breakOnDay = false, dash = null, lab = null) => {
    if (!arr) return;
    color = thLine(color); g.strokeStyle = color; g.lineWidth = width; if (dash) g.setLineDash(dash); g.beginPath(); let pen = false, end = -1;
    for (let i = i0; i <= i1; i++) {
      if (arr[i] == null || (breakOnDay && i > 0 && (typeof breakOnDay === 'function' ? breakOnDay(i) : b[i].e.date !== b[i - 1].e.date))) pen = false;
      if (arr[i] == null) continue;
      pen ? g.lineTo(x(i), y(arr[i])) : g.moveTo(x(i), y(arr[i])); pen = true; end = i;
    }
    g.stroke(); g.lineWidth = 1; g.setLineDash([]);
    if (lab && end >= 0) { g.fillStyle = color; g.textAlign = 'right'; g.fillText(lab, Math.min(x(end) + bw / 2, plotW - 4), y(arr[end]) - 7); }
  };
  // what the hover tip can name: {v: value at bar i | p: a level, c: color, t: name, d: what it means}
  const hits = [], arr = a => i => a[i];
  C.ov.forEach((o, j) => (o?.lines || []).forEach((l, k) => { line(l.a, l.color, l.w, l.day, l.dash, l.lab); const t = ovTip(I.list[j], k, C); if (t) hits.push({v: arr(l.a), c: l.color, t: t[0], d: t[1]}); }));
  for (const q of cmpL) { line(q.s, q.color, 1.6, false, null, q.sym); hits.push({v: arr(q.s), c: q.color, t: q.sym, d: 'Compare symbol, scaled to meet this chart at the first bar in view.'}); }
  for (const l of C.st?.lines || []) { line(l.a, l.color, l.w, l.day, l.dash, l.lab); if (l.tip) hits.push({v: arr(l.a), c: l.color, t: l.tip[0], d: l.tip[1]}); }
  if (C.st?.marks.length) chMarks(g, C.st.marks, {i0, i1, x, y, top: 0, bot: mainH, legend: true});
  pine.filter(p => p.meta.overlay).forEach(P => {
    const r = P.res, nm = P.meta.short || P.meta.title;
    pineHl(r, y, 0, mainH); for (const p of r.plots) pinePlot(p, y); if (r.shapes.length) chMarks(g, pineMarks(r, i0, i1, false), {i0, i1, x, y, top: 0, bot: mainH, legend: true});
    for (const p of r.plots) if (!p.hidden && !/histogram|columns|circles|cross/.test(p.style)) hits.push({v: i => p.vals[i - p.offset], c: p.cols[i1 - p.offset] || thc('muted'), t: p.title, d: `A plot from the Pine script “${nm}”.`});
    for (const h of r.hlines) if (!h.hidden) hits.push({p: h.price, c: h.color, t: h.title, d: `A level from the Pine script “${nm}”.`});
  });
  for (const p of pine) if (p.res.strategy) pineTradeMarks(g, p.res.strategy, {i0, i1, x, y, top: 0, bot: mainH});
  // drawings
  const drTags = [...chOptDraw(g, {plotW, mainH, y, hits}), ...drDrawAll(g, {plotW, mainH, line, x}), ...cmpL.map(q => ({p: q.s[i1], c: q.color}))];
  for (const a of AL.list) { // price alerts on this symbol: a dotted orange line with a bell
    if (a.sym !== CH.sym || !a.on || a.did) continue;
    const yy = Math.round(y(a.level)) + 0.5; if (yy < 0 || yy > mainH) continue;
    hits.push({p: a.level, c: '#fb923c', t: `Price alert ${chFmt(a.level)}`, d: `Fires when price crosses ${a.dir === 'up' ? 'up through ' : a.dir === 'down' ? 'down through ' : ''}this level.${a.note ? ` Note: ${a.note}` : ''}`});
    g.strokeStyle = 'rgba(251,146,60,.85)'; g.setLineDash([2, 4]); g.beginPath(); g.moveTo(0, yy); g.lineTo(plotW, yy); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#fb923c'; g.textAlign = 'right'; g.fillText(`🔔 ${a.dir === 'up' ? '↑' : a.dir === 'down' ? '↓' : '↕'}`, plotW - 6, yy - 8);
    drTags.push({p: a.level, c: '#fb923c'});
  }
  g.lineWidth = 1;
  // last price
  const last = b[b.length - 1], ly = Math.round(y(last.c)) + 0.5, lcol = last.c >= (b[b.length - 2]?.c ?? last.o) ? CHC.up : CHC.dn;
  g.strokeStyle = lcol; g.setLineDash([2, 3]); g.beginPath(); g.moveTo(0, ly); g.lineTo(plotW, ly); g.stroke(); g.setLineDash([]);
  hits.push({p: last.c, c: lcol, t: 'Last price', d: 'The latest trade, or the close of the newest bar.'});
  // bid and ask from the price stream
  const tk = I.ba && !CH.sim && !CH.replay ? STREAM.ticks.get(CH.sym) : null, ba = tk && tk.bid > 0 && tk.ask > 0 ? [tk.bid, tk.ask] : null;
  if (ba) hits.push({p: ba[0], c: CHC.bid, t: 'Bid', d: 'The best price buyers are offering right now.'}, {p: ba[1], c: CHC.ask, t: 'Ask', d: 'The best price sellers are asking right now.'});
  if (ba) for (const [c, p] of [[CHC.bid, ba[0]], [CHC.ask, ba[1]]]) { const yy = Math.round(y(p)) + 0.5; g.strokeStyle = hexA(c, .7); g.setLineDash([1, 3]); g.beginPath(); g.moveTo(0, yy); g.lineTo(plotW, yy); g.stroke(); g.setLineDash([]); }
  if (CH.meas) chMeasure(g, CH.meas, {x, y, plotW, mainH});
  g.restore();
  const tag = (yy, txt, bg, fg = tagFg(bg)) => { yy = clamp(yy, 9, mainH - 9); g.fillStyle = bg; g.fillRect(plotW + 1, yy - 9, AX - 2, 18); g.fillStyle = fg; g.textAlign = 'left'; g.fillText(txt, plotW + 7, yy); };
  for (const q of drTags) if (q.p != null && q.p === q.p) tag(y(q.p), fmtP(q.p), q.c, q.fg);
  if (ba) { tag(y(ba[1]), fmtP(ba[1]), CHC.ask, '#fff'); tag(y(ba[0]), fmtP(ba[0]), CHC.bid, '#fff'); }
  tag(ly, fmtP(last.c), lcol);
  const cd = I.cd && !CH.replay ? chCountdown(last) : null; // time left in the current bar, under its price
  if (cd) { const yy = clamp(ly, 9, mainH - 9) + (ly > mainH - 30 ? -18 : 18); g.fillStyle = hexA(lcol, .72); g.fillRect(plotW + 1, yy - 9, AX - 2, 18); g.fillStyle = '#06101f'; g.fillText(cd, plotW + 7, yy); }
  // built-in lower panes, stacked in the order they were turned on
  lowP.forEach((P, pk) => {
    const top = mainH + pk * lowH, bot = top + lowH;
    g.strokeStyle = thc('muted', .25); g.beginPath(); g.moveTo(0, top + 0.5); g.lineTo(W, top + 0.5); g.stroke();
    g.save(); g.beginPath(); g.rect(0, top, plotW, lowH); g.clip();
    const yl = (v, a, z) => bot - 4 - (v - a) / (z - a || 1) * (lowH - 10);
    g.textAlign = 'left'; g.fillStyle = CHC.axis;
    if (P.vol) {
      let mx = 0; for (let i = i0; i <= i1; i++) mx = Math.max(mx, b[i].v);
      for (let i = i0; i <= i1; i++) { const k = b[i]; g.fillStyle = k.c >= k.o ? 'rgba(58,211,122,.45)' : 'rgba(255,84,112,.45)'; const yy = yl(k.v, 0, mx); g.fillRect(Math.round(x(i) - cw / 2), yy, Math.max(1, Math.round(cw)), bot - 4 - yy); }
      g.restore(); g.fillStyle = CHC.axis; g.fillText(compact(mx), plotW + 8, top + 10);
    } else {
      const series = [...P.lines.map(l => l.a), ...(P.hist ? [P.hist] : [])];
      let [a, z] = P.fixed || [Infinity, -Infinity];
      if (!P.fixed) {
        for (let i = i0; i <= i1; i++) for (const s of series) if (s[i] != null) { a = Math.min(a, s[i]); z = Math.max(z, s[i]); }
        if (P.zero) { a = Math.min(a, 0); z = Math.max(z, 0); }
        if (!isFinite(a)) { a = 0; z = 1; }
      }
      g.strokeStyle = thc('muted', .35); g.setLineDash([3, 3]);
      for (const v of P.levels || []) { g.beginPath(); g.moveTo(0, yl(v, a, z)); g.lineTo(plotW, yl(v, a, z)); g.stroke(); }
      g.setLineDash([]);
      if (P.hist) for (let i = i0; i <= i1; i++) { const v = P.hist[i]; if (v == null) continue; g.fillStyle = v >= 0 ? 'rgba(58,211,122,.45)' : 'rgba(255,84,112,.45)'; const y0 = yl(0, a, z), y1 = yl(v, a, z); g.fillRect(Math.round(x(i) - cw / 2), Math.min(y0, y1), Math.max(1, Math.round(cw)), Math.abs(y1 - y0)); }
      for (const l of P.lines) { g.strokeStyle = thLine(l.color); g.lineWidth = 1.3; g.beginPath(); let pen = false; for (let i = i0; i <= i1; i++) { const v = l.a[i]; if (v == null) continue; pen ? g.lineTo(x(i), yl(v, a, z)) : g.moveTo(x(i), yl(v, a, z)); pen = true; } g.stroke(); }
      g.lineWidth = 1; g.restore(); g.fillStyle = CHC.axis;
      if (P.fixed) for (const v of P.levels || []) g.fillText(String(v), plotW + 8, yl(v, a, z));
      else { const dp = Math.abs(z) >= 100 ? 0 : 2; g.fillText(z.toFixed(dp), plotW + 8, top + 10); g.fillText(a.toFixed(dp), plotW + 8, bot - 8); for (const v of P.levels || []) g.fillText(String(v), plotW + 8, yl(v, a, z)); }
    }
    g.fillStyle = CHC.axis; g.textAlign = 'left'; g.fillText(P.leg(hiIdx), 8, top + 12); // its name and values at the crosshair bar
  });
  // Pine panes: their own scale, the script's name and values at the crosshair bar
  paneP.forEach((P, k) => {
    const r = P.res, top = mainH + (lowP.length + k) * paneH, h = paneH, bot = top + h;
    g.strokeStyle = thc('muted', .25); g.beginPath(); g.moveTo(0, top + 0.5); g.lineTo(W, top + 0.5); g.stroke();
    let a = Infinity, z = -Infinity;
    const see = v => { if (!isN(v) && isFinite(v)) { if (v < a) a = v; if (v > z) z = v; } };
    for (const p of r.plots) if (!p.hidden) { for (let i = i0; i <= i1; i++) see(p.vals[i - p.offset]); if (/histogram|columns|area/.test(p.style)) see(p.histbase); }
    for (const hl of r.hlines) if (!hl.hidden) see(hl.price);
    for (const s of r.shapes) if (s.loc === 'location.absolute') for (let i = i0; i <= i1; i++) see(s.m[i - s.offset]?.v);
    if (!isFinite(a)) { a = 0; z = 1; }
    if (a === z) { a -= 1; z += 1; }
    const amin = a, zmax = z, pad = (z - a) * 0.1; a -= pad; z += pad;
    const Y = v => top + 4 + (z - v) / (z - a) * (h - 8);
    g.save(); g.beginPath(); g.rect(0, top + 1, plotW, h - 1); g.clip();
    pineBg(r, top, h); pineFills(r, Y); pineHl(r, Y, top, bot);
    for (const p of r.plots) pinePlot(p, Y);
    if (r.shapes.length) chMarks(g, pineMarks(r, i0, i1, true), {i0, i1, x, y: Y, top, bot});
    g.restore();
    const dp = Math.max(Math.abs(zmax), Math.abs(amin)) >= 1000 ? 0 : Math.max(Math.abs(zmax), Math.abs(amin)) >= 10 ? 1 : 2;
    g.fillStyle = CHC.axis; g.textAlign = 'left';
    g.fillText(zmax.toFixed(dp), plotW + 8, clamp(Y(zmax), top + 8, bot - 8)); g.fillText(amin.toFixed(dp), plotW + 8, clamp(Y(amin), top + 8, bot - 8));
    let lx = 8;
    const put = (t, c) => { if (lx > plotW - 40) return; g.fillStyle = c; g.fillText(t, lx, top + 12); lx += g.measureText(t).width + 8; };
    put(P.meta.short || P.meta.title, CHC.axis);
    for (const p of r.plots) if (!p.hidden) { const v = p.vals[hiIdx - p.offset]; put(isN(v) ? '—' : chFmt(v), p.cols[hiIdx - p.offset] || CHC.axis); }
  });
  // crosshair
  const hv = CH.hover;
  let hi_ = b.length - 1;
  if (hv && hv.x < plotW && hv.y < H - TX) {
    hi_ = clamp(Math.round(idxF(hv.x)), 0, b.length - 1);
    const cx = Math.round(x(hi_)) + 0.5;
    g.strokeStyle = CHC.cross; g.setLineDash([4, 4]);
    g.beginPath(); g.moveTo(cx, 0); g.lineTo(cx, H - TX); g.moveTo(0, Math.round(hv.y) + 0.5); g.lineTo(plotW, Math.round(hv.y) + 0.5); g.stroke(); g.setLineDash([]);
    if (hv.y < mainH) tag(hv.y, fmtP(pAt(hv.y)), thc('line3'), thc('hi'));
    const d = new Date(b[hi_].t), tl = intra ? `${MONTHS[d.getMonth()]} ${d.getDate()} ${d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false})}` : `${MONTHS[d.getMonth()]} ${d.getDate()} '${String(d.getFullYear()).slice(2)}`;
    g.font = '11px Inter, system-ui, sans-serif'; const tw = g.measureText(tl).width + 14;
    g.fillStyle = thc('line3'); g.fillRect(clamp(cx - tw / 2, 0, plotW - tw), H - TX + 2, tw, TX - 4); g.fillStyle = thc('hi'); g.textAlign = 'center'; g.fillText(tl, clamp(cx, tw / 2, plotW - tw / 2), H - TX / 2);
    if (LY.sync.cross && LY.panes.length > 1) lyHover(CH, b[hi_].t);
  } else if (LY.hover?.p === CH) lyHover(null);
  else if (LY.sync.cross && LY.hover && LY.panes.includes(LY.hover.p)) { // the crosshair on another chart: a line at that time, and the legend there
    const fi = chIdxOf(LY.hover.t), k = Math.floor(fi + 1e-6);
    if (k >= 0 && k < b.length && LY.hover.t >= b[0].t) {
      hi_ = k; const cx = Math.round(x(k)) + 0.5;
      g.strokeStyle = CHC.cross; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(cx, 0); g.lineTo(cx, H - TX); g.stroke(); g.setLineDash([]);
    }
  }
  if (LY.sync.time && CH === LY.act && LY.panes.length > 1) { // the date range: the others end at the time this one ends
    const tR = chTimeAt(right);
    if (tR !== LY.rightT) { LY.rightT = tR; for (const o of LY.panes) if (o !== CH) chWith(o, () => { if (CH.bars.length) { CH.view.right = chIdxOf(tR); chRedraw(); } }); }
  }
  chLegend(hi_);
  chLineTip(hv && !hv.busy && !CH.tool && hv.x < plotW && hv.y < mainH ? hits : null, hv);
}
// The hover tip: the lines within a few pixels of the mouse, nearest first, with what each one means.
function chLineTip(hits, hv) {
  const wrap = $('#chWrap'); if (!wrap) return;
  let el = wrap.querySelector('.ch-ltip');
  const near = [];
  if (hits) {
    const G = CH.geo, fi = G.idxF(hv.x), i = Math.floor(fi), f = fi - i;
    for (const h of hits) {
      let yy;
      if (h.p != null) yy = G.y(h.p);
      else { // between bars, along the segment the line draws
        const a = h.v(i), z = h.v(i + 1), ok = v => v != null && v === v;
        yy = ok(a) && ok(z) ? G.y(a) + (G.y(z) - G.y(a)) * f : ok(a) && f < 0.5 ? G.y(a) : ok(z) && f >= 0.5 ? G.y(z) : null;
      }
      if (yy != null && isFinite(yy) && Math.abs(yy - hv.y) <= 5) near.push({h, dy: Math.abs(yy - hv.y), p: G.pAt(yy)});
    }
  }
  if (!near.length) { if (el) el.hidden = true; return; }
  if (!el) { el = document.createElement('div'); el.className = 'ch-ltip'; wrap.appendChild(el); }
  const seen = new Set(), rows = near.sort((a, z) => a.dy - z.dy).filter(r => !seen.has(r.h.t) && seen.add(r.h.t)).slice(0, 3);
  el.innerHTML = rows.map(({h, p}) => `<div><b style="color:${esc(h.c)}">${esc(h.t)}</b> <span class="muted">${esc(CH.geo.fmtP(p))}</span><p>${esc(h.d)}</p></div>`).join('');
  el.hidden = false;
  const W = wrap.clientWidth, H = wrap.clientHeight, w = el.offsetWidth, ht = el.offsetHeight;
  el.style.left = (hv.x + 16 + w > W - 80 ? Math.max(4, hv.x - 16 - w) : hv.x + 16) + 'px';
  el.style.top = (hv.y + 16 + ht > H - 28 ? Math.max(4, hv.y - 12 - ht) : hv.y + 16) + 'px';
}
// On the light theme, a pale line color (indicator colors are picked for dark charts) is darkened so it shows on white.
function thLine(c) {
  if (TH.name !== 'light' || typeof c !== 'string') return c;
  const h = c[0] === '#' && c.length === 4 ? '#' + [...c.slice(1)].map(x => x + x).join('') : c;
  const v = h[0] === '#' ? [1, 3, 5, 7].map(k => k < 7 ? parseInt(h.slice(k, k + 2), 16) : h.length > 7 ? parseInt(h.slice(7, 9), 16) / 255 : 1) : (h.match(/[d.]+/g) || []).map(Number);
  if (v.length < 3 || v.slice(0, 3).some(x => x !== x)) return c;
  const L = tagLum(v), k = L > 0.2 ? (0.2 / L) ** (1 / 2.2) : 1;
  return `rgba(${v.slice(0, 3).map(x => Math.round(x * k)).join(',')},${v[3] ?? 1})`;
}
const tagLum = v => { const L = v.slice(0, 3).map(x => { x /= 255; return x <= 0.04 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * L[0] + 0.7152 * L[1] + 0.0722 * L[2]; };
// Text for an axis tag: dark on a light color, white on a dark one (a theme can make a line color dark).
function tagFg(c) {
  const h = c[0] === '#' && c.length === 4 ? '#' + [...c.slice(1)].map(x => x + x).join('') : c;
  const v = h[0] === '#' ? [1, 3, 5].map(k => parseInt(h.slice(k, k + 2), 16)) : (h.match(/[\d.]+/g) || [255, 255, 255]).slice(0, 3).map(Number);
  return tagLum(v) > 0.22 ? '#06101f' : '#fff';
}
function chLegend(i) {
  const b = CH.bars, k = b[i], p = b[i - 1], C = CH.calc, I = CH.ind; if (!k) return;
  const chg = p ? k.c - p.c : k.c - k.o, cls = chg >= 0 ? 'up' : 'dn';
  const ind = [...C.ov.map((o, j) => o ? `<i style="color:${I.list[j].color}">${esc(o.leg(i))}</i>` : ''),
    C.st ? `<i style="color:#e879f9">${esc(C.st.leg(i))}</i>` : '',
    CHO.calc && optOn() ? `<i style="color:var(--vio-85)">${[I.opt.em && CHO.calc.straddle && `EM ±${chFmt(CHO.calc.straddle)}`, I.opt.em && CHO.calc.sd && `1σ ±${chFmt(CHO.calc.sd)}`, I.opt.walls && CHO.calc.flip && `flip ≈ ${chFmt(CHO.calc.flip)}`, CHO.exp && fmtDate(CHO.exp)].filter(Boolean).join(' · ')}</i>` : '',
    ...(C.pine || []).map(p => !p ? '' : p.err || p.res?.error ? `<i class="dn">&#9888; ${esc(p.name)}: ${esc(p.err || pineErrText(p.res.error))}</i>`
      : p.meta.overlay ? `<i><span class="muted">${esc(p.meta.short || p.meta.title)}</span> ${p.res.plots.filter(q => !q.hidden).slice(0, 8)
        .map(q => { const v = q.vals[i - q.offset]; return `<b style="color:${q.cols[i - q.offset] || 'inherit'}">${v == null || v !== v ? '—' : chFmt(v)}</b>`; }).join(' ')}</i>` : ''),
    ...(CH.geo?.cmp || []).map(q => q.a[i] == null ? '' : `<i style="color:${q.color}">${esc(q.sym)} ${chFmt(q.a[i])} ${i >= q.k ? signPct((q.a[i] / q.a[q.k] - 1) * 100, 2) : ''}</i>`),
    `<i class="muted">ATR 14 ${chNum(C.atr[i], 2)}</i>`].join('');
  const ha = I.ctype === 'ha' && C.ha?.[i], q = ha || k; // Heikin Ashi shows its own open/high/low/close
  $('#chLegend').innerHTML = `<div><span class="s">${esc(CH.sym)}</span><span class="muted">${CH.tf}${ha ? ' · Heikin Ashi' : ''}${CH.sim ? ' · simulated' : ''}</span>
    <i>O <b class="${cls}">${chFmt(q.o)}</b></i><i>H <b class="${cls}">${chFmt(q.h)}</b></i><i>L <b class="${cls}">${chFmt(q.l)}</b></i><i>C <b class="${cls}">${chFmt(q.c)}</b></i>
    <i class="${cls}">${chg >= 0 ? '+' : ''}${chg.toFixed(Math.abs(k.c) >= 1 ? 2 : 4)} (${signPct(chg / (p ? p.c : k.o) * 100, 2)})</i></div><div>${ind}</div>${CH.tool && CH === LY.act ? `<div class="ch-hint">${CH.tool === 'm' ? 'Drag to measure (Shift+drag works with any tool)' : CH.tool === 'replay' ? 'Click the bar to start the replay from' : CH.tool === 'v' ? 'Click the bar to anchor the VWAP to' : DR[CH.tool] ? `${DR[CH.tool].name}: ${DR[CH.tool].n === 1 ? 'click to place it' : `click point ${(CH.pend?.pts.length || 0) + 1} of ${DR[CH.tool].n}`}${CH.mag !== 'off' ? ' (magnet on)' : ''}` : ''} · Esc to cancel</div>` : ''}`;
}

/* chart: options overlays from the chain of the chart's underlying (CH.ind.opt): the expected move, open interest, volume
   or estimated net gamma by strike, call/put walls and the gamma flip, and the user's positions and working orders.
   Everything here is read-only. */
const CHO = {sym: null, exps: [], exp: null, chain: null, at: 0, err: null, busy: false, calc: null, acct: null, acctAt: 0, acctErr: null};
const optOn = () => { const o = CH.ind.opt; return CH === LY.act && !fxSym(CH.sym) && (o.em || o.prof !== 'off' || o.walls || o.pos); }; // on the active chart only (one chain at a time)
async function choLoad(force) {
  const I = CH.ind.opt, sym = chUnderlying();
  if (!optOn() || CHO.busy || !$('#chCv')) return;
  if (CHO.sym !== sym) Object.assign(CHO, {sym, exps: [], exp: null, chain: null, calc: null, acct: null, acctAt: 0, acctErr: null, err: null, at: 0});
  if (!force && CHO.at && Date.now() - CHO.at < 55e3) { optCalc(); chOptRender(); return chRedraw(); }
  CHO.busy = true;
  try {
    if (LIVE.on) {
      if (!CHO.exps.length) CHO.exps = (await api('/api/expirations?symbol=' + encodeURIComponent(sym))).expirations.map(parseYmd).filter(d => +d > Date.now()).slice(0, 12);
      if (!CHO.exps.length) throw new Error(`${sym} has no listed options`);
      CHO.exp = CHO.exps.find(d => ymd(d) === I.exp) || CHO.exps[0];
      CHO.chain = await loadChain(sym, CHO.exp);
    } else { // simulated: the next weekdays, priced by the model
      CHO.exps = []; for (let k = 0; CHO.exps.length < 8 && k < 14; k++) { const d = at16(addDays(new Date(), k)); if (isWeekday(d) && +d > Date.now()) CHO.exps.push(d); }
      CHO.exp = CHO.exps.find(d => ymd(d) === I.exp) || CHO.exps[0]; CHO.chain = null;
    }
    CHO.at = Date.now(); CHO.err = null;
  } catch (e) { CHO.err = e.message; CHO.at = Date.now(); }
  if (I.pos && LIVE.on && Date.now() - CHO.acctAt > 25e3) await optAccount();
  CHO.busy = false;
  if (CHO.sym !== chUnderlying() || !$('#chCv')) return;
  optCalc(); chOptRender(); chRedraw();
}
async function optAccount() {
  try {
    if (!ACCT.id) {
      ACCT.list = (await api('/api/accounts')).accounts;
      const saved = lsGet(ACCT_KEY); ACCT.id = ACCT.list.some(a => a.number === saved) ? saved : ACCT.list[0]?.number;
    }
    if (!ACCT.id) throw new Error('No Tradier account was found.');
    const qs = 'account=' + encodeURIComponent(ACCT.id), [pos, ord] = await Promise.all([api('/api/account/positions?' + qs), api('/api/account/orders?' + qs)]);
    CHO.acct = {pos: pos.positions || [], ord: ord.orders || []}; CHO.acctErr = null;
  } catch (e) { CHO.acctErr = e.message; }
  try { // Robinhood positions too, from the account chosen on the Account page
    if (await rhEnsure()) { const r = Date.now() - RHS.at < 20e3 && RHS.data ? RHS.data.pos : await rhLoad(); CHO.acct ||= {pos: [], ord: []}; CHO.acct.pos = [...CHO.acct.pos.filter(x => x.src !== 'rh'), ...r.positions]; }
  } catch (e) { CHO.acctErr = (CHO.acctErr ? CHO.acctErr + '; ' : '') + 'Robinhood: ' + e.message; }
  CHO.acctAt = Date.now();
}
function optCalc() {
  const b = CH.bars, S = b.length ? b[b.length - 1].c : null;
  if (!S || !CHO.exp) { CHO.calc = null; return; }
  NOW = new Date();
  const T = Math.max(1 / (365 * 24 * 60), (CHO.exp - Date.now()) / YEAR), c = CHO.chain, out = {S, T};
  if (c?.strikes.length) { // expected move: the at-the-money straddle's mid
    const K = c.strikes.reduce((a, k) => Math.abs(k - S) < Math.abs(a - S) ? k : a), cm = optMid(c.map.get('C' + K) || {}), pm = optMid(c.map.get('P' + K) || {});
    out.K = K; if (cm && pm) out.straddle = cm + pm; out.iv = atmIV(c, S);
  } else if (!LIVE.on) {
    const q = quote(chUnderlying()), st = strikeStep(S), K = Math.round(S / st) * st;
    out.K = K; out.iv = q.iv; out.straddle = bs('C', S, K, T, q.iv) + bs('P', S, K, T, q.iv); out.sim = true;
  }
  if (out.iv) out.sd = S * out.iv * Math.sqrt(T);
  if (c?.strikes.length) {
    // by strike: open interest, volume, and dollar gamma per 1% move (calls +, puts −, the usual dealer convention)
    const rows = new Map(), gam = o => o.gamma > 0 ? o.gamma : o.iv > 0 ? bsGreeks(o.kind, S, o.strike, T, o.iv).gamma : 0;
    for (const o of c.map.values()) {
      let r = rows.get(o.strike); if (!r) rows.set(o.strike, r = {K: o.strike, coi: 0, poi: 0, cv: 0, pv: 0, g: 0});
      const oi = o.oi || 0, dg = gam(o) * oi * 100 * S * S * 0.01;
      if (o.kind === 'C') { r.coi += oi; r.cv += o.volume || 0; r.g += dg; } else { r.poi += oi; r.pv += o.volume || 0; r.g -= dg; }
    }
    out.rows = [...rows.values()].sort((a, z) => a.K - z.K);
    const top = f => out.rows.reduce((a, r) => f(r) > f(a) ? r : a, out.rows[0]);
    if (top(r => r.coi).coi > 0) out.callWall = top(r => r.coi).K;
    if (top(r => r.poi).poi > 0) out.putWall = top(r => r.poi).K;
    const pk = top(r => r.g); if (pk.g > 0) out.peak = pk.K;
    // gamma flip: where the total, re-priced at nearby spot prices, changes sign (the crossing nearest the spot)
    const opts = [...c.map.values()].filter(o => o.oi > 0 && o.iv > 0), lo = S * 0.95, hi = S * 1.05, N = 60, flips = [];
    let prev = null;
    if (opts.length) for (let k = 0; k <= N; k++) {
      const s = lo + (hi - lo) * k / N; let tot = 0;
      for (const o of opts) tot += (o.kind === 'C' ? 1 : -1) * bsGreeks(o.kind, s, o.strike, T, o.iv).gamma * o.oi;
      if (prev && Math.sign(tot) !== Math.sign(prev.tot) && tot !== 0) flips.push(prev.s + (s - prev.s) * prev.tot / (prev.tot - tot));
      prev = {s, tot};
    }
    if (flips.length) out.flip = flips.reduce((a, f) => Math.abs(f - S) < Math.abs(a - S) ? f : a);
  }
  if (CHO.acct) { // the user's positions and working orders on this underlying (SPXW counts as SPX)
    const u = chUnderlying(), mine = r => r.underlying === u || r.symbol === u, rows = CHO.acct.pos.filter(mine);
    out.pos = rows.map(r => {
      const per = Math.abs(r.costBasis / (r.quantity * r.multiplier)) || 0;
      const rh = r.src === 'rh' ? 'RH ' : ''; // Robinhood rows
      return r.kind === 'S' ? {K: per, long: r.quantity > 0, label: `${rh}${r.quantity > 0 ? '+' : ''}${r.quantity} sh @ ${chFmt(per)}`}
        : {K: r.strike, long: r.quantity > 0, label: `${rh}${r.quantity > 0 ? '+' : ''}${r.quantity} ${fmtK(r.strike)}${r.kind} ${r.expiration.slice(5).replace('-', '/')}`};
    });
    const legs = rows.map(r => ({id: 0, kind: r.kind, side: Math.sign(r.quantity) || 1, qty: r.kind === 'S' ? Math.abs(r.quantity) / 100 : Math.abs(r.quantity), K: r.strike,
      exp: r.expiration ? parseYmd(r.expiration) : null, cost: Math.abs(r.costBasis / (r.quantity * r.multiplier)) || 0, iv: r.iv || out.iv || 0.3, custom: true}));
    if (legs.some(l => l.kind !== 'S')) { try { out.bes = analyze(legs, {price: S, iv: out.iv || 0.3}).bes.filter(x => x > S * 0.5 && x < S * 1.5); } catch { /* no breakevens */ } }
    const live = o => ['open', 'partially_filled', 'pending'].includes(o.status);
    out.ord = CHO.acct.ord.filter(live).flatMap(o => (o.legs?.length ? o.legs : [o]).filter(l => l.occ && (o.underlying === u || l.occ.root === u || l.occ.root === u + 'W'))
      .map(l => ({K: l.occ.strike, label: `Order ${/buy/.test(l.side) ? '+' : '−'}${l.quantity} ${fmtK(l.occ.strike)}${l.occ.kind}${o.price ? ` @ ${o.price.toFixed(2)}` : ''}`})));
  }
  CHO.calc = out;
}
// Draws the overlays (inside the price pane) and returns the axis tags they want.
function chOptDraw(g, o) {
  const C = CHO.calc, I = CH.ind.opt, tags = [];
  if (!C || !optOn() || !CH.bars.length) return tags;
  const S = CH.bars[CH.bars.length - 1].c;
  const hl = (p, col, dash, lab, w = 1, tip) => {
    if (p == null || !isFinite(p)) return;
    const yy = Math.round(o.y(p)) + 0.5; if (yy < 0 || yy > o.mainH) return;
    g.strokeStyle = col; g.lineWidth = w; g.setLineDash(dash); g.beginPath(); g.moveTo(0, yy); g.lineTo(o.plotW, yy); g.stroke(); g.setLineDash([]); g.lineWidth = 1;
    if (lab) { g.fillStyle = col; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(lab, 6, yy - 8); }
    tags.push({p, c: col});
    if (tip && o.hits) o.hits.push({p, c: col, t: tip[0], d: tip[1]});
  };
  const ex = CHO.exp ? fmtDate(CHO.exp) : 'the expiration', u = chUnderlying();
  const tEM = ['Expected move (straddle)', `Last price ± the at-the-money straddle (call + put mid) for ${ex}: the move the options market is pricing by then. Price usually finishes inside it.`];
  const tSD = ['1σ move', `One standard deviation by ${ex}, from at-the-money implied volatility. If that IV is right, price closes inside ±1σ about 68% of the time.`];
  if (I.prof !== 'off' && C.rows?.length) { // bars by strike, growing left from the price axis
    const vis = C.rows.filter(r => { const yy = o.y(r.K); return yy > -10 && yy < o.mainH + 10; });
    const val = r => I.prof === 'oi' ? [r.coi, r.poi] : I.prof === 'vol' ? [r.cv, r.pv] : [r.g];
    const mx = Math.max(1e-9, ...vis.map(r => Math.max(...val(r).map(Math.abs)))), L = o.plotW * 0.22;
    const step = vis.length > 1 ? Math.abs(o.y(vis[1].K) - o.y(vis[0].K)) : 10, h = clamp(step - 1, 2, 14);
    for (const r of vis) {
      const yy = o.y(r.K), v = val(r);
      if (v.length === 2) {
        g.fillStyle = 'rgba(58,211,122,.55)'; g.fillRect(o.plotW - v[0] / mx * L, yy - h / 2, v[0] / mx * L, h / 2);
        g.fillStyle = 'rgba(255,84,112,.55)'; g.fillRect(o.plotW - v[1] / mx * L, yy, v[1] / mx * L, h / 2);
      } else { const w = Math.abs(v[0]) / mx * L; g.fillStyle = v[0] >= 0 ? 'rgba(58,211,122,.55)' : 'rgba(255,84,112,.55)'; g.fillRect(o.plotW - w, yy - h / 2, w, h); }
    }
  }
  if (I.em) {
    if (C.straddle) {
      const a = o.y(S + C.straddle), z = o.y(S - C.straddle);
      g.fillStyle = 'rgba(167,139,250,.07)'; g.fillRect(0, Math.min(a, z), o.plotW, Math.abs(z - a));
      hl(S + C.straddle, '#a78bfa', [6, 4], `+${chFmt(C.straddle)} expected move (straddle)`, 1, tEM); hl(S - C.straddle, '#a78bfa', [6, 4], `−${chFmt(C.straddle)}`, 1, tEM);
    }
    if (C.sd) { hl(S + C.sd, 'rgba(196,181,253,.75)', [2, 3], `+1σ ${chFmt(C.sd)}`, 1, tSD); hl(S - C.sd, 'rgba(196,181,253,.75)', [2, 3], '−1σ', 1, tSD); }
  }
  if (I.walls) {
    hl(C.callWall, '#22c55e', [8, 4], C.callWall && `Call wall ${fmtK(C.callWall)}`, 1.4, ['Call wall', `The strike with the most call open interest for ${ex}. Price often stalls below it.`]);
    hl(C.putWall, '#f43f5e', [8, 4], C.putWall && `Put wall ${fmtK(C.putWall)}`, 1.4, ['Put wall', `The strike with the most put open interest for ${ex}. Price often holds above it.`]);
    hl(C.flip, '#fbbf24', [3, 3], C.flip && `Gamma flip ≈ ${chFmt(C.flip)} (estimate)`, 1.4, ['Gamma flip (estimate)', `Where net gamma for ${ex} changes sign, assuming dealers hold the calls long and the puts short. Above it moves tend to be damped; below it they tend to run. Worked out from open interest, not from dealer data.`]);
  }
  if (I.pos) {
    for (const p of C.pos || []) hl(p.K, p.long ? '#38bdf8' : '#f472b6', [], p.label, 1.3, [`Your position: ${p.label}`, `${/^RH /.test(p.label) ? 'Robinhood' : 'Tradier'}, ${p.long ? 'long' : 'short'}. ${/ sh @/.test(p.label) ? 'The line is at your average cost.' : 'The line is at the strike.'}`]);
    for (const x of C.bes || []) hl(x, thc('text'), [1, 3], `Breakeven ${chFmt(x)}`, 1, ['Breakeven', `Where your ${u} positions together break even at expiration, from what you paid.`]);
    for (const q of C.ord || []) hl(q.K, '#fbbf24', [4, 4], q.label, 1, [q.label, 'A working order leg, drawn at its strike. It hasn\'t filled yet.']);
  }
  return tags;
}
function chOptRender() {
  const el = $('#chOpt'); if (!el) return;
  const I = CH.ind.opt, C = CHO.calc, live = LIVE.on, u = chUnderlying();
  const chk = (k, l, dis) => `<label class="chk ci-opt"><input type="checkbox" data-opt="${k}"${I[k] ? ' checked' : ''}${dis ? ' disabled' : ''}> ${l}</label>`;
  const today = ymd(new Date()), n = v => v == null ? '—' : chFmt(v), lines = [];
  if (CHO.err) lines.push(`<span class="dn">${esc(CHO.err)}</span>`);
  if (C && optOn()) {
    if (C.straddle) lines.push(`ATM ${fmtK(C.K)} straddle ${money(C.straddle, 2)}: expected move ±${n(C.straddle)} (${(C.straddle / C.S * 100).toFixed(2)}%)${C.sim ? ' · simulated' : ''}`);
    if (C.sd) lines.push(`1σ ±${n(C.sd)} at ${(C.iv * 100).toFixed(1)}% IV`);
    if (C.rows) lines.push(`Call wall ${C.callWall ? fmtK(C.callWall) : '—'} · Put wall ${C.putWall ? fmtK(C.putWall) : '—'} · Peak gamma ${C.peak ? fmtK(C.peak) : '—'} · Flip ≈ ${n(C.flip)}`);
    if (I.pos) lines.push(CHO.acctErr ? `<span class="dn">Positions: ${esc(CHO.acctErr)}</span>` : CHO.acct ? `${(C.pos || []).length} position${(C.pos || []).length === 1 ? '' : 's'} and ${(C.ord || []).length} working order leg${(C.ord || []).length === 1 ? '' : 's'} on ${esc(u)}` : 'Loading positions…');
  }
  const desk = C && (C.peak || C.flip || C.sd);
  el.innerHTML = `<div class="ci-h">Options on ${esc(u)}</div>
    ${CHO.exps.length ? `<label class="ci-p ci-optexp"><span>Expiration</span><select data-opt="exp">${CHO.exps.map(d => `<option value="${ymd(d)}"${CHO.exp && ymd(d) === ymd(CHO.exp) ? ' selected' : ''}>${fmtDate(d)}${ymd(d) === today ? ' (today)' : ''}</option>`).join('')}</select></label>` : ''}
    ${chk('em', 'Expected move: the ATM straddle, and ±1σ from implied volatility')}
    <div class="ci-h">By strike, beside the price axis</div>
    <div class="seg">${[['off', 'Off'], ['oi', 'Open interest'], ['vol', 'Volume'], ['gex', 'Net gamma']].map(([k, l]) => `<button data-optprof="${k}" class="${I.prof === k ? 'on' : ''}"${!live && k !== 'off' ? ' disabled' : ''}>${l}</button>`).join('')}</div>
    ${chk('walls', 'Call and put walls (most open interest) and the gamma flip', !live)}
    ${chk('pos', 'My positions, their breakevens, and working orders (read-only)', !live)}
    ${lines.length ? `<div class="ci-optsum">${lines.map(l => `<div>${l}</div>`).join('')}</div>` : ''}
    ${desk ? `<button class="btn xs" data-act="opt-desk" title="Sets today's No Heroics desk inputs for ${esc(CH.sym)}">Fill the No Heroics desk: ${[C.peak && `magnet ${fmtK(C.peak)}`, C.flip && `flip ${fmtK(Math.round(C.flip / 5) * 5)}`, C.sd && `1σ ${(Math.round(C.sd * 2) / 2).toFixed(1)}`].filter(Boolean).join(', ')}</button>` : ''}
    <p class="muted ci-note">${live ? `From Tradier's chain for the chosen expiration, refreshed every minute. Open interest is as of the last close. Net gamma is gamma × open interest × 100 × spot² × 1% per strike, with calls counted positive and puts negative: a common assumption about dealer positioning, not known positioning, so walls, the flip and the peak are estimates.` : 'Without Tradier, only the expected move is shown, priced by the simulated model. Open interest, gamma and positions need Tradier.'}</p>`;
}
function optDesk() {
  const C = CHO.calc; if (!C) return;
  const D = deskGet(), d = {date: D.date, regime: D.regime, magnet: D.magnet, em: D.em, flip: D.flip};
  if (C.peak) d.magnet = C.peak;
  if (C.flip) d.flip = Math.round(C.flip / 5) * 5;
  if (C.sd) d.em = Math.round(C.sd * 2) / 2;
  CH.desk[CH.sym] = d; chSave(); chStratRender(); chCalc(); chRedraw(); closeMenus();
  toast(`No Heroics desk for ${CH.sym} today: magnet ${d.magnet || 'off'}, flip ${d.flip || 'off'}, 1σ EM ${d.em || 'off'}`, 4500);
}
function chOptChange(e) {
  const el = e.target, I = CH.ind.opt, k = el.dataset.opt; if (!k) return;
  if (k === 'exp') { I.exp = el.value; chSave(); return choLoad(true); }
  I[k] = el.checked; chSave();
  if (optOn()) choLoad(k === 'pos'); else { chOptRender(); chRedraw(); }
}

/* chart watchlist: a column beside the chart with named lists of symbols, their last price and change (moving with
   streamed prices, and polled every 20 to 60 seconds), and details for the selected symbol. Clicking a row charts it.
   Lists are kept on the StrikeLab server (data/watchlists.json); without a server (the demo site) in this browser. */
const WL_KEY = 'strikelab.watchlists', WL_UI = 'strikelab.watchlist.ui';
const WL_DEF = () => [{name: 'Watchlist', syms: ['SPX', 'SPY', 'QQQ', 'IWM', 'VIX', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN']}];
const WL = {lists: WL_DEF(), cur: 0, ready: false, local: false, err: null, q: new Map(), at: 0, busy: false, drag: null,
  ...(() => { let o = {}; try { o = JSON.parse(lsGet(WL_UI) || '{}') || {}; } catch { /* bad saved value */ } return {open: o.open === true, sort: ['manual', 'sym', 'pct'].includes(o.sort) ? o.sort : 'manual'}; })()};
const wlList = () => WL.lists[WL.cur] || WL.lists[0];
const wlSyms = () => wlList()?.syms || [];
const wlUi = () => lsSet(WL_UI, JSON.stringify({open: WL.open, sort: WL.sort}));
async function wlLoad() {
  try {
    const r = await api('/api/watchlists');
    if (r.lists) { WL.lists = r.lists; WL.cur = clamp(r.cur || 0, 0, r.lists.length - 1); }
    WL.local = false;
  } catch {
    WL.local = true; // no server: this browser's copy
    try { const j = JSON.parse(lsGet(WL_KEY) || 'null'); if (Array.isArray(j?.lists) && j.lists.length) { WL.lists = j.lists; WL.cur = clamp(j.cur || 0, 0, j.lists.length - 1); } } catch { /* bad saved value */ }
  }
  WL.ready = true;
}
let wlSaveT = 0;
function wlSave() { // the whole set, a moment after the last change
  clearTimeout(wlSaveT);
  wlSaveT = setTimeout(async () => {
    const body = {lists: WL.lists, cur: WL.cur};
    if (WL.local) return lsSet(WL_KEY, JSON.stringify(body));
    try { const r = await api('/api/watchlists/save', body); WL.err = null; WL.lists = r.lists; WL.cur = r.cur; }
    catch (e) { WL.err = e.message; toast(`Couldn't save the watchlist: ${e.message}`, 4000); }
    wlRender();
  }, 400);
}
// One shape for every quote: {sym, name, last, prev, chg, pct, vol, open, high, low, avgVol, high52, low52}.
function wlNorm(q) {
  const o = mkNorm(q); if (!o) return null;
  return {...o, open: q.open, high: q.high, low: q.low, avgVol: q.avgVolume, high52: q.high52, low52: q.low52};
}
function wlSim(sym) { // simulated: the Markets page's quote, with a made-up day and year range around it
  const o = mkSimQuote(sym), r = mulberry(hashStr(sym + 'range'));
  const lo = Math.min(o.last, o.prev) * (1 - 0.004 - r() * 0.008), hi = Math.max(o.last, o.prev) * (1 + 0.004 + r() * 0.008);
  return {...o, open: o.prev * (1 + (r() - 0.5) * 0.006), high: hi, low: lo, avgVol: o.vol ? o.vol * (0.7 + r() * 0.6) : 0, high52: hi * (1.05 + r() * 0.3), low52: lo * (0.6 + r() * 0.3)};
}
async function wlQuotes() {
  const syms = wlSyms(); if (!syms.length || WL.busy) return wlRender();
  const net = LIVE.on ? syms : syms.filter(fxSym); // without Tradier, MetaTrader symbols are still real
  for (const s of syms) if (!net.includes(s)) WL.q.set(s, wlSim(s));
  if (!net.length) { WL.at = Date.now(); return wlRender(); }
  WL.busy = true;
  const parts = []; for (let i = 0; i < net.length; i += 20) parts.push(net.slice(i, i + 20));
  const res = await Promise.allSettled(parts.map(p => api('/api/quotes?symbols=' + p.map(encodeURIComponent).join(','))));
  for (const r of res) if (r.status === 'fulfilled') {
    for (const q of r.value.quotes) { const o = wlNorm(q); if (o) WL.q.set(o.sym, o); }
    for (const u of r.value.unmatched || []) WL.q.set(u, {sym: u, gone: true});
  }
  WL.busy = false; WL.at = Date.now(); wlRender();
}
// The price to show: a fresh streamed price if there is one, else the last quote.
function wlPx(sym) {
  const q = WL.q.get(sym), tk = STREAM.ticks.get(sym), p = tk && tickPx(tk);
  if (!p || !q || q.gone) return q;
  const prev = q.prev ?? null;
  return {...q, last: p, chg: prev != null ? p - prev : q.chg, pct: prev ? (p / prev - 1) * 100 : q.pct, high: q.high != null ? Math.max(q.high, p) : q.high, low: q.low != null ? Math.min(q.low, p) : q.low};
}
const wlTick = throttled(() => { if (WL.open) wlRows(); }, 500);
function wlRowsHtml() {
  let syms = wlSyms().slice();
  if (WL.sort === 'sym') syms.sort();
  else if (WL.sort === 'pct') syms.sort((a, z) => (wlPx(z)?.pct ?? -1e9) - (wlPx(a)?.pct ?? -1e9));
  const alerted = new Set(AL.list.filter(a => a.on).map(a => a.sym));
  return syms.map(s => {
    const q = wlPx(s), cls = q?.chg > 0 ? 'up' : q?.chg < 0 ? 'dn' : '', dp = fxDigits(s) ?? (q?.last != null && Math.abs(q.last) < 10 ? 3 : 2);
    return `<div class="wl-row${s === CH.sym ? ' cur' : ''}${q?.gone ? ' gone' : ''}" data-wl="${esc(s)}"${WL.sort === 'manual' ? ' draggable="true"' : ''} title="${esc(q?.gone ? `${s}: no quote from ${fxSym(s) ? 'MetaTrader' : 'Tradier'}` : q?.name || s)}">
      <b>${esc(s)}${alerted.has(s) ? '<i title="Has an alert">&#128276;</i>' : ''}</b><span>${q?.last != null ? q.last.toFixed(dp) : '—'}</span>
      <span class="${cls}">${q?.chg != null ? (q.chg > 0 ? '+' : '') + q.chg.toFixed(dp) : ''}</span><span class="${cls}">${q?.pct != null ? signPct(q.pct, 2) : ''}</span>
      <button class="ci-x" data-wldel title="Remove ${esc(s)}">&times;</button></div>`;
  }).join('') || '<p class="muted wl-empty">No symbols yet. Add one above.</p>';
}
// A range bar: where v sits between lo and hi.
const wlBar = (lo, hi, v, l1, l2) => lo == null || hi == null || !(hi > lo) || v == null ? '' : `<div class="wl-bar"><small>${l1}</small><div><i style="left:${clamp((v - lo) / (hi - lo) * 100, 0, 100).toFixed(1)}%"></i></div><small>${l2}</small></div>`;
function wlDetailHtml() {
  const s = CH.sym, q = wlSyms().includes(s) ? wlPx(s) : null;
  if (!q || q.gone) return `<div class="wl-det"><b>${esc(s)}</b><p class="muted">${wlSyms().includes(s) ? 'No quote yet.' : 'Not on this list.'} <button class="btn xs" data-wladd-cur${wlSyms().includes(s) ? ' hidden' : ''}>+ Add ${esc(s)}</button></p></div>`;
  const cls = q.chg > 0 ? 'up' : q.chg < 0 ? 'dn' : '', f = v => v == null ? '—' : chFmt(v), rv = q.avgVol > 0 && q.vol ? q.vol / q.avgVol : null;
  return `<div class="wl-det"><div class="wl-dh"><b>${esc(s)}</b><span class="muted">${esc(q.name && q.name !== s ? q.name : '')}</span></div>
    <div class="wl-px"><b>${f(q.last)}</b> <span class="${cls}">${q.chg != null ? (q.chg > 0 ? '+' : '') + q.chg.toFixed(fxDigits(s) ?? 2) : ''} (${q.pct != null ? signPct(q.pct, 2) : '—'})</span></div>
    ${wlBar(q.low, q.high, q.last, `L ${f(q.low)}`, `H ${f(q.high)}`)}
    <div class="wl-kv"><span>Open</span><b>${f(q.open)}</b><span>Prev close</span><b>${f(q.prev)}</b>
      <span>Volume</span><b>${q.vol ? compact(q.vol) : '—'}</b><span>vs average</span><b class="${rv > 1.5 ? 'up' : ''}">${rv ? rv.toFixed(2) + '×' : '—'}</b></div>
    ${wlBar(q.low52, q.high52, q.last, `52w L ${f(q.low52)}`, `H ${f(q.high52)}`)}
    <div class="wl-links"><a class="btn xs" href="#/build/long-call/${encodeURIComponent(s)}">Options builder &rsaquo;</a><a class="btn xs" href="#/optimize/${encodeURIComponent(s)}">Optimize &rsaquo;</a>${CH.sim || !LIVE.on ? '<small class="muted">Simulated</small>' : ''}</div></div>`;
}
function wlRows() { const el = $('#wlRows'); if (el) el.innerHTML = wlRowsHtml(); const d = $('#wlDet'); if (d) d.innerHTML = wlDetailHtml(); }
function wlRender() {
  const el = $('#chWl'); if (!el) return;
  el.hidden = !WL.open; $('#chWlBtn')?.classList.toggle('on', WL.open);
  if (!WL.open) return;
  const L = wlList();
  el.innerHTML = `<div class="wl-h"><select id="wlList" aria-label="Watchlist">${WL.lists.map((l, k) => `<option value="${k}"${k === WL.cur ? ' selected' : ''}>${esc(l.name)} (${l.syms.length})</option>`).join('')}</select>
      <div class="dd" id="wlMenuDd"><button class="ci-x" data-act="dd" title="List options">&#8943;</button><div class="dd-panel wl-menu">
        <button data-wlact="new">New list…</button><button data-wlact="rename">Rename “${esc(L.name)}”…</button><button data-wlact="sort-sym">Sort by symbol, A–Z (keeps it)</button>
        <button data-wlact="delete"${WL.lists.length > 1 ? '' : ' disabled'}>Delete “${esc(L.name)}”</button></div></div>
      <button class="ci-x" data-wl-toggle title="Hide the watchlist">&times;</button></div>
    <div class="wl-add">${sbHtml('wlAdd', '', 'placeholder="Add symbol" aria-label="Add a symbol"', 'r')}<button class="btn xs" data-wlact="add">Add</button>
      <select id="wlSort" aria-label="Order" title="Order"><option value="manual"${WL.sort === 'manual' ? ' selected' : ''}>My order</option><option value="sym"${WL.sort === 'sym' ? ' selected' : ''}>Symbol</option><option value="pct"${WL.sort === 'pct' ? ' selected' : ''}>% change</option></select></div>
    <div class="wl-cols"><span>Symbol</span><span>Last</span><span>Chg</span><span>Chg%</span><span></span></div>
    <div class="wl-rows" id="wlRows">${wlRowsHtml()}</div>
    <div id="wlDet">${wlDetailHtml()}</div>
    <small class="muted wl-foot">${WL.local ? 'Kept in this browser' : 'Saved on your StrikeLab server'}${WL.sort === 'manual' ? ' · drag to reorder' : ''} · ↑↓ to move through the list</small>`;
}
async function wlToggle(on = !WL.open) {
  WL.open = on; wlUi(); wlRender(); chRedraw();
  if (on) { if (!WL.ready) { await wlLoad(); wlRender(); } wlQuotes(); }
  streamWant(chStreamSyms(), eventsAccount(), chOnQuotes);
}
function wlAdd(v) {
  const L = wlList(), syms = String(v || '').toUpperCase().split(/[\s,]+/).filter(Boolean), bad = syms.filter(s => !CMP_SYM.test(s)), ok = syms.filter(s => CMP_SYM.test(s) && !L.syms.includes(s));
  if (bad.length) toast(`Not a symbol: ${bad.slice(0, 3).join(', ')}`);
  if (!ok.length) return;
  if (L.syms.length + ok.length > 100) return toast('A list holds up to 100 symbols.');
  L.syms.push(...ok); wlSave(); wlRender(); wlQuotes(); $('#wlAdd')?.focus();
  streamWant(chStreamSyms(), eventsAccount(), chOnQuotes);
}
function wlClick(t) {
  if (t.closest('[data-wl-toggle]')) { wlToggle(); return true; }
  const el = t.closest('#chWl'); if (!el) return false;
  const L = wlList(), a = t.closest('[data-wlact]')?.dataset.wlact;
  const del = t.closest('[data-wldel]');
  if (del) { const s = del.closest('[data-wl]').dataset.wl; L.syms = L.syms.filter(x => x !== s); wlSave(); wlRender(); return true; }
  if (t.closest('[data-wladd-cur]')) { wlAdd(CH.sym); return true; }
  if (a === 'add') { wlAdd($('#wlAdd').value); return true; }
  if (a) closeMenus();
  if (a === 'new') {
    const name = prompt('Name the new list'); if (!name?.trim()) return true;
    if (WL.lists.length >= 20) { toast('Up to 20 lists.'); return true; }
    WL.lists.push({name: name.trim().slice(0, 40), syms: []}); WL.cur = WL.lists.length - 1;
  } else if (a === 'rename') { const name = prompt('Rename the list', L.name); if (!name?.trim()) return true; L.name = name.trim().slice(0, 40); }
  else if (a === 'sort-sym') L.syms.sort();
  else if (a === 'delete') { if (WL.lists.length < 2 || !confirm(`Delete the list “${L.name}” (${L.syms.length} symbols)?`)) return true; WL.lists.splice(WL.cur, 1); WL.cur = 0; }
  if (a) { wlSave(); wlRender(); wlQuotes(); streamWant(chStreamSyms(), eventsAccount(), chOnQuotes); return true; }
  const row = t.closest('[data-wl]');
  if (row && row.dataset.wl !== CH.sym) { chSetSym(row.dataset.wl); $('#chSym').value = CH.sym; wlRows(); }
  return true;
}
// ↑/↓ on the chart moves to the previous or next symbol in the list's current order.
function wlStep(d) {
  const order = [...$$('#wlRows [data-wl]')].map(r => r.dataset.wl); if (!order.length) return false;
  const i = order.indexOf(CH.sym), s = order[i < 0 ? 0 : (i + d + order.length) % order.length];
  chSetSym(s); $('#chSym').value = CH.sym; wlRows();
  $(`#wlRows [data-wl="${CSS.escape(s)}"]`)?.scrollIntoView({block: 'nearest'});
  return true;
}
function wlWire() {
  const el = $('#chWl');
  el.addEventListener('change', e => {
    if (e.target.id === 'wlList') { WL.cur = +e.target.value; wlSave(); wlRender(); wlQuotes(); streamWant(chStreamSyms(), eventsAccount(), chOnQuotes); }
    if (e.target.id === 'wlSort') { WL.sort = e.target.value; wlUi(); wlRender(); }
  });
  // drag to reorder (in "My order")
  el.addEventListener('dragstart', e => { const r = e.target.closest?.('[data-wl]'); if (!r) return; WL.drag = r.dataset.wl; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', WL.drag); r.classList.add('drag'); });
  el.addEventListener('dragover', e => { if (!WL.drag) return; const r = e.target.closest('[data-wl]'); if (!r) return; e.preventDefault(); $$('#wlRows .over').forEach(x => x.classList.remove('over')); r.classList.add('over'); });
  el.addEventListener('drop', e => {
    const r = e.target.closest('[data-wl]'), from = WL.drag; WL.drag = null; if (!r || !from) return; e.preventDefault();
    const L = wlList(), to = r.dataset.wl; if (to === from) return wlRows();
    L.syms.splice(L.syms.indexOf(from), 1); L.syms.splice(L.syms.indexOf(to), 0, from); wlSave(); wlRows();
  });
  el.addEventListener('dragend', () => { WL.drag = null; $$('#wlRows .drag, #wlRows .over').forEach(x => x.classList.remove('drag', 'over')); });
}

/* chart copilot: a chat panel that asks Claude (through the StrikeLab server, which holds the API key) about the chart.
   Each question carries a JSON snapshot of the chart (cpContext). CP.msgs is the conversation as the API sees it,
   append-only: assistant turns are kept block for block, because their thinking blocks must go back unchanged.
   Read-only: a suggested trade becomes an "Open in builder" button, nothing more. */
const CP_KEY = 'strikelab.copilot';
// pos: send my positions; model and effort: the panel's choice (empty means the server's default). Saved in this browser.
const CP = {open: false, msgs: [], view: [], busy: false, ac: null, status: null, think: false,
  ...(() => { let o = {}; try { o = JSON.parse(lsGet(CP_KEY) || '{}') || {}; } catch { /* bad saved value */ }
    return {pos: o.pos === true, sd: o.sd === true, model: typeof o.model === 'string' ? o.model : '', effort: typeof o.effort === 'string' ? o.effort : ''}; })()};
const cpSave = () => lsSet(CP_KEY, JSON.stringify({pos: CP.pos, sd: CP.sd, model: CP.model, effort: CP.effort}));
// The model and effort to use: the saved choice while the server still offers it, else the server's default.
const cpModel = () => CP.status?.models?.some(m => m.id === CP.model) ? CP.model : CP.status?.model;
const cpEffort = () => CP.status?.efforts?.includes(CP.effort) ? CP.effort : CP.status?.effort;
const CP_QUICK = [['What’s the setup here?', 'What is the setup on this chart right now? Trend, momentum, the key levels above and below, and what would change your read.'],
  ['Key levels', 'List the key price levels on this chart (with where each comes from) and how price has reacted to them today.'],
  ['Explain the indicators', 'Explain what each indicator and lower pane on this chart is saying right now, and where they agree or disagree.'],
  ['Suggest a trade', 'Based on this chart, suggest one defined-risk options trade that fits, with strikes, expiration, why, and what invalidates it.']];
// shown while the straddle history box is ticked
const CP_SD_Q = ['Straddle desk review', 'Using the 0DTE straddle desk history: which entry time and structure (zone condor or iron fly) has done best at the honest 12:30 market exit, and how consistent is it day to day? How does this month\'s straddle compare with the backtest at each entry time? Given today\'s latest snapshot, what does the history say to watch for into the 12:00 entry and the 12:30 exit? Say plainly where the sample is too small to conclude anything.'];
function cpContext() {
  const b = CH.bars, C = CH.calc, I = CH.ind, n = b.length, last = n - 1;
  const r2 = v => v == null || v !== v || !isFinite(v) ? null : +(+v).toFixed(fxDigits(CH.sym) ?? (Math.abs(v) >= 100 ? 2 : 4)), et = x => { const e = x.e.fx ? etInfo(x.t) : x.e; return `${e.date} ${hm(e.min)}`; }, now = etInfo(Date.now());
  const out = {now_et: `${now.date} ${hm(now.min)} ${now.wd}`, symbol: CH.sym, underlying: chUnderlying(), timeframe: CH.tf, chart_type: I.ctype, scale: I.scale, extended_hours: I.ext};
  if (CH.sim) out.simulated = true;
  if (!n) return {...out, note: 'No bars are loaded.'};
  if (CH.replay) out.replay = {as_of: et(b[last]), note: 'Bar replay: the last bar is now.'};
  const x = b[last];
  out.last_bar = {time: et(x), o: r2(x.o), h: r2(x.h), l: r2(x.l), c: r2(x.c), v: x.v || 0};
  out.bars = {columns: 'time_et,o,h,l,c,v', rows: b.slice(-80).map(k => [et(k), r2(k.o), r2(k.h), r2(k.l), r2(k.c), k.v || 0])};
  if (chIntraday()) {
    const day = b.filter(k => k.e.date === x.e.date && (k.e.fx || (k.e.min >= 570 && k.e.min < 960))), pd = C.sess?.[last];
    if (day.length) out.session = {open: r2(day[0].o), high: r2(Math.max(...day.map(k => k.h))), low: r2(Math.min(...day.map(k => k.l))), bars: day.length};
    if (pd) out.prior_session = {high: r2(pd.h), low: r2(pd.l), close: r2(pd.c)};
  }
  out.indicators = (C.ov || []).map(o => o?.leg ? o.leg(last) : null).filter(Boolean);
  out.lower_panes = (C.low || []).filter(Boolean).map(P => P.leg(last));
  out.atr14 = r2(C.atr?.[last]);
  const cmp = (CH.geo?.cmp || []).filter(q => q.a[last] != null);
  if (cmp.length) out.compared = cmp.map(q => ({symbol: q.sym, last: r2(q.a[last]), pct_from_left_edge: r2((q.a[last] / q.a[q.k] - 1) * 100), chart_pct_from_left_edge: r2((x.c / b[q.k].c - 1) * 100)}));
  const dr = chDraws();
  if (dr.length) out.drawings = dr.slice(0, 40).map(d => {
    const vp = (d.type === 'fvp' || d.type === 'avp') && drVpRange(d);
    if (vp) return {type: DR[d.type].name, from: et(b[vp.a]), to: et(b[vp.b]), poc: r2(vp.P.pocPx), value_area: [r2(vp.P.val), r2(vp.P.vah)], counts: vp.P.vol ? 'volume' : 'bars (no volume)'};
    return {type: DR[d.type]?.name || d.type, prices: d.pts.map(p => r2(p.p)).filter(v => v != null), ...(d.txt ? {text: d.txt.slice(0, 200)} : {})};
  });
  const al = AL.list.filter(a => a.sym === CH.sym && a.on);
  if (al.length) out.alerts = al.map(a => { let lv = a.level; try { if (a.did) lv = alLevel(a); } catch { lv = null; } return {level: r2(lv), crossing: a.dir, on_drawing: !!a.did}; });
  if (C.st) {
    const desk = $('#chDesk');
    const T = CH_STRAT[CH.ind.strat.id], rec = C.st.boxes?.slice(-8).map(d => ({side: d.type, entry: r2(d.pts[0].p), stop: r2(d.pts[1].p), [d.tname === 'Target' ? 'target' : 'reference']: r2(d.pts[2].p), result: d.res}));
    out.strategy = {name: T.name, ...(T.desk === false ? {} : {desk_inputs: deskGet()}), state_now: C.st.leg(last), ...(rec?.length ? {recent_trades: rec} : {}), ...(desk && !desk.hidden ? {desk_panel: desk.innerText.replace(/\n{2,}/g, '\n').slice(0, 2000)} : {})};
  }
  const pine = (C.pine || []).filter(Boolean);
  if (pine.length) out.pine_scripts = pine.map(p => p.err || p.res?.error ? {name: p.name, error: p.err || pineErrText(p.res.error)} : {name: p.meta.title, overlay: !!p.meta.overlay,
    values: Object.fromEntries(p.res.plots.filter(q => !q.hidden).slice(0, 12).map((q, k) => [q.title || `plot ${k + 1}`, r2(q.vals[last - q.offset])])),
    ...(p.res.strategy ? {strategy_tester: (({m, open}) => ({net: r2(m.net), net_pct: r2(m.netPct), trades: m.trades, win_pct: r2(m.winPct), profit_factor: r2(m.pf), max_drawdown: r2(m.dd), open_trades: open.length}))(p.res.strategy)} : {})});
  const oc = CHO.calc;
  if (oc && optOn()) {
    const near = (oc.rows || []).slice().sort((a, z) => Math.abs(a.K - oc.S) - Math.abs(z.K - oc.S)).slice(0, 16).sort((a, z) => a.K - z.K);
    out.options = {expiration: CHO.exp ? ymd(CHO.exp) : null, spot: r2(oc.S), atm_strike: oc.K, atm_iv: r2(oc.iv), straddle_expected_move: r2(oc.straddle), one_sigma_move: r2(oc.sd),
      call_wall: oc.callWall, put_wall: oc.putWall, peak_gamma_strike: oc.peak, gamma_flip_estimate: r2(oc.flip), ...(oc.sim ? {simulated: true} : {}),
      ...(near.length ? {strikes_near_spot: {columns: 'strike,call_oi,put_oi,call_volume,put_volume,net_dollar_gamma_per_1pct', rows: near.map(r => [r.K, r.coi, r.poi, r.cv, r.pv, Math.round(r.g)])}} : {})};
  }
  if (CP.pos) {
    const pos = CHO.acct?.pos;
    out.positions = !pos ? (!LIVE.on ? 'No account connected.' : CHO.acctErr ? `Could not load positions: ${CHO.acctErr}` : 'Not loaded.') : pos.slice(0, 40).map(r => ({symbol: r.symbol, underlying: r.underlying, quantity: r.quantity,
      cost_basis: r2(r.costBasis), ...(r.strike ? {strike: r.strike, type: r.kind === 'C' ? 'call' : r.kind === 'P' ? 'put' : r.kind, expiration: r.expiration} : {})}));
  }
  if (CP.sd) out.straddle_desk = CP.sdData || 'The straddle desk history could not be loaded.';
  return out;
}
// A little Markdown: paragraphs, bullets, **bold**, `code` and code blocks. The suggested-trade block becomes a card.
function cpMd(src, live) {
  let s = src;
  if (live) s = s.replace(/```strikelab-trade[\s\S]*$/, '\n_Preparing a trade for the builder…_'); // still arriving
  s = s.replace(/```strikelab-trade[\s\S]*?```/g, '');
  const blocks = [];
  s = s.replace(/```[^\n]*\n([\s\S]*?)(```|$)/g, (m, code) => `\u0000${blocks.push(code) - 1}\u0000`);
  const inline = t => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^\w*])_([^_]+)_(?!\w)/g, '$1<i>$2</i>');
  return s.split(/\n{2,}/).map(p => {
    p = p.trim(); if (!p) return '';
    const cb = /^\u0000(\d+)\u0000$/.exec(p); if (cb) return `<pre>${esc(blocks[+cb[1]].replace(/\n$/, ''))}</pre>`;
    const lines = p.split('\n');
    if (lines.every(l => /^\s*([-*•]|\d+[.)])\s+/.test(l))) return `<ul>${lines.map(l => `<li>${inline(l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''))}</li>`).join('')}</ul>`;
    if (/^#{1,4}\s/.test(lines[0])) return `<p><b>${inline(lines[0].replace(/^#+\s*/, ''))}</b>${lines.length > 1 ? '<br>' + lines.slice(1).map(inline).join('<br>') : ''}</p>`;
    return `<p>${lines.map(l => /^\s*([-*•])\s+/.test(l) ? '• ' + inline(l.replace(/^\s*[-*•]\s+/, '')) : inline(l)).join('<br>')}</p>`;
  }).join('').replace(/\u0000(\d+)\u0000/g, (m, k) => `<pre>${esc(blocks[+k])}</pre>`);
}
// The suggested trade, checked before it can reach the builder.
function cpTrade(text) {
  const m = /```strikelab-trade\s*\n([\s\S]*?)```/.exec(text); if (!m) return null;
  let o; try { o = JSON.parse(m[1]); } catch { return null; }
  if (!o || !Array.isArray(o.legs) || !o.legs.length || o.legs.length > 8) return null;
  const legs = [];
  for (const l of o.legs) {
    const K = +l?.strike, q = Math.round(+(l?.qty ?? 1));
    if (!['call', 'put'].includes(l?.type) || !['buy', 'sell'].includes(l?.side) || !(K > 0) || !(q >= 1 && q <= 100) || !/^\d{4}-\d\d-\d\d$/.test(l.exp || '')) return null;
    legs.push({type: l.type, side: l.side, K, qty: q, exp: l.exp});
  }
  const sym = typeof o.symbol === 'string' && /^[A-Z.]{1,6}$/.test(o.symbol) ? o.symbol : chUnderlying();
  return {name: String(o.name || 'Copilot trade').slice(0, 80), sym, legs};
}
function cpTradeCard(t, k) {
  return `<div class="cp-trade"><b>${esc(t.name)}</b><ul>${t.legs.map(l => `<li class="${l.side === 'buy' ? 'up' : 'dn'}">${l.side === 'buy' ? 'Buy' : 'Sell'} ${l.qty} ${esc(t.sym)} ${fmtK(l.K)}${l.type === 'call' ? 'C' : 'P'} ${l.exp.slice(5).replace('-', '/')}</li>`).join('')}</ul>
    <button class="btn xs blue" data-cp="build" data-k="${k}">Open in builder &rsaquo;</button><small class="muted">Opens in the builder to review. Nothing is ordered.</small></div>`;
}
function cpRender() {
  const el = $('#chCp'); if (!el) return;
  el.hidden = !CP.open; $('#chCpBtn')?.classList.toggle('on', CP.open);
  if (!CP.open) return;
  const st = CP.status, today = st?.today, mid = cpModel();
  const off = !st ? '<p class="muted">Checking…</p>' : st.error ? `<p class="cp-off">${esc(st.error)}</p>`
    : !st.configured ? `<p class="cp-off">The copilot needs an Anthropic API key. Add this line to <code>.env</code> (or store it with <code>npm run keys</code>), then restart StrikeLab:</p><pre>ANTHROPIC_API_KEY=sk-ant-…</pre><p class="muted">Each question costs a few cents of API use, shown here as you go.</p>` : '';
  const log = CP.view.map((m, k) => m.role === 'user' ? `<div class="cp-u">${esc(m.text)}</div>`
    : `<div class="cp-a${m.err ? ' err' : ''}">${m.text ? cpMd(m.text, m.live) : ''}${m.live && !m.text ? `<span class="cp-think">${CP.think ? 'Thinking…' : 'Reading the chart…'}</span>` : ''}${m.trade ? cpTradeCard(m.trade, k) : ''}${m.meta ? `<small class="cp-meta">${esc(m.meta)}</small>` : ''}</div>`).join('');
  el.innerHTML = `<div class="cp-h"><b>&#10022; Copilot</b><span class="muted cp-m" title="Estimated API cost today, from this StrikeLab server">${today ? `today ${money(today.usd, 2)}` : ''}</span>
      <button class="btn xs" data-cp="new"${CP.view.length && !CP.busy ? '' : ' disabled'}>New chat</button><button class="ci-x" data-cp="close" title="Close">&times;</button></div>
    <div class="cp-log" id="cpLog">${off}${!off && !CP.view.length ? `<p class="muted cp-hello">Ask about ${esc(CH.sym)} on this chart. Each question sends Claude what’s on the chart: bars, indicators, drawings, the desk${CHO.calc && optOn() ? ', options overlays' : ''}${CP.pos ? ', your positions' : ''}${CP.sd ? ' and the 0DTE straddle desk history' : ''}.</p>` : ''}${log}</div>
    ${st?.configured ? `<div class="cp-set"><select id="cpModel" aria-label="Model" title="Price per million input / output tokens"${CP.busy ? ' disabled' : ''}>${st.models.map(m => `<option value="${esc(m.id)}"${m.id === mid ? ' selected' : ''}>${esc(m.name)}${m.price ? ` · $${m.price[0]} / $${m.price[1]}` : ''}</option>`).join('')}</select>
      <select id="cpEffort" aria-label="Effort" title="How hard it thinks: more effort is slower and costs more"${CP.busy ? ' disabled' : ''}>${st.efforts.map(e => `<option value="${e}"${e === cpEffort() ? ' selected' : ''}>${e} effort</option>`).join('')}</select></div>
    <div class="cp-quick">${CP_QUICK.map(([l], k) => `<button class="cp-chip" data-cp="quick" data-k="${k}"${CP.busy ? ' disabled' : ''}>${l}</button>`).join('')}${CP.sd ? `<button class="cp-chip" data-cp="quick" data-k="sd"${CP.busy ? ' disabled' : ''}>${CP_SD_Q[0]}</button>` : ''}</div>
    <div class="cp-in"><textarea id="cpIn" rows="2" placeholder="Ask about this chart…  (Enter to send, Shift+Enter for a new line)"${CP.busy ? ' disabled' : ''}></textarea>
      ${CP.busy ? '<button class="btn sm" data-cp="stop">Stop</button>' : '<button class="btn sm blue" data-cp="send">Send</button>'}</div>
    <label class="chk cp-pos"><input type="checkbox" id="cpPos"${CP.pos ? ' checked' : ''}> Include my positions</label>
    <label class="chk cp-pos" title="Every ledger entry and its results, one line per day, the logged and backtest straddle, and the latest snapshot (a few thousand tokens per question)"><input type="checkbox" id="cpSd"${CP.sd ? ' checked' : ''}> Include the 0DTE straddle history</label>` : ''}`;
  const lg = $('#cpLog'); if (lg) lg.scrollTop = lg.scrollHeight;
}
// Re-render only the answer being streamed (the textarea keeps focus and what's typed).
function cpLive() {
  const m = CP.view[CP.view.length - 1], el = $('#cpLog')?.lastElementChild; if (!m || !el || m.role !== 'assistant') return cpRender();
  el.innerHTML = `${m.text ? cpMd(m.text, true) : `<span class="cp-think">${CP.think ? 'Thinking…' : 'Reading the chart…'}</span>`}`;
  const lg = $('#cpLog'); if (lg.scrollHeight - lg.scrollTop - lg.clientHeight < 120) lg.scrollTop = lg.scrollHeight;
}
async function cpStatus() {
  try { CP.status = await api('/api/copilot/status'); }
  catch (e) { CP.status = {error: LOCKED ? e.message : 'The copilot runs through the StrikeLab server, so it isn’t available here (the demo site has no server).'}; }
  cpRender();
}
function cpToggle(on = !CP.open) {
  CP.open = on; cpRender();
  if (on) { if (!CP.status || CP.status.error) cpStatus(); setTimeout(() => $('#cpIn')?.focus(), 0); }
}
async function cpSend(q, shown) {
  q = String(q || '').trim(); if (!q || CP.busy || !CP.status?.configured) return;
  if (CP.pos && LIVE.on && !CHO.acct) await optAccount();
  if (CP.sd) { try { CP.sdData = await api('/api/straddle/summary'); } catch { CP.sdData = null; } } // fresh each question: the desk logs every 2 minutes
  const content = `${q}\n\n<chart>\n${JSON.stringify(cpContext())}\n</chart>`;
  CP.msgs.push({role: 'user', content});
  CP.view.push({role: 'user', text: shown || q}, {role: 'assistant', text: '', live: true});
  const m = CP.view[CP.view.length - 1], ac = CP.ac = new AbortController();
  CP.busy = true; CP.think = false; cpRender();
  const fail = msg => { CP.msgs.pop(); Object.assign(m, {err: true, text: m.text ? m.text + '\n\n' : '', meta: msg}); }; // drop the unanswered question so the history stays valid
  try {
    const r = await fetch('/api/copilot', {method: 'POST', signal: ac.signal, headers: {Accept: 'text/event-stream', 'Content-Type': 'application/json', 'X-StrikeLab': '1'}, body: JSON.stringify({messages: CP.msgs, model: cpModel(), effort: cpEffort()})});
    if (!r.ok) { const j = await r.json().catch(() => ({})); if (r.status === 401 && j.locked) lockApp(); throw new Error(j.error || `Request failed (${r.status})`); }
    const rd = r.body.getReader(), dec = new TextDecoder();
    let buf = '', done = null, err = null;
    for (;;) {
      const {value, done: end} = await rd.read(); if (end) break;
      buf += dec.decode(value, {stream: true});
      let k;
      while ((k = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, k); buf = buf.slice(k + 2);
        const ev = /^event: (.*)$/m.exec(raw)?.[1], d = /^data: (.*)$/m.exec(raw)?.[1]; if (!ev || !d) continue;
        const data = JSON.parse(d);
        if (ev === 'think') { CP.think = true; cpLive(); }
        else if (ev === 'text') { m.text += data.t; cpLive(); }
        else if (ev === 'fallback') m.fb = data.to;
        else if (ev === 'done') done = data;
        else if (ev === 'error') err = data.error;
      }
    }
    if (err || !done) throw new Error(err || 'The answer was cut off.');
    if (done.today && CP.status) CP.status.today = done.today;
    const cost = done.cost != null ? ` · ≈ ${done.cost < 0.01 ? '<$0.01' : money(done.cost, 2)}` : '';
    if (done.stop === 'refusal') fail(`Claude declined to answer that${done.details?.category ? ` (${done.details.category})` : ''}. Try rephrasing.${cost}`);
    else {
      CP.msgs.push({role: 'assistant', content: done.content});
      m.text = done.content.filter(c => c.type === 'text').map(c => c.text).join('') || m.text;
      m.trade = cpTrade(m.text);
      m.meta = `${CP.status?.models?.find(x => x.id === done.model)?.name || done.model} · ${cpEffort()} effort · ${done.stop === 'max_tokens' ? 'cut off at the length limit · ' : ''}${(done.usage?.output_tokens || 0).toLocaleString()} tokens out${cost}`;
    }
  } catch (e) { fail(ac.signal.aborted ? 'Stopped.' : e.message); }
  m.live = false; CP.busy = false; CP.think = false; CP.ac = null;
  cpRender(); $('#cpIn')?.focus();
}
function cpClick(t) {
  const b = t.closest('[data-cp]'); if (!b) return false;
  const a = b.dataset.cp;
  if (a === 'close') cpToggle(false);
  else if (a === 'new') { CP.msgs = []; CP.view = []; cpRender(); }
  else if (a === 'stop') CP.ac?.abort();
  else if (a === 'send') cpSend($('#cpIn')?.value);
  else if (a === 'quick') { const Q = b.dataset.k === 'sd' ? CP_SD_Q : CP_QUICK[+b.dataset.k]; cpSend(Q[1], Q[0]); }
  else if (a === 'build') {
    const tr = CP.view[+b.dataset.k]?.trade; if (!tr) return true;
    pendingLegs = {name: `Copilot: ${tr.name}`, legs: tr.legs.map(l => ({id: ++legSeq, kind: l.type === 'call' ? 'C' : 'P', side: l.side === 'buy' ? 1 : -1, qty: l.qty, K: l.K, exp: parseYmd(l.exp), iv: 0, cost: 0}))};
    go(`#/build/custom/${tr.sym}`);
  }
  return true;
}

/* price alerts: a level, or a drawing (horizontal line or ray, trend line, ray or extended line), crossing up, down or
   either way, once or every time. With a StrikeLab server (AL.srv) they live in data/alerts.json and the server checks
   them around the clock and notifies by ntfy and Web Push; open tabs ask it for new firings every 5 seconds (alSync) and
   show a popup, a browser notification and a sound. Without one (the demo site) they're kept in this browser and checked
   while StrikeLab is open: every streamed price on the chart, and a quote poll every 15 seconds. */
const AL_KEY = 'strikelab.alerts', AL_MOVED = 'strikelab.alertsMoved', AL_SEEN = 'strikelab.alertsSeen', AL_DRAW = new Set(['h', 'hr', 't', 'ray', 'xl']);
function newId() { return Math.random().toString(36).slice(2, 10).padEnd(8, '0'); } // hoisted: drawings get ids while the page loads
function alNorm(a) {
  if (!a || typeof a !== 'object' || typeof a.sym !== 'string' || !/^[A-Z][A-Z0-9.\-]{0,20}$/.test(a.sym)) return null;
  const level = Number(a.level), did = typeof a.did === 'string' && /^[a-z0-9]{4,16}$/.test(a.did) ? a.did : null;
  if (!did && !(level > 0)) return null;
  return {id: typeof a.id === 'string' && /^[a-z0-9]{4,16}$/.test(a.id) ? a.id : newId(), sym: a.sym, ...(did ? {did} : {level}),
    dir: ['cross', 'up', 'down'].includes(a.dir) ? a.dir : 'cross', freq: a.freq === 'every' ? 'every' : 'once', on: a.on !== false,
    note: typeof a.note === 'string' ? a.note.slice(0, 80) : '', fired: Number.isFinite(a.fired) ? a.fired : null};
}
const AL = (() => {
  let s = {}; try { s = JSON.parse(lsGet(AL_KEY) || '{}') || {}; } catch { /* a damaged list starts empty */ }
  return {list: Array.isArray(s.list) ? s.list.map(alNorm).filter(Boolean).slice(0, 100) : [], sound: s.sound !== false, log: Array.isArray(s.log) ? s.log.filter(x => x && typeof x.msg === 'string').slice(-30) : [], last: {}, poll: 0,
    srv: null, seen: 0, check: null, notify: null, push: null};
})();
const alSave = () => lsSet(AL_KEY, JSON.stringify({list: AL.list, sound: AL.sound, log: AL.log}));
const alDrawing = a => a.did ? (CH.draw[a.sym] || []).find(d => d.id === a.did) || null : null;
// The alert's price right now: its level, or where its drawing is at this moment (a trend line is extended to the
// right; on the chart of that symbol it follows the bars' spacing, elsewhere it's interpolated in time).
function alLevel(a, now = Date.now()) {
  if (!a.did) return a.level;
  const d = alDrawing(a); if (!d) return a.now ?? null; // the server's reading, for a drawing this tab hasn't loaded
  if (d.type === 'h' || d.type === 'hr') return d.pts[0].p;
  const [p, q] = d.pts;
  if (CH.sym === a.sym && CH.bars.length && !CH.replay) return drLineAt(p, q, Math.min(now, CH.bars[CH.bars.length - 1].t)); // at the newest bar, not across closed hours
  return q.t === p.t ? p.p : p.p + (q.p - p.p) * (now - p.t) / (q.t - p.t);
}
const alDesc = a => { const d = alDrawing(a); return `${a.sym} ${a.dir === 'up' ? 'crosses above' : a.dir === 'down' ? 'crosses below' : 'crosses'} ${a.did ? (d ? DR[d.type].name.toLowerCase() : 'a deleted drawing') : chFmt(a.level)}`; };
// A new price for a symbol: fire every active alert whose level it crossed since the last price.
function alCheck(sym, px) {
  if (!(px > 0) || AL.srv) return; // the server checks its own alerts
  const prev = AL.last[sym]; AL.last[sym] = px;
  if (prev == null || prev === px) return;
  let changed = false;
  for (const a of AL.list) {
    if (!a.on || a.sym !== sym) continue;
    const L = alLevel(a); if (L == null || !isFinite(L)) continue;
    const up = prev < L && px >= L, down = prev > L && px <= L;
    if (!(a.dir === 'up' ? up : a.dir === 'down' ? down : up || down)) continue;
    if (a.freq === 'every' && a.fired && Date.now() - a.fired < 60e3) continue; // at most once a minute
    a.fired = Date.now(); if (a.freq === 'once') a.on = false;
    alFire(a, px, L, up); changed = true;
  }
  if (changed) { alSave(); chAlertsRender(); }
}
function alFire(a, px, L, up) {
  const msg = `${a.sym} crossed ${up ? 'above' : 'below'} ${chFmt(L)}${a.did ? ` (${DR[alDrawing(a)?.type]?.name.toLowerCase() || 'drawing'})` : ''}: now ${chFmt(px)}${a.note ? ` · ${a.note}` : ''}`;
  AL.log.push({t: Date.now(), msg}); AL.log = AL.log.slice(-30);
  alShow(msg, 'sl-' + a.id);
}
// The same tag as the server's push, so a tab's notification and the push one replace each other instead of doubling.
function alShow(msg, tag) {
  toast('🔔 ' + msg, 9000);
  try { if (window.Notification?.permission === 'granted') new Notification('StrikeLab alert', {body: msg, tag}); } catch { /* notifications unavailable */ }
  if (AL.sound) alBeep();
}

// With a server: load its alerts (moving this browser's own up once), then every 5 s pick up new firings.
async function alInit() {
  let r; try { r = await api('/api/alerts'); } catch { AL.srv = false; return; }
  if (!r.check?.on) { AL.srv = false; return; } // a server without a Tradier token has no prices: this page checks, as before
  AL.srv = true;
  if (!lsGet(AL_MOVED)) {
    try {
      if (AL.list.length) { r = await api('/api/alerts/import', {list: AL.list}); if (r.added) toast(`Moved ${r.added} alert${r.added === 1 ? '' : 's'} to your StrikeLab server, which now checks them even with the browser closed.`, 6000); }
      lsSet(AL_MOVED, new Date().toISOString());
    } catch { /* tried again next load */ }
  }
  AL.seen = +lsGet(AL_SEEN) || 0;
  alApply(r, true);
  alPushSync();
  navigator.serviceWorker?.addEventListener('message', e => { if (typeof e.data?.go === 'string') location.hash = new URL(e.data.go, location.href).hash; });
}
function alApply(r, first) {
  AL.list = r.list.map(a => ({...alNorm(a), now: a.now ?? null})).filter(a => a.id); AL.log = r.log; AL.check = r.check; AL.notify = r.notify;
  const fresh = r.log.filter(l => l.t > AL.seen), top = r.log.reduce((m, l) => Math.max(m, l.t), AL.seen);
  if (first && !AL.seen) { /* first visit with a server: nothing to catch up on */ }
  else if (first && fresh.length) { toast(`🔔 While StrikeLab was closed, ${fresh.length === 1 ? 'an alert fired' : `${fresh.length} alerts fired`}: ${fresh[fresh.length - 1].msg}`, 12000); if (AL.sound) alBeep(); }
  else for (const l of fresh) alShow(l.msg, `sl-${l.id}-${l.t}`);
  if (top > AL.seen || !AL.seen) { AL.seen = top || Date.now(); lsSet(AL_SEEN, String(AL.seen)); }
  alSave(); chAlertsRender();
}
async function alSync() { try { alApply(await api('/api/alerts')); } catch { /* the server is restarting; next time */ } }
async function alCall(path, body) {
  try { alApply(await api(path, body)); return true; } catch (e) { toast(`Couldn't change the alert: ${e.message}`, 4000); return false; }
}
setInterval(() => { if (AL.srv) alSync(); else if (AL.srv === false && ++AL.poll % 3 === 0) alPoll(); }, 5000);

// Desktop push: a service worker (sw.js) shows the server's pushes even with no StrikeLab tab open.
const alPushable = () => 'serviceWorker' in navigator && 'PushManager' in window && window.isSecureContext;
async function alPushSub() { if (!alPushable()) return null; const reg = await navigator.serviceWorker.getRegistration('/'); return reg ? reg.pushManager.getSubscription() : null; }
async function alPushSync() { // this browser's subscription, told to the server again (it may have been reset)
  try { const sub = await alPushSub(); AL.push = sub ? 'on' : 'off'; if (sub) await api('/api/alerts/push/subscribe', {subscription: sub.toJSON(), ua: alBrowser()}); } catch { /* shown as off */ }
  chAlertsRender();
}
const alBrowser = () => /Edg\//.test(navigator.userAgent) ? 'Edge' : /Chrome\//.test(navigator.userAgent) ? 'Chrome' : /Firefox\//.test(navigator.userAgent) ? 'Firefox' : 'Browser';
async function alPushOn() {
  if (!alPushable()) return toast('This browser can\'t do desktop push.');
  try {
    if (await Notification.requestPermission() !== 'granted') return toast('Notifications are blocked for this site. Allow them in the browser\'s site settings, then try again.', 6000);
    const reg = await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(AL.notify.push.key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    if (sub && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey || []))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== AL.notify.push.key) { await sub.unsubscribe(); sub = null; } // made for an older server key
    sub = sub || await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: key});
    await api('/api/alerts/push/subscribe', {subscription: sub.toJSON(), ua: alBrowser()});
    AL.push = 'on'; toast('Desktop push is on in this browser. Alerts reach you while the browser runs, even with StrikeLab closed.', 6000);
  } catch (e) { toast(`Couldn't turn on desktop push: ${e.message}`, 6000); }
  alSync();
}
async function alPushOff() {
  try { const sub = await alPushSub(); if (sub) { await api('/api/alerts/push/unsubscribe', {endpoint: sub.endpoint}); await sub.unsubscribe(); } AL.push = 'off'; toast('Desktop push is off in this browser.'); }
  catch (e) { toast(`Couldn't turn off desktop push: ${e.message}`, 5000); }
  alSync();
}
async function alTest() {
  try { const r = await api('/api/alerts/test', {}); toast(r.failed.length ? `Sent ${r.sent}; failed: ${r.failed.join('; ')}` : `Test sent to ${r.sent} place${r.sent === 1 ? '' : 's'}.`, 6000); }
  catch (e) { toast(e.message, 6000); }
}
function alBeep() {
  try {
    const C = alBeep.ctx || (alBeep.ctx = new (window.AudioContext || window.webkitAudioContext)()), o = C.createOscillator(), g = C.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.0001, C.currentTime); g.gain.exponentialRampToValueAtTime(0.25, C.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, C.currentTime + 0.35);
    o.connect(g).connect(C.destination); o.start(); o.stop(C.currentTime + 0.4);
  } catch { /* no sound */ }
}
// Every 15 s, on any page: the latest price of each symbol with an active alert (streamed if fresh, else one quote call).
async function alPoll() {
  const syms = [...new Set(AL.list.filter(a => a.on).map(a => a.sym))]; if (!syms.length) return;
  const need = [];
  for (const s of syms) { const t = STREAM.ticks.get(s), px = t && tickPx(t); if (px && priceStreaming()) alCheck(s, px); else need.push(s); }
  if (!need.length) return;
  if (!LIVE.on) { for (const s of need) alCheck(s, quote(s).price); return; }
  for (let i = 0; i < need.length; i += 20) {
    try { for (const q of (await api('/api/quotes?symbols=' + need.slice(i, i + 20).join(','))).quotes) alCheck(q.symbol, q.last || (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : null)); } catch { /* try again next time */ }
  }
}
function alAdd(o) {
  const a = alNorm({...o, id: newId()}); if (!a) return toast('That alert needs a price above 0');
  if (AL.list.length >= 100) return toast('That\'s 100 alerts. Delete some first.');
  if (AL.srv) { alCall('/api/alerts/add', {sym: a.sym, ...(a.did ? {did: a.did} : {level: a.level}), dir: a.dir, freq: a.freq, note: a.note}).then(ok => ok && toast(`Alert set: ${alDesc(a)}`)); return; }
  AL.list.push(a); AL.last[a.sym] = AL.last[a.sym] ?? null; alSave(); chAlertsRender();
  try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch { /* no notifications */ }
  toast(`Alert set: ${alDesc(a)}`);
}
function chAlertsRender() {
  const el = $('#chAlerts'), btn = $('#chAlertBtn'); if (btn) { const n = AL.list.filter(a => a.on).length; btn.innerHTML = `&#128276;${n ? `<b>${n}</b>` : ''}`; btn.title = `Alerts (${n} active)`; }
  if (!el) return;
  const dir = [['cross', 'Crosses'], ['up', 'Crosses above'], ['down', 'Crosses below']], when = t => { const d = new Date(t); return `${MONTHS[d.getMonth()]} ${d.getDate()} ${d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false})}`; };
  const last = CH.bars[CH.bars.length - 1]?.c;
  el.innerHTML = `<div class="ci-h">New alert on ${esc(CH.sym)}</div>
    <div class="al-new"><select id="alDir">${dir.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select><input id="alPx" type="number" step="any" min="0" placeholder="Price" value="${last ? (+last.toFixed(2)) : ''}">
      <select id="alFreq"><option value="once">Once</option><option value="every">Every time</option></select><button class="btn xs blue" data-act="al-add">Add</button></div>
    <p class="muted ci-note">Or right-click the chart (at a price) or a line drawing. ${AL.srv ? (AL.check?.on ? `Your StrikeLab server checks them every ${AL.check.every / 1000} s, even with the browser closed.` : `Your StrikeLab server can't check them: ${esc(AL.check?.error || 'no prices')}.`) : 'Alerts check while StrikeLab is open in this browser.'}</p>
    <div class="ci-h">Alerts (${AL.list.length})</div>
    ${AL.list.length ? AL.list.map(a => { const L = alLevel(a); return `<div class="al-row${a.on ? '' : ' off'}"><label class="chk" title="${a.on ? 'Active' : 'Paused or triggered'}"><input type="checkbox" data-alon="${a.id}"${a.on ? ' checked' : ''}></label>
      <span class="al-d"><b>${esc(alDesc(a))}</b>${a.did && L != null ? ` <span class="muted">now ${chFmt(L)}</span>` : ''}<small class="muted">${a.freq === 'every' ? 'Every time' : 'Once'}${a.fired ? ` · last fired ${when(a.fired)}` : ''}</small></span>
      <button class="ci-x" data-algo="${esc(a.sym)}" title="Open the chart">&#8599;</button><button class="ci-x" data-aldel="${a.id}" title="Delete">&times;</button></div>`; }).join('') : '<p class="muted ci-note">None yet.</p>'}
    <label class="chk al-snd"><input type="checkbox" id="alSound"${AL.sound ? ' checked' : ''}> Sound</label>
    ${AL.srv ? alNotifyHtml() : window.Notification && Notification.permission !== 'granted' ? `<button class="btn xs" data-act="al-perm">Allow desktop notifications</button>` : ''}
    ${AL.log.length ? `<div class="ci-h">Recent</div>${AL.log.slice(-5).reverse().map(l => `<div class="al-log"><span class="muted">${when(l.t)}</span> ${esc(l.msg)}</div>`).join('')}` : ''}`;
}
function alNotifyHtml() {
  const N = AL.notify || {}, push = !alPushable() ? 'unsupported' : AL.push || 'off';
  return `<div class="ci-h">When one fires</div>
    <div class="al-ch"><b>Phone (ntfy)</b><span class="${N.ntfy ? 'up' : 'muted'}">${N.ntfy ? 'On' : N.ntfyError ? esc(N.ntfyError) : 'Off: add NTFY_TOPIC to .env'}</span></div>
    <div class="al-ch"><b>Desktop push here</b>${push === 'unsupported' ? '<span class="muted">Not in this browser</span>' : push === 'on' ? '<span class="up">On</span><button class="btn xs" data-act="al-push-off">Turn off</button>' : '<button class="btn xs blue" data-act="al-push-on">Turn on</button>'}</div>
    <p class="muted ci-note">Open tabs also pop up and beep. Desktop push is in ${N.push?.subs || 0} browser${N.push?.subs === 1 ? '' : 's'}.</p>
    ${N.ntfy || N.push?.subs ? '<div class="al-ch"><button class="btn xs" data-act="al-test">Send a test</button></div>' : ''}`;
}
function chAlertsClick(t) {
  if (t.closest('[data-act="al-push-on"]')) { alPushOn(); return true; }
  if (t.closest('[data-act="al-push-off"]')) { alPushOff(); return true; }
  if (t.closest('[data-act="al-test"]')) { alTest(); return true; }
  if (t.closest('[data-act="al-add"]')) { const px = +$('#alPx').value; if (!(px > 0)) return toast('Type the alert price'); alAdd({sym: CH.sym, level: px, dir: $('#alDir').value, freq: $('#alFreq').value}); return true; }
  const del = t.closest('[data-aldel]'); if (del) { if (AL.srv) { alCall('/api/alerts/delete', {id: del.dataset.aldel}); return true; } AL.list = AL.list.filter(a => a.id !== del.dataset.aldel); alSave(); chAlertsRender(); return true; }
  const go_ = t.closest('[data-algo]'); if (go_) { closeMenus(); if (go_.dataset.algo !== CH.sym) chSetSym(go_.dataset.algo); return true; }
  if (t.closest('[data-act="al-perm"]')) { try { Notification.requestPermission().then(() => chAlertsRender()); } catch { /* no notifications */ } return true; }
  return false;
}
function chAlertsChange(e) {
  const el = e.target;
  if (el.id === 'alSound') { AL.sound = el.checked; alSave(); if (AL.sound) alBeep(); }
  if (el.dataset.alon && AL.srv) { alCall('/api/alerts/update', {id: el.dataset.alon, on: el.checked}); return; }
  if (el.dataset.alon) { const a = AL.list.find(x => x.id === el.dataset.alon); if (a) { a.on = el.checked; if (a.on) AL.last[a.sym] = null; alSave(); chAlertsRender(); } }
}

/* bar replay: the chart shows the bars up to a point and then steps forward through them, so indicators, Pine scripts,
   strategies and the No Heroics desk see them as if live. Live updates pause until the replay ends. */
// The replay is CH.replay = {full, i, i0, k, sub, fine, parts, play, speed, timer}: bar i is the last one shown. With sub
// on, bar i is built up part by part (k is the last part shown; -1 means bar i is complete), so a 5-minute bar forms
// minute by minute. Parts come from finer bars (1-minute under intraday, 15-minute under daily) when Tradier has them
// for that day, else from the bar itself: open to low to high to close for an up bar, open to high to low to close for
// a down bar.
const rpFineIv = () => { const m = CH_TF[CH.tf][1]; return m > 1 ? ['1min', 1, 20] : CH.tf === 'D' ? ['15min', 15, 40] : null; }; // [interval, minutes, max days]
function rpStart() { CH.tool = 'replay'; CH.pend = null; chToolbar(); chRedraw(); }
function rpBegin(i, quiet) {
  const old = CH.replay, full = old?.full || CH.bars; if (full.length < 3) return;
  if (old) clearInterval(old.timer);
  i = clamp(i, 1, full.length - 2);
  CH.replay = {full, i, i0: i, k: -1, sub: old?.sub || false, fine: old?.fine || null, parts: new Map(), play: false, speed: old?.speed || 2, timer: 0};
  CH.tool = null; CH.sel = null; CH.meas = null; closeMenus(); chToolbar();
  rpShow(true); CH.auto = true;
  if (!quiet) toast(`Replay from ${rpWhen(full[i])}. Press Play, or → to step.`);
}
const rpWhen = b => { const d = new Date(b.t); return `${MONTHS[d.getMonth()]} ${d.getDate()}${chIntraday() ? ' ' + d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false}) : ` ${d.getFullYear()}`}`; };
// The parts of bar i: its finer bars, or four made from its own prices.
function rpParts(i) {
  const R = CH.replay, x = R.full[i];
  if (R.parts.has(i)) return R.parts.get(i);
  const end = R.full[i + 1]?.t ?? Infinity, fine = (R.fine || []).filter(f => f.t >= x.t && f.t < end);
  let out;
  if (fine.length > 1) out = fine;
  else {
    const path = x.c >= x.o ? [x.l, x.h, x.c] : [x.h, x.l, x.c];
    out = path.map((p, j) => { const prev = j ? path[j - 1] : x.o; return {t: x.t, o: prev, h: Math.max(prev, p), l: Math.min(prev, p), c: p, v: x.v / 3, made: true}; });
  }
  R.parts.set(i, out);
  return out;
}
// Puts the replay's bars on the chart: a new array each time, so Pine scripts rerun just the last bar.
function rpShow(jump) {
  const R = CH.replay, follow = jump || CH.view.right >= CH.bars.length - 2;
  const bars = R.full.slice(0, R.i + 1);
  if (R.sub && R.k >= 0) {
    const ps = rpParts(R.i).slice(0, R.k + 1), x = R.full[R.i];
    bars[R.i] = {t: x.t, e: x.e, o: ps[0].o, h: Math.max(...ps.map(p => p.h)), l: Math.min(...ps.map(p => p.l)), c: ps[ps.length - 1].c, v: ps.reduce((s, p) => s + (p.v || 0), 0)};
  }
  CH.bars = bars;
  if (follow) CH.view.right = CH.bars.length + 6;
  chCalc(); rpRender(); chRedraw();
}
function rpStep(whole) {
  const R = CH.replay; if (!R) return;
  if (R.sub && !whole) {
    const n = rpParts(R.i).length;
    if (R.k >= 0 && R.k < n - 1) { R.k++; if (R.k === n - 1) R.k = -1; return rpShow(); } // the bar's last part completes it
    if (R.i >= R.full.length - 1) return rpEnd();
    R.i++; R.k = rpParts(R.i).length > 1 ? 0 : -1; return rpShow();
  }
  if (R.k >= 0) { R.k = -1; return rpShow(); } // finish the bar being built
  if (R.i >= R.full.length - 1) return rpEnd();
  R.i++; rpShow();
}
function rpEnd() { rpPause(); toast('That\'s the last bar. Back to live ends the replay.'); }
function rpPlay() { const R = CH.replay, P = CH; if (!R) return; R.play = true; clearInterval(R.timer); R.timer = setInterval(() => { if (!LY.panes.includes(P)) return clearInterval(R.timer); chWith(P, () => { if (!$('#chCv')) return rpExit(true); rpStep(); }); }, 1000 / R.speed); rpRender(); }
function rpPause() { const R = CH.replay; if (!R) return; R.play = false; clearInterval(R.timer); rpRender(); }
function rpExit(quiet) {
  const R = CH.replay; if (!R) return;
  clearInterval(R.timer); CH.replay = null;
  if (!$('#chCv')) return;
  CH.bars = R.full; CH.view.right = CH.bars.length + 2; chCalc(); rpRender(); chToolbar(); chRedraw(); chLoad(true);
  if (!quiet) toast('Replay ended: back to live bars');
}
// Turns minute steps on or off; on, it fetches the finer bars once (Tradier keeps 1-minute bars about 20 days, 15-minute about 40).
async function rpSub(on) {
  const R = CH.replay, F = rpFineIv(); if (!R || !F) return;
  R.sub = on; R.k = -1;
  if (on && !R.fine && (LIVE.on || fxSym(CH.sym)) && !CH.sim) {
    R.fine = [];
    const days = clamp(Math.ceil((Date.now() - R.full[R.i0].t) / DAY) + 2, 1, F[2]);
    try {
      const raw = (await api('/api/bars?' + new URLSearchParams({symbol: CH.sym, interval: F[0], days, ...(CH.ind.ext ? {session: 'all'} : {})}))).bars;
      if (CH.replay === R) { R.fine = raw; R.parts.clear(); }
    } catch (e) { toast(`Couldn't load ${F[0] === '1min' ? '1-minute' : '15-minute'} bars (${e.message}). Each bar is built from its own prices instead.`, 4000); }
  }
  rpRender();
}
function rpRender() {
  const el = $('#chReplay'); if (!el) return;
  const R = CH.replay; if (!R) { el.hidden = true; el.innerHTML = ''; return; }
  const x = R.full[R.i], F = rpFineIv(), ps = R.sub && R.k >= 0 ? rpParts(R.i) : null, part = ps?.[R.k];
  const when = part && !part.made ? rpWhen(part) : rpWhen(x), unit = F ? (F[1] === 1 ? 'minute' : '15 minutes') : '';
  el.hidden = false;
  el.innerHTML = `<span class="rp-t">Replay</span><button class="ci-x" data-rp="start" title="Back to where this replay started">&#8676;</button><button class="ci-x" data-rp="back" title="Back 10 bars">&#9198;</button>
    <button class="btn xs ${R.play ? '' : 'blue'}" data-rp="${R.play ? 'pause' : 'play'}">${R.play ? '&#10074;&#10074; Pause' : '&#9654; Play'}</button>
    <button class="ci-x" data-rp="step" title="Step (→)${R.sub ? '; Shift+→ finishes the bar' : ''}">&#9197;</button>
    <select data-rp="speed" title="Steps per second">${[1, 2, 5, 10, 20].map(s => `<option value="${s}"${s === R.speed ? ' selected' : ''}>${s}×</option>`).join('')}</select>
    ${F ? `<select data-rp="unit" title="What one step shows: a whole bar, or the bar forming ${unit === 'minute' ? 'minute by minute' : 'in 15-minute parts'}"><option value="bar"${R.sub ? '' : ' selected'}>Step: bar</option><option value="sub"${R.sub ? ' selected' : ''}>Step: ${unit}</option></select>` : ''}
    <span class="muted">${when}${ps ? ` · part ${R.k + 1} of ${ps.length}${part?.made ? ' (from the bar)' : ''}` : ''} · bar ${R.i + 1} of ${R.full.length}</span>
    <button class="btn xs" data-rp="exit" title="End the replay and show live bars">Back to live</button>`;
}
// The ⏪ menu: ways to start (or restart) a replay.
function rpMenuRender() {
  const el = $('#chRpMenu'); if (!el) return;
  const R = CH.replay, b = R?.full || CH.bars, intra = chIntraday(), first = b[0], last = b[b.length - 1], at = R ? R.full[R.i] : null;
  el.innerHTML = `<div class="ci-h">Bar replay</div>
    <button data-chtool="replay" class="${CH.tool === 'replay' ? 'on' : ''}"><i>&#10148;</i>Select a bar on the chart</button>
    <button data-rp="random"${b.length > 30 ? '' : ' disabled'}><i>&#127922;</i>Random bar</button>
    ${intra ? `<button data-rp="randday"${new Set(b.map(x => x.e.date)).size > 1 ? '' : ' disabled'}><i>&#127922;</i>Random day, from the open</button>` : ''}
    <button data-rp="first"${b.length > 3 ? '' : ' disabled'}><i>&#9198;</i>First bar loaded</button>
    <div class="ci-h">Start at a date${intra ? ' and time' : ''}</div>
    <div class="ci-row rp-date"><input type="date" id="rpDate" aria-label="Replay start date"${first ? ` min="${intra ? ymd(new Date(first.t)) : first.e.date}" max="${intra ? ymd(new Date(last.t)) : last.e.date}" value="${intra ? ymd(new Date((at || last).t)) : (at || last).e.date}"` : ''}>
      ${intra ? `<input type="time" id="rpTime" aria-label="Replay start time, your time" title="Your time, like the chart's time axis" value="${at ? new Date(at.t).toTimeString().slice(0, 5) : new Date(+nyTime(new Date(), 9, 30)).toTimeString().slice(0, 5)}" step="60">` : ''}<button class="btn xs blue" data-rp="date">Go</button></div>
    ${first ? `<p class="muted ci-note">${CH.tf} bars on the chart go back to ${first.e.date}.${intra ? ' For older days use a longer timeframe, or the 5D/1M ranges.' : ''}</p>` : ''}
    ${R ? '<hr><button data-rp="exit"><i>&#9654;&#9654;</i>Back to live</button>' : ''}`;
}
// Index of the last bar to show so the replay starts at a date and ET time (the bar before it, so the first step shows it).
function rpAtDate(date, min) {
  const b = CH.replay?.full || CH.bars;
  const k = b.findIndex(x => x.e.date > date || (x.e.date === date && (min == null || x.e.min >= min)));
  if (k < 0) return toast(`No ${CH.tf} bars on or after ${date}.`);
  if (k === 0 && b[0].e.date > date) toast(`${CH.tf} bars only go back to ${b[0].e.date}; starting there.`, 3500);
  rpBegin(k - 1);
}
function rpClick(t) {
  const b = t.closest('[data-rp]'); if (!b || b.tagName === 'SELECT' || b.disabled) return !!b;
  const a = b.dataset.rp, R = CH.replay, bars = R?.full || CH.bars;
  if (a === 'random') { closeMenus(); return rpBegin(Math.floor(bars.length * 0.15 + Math.random() * bars.length * 0.75)), true; }
  if (a === 'randday') {
    const days = [...new Set(bars.map(x => x.e.date))].slice(1, -1); // a day with a day before it; not the last (today)
    const d = days.length ? days[Math.floor(Math.random() * days.length)] : bars[bars.length - 1].e.date;
    closeMenus(); rpAtDate(d, chIntraday() && !CH.ind.ext ? 570 : null); return true;
  }
  if (a === 'first') { closeMenus(); rpBegin(1); return true; }
  if (a === 'date') { // intraday: the date and time on this computer's clock, like the chart's time axis
    const d = $('#rpDate')?.value, tm = $('#rpTime')?.value || '00:00';
    if (!d) { toast('Pick a date first'); return true; }
    closeMenus();
    if (!chIntraday()) { rpAtDate(d, null); return true; }
    const ms = +new Date(`${d}T${tm}`), k = bars.findIndex(x => x.t >= ms);
    if (k < 0) toast(`No ${CH.tf} bars at or after ${d} ${tm}.`);
    else { if (k === 0 && bars[0].t > ms + DAY) toast(`${CH.tf} bars only go back to ${ymd(new Date(bars[0].t))}; starting there.`, 3500); rpBegin(k - 1); }
    return true;
  }
  if (!R) return true;
  if (a === 'play') rpPlay(); else if (a === 'pause') rpPause(); else if (a === 'step') rpStep(); else if (a === 'exit') { closeMenus(); rpExit(); }
  else if (a === 'start') { rpPause(); R.i = R.i0; R.k = -1; rpShow(true); }
  else if (a === 'back') { rpPause(); R.i = Math.max(1, R.i - 10); R.k = -1; rpShow(true); }
  return true;
}

/* chart drawings on the server: each symbol's list lives in data/drawings.json with a revision (DS.base[sym] is the
   last copy this window got from or gave to the server, {rev, json}). A change is saved ~0.6 s later (dsTouch from
   chSave). If another window saved first, the server answers 409 with its copy and dsMerge combines the three versions
   drawing by drawing (by id): local edits win, deletions on either side stick, additions on both sides are kept. The
   chart re-reads the symbol every 30 s and on symbol changes. localStorage keeps a copy (for alerts on other symbols
   and as a cache); without a server (the demo site) it's the only copy, as before. */
const DS = {mode: null, base: {}, t: {}, busy: {}, err: null, init: null};
const DS_MOVED = 'strikelab.drawMoved';
const dsJson = list => JSON.stringify(list || []);
function dsInit() { // once per page load: is there a server, and move this browser's drawings to it the first time
  return DS.init || (DS.init = (async () => {
    let sum;
    try { sum = (await api('/api/drawings')).syms; DS.mode = 'server'; } catch { DS.mode = 'local'; return; }
    if (lsGet(DS_MOVED)) return;
    let moved = 0;
    for (const [sym, list] of Object.entries(CH.draw)) {
      if (!list?.length) continue;
      try {
        let send = list, base = 0;
        if (sum[sym]?.rev) { // another browser got there first: keep both sets (by id)
          const r0 = await api('/api/drawings?symbol=' + encodeURIComponent(sym)), theirs = r0.drawings.map(drNorm).filter(Boolean);
          send = dsMerge([], list, theirs); base = r0.rev;
          if (send.length === theirs.length) continue;
        }
        const r = await dsPost(sym, send, base);
        if (r.ok) { CH.draw[sym] = send; DS.base[sym] = {rev: r.body.rev, json: dsJson(send)}; moved += list.length; }
      } catch { return; } // tried again next load
    }
    lsSet(DS_MOVED, new Date().toISOString());
    if (moved) toast(`Moved ${moved} drawing${moved === 1 ? '' : 's'} from this browser to your StrikeLab server, so every browser sees them.`, 4500);
  })());
}
async function dsPost(sym, list, base, keepalive) {
  const r = await fetch('/api/drawings/save', {method: 'POST', keepalive: !!keepalive, headers: {Accept: 'application/json', 'Content-Type': 'application/json', 'X-StrikeLab': '1'},
    body: JSON.stringify({symbol: sym, drawings: list, base})});
  const body = await r.json().catch(() => ({}));
  if (r.status === 401 && body.locked) lockApp();
  return {ok: r.ok, status: r.status, body};
}
// The server's copy replaces this window's (when nothing here is waiting to be saved) or is merged with it.
async function dsLoad(sym = CH.sym) {
  await dsInit();
  if (DS.mode !== 'server' || DS.busy[sym] || DS.t[sym]) return;
  let r; try { r = await api('/api/drawings?symbol=' + encodeURIComponent(sym)); } catch { return; }
  if (DS.busy[sym] || DS.t[sym]) return; // a change came in meanwhile; its save sorts it out
  const b = DS.base[sym], cur = CH.draw[sym] || [];
  if (b && b.rev === r.rev) return;
  const theirs = r.drawings.map(drNorm).filter(Boolean);
  if (b && dsJson(cur) !== b.json) { DS.base[sym] = {rev: r.rev, json: dsJson(theirs)}; CH.draw[sym] = dsMerge(JSON.parse(b.json), cur, theirs); return dsSave(sym); }
  CH.draw[sym] = theirs; DS.base[sym] = {rev: r.rev, json: dsJson(theirs)};
  dsShown(sym);
}
function dsShown(sym) { // after the list changed under the charts: keep the selection sane and redraw
  if (!$('#chCv') || !LY.panes.some(p => p.sym === sym)) return;
  for (const p of LY.panes) if (p.sym === sym && p.sel != null && !(p.draw[sym] || [])[p.sel]) p.sel = null;
  lsSet(CH_KEY, JSON.stringify({...JSON.parse(lsGet(CH_KEY) || '{}'), draw: CH.draw}));
  chToolbar(); chDtbRender(); chRedrawAll();
}
// Three-way merge by id: base is what both sides started from.
function dsMerge(base, mine, theirs) {
  const B = new Map(base.map(d => [d.id, JSON.stringify(d)])), M = new Map(mine.map(d => [d.id, d])), T = new Map(theirs.map(d => [d.id, d])), out = [];
  for (const d of theirs) {
    const m = M.get(d.id);
    if (m) out.push(JSON.stringify(m) !== B.get(d.id) ? m : d); // changed here: mine; else theirs
    else if (!B.has(d.id)) out.push(d); // added there
  } // in theirs but deleted here: dropped
  for (const d of mine) if (!T.has(d.id) && !B.has(d.id)) out.push(d); // added here (in base but not theirs: deleted there)
  return out.slice(0, 300);
}
function dsTouch() { // from chSave: queue a save when this symbol's drawings changed
  const sym = CH.sym, b = DS.base[sym];
  if (DS.mode !== 'server' || !b || dsJson(CH.draw[sym]) === b.json) return;
  clearTimeout(DS.t[sym]); DS.t[sym] = setTimeout(() => { DS.t[sym] = 0; dsSave(sym); }, 600);
}
async function dsSave(sym, keepalive) {
  if (DS.busy[sym]) { DS.again = true; return; }
  DS.busy[sym] = true;
  try {
    for (let tries = 0; tries < 3; tries++) {
      const list = CH.draw[sym] || [], b = DS.base[sym], json = dsJson(list);
      if (!b || json === b.json) break;
      const r = await dsPost(sym, list, b.rev, keepalive);
      if (r.ok) { DS.base[sym] = {rev: r.body.rev, json}; DS.err = null; break; }
      if (r.status !== 409) { DS.err = r.body.error || `error ${r.status}`; toast(`Couldn't save the drawings: ${DS.err}`, 4000); break; }
      const theirs = (r.body.drawings || []).map(drNorm).filter(Boolean); // another window saved first: merge and try again
      CH.draw[sym] = dsMerge(JSON.parse(b.json), CH.draw[sym] || [], theirs); DS.base[sym] = {rev: r.body.rev, json: dsJson(theirs)};
      toast('Merged with drawings changed in another window.', 3000); dsShown(sym);
    }
  } catch (e) { DS.err = e.message; }
  DS.busy[sym] = false;
  if (DS.again) { DS.again = false; dsTouch(); }
  if ($('#chDrawMenu')) chToolbar();
}
const dsFlushNow = () => dsFlush(true); // the tab is closing: send what's waiting with keepalive
function dsFlush(keepalive) { for (const [sym, t] of Object.entries(DS.t)) if (t) { clearTimeout(t); DS.t[sym] = 0; dsSave(sym, keepalive); } }
const dsNote = () => DS.mode === 'server' ? (DS.err ? `Couldn't save to the server: ${esc(DS.err)}` : 'Drawings are saved on your StrikeLab server.') : DS.mode === 'local' ? 'Drawings are kept in this browser.' : '';

/* chart drawings: every drawing is {type, pts: [{t, p}], s: {c, w, dash, fill}, txt?, lock?}, with times in ms (anchored to
   time, so they survive timeframe changes) and prices in dollars, kept per symbol in CH.draw. DR lists the tools. */
const drDef = type => { const d = CH.drawDef[type] || {}, T = DR[type]; return {c: HEX6.test(d.c) ? d.c : T.c, w: [1, 2, 3, 4].includes(d.w) ? d.w : 1, dash: [0, 1, 2].includes(d.dash) ? d.dash : 0, fill: typeof d.fill === 'boolean' ? d.fill : !!T.fill}; };
function drNorm(d) { // a stored drawing (or the older {type:'h', p}, {type:'t', a, b}, {type:'v', t} forms), checked
  if (!d || typeof d !== 'object' || !Object.hasOwn(DR, d.type)) return null;
  const type = d.type, n = type === 'long' || type === 'short' ? 3 : DR[type].n;
  let pts = Array.isArray(d.pts) ? d.pts : type === 'h' ? [{t: 0, p: d.p}] : type === 't' ? [d.a, d.b] : type === 'v' ? [{t: d.t, p: 0}] : null;
  if (!pts || pts.length !== n) return null;
  pts = pts.map(q => ({t: Number(q?.t), p: Number(q?.p)}));
  if (pts.some(q => !Number.isFinite(q.t) || !Number.isFinite(q.p))) return null;
  const s = d.s || {}, out = {type, pts, s: {c: HEX6.test(s.c) ? s.c : DR[type].c, w: [1, 2, 3, 4].includes(s.w) ? s.w : 1, dash: [0, 1, 2].includes(s.dash) ? s.dash : 0, fill: typeof s.fill === 'boolean' ? s.fill : !!DR[type].fill}};
  if (type === 'txt') out.txt = String(d.txt ?? '').slice(0, 200);
  if (d.lock === true) out.lock = true;
  out.id = typeof d.id === 'string' && /^[a-z0-9]{4,16}$/.test(d.id) ? d.id : newId(); // alerts refer to drawings by id
  return out;
}
function drLoad(raw) {
  const out = {};
  if (raw && typeof raw === 'object') for (const [sym, list] of Object.entries(raw)) if (/^[A-Z][A-Z0-9.\-]{0,20}$/.test(sym) && Array.isArray(list)) out[sym] = list.map(drNorm).filter(Boolean).slice(0, 300);
  return out;
}
// undo/redo: snapshots of this symbol's drawings, taken before each change
function drBefore() { const h = CH.hist; h.u.push(JSON.stringify(chDraws())); if (h.u.length > 60) h.u.shift(); h.r = []; }
function drUndo(redo) {
  const h = CH.hist, from = redo ? h.r : h.u, to = redo ? h.u : h.r;
  if (!from.length) return toast(redo ? 'Nothing to redo' : 'Nothing to undo');
  to.push(JSON.stringify(chDraws())); CH.draw[CH.sym] = JSON.parse(from.pop()); CH.sel = null;
  chSave(); chDtbRender(); chRedraw();
}
function drAdd(o) {
  drBefore();
  const d = {...o, s: drDef(o.type), id: newId()};
  if (o.type === 'txt') d.txt = '';
  const list = chDraws(); list.push(d);
  CH.sel = list.length - 1; CH.tool = null; CH.pend = null;
  chSave(); chToolbar(); chDtbRender();
  return CH.sel;
}
// The point under the cursor: on a bar's time, with the magnet snapping the price to the bar's open, high, low or close
// (weak: within 10 px; strong: always). Ctrl flips the magnet while held.
function drPoint(px, py, e) {
  const G = CH.geo, b = CH.bars, fi = G.idxF(px), i = Math.round(fi), bar = b[i];
  let mode = CH.mag;
  if (e?.ctrlKey) mode = mode === 'off' ? 'strong' : 'off';
  let p = G.pAt(py);
  if (bar && mode !== 'off') {
    const best = [bar.o, bar.h, bar.l, bar.c].reduce((a, v) => Math.abs(G.y(v) - py) < Math.abs(G.y(a) - py) ? v : a);
    if (mode === 'strong' || Math.abs(G.y(best) - py) <= 10) p = best;
  }
  return {t: bar ? bar.t : Math.round(chTimeAt(fi)), p: +p.toFixed(2)};
}
const drShiftT = (t, di) => { const b = CH.bars, i = chIdxOf(t) + di, r = Math.round(i); return Math.abs(i - r) < 1e-6 && b[r] ? b[r].t : Math.round(chTimeAt(i)); };
function drPlace(pt) {
  const T = CH.tool, b = CH.bars;
  if (T === 'v') return drAdd({type: 'v', pts: [{t: pt.t, p: 0}]});
  if (T === 'long' || T === 'short') { // stop one ATR away, target at twice that (R:R 2), 20 bars wide
    const i = clamp(Math.round(chIdxOf(pt.t)), 0, b.length - 1), atr = CH.calc.atr?.[i] || pt.p * 0.004, dir = T === 'long' ? 1 : -1, t1 = drShiftT(pt.t, 20);
    return drAdd({type: T, pts: [pt, {t: t1, p: +(pt.p - dir * atr).toFixed(2)}, {t: t1, p: +(pt.p + dir * 2 * atr).toFixed(2)}]});
  }
  const pend = CH.pend?.type === T ? CH.pend : (CH.pend = {type: T, pts: []});
  pend.pts.push(pt);
  if (pend.pts.length < DR[T].n) return null;
  const k = drAdd({type: T, pts: pend.pts});
  if (T === 'txt') drEditText(k, true);
  return k;
}
function drMoveAll(d, o, di, dp) {
  d.pts = o.pts.map(q => ({t: d.type === 'h' ? q.t : drShiftT(q.t, di), p: d.type === 'vl' || d.type === 'v' ? q.p : +(q.p + dp).toFixed(2)}));
}
function drMovePt(d, h, o, np) {
  const P = d.pts, dir = d.type === 'long' ? 1 : -1;
  switch (d.type) {
    case 'h': P[0].p = np.p; return;
    case 'vl': case 'v': P[0].t = np.t; return;
    case 'rect': if (h === 2) { P[0].t = np.t; P[1].p = np.p; return; } if (h === 3) { P[1].t = np.t; P[0].p = np.p; return; } break;
    case 'long': case 'short': {
      const e = P[0].p;
      if (h === 0) { const di = Math.round(chIdxOf(np.t) - chIdxOf(o.pts[0].t)), dp = np.p - o.pts[0].p; d.pts = o.pts.map(q => ({t: drShiftT(q.t, di), p: +(q.p + dp).toFixed(2)})); }
      else if (h === 1) P[1].p = dir * (e - np.p) > 0 ? np.p : +(e - dir * 0.01).toFixed(2); // the stop stays on its side of the entry
      else if (h === 2) P[2].p = dir * (np.p - e) > 0 ? np.p : +(e + dir * 0.01).toFixed(2);
      else if (h === 3 && chIdxOf(np.t) > chIdxOf(P[0].t)) P[1].t = P[2].t = np.t;
      return;
    }
  }
  P[h] = {t: np.t, p: np.p};
}
// The bars a profile drawing covers (between its two times, or from its time to the latest bar) and its profile.
function drVpRange(d) {
  const b = CH.bars, n = b.length; if (!n) return null;
  const ia = chIdxOf(d.pts[0].t), ib = d.type === 'avp' ? n - 1 : chIdxOf(d.pts[1].t);
  const a = clamp(Math.ceil(Math.min(ia, ib) - 1e-6), 0, n - 1), z = clamp(Math.floor(Math.max(ia, ib) + 1e-6), 0, n - 1);
  if (z < a) return null;
  const P = vpCalc(b, a, z, 24, 70); return P && {P, a, b: z};
}
// geometry in pixels, through the chart's current mapping (CH.geo)
const drX = t => CH.geo.x(chIdxOf(t)), drY = p => CH.geo.y(p);
function drLineAt(a, b, t) { const ia = chIdxOf(a.t), ib = chIdxOf(b.t); return ib === ia ? a.p : a.p + (b.p - a.p) * (chIdxOf(t) - ia) / (ib - ia); }
function drChan(d) { const [a, b, c] = d.pts, off = c.p - drLineAt(a, b, c.t); return [a, b, {t: a.t, p: a.p + off}, {t: b.t, p: b.p + off}]; }
function drDist(px, py, ax, ay, bx, by, mode) { // mode 0 segment, 1 ray from a through b, 2 infinite line
  const dx = bx - ax, dy = by - ay; let u = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1);
  if (mode === 0) u = clamp(u, 0, 1); else if (mode === 1) u = Math.max(0, u);
  return Math.hypot(ax + u * dx - px, ay + u * dy - py);
}
function drRR(d) { // the long/short box: quantity from the account and risk %, R:R, and what happened after the entry
  const [E, S, T] = d.pts, dir = d.type === 'long' ? 1 : -1, R = CH.rr, per = Math.abs(E.p - S.p) * R.mult;
  const qty = per > 0 ? Math.floor(R.acct * R.risk / 100 / per) : 0, rr = Math.abs(E.p - S.p) > 0 ? Math.abs(T.p - E.p) / Math.abs(E.p - S.p) : NaN;
  const b = CH.bars, i0 = Math.max(0, Math.ceil(chIdxOf(E.t) - 1e-6)), i1 = Math.min(b.length - 1, Math.floor(chIdxOf(S.t) + 1e-6));
  let out = d.vt ? d.tone : null;
  if (!d.vt) for (let i = i0 + 1; i <= i1 && !out; i++) { // the bar after the entry onward; a bar touching both counts as the stop
    const x = b[i];
    if (dir > 0 ? x.l <= S.p : x.h >= S.p) out = 'stop'; else if (dir > 0 ? x.h >= T.p : x.l <= T.p) out = 'target';
  }
  return {qty, rr, win: qty * Math.abs(T.p - E.p) * R.mult, loss: qty * per, out};
}
function drHandles(d) {
  const P = d.pts, G = CH.geo;
  switch (d.type) {
    case 'h': return [{x: G.plotW - 24, y: drY(P[0].p), h: 0}];
    case 'vl': return [{x: drX(P[0].t), y: G.mainH - 24, h: 0}];
    case 'v': case 'txt': return [];
    case 'fvp': case 'avp': { const r = drBox().get(d); if (!r) return []; const ym = r.y + r.h / 2; return P.map((q, h) => ({x: drX(q.t), y: ym, h})); }
    case 'rect': return [[P[0].t, P[0].p, 0], [P[1].t, P[1].p, 1], [P[0].t, P[1].p, 2], [P[1].t, P[0].p, 3]].map(([t, p, h]) => ({x: drX(t), y: drY(p), h}));
    case 'long': case 'short': { const x0 = drX(P[0].t), x1 = drX(P[1].t), xm = (x0 + x1) / 2; return [{x: x0, y: drY(P[0].p), h: 0}, {x: xm, y: drY(P[1].p), h: 1}, {x: xm, y: drY(P[2].p), h: 2}, {x: x1, y: drY(P[0].p), h: 3}]; }
  }
  return P.map((q, h) => ({x: drX(q.t), y: drY(q.p), h}));
}
const drBox = () => CH.drbox || (CH.drbox = new WeakMap()); // the last drawn box of each text or profile drawing on this chart, for clicking it
function drHitBody(d, px, py) {
  const P = d.pts, N = 6, sort = (a, b) => a < b ? [a, b] : [b, a];
  switch (d.type) {
    case 'h': return Math.abs(drY(P[0].p) - py) < N;
    case 'hr': return Math.abs(drY(P[0].p) - py) < N && px >= drX(P[0].t) - N;
    case 'vl': return Math.abs(drX(P[0].t) - px) < N;
    case 't': case 'ray': case 'xl': return drDist(px, py, drX(P[0].t), drY(P[0].p), drX(P[1].t), drY(P[1].p), d.type === 't' ? 0 : d.type === 'ray' ? 1 : 2) < N;
    case 'rect': {
      const [x1, x2] = sort(drX(P[0].t), drX(P[1].t)), [y1, y2] = sort(drY(P[0].p), drY(P[1].p));
      if (px < x1 - N || px > x2 + N || py < y1 - N || py > y2 + N) return false;
      return d.s.fill || px < x1 + N || px > x2 - N || py < y1 + N || py > y2 - N;
    }
    case 'ch': {
      const [a, b, a2, b2] = drChan(d), l1 = drDist(px, py, drX(a.t), drY(a.p), drX(b.t), drY(b.p), 0), l2 = drDist(px, py, drX(a2.t), drY(a2.p), drX(b2.t), drY(b2.p), 0);
      if (l1 < N || l2 < N) return true;
      const [x1, x2] = sort(drX(a.t), drX(b.t)); if (!d.s.fill || px < x1 || px > x2) return false;
      const t = chTimeAt(CH.geo.idxF(px)), [y1, y2] = sort(drY(drLineAt(a, b, t)), drY(drLineAt(a2, b2, t)));
      return py >= y1 && py <= y2;
    }
    case 'fib': { const [x1, x2] = sort(drX(P[0].t), drX(P[1].t)), [y1, y2] = sort(drY(P[0].p), drY(P[1].p)); return px >= x1 - N && px <= x2 + N && py >= y1 - N && py <= y2 + N; }
    case 'fvp': case 'avp': { const r = drBox().get(d); return !!r && px >= r.x - N && px <= r.x + r.w + N && py >= r.y - N && py <= r.y + r.h + N; }
    case 'txt': { const r = drBox().get(d); return !!r && px >= r.x - 4 && px <= r.x + r.w + 4 && py >= r.y - 4 && py <= r.y + r.h + 4; }
    case 'long': case 'short': { const [x1, x2] = sort(drX(P[0].t), drX(P[1].t)), [y1, y2] = sort(drY(P[1].p), drY(P[2].p)); return px >= x1 && px <= x2 && py >= y1 && py <= y2; }
    case 'v': { const a = chAvwap(P[0].t), i = clamp(Math.round(CH.geo.idxF(px)), 0, CH.bars.length - 1); return a?.[i] != null && Math.abs(drY(a[i]) - py) < N; }
  }
  return false;
}
// What's under the cursor: a handle of the selected drawing (h ≥ 0) or a drawing's body (h = -1).
function drHit(px, py) {
  if (!CH.geo || CH.hideDr) return null;
  const dr = chDraws(), s = CH.sel != null ? dr[CH.sel] : null;
  if (s && !s.lock) for (const q of drHandles(s)) if (Math.hypot(q.x - px, q.y - py) < 7) return {k: CH.sel, h: q.h};
  for (let k = dr.length - 1; k >= 0; k--) if (drHitBody(dr[k], px, py)) return {k, h: -1};
  return null;
}
// Draws every drawing (and the one being placed); returns the price-axis tags they want.
function drDrawAll(g, o) {
  const {plotW, mainH, line} = o, tags = [], sb = CH.calc?.st?.boxes || [];
  if (CH.hideDr && !sb.length) return tags;
  const list = CH.hideDr ? [] : chDraws().map((d, k) => [d, k]);
  for (const d of sb) { const x0 = drX(d.pts[0].t), x1 = drX(d.pts[1].t); if (x1 >= 0 && x0 <= plotW) list.unshift([d, -2]); } // a strategy's trades, under your drawings
  if (!CH.hideDr && CH.pend && CH.hover && CH.hover.y < mainH && CH.hover.x < plotW) { // the drawing being placed follows the cursor
    const q = drPoint(CH.hover.x, CH.hover.y), pts = [...CH.pend.pts, q], T = CH.pend.type;
    if (pts.length === 2 && T === 'ch') pts.push(q);
    if (pts.length === DR[T].n) list.push([{type: T, pts, s: drDef(T), txt: ''}, -1]);
    else if (pts.length === 2) list.push([{type: 't', pts, s: {...drDef(T), dash: 1}}, -1]);
  }
  const big = 1e4, ext = (ax, ay, bx, by, back) => { const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1; return [back ? ax - dx / l * big : ax, back ? ay - dy / l * big : ay, bx + dx / l * big, by + dy / l * big]; };
  for (const [d, k] of list) {
    const P = d.pts, s = d.s, sel = k >= 0 && CH.sel === k;
    g.strokeStyle = s.c; g.lineWidth = s.w + (sel ? 0.6 : 0); g.setLineDash(DR_DASH[s.dash]);
    const seg = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
    switch (d.type) {
      case 'h': { const yy = Math.round(drY(P[0].p)) + 0.5; seg(0, yy, plotW, yy); tags.push({p: P[0].p, c: s.c}); break; }
      case 'hr': { const yy = Math.round(drY(P[0].p)) + 0.5; seg(drX(P[0].t), yy, plotW, yy); tags.push({p: P[0].p, c: s.c}); break; }
      case 'vl': { const xx = Math.round(drX(P[0].t)) + 0.5; seg(xx, 0, xx, mainH); break; }
      case 't': seg(drX(P[0].t), drY(P[0].p), drX(P[1].t), drY(P[1].p)); break;
      case 'ray': case 'xl': { const e = ext(drX(P[0].t), drY(P[0].p), drX(P[1].t), drY(P[1].p), d.type === 'xl'); seg(...e); break; }
      case 'rect': {
        const x1 = drX(P[0].t), y1 = drY(P[0].p), x2 = drX(P[1].t), y2 = drY(P[1].p);
        if (s.fill) { g.fillStyle = hexA(s.c, .14); g.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)); }
        g.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)); break;
      }
      case 'ch': {
        const [a, b, a2, b2] = drChan(d), pt = q => [drX(q.t), drY(q.p)];
        if (s.fill) { g.fillStyle = hexA(s.c, .1); g.beginPath(); g.moveTo(...pt(a)); g.lineTo(...pt(b)); g.lineTo(...pt(b2)); g.lineTo(...pt(a2)); g.closePath(); g.fill(); }
        seg(...pt(a), ...pt(b)); seg(...pt(a2), ...pt(b2));
        g.setLineDash([4, 4]); g.lineWidth = 1; seg(drX(a.t), drY((a.p + a2.p) / 2), drX(b.t), drY((b.p + b2.p) / 2)); break;
      }
      case 'fib': {
        const x1 = Math.min(drX(P[0].t), drX(P[1].t)), x2 = Math.max(drX(P[0].t), drX(P[1].t)), lv = L => P[1].p + (P[0].p - P[1].p) * L; // level 1 at the first click, 0 at the second
        g.setLineDash([]); g.font = '10.5px Inter, system-ui, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'bottom';
        FIB.forEach(([L, c], j) => {
          const yy = drY(lv(L));
          if (s.fill && j) { const yp = drY(lv(FIB[j - 1][0])); g.fillStyle = hexA(c, .07); g.fillRect(x1, Math.min(yy, yp), x2 - x1, Math.abs(yy - yp)); }
          g.strokeStyle = c; g.lineWidth = s.w; seg(x1, yy, x2, yy);
          g.fillStyle = c; g.fillText(`${L} (${chFmt(lv(L))})`, x1 + 3, yy - 2);
        });
        g.strokeStyle = hexA(s.c, .6); g.setLineDash([3, 3]); g.lineWidth = 1; seg(drX(P[0].t), drY(P[0].p), drX(P[1].t), drY(P[1].p));
        g.textBaseline = 'middle'; break;
      }
      case 'txt': {
        const fs = 11 + s.w * 2, txt = d.txt || (k < 0 ? 'Text' : ''), x0 = drX(P[0].t), y0 = drY(P[0].p);
        g.font = `600 ${fs}px Inter, system-ui, sans-serif`; g.textAlign = 'left'; g.textBaseline = 'middle';
        const w = g.measureText(txt).width; drBox().set(d, {x: x0, y: y0 - fs / 2 - 2, w, h: fs + 4});
        if (sel) { g.fillStyle = thc('ink', .08); g.fillRect(x0 - 3, y0 - fs / 2 - 3, w + 6, fs + 6); }
        g.fillStyle = s.c; g.fillText(txt, x0, y0); g.font = '11px Inter, system-ui, sans-serif'; break;
      }
      case 'long': case 'short': {
        const [E, S, T] = P, x0 = drX(E.t), x1 = drX(S.t), ye = drY(E.p), ys = drY(S.p), yt = drY(T.p), w = x1 - x0, r = drRR(d), dir = d.type === 'long' ? 1 : -1;
        g.setLineDash([]); g.fillStyle = 'rgba(58,211,122,.16)'; g.fillRect(x0, Math.min(ye, yt), w, Math.abs(yt - ye));
        g.fillStyle = 'rgba(255,84,112,.16)'; g.fillRect(x0, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.strokeStyle = thc('soft', .7); g.lineWidth = 1; seg(x0, ye, x1, ye);
        if (d.vt && !d.live && Math.abs(w) < 150) { g.strokeStyle = r.out === 'target' ? 'rgba(22,163,74,.8)' : r.out === 'stop' ? 'rgba(220,38,38,.8)' : thc('soft', .5); g.strokeRect(x0, Math.min(ys, yt), w, Math.abs(yt - ys)); break; } // too narrow for its labels
        g.font = '600 11px Inter, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
        const pct = v => signPct(v / E.p * 100, 2), lab = (txt, yy, bg) => { const tw = g.measureText(txt).width + 12, cx = clamp(x0 + w / 2, tw / 2 + 2, plotW - tw / 2 - 2); g.fillStyle = bg; g.fillRect(cx - tw / 2, yy - 9, tw, 18); g.fillStyle = '#fff'; g.fillText(txt, cx, yy); }; // kept inside the plot
        lab(`${d.tname || 'Target'} +${chFmt(Math.abs(T.p - E.p))} (${pct(Math.abs(T.p - E.p))}) · +${money(r.win, 0)}`, yt + (yt < ye ? -11 : 11), 'rgba(22,163,74,.9)');
        lab(`Stop −${chFmt(Math.abs(E.p - S.p))} (${pct(-Math.abs(E.p - S.p))}) · −${money(r.loss, 0)}`, ys + (ys > ye ? 11 : -11), 'rgba(220,38,38,.9)');
        lab(`${d.type === 'long' ? 'Long' : 'Short'} · Qty ${r.qty}${r.qty ? '' : ' ⚠'} · R:R ${Number.isFinite(r.rr) ? r.rr.toFixed(2) : '—'}${d.vt ? ` · ${d.res}` : r.out ? ` · hit ${r.out}` : ''}`, ye, r.out === 'target' ? 'rgba(22,163,74,.95)' : r.out === 'stop' ? 'rgba(220,38,38,.95)' : 'rgba(58,67,115,.95)');
        g.font = '11px Inter, system-ui, sans-serif';
        if (!d.vt || d.live) tags.push({p: T.p, c: '#16a34a'}, {p: S.p, c: '#dc2626'}, {p: E.p, c: thc('line3'), fg: thc('hi')});
        break;
      }
      case 'fvp': case 'avp': { // volume (or time) at price between two bars, or from one bar to the latest
        const r = drVpRange(d); if (!r) { drBox().delete(d); break; }
        const {P, a, b} = r, x1 = o.x(a) - CH.geo.bw / 2, x2 = o.x(b) + CH.geo.bw / 2, yt = drY(P.lo + P.rows * P.st), yb = drY(P.lo), top = Math.min(yt, yb), hh = Math.abs(yb - yt);
        drBox().set(d, {x: x1, y: top, w: x2 - x1, h: hh, P});
        g.setLineDash([]);
        if (s.fill) { g.fillStyle = hexA(s.c, .05); g.fillRect(x1, top, x2 - x1, hh); }
        g.strokeStyle = hexA(s.c, sel ? .9 : .45); g.setLineDash([3, 3]); seg(x1, top, x1, top + hh); seg(x2, top, x2, top + hh); g.setLineDash([]);
        vpPaint(g, P, s.c, x1, (x2 - x1) * 0.7, 1, x1, x2);
        if (sel) {
          g.font = '10.5px Inter, system-ui, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'bottom'; g.fillStyle = s.c;
          g.fillText(`${P.vol ? 'Volume' : 'Time'} profile · ${b - a + 1} bars · POC ${chFmt(P.pocPx)} · VA ${chFmt(P.val)}–${chFmt(P.vah)}`, x1 + 3, top < 48 ? top + 15 : top - 3); // inside the box when the legend is above it
          g.textBaseline = 'middle'; g.font = '11px Inter, system-ui, sans-serif';
        }
        tags.push({p: P.pocPx, c: s.c}); break;
      }
      case 'v': {
        const a = chAvwap(P[0].t); if (!a) break;
        g.setLineDash([]); line(a, s.c, sel ? s.w + 1.4 : s.w + 0.6);
        const i = a.findIndex(v => v != null); g.fillStyle = s.c; g.beginPath(); g.arc(o.x(i), drY(a[i]), sel ? 4 : 3, 0, 7); g.fill();
        tags.push({p: a[a.length - 1], c: s.c}); break;
      }
    }
    g.setLineDash([]); g.lineWidth = 1;
    if (sel && !d.lock) for (const q of drHandles(d)) { g.fillStyle = thc('panel'); g.strokeStyle = d.type === 'long' || d.type === 'short' ? thc('text') : s.c; g.lineWidth = 1.5; g.beginPath(); g.arc(q.x, q.y, 4.5, 0, 7); g.fill(); g.stroke(); g.lineWidth = 1; }
  }
  return tags;
}
// The selected drawing's toolbar: style, and for long/short the account settings and the builder hand-off.
function chDtbRender() {
  const el = $('#chDtb'); if (!el) return;
  const d = CH.sel != null && !CH.hideDr ? chDraws()[CH.sel] : null;
  if (!d) { el.hidden = true; el.innerHTML = ''; return; }
  const s = d.s, pos = d.type === 'long' || d.type === 'short', sel = (k, opts, v) => `<select data-dt="${k}">${opts.map(([val, l]) => `<option value="${val}"${val === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  el.innerHTML = `<span class="dtb-n">${DR[d.type].name}</span>
    ${pos ? `<label title="Account size">Account $<input type="number" min="1" step="any" data-rr="acct" value="${CH.rr.acct}"></label><label title="Risk per trade, % of the account">Risk %<input type="number" min="0.01" step="0.1" data-rr="risk" value="${CH.rr.risk}"></label>
      <label title="Dollars per point for one unit: 1 for shares or an index, 100 for an option contract">$/pt<input type="number" min="0.0001" step="any" data-rr="mult" value="${CH.rr.mult}"></label>
      <button class="btn xs blue" data-dta="builder" title="Opens a debit spread from the entry to the target in the builder. Nothing is sent.">Open in builder</button>`
      : `<input type="color" data-dt="c" value="${s.c}" title="Color" aria-label="Color">${d.type === 'fib' || d.type === 'txt' ? '' : sel('dash', [[0, 'Solid'], [1, 'Dashed'], [2, 'Dotted']], s.dash)}
      ${sel('w', [1, 2, 3, 4].map(w => [w, d.type === 'txt' ? ['S', 'M', 'L', 'XL'][w - 1] : `${w}px`]), s.w)}${['rect', 'ch', 'fib'].includes(d.type) ? `<label class="chk"><input type="checkbox" data-dt="fill"${s.fill ? ' checked' : ''}> Fill</label>` : ''}
      ${d.type === 'txt' ? '<button class="btn xs" data-dta="text">Edit text</button>' : ''}`}
    <button class="ci-x" data-dta="lock" title="${d.lock ? 'Unlock' : 'Lock in place'}">${d.lock ? '&#128274;' : '&#128275;'}</button><button class="ci-x" data-dta="clone" title="Clone">&#10697;</button><button class="ci-x" data-dta="del" title="Delete (Del)">&times;</button>`;
  el.hidden = false;
}
function chDtbChange(e) {
  const el = e.target, d = CH.sel != null ? chDraws()[CH.sel] : null; if (!d) return;
  if (el.dataset.rr) { const v = +el.value; if (v > 0) { CH.rr[el.dataset.rr] = v; chSave(); chRedraw(); } return; }
  const k = el.dataset.dt; if (!k) return;
  drBefore();
  d.s[k] = k === 'fill' ? el.checked : k === 'c' ? (HEX6.test(el.value) ? el.value : d.s.c) : +el.value;
  CH.drawDef[d.type] = {...d.s}; // the next drawing of this kind starts the same way
  chSave(); chRedraw();
}
function drAct(a, k = CH.sel) {
  const list = chDraws(), d = list[k]; if (!d) return;
  if (a === 'del') { drBefore(); list.splice(k, 1); CH.sel = null; }
  else if (a === 'lock') { drBefore(); if (d.lock) delete d.lock; else d.lock = true; }
  else if (a === 'clone') { drBefore(); const c = JSON.parse(JSON.stringify(d)); drMoveAll(c, d, 3, 0); delete c.lock; c.id = newId(); list.push(c); CH.sel = list.length - 1; }
  else if (a === 'alert') { if (!AL_DRAW.has(d.type)) return; chSave(); return alAdd({sym: CH.sym, did: d.id}); }
  else if (a === 'opt') return chOptimize(d.pts[2].p);
  else if (a === 'front' || a === 'back') { drBefore(); list.splice(k, 1); if (a === 'front') list.push(d); else list.unshift(d); CH.sel = a === 'front' ? list.length - 1 : 0; }
  else if (a === 'text') return drEditText(k, false);
  else if (a === 'builder') return drBuilder(d);
  chSave(); chDtbRender(); chRedraw();
}
// Editing a text drawing in place; an empty text is removed.
function drEditText(k, fresh) {
  const d = chDraws()[k], G = CH.geo, wrap = $('#chWrap'); if (!d || !G || !wrap) return;
  if (!fresh) drBefore();
  const inp = document.createElement('input'); inp.className = 'dr-txt'; inp.value = d.txt || ''; inp.maxLength = 200; inp.placeholder = 'Text';
  inp.style.left = drX(d.pts[0].t) + 'px'; inp.style.top = (drY(d.pts[0].p) - 14) + 'px'; inp.style.color = d.s.c;
  wrap.append(inp); inp.focus(); inp.select();
  let done = false;
  const fin = keep => {
    if (done) return; done = true;
    const v = inp.value.trim(), i = chDraws().indexOf(d); inp.remove();
    if (i < 0) return;
    if (keep && v) d.txt = v;
    else if (!d.txt || (keep && !v)) { chDraws().splice(i, 1); CH.sel = null; if (fresh) CH.hist.u.pop(); }
    chSave(); chDtbRender(); chRedraw();
  };
  inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') fin(true); else if (e.key === 'Escape') fin(false); });
  inp.addEventListener('blur', () => fin(true));
}
// A long/short box as an option trade to look at: a call (long) or put (short) debit spread from the entry strike to the
// target strike on the nearest expiration. Only the builder opens; nothing is sent to Tradier.
function drBuilder(d) {
  const long = d.type === 'long', kind = long ? 'C' : 'P', exp = at16(new Date());
  pendingLegs = {name: `Chart ${long ? 'long' : 'short'}: ${long ? 'call' : 'put'} debit spread`,
    legs: [{id: ++legSeq, kind, side: 1, qty: 1, K: d.pts[0].p, exp, iv: 0, cost: 0}, {id: ++legSeq, kind, side: -1, qty: 1, K: d.pts[2].p, exp, iv: 0, cost: 0}]};
  go(`#/build/custom/${chUnderlying()}`);
}

/* mouse: pan, zoom, scale the price axis, draw, select, move and delete drawings */
function chHit(px, py) { const r = drHit(px, py); return r ? r.k : null; }
function chPointer(cv) {
  let drag = null;
  const on = (type, fn, opt) => cv.addEventListener(type, e => {
    const p = LY.panes.find(q => q.el?.chCv === cv); if (!p) return;
    if (type === 'pointerdown' || type === 'contextmenu' || type === 'dblclick') chActivate(p);
    return chWith(p, () => fn(e));
  }, opt);
  const at = e => { const r = cv.getBoundingClientRect(); return {x: e.clientX - r.left, y: e.clientY - r.top}; };
  const idxAt = xx => CH.geo.idxF(xx);
  on('pointerdown', e => {
    const G = CH.geo; if (!G || e.button !== 0) return;
    const {x, y} = at(e);
    cv.setPointerCapture(e.pointerId);
    chMenuClose();
    if (x > G.plotW) { drag = {kind: 'scale', y0: y, lo: G.lo, hi: G.hi}; return; }
    if (y < G.mainH && (e.shiftKey || CH.tool === 'm')) { // measure: Shift+drag, or the ruler tool
      const pt = {t: Math.round(chTimeAt(idxAt(x))), p: G.pAt(y)};
      CH.meas = {a: pt, b: {...pt}}; drag = {kind: 'meas'};
      return chRedraw();
    }
    if (CH.meas) CH.meas = null;
    if (y < G.mainH && CH.tool === 'replay') { rpBegin(Math.round(idxAt(x))); return; }
    if (y < G.mainH && DR[CH.tool]) { if (CH.bars.length) { CH.hideDr = false; drPlace(drPoint(x, y, e)); } return chRedraw(); }
    const hit = y < G.mainH ? drHit(x, y) : null;
    const was = CH.sel; CH.sel = hit ? hit.k : null;
    if (CH.sel !== was) chDtbRender();
    if (hit && !chDraws()[hit.k].lock) {
      drBefore();
      let d = chDraws()[hit.k], cloned = false;
      if ((e.ctrlKey || e.altKey) && hit.h < 0) { d = JSON.parse(JSON.stringify(d)); d.id = newId(); chDraws().push(d); CH.sel = chDraws().length - 1; cloned = true; } // Ctrl/Alt+drag clones
      drag = {kind: hit.h >= 0 ? 'pt' : 'move', d, h: hit.h, o: JSON.parse(JSON.stringify(d)), x0: x, y0: y, moved: false, cloned};
    } else drag = {kind: 'pan', x0: x, y0: y, right: CH.view.right, lo: G.lo, hi: G.hi};
    chRedraw();
  });
  on('pointermove', e => {
    const {x, y} = at(e), G = CH.geo; if (!G) return;
    CH.hover = {x, y, busy: !!drag};
    if (drag?.kind === 'pan') {
      CH.view.right = drag.right - (x - drag.x0) / G.bw;
      if (!CH.auto) { const dp = (G.inv ? -1 : 1) * (y - drag.y0) / (G.mainH - 12) * (drag.hi - drag.lo); CH.y = {lo: drag.lo + dp, hi: drag.hi + dp}; }
    } else if (drag?.kind === 'meas') {
      CH.meas.b = {t: Math.round(chTimeAt(idxAt(x))), p: G.pAt(clamp(y, 0, G.mainH))};
    } else if (drag?.kind === 'scale') {
      const f = Math.exp((y - drag.y0) * 0.006), mid = (drag.lo + drag.hi) / 2, half = (drag.hi - drag.lo) / 2 * f;
      CH.auto = false; CH.y = {lo: mid - half, hi: mid + half};
    } else if (drag?.kind === 'move' || drag?.kind === 'pt') {
      if (Math.hypot(x - drag.x0, y - drag.y0) < 3 && !drag.moved) return;
      if (drag.kind === 'pt') drMovePt(drag.d, drag.h, drag.o, drPoint(x, clamp(y, 0, G.mainH), e));
      else drMoveAll(drag.d, drag.o, Math.round((x - drag.x0) / G.bw), G.pAt(y) - G.pAt(drag.y0));
      drag.moved = true;
    }
    const over = !drag && y < G.mainH && x < G.plotW ? drHit(x, y) : null;
    cv.style.cursor = x > G.plotW ? 'ns-resize' : CH.tool ? 'crosshair' : drag?.kind === 'pan' ? 'grabbing' : drag ? 'move' : over ? (over.h >= 0 ? 'pointer' : 'move') : 'crosshair';
    chRedraw();
  });
  const end = () => {
    if (drag?.kind === 'move' || drag?.kind === 'pt') {
      if (!drag.moved) { if (drag.cloned) { chDraws().pop(); CH.sel = null; } CH.hist.u.pop(); } // a click, not a drag: nothing changed
      chSave(); chDtbRender();
    }
    if (drag?.kind === 'meas' && CH.tool === 'm') { CH.tool = null; chToolbar(); }
    drag = null;
  };
  on('pointerup', end); on('pointercancel', end);
  on('pointerleave', () => { if (!drag) { CH.hover = null; chRedraw(); } });
  on('wheel', e => {
    const G = CH.geo; if (!G) return;
    e.preventDefault();
    const mx = Math.min(at(e).x, G.plotW), f = e.deltaY > 0 ? 1.12 : 1 / 1.12, ia = idxAt(mx); // keep the bar under the mouse in place
    const n = clamp(CH.view.n * f, 10, Math.max(40, CH.bars.length * 1.6));
    CH.view.right = ia - 0.5 + (G.plotW - mx) / (G.plotW / n); CH.view.n = n;
    chRedraw();
  }, {passive: false});
  on('dblclick', e => {
    const {x, y} = at(e); if (!CH.geo) return;
    if (x > CH.geo.plotW) { CH.auto = true; return chRedraw(); }
    const hit = y < CH.geo.mainH ? drHit(x, y) : null;
    if (hit && chDraws()[hit.k].type === 'txt') drEditText(hit.k, false);
  });
  on('contextmenu', e => {
    const {x, y} = at(e), hit = CH.geo && y < CH.geo.mainH && x < CH.geo.plotW ? chHit(x, y) : null;
    e.preventDefault();
    if (hit != null) { CH.sel = hit; chDtbRender(); chRedraw(); }
    chMenuOpen(x, y, hit);
  });
}
/* the chart's right-click menus: one for the price axis, one for the chart */
function chMenuClose() { const el = $('#chMenu'); if (el && !el.hidden) { el.hidden = true; el.innerHTML = ''; } }
function chMenuOpen(px, py, hit) {
  const el = $('#chMenu'), G = CH.geo, I = CH.ind; if (!el || !G) return;
  const it = (act, label, on) => `<button data-cm="${act}" role="${on == null ? 'menuitem' : 'menuitemcheckbox'}"${on != null ? ` aria-checked="${!!on}"` : ''}><i>${on ? '&#10003;' : ''}</i>${label}</button>`, sep = '<hr>';
  const tail = [it('table', 'Table of bars…'), it('snap', 'Save snapshot (PNG)'), it('snapcopy', 'Copy snapshot'), sep, it('reset', 'Reset chart view')];
  let items;
  if (px > G.plotW) items = [it('auto', 'Auto-fit to the bars'), sep, it('scale:lin', 'Regular scale', I.scale === 'lin'), it('scale:pct', 'Percent scale', I.scale === 'pct'),
    it('scale:log', 'Logarithmic scale', I.scale === 'log'), it('inv', 'Invert scale', I.inv), sep, it('ba', 'Bid and ask lines', I.ba), it('cd', 'Countdown to bar close', I.cd)];
  else if (py < G.mainH) {
    const p = G.pAt(py); CH.menuP = p;
    const d = hit != null ? chDraws()[hit] : null;
    items = [...(d ? [...(d.type === 'long' || d.type === 'short' ? [it('dr:builder:' + hit, 'Open in builder'), ...(chOcc() ? [] : [it('dr:opt:' + hit, `&#127919; Find trades to its target (${chFmt(d.pts[2].p)})`)])] : []), ...(d.type === 'txt' ? [it('dr:text:' + hit, 'Edit text')] : []),
      ...(AL_DRAW.has(d.type) ? [it('dr:alert:' + hit, '&#128276; Add alert on this line')] : []),
      it('dr:clone:' + hit, 'Clone'), it('dr:lock:' + hit, d.lock ? 'Unlock' : 'Lock in place'), it('dr:front:' + hit, 'Bring to front'), it('dr:back:' + hit, 'Send to back'), it('dr:del:' + hit, 'Delete drawing'), sep] : []),
      ...(chOcc() ? [] : [it('opt', `&#127919; Find trades to ${chFmt(p)}`)]), it('alert', `&#128276; Add alert at ${chFmt(p)}`), it('copy', `Copy price ${chFmt(p)}`), it('hline', `Horizontal line at ${chFmt(p)}`), sep, ...tail];
  } else items = tail;
  el.innerHTML = items.join(''); el.hidden = false;
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = clamp(px, 4, G.W - w - 4) + 'px'; el.style.top = clamp(py, 4, G.H - h - 4) + 'px';
  el.querySelector('button')?.focus();
}
function chMenuAct(a) {
  const I = CH.ind;
  chMenuClose();
  if (a === 'auto') CH.auto = true;
  else if (a.startsWith('scale:')) { I.scale = a.slice(6); CH.auto = true; chSave(); }
  else if (a === 'inv' || a === 'ba' || a === 'cd') { I[a] = !I[a]; chSave(); }
  else if (a.startsWith('dr:')) { const [, act, k] = a.split(':'); return drAct(act, +k); }
  else if (a === 'opt') return chOptimize(CH.menuP);
  else if (a === 'alert') return alAdd({sym: CH.sym, level: +CH.menuP.toFixed(2), dir: CH.menuP >= (CH.bars[CH.bars.length - 1]?.c ?? 0) ? 'up' : 'down'});
  else if (a === 'copy') { const v = CH.menuP.toFixed(2); navigator.clipboard?.writeText(v).then(() => toast(`Copied ${v}`), () => toast(`Couldn't copy. The price is ${v}`)); }
  else if (a === 'hline') { drBefore(); chDraws().push({type: 'h', pts: [{t: 0, p: +CH.menuP.toFixed(2)}], s: drDef('h')}); CH.hideDr = false; chSave(); chToolbar(); }
  else if (a === 'table') return chTable();
  else if (a === 'snap' || a === 'snapcopy') return chSnapshot(a === 'snapcopy');
  else if (a === 'reset') { chFit(); CH.auto = true; }
  chRedraw();
}
// The measure box: price change and %, bars and time between two points. It isn't saved; a click clears it.
function chMeasure(g, m, o) {
  const {x, y} = o, ia = chIdxOf(m.a.t), ib = chIdxOf(m.b.t), xa = x(ia), xb = x(ib), ya = y(m.a.p), yb = y(m.b.p);
  const d = m.b.p - m.a.p, up = d >= 0, col = up ? CHC.bid : CHC.ask, mx = (xa + xb) / 2, my = (ya + yb) / 2;
  g.fillStyle = hexA(col, .14); g.fillRect(Math.min(xa, xb), Math.min(ya, yb), Math.abs(xb - xa), Math.abs(yb - ya));
  g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath(); g.moveTo(mx, ya); g.lineTo(mx, yb); g.moveTo(xa, my); g.lineTo(xb, my); g.stroke(); g.lineWidth = 1;
  const bars = Math.round(ib - ia), mins = Math.round(Math.abs(m.b.t - m.a.t) / 6e4), dd = Math.floor(mins / 1440), hh = Math.floor(mins % 1440 / 60), mm = mins % 60;
  const span = [dd && dd + 'd', hh && hh + 'h', (mm || !(dd || hh)) && !dd && mm + 'm'].filter(Boolean).join(' ');
  const lines = [`${up ? '+' : ''}${chFmt(d)} (${signPct(m.a.p ? d / m.a.p * 100 : 0, 2)})`, `${bars} bar${Math.abs(bars) === 1 ? '' : 's'}, ${span}`];
  g.font = '600 11.5px Inter, system-ui, sans-serif';
  const w = Math.max(...lines.map(l => g.measureText(l).width)) + 18, bh = 38, lx = clamp(mx - w / 2, 4, o.plotW - w - 4);
  const ly = clamp(up ? Math.min(ya, yb) - bh - 6 : Math.max(ya, yb) + 6, 4, o.mainH - bh - 4);
  g.fillStyle = col; g.beginPath(); g.roundRect ? g.roundRect(lx, ly, w, bh, 5) : g.rect(lx, ly, w, bh); g.fill();
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; lines.forEach((l, k) => g.fillText(l, lx + w / 2, ly + 11 + k * 16));
  g.font = '11px Inter, system-ui, sans-serif';
}
// Time left in the newest bar (bars count from 9:30 and the session ends at 4:00 pm New York), or null.
function chCountdown(last) {
  const mins = CH_TF[CH.tf][1], now = Date.now();
  let end;
  if (mins) { end = last.t + mins * 6e4; const close = +nyTime(new Date(last.t), 16); if (!last.e.fx && !CH.ind.ext && last.t < close) end = Math.min(end, close); }
  else if (CH.tf === 'D' && last.e.fx) end = last.t + DAY; // the FX day ends at the 5 pm New York close
  else if (CH.tf === 'D') { const e = etInfo(now); if (e.date !== last.e.date || e.min < 570 || e.min >= 960) return null; end = +nyTime(new Date(), 16); }
  else return null;
  if (now < last.t || now >= end) return null;
  const s = Math.floor((end - now) / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), p2 = v => String(v).padStart(2, '0');
  return `${h ? h + ':' + p2(m) : p2(m)}:${p2(s % 60)}`;
}
const chDl = (blob, name) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
// A table of the loaded bars, newest first, with a CSV download of all of them.
function chTable() {
  let el = $('#chTable');
  if (!el) {
    el = document.createElement('div'); el.className = 'modal-back'; el.id = 'chTable'; document.body.append(el);
    el.addEventListener('click', e => {
      if (e.target === el || e.target.closest('[data-ctb="close"]')) el.classList.remove('open');
      if (e.target.closest('[data-ctb="csv"]')) chDl(new Blob(['time,open,high,low,close,volume\n' + CH.bars.map(b => [new Date(b.t).toISOString(), b.o, b.h, b.l, b.c, b.v].join(',')).join('\n')], {type: 'text/csv'}), `${CH.sym}-${CH.tf}.csv`);
    });
  }
  const b = CH.bars, n = Math.min(500, b.length), intra = chIntraday(), rows = [];
  for (let i = b.length - 1; i >= b.length - n; i--) {
    const x = b[i], p = b[i - 1], d = new Date(x.t), ch = p ? (x.c / p.c - 1) * 100 : null;
    rows.push(`<tr><td>${ymd(d)}${intra ? ' ' + d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false}) : ''}</td><td>${chFmt(x.o)}</td><td>${chFmt(x.h)}</td><td>${chFmt(x.l)}</td><td>${chFmt(x.c)}</td>
      <td class="${ch == null ? '' : ch >= 0 ? 'up' : 'dn'}">${ch == null ? '—' : signPct(ch, 2)}</td><td>${x.v ? compact(x.v) : '—'}</td></tr>`);
  }
  el.innerHTML = `<div class="modal ctb" role="dialog" aria-label="Table of bars"><div class="modal-head"><h3>${esc(CH.sym)} · ${CH.tf} bars</h3><button class="x" data-ctb="close" aria-label="Close">&times;</button></div>
    <div class="modal-body"><div class="ctb-wrap"><table class="ct-tbl"><thead><tr><th>Time</th><th>Open</th><th>High</th><th>Low</th><th>Close</th><th>Change</th><th>Volume</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
    <div class="sv-btns"><button class="btn sm blue" data-ctb="csv">Download CSV (${b.length} bars)</button><span class="muted">Newest ${n} of ${b.length} bars shown. Times are your local time.</span></div></div></div>`;
  el.classList.add('open');
}
// The chart as a PNG, with the symbol and latest values written on it (the legend is HTML, so it's drawn in here).
async function chSnapshot(copy) {
  const cv = $('#chCv'); if (!cv) return;
  const dpr = devicePixelRatio || 1, out = document.createElement('canvas'); out.width = cv.width; out.height = cv.height;
  const g = out.getContext('2d'); g.fillStyle = thc('bg'); g.fillRect(0, 0, out.width, out.height); g.drawImage(cv, 0, 0); g.scale(dpr, dpr);
  g.textBaseline = 'top'; g.fillStyle = thc('text');
  [...$('#chLegend').children].slice(0, 2).map(d => d.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).forEach((l, k) => { g.font = k ? '12px Inter, system-ui, sans-serif' : '600 13px Inter, system-ui, sans-serif'; g.fillText(l, 10, 8 + k * 19); });
  g.font = '11px Inter, system-ui, sans-serif'; g.fillStyle = thc('muted', .75); g.textBaseline = 'bottom'; g.fillText(`StrikeLab · ${new Date().toLocaleString()}`, 10, out.height / dpr - 30);
  const blob = await new Promise(r => out.toBlob(r, 'image/png'));
  if (!blob) return toast('Couldn\'t make the snapshot');
  if (copy) { try { await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]); toast('Chart copied'); } catch { toast('This browser couldn\'t copy the image. Use Save snapshot instead.', 4000); } return; }
  chDl(blob, `${CH.sym}-${CH.tf}-${ymd(new Date())}.png`); toast('Snapshot saved');
}
function chKey(e) {
  if (!$('#chCv') || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) return false;
  if (e.key === 'Escape' && !$('#chMenu').hidden) { chMenuClose(); return true; }
  if (CH.replay && e.key === 'ArrowRight') { rpStep(e.shiftKey); return true; }
  if (WL.open && !CH.replay && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.ctrlKey && !e.metaKey && !e.altKey) return wlStep(e.key === 'ArrowDown' ? 1 : -1);
  if (e.key.toLowerCase() === 'w' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { wlToggle(); return true; }
  if (CH.replay && e.key === ' ') { CH.replay.play ? rpPause() : rpPlay(); return true; }
  if (e.key === 'Escape' && (CH.tool || CH.pend || CH.meas)) { CH.tool = null; CH.pend = null; CH.meas = null; chToolbar(); chRedraw(); return true; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && CH.sel != null && chDraws()[CH.sel]) { drAct('del'); return true; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { drUndo(false); return true; }
    if (k === 'y' || (k === 'z' && e.shiftKey)) { drUndo(true); return true; }
  }
  if (e.key === 'Escape' && CH.sel != null) { CH.sel = null; chDtbRender(); chRedraw(); return true; }
  return false;
}

/* ============ order ticket ============ */
const TK = {n: 1, sign: 1, price: 0, duration: 'day', reverse: false, account: null, preview: null, err: null, done: null, busy: false, ack: false, at: null};
const canTrade = () => !!(LIVE.on && LIVE.status?.trading?.enabled && B.q?.live);
const gcdi = (a, b) => b ? gcdi(b, a % b) : a;
const fmtNet = v => v >= 0 ? `${money(v, 2)} debit` : `${money(-v, 2)} credit`;

// The builder's legs as order legs, reduced to the smallest whole ratio (2 + 2 contracts -> 1:1 spread x 2).
// Closed and excluded legs stay out of the order.
function ticketLegs() {
  const legs = B.legs.filter(isOpen), flip = TK.reverse ? -1 : 1;
  if (!legs.length) return {error: 'Add a position first.'};
  if (legs.length > 4) return {error: 'Tradier accepts at most 4 legs in one order.'};
  if (legs.some(l => l.kind === 'S')) {
    if (legs.length > 1) return {error: 'Orders that mix shares and options aren’t supported yet. Place the stock and the options separately.'};
    return {equity: true, g: Math.round(legs[0].qty * 100), mult: 1, legs: [{kind: 'S', side: legs[0].side * flip, ratio: 1, bid: B.q.bid, ask: B.q.ask, label: `${B.q.sym} shares`}]};
  }
  if (legs.some(l => !Number.isInteger(l.qty))) return {error: 'Option quantities must be whole contracts.'};
  if (legs.some(l => !l.quote?.symbol)) return {error: 'Some legs don’t have a live quote yet. Wait a moment for prices to load.'};
  const g = legs.reduce((a, l) => gcdi(a, l.qty), 0);
  return {g, mult: 100, legs: legs.map(l => ({kind: l.kind, side: l.side * flip, ratio: l.qty / g, occ: l.quote.symbol, bid: l.quote.bid, ask: l.quote.ask,
    label: `${B.q.sym} ${fmtDate(l.exp)} ${fmtK(l.K)} ${l.kind === 'C' ? 'Call' : 'Put'}`}))};
}
const legPx = (l, worst) => worst || !(l.bid > 0 && l.ask > 0) ? (l.side > 0 ? l.ask : l.bid) : (l.bid + l.ask) / 2;
const unitPx = (legs, worst) => legs.reduce((s, l) => s + l.side * l.ratio * (legPx(l, worst) ?? NaN), 0);
function resetTicketPrice() {
  const t = ticketLegs(); if (t.error) return;
  const mid = unitPx(t.legs, false);
  TK.sign = t.legs.length === 1 ? t.legs[0].side : mid < 0 ? -1 : 1;
  TK.price = Number.isFinite(mid) ? Math.abs(+mid.toFixed(2)) : 0;
}
async function openTicket() {
  const t = ticketLegs();
  Object.assign(TK, {preview: null, err: null, done: null, busy: false, ack: false, reverse: false, duration: 'day', at: new Date(), n: t.g || 1});
  resetTicketPrice();
  TK.account = ACCT.id || lsGet(ACCT_KEY);
  $('#ticket').classList.add('open');
  renderTicket();
  if (!ACCT.list.length) {
    try { ACCT.list = (await api('/api/accounts')).accounts; } catch (e) { TK.err = 'Could not load your accounts: ' + e.message; }
  }
  if (!ACCT.list.some(a => a.number === TK.account)) TK.account = ACCT.list[0]?.number || null;
  renderTicket();
  builderStream(); // subscribe to this account's order updates so a fill shows up in the ticket
}
function closeTicket() { $('#ticket').classList.remove('open'); TK.preview = null; }

function ticketEstimate(t) {
  const N = TK.n, total = TK.sign * TK.price * t.mult * N;
  if (t.equity) return `Order value <b>${money(TK.price * N, 2)}</b>`;
  let h = `${total >= 0 ? 'You pay' : 'You receive'} <b>${money(Math.abs(total), 2)}</b>`;
  if (TK.reverse) return h + ' · reversed legs usually close the position you built';
  if (B.a) { // shift the builder's payoff (less any closed legs' locked-in P/L) to this quantity and limit price
    const f = N / t.g, at = v => f * (v - B.a.realized + B.a.net) - total;
    h += ` · max loss <b class="dn">${B.a.maxLoss === -Infinity ? 'unlimited' : money(Math.max(0, -at(B.a.maxLoss)), 2)}</b>`
      + ` · max profit <b class="up">${B.a.maxProfit === Infinity ? 'unlimited' : money(Math.max(0, at(B.a.maxProfit)), 2)}</b>`;
  }
  return h;
}
function renderTicket() {
  const box = $('#ticketBody'), t = ticketLegs(), live = LIVE.env === 'live', lim = LIVE.status?.trading || {};
  const acctSel = ACCT.list.length > 1 ? `<label class="tk-acct">Account <select id="tkAcct">${ACCT.list.map(a => `<option value="${esc(a.number)}"${a.number === TK.account ? ' selected' : ''}>${mask(a.number)} · ${esc(ACCT_TYPE[a.type] || a.type || '')}</option>`).join('')}</select></label>` : '';
  let h = `<div class="tk-env${live ? ' live' : ''}">${live ? '<b>LIVE ACCOUNT</b>: this sends a real order with real money' : '<b>Sandbox paper account</b>: no real money is used'}${TK.account ? ' · ' + mask(TK.account) : ''}</div>${acctSel}`;
  if (TK.done) {
    box.innerHTML = h + `<div class="tk-ok"><b>Order submitted.</b> Tradier order #${esc(TK.done.id)} · status ${esc(TK.done.status || 'ok')}. You can track, reprice or cancel it on the <a href="#/account">Account page</a>.</div>`;
    return setTicketButtons('done');
  }
  if (t.error) { box.innerHTML = h + `<div class="tk-err">${esc(t.error)}</div>`; return setTicketButtons('none'); }
  const multi = t.legs.length > 1, pv = TK.preview, acts = pv?.summary.legs;
  h += `<table class="tk-legs"><tbody>${t.legs.map((l, i) => `<tr><td class="${l.side > 0 ? 'up' : 'dn'}"><b>${acts ? esc(SIDE[acts[i].action] || acts[i].action) : l.side > 0 ? 'Buy' : 'Sell'}</b></td>
      <td class="tk-q" data-r="${l.ratio}">${t.equity ? TK.n : l.ratio * TK.n}</td><td>${esc(l.label)}</td><td class="muted" data-tk-ba="${i}">bid ${l.bid ?? '—'} · ask ${l.ask ?? '—'}</td></tr>`).join('')}</tbody></table>
    <div class="tk-grid">
      <label>${t.equity ? 'Shares' : multi ? 'Spreads' : 'Contracts'}<input type="number" id="tkQty" min="1" step="1" value="${TK.n}"></label>
      <label>Limit ${t.equity ? 'per share' : multi ? 'per spread' : 'per contract'} <span class="tk-hint">(${TK.sign > 0 ? 'debit' : 'credit'})</span>
        <input type="number" id="tkPrice" min="0" step="0.01" value="${TK.price.toFixed(2)}"><span class="tk-hint" id="tkMkt">${ticketMarket(t)}</span></label>
      <label>Time in force<span class="seg"><button data-tk-dur="day" class="${TK.duration === 'day' ? 'on' : ''}">Day</button><button data-tk-dur="gtc" class="${TK.duration === 'gtc' ? 'on' : ''}">GTC</button></span></label>
      <label>Legs<span class="seg"><button data-tk-rev="0" class="${TK.reverse ? '' : 'on'}">As built</button><button data-tk-rev="1" class="${TK.reverse ? 'on' : ''}">Reversed</button></span></label>
    </div>
    <div class="tk-est" id="tkEst">${ticketEstimate(t)}</div>
    <p class="tk-hint">Your limits: ${lim.maxContracts} contracts per leg · ${money(lim.maxRisk || 0)} max loss per order${lim.allowUndefinedRisk ? '' : ' · no undefined-risk orders'}. Quotes ${priceStreaming() ? 'streaming, last update' : 'as of'} <span id="tkAt">${TK.at.toLocaleTimeString()}</span>${LIVE.delayed ? ' (delayed)' : ''}.</p>`;
  if (TK.err) h += `<div class="tk-err">${esc(TK.err)}</div>`;
  if (pv) {
    const P = pv.preview, s = pv.summary, got = P.orderCost ?? P.cost, est = Math.abs(s.estimatedCost);
    const rows = [['Tradier says', P.ok ? 'OK' : 'Check the fields below'], ['Order cost', P.orderCost], ['Total cost', P.cost], ['Commission', P.commission], ['Fees', P.fees],
      ['Buying power change', P.marginChange], ['Strategy', P.strategy], ['Max loss (StrikeLab estimate)', s.undefinedRisk ? 'Undefined' : s.maxLoss]]
      .filter(([, v]) => v != null).map(([k, v]) => `<dt>${k}</dt><dd>${typeof v === 'number' ? money(v, 2) : esc(v)}</dd>`).join('');
    const warns = [...pv.warnings];
    if (got != null && est > 0 && Math.abs(Math.abs(got) - est) / est > 0.05) warns.push(`Tradier's cost (${money(Math.abs(got), 2)}) differs from StrikeLab's estimate (${money(est, 2)}). Check quantity and price before placing.`);
    h += `<div class="tk-prev"><b>Tradier preview</b> <span class="muted">· nothing has been sent yet</span><dl>${rows}</dl>${warns.map(w => `<div class="tk-warn">&#9888; ${esc(w)}</div>`).join('')}
      <details><summary>All preview fields</summary><pre>${esc(JSON.stringify(P.fields, null, 1))}</pre></details></div>`;
    if (live) h += `<label class="tk-ack"><input type="checkbox" id="tkAck"${TK.ack ? ' checked' : ''}> I understand this places a real order in my live Tradier account.</label>`;
  }
  box.innerHTML = h;
  setTicketButtons(pv ? 'place' : 'preview');
}
function ticketMarket(t) {
  const nat = unitPx(t.legs, true), mid = unitPx(t.legs, false);
  return `Mid ${Number.isFinite(mid) ? fmtNet(mid) : '—'} · Natural ${Number.isFinite(nat) ? fmtNet(nat) : '—'}`;
}
// Streamed quotes update the market figures in place; the limit, quantity and any preview stay as they are.
function ticketQuotes() {
  if (TK.done || !$('#tkMkt')) return;
  const t = ticketLegs();
  if (t.error) return;
  t.legs.forEach((l, i) => { const td = $(`[data-tk-ba="${i}"]`); if (td) td.textContent = `bid ${l.bid ?? '—'} · ask ${l.ask ?? '—'}`; });
  $('#tkMkt').textContent = ticketMarket(t);
  TK.at = new Date(); $('#tkAt').textContent = TK.at.toLocaleTimeString();
}
function setTicketButtons(stage) {
  const pvb = $('#tkPreviewBtn'), pl = $('#tkPlaceBtn'), live = LIVE.env === 'live';
  pvb.hidden = stage === 'done' || stage === 'none';
  pvb.disabled = TK.busy;
  pvb.textContent = TK.busy && !TK.preview ? 'Previewing…' : TK.preview ? 'Preview again' : 'Preview order';
  pl.hidden = stage !== 'place';
  pl.disabled = TK.busy || (live && !TK.ack);
  pl.textContent = TK.busy && TK.preview ? 'Placing…' : live ? 'Place LIVE order' : 'Place order';
  pl.className = 'btn ' + (live ? 'red' : 'green');
  $('#tkCloseBtn').textContent = stage === 'done' ? 'Close' : 'Cancel';
}
// Any edit invalidates the preview, so the order has to be previewed again before it can be placed.
function ticketEdited() {
  Object.assign(TK, {preview: null, err: null, ack: false});
  $$('#ticketBody .tk-prev, #ticketBody .tk-ack, #ticketBody .tk-err').forEach(n => n.remove());
  const t = ticketLegs();
  if (!t.error) { $('#tkEst').innerHTML = ticketEstimate(t); $$('.tk-q').forEach(td => { td.textContent = t.equity ? TK.n : td.dataset.r * TK.n; }); }
  setTicketButtons('preview');
}
function orderBody() {
  return {account: TK.account, symbol: B.q.sym, quantity: TK.n, price: TK.sign * TK.price, duration: TK.duration,
    legs: ticketLegs().legs.map(l => ({kind: l.kind, side: l.side, ratio: l.ratio, ...(l.occ ? {occ: l.occ} : {})}))};
}
async function ticketPreview() {
  if (TK.busy) return;
  if (!TK.account) { TK.err = 'No Tradier account found.'; return renderTicket(); }
  TK.busy = true; TK.err = null; TK.preview = null; setTicketButtons('preview');
  try { TK.preview = await api('/api/orders/preview', orderBody()); } catch (e) { TK.err = e.message; }
  TK.busy = false; renderTicket();
}
async function ticketPlace() {
  if (!TK.preview || TK.busy || (LIVE.env === 'live' && !TK.ack)) return;
  TK.busy = true; TK.err = null; setTicketButtons('place');
  try { TK.done = await api('/api/orders/place', {...orderBody(), confirm: TK.preview.confirm}); TK.preview = null; toast(`Order #${TK.done.id} sent to Tradier`); }
  catch (e) { TK.err = e.message; if (/preview/i.test(e.message)) TK.preview = null; }
  TK.busy = false; renderTicket();
}

/* ============ account dashboard ============ */
const ACCT = {list: [], id: null, data: null, err: null, filter: 'all', busy: false};
const ACCT_KEY = 'strikelab.account';
const mask = n => '••••' + String(n).slice(-4);
const ACCT_TYPE = {margin: 'Margin', cash: 'Cash', pdt: 'PDT margin'};
const SIDE = {buy: 'Buy', sell: 'Sell', buy_to_open: 'Buy to open', buy_to_close: 'Buy to close', sell_to_open: 'Sell to open', sell_to_close: 'Sell to close', sell_short: 'Sell short', buy_to_cover: 'Buy to cover'};
const OPEN_ST = ['open', 'partially_filled', 'pending'], CLOSED_ST = ['canceled', 'rejected', 'expired', 'error'];
const statusClass = s => s === 'filled' ? 'ok' : OPEN_ST.includes(s) ? 'open' : s === 'rejected' || s === 'error' ? 'bad' : 'off';
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
const statCard = (k, v, sub = '', cls = '', title = '') => `<div class="fs-card"${title ? ` title="${esc(title)}"` : ''}><small>${k}</small><b class="${cls}">${v}</b>${sub ? `<div class="muted ac-sub">${sub}</div>` : ''}</div>`;

function pageAccount() {
  document.title = 'Account — StrikeLab';
  if (!LIVE.on) {
    const s = LIVE.status || {};
    if (isDemo()) {
      app.innerHTML = `<section class="wrap"><div class="acct-head"><h1>Account</h1></div><div class="empty"><h3>Not available in the demo</h3>
        <p>In the full app, which runs on your own computer, this page shows your brokerage balances, positions, orders and realized profit and loss, and lets you place trades from the builder.</p>
        <p>This demo has no account connected. Try the <a href="#/build/bull-call-spread">builder</a>, the <a href="#/optimize">optimizer</a> or the <a href="#/strategies">strategy library</a>, all running on simulated prices.</p></div></section>`;
      return;
    }
    app.innerHTML = `<section class="wrap"><div class="acct-head"><h1>Account</h1></div><div class="empty"><h3>${s.configured ? 'Tradier isn’t responding' : 'Connect your Tradier account'}</h3>
      <p>${s.configured ? esc(s.error || 'Check the server window for details.') : 'Paste a Tradier token into <code>.env</code> and restart the server with <code>npm start</code>. Your balances, positions and orders will show up here.'}</p></div>${RH_HTML}</section>`;
    return rhMount();
  }
  app.innerHTML = `<section class="wrap">
    <div class="acct-head"><div><h1>Account</h1><p class="muted" id="acSub">Loading your Tradier account…</p></div>
      <div class="acct-tools"><select id="acSel" aria-label="Account" hidden></select><button class="btn sm blue" data-act="ac-refresh">Refresh</button></div></div>
    <div id="acAlert"></div>
    <div class="ac-cards" id="acCards"></div>
    <div class="ac-h"><h2>Positions</h2><span class="muted" id="acPosNote"></span></div>
    <div id="acPos"></div>
    <div class="ac-h"><h2>Profit &amp; loss</h2><div class="pl-tools">
      <div class="seg" id="plPreset">${PL_PRESETS.map(([k, v]) => `<button data-pl-preset="${k}">${v}</button>`).join('')}</div>
      <label class="pl-date">From <input type="date" id="plFrom" max="${ymd(new Date())}"></label><label class="pl-date">To <input type="date" id="plTo" max="${ymd(new Date())}"></label></div></div>
    <div id="plBody"></div>
    <div class="ac-h"><h2>Orders</h2><div class="seg" id="acOrdSeg">${[['all', 'All'], ['open', 'Open'], ['filled', 'Filled'], ['closed', 'Canceled / rejected']].map(([k, v]) => `<button data-ac-filter="${k}">${v}</button>`).join('')}</div></div>
    <div id="acOrd"></div>
    <p class="muted ac-foot">${LIVE.status?.trading?.enabled ? 'Open orders can be repriced or canceled here. New orders are placed from the builder’s Trade button.' : 'Trading is turned off in .env, so this page is read-only.'} <span id="acFoot">${acctFootText()}</span></p>
    ${RH_HTML}
  </section>`;
  const seq = routeSeq;
  let n = 0;
  loadAccounts(seq);
  // With prices and order updates both streaming, a full refresh (balances) every 30 s is enough.
  const t = setInterval(() => {
    if (document.hidden || seq !== routeSeq) return;
    if (++n % (acctStreaming() ? 3 : 1) === 0) refreshAccount();
    if (PL.at && Date.now() - PL.at > 5 * 60e3) plLoad(true); // closed positions change rarely
  }, 10000);
  const rhStop = rhMount();
  return () => { clearInterval(t); rhStop(); };
}
const orderUpdatesOn = () => STREAM.es?.readyState === 1 && STREAM.state?.orders?.state === 'streaming';
const acctStreaming = () => orderUpdatesOn() && priceStreaming();
const acctFootText = () => acctStreaming() ? 'Prices and order updates stream in; balances refresh every 30 seconds.'
  : orderUpdatesOn() ? 'Order updates stream in; balances and prices refresh every 10 seconds.' : 'Refreshes every 10 seconds.';
function acctStream() {
  const d = ACCT.data;
  streamWant(d ? [...d.pos.positions.map(r => r.symbol), ...Object.keys(d.pos.underlyings)] : [], ACCT.id, acctOnQuotes);
}
// Re-mark positions from streamed prices between full refreshes.
function acctOnQuotes() {
  const d = ACCT.data;
  if (!d) return;
  for (const r of d.pos.positions) {
    const t = STREAM.ticks.get(r.symbol);
    if (!t) continue;
    for (const k of ['bid', 'ask', 'last']) if (t[k] != null) r[k] = t[k];
    r.mark = r.bid > 0 && r.ask > 0 ? (r.bid + r.ask) / 2 : r.last;
    r.marketValue = r.mark == null ? null : r.mark * r.quantity * r.multiplier;
    r.pl = r.marketValue == null ? null : r.marketValue - r.costBasis;
  }
  for (const [u, uq] of Object.entries(d.pos.underlyings)) {
    const t = STREAM.ticks.get(u), px = t && tickPx(t);
    if (!px) continue;
    uq.last = px;
    const pc = t.prevClose ?? uq.prevClose;
    if (pc) uq.changePct = (px - pc) / pc * 100;
  }
  acctRender();
}
const acctRender = throttled(() => { if ($('#acCards') && ACCT.data) renderAccount(true); }, 1000);
async function loadAccounts(seq) {
  try { ACCT.list = (await api('/api/accounts')).accounts; }
  catch (e) { if (seq === routeSeq) $('#acSub').textContent = 'Could not load your Tradier profile: ' + e.message; return; }
  if (seq !== routeSeq) return;
  if (!ACCT.list.length) { $('#acSub').textContent = 'No accounts were found on this Tradier profile.'; return; }
  const saved = lsGet(ACCT_KEY);
  ACCT.id = ACCT.list.some(a => a.number === saved) ? saved : ACCT.list[0].number;
  const sel = $('#acSel');
  sel.innerHTML = ACCT.list.map(a => `<option value="${esc(a.number)}"${a.number === ACCT.id ? ' selected' : ''}>${mask(a.number)} · ${esc(ACCT_TYPE[a.type] || a.type || '')}</option>`).join('');
  sel.hidden = ACCT.list.length < 2;
  ACCT.data = null;
  refreshAccount();
  plLoad();
}
async function refreshAccount() {
  const id = ACCT.id, seq = routeSeq, first = !ACCT.data;
  if (!id) return;
  if (ACCT.busy) { ACCT.again = true; return; } // an order update arrived mid-refresh: refresh once more after
  ACCT.busy = true;
  try {
    const qs = 'account=' + encodeURIComponent(id);
    const [bal, pos, ord] = await Promise.all([api('/api/account/balances?' + qs), api('/api/account/positions?' + qs), api('/api/account/orders?' + qs)]);
    if (id === ACCT.id) { ACCT.data = {bal, pos, ord, at: new Date()}; ACCT.err = null; }
  } catch (e) { ACCT.err = e.message; }
  finally { ACCT.busy = false; }
  if (seq !== routeSeq || !$('#acCards')) return;
  renderAccount();
  if (first && ACCT.data && PL.data?.key === PL.key) plRender(); // today's closed P/L comes from the balances
  acctStream();
  if (ACCT.again) { ACCT.again = false; refreshAccount(); }
}
// partial: a streamed price update, so leave the orders table (and any price being typed) alone.
function renderAccount(partial) {
  const a = ACCT.list.find(x => x.number === ACCT.id) || {}, d = ACCT.data;
  $('#acSub').innerHTML = `${LIVE.env === 'live' ? 'Live account' : 'Sandbox paper account'} ${mask(ACCT.id)}${a.type ? ' · ' + esc(ACCT_TYPE[a.type] || a.type) : ''}${a.optionLevel != null ? ' · option level ' + a.optionLevel : ''}`
    + `${d ? ' · updated ' + d.at.toLocaleTimeString() : ''}${ACCT.err ? ` · <span class="dn">update failed: ${esc(ACCT.err)}</span>` : ''}`;
  if (!d) return;
  const {bal: b, pos, ord} = d, bp = b.margin || b.pdt;
  const calls = bp ? [['Fed call', bp.fedCall], ['Maintenance call', bp.maintenanceCall]].filter(([, v]) => v > 0) : [];
  $('#acAlert').innerHTML = calls.length ? `<div class="ac-alert">Margin call: ${calls.map(([k, v]) => `${k} ${money(v, 2)}`).join(' · ')}</div>` : '';
  const rows = pos.positions, openPL = rows.reduce((s, r) => s + (r.pl || 0), 0), cost = rows.reduce((s, r) => s + Math.abs(r.costBasis), 0);
  const optBP = bp ? bp.optionBP : b.cash?.available, stkBP = bp ? bp.stockBP : null;
  const m = v => v == null ? '—' : money(v, 2), card = statCard;
  $('#acCards').innerHTML = card('Total equity', m(b.totalEquity), ACCT_TYPE[b.type] ? ACCT_TYPE[b.type] + ' account' : '')
    + card('Cash', m(b.totalCash), b.cash?.unsettled ? `Unsettled ${m(b.cash.unsettled)}` : b.unclearedFunds ? `Uncleared ${m(b.unclearedFunds)}` : '')
    + card('Option buying power', m(optBP), stkBP != null ? `Stock buying power ${m(stkBP)}` : '')
    + card('Open P/L', rows.length ? (openPL >= 0 ? '+' : '') + money(openPL, 2) : '—', rows.length && cost ? signPct(openPL / cost * 100) + ' on cost' : 'No open positions', openPL > 0 ? 'up' : openPL < 0 ? 'dn' : '')
    + card('Positions value', m(b.marketValue), b.pendingOrders ? `${b.pendingOrders} pending order${b.pendingOrders > 1 ? 's' : ''}` : '');
  renderAcctPositions(pos);
  if (!partial && !(ACCT.editing && $('#acOrd').contains(document.activeElement))) renderAcctOrders(ord.orders); // don't wipe a price being typed
}
// rh: the Robinhood section's table (its own element, note and builder button).
function renderAcctPositions(pos, rh) {
  const el = $(rh ? '#rhPos' : '#acPos'), rows = pos.positions;
  $(rh ? '#rhPosNote' : '#acPosNote').textContent = !rows.length ? '' : rh ? 'Marks are Robinhood’s; refreshed every 20 seconds' : 'Marks are bid/ask midpoints' + (LIVE.delayed ? ' (sandbox quotes are delayed)' : priceStreaming() ? ', streaming' : '');
  if (!rows.length) { el.innerHTML = '<div class="empty slim">No open positions in this account.</div>'; return; }
  const groups = new Map();
  for (const r of rows) { if (!groups.has(r.underlying)) groups.set(r.underlying, []); groups.get(r.underlying).push(r); }
  const posDelta = r => r.delta == null ? null : r.delta * r.quantity * r.multiplier;
  let h = '<div class="flow-wrap"><table class="flow-t ac-t"><thead><tr><th>Position</th><th>Qty</th><th>Avg price</th><th>Mark</th><th>Value</th><th>P/L</th><th>P/L %</th><th>Delta</th><th>DTE</th></tr></thead><tbody>';
  for (const [u, items] of [...groups].sort((x, y) => x[0].localeCompare(y[0]))) {
    const uq = pos.underlyings[u], gpl = items.reduce((s, r) => s + (r.pl || 0), 0), gd = items.reduce((s, r) => s + (posDelta(r) || 0), 0);
    h += `<tr class="grp"><td colspan="9"><div class="grp-row"><span><b class="sym-l">${esc(u)}</b>${uq?.last != null ? `${money(uq.last, 2)} <span class="${(uq.changePct ?? 0) >= 0 ? 'up' : 'dn'}">${signPct(uq.changePct ?? 0, 2)}</span>` : ''}</span>
      <span class="muted">P/L <b class="${gpl >= 0 ? 'up' : 'dn'}">${gpl >= 0 ? '+' : ''}${money(gpl, 2)}</b> · delta ${gd.toFixed(1)}</span>
      <button class="btn sm blue" data-ac-build="${esc(u)}"${rh ? ' data-rh="1"' : ''}>Open in Builder &rsaquo;</button></div></td></tr>`;
    for (const r of items) {
      const exp = r.expiration ? parseYmd(r.expiration) : null, avg = r.quantity ? r.costBasis / (r.quantity * r.multiplier) : null;
      const plPct = r.pl != null && r.costBasis ? r.pl / Math.abs(r.costBasis) * 100 : null, pd = posDelta(r);
      const sign = v => v == null ? '' : v >= 0 ? 'up' : 'dn';
      const flag = (r.closeOnly ? ' <span class="muted" title="Robinhood allows closing this contract only">· closing only</span>' : '') + (r.pending?.length ? ` <span class="dn">· pending ${esc(r.pending.join(', '))}</span>` : '');
      h += `<tr><td title="${esc(r.symbol)}">${r.kind === 'S' ? 'Shares' : `${fmtDate(exp)} ${fmtK(r.strike)} ${r.kind === 'C' ? 'Call' : 'Put'}`}${flag}</td>
        <td class="${sign(r.quantity)}">${r.quantity > 0 ? '+' : ''}${r.quantity}</td><td>${avg == null ? '—' : money(avg, 2)}</td>
        <td title="Bid ${r.bid ?? '—'} / Ask ${r.ask ?? '—'}">${r.mark == null ? '—' : money(r.mark, 2)}</td><td>${r.marketValue == null ? '—' : money(r.marketValue, 2)}</td>
        <td class="${sign(r.pl)}">${r.pl == null ? '—' : (r.pl >= 0 ? '+' : '') + money(r.pl, 2)}</td><td class="${sign(plPct)}">${plPct == null ? '—' : signPct(plPct)}</td>
        <td>${pd == null ? '—' : pd.toFixed(1)}</td><td>${exp ? dte(exp) + 'd' : ''}</td></tr>`;
    }
  }
  el.innerHTML = h + '</tbody></table></div>';
}
function orderLegText(l) {
  const side = SIDE[l.side] || l.side || '', qty = l.quantity ?? '';
  return l.occ ? `${side} ${qty} ${l.occ.root} ${fmtDate(parseYmd(l.occ.expiration))} ${fmtK(l.occ.strike)}${l.occ.kind}` : `${side} ${qty} ${l.symbol}`;
}
function renderAcctOrders(orders) {
  $$('#acOrdSeg button').forEach(b => b.classList.toggle('on', b.dataset.acFilter === ACCT.filter));
  const f = ACCT.filter;
  const shown = orders.filter(o => f === 'all' || (f === 'open' ? OPEN_ST.includes(o.status) : f === 'filled' ? o.status === 'filled' : CLOSED_ST.includes(o.status)));
  if (!shown.length) { $('#acOrd').innerHTML = `<div class="empty slim">${orders.length ? 'No orders match this filter.' : 'No recent orders in this account.'}</div>`; return; }
  const priceTxt = o => o.type === 'market' ? 'Market' : `${cap(o.type)}${o.price != null ? ' ' + money(o.price, 2) : ''}${o.stopPrice != null ? ' · stop ' + money(o.stopPrice, 2) : ''}`;
  // Multileg orders report quantity summed over legs and a negative average fill for credits.
  const fillTxt = o => {
    if (!o.filled) return '—';
    if (!o.legs.length) return `${o.filled}${o.avgFill != null ? ' @ ' + money(o.avgFill, 2) : ''}`;
    const l0 = o.legs[0], n = o.legs.every(l => l.quantity === l0.quantity) ? l0.filled ?? l0.quantity : o.filled;
    return o.avgFill == null ? String(n) : `${n} @ ${money(Math.abs(o.avgFill), 2)} ${o.avgFill < 0 ? 'credit' : o.avgFill > 0 ? 'debit' : 'even'}`;
  };
  const canAct = !!LIVE.status?.trading?.enabled;
  $('#acOrd').innerHTML = `<div class="flow-wrap"><table class="flow-t ac-t"><thead><tr><th>Created</th><th>Order</th><th>Type</th><th>Status</th><th>Filled</th>${canAct ? '<th></th>' : ''}</tr></thead><tbody>`
    + shown.map(o => {
      const multi = o.legs.length > 0, st = o.status || '';
      const head = multi ? `<b>${esc(o.underlying)}</b> ${esc(o.strategy ? cap(o.strategy) : cap(o.class))}<br>` : '';
      const via = String(o.tag || '').startsWith('strikelab') ? '<span class="via" title="Placed from StrikeLab">StrikeLab</span>' : '';
      return `<tr><td>${o.created ? new Date(o.created).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '—'}${via}</td>
        <td>${head}${(multi ? o.legs : [o]).map(l => esc(orderLegText(l))).join('<br>')}</td><td>${esc(priceTxt(o))}<br><span class="muted">${esc((o.duration || '').toUpperCase())}</span></td>
        <td><span class="st st-${statusClass(st)}"${o.reason ? ` title="${esc(o.reason)}"` : ''}>${esc(st.replace(/_/g, ' '))}</span></td>
        <td>${fillTxt(o)}</td>${canAct ? `<td>${OPEN_ST.includes(st) ? orderActions(o) : ''}</td>` : ''}</tr>`;
    }).join('') + '</tbody></table></div>';
}
function orderActions(o) {
  const id = String(o.id);
  if (ACCT.editing === id) return `<div class="ac-act"><input type="number" step="0.01" min="0" id="acNewPx" value="${o.price ?? ''}" aria-label="New limit price"><button class="btn xs blue" data-ac-save="${id}">Save</button><button class="btn xs" data-ac-edit-x aria-label="Stop editing">&times;</button></div>`;
  const confirming = ACCT.confirmCancel === id;
  return `<div class="ac-act">${['limit', 'debit', 'credit'].includes(o.type) ? `<button class="btn xs" data-ac-edit="${id}">Change price</button>` : ''}`
    + `<button class="btn xs red${confirming ? ' confirm' : ''}" data-ac-cancel="${id}">${confirming ? 'Confirm cancel' : 'Cancel'}</button></div>`;
}
async function cancelAcctOrder(btn) {
  const id = btn.dataset.acCancel;
  if (ACCT.confirmCancel !== id) { // first click arms, second click (within 5 s) cancels
    ACCT.confirmCancel = id; clearTimeout(ACCT.cancelT);
    ACCT.cancelT = setTimeout(() => { ACCT.confirmCancel = null; if (ACCT.data && $('#acOrd')) renderAcctOrders(ACCT.data.ord.orders); }, 5000);
    return renderAcctOrders(ACCT.data.ord.orders);
  }
  ACCT.confirmCancel = null; btn.disabled = true; btn.textContent = 'Canceling…';
  try { await api('/api/orders/cancel', {account: ACCT.id, id}); toast(`Order #${id} canceled`); } catch (e) { toast(e.message); }
  refreshAccount();
}
async function repriceAcctOrder(btn) {
  const id = btn.dataset.acSave, price = +$('#acNewPx').value;
  btn.disabled = true;
  try { await api('/api/orders/modify', {account: ACCT.id, id, price}); ACCT.editing = null; toast(`Order #${id} repriced to ${money(price, 2)}`); }
  catch (e) { toast(e.message); btn.disabled = false; }
  refreshAccount();
}
// Load every position on one underlying into the builder, keeping the actual cost basis.
function openPositionInBuilder(u, rh) {
  const rows = ((rh ? RHS.data : ACCT.data)?.pos.positions || []).filter(r => r.underlying === u);
  if (!rows.length) return;
  pendingLegs = {name: rh ? 'Robinhood position' : 'Account position', legs: rows.map(r => ({
    id: ++legSeq, kind: r.kind, side: Math.sign(r.quantity) || 1,
    qty: r.kind === 'S' ? Math.abs(r.quantity) / 100 : Math.abs(r.quantity), // stock legs count in 100-share lots
    K: r.strike, exp: r.expiration ? parseYmd(r.expiration) : null,
    cost: Math.abs(r.costBasis / (r.quantity * r.multiplier)) || 0, iv: r.iv || 0.3, custom: true
  }))};
  go(`#/build/custom/${u}`);
}

/* ============ Robinhood (read-only) ============ */
// The server signs in to Robinhood's Trading MCP server (OAuth, approved on robinhood.com) and only calls its read
// tools. RHS.st is /api/robinhood/status; RHS.id the account shown here and on the chart, saved under RH_KEY.
const RH_KEY = 'strikelab.rh.account';
const RHS = {st: null, list: [], id: lsGet(RH_KEY), data: null, err: null, at: 0, listAt: 0, busy: false};
const RH_HTML = `<div class="ac-h rh-h"><h2>Robinhood <span class="rh-ro">read-only</span></h2><div class="acct-tools" id="rhTools"></div></div>
  <div id="rhSub" class="muted rh-sub"></div><div class="ac-cards" id="rhCards"></div>
  <div class="ac-h"><h3 class="rh-h3">Positions</h3><span class="muted" id="rhPosNote"></span></div><div id="rhPos"></div>`;
const rhAcctName = a => `${a.nickname ? esc(a.nickname) : cap(String(a.type || 'account').replace(/_/g, ' '))} ${mask(a.number)}${a.isDefault ? ' · default' : ''}`;
// Status and the account list (re-read every 5 minutes). Used by the Account page and the chart's position lines.
async function rhEnsure(force) {
  if (isDemo()) return false;
  if (force || !RHS.st || Date.now() - RHS.listAt > 5 * 60e3) {
    try { RHS.st = await api('/api/robinhood/status'); } catch (e) { RHS.st = {connected: false, error: e.message}; }
    RHS.list = [];
    if (RHS.st.connected) {
      try { RHS.list = (await api('/api/robinhood/accounts')).accounts; RHS.listAt = Date.now(); } catch (e) { RHS.err = e.message; }
      if (!RHS.list.some(a => a.number === RHS.id)) RHS.id = (RHS.list.find(a => a.isDefault) || RHS.list[0])?.number || null;
    }
  }
  return !!(RHS.st.connected && RHS.id);
}
async function rhLoad() {
  const id = RHS.id;
  const pos = await api('/api/robinhood/positions?account=' + encodeURIComponent(id));
  if (id === RHS.id) { RHS.data = {pos, at: new Date()}; RHS.err = null; RHS.at = Date.now(); }
  return pos;
}
function rhMount() {
  const seq = routeSeq;
  rhRefresh(true);
  const t = setInterval(() => { if (!document.hidden && seq === routeSeq) rhRefresh(); }, 20000);
  return () => clearInterval(t);
}
async function rhRefresh(force) {
  if (!$('#rhTools') || RHS.busy) return;
  RHS.busy = true;
  try {
    if (await rhEnsure(force)) { try { await rhLoad(); } catch (e) { RHS.err = e.message; if (/connect/i.test(e.message)) await rhEnsure(true); } }
  } finally { RHS.busy = false; }
  rhRender();
}
function rhRender() {
  if (!$('#rhTools')) return;
  const st = RHS.st || {}, d = RHS.data && RHS.list.some(a => a.number === RHS.id) ? RHS.data : null;
  if (!st.connected) {
    $('#rhTools').innerHTML = '';
    $('#rhSub').innerHTML = '';
    $('#rhCards').innerHTML = `<div class="empty slim rh-empty"><h3>Connect Robinhood</h3>
      <p>See your Robinhood balances and positions here, and their position lines on the chart. You approve the connection on robinhood.com, so StrikeLab never sees your password. It only reads: StrikeLab never places, changes or cancels Robinhood orders.</p>
      ${st.error ? `<p class="dn">${esc(st.error)}</p>` : ''}<button class="btn blue" data-act="rh-connect">Connect Robinhood</button></div>`;
    $('#rhPos').innerHTML = ''; $('#rhPosNote').textContent = '';
    $('#rhPos').previousElementSibling.hidden = true;
    return;
  }
  $('#rhPos').previousElementSibling.hidden = false;
  $('#rhTools').innerHTML = `${RHS.list.length > 1 ? `<select id="rhSel" aria-label="Robinhood account">${RHS.list.map(a => `<option value="${esc(a.number)}"${a.number === RHS.id ? ' selected' : ''}>${rhAcctName(a)}</option>`).join('')}</select>` : ''}
    <button class="btn sm" data-act="rh-refresh">Refresh</button><button class="btn sm" data-act="rh-disconnect">Disconnect</button>`;
  const a = RHS.list.find(x => x.number === RHS.id);
  $('#rhSub').innerHTML = (a ? `${rhAcctName(a)}${a.margin ? ' · ' + esc(cap(a.margin.replace(/_/g, ' '))) : ''}${a.optionLevel ? ' · option level ' + a.optionLevel : ''}` : 'No Robinhood account found')
    + `${d ? ' · updated ' + d.at.toLocaleTimeString() : ''}${RHS.err ? ` · <span class="dn">update failed: ${esc(RHS.err)}</span>` : ''}`;
  if (!d) { if (!RHS.err) $('#rhCards').innerHTML = '<div class="muted">Loading…</div>'; return; }
  const p = d.pos.portfolio, rows = d.pos.positions, m = v => v == null ? '—' : money(v, 2);
  const openPL = rows.reduce((s, r) => s + (r.pl || 0), 0), cost = rows.reduce((s, r) => s + Math.abs(r.costBasis), 0);
  $('#rhCards').innerHTML = statCard('Account value', m(p.total), p.crypto ? `Crypto ${m(p.crypto)}` : '')
    + statCard('Cash', m(p.cash), p.pendingDeposits ? `Pending deposits ${m(p.pendingDeposits)}` : '')
    + statCard('Buying power', m(p.buyingPower))
    + statCard('Open P/L', rows.length ? (openPL >= 0 ? '+' : '') + money(openPL, 2) : '—', rows.length && cost ? signPct(openPL / cost * 100) + ' on cost' : 'No open positions', openPL > 0 ? 'up' : openPL < 0 ? 'dn' : '')
    + statCard('Options value', m(p.options), p.equity ? `Stocks ${m(p.equity)}` : '');
  renderAcctPositions(d.pos, true);
}
async function rhConnect(btn) {
  btn.disabled = true; btn.textContent = 'Opening Robinhood…';
  try { location.href = (await api('/api/robinhood/connect', {})).url; }
  catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Connect Robinhood'; }
}
async function rhDisconnect(btn) {
  if (!confirm('Disconnect Robinhood? StrikeLab forgets its sign-in. You can also remove StrikeLab from the connected agents in your Robinhood settings.')) return;
  btn.disabled = true;
  try { RHS.st = await api('/api/robinhood/disconnect', {}); RHS.data = null; RHS.list = []; CHO.acctAt = 0; toast('Robinhood disconnected'); } catch (e) { toast(e.message); }
  rhRender();
}

/* ============ profit & loss (realized, from Tradier's gain/loss report) ============ */
const PL_KEY = 'strikelab.pl';
const PL_PRESETS = [['today', 'Today'], ['1w', '1W'], ['1m', '1M'], ['3m', '3M'], ['ytd', 'YTD'], ['1y', '1Y'], ['all', 'All']];
const PL = (() => {
  let s = {}; try { s = JSON.parse(lsGet(PL_KEY) || '{}') || {}; } catch { /* bad saved value */ }
  return {preset: s.preset || '1m', from: s.from || '', to: s.to || '', group: null, sym: null, show: 25, key: '', data: null, err: null, at: 0, view: null};
})();
const plSave = () => lsSet(PL_KEY, JSON.stringify({preset: PL.preset, from: PL.from, to: PL.to}));
const localDay = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 12); };
const signMoney = v => (v > 0 ? '+' : '') + money(v, 2);
const upDn = v => v > 0 ? 'up' : v < 0 ? 'dn' : '';
// Close dates in the chosen range; '' means open-ended.
function plRange() {
  if (PL.preset === 'custom') return {start: PL.from, end: PL.to};
  const n = new Date(), y = n.getFullYear(), m = n.getMonth(), d = n.getDate();
  const from = {today: n, '1w': new Date(y, m, d - 6), '1m': new Date(y, m - 1, d), '3m': new Date(y, m - 3, d), ytd: new Date(y, 0, 1), '1y': new Date(y - 1, m, d)}[PL.preset];
  return from ? {start: ymd(from), end: ymd(n)} : {start: '', end: ''};
}
function plRangeText() {
  const {start, end} = plRange(), f = s => fmtDate(localDay(s));
  if (PL.preset === 'today') return 'today';
  if (PL.preset !== 'custom') return PL.preset === 'all' ? 'all time' : PL.preset === 'ytd' ? 'year to date' : 'since ' + f(start);
  return start && end ? (start === end ? f(start) : `${f(start)} – ${f(end)}`) : start ? 'since ' + f(start) : end ? 'through ' + f(end) : 'all time';
}
async function plLoad(force) {
  const id = ACCT.id;
  if (!id || !$('#plBody')) return;
  const {start, end} = plRange(), key = `${id}|${start}|${end}`;
  if (!force && key === PL.key && PL.data?.key === key) return plRender();
  PL.key = key; PL.err = null;
  if (PL.data?.key !== key) plRender(); // show "loading" rather than another range's numbers
  try {
    const d = await api(`/api/account/gainloss?account=${encodeURIComponent(id)}${start ? '&start=' + start : ''}${end ? '&end=' + end : ''}`);
    if (key !== PL.key) return; // a newer range was picked meanwhile
    PL.data = {...d, key}; PL.at = Date.now();
  } catch (e) { if (key !== PL.key) return; PL.err = e.message; }
  if ($('#plBody')) plRender();
}
function plStats(rows) {
  const wins = rows.filter(r => r.pl > 0), losses = rows.filter(r => r.pl < 0), sum = a => a.reduce((s, r) => s + r.pl, 0);
  const gw = sum(wins), gl = -sum(losses);
  return {n: rows.length, total: gw - gl, wins: wins.length, losses: losses.length, gw, gl,
    best: rows.reduce((b, r) => !b || r.pl > b.pl ? r : b, null), worst: rows.reduce((b, r) => !b || r.pl < b.pl ? r : b, null)};
}
const plPosText = r => r.occ ? `${r.underlying} ${fmtDate(parseYmd(r.occ.expiration))} ${fmtK(r.occ.strike)} ${r.occ.kind === 'C' ? 'Call' : 'Put'}` : `${r.symbol} shares`;
// One bucket per trading day, week (starting Monday) or month across the range, so quiet stretches show as gaps.
function plPeriods(rows, start, end) {
  const today = ymd(new Date()), last = end && end < today ? end : today;
  const first = start || rows.reduce((m, r) => r.closed < m ? r.closed : m, last);
  const span = (localDay(last) - localDay(first)) / DAY, g = PL.group || (span <= 92 ? 'day' : span <= 730 ? 'week' : 'month');
  const keyOf = s => { if (g === 'month') return s.slice(0, 7); if (g === 'day') return s; const d = localDay(s); return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay() + 6) % 7, 12)); };
  const keys = new Set();
  for (let t = localDay(first); ymd(t) <= last; t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 12)) if (g !== 'day' || (t.getDay() % 6)) keys.add(keyOf(ymd(t)));
  const by = new Map();
  for (const r of rows) { const k = keyOf(r.closed), b = by.get(k) || {pl: 0, n: 0}; b.pl += r.pl; b.n++; by.set(k, b); keys.add(k); }
  let cum = 0;
  return {g, periods: [...keys].sort().map(k => { const b = by.get(k) || {pl: 0, n: 0}; cum += b.pl; return {k, pl: b.pl, n: b.n, cum}; })};
}
const plPeriodName = (g, k, long) => g === 'month' ? `${MONTHS[+k.slice(5, 7) - 1]} ${long ? k.slice(0, 4) : "'" + k.slice(2, 4)}` : (g === 'week' && long ? 'Week of ' : '') + fmtDate(localDay(k));
function plRender() {
  $$('#plPreset button').forEach(b => b.classList.toggle('on', b.dataset.plPreset === PL.preset));
  const {start, end} = plRange(), body = $('#plBody');
  for (const [id, v] of [['plFrom', start], ['plTo', end]]) if (document.activeElement?.id !== id) $('#' + id).value = v;
  const d = PL.data?.key === PL.key ? PL.data : null;
  if (!d) { PL.view = null; body.innerHTML = `<div class="empty slim">${PL.err ? 'Could not load your gain/loss report: ' + esc(PL.err) : 'Loading closed positions…'}</div>`; return; }
  const rows = d.closed.filter(r => !PL.sym || r.underlying === PL.sym), s = plStats(rows), today = ymd(new Date());
  const cp = ACCT.data?.bal.closePL, inRange = (!start || start <= today) && (!end || end >= today);
  const todayNote = !PL.sym && inRange && cp && !d.closed.some(r => r.closed === today)
    ? `<br><span title="Tradier's gain/loss report can lag same-day closes. This is today's closed P/L from your balances; it isn't in the totals.">Today ${signMoney(cp)} (not in the report yet)</span>` : '';
  const who = r => r ? `${esc(plPosText(r))} · ${fmtDate(localDay(r.closed))}` : '';
  const card = statCard;
  let h = `<div class="ac-cards">`
    + card('Realized P/L', s.n ? signMoney(s.total) : '—', `${s.n} closed position${s.n === 1 ? '' : 's'} ${esc(plRangeText())}${PL.sym ? ' · ' + esc(PL.sym) : ''}${todayNote}`, upDn(s.total))
    + card('Win rate', s.wins + s.losses ? Math.round(s.wins / (s.wins + s.losses) * 100) + '%' : '—', `${s.wins} win${s.wins === 1 ? '' : 's'} · ${s.losses} loss${s.losses === 1 ? '' : 'es'}`)
    + card('Avg win / avg loss', s.n ? `<span class="up">${s.wins ? '+' + money(s.gw / s.wins, 0) : '—'}</span> / <span class="dn">${s.losses ? money(-s.gl / s.losses, 0) : '—'}</span>` : '—',
      s.gl ? `Profit factor ${(s.gw / s.gl).toFixed(2)}` : '', '', 'Profit factor: total won divided by total lost')
    + card('Best', s.best && s.best.pl > 0 ? signMoney(s.best.pl) : '—', s.best && s.best.pl > 0 ? who(s.best) : '', 'up')
    + card('Worst', s.worst && s.worst.pl < 0 ? signMoney(s.worst.pl) : '—', s.worst && s.worst.pl < 0 ? who(s.worst) : '', 'dn') + '</div>';
  if (PL.err) h += `<p class="dn ac-foot">Update failed: ${esc(PL.err)}</p>`;
  const P = rows.length ? plPeriods(rows, start, end) : null;
  if (P) h += `<div class="pl-box"><div class="pl-head"><span id="plRead"></span><span class="pl-legs"><span class="pl-leg"><i></i>P/L per ${P.g}</span><span class="pl-leg"><i class="ln"></i>Running total</span>
    <span class="seg" id="plGroup">${['day', 'week', 'month'].map(g => `<button data-pl-group="${g}" class="${g === P.g ? 'on' : ''}">${cap(g)}</button>`).join('')}</span></span></div><div id="plChart" class="pl-chart"></div></div>`;
  // By underlying (all of the range, so any symbol can be picked) and the closed positions themselves.
  const by = new Map();
  for (const r of d.closed) { const g = by.get(r.underlying) || {u: r.underlying, n: 0, w: 0, l: 0, pl: 0}; g.n++; if (r.pl > 0) g.w++; if (r.pl < 0) g.l++; g.pl += r.pl; by.set(r.underlying, g); }
  const syms = [...by.values()].sort((a, b) => b.pl - a.pl);
  h += `<div class="pl-split"><div><h3>By symbol</h3>${syms.length ? `<div class="flow-wrap"><table class="flow-t ac-t pl-sym"><thead><tr><th>Symbol</th><th>Closed</th><th>Win rate</th><th>P/L</th></tr></thead><tbody>`
    + syms.map(g => `<tr data-pl-sym="${esc(g.u)}" class="${PL.sym === g.u ? 'on' : ''}" title="${PL.sym === g.u ? 'Show every symbol' : 'Show only ' + esc(g.u)}"><td><b>${esc(g.u)}</b></td><td>${g.n}</td><td>${g.w + g.l ? Math.round(g.w / (g.w + g.l) * 100) + '%' : '—'}</td><td class="${upDn(g.pl)}">${signMoney(g.pl)}</td></tr>`).join('')
    + '</tbody></table></div>' : '<div class="empty slim">Nothing closed in this range.</div>'}</div>`;
  h += `<div><h3>Closed positions${PL.sym ? ` <button class="pl-chip" data-act="pl-clear" title="Show every symbol">${esc(PL.sym)} &times;</button>` : ''}${rows.length ? '<button class="btn xs" data-act="pl-csv">Export CSV</button>' : ''}</h3>`;
  if (!rows.length) h += `<div class="empty slim">No positions were closed ${esc(plRangeText())}${PL.sym ? ' in ' + esc(PL.sym) : ''}.</div>`;
  else {
    h += `<div class="flow-wrap"><table class="flow-t ac-t"><thead><tr><th>Closed</th><th>Position</th><th>Qty</th><th>Opened</th><th>Held</th><th>Cost</th><th>Proceeds</th><th>P/L</th><th>P/L %</th></tr></thead><tbody>`
      + rows.slice(0, PL.show).map(r => {
        const pct = r.plPct ?? (r.cost ? r.pl / Math.abs(r.cost) * 100 : null), held = r.term ?? (r.opened ? Math.round((localDay(r.closed) - localDay(r.opened)) / DAY) : null);
        return `<tr><td>${fmtDate(localDay(r.closed))}</td><td title="${esc(r.symbol)}">${esc(plPosText(r))}</td><td>${r.quantity ?? ''}</td><td>${r.opened ? fmtDate(localDay(r.opened)) : '—'}</td>
          <td>${held == null ? '—' : held + 'd'}</td><td>${r.cost == null ? '—' : money(r.cost, 2)}</td><td>${r.proceeds == null ? '—' : money(r.proceeds, 2)}</td>
          <td class="${upDn(r.pl)}">${signMoney(r.pl)}</td><td class="${upDn(pct)}">${pct == null ? '—' : signPct(pct)}</td></tr>`;
      }).join('') + '</tbody></table></div>'
      + (rows.length > PL.show ? `<button class="btn sm pl-more" data-act="pl-more">Show ${Math.min(100, rows.length - PL.show)} more of ${rows.length - PL.show}</button>` : '');
  }
  h += '</div></div>';
  if (d.truncated) h += `<p class="muted ac-foot">Only the newest ${d.closed.length.toLocaleString()} closed positions were loaded. Narrow the dates to see older ones.</p>`;
  body.innerHTML = h;
  PL.view = null;
  if (P) plChart(P);
}
function plChart(P) {
  const el = $('#plChart'), ps = P.periods;
  if (!el) return;
  PL.view = P;
  const W = Math.max(300, el.clientWidth), H = 230, L = 64, R = 12, T = 12, Bm = 26;
  const vals = ps.flatMap(p => [p.pl, p.cum]);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  if (lo === hi) { lo = -100; hi = 100; }
  const ticks = niceTicks(lo, hi, 4);
  lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
  const y = v => T + (hi - v) / (hi - lo) * (H - T - Bm), slot = (W - L - R) / ps.length, bw = Math.max(1, Math.min(26, slot * 0.7)), x = i => L + slot * (i + 0.5);
  P.geo = {L, slot};
  const axis = v => (v < 0 ? '-$' : '$') + (Math.abs(v) < 1000 ? Math.abs(v).toFixed(Math.abs(v) < 10 && v % 1 ? 1 : 0) : compact(Math.abs(v)));
  let s = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Realized profit and loss by ${P.g}">`;
  for (const t of ticks) s += `<line class="gr${t === 0 ? ' z' : ''}" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${axis(t)}</text>`;
  if (!ticks.includes(0)) s += `<line class="gr z" x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}"/>`;
  s += `<rect id="plHov" x="0" y="${T}" width="${slot}" height="${H - T - Bm}" visibility="hidden"/>`;
  ps.forEach((p, i) => { if (p.pl) s += `<rect class="${p.pl > 0 ? 'bu' : 'bd'}" x="${x(i) - bw / 2}" y="${Math.min(y(p.pl), y(0))}" width="${bw}" height="${Math.max(1, Math.abs(y(p.pl) - y(0)))}" rx="${bw > 4 ? 1.5 : 0}"/>`; });
  s += ps.length > 1 ? `<path class="cum" d="${ps.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.cum).toFixed(1)}`).join('')}"/>` : `<circle class="cumd" cx="${x(0)}" cy="${y(ps[0].cum)}" r="3"/>`;
  const every = Math.ceil(ps.length / Math.max(1, Math.floor((W - L - R) / 84)));
  for (let i = 0; i < ps.length; i += every) s += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${plPeriodName(P.g, ps[i].k)}</text>`;
  el.innerHTML = s + '</svg>';
  el.onpointermove = e => { const i = Math.floor((e.clientX - el.getBoundingClientRect().left - L) / slot); plRead(i >= 0 && i < ps.length ? i : null); };
  el.onpointerleave = () => plRead(null);
  plRead(null);
}
// The line above the chart: the range total, or the hovered period.
function plRead(i) {
  const P = PL.view, el = $('#plRead'), hov = $('#plHov');
  if (!P || !el) return;
  const p = i == null ? null : P.periods[i];
  if (hov) { hov.setAttribute('visibility', p ? 'visible' : 'hidden'); if (p) hov.setAttribute('x', P.geo.L + i * P.geo.slot); }
  if (!p) { const last = P.periods[P.periods.length - 1]; el.innerHTML = `Realized P/L ${esc(plRangeText())}: <b class="${upDn(last?.cum)}">${last ? signMoney(last.cum) : '—'}</b>`; return; }
  el.innerHTML = `${esc(plPeriodName(P.g, p.k, true))}: <b class="${upDn(p.pl)}">${signMoney(p.pl)}</b> · ${p.n} closed · running total <b class="${upDn(p.cum)}">${signMoney(p.cum)}</b>`;
}
function plCsv() {
  const d = PL.data?.key === PL.key ? PL.data : null;
  if (!d) return;
  const rows = d.closed.filter(r => !PL.sym || r.underlying === PL.sym), {start, end} = plRange();
  const q = v => v == null ? '' : /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const csv = [['Closed', 'Opened', 'Symbol', 'Underlying', 'Quantity', 'Cost', 'Proceeds', 'Gain/loss', 'Gain/loss %', 'Days held'],
    ...rows.map(r => [r.closed, r.opened, r.symbol, r.underlying, r.quantity, r.cost, r.proceeds, r.pl, r.plPct, r.term])].map(a => a.map(q).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv + '\r\n'], {type: 'text/csv'}));
  a.download = `gain-loss-${String(ACCT.id).slice(-4)}-${start || 'start'}-to-${end || ymd(new Date())}${PL.sym ? '-' + PL.sym : ''}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ============ home ============ */
const FEATURES = [
  ['M4 13h4l3-8 4 14 3-6h2', 'Profit heatmaps', 'See profit and loss for every price and every day until expiration in one color-coded grid.'],
  ['M5 19V9m7 10V5m7 14v-7', 'Payoff charts', 'Switch to a chart to compare the expiration payoff against any date before it, with breakevens marked.'],
  ['M12 3v3m0 12v3M3 12h3m12 0h3M6 6l2 2m8 8 2 2M6 18l2-2m8-8 2-2', 'Drag-to-adjust strikes', 'Grab a leg on the strike ruler and slide it, or right-click a strike to add one. Prices, Greeks and the heatmap reprice as you move.'],
  ['M4 7h16M7 12h10M10 17h4', 'Trade optimizer', 'Give it a target price and date; it scores single options and vertical spreads by return and probability.'],
  ['M3 12h4l2-6 4 12 2-6h6', 'Flow tape', 'Watch a stream of large sweeps and blocks with sentiment tags and per-ticker premium totals.'],
  ['M6 4h12v16l-6-4-6 4z', 'Saved trades', 'Save any position with its prices locked, reopen it to see how it has done since, or share it as a link.']
];
let wavesStop = null;
function pageHome() {
  document.title = 'StrikeLab — Options Strategy Toolkit';
  const q = quote('SPY'), def = BY_SLUG['bull-call-spread'], e0 = EXPS[expIdxForDays(30)];
  const legs = instantiate(def, q, e0, laterExp(e0)), a = analyze(legs, q, 1);
  const popular = ['long-call', 'covered-call', 'bull-put-spread', 'iron-condor', 'long-straddle', 'bear-put-spread', 'calendar-call-spread', 'jade-lizard'].map(s => BY_SLUG[s]);
  app.innerHTML = `<section class="hero"><canvas id="waves" aria-hidden="true"></canvas>
  <div class="wrap hero-grid">
    <a class="laptop" href="#/build/bull-call-spread/SPY" aria-label="Open the bull call spread in the builder"><div class="screen"><div class="mini-app">
      <div class="ma-head"><b>Bull Call Spread</b><span>SPY ${money(q.price, 2)} · ${fmtDate(e0)}</span></div>
      <div class="ma-stats"><div><small>Net debit</small>${money(a.net)}</div><div><small>Max loss</small>${money(-a.maxLoss)}</div><div><small>Max profit</small>${money(a.maxProfit)}</div><div><small>Chance</small>${Math.round(a.pop * 100)}%</div></div>
      ${heatmap(legs, q, {rows: 19, maxCols: 13, range: 5, ivm: 1, unit: 'pl', a, mini: true})}
    </div></div><div class="base"></div></a>
    <div class="hero-copy"><h1>See every outcome before you trade.</h1><p class="lead">Price-and-time heatmaps, payoff charts and a spread optimizer for options traders. Everything runs right in your browser.</p><div class="hero-btns"><a class="btn cta lg" href="#/build/bull-call-spread">Launch the Builder &rsaquo;</a><a class="btn lg" href="#/markets">Market overview &rsaquo;</a></div></div>
  </div></section>
  <section class="wrap three">
    <div><h2>Map a Strategy</h2><p>Start from <a class="inline" href="#/strategies">${DEFS.length} ready-made structures</a> or assemble your own legs, then watch profit and loss update across price and time.</p><div class="row2"><a class="btn green" href="#/build/long-call">Buy a Call &rsaquo;</a><a class="btn red" href="#/build/long-put">Buy a Put &rsaquo;</a></div></div>
    <div><h2>Find the Best Trade</h2><p>Tell the optimizer where the stock is headed and by when. It prices hundreds of candidates and ranks them by return, probability or both.</p><a class="btn blue block" href="#/optimize">Run the Optimizer &rsaquo;</a></div>
    <div><h2>Follow the Flow</h2><p>Scan a live-updating tape of big sweeps and blocks, with bullish and bearish tags and totals for each ticker.</p><a class="btn blue block" href="#/flow">Open the Flow Tape &rsaquo;</a></div>
  </section>
  <section class="statement"><div class="wrap"><p>Options pricing is non-linear: a spread that looks safe today can behave very differently a week from now. StrikeLab puts the whole surface (price, time and volatility) in front of you so the trade-offs are visible before you commit.</p></div></section>
  <section class="wrap sec"><h2 class="big">Everything in one workspace</h2><div class="feat-grid">${FEATURES.map(([p, h, t]) => `<div class="feat"><div class="ico"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${p}"/></svg></div><h4>${h}</h4><p>${t}</p></div>`).join('')}</div></section>
  <section class="wrap sec" style="padding-top:0"><h2 class="big">Popular strategies</h2><div class="lib-grid">${popular.map(d => libCard(d)).join('')}</div>
  <p style="text-align:center;margin-top:22px"><a class="btn blue" href="#/strategies">Browse all ${DEFS.length} strategies &rsaquo;</a></p></section>
  <section class="cta-band"><div class="wrap"><h2>Ready to stress-test an idea?</h2><p>Open the builder with any ticker. No sign-up, nothing to install.</p><a class="btn cta lg" href="#/build/bull-call-spread">Launch the Builder &rsaquo;</a></div></section>`;
  return startWaves($('#waves'));
}
function startWaves(cv) {
  const ctx = cv.getContext('2d'), dpr = Math.min(2, devicePixelRatio || 1);
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let t = 0, raf = 0;
  const size = () => { cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr; };
  size(); addEventListener('resize', size);
  const draw = () => {
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    const g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, 'rgba(34,163,232,0)'); g.addColorStop(0.35, 'rgba(34,163,232,.55)'); g.addColorStop(0.7, 'rgba(110,90,240,.45)'); g.addColorStop(1, 'rgba(22,184,81,.35)');
    ctx.strokeStyle = g; ctx.lineWidth = dpr;
    for (let i = 0; i < 30; i++) {
      ctx.globalAlpha = 0.18 + 0.5 * (1 - i / 30);
      ctx.beginPath();
      for (let x = 0; x <= W; x += 6 * dpr) {
        const u = x / W, env = Math.sin(Math.PI * u) * 0.8 + 0.2;
        const y = H * (0.72 + i * 0.006) + Math.sin(u * 5.2 + t + i * 0.13) * H * 0.07 * env + Math.sin(u * 2.1 - t * 0.7 + i * 0.05) * H * 0.05;
        x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    t += 0.006;
    if (!still) raf = requestAnimationFrame(draw);
  };
  draw();
  return () => { cancelAnimationFrame(raf); removeEventListener('resize', size); };
}

/* ============ markets ============ */
// A market overview built only from Tradier quotes and bars. Tradier has no futures, forex, crypto or bond prices,
// so those markets show as the ETFs that track them. [symbol, name, ETF used for bars when the index has none]
const MK_IDX = [['SPX', 'S&P 500', 'SPY'], ['NDX', 'Nasdaq 100', 'QQQ'], ['DJX', 'Dow Jones (1/100)', 'DIA'], ['RUT', 'Russell 2000', 'IWM'], ['VIX', 'Cboe Volatility Index', null]];
const MK_ETF = Object.fromEntries(MK_IDX.filter(x => x[2]).map(x => [x[0], x[2]]));
const MK_TERM = [['VIX9D', '9-day'], ['VIX', '30-day']];
const MK_SECT = [['XLK', 'Technology'], ['XLC', 'Communication'], ['XLY', 'Consumer discretionary'], ['XLF', 'Financials'], ['XLI', 'Industrials'], ['XLV', 'Health care'],
  ['XLE', 'Energy'], ['XLB', 'Materials'], ['XLP', 'Consumer staples'], ['XLU', 'Utilities'], ['XLRE', 'Real estate']];
const MK_CROSS = [['SHY', 'Treasuries 1–3 yr', 'Rates'], ['IEF', 'Treasuries 7–10 yr', 'Rates'], ['TLT', 'Treasuries 20+ yr', 'Rates'], ['HYG', 'High-yield bonds', 'Credit'],
  ['UUP', 'US dollar index', 'Currency'], ['FXE', 'Euro', 'Currency'], ['GLD', 'Gold', 'Metals'], ['SLV', 'Silver', 'Metals'],
  ['USO', 'Crude oil', 'Energy'], ['UNG', 'Natural gas', 'Energy'], ['IBIT', 'Bitcoin', 'Crypto'], ['ETHA', 'Ether', 'Crypto']];
// Cboe's Treasury yield indices quote the yield times ten (TNX 42.5 = 4.25%).
const MK_YLD = [['IRX', '13 wk'], ['FVX', '5 yr'], ['TNX', '10 yr'], ['TYX', '30 yr']];
// Movers are ranked within this fixed list of large, liquid names and broad ETFs (no leveraged ETFs, which would top every list).
const MK_UNIV = ('AAPL MSFT NVDA AMZN GOOGL META TSLA AVGO ORCL CRM ADBE NOW IBM CSCO INTC AMD QCOM TXN MU ARM SMCI PLTR NFLX UBER SHOP COIN MSTR PYPL ' +
  'JPM BAC WFC GS MS C V MA UNH LLY JNJ ABBV MRK PFE CVS XOM CVX WMT COST HD PG KO PEP MCD SBUX NKE DIS BA CAT DE GE LMT F GM T VZ ' +
  'SPY QQQ IWM DIA SMH XBI KRE ARKK EEM FXI').split(' ');
const MK_RANGES = {'1D': ['5min', 5, 1], '5D': ['15min', 9, 5], '1M': ['daily', 35, 0], '6M': ['daily', 190, 0], '1Y': ['daily', 370, 0]}; // [interval, days asked for, sessions kept]
const MK_KEY = 'strikelab.markets';
const MK = {q: new Map(), bars: new Map(), gone: new Set(), err: '', heroErr: '', at: 0, clock: null, hero: 'SPX', range: '1D', hp: null};
const mkCore = () => [...new Set([...MK_IDX.map(x => x[0]), ...MK_TERM.map(x => x[0]), ...MK_SECT.map(x => x[0]), ...MK_CROSS.map(x => x[0]), ...MK_YLD.map(x => x[0])])];
const mkSyms = () => [...new Set([...mkCore(), ...MK_UNIV])];
const mkPx = v => v == null ? '—' : v.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const mkPct = v => v == null ? '—' : signPct(v, 2);
const mkCls = v => v > 0 ? 'up' : v < 0 ? 'dn' : '';
const mkHm = min => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
const mkDollars = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(1) + 'B' : '$' + Math.round(v / 1e6) + 'M';
const mkHas = s => MK.q.has(s) && !MK.gone.has(s);

// Without Tradier: one seeded "market move" per day that every symbol follows by its own beta, so the page reads like one market.
const MK_BASE = {SPX: 7720, NDX: 25700, DJX: 478, RUT: 2460, VIX: 16.2, VIX9D: 15.1, IRX: 38.9, FVX: 39.6, TNX: 41.8, TYX: 47.2, DIA: 477.5,
  XLK: 291, XLC: 116, XLY: 236, XLF: 54, XLI: 152, XLV: 145, XLE: 92, XLB: 92, XLP: 80, XLU: 85, XLRE: 42,
  SHY: 83, IEF: 96, TLT: 89, HYG: 81, UUP: 27, FXE: 107, GLD: 380, SLV: 45, USO: 72, UNG: 14, IBIT: 60, ETHA: 25};
const MK_BETA = {SPX: [1, .05], NDX: [1.3, .15], DJX: [.8, .15], RUT: [1.2, .3], VIX: [-6, 2], VIX9D: [-8, 3], SPY: [1, .05], QQQ: [1.3, .15], IWM: [1.2, .3], DIA: [.8, .15]};
function mkSimQuote(sym) {
  const day = ymd(new Date()), m = (mulberry(hashStr('market' + day))() - 0.45) * 2, r = mulberry(hashStr(sym + day));
  const [b, idio] = MK_BETA[sym] || (MK_SECT.some(x => x[0] === sym) ? [.9, .6] : MK_CROSS.some(x => x[0] === sym) ? [.1, .8] : MK_YLD.some(x => x[0] === sym) ? [.3, .5] : [1.1, 2.4]);
  const pct = b * m + (r() - 0.5) * 2 * idio, last = MK_BASE[sym] ?? quote(sym).price, prev = last / (1 + pct / 100);
  const idx = MK_IDX.some(x => x[0] === sym) || MK_TERM.some(x => x[0] === sym) || MK_YLD.some(x => x[0] === sym);
  return {sym, name: MK_NAMES[sym] || TICKERS[sym]?.[0] || sym, last, prev, chg: last - prev, pct, vol: idx ? 0 : Math.round(3e6 + r() * 6e7)};
}
const MK_NAMES = Object.fromEntries([...MK_IDX, ...MK_SECT, ...MK_CROSS].map(x => [x[0], x[1]]));
// Bars ending at the simulated quote: a seeded random walk pinned at both ends (the prior close for 1D).
function mkSimBars(sym, range) {
  const q = MK.q.get(sym) || mkSimQuote(sym), [iv, , keep] = MK_RANGES[range], rnd = mulberry(hashStr(sym + range + ymd(new Date()))), now = Date.now(), ts = [];
  if (iv !== 'daily') {
    const step = iv === '5min' ? 5 : 15, days = [];
    for (let d = 0; days.length < keep && d < 20; d++) { const day = addDays(new Date(), -d); if (isWeekday(day) && +nyTime(day, 9, 30) < now) days.unshift(day); }
    for (const day of days) for (let m = 570; m < 960; m += step) { const t = +nyTime(day, Math.floor(m / 60), m % 60); if (t < now) ts.push(t); }
  } else {
    const n = {'1M': 22, '6M': 126, '1Y': 252}[range];
    for (let d = 0; ts.length < n && d < 400; d++) { const day = addDays(new Date(), -d); if (isWeekday(day)) ts.unshift(+nyTime(day, 9, 30)); }
  }
  const n = ts.length; if (!n) return [];
  const sd = (iv === 'daily' ? 0.011 : iv === '15min' ? 0.0024 : 0.0013) * (/^VIX/.test(sym) ? 4 : MK_BASE[sym] || MK_BETA[sym] ? 1 : 1.8);
  const w = [0]; for (let i = 1; i <= n; i++) w.push(w[i - 1] + (rnd() - 0.5) * 2 * sd);
  const b = Math.log(q.last), a = range === '1D' ? Math.log(q.prev) : b - (rnd() - 0.42) * sd * Math.sqrt(n) * 1.6;
  const px = w.map((x, i) => Math.exp(a + (b - a) * i / n + x - w[n] * i / n));
  return ts.map((t, i) => { const o = px[i], c = px[i + 1], wig = () => 1 + rnd() * sd * 0.6; return {t, o, c, h: Math.max(o, c) * wig(), l: Math.min(o, c) / wig(), v: 0}; });
}

function mkNorm(q) {
  const last = q.last ?? (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.prevClose), prev = q.prevClose ?? (last != null && q.change != null ? last - q.change : null);
  if (last == null) return null;
  const chg = q.change ?? (prev != null ? last - prev : null);
  return {sym: q.symbol, name: q.name || q.symbol, last, prev, chg, pct: q.changePct ?? (prev ? (last / prev - 1) * 100 : null), vol: q.volume || 0};
}
async function mkLoadQuotes(seq) {
  const syms = mkSyms();
  if (!LIVE.on) { for (const s of syms) MK.q.set(s, mkSimQuote(s)); MK.at = Date.now(); return; }
  const parts = []; for (let i = 0; i < syms.length; i += 20) parts.push(syms.slice(i, i + 20)); // the quotes route takes 20 at a time
  const res = await Promise.allSettled(parts.map(p => api('/api/quotes?symbols=' + p.join(','))));
  if (seq !== routeSeq) return;
  let err = '';
  for (const r of res) {
    if (r.status === 'rejected') { err = r.reason.message; continue; }
    for (const q of r.value.quotes) { const o = mkNorm(q); if (o) { MK.q.set(o.sym, o); MK.gone.delete(o.sym); } else MK.gone.add(q.symbol); }
    for (const u of r.value.unmatched || []) MK.gone.add(u);
  }
  MK.err = err; if (res.some(r => r.status === 'fulfilled')) MK.at = Date.now();
}
// Bars for the hero chart and the index sparklines, cached here (a minute intraday, ten minutes daily). An index Tradier has no bars for falls back to its ETF.
async function mkLoadBars(sym, range, force) {
  const key = sym + '|' + range, hit = MK.bars.get(key), [iv, days, keep] = MK_RANGES[range];
  if (hit && !force && Date.now() - hit.at < (iv === 'daily' ? 10 * 60e3 : 55e3)) return hit;
  let bars, via = null;
  if (!LIVE.on) bars = mkSimBars(sym, range);
  else {
    const get = s => api('/api/bars?' + new URLSearchParams({symbol: s, interval: iv, days})).then(r => r.bars);
    try { bars = await get(sym); } catch (e) { if (!MK_ETF[sym]) throw e; bars = []; }
    if (!bars.length && MK_ETF[sym]) { via = MK_ETF[sym]; bars = await get(via); }
  }
  if (keep) { const dates = [...new Set(bars.map(b => etInfo(b.t).date))].slice(-keep); bars = bars.filter(b => dates.includes(etInfo(b.t).date)); }
  const out = {at: Date.now(), bars, via};
  MK.bars.set(key, out);
  return out;
}
// Points to draw: x runs 0..1 (the 9:30-4:00 session for 1D, so the line fills in through the day); the base is the prior close for 1D.
function mkSeries(sym, range) {
  const hit = MK.bars.get(sym + '|' + range), q = MK.q.get(sym);
  if (!hit?.bars.length) return null;
  const b = hit.bars, n = b.length, day = range === '1D', lastE = etInfo(b[n - 1].t);
  const pts = b.map((x, i) => ({t: x.t, v: x.c, x: day ? clamp((etInfo(x.t).min + 5 - 570) / 390, 0, 1) : n > 1 ? i / (n - 1) : 1}));
  const live = !hit.via && q && MK_RANGES[range][0] !== 'daily' && lastE.date === etInfo(Date.now()).date;
  if (live) pts[n - 1].v = q.last; // the newest bar follows the latest quote between bar reloads
  if (day) pts.unshift({t: b[0].t, v: b[0].o, x: 0});
  const base = day && !hit.via && q?.prev ? q.prev : b[0].o;
  return {pts, base, via: hit.via, hi: Math.max(...b.map(x => x.h), live ? q.last : -Infinity), lo: Math.min(...b.map(x => x.l), live ? q.last : Infinity), open: b.filter(x => etInfo(x.t).date === lastE.date)[0]?.o};
}

function pageMarkets() {
  document.title = 'Markets — StrikeLab';
  try { const p = JSON.parse(lsGet(MK_KEY) || '{}') || {}; MK.hero = p.hero || MK.hero; MK.range = p.range || MK.range; } catch { /* a damaged setting keeps the defaults */ }
  if (!MK_IDX.some(x => x[0] === MK.hero)) MK.hero = 'SPX';
  if (!MK_RANGES[MK.range]) MK.range = '1D';
  MK.hp = null;
  app.innerHTML = `<section class="wrap mk-page">
    <div class="mk-subnav"><a href="#/markets" class="on">Overview</a><a href="#/markets/heatmap">Heatmap</a></div>
    <div class="mk-head"><div><h1>Markets</h1><p class="muted" id="mkSrc">Loading quotes…</p></div><span class="muted mk-upd" id="mkUpd"></span></div>
    <div class="mk-top">
      <div class="mk-card mk-hero">
        <div class="mk-tabs"><div class="seg" id="mkHeroSeg"></div><div class="seg" id="mkRangeSeg">${Object.keys(MK_RANGES).map(k => `<button data-mkrange="${k}">${k}</button>`).join('')}</div></div>
        <div class="mk-hero-head" id="mkHeroHead"></div>
        <div class="mk-chart" id="mkChartBox"></div>
        <div class="mk-hero-foot" id="mkHeroFoot"></div>
      </div>
      <div class="mk-card"><div class="mk-h"><h2>US indices</h2><span class="muted">Today</span></div><div id="mkIdx"></div></div>
    </div>
    <div class="mk-row3"><div class="mk-card" id="mkSession"></div><div class="mk-card" id="mkVol"></div><div class="mk-card" id="mkBreadth"></div></div>
    <div class="mk-card"><div class="mk-h"><h2>Sectors</h2><span class="muted">SPDR sector ETFs, ranked by today's change</span></div><div class="mk-sect" id="mkSect"></div></div>
    <div class="mk-row2"><div class="mk-card" id="mkCross"></div><div class="mk-card" id="mkYld"></div></div>
    <div class="mk-card"><div class="mk-h"><h2>Movers</h2><span class="muted">Within ${MK_UNIV.length} large, liquid US stocks and ETFs</span></div><div class="mk-movers" id="mkMovers"></div></div>
    <p class="muted mk-foot">Tradier has no futures, currency, crypto or bond prices, so those markets are shown through ETFs that track them, marked ETF. Click any row for its chart; Options opens the builder.</p>
  </section>`;
  const root = $('.mk-page'), seq = routeSeq;
  root.addEventListener('click', e => {
    const h = e.target.closest('[data-mkhero]'), r = e.target.closest('[data-mkrange]');
    if (!h && !r) return;
    if (h) MK.hero = h.dataset.mkhero; else MK.range = r.dataset.mkrange;
    lsSet(MK_KEY, JSON.stringify({hero: MK.hero, range: MK.range}));
    MK.heroErr = ''; MK.hp = null; mkHeroAll();
    mkLoadBars(MK.hero, MK.range).then(() => { if (seq === routeSeq) mkHeroAll(); }, er => { if (seq === routeSeq) { MK.heroErr = er.message; mkHero(); } });
  });
  const box = $('#mkChartBox');
  box.addEventListener('pointermove', mkHover);
  box.addEventListener('pointerleave', () => { $('#mkHov')?.setAttribute('hidden', ''); });
  const ro = new ResizeObserver(throttled(() => { if ($('#mkChartBox')) mkHero(); }, 120)); ro.observe(box);
  mkRefresh(seq, true);
  let n = 0;
  const t = setInterval(() => {
    if (seq !== routeSeq) return;
    mkSession();
    if (document.hidden) return;
    // Quotes every 30 s, or every minute while the main symbols stream.
    if (++n % (priceStreaming() ? 60 : 30) === 0) mkRefresh(seq);
  }, 1000);
  return () => { clearInterval(t); ro.disconnect(); };
}
async function mkRefresh(seq, first) {
  const st = LIVE.on ? api('/api/status').then(s => { MK.clock = s.clock || null; }, () => {}) : null;
  await mkLoadQuotes(seq);
  if (seq !== routeSeq) return;
  await st;
  mkRenderQuotes();
  if (first) streamWant(mkCore(), eventsAccount(), mkOnQuotes);
  const idx = MK_IDX.map(x => x[0]).filter(s => !MK.gone.has(s));
  const jobs = idx.map(s => mkLoadBars(s, '1D').catch(() => null));
  const hero = mkLoadBars(MK.hero, MK.range).then(() => { MK.heroErr = ''; }, e => { MK.heroErr = e.message; });
  await Promise.all([...jobs, hero]);
  if (seq !== routeSeq) return;
  mkIdx(); mkHeroAll();
}
// Streamed prices update the main symbols between quote refreshes.
const mkOnQuotes = throttled(() => {
  if (!$('.mk-page')) return;
  for (const s of mkCore()) {
    const t = STREAM.ticks.get(s), o = MK.q.get(s), px = t && tickPx(t);
    if (!o || px == null) continue;
    if (t.prevClose != null) o.prev = t.prevClose;
    o.last = px;
    if (o.prev) { o.chg = px - o.prev; o.pct = (px / o.prev - 1) * 100; }
  }
  mkRenderQuotes();
}, 1000);

function mkRenderQuotes() {
  if (!$('.mk-page')) return;
  const sim = !LIVE.on, s = LIVE.status || {};
  $('#mkSrc').innerHTML = sim ? `<b class="mk-simtag">Simulated</b> ${isDemo() ? 'This demo runs on simulated prices.' : s.noServer ? 'Start the StrikeLab server (npm start) for Tradier prices.' : 'Add a Tradier token to .env and restart the server for live prices.'}`
    : `Tradier ${LIVE.delayed ? 'sandbox, about 15 minutes delayed' : 'real-time'} quotes, ${priceStreaming() ? 'streaming for indices, sectors and ETFs; the rest refresh every minute' : 'refreshed every 30 seconds'}.${MK.err ? ` <span class="dn">Couldn't refresh: ${esc(MK.err)}</span>` : ''}`;
  if (MK.at) { const e = etInfo(MK.at); $('#mkUpd').textContent = `Updated ${mkHm(e.min)} ET`; }
  mkHeroAll(); mkIdx(); mkSession(); mkVol(); mkBreadth(); mkSect(); mkCross(); mkYld(); mkMovers();
}
function mkHeroAll() {
  $('#mkHeroSeg').innerHTML = MK_IDX.filter(x => !MK.gone.has(x[0])).map(([s]) => `<button data-mkhero="${s}" class="${s === MK.hero ? 'on' : ''}">${s}</button>`).join('');
  $$('#mkRangeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mkrange === MK.range));
  const q = MK.q.get(MK.hero), s = mkSeries(MK.hero, MK.range), d1 = mkSeries(MK.hero, '1D'), name = MK_NAMES[MK.hero] || MK.hero;
  let chg = q?.chg, pct = q?.pct, when = 'today';
  if (MK.range !== '1D' && s) { const a = s.pts[0].v, b = s.pts[s.pts.length - 1].v; chg = b - a; pct = (b / a - 1) * 100; when = {'5D': 'past 5 days', '1M': 'past month', '6M': 'past 6 months', '1Y': 'past year'}[MK.range]; }
  if (MK.range !== '1D' && s?.via) chg = null;
  $('#mkHeroHead').innerHTML = `<div><div class="mk-hero-name">${esc(name)} <span class="muted">${MK.hero}</span></div>
    <div class="mk-hero-px"><b>${mkPx(q?.last)}</b><span class="${mkCls(pct)}">${chg != null ? (chg > 0 ? '+' : '') + mkPx(chg) + ' ' : ''}(${mkPct(pct)})</span><small class="muted">${when}</small></div></div>`;
  const st = (k, v) => `<div><small>${k}</small><b>${v}</b></div>`;
  $('#mkHeroFoot').innerHTML = `<div class="mk-stats">${st('Prev close', mkPx(q?.prev))}${st('Open', mkPx(d1 && !d1.via ? d1.open : null))}${st('Day range', d1 && !d1.via ? `${mkPx(d1.lo)} – ${mkPx(d1.hi)}` : '—')}</div>
    <div class="mk-links"><a class="btn sm" href="#/chart/${MK.hero}">Open chart &rsaquo;</a>${MK.hero === 'VIX' ? '' : `<a class="btn sm blue" href="#/build/long-call/${MK.hero}">Options builder &rsaquo;</a>`}</div>`;
  mkHero();
}
function mkHero() {
  const box = $('#mkChartBox'); if (!box) return;
  const s = mkSeries(MK.hero, MK.range);
  if (!s) { box.innerHTML = `<div class="mk-msg">${MK.heroErr ? esc(MK.heroErr) : MK.bars.has(MK.hero + '|' + MK.range) ? `No ${MK.range} bars for ${MK.hero}.` : 'Loading…'}</div>`; return; }
  const W = Math.max(260, box.clientWidth), H = W < 560 ? 210 : 280, R = 62, T = 12, B = 24, iw = W - R, ih = H - T - B;
  const vs = s.pts.map(p => p.v).concat(MK.range === '1D' ? [s.base] : []);
  let lo = Math.min(...vs), hi = Math.max(...vs); const pad = (hi - lo) * 0.08 || hi * 0.002; lo -= pad; hi += pad;
  const X = x => x * iw, Y = v => T + (hi - v) / (hi - lo) * ih, last = s.pts[s.pts.length - 1];
  const up = last.v >= (MK.range === '1D' ? s.base : s.pts[0].v), col = up ? '#3ad37a' : '#ff5470';
  const line = s.pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)},${Y(p.v).toFixed(1)}`).join('');
  const area = `${line}L${X(last.x).toFixed(1)},${T + ih}L${X(s.pts[0].x).toFixed(1)},${T + ih}Z`;
  const yt = niceTicks(lo, hi, H < 230 ? 4 : 5).filter(v => v >= lo && v <= hi);
  const xl = []; // [x 0..1, label]
  if (MK.range === '1D') for (let h = 10; h <= 15; h += W < 560 ? 2 : 1) xl.push([(h * 60 - 570) / 390, (h > 12 ? h - 12 : h) + (h >= 12 ? 'pm' : 'am')]);
  else {
    let prev = '', lastX = -999;
    for (const p of s.pts) {
      const e = etInfo(p.t), k = MK.range === '5D' || MK.range === '1M' ? e.date : e.date.slice(0, 7);
      if (k === prev) continue; prev = k;
      if (X(p.x) - lastX < (W < 560 ? 46 : 60) || X(p.x) > iw - 20) continue; lastX = X(p.x);
      const [y, m, d] = e.date.split('-').map(Number);
      xl.push([p.x, MK.range === '5D' ? `${e.wd} ${d}` : MK.range === '1M' ? `${MONTHS[m - 1]} ${d}` : m === 1 ? String(y) : MONTHS[m - 1]]);
    }
  }
  const baseY = Y(s.base);
  box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(MK.hero)} ${MK.range} price chart">
    <defs><linearGradient id="mkGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".32"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
    ${yt.map(v => `<line x1="0" x2="${iw}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="mk-grid"/><text x="${iw + 8}" y="${(Y(v) + 4).toFixed(1)}" class="mk-ax">${v.toLocaleString('en-US')}</text>`).join('')}
    ${xl.map(([x, t]) => `<text x="${X(x).toFixed(1)}" y="${H - 6}" class="mk-ax" text-anchor="${X(x) < 24 ? 'start' : 'middle'}">${t}</text>`).join('')}
    ${MK.range === '1D' ? `<line x1="0" x2="${iw}" y1="${baseY.toFixed(1)}" y2="${baseY.toFixed(1)}" class="mk-base"/>` : ''}
    <path d="${area}" fill="url(#mkGrad)"/><path d="${line}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="${X(last.x).toFixed(1)}" cy="${Y(last.v).toFixed(1)}" r="3.5" fill="${col}"/>
    <rect x="${iw + 2}" y="${(Y(last.v) - 10).toFixed(1)}" width="${R - 4}" height="20" rx="4" fill="${col}"/><text x="${iw + 8}" y="${(Y(last.v) + 4).toFixed(1)}" class="mk-ax mk-lastlbl">${mkPx(last.v)}</text>
  </svg><div class="mk-hov" id="mkHov" hidden><i></i><span></span></div>${s.via ? `<div class="mk-via">Chart: ${s.via} (ETF). Tradier has no bars for ${MK.hero}.</div>` : ''}`;
  MK.hp = {s, X, Y, iw};
}
function mkHover(e) {
  const hp = MK.hp, el = $('#mkHov'); if (!hp || !el) return;
  const r = e.currentTarget.getBoundingClientRect(), mx = e.clientX - r.left;
  if (mx > hp.iw) return el.setAttribute('hidden', '');
  const p = hp.s.pts.reduce((b, q) => Math.abs(hp.X(q.x) - mx) < Math.abs(hp.X(b.x) - mx) ? q : b), i = etInfo(p.t);
  const ref = MK.range === '1D' ? hp.s.base : hp.s.pts[0].v, [y, m, d] = i.date.split('-').map(Number);
  el.hidden = false;
  el.style.left = hp.X(p.x) + 'px';
  el.querySelector('i').style.top = hp.Y(p.v) + 'px';
  el.querySelector('span').innerHTML = `${MK.range === '1D' ? mkHm(i.min) + ' ET' : MK.range === '5D' ? `${i.wd} ${MONTHS[m - 1]} ${d} ${mkHm(i.min)}` : `${MONTHS[m - 1]} ${d}, ${y}`} · <b>${mkPx(p.v)}</b> <span class="${mkCls(p.v - ref)}">${mkPct((p.v / ref - 1) * 100)}</span>`;
}
function mkSpark(sym) {
  const s = mkSeries(sym, '1D');
  if (!s || s.pts.length < 2) return '<svg class="mk-spark" viewBox="0 0 100 32"></svg>';
  const vs = s.pts.map(p => p.v).concat(s.base), lo = Math.min(...vs), hi = Math.max(...vs) || 1, Y = v => 2 + (hi - v) / ((hi - lo) || 1) * 28;
  const col = s.pts[s.pts.length - 1].v >= s.base ? '#3ad37a' : '#ff5470';
  return `<svg class="mk-spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2="100" y1="${Y(s.base).toFixed(1)}" y2="${Y(s.base).toFixed(1)}" class="mk-base"/>
    <polyline points="${s.pts.map(p => `${(p.x * 100).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="${col}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}
function mkIdx() {
  const el = $('#mkIdx'); if (!el) return;
  el.innerHTML = MK_IDX.filter(x => mkHas(x[0])).map(([s, name]) => { const q = MK.q.get(s);
    return `<a class="mk-irow" href="#/chart/${s}"><span class="mk-nm"><b>${s}</b><small>${esc(name)}</small></span>${mkSpark(s)}
      <span class="mk-num"><b>${mkPx(q.last)}</b><small class="${mkCls(q.pct)}">${mkPct(q.pct)}</small></span></a>`; }).join('') || '<p class="muted">No index quotes.</p>';
}
// The session: Tradier's clock when connected; otherwise New York hours (and in both cases, the next open skips weekends but not holidays).
function mkSession() {
  const el = $('#mkSession'); if (!el) return;
  const now = Date.now(), e = etInfo(now), wk = !['Sat', 'Sun'].includes(e.wd), c = LIVE.on ? MK.clock : null;
  const state = c?.state || (!wk ? 'closed' : e.min < 240 ? 'closed' : e.min < 570 ? 'premarket' : e.min < 960 ? 'open' : e.min < 1200 ? 'postmarket' : 'closed');
  const at = (h, m) => +nyTime(new Date(), h, m);
  const nextOpen = () => { for (let d = 0; d < 8; d++) { const t = +nyTime(addDays(new Date(), d), 9, 30); if (t > now && !['Sat', 'Sun'].includes(etInfo(t).wd)) return t; } return null; };
  let next = null, what = '';
  if (state === 'open') { const [h, m] = /^\d{1,2}:\d{2}$/.test(c?.nextChange || '') ? c.nextChange.split(':').map(Number) : [16, 0]; next = at(h, m); what = 'Closes'; }
  else { next = nextOpen(); what = 'Opens'; }
  const left = next && next > now ? next - now : null, hrs = left ? Math.floor(left / 36e5) : 0, mins = left ? Math.floor(left % 36e5 / 6e4) : 0, secs = left ? Math.floor(left % 6e4 / 1e3) : 0;
  const cd = left == null ? '' : hrs >= 24 ? `${Math.floor(hrs / 24)}d ${hrs % 24}h` : hrs ? `${hrs}h ${String(mins).padStart(2, '0')}m` : `${mins}m ${String(secs).padStart(2, '0')}s`;
  const prog = state === 'open' ? clamp((e.min - 570) / 390, 0, 1) : null;
  const lbl = {open: 'Market open', premarket: 'Pre-market', postmarket: 'After hours', closed: 'Market closed'}[state] || cap(state);
  el.innerHTML = `<div class="mk-h"><h2>Session</h2><span class="muted">${mkHm(e.min)} ET</span></div>
    <div class="mk-state ${state === 'open' ? 'on' : ''}"><i></i>${lbl}</div>
    ${cd ? `<p class="mk-cd">${what} in <b>${cd}</b></p>` : ''}
    ${prog != null ? `<div class="mk-prog" title="Share of the 9:30–4:00 session elapsed"><i style="width:${(prog * 100).toFixed(1)}%"></i></div><div class="mk-prog-l muted"><span>9:30</span><span>4:00 pm</span></div>` : ''}
    <p class="muted mk-note">${c?.description ? esc(c.description) + '. ' : ''}${LIVE.on ? 'From Tradier’s market clock.' : 'New York hours (simulated data).'} The next open skips weekends, not holidays.</p>`;
}
function mkVol() {
  const el = $('#mkVol'); if (!el) return;
  const v = MK.q.get('VIX'), spx = MK.q.get('SPX');
  if (!mkHas('VIX')) { el.innerHTML = '<div class="mk-h"><h2>Volatility</h2></div><p class="muted">Tradier didn’t return a VIX quote.</p>'; return; }
  const term = MK_TERM.filter(([s]) => mkHas(s)).map(([s, l]) => [s, l, MK.q.get(s).last]), mx = Math.max(...term.map(t => t[2]));
  const v9 = mkHas('VIX9D') ? MK.q.get('VIX9D').last : null, ratio = v9 ? v9 / v.last : null;
  const move = spx && mkHas('SPX') ? spx.last * v.last / 100 / Math.sqrt(252) : null;
  el.innerHTML = `<div class="mk-h"><h2>Volatility</h2><a class="muted" href="#/chart/VIX">VIX chart &rsaquo;</a></div>
    <div class="mk-big"><b>${mkPx(v.last)}</b><span class="${mkCls(v.pct)}">${v.chg != null ? (v.chg > 0 ? '+' : '') + mkPx(v.chg) : ''} (${mkPct(v.pct)})</span></div>
    ${term.length > 1 ? `<div class="mk-term">${term.map(([s, l, x]) => `<div><span>${l}<small>${s}</small></span><i style="width:${(x / mx * 100).toFixed(1)}%"></i><b>${mkPx(x)}</b></div>`).join('')}</div>` : ''}
    ${ratio ? `<p class="mk-note"><b class="${ratio < 1 ? 'up' : 'dn'}">${ratio < 1 ? 'Contango' : 'Backwardation'}</b> · VIX9D / VIX ${ratio.toFixed(2)}. ${ratio < 1 ? 'Implied volatility for the next 9 days is below the 30-day level, as usual in calm markets.' : 'Implied volatility for the next 9 days is above the 30-day level, which tends to happen under stress.'}</p>` : ''}
    ${move ? `<p class="mk-note muted">Implied one-day S&amp;P 500 move: about ±${mkPx(move)} points (${(v.last / Math.sqrt(252)).toFixed(2)}%), from VIX ÷ √252. A rule of thumb, not a forecast.</p>` : ''}`;
}
function mkBreadth() {
  const el = $('#mkBreadth'); if (!el) return;
  const u = MK_UNIV.filter(mkHas).map(s => MK.q.get(s)).filter(q => q.pct != null), up = u.filter(q => q.pct > 0).length, dn = u.filter(q => q.pct < 0).length;
  const sec = MK_SECT.filter(x => mkHas(x[0])).map(x => MK.q.get(x[0])), sUp = sec.filter(q => q.pct > 0).length;
  const med = u.length ? u.map(q => q.pct).sort((a, b) => a - b)[Math.floor(u.length / 2)] : null;
  el.innerHTML = `<div class="mk-h"><h2>Breadth</h2><span class="muted">${u.length} names</span></div>
    <div class="mk-ad"><i class="a" style="flex:${up || 0.001}"></i><i class="u" style="flex:${u.length - up - dn || 0.001}"></i><i class="d" style="flex:${dn || 0.001}"></i></div>
    <div class="mk-ad-l"><span class="up">${up} up</span><span class="muted">${u.length - up - dn} flat</span><span class="dn">${dn} down</span></div>
    <dl class="mk-dl"><dt>Median change</dt><dd class="${mkCls(med)}">${mkPct(med)}</dd><dt>Sectors up</dt><dd>${sUp} of ${sec.length}</dd></dl>
    <p class="muted mk-note">Counted within the movers list below, not the whole market.</p>`;
}
function mkSect() {
  const el = $('#mkSect'); if (!el) return;
  const rows = MK_SECT.filter(x => mkHas(x[0])).map(([s, n]) => ({s, n, q: MK.q.get(s)})).sort((a, b) => (b.q.pct ?? 0) - (a.q.pct ?? 0));
  el.innerHTML = rows.map(({s, n, q}) => { const p = q.pct ?? 0, a = Math.min(1, Math.abs(p) / 2.5) * 0.75 + 0.08;
    return `<a class="mk-tile" href="#/chart/${s}" style="background:${p >= 0 ? `rgba(22,184,81,${a.toFixed(2)})` : `rgba(209,31,60,${a.toFixed(2)})`}" title="${esc(n)} (${s}): ${mkPx(q.last)}">
      <span>${esc(n)}</span><small>${s}</small><b>${mkPct(q.pct)}</b></a>`; }).join('') || '<p class="muted">No sector quotes.</p>';
}
function mkCross() {
  const el = $('#mkCross'); if (!el) return;
  let grp = '';
  el.innerHTML = `<div class="mk-h"><h2>Rates, currencies, commodities &amp; crypto</h2></div><div class="mk-list">${MK_CROSS.filter(x => mkHas(x[0])).map(([s, n, g]) => { const q = MK.q.get(s), h = g !== grp ? (grp = g, `<div class="mk-grp">${g}</div>`) : '';
    return `${h}<div class="mk-lrow"><a href="#/chart/${s}" class="mk-nm"><b>${esc(n)}</b><small><span class="mk-etf">ETF</span> ${s}</small></a><span class="mk-r">${mkPx(q.last)}</span><span class="mk-r ${mkCls(q.pct)}">${mkPct(q.pct)}</span><a class="mk-opt" href="#/build/long-call/${s}" title="${s} options in the builder">Options</a></div>`; }).join('')}</div>
    <p class="muted mk-note">ETF prices stand in for each market and track it only roughly (fund fees, futures roll).</p>`;
}
function mkYld() {
  const el = $('#mkYld'); if (!el) return;
  const pts = MK_YLD.filter(x => mkHas(x[0])).map(([s, l]) => { const q = MK.q.get(s), k = q.last > 15 ? 10 : 1; return {s, l, y: q.last / k, p: q.chg != null ? (q.last - q.chg) / k : null}; });
  el.hidden = pts.length < 2;
  if (pts.length < 2) { el.previousElementSibling?.classList.add('mk-wide'); return; }
  el.previousElementSibling?.classList.remove('mk-wide');
  const W = 300, H = 120, vs = pts.flatMap(p => [p.y, p.p]).filter(v => v != null), lo = Math.min(...vs) - 0.05, hi = Math.max(...vs) + 0.05;
  const X = i => 22 + i * (W - 44) / (pts.length - 1), Y = v => 12 + (hi - v) / (hi - lo) * (H - 34);
  const path = k => pts.every(p => p[k] != null) ? pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p[k]).toFixed(1)}`).join('') : '';
  const t10 = pts.find(p => p.s === 'TNX'), t3 = pts.find(p => p.s === 'IRX'), sp = t10 && t3 ? (t10.y - t3.y) * 100 : null;
  el.innerHTML = `<div class="mk-h"><h2>Treasury yields</h2><span class="muted">Cboe yield indices</span></div>
    <svg class="mk-curve" viewBox="0 0 ${W} ${H}" role="img" aria-label="Treasury yield curve"><path d="${path('p')}" class="mk-base" fill="none"/><path d="${path('y')}" fill="none" stroke="var(--accent)" stroke-width="2"/>
      ${pts.map((p, i) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="3" fill="var(--accent)"/><text x="${X(i).toFixed(1)}" y="${H - 4}" class="mk-ax" text-anchor="middle">${p.l}</text>`).join('')}</svg>
    <div class="mk-list">${pts.map(p => { const bp = p.p != null ? Math.round((p.y - p.p) * 100) : null;
      return `<div class="mk-lrow y"><a href="#/chart/${p.s}" class="mk-nm"><b>${p.l}</b><small>${p.s}</small></a><span class="mk-r">${p.y.toFixed(3)}%</span><span class="mk-r ${mkCls(bp)}">${bp == null ? '—' : (bp > 0 ? '+' : '') + bp + ' bp'}</span></div>`; }).join('')}</div>
    <p class="muted mk-note">Dashed: the prior close.${sp != null ? ` 10 yr minus 13 wk: ${sp > 0 ? '+' : ''}${Math.round(sp)} bp${sp < 0 ? ' (inverted)' : ''}.` : ''}</p>`;
}
function mkMovers() {
  const el = $('#mkMovers'); if (!el) return;
  const u = MK_UNIV.filter(mkHas).map(s => MK.q.get(s)).filter(q => q.pct != null);
  const lists = [['Top gainers', [...u].sort((a, b) => b.pct - a.pct).filter(q => q.pct > 0).slice(0, 6), 'long-call'],
    ['Top losers', [...u].sort((a, b) => a.pct - b.pct).filter(q => q.pct < 0).slice(0, 6), 'long-put'],
    ['Most active', [...u].sort((a, b) => b.vol * b.last - a.vol * a.last).filter(q => q.vol > 0).slice(0, 6), 'long-call']];
  el.innerHTML = lists.map(([h, rows, strat]) => `<div><h3>${h}${h === 'Most active' ? ' <small class="muted">by dollar volume</small>' : ''}</h3>${rows.map(q => `<div class="mk-lrow m">
    <a href="#/chart/${q.sym}" class="mk-nm"><b>${q.sym}</b><small>${q.name !== q.sym ? esc(q.name) : h === 'Most active' ? mkDollars(q.vol * q.last) + ' traded' : ''}</small></a>
    <span class="mk-r">${mkPx(q.last)}</span><span class="mk-r ${mkCls(q.pct)}">${mkPct(q.pct)}</span><a class="mk-opt" href="#/build/${strat}/${q.sym}" title="${q.sym} options in the builder">Options</a></div>`).join('') || '<p class="muted">None yet.</p>'}</div>`).join('');
}

/* ============ stock heatmap ============ */
// #/markets/heatmap: an index (or every US listing) as a treemap, one tile per stock sized by market cap, volume or turnover
// (or equally) and colored by a change, a volume or range measure, or implied volatility, grouped by sector. The server
// (server.js "stock heatmap") sends the rows and fetches the slow measures in the background; without it the members come
// from data/indexes.json and data/stocks.json and the values are simulated.
const HMP_KEY = 'strikelab.heatmap';
// [label, kind, full color at]: 'chg' is a % change colored red/green to ±span; 'seq' runs [lo, hi] on one scale.
const HMP_M = {'1h': ['1 hour', 'chg', 1], '4h': ['4 hours', 'chg', 2], day: ['Today', 'chg', 3],
  '1w': ['1 week', 'chg', 6], '1m': ['1 month', 'chg', 12], '3m': ['3 months', 'chg', 20], '6m': ['6 months', 'chg', 30], ytd: ['Year to date', 'chg', 30], '1y': ['1 year', 'chg', 40],
  pre: ['Pre-market', 'chg', 2], post: ['After hours', 'chg', 2],
  rvol: ['Relative volume', 'seq', [0, 3], '×'], vlt: ['Day’s range (volatility)', 'seq', [0, 8], '%'], gap: ['Gap at the open', 'chg', 3], iv: ['Implied volatility', 'seq', [10, 90], '%']};
const HMP_MG = [['Change', ['1h', '4h', 'day']], ['Performance', ['1w', '1m', '3m', '6m', 'ytd', '1y']], ['Extended hours', ['pre', 'post']], ['Activity', ['rvol', 'vlt', 'gap', 'iv']]];
const HMP_SIZE = {cap: 'Market cap', v1d: 'Volume today', v1w: 'Volume, past week', v1m: 'Volume, past month', t1d: 'Dollar volume today', t1w: 'Dollar volume, past week', t1m: 'Dollar volume, past month', eq: 'Equal'};
const HMP_SG = [['', ['cap']], ['Volume', ['v1d', 'v1w', 'v1m']], ['Price × volume (turnover)', ['t1d', 't1w', 't1m']], ['', ['eq']]];
const HMP = {source: 'sp500', metric: 'day', size: 'cap', group: 'sector', zoom: null, find: '', data: null, table: null, idx: null, err: '', busy: false, tiles: [], at: 0, refreshing: false};
const HMP_UP = [[65, 69, 84], [53, 118, 78], [47, 158, 79], [48, 204, 90]], HMP_DN = [[65, 69, 84], [139, 68, 78], [191, 64, 69], [246, 53, 56]];
const HMP_IV = [[40, 56, 96], [61, 95, 158], [122, 91, 196], [196, 91, 176], [240, 131, 74]];
function hmpMix(stops, t) { const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i, a = stops[i], b = stops[i + 1]; return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * f)).join(',')})`; }
function hmpColor(v, m = HMP.metric) {
  if (v == null) return '#2c303b';
  const [, kind, span] = HMP_M[m];
  if (kind === 'seq') return hmpMix(HMP_IV, clamp((v - span[0]) / (span[1] - span[0]), 0, 1) * (HMP_IV.length - 1));
  return hmpMix(v >= 0 ? HMP_UP : HMP_DN, clamp(Math.abs(v) / span, 0, 1) * 3);
}
const hmpFmt = (v, m = HMP.metric) => v == null ? '—' : HMP_M[m][1] === 'seq' ? (m === 'rvol' ? v.toFixed(2) + '×' : v.toFixed(1) + '%') : signPct(v, 2);
const hmpBig = (v, usd = true) => (usd ? '$' : '') + (v >= 1e12 ? (v / 1e12).toFixed(2) + 'T' : v >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? Math.round(v / 1e3) + 'K' : Math.round(v));
const hmpSrcName = (id = HMP.source) => HMP.idx?.sources.find(x => x.id === id)?.name || 'S&P 500';
// Squarified treemap: items sorted largest first, each {v > 0}; returns them with x, y, w, h filling the box.
function hmpSquarify(items, x, y, w, h) {
  const out = [], total = items.reduce((a, b) => a + b.v, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const k = w * h / total, worst = (row, s) => { let mx = 0, mn = Infinity, sum = 0; for (const r of row) { sum += r.a; mx = Math.max(mx, r.a); mn = Math.min(mn, r.a); } return Math.max(s * s * mx / (sum * sum), sum * sum / (s * s * mn)); };
  let rest = items.map(it => ({it, a: it.v * k}));
  while (rest.length) {
    const s = Math.min(w, h); let n = 1, cur = worst(rest.slice(0, 1), s);
    while (n < rest.length) { const nx = worst(rest.slice(0, n + 1), s); if (nx > cur) break; cur = nx; n++; }
    const row = rest.slice(0, n), th = row.reduce((a, b) => a + b.a, 0) / s; let off = 0;
    for (const r of row) { const len = r.a / th; out.push(w >= h ? {...r.it, x, y: y + off, w: th, h: len} : {...r.it, x: x + off, y, w: len, h: th}); off += len; }
    if (w >= h) { x += th; w -= th; } else { y += th; h -= th; }
    rest = rest.slice(n);
  }
  return out;
}
async function hmpIdx() {
  if (!HMP.idx) HMP.idx = await fetch('data/indexes.json').then(r => r.ok ? r.json() : null).catch(() => null) || {sources: [{id: 'sp500', name: 'S&P 500'}], members: {}};
  return HMP.idx;
}
// Without a server: the built-in members with seeded values that follow one market move per measure, so it reads like a market.
async function hmpSim() {
  if (!HMP.table) HMP.table = await fetch('data/stocks.json').then(r => { if (!r.ok) throw new Error('data/stocks.json is missing.'); return r.json(); });
  const ix = await hmpIdx(), mem = HMP.source === 'all' ? null : new Set(ix.members[HMP.source] || []);
  const day = ymd(new Date()), m = HMP.metric, z = HMP.size, mk = k => (mulberry(hashStr('hm' + k + day))() - 0.45) * 2;
  const amp = {'1h': .3, '4h': .7, pre: .5, post: .4, gap: .6, '1w': 2.2, '1m': 4.5, '3m': 8, '6m': 12, ytd: 14, '1y': 18}[m] || 1, sect = {};
  const rows = HMP.table.rows.filter(r => r[2] > 0 && (!mem || mem.has(r[0]))).map(([s, n, sh, cap, sec, ind]) => {
    const r = mulberry(hashStr(s + m + day)), r0 = mulberry(hashStr(s + 'day' + day)), sv = sect[sec] ??= mk(sec + m) * 0.6;
    const pct = mk('day') + (sect[sec + 'd'] ??= mk(sec + 'day') * 0.6) + (r0() - 0.5) * 3, b = 0.6 + r() * 0.9, small = cap < 2e9 ? 1.8 : cap < 2e10 ? 1.3 : 1;
    const v = m === 'day' ? pct : m === 'iv' ? ({Utilities: 18, 'Consumer Non-Durables': 20, Finance: 22, 'Electronic Technology': 38, 'Technology Services': 34, 'Health Technology': 30}[sec] || 26) * (0.7 + r() * 0.7) * small
      : m === 'rvol' ? Math.exp((r() - 0.5) * 1.6) * (0.7 + r0() * 0.6) : m === 'vlt' ? (1 + r() * 2.5 + Math.abs(pct) * 0.5) * small
      : amp * (b * mk(m) + sv + (r() - 0.5) * 2) * (m === 'gap' || m === 'pre' ? 1 : small);
    const c = cap * (1 + pct / 100), px = c / sh, t1 = c * (0.002 + r0() * 0.012) * small, wk = 0.8 + r0() * 0.4;
    const size = {cap: c, eq: 1, t1d: t1, v1d: t1 / px, t1w: t1 * 5 * wk, v1w: t1 * 5 * wk / px, t1m: t1 * 21 * wk, v1m: t1 * 21 * wk / px}[z];
    return [s, n, px, pct, c, size, sec, ind, v];
  });
  return {asOf: HMP.table.asOf, src: HMP.table.src, source: HMP.source, sources: ix.sources, metric: m, size: z, at: Date.now(), rows, progress: {done: rows.length, total: rows.length}, quotes: {done: rows.length, total: rows.length}, sim: true};
}
async function hmpLoad(seq) {
  if (HMP.busy) return; HMP.busy = true;
  try {
    await hmpIdx();
    const d = LIVE.on ? await api(`/api/stockmap?source=${HMP.source}&metric=${HMP.metric}&size=${HMP.size}`) : await hmpSim();
    if (seq !== routeSeq) return;
    d.rows = d.rows.map(([s, n, last, pct, cap, size, sec, ind, v]) => ({s, n: n || s, last, pct, cap, size, sec, ind, v}));
    if (HMP.refreshing && d.refresh && !d.refresh.running) {
      HMP.refreshing = false;
      toast(d.refresh.err ? d.refresh.err : `Sizes refreshed from Robinhood: ${d.refresh.found} of ${d.refresh.total} stocks found.`, 5000);
    }
    HMP.data = d; HMP.err = '';
  } catch (e) { if (seq === routeSeq) HMP.err = e.message; }
  finally { HMP.busy = false; }
  if (seq === routeSeq) hmpRender();
}
function hmpOpts(groups, labels, cur) {
  return groups.map(([g, keys]) => { const o = keys.map(k => `<option value="${k}"${k === cur ? ' selected' : ''}>${Array.isArray(labels[k]) ? labels[k][0] : labels[k]}</option>`).join(''); return g ? `<optgroup label="${g}">${o}</optgroup>` : o; }).join('');
}
function hmpSrcOpts() {
  const s = HMP.idx?.sources || [{id: 'sp500', name: 'S&P 500'}];
  return s.map(x => `<option value="${x.id}"${x.id === HMP.source ? ' selected' : ''}>${esc(x.name)}${x.n ? ` (${x.n.toLocaleString('en-US')})` : ''}</option>`).join('');
}
function pageHeatmap() {
  document.title = 'Stock heatmap — StrikeLab';
  try { const p = JSON.parse(lsGet(HMP_KEY) || '{}') || {}; if (HMP_M[p.metric]) HMP.metric = p.metric; if (p.size === 'dvol') p.size = 't1d'; if (HMP_SIZE[p.size]) HMP.size = p.size; if (['sector', 'none'].includes(p.group)) HMP.group = p.group; if (/^[a-z0-9]{2,8}$/.test(p.source || '')) HMP.source = p.source; } catch { /* defaults */ }
  HMP.zoom = null; HMP.data = null; HMP.find = '';
  app.innerHTML = `<section class="wrap hmp">
    <div class="mk-subnav"><a href="#/markets">Overview</a><a href="#/markets/heatmap" class="on">Heatmap</a></div>
    <div class="mk-head"><div><h1 id="hmpTitle">${esc(hmpSrcName())} heatmap</h1><p class="muted" id="hmpSrc">Loading…</p></div><span class="muted mk-upd" id="hmpUpd"></span></div>
    <div class="svp-bar hmp-bar">
      <label class="svp-ctl">Source <select id="hmpSource">${hmpSrcOpts()}</select></label>
      <label class="svp-ctl">Size <select id="hmpSize">${hmpOpts(HMP_SG, HMP_SIZE, HMP.size)}</select></label>
      <label class="svp-ctl">Color <select id="hmpMetric">${hmpOpts(HMP_MG, HMP_M, HMP.metric)}</select></label>
      <label class="svp-ctl">Group <select id="hmpGroup"><option value="sector"${HMP.group === 'sector' ? ' selected' : ''}>Sector</option><option value="none"${HMP.group === 'none' ? ' selected' : ''}>No group</option></select></label>
      <input id="hmpFind" class="svp-sym hmp-find" placeholder="Find symbol" maxlength="7" aria-label="Find a symbol" autocomplete="off">
      <span id="hmpCrumb"></span><span class="svp-gap"></span><span class="muted hmp-sum" id="hmpSum"></span></div>
    <div class="hmp-note" id="hmpNote" hidden></div>
    <div class="hmp-map" id="hmpMap"><div class="mk-msg">Loading…</div></div>
    <div class="hmp-foot"><div class="hmp-leg" id="hmpLeg"></div><span class="muted" id="hmpSizes"></span></div>
    <div class="hmp-tip" id="hmpTip" hidden></div></section>`;
  const seq = routeSeq, map = $('#hmpMap');
  const save = () => lsSet(HMP_KEY, JSON.stringify({source: HMP.source, metric: HMP.metric, size: HMP.size, group: HMP.group}));
  hmpIdx().then(() => { if (seq !== routeSeq) return; if (!HMP.idx.sources.some(x => x.id === HMP.source)) HMP.source = 'sp500'; $('#hmpSource').innerHTML = hmpSrcOpts(); $('#hmpTitle').textContent = hmpSrcName() + ' heatmap'; });
  $('.hmp-bar').addEventListener('change', e => {
    const id = e.target.id, v = e.target.value;
    if (id === 'hmpGroup') { HMP.group = v; HMP.zoom = null; }
    else if (id === 'hmpSource' || id === 'hmpSize' || id === 'hmpMetric') {
      if (id === 'hmpSource') { HMP.source = v; HMP.zoom = null; $('#hmpTitle').textContent = hmpSrcName() + ' heatmap'; }
      else if (id === 'hmpSize') HMP.size = v; else HMP.metric = v;
      HMP.data = null; save(); hmpRender(); hmpLoad(seq); return;
    }
    save(); hmpRender();
  });
  $('#hmpFind').addEventListener('input', e => { HMP.find = e.target.value.trim().toUpperCase(); hmpMark(); });
  $('#hmpFind').addEventListener('keydown', e => { if (e.key !== 'Enter') return; const t = HMP.tiles.find(x => x.s === HMP.find) || HMP.tiles.find(x => x.s.startsWith(HMP.find)); if (t) location.hash = '#/chart/' + t.s; });
  map.addEventListener('pointermove', hmpHover);
  map.addEventListener('pointerleave', () => { $('#hmpTip').hidden = true; });
  map.addEventListener('click', e => {
    const sh = e.target.closest('[data-hmpsec]'); if (sh) { HMP.zoom = sh.dataset.hmpsec; hmpRender(); return; }
    const t = e.target.closest('.hmp-t'); if (t && e.shiftKey) { e.preventDefault(); location.hash = `#/build/long-call/${t.dataset.s}`; }
  });
  $('.hmp').addEventListener('click', e => {
    if (e.target.closest('[data-act="hmp-unzoom"]')) { HMP.zoom = null; hmpRender(); }
    if (e.target.closest('[data-act="hmp-refresh"]')) hmpRefresh(seq);
  });
  const ro = new ResizeObserver(throttled(() => { if ($('#hmpMap')) hmpRender(); }, 150)); ro.observe(map);
  const onKey = e => { if (e.key === 'Escape' && HMP.zoom && !e.target.closest('input,select')) { HMP.zoom = null; hmpRender(); } };
  addEventListener('keydown', onKey);
  hmpLoad(seq);
  let n = 0;
  const t = setInterval(() => {
    if (seq !== routeSeq || document.hidden) return;
    const d = HMP.data, pend = d && (d.progress.done < d.progress.total || d.quotes.done < d.quotes.total || d.refresh?.running);
    if (++n % (pend ? 5 : 30) === 0 && (LIVE.on || n % 300 === 0)) hmpLoad(seq);
  }, 1000);
  return () => { clearInterval(t); ro.disconnect(); removeEventListener('keydown', onKey); };
}
async function hmpRefresh(seq) {
  const b = $('[data-act="hmp-refresh"]'); if (b) { b.disabled = true; b.textContent = 'Refreshing…'; }
  try { await api('/api/stockmap/refresh', {}); HMP.refreshing = true; while (HMP.busy) await new Promise(f => setTimeout(f, 200)); await hmpLoad(seq); }
  catch (e) { toast(e.message, 5000); if (b) { b.disabled = false; b.textContent = 'Refresh sizes'; } }
}
// What the slow measures are waiting for, for the loading note.
const HMP_WAIT = {h: ['5-minute bars', 0.65], x: ['5-minute bars', 0.65], d: ['a year of daily bars', 0.65], v: ['option chains', 1.3]};
const HMP_JOB = {'1h': 'h', '4h': 'h', pre: 'x', post: 'x', '1w': 'd', '1m': 'd', '3m': 'd', '6m': 'd', ytd: 'd', '1y': 'd', iv: 'v', v1w: 'd', v1m: 'd', t1w: 'd', t1m: 'd'};
function hmpRender() {
  const map = $('#hmpMap'); if (!map) return;
  $('#hmpTip').hidden = true;
  const d = HMP.data, m = HMP.metric, [label, kind, span] = HMP_M[m], z = HMP.size;
  // status, sizes and progress
  const sim = !LIVE.on, s = LIVE.status || {};
  $('#hmpSrc').innerHTML = sim ? `<b class="mk-simtag">Simulated</b> ${isDemo() ? 'This demo runs on simulated prices; the members and sizes are real.' : s.noServer ? 'Start the StrikeLab server (npm start) for Tradier prices.' : 'Add a Tradier token to .env and restart the server for live prices.'}`
    : `Tradier ${LIVE.delayed ? 'sandbox, about 15 minutes delayed' : 'real-time'} quotes. Click a tile for its chart, Shift-click for options.${HMP.err ? ` <span class="dn">Couldn't refresh: ${esc(HMP.err)}</span>` : ''}`;
  if (d?.at) $('#hmpUpd').textContent = `Updated ${mkHm(etInfo(d.at).min)} ET`;
  const note = $('#hmpNote'), pr = d?.progress, qs = d?.quotes, left = pr ? pr.total - pr.done : 0, jobs = [...new Set([HMP_JOB[m], HMP_JOB[z]].filter(Boolean))];
  const parts = [];
  if (d?.refresh?.running) parts.push(`<b>Refreshing sizes from Robinhood:</b> ${d.refresh.done.toLocaleString('en-US')} of ${d.refresh.total.toLocaleString('en-US')} stocks.`);
  if (qs && qs.done < qs.total) parts.push(`<b>Loading prices:</b> ${qs.done.toLocaleString('en-US')} of ${qs.total.toLocaleString('en-US')} stocks, 100 per Tradier call.`);
  if (d && left > 0 && jobs.length) {
    const what = [...new Set(jobs.map(j => HMP_WAIT[j][0]))].join(' and '), per = jobs.reduce((a, j) => a + HMP_WAIT[j][1], 0);
    parts.push(`<b>Loading ${what}:</b> ${pr.done.toLocaleString('en-US')} of ${pr.total.toLocaleString('en-US')} stocks, largest first (about ${Math.max(1, Math.round(left * per / 60))} min left). ${jobs.includes('v') ? 'IV needs each stock’s option chain and is kept for an hour.' : jobs.includes('x') ? 'Extended-hours prices are read again every 15 minutes.' : jobs.includes('d') ? 'Daily figures are kept for the rest of the day.' : 'Afterwards the hours build from the quotes.'}${d.err ? ` <span class="muted">Last problem: ${esc(d.err)}</span>` : ''}`);
  }
  note.hidden = !parts.length; note.innerHTML = parts.join('<br>');
  const sizeTxt = z === 'cap' ? 'market cap = price × shares outstanding' : z === 'eq' ? 'equal' : HMP_SIZE[z].toLowerCase() + (/[wm]$/.test(z) ? ' (past 5 or 21 sessions; estimated from average volume until the daily bars are in)' : '');
  $('#hmpSizes').innerHTML = d ? `Size: ${sizeTxt}. Members: ${esc(d.sources?.find(x => x.id === d.source)?.src || '')}${HMP.idx?.asOf ? ` (lists ${esc(HMP.idx.asOf)})` : ''}. Shares and sectors: ${esc(d.src || '')}${d.asOf ? `, ${esc(d.asOf)}` : ''}.${!sim && d.rh ? ` <button class="btn sm" data-act="hmp-refresh"${d.refresh?.running ? ' disabled' : ''}>${d.refresh?.running ? 'Refreshing…' : 'Refresh sizes'}</button>` : !sim ? ' Connect Robinhood on the Account page to refresh them.' : ''}` : '';
  $('#hmpCrumb').innerHTML = HMP.zoom ? `<span class="hmp-crumb"><button class="linkish" data-act="hmp-unzoom">All sectors</button> › <b>${esc(HMP.zoom)}</b> <button class="hmp-x" data-act="hmp-unzoom" aria-label="Show all sectors">✕</button></span>` : '';
  // legend
  const stops = kind === 'seq' ? [0, .2, .4, .6, .8, 1].map(f => +(span[0] + f * (span[1] - span[0])).toFixed(1)) : [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1].map(f => +(f * span).toFixed(2));
  $('#hmpLeg').innerHTML = stops.map(v => `<span style="background:${hmpColor(v)}">${kind === 'seq' ? v + HMP_M[m][3] : (v > 0 ? '+' : '') + v + '%'}</span>`).join('');
  if (!d) { map.innerHTML = `<div class="mk-msg">${HMP.err ? esc(HMP.err) : 'Loading…'}</div>`; $('#hmpSum').textContent = ''; return; }
  // summary of what's shown
  const all = d.rows.filter(r => !HMP.zoom || r.sec === HMP.zoom), wv = all.filter(r => r.v != null && r.cap > 0);
  if (kind === 'seq') { const xs = wv.map(r => r.v).sort((a, b) => a - b); $('#hmpSum').innerHTML = xs.length ? `Median ${label.toLowerCase()} <b>${hmpFmt(xs[xs.length >> 1])}</b>` : ''; }
  else { const up = wv.filter(r => r.v > 0).length, dn = wv.filter(r => r.v < 0).length, cw = wv.reduce((a, r) => a + r.v * r.cap, 0) / (wv.reduce((a, r) => a + r.cap, 0) || 1);
    $('#hmpSum').innerHTML = wv.length ? `<span class="up">${up.toLocaleString('en-US')} up</span> · <span class="dn">${dn.toLocaleString('en-US')} down</span> · cap-weighted <b class="${mkCls(cw)}">${signPct(cw, 2)}</b>` : ''; }
  // layout
  const W = Math.max(280, map.clientWidth), H = W < 700 ? Math.round(W * 1.55) : Math.max(480, Math.min(Math.round(W * .62), innerHeight - map.getBoundingClientRect().top - 70));
  const rows = all.filter(r => r.size > 0);
  const groups = [];
  if (HMP.group === 'sector' && !HMP.zoom) { const by = new Map(); for (const r of rows) { if (!by.has(r.sec)) by.set(r.sec, []); by.get(r.sec).push(r); } for (const [k, v] of by) groups.push({k, rows: v, v: v.reduce((a, r) => a + r.size, 0)}); }
  else groups.push({k: HMP.zoom, rows, v: 1});
  groups.sort((a, b) => b.v - a.v);
  const boxes = groups.length > 1 ? hmpSquarify(groups, 0, 0, W, H) : [{...groups[0], x: 0, y: 0, w: W, h: H}];
  const html = [], tiles = [];
  for (const g of boxes) {
    const head = HMP.group === 'sector' && !HMP.zoom && g.w > 46 && g.h > 34 ? 17 : 0, gap = groups.length > 1 ? 1.5 : 0;
    if (head) html.push(`<button class="hmp-sh" data-hmpsec="${esc(g.k)}" style="left:${Math.round(g.x + gap)}px;top:${Math.round(g.y + gap)}px;width:${Math.max(0, Math.round(g.w - 2 * gap))}px" title="Show only ${esc(g.k)}">${esc(g.k)} ›</button>`);
    const its = g.rows.sort((a, b) => b.size - a.size).map(r => ({...r, v0: r.v, v: r.size}));
    for (const t of hmpSquarify(its, g.x + gap, g.y + gap + head, g.w - 2 * gap, g.h - 2 * gap - head)) {
      const l = Math.round(t.x), tp = Math.round(t.y), w = Math.round(t.x + t.w) - l - 1, h = Math.round(t.y + t.h) - tp - 1;
      if (w < 1 || h < 1) continue;
      tiles.push({...t, v: t.v0});
      let fs = clamp(Math.sqrt(w * h) / 5.2, 8, 32); fs = Math.min(fs, (w - 4) / (t.s.length * 0.66), h / 1.3);
      const lbl = fs >= 7.5 ? `<b style="font-size:${fs.toFixed(1)}px">${esc(t.s)}</b>${h > fs * 2.5 && fs >= 9 ? `<span style="font-size:${Math.max(8, fs * .6).toFixed(1)}px">${hmpFmt(t.v0)}</span>` : ''}` : '';
      html.push(`<a class="hmp-t" href="#/chart/${encodeURIComponent(t.s)}" data-s="${esc(t.s)}" style="left:${l}px;top:${tp}px;width:${w}px;height:${h}px;background:${hmpColor(t.v0)}">${lbl}</a>`);
    }
  }
  HMP.tiles = tiles;
  map.style.height = H + 'px';
  map.innerHTML = html.join('') || `<div class="mk-msg">${d.quotes.done < d.quotes.total ? 'Loading prices…' : 'Nothing to show.'}</div>`;
  hmpMark();
}
function hmpMark() {
  const map = $('#hmpMap'); if (!map) return;
  const f = HMP.find, hits = new Set(f ? HMP.tiles.filter(t => t.s.startsWith(f)).map(t => t.s) : []);
  map.classList.toggle('finding', !!f);
  $$('.hmp-t', map).forEach(a => a.classList.toggle('hit', hits.has(a.dataset.s)));
}
function hmpHover(e) {
  const tip = $('#hmpTip'), a = e.target.closest('.hmp-t'); if (!tip) return;
  if (!a || e.pointerType === 'touch') { tip.hidden = true; return; }
  const t = HMP.tiles.find(x => x.s === a.dataset.s); if (!t) return;
  const m = HMP.metric, z = HMP.size, peers = HMP.tiles.filter(x => x.ind === t.ind).sort((x, y) => y.cap - x.cap).slice(0, 8);
  tip.innerHTML = `<div class="hmp-th"><b>${esc(t.s)}</b><span>${esc(t.n)}</span></div><div class="muted hmp-ti">${esc(t.sec)}${t.ind ? ` › ${esc(t.ind)}` : ''}</div>
    <dl><dt>Price</dt><dd>${t.last != null ? mkPx(t.last) : '—'}</dd><dt>Today</dt><dd class="${mkCls(t.pct)}">${mkPct(t.pct)}</dd>
    ${m !== 'day' ? `<dt>${HMP_M[m][0]}</dt><dd class="${HMP_M[m][1] === 'seq' ? '' : mkCls(t.v)}">${hmpFmt(t.v)}</dd>` : ''}<dt>Market cap</dt><dd>${hmpBig(t.cap)}</dd>
    ${z !== 'cap' && z !== 'eq' ? `<dt>${HMP_SIZE[z]}</dt><dd>${hmpBig(t.size, z[0] === 't')}</dd>` : ''}</dl>
    ${peers.length > 1 ? `<div class="hmp-peers">${peers.map(p => `<span class="${p.s === t.s ? 'me' : ''}"><i style="background:${hmpColor(p.v)}"></i>${esc(p.s)}<em>${hmpFmt(p.v)}</em></span>`).join('')}</div>` : ''}`;
  tip.hidden = false;
  const r = tip.getBoundingClientRect(), x = e.clientX + 16 + r.width > innerWidth ? e.clientX - r.width - 12 : e.clientX + 16, y = Math.min(e.clientY + 14, innerHeight - r.height - 8);
  tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, y) + 'px';
}

/* ============ FX desk (MetaTrader 5) ============ */
// The account, open positions and pending orders, a position-size calculator, the sessions and the Market Watch prices
// from the user's MetaTrader 5 terminal, through the StrikeLab Bridge EA. Trading (server.js "MetaTrader 5 trading") needs
// MT5_TRADING=true, the EA's AllowTrading and this page's Trading switch; every request is previewed, then placed.
const FXD_KEY = 'strikelab.fx';
const FXD = {q: new Map(), key: '', calc: {sym: '', mode: 'pct', risk: 1, stop: 20}, group: '', form: {op: 'open', sym: '', type: 'buy', volume: '', price: '', sl: '', tp: ''}, prev: null, busy: false};
const fxMoney = (v, cur, dp = 2) => {
  if (v == null) return '—';
  try { return v.toLocaleString(undefined, {style: 'currency', currency: cur || 'USD', minimumFractionDigits: dp, maximumFractionDigits: dp}); }
  catch { return (cur ? cur + ' ' : '') + v.toFixed(dp); }
};
const fxPx = (sym, v) => v == null ? '—' : v.toFixed(fxDigits(sym) ?? 5);
const fxdSave = () => lsSet(FXD_KEY, JSON.stringify({calc: FXD.calc, group: FXD.group}));
// The latest price: a streamed one if fresher, else the last quote.
function fxdQuote(s) {
  const q = FXD.q.get(s), t = STREAM.ticks.get(s);
  if (t?.bid > 0) return {bid: t.bid, ask: t.ask, prev: t.prevClose ?? q?.prevClose, high: t.high ?? q?.high, low: t.low ?? q?.low};
  return q ? {bid: q.bid, ask: q.ask, prev: q.prevClose, high: q.high, low: q.low} : null;
}
function pageFx() {
  document.title = 'FX desk — StrikeLab';
  try { const p = JSON.parse(lsGet(FXD_KEY) || '{}') || {}; Object.assign(FXD.calc, p.calc || {}); FXD.group = p.group || ''; } catch { /* a damaged setting keeps the defaults */ }
  app.innerHTML = `<section class="wrap mk-page fx-page">
    <div class="mk-head"><div><h1>FX desk</h1><p class="muted" id="fxSrc">Looking for MetaTrader 5…</p></div><span class="muted mk-upd" id="fxClock"></span></div>
    <div id="fxSetup"></div>
    <div class="mk-row2"><div class="mk-card" id="fxAcct"></div><div class="mk-card" id="fxSess"></div></div>
    <div class="mk-card" id="fxTrade"><div class="mk-h"><h2>Trade</h2><span id="fxSw"></span></div><div id="fxLocks"></div><div id="fxTicket"></div><div id="fxPrev"></div></div>
    <div class="mk-card" id="fxPos"></div>
    <div class="mk-card" id="fxOrd" hidden></div>
    <div class="mk-card" id="fxScan"></div>
    <div class="mk-row2 fx-row"><div class="mk-card" id="fxPairs"></div><div class="mk-card" id="fxCalc"></div></div>
    <p class="muted mk-foot">Orders go to your MetaTrader account only when trading is allowed in .env, the EA's AllowTrading input is on, and the Trading switch above is on; each one is previewed first and logged in logs/orders.log. Prices are your broker's; charts show bid prices with tick volume.</p>
  </section>`;
  const root = $('.fx-page'), seq = routeSeq;
  const all = () => { if (seq !== routeSeq) return; fxdSrc(); fxdSetup(); fxdAcct(); fxdLocks(); fxdTicket(); fxdPos(); fxdOrd(); fxdScan(); fxdPairs(); fxdCalc(); fxdSess(); fxdWatch(); };
  const live = throttled(() => { if (seq === routeSeq) { fxdPairs(); fxdCalcOut(); } }, 500);
  const fxdWatch = () => streamWant(fxdSyms(), eventsAccount(), live);
  FX.onStatus = all;
  root.addEventListener('click', e => {
    const t = e.target, a = t.closest('[data-fxact]')?.dataset.fxact, g = t.closest('[data-fxgroup]');
    if (g) { FXD.group = g.dataset.fxgroup; fxdSave(); fxdPairs(); fxdWatch(); fxdQuotes(seq); return; }
    if (a === 'key') fxdKey(seq);
    else if (a === 'copykey') navigator.clipboard?.writeText(FXD.key).then(() => toast('Bridge key copied. Paste it into the EA’s BridgeKey input.'), () => toast('Select the key and copy it'));
    else if (a === 'copyurl') navigator.clipboard?.writeText(location.origin.replace('localhost', '127.0.0.1')).then(() => toast('Copied'), () => {});
    else if (a === 'retry') fxLoad().then(all);
    else if (a) fxdAction(a, t.closest('[data-fxact]').dataset, seq);
  });
  root.addEventListener('input', e => {
    const t = e.target, f = t.dataset.fxf;
    if (f) { FXD.form[f] = t.value; if (FXD.prev) { FXD.prev = null; fxdPrev(); } if (f === 'type' || f === 'sym') fxdTicket(); else fxdHint(); return; }
    const k = t.dataset.fxcalc; if (!k) return;
    FXD.calc[k] = k === 'sym' || k === 'mode' ? t.value : +t.value;
    fxdSave();
    if (k === 'mode' || k === 'sym') fxdCalc(); else fxdCalcOut();
  });
  all();
  fxLoad().then(() => { all(); fxdQuotes(seq); });
  fxdScanLoad(seq);
  let n = 0;
  const timer = setInterval(async () => {
    if (document.hidden) return;
    n++;
    await fxLoad(n % 30 !== 0); // the account and positions every 2 s; the symbol list each minute
    if (seq !== routeSeq) return;
    fxdSrc(); fxdAcct(); fxdLocks(); fxdPos(); fxdOrd(); fxdCalcOut(); fxdSess(); fxdHint();
    if (n % 30 === 0) { fxdSetup(); fxdPairs(); }
    if (n % 15 === 0) fxdScanLoad(seq);
  }, 2000);
  return () => { clearInterval(timer); FX.onStatus = null; };
}
function fxdSrc() {
  const el = $('#fxSrc'); if (!el) return;
  const st = FX.st, tm = st?.term, a = st?.account;
  el.innerHTML = !st ? 'StrikeLab’s server didn’t answer.'
    : st.connected ? `<span class="fx-dot on"></span>Connected to ${esc(tm?.company || 'MetaTrader 5')}${tm?.server ? ` · ${esc(tm.server)}` : ''}${a ? ` · account ${esc(a.login)} (${esc(a.mode)})` : ''}${tm && !tm.connected ? ' · <b class="dn">the terminal has lost its connection to the broker</b>' : ''}`
    : `<span class="fx-dot"></span>${st.seen ? `Not connected. Last heard from MetaTrader ${new Date(st.seen).toLocaleString()}.` : 'Not set up yet.'}`;
  const c = $('#fxClock'); if (c) c.textContent = new Date().toLocaleTimeString([], {hour12: false}) + ' your time';
}
function fxdSetup() {
  const el = $('#fxSetup'); if (!el) return;
  if (FX.st?.connected) { el.innerHTML = ''; return; }
  const url = location.origin.replace('localhost', '127.0.0.1');
  el.innerHTML = `<details class="mk-card fx-setup"${FX.st?.seen ? '' : ' open'}><summary><b>Connect MetaTrader 5</b> <span class="muted">— one-time setup, about 3 minutes</span></summary>
    <ol>
      <li>In MetaTrader 5, open <b>File › Open Data Folder</b>, go into <code>MQL5\\Experts</code> and copy <code>StrikeLabBridge.mq5</code> there from the <code>mt5</code> folder in your StrikeLab folder.</li>
      <li>Open it in MetaEditor (double-click it in the Navigator, or press F4 in MetaTrader) and press <b>Compile</b> (F7). It should finish with 0 errors.</li>
      <li>In MetaTrader: <b>Tools › Options › Expert Advisors</b>, tick <b>Allow WebRequest for listed URL</b> and add <code>${esc(url)}</code> <button class="btn xs" data-fxact="copyurl">Copy</button></li>
      <li>Drag <b>StrikeLabBridge</b> from the Navigator's Expert Advisors onto any one chart. On the Inputs tab, paste your bridge key into <b>BridgeKey</b>:
        <div class="fx-key">${FXD.key ? `<code>${esc(FXD.key)}</code> <button class="btn xs" data-fxact="copykey">Copy</button>` : '<button class="btn xs" data-fxact="key">Show the bridge key</button>'}</div>
        <small class="muted">The key only lets the EA send prices to StrikeLab on this computer. It isn't your sign-in link or your broker password.</small></li>
      <li>This page turns green within a second. Leave that chart open. For a read-only link leave the EA's <b>AllowTrading</b> input off; Algo Trading can stay off too.</li>
    </ol>
    <p class="muted">Only symbols in MetaTrader's Market Watch show up here and on charts. Right-click Market Watch › Show All to add more. <button class="btn xs" data-fxact="retry">Check again</button></p></details>`;
}
async function fxdKey(seq) {
  try { FXD.key = (await api('/api/mt5/status?key=1')).key || ''; } catch (e) { toast(e.message); }
  if (seq === routeSeq) fxdSetup();
}
function fxdAcct() {
  const el = $('#fxAcct'); if (!el) return;
  const a = FX.st?.account, c = a?.currency, st = (k, v, cls = '', tip = '') => `<div${tip ? ` title="${esc(tip)}"` : ''}><span>${k}</span><b class="${cls}">${v}</b></div>`, pl = v => v > 0 ? 'up' : v < 0 ? 'dn' : '';
  el.innerHTML = `<div class="mk-h"><h2>Account</h2><span class="muted">${a ? `${esc(c)} · 1:${a.leverage ?? '—'}` : ''}</span></div>` + (!a ? '<p class="muted">Waiting for MetaTrader.</p>'
    : `<div class="fx-stats">${st('Balance', fxMoney(a.balance, c))}${st('Equity', fxMoney(a.equity, c))}${st('Open P&L', fxMoney(a.profit, c), pl(a.profit), 'Floating profit or loss on open positions')}
      ${st('Closed today', fxMoney(a.dayPl, c), pl(a.dayPl), 'Closed trades since the trade server’s midnight, with swap and commission')}${st('Margin used', fxMoney(a.margin, c))}${st('Free margin', fxMoney(a.free, c))}
      ${st('Margin level', a.level ? a.level.toFixed(0) + '%' : '—', a.level && a.level < 200 ? 'dn' : '', 'Equity ÷ margin used. Brokers start closing positions at their stop-out level.')}${a.credit ? st('Credit', fxMoney(a.credit, c)) : ''}</div>`);
}
function fxdPos() {
  const el = $('#fxPos'); if (!el) return;
  const ps = FX.st?.positions || [], c = FX.st?.account?.currency, tot = ps.reduce((s, p) => s + (p.profit || 0) + (p.swap || 0), 0);
  const rows = ps.map(p => {
    const i = FX.syms.get(p.sym), pip = i ? fxPip(i) : null, d = p.price != null && p.open != null ? (p.side === 'buy' ? p.price - p.open : p.open - p.price) : null, pips = pip && d != null ? d / pip : null;
    const net = (p.profit || 0) + (p.swap || 0), cls = net > 0 ? 'up' : net < 0 ? 'dn' : '';
    return `<tr><td><a href="#/chart/${esc(p.sym)}"><b>${esc(p.sym)}</b></a></td><td class="${p.side === 'buy' ? 'up' : 'dn'}">${p.side === 'buy' ? 'Buy' : 'Sell'}</td><td>${p.volume ?? '—'}</td>
      <td>${fxPx(p.sym, p.open)}</td><td>${fxPx(p.sym, p.price)}</td><td>${p.sl ? fxPx(p.sym, p.sl) : '—'}</td><td>${p.tp ? fxPx(p.sym, p.tp) : '—'}</td>
      <td class="${cls}">${pips == null ? '—' : (pips > 0 ? '+' : '') + pips.toFixed(1)}${i ? ` <small class="muted">${fxUnit(i)}s</small>` : ''}</td><td>${fxMoney(p.swap, c)}</td><td class="${cls}"><b>${fxMoney(net, c)}</b></td>
      <td class="muted">${p.time ? new Date(p.time).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : ''}</td>
      <td class="fx-acts">${fxdActs([['pmod', 'Stop/target'], ['pclose', 'Close']], p.ticket)}</td></tr>`;
  }).join('');
  el.innerHTML = `<div class="mk-h"><h2>Open positions</h2><span class="muted">${ps.length ? `${ps.length} open · net <b class="${tot > 0 ? 'up' : tot < 0 ? 'dn' : ''}">${fxMoney(tot, c)}</b> with swap` : ''}</span></div>`
    + (ps.length ? `<div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Symbol</th><th>Side</th><th>Lots</th><th>Open</th><th>Now</th><th>Stop</th><th>Target</th><th>Move</th><th>Swap</th><th>P&amp;L</th><th>Opened</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="muted">${FX.st?.account ? 'No open positions.' : 'Waiting for MetaTrader.'}</p>`);
}
// Signals: the server's No Heroics FX scanner (server.js "strategy scanner"). Alerts only.
async function fxdScanLoad(seq) {
  try { FXD.scan = await api('/api/fxscan'); } catch (e) { FXD.scan = {error: e.message, failed: true}; }
  if (seq === routeSeq) fxdScan();
}
function fxdScan() {
  const el = $('#fxScan'); if (!el) return;
  const S = FXD.scan;
  if (!S) { el.innerHTML = '<div class="mk-h"><h2>Signals</h2></div><p class="muted">Loading…</p>'; return; }
  if (S.failed) { el.innerHTML = `<div class="mk-h"><h2>Signals</h2></div><p class="muted">${esc(S.error)}</p>`; return; }
  if (el.contains(document.activeElement) && document.activeElement.matches('input, textarea')) return; // don't wipe what's being typed
  const tm = t => new Date(t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
  const SN = {nhfx: 'No Heroics FX', bbrev: 'Bollinger fade'}, ST = S.strats || {nhfx: true}, B = S.bb || {dev: 2.5, adxMax: 20};
  const rows = S.log.map((e, k) => [e, k]).reverse().slice(0, 15).map(([e, k]) => `<tr><td class="muted">${tm(e.t)}</td><td>${SN[e.strat || 'nhfx']}</td><td><a href="#/chart/${esc(e.sym)}"><b>${esc(e.sym)}</b></a></td><td class="${e.dir > 0 ? 'up' : 'dn'}">${e.dir > 0 ? 'Long' : 'Short'}</td>
    <td>${fxPx(e.sym, e.entry)}</td><td>${fxPx(e.sym, e.stop)}</td><td>${e.target != null ? fxPx(e.sym, e.target) : `<span title="The Bollinger fade exits at the 20-bar average, which moves; this was it at the signal">middle band ~${fxPx(e.sym, e.mid)}</span>`}</td><td>${(() => { const i = FX.syms.get(e.sym); return i ? (e.dist / fxPip(i)).toFixed(1) + ' ' + fxUnit(i) + 's' : '—'; })()}</td>
    <td class="fx-acts"><button class="btn xs" data-fxact="scanchart" data-k="${k}" title="Open the chart on the signal's timeframe with the trade drawn as a long/short box">Chart</button> <button class="btn xs" data-fxact="scantrade" data-k="${k}" title="Fill the Trade ticket with this signal: a market order with its stop and target. Nothing is sent until you Preview and Place.">Trade</button></td></tr>`).join('');
  const P = S.params, num = Q => Q[2] === 'bool' ? `<label class="chk"><input type="checkbox" data-fxsp="${Q[0]}"${P[Q[0]] ? ' checked' : ''}> ${esc(Q[1])}</label>`
    : `<label>${esc(Q[1])}<input type="number" min="${Q[2]}" max="${Q[3]}" step="${Q[4]}" value="${P[Q[0]]}" data-fxsp="${Q[0]}"></label>`;
  const tbl = (S.paramsTable || []).filter(Q => !['plots', 'labels', 'panel', 'alerts'].includes(Q[0]));
  const stBox = (k, txt) => `<label class="chk fx-strat"><input type="checkbox" data-fxact="scanstrat" data-k="${k}"${ST[k] ? ' checked' : ''}> <span><b>${SN[k]}</b> <span class="muted">${txt}</span></span></label>`;
  el.innerHTML = `<div class="mk-h"><h2>Signals</h2><button class="fx-switch scan${S.on ? ' on' : ''}" data-fxact="scan" role="switch" aria-checked="${S.on}"><i></i>Scanner ${S.on ? 'ON' : 'off'}</button></div>
    <div class="fx-strats">${stBox('bbrev', `15-minute bars, on each 15-minute close: fades a close outside the ${B.dev}σ Bollinger bands when ADX is under ${B.adxMax}, out at the middle band. Held up in the Strategy lab.`)}
      ${stBox('nhfx', `5-minute bars, on each 5-minute close: EMA stack, ${P.htf1}m and ${P.htf2}m bias, VWAP tag and reclaim, velocity. Lost money in the lab.`)}</div>
    <p class="muted fx-note" style="margin-top:0">It checks ${S.syms.length} symbols and alerts: here, on your phone through ntfy, and in browsers with desktop alerts on. It never trades. ${S.on ? (S.at ? `Last scan ${new Date(S.at).toLocaleTimeString()} (${(S.took / 1000).toFixed(1)} s).` : 'First scan at the next 5-minute close.') : ''}${S.error ? ` <b class="dn">${esc(S.error)}</b>` : ''}</p>
    <div class="fx-chips">${S.syms.map(s => `<a href="#/chart/${esc(s)}">${esc(s)}</a>`).join('')}</div>
    ${S.missing?.length ? `<p class="muted fx-note">Not in your Market Watch, so not scanned: ${S.missing.map(esc).join(', ')}. Add them in MetaTrader (right-click Market Watch › Symbols).</p>` : ''}
    <details class="fx-sd"><summary>Symbols</summary><textarea id="fxScanSyms" rows="3" spellcheck="false">${esc(S.syms.join(', '))}</textarea>
      <div class="fx-tk-foot"><button class="btn xs" data-fxact="scansyms">Save list</button>${S.custom ? '<button class="btn xs" data-fxact="scandef">Back to the default list</button>' : '<span class="muted">The default: gold, the 28 major pairs, BTC, ETH and oil.</span>'}</div></details>
    <details class="fx-sd"><summary>Settings</summary><div class="ci-h">Bollinger fade</div><div class="fx-form"><label>Band width (standard deviations)<input type="number" min="1.5" max="3.5" step="0.1" value="${B.dev}" data-fxbb="dev"></label><label>Only while ADX(14) is under<input type="number" min="10" max="40" step="1" value="${B.adxMax}" data-fxbb="adxMax"></label></div>
      <div class="ci-h">No Heroics FX</div><div class="fx-form">${tbl.map(num).join('')}</div>
      <div class="fx-tk-foot"><button class="btn xs" data-fxact="scanset">Save settings</button><button class="btn xs" data-fxact="scanreset">Defaults</button><span class="muted">Pick <b>No Heroics FX</b> in a chart's Strategy menu to see the same signals, stops and targets on the chart.</span></div></details>
    <div class="fx-tk-foot"><button class="btn xs" data-fxact="scannow"${S.connected ? '' : ' disabled'}>Scan now</button><a class="btn xs" href="#/fx/backtest">Backtest report</a><a class="btn xs" href="#/fx/lab">Strategy lab</a></div>
    ${rows ? `<div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Time</th><th>Strategy</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Stop distance</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No signals yet.</p>'}`;
}
async function fxdScanAct(a, seq, d) {
  const save = async b => { FXD.scan = await api('/api/fxscan/save', b); };
  if (a === 'scanchart' || a === 'scantrade') { const e = FXD.scan?.log?.[+d?.k]; return e && (a === 'scanchart' ? fxdSigChart(e) : fxdSigTrade(e)); }
  try {
    if (a === 'scan') await save({on: !FXD.scan?.on});
    else if (a === 'scansyms') await save({syms: ($('#fxScanSyms')?.value || '').split(/[\s,;]+/).filter(Boolean)});
    else if (a === 'scandef') await save({syms: null});
    else if (a === 'scanset') { const p = {}, bb = {}; $$('[data-fxsp]').forEach(x => { p[x.dataset.fxsp] = x.type === 'checkbox' ? x.checked : x.value; }); $$('[data-fxbb]').forEach(x => { bb[x.dataset.fxbb] = x.value; }); await save({params: p, bb}); toast('Scanner settings saved'); }
    else if (a === 'scanreset') await save({params: {}, bb: {}});
    else if (a === 'scanstrat' && d?.k) await save({strats: {[d.k]: !FXD.scan.strats?.[d.k]}});
    else if (a === 'scannow') { const r = await api('/api/fxscan/run', {}); FXD.scan = r; toast(r.found?.length ? `${r.found.length} new signal${r.found.length > 1 ? 's' : ''}` : 'No new signals on the last closed bar'); }
  } catch (e) { toast(e.message); }
  document.activeElement?.blur?.();
  if (seq === routeSeq) fxdScan();
}
// A signal on the chart: its own timeframe, scrolled to the signal bar, with the trade as a long/short box (one per signal).
async function fxdSigChart(e) {
  const tf = e.strat === 'bbrev' ? '15m' : '5m', mins = CH_TF[tf][1], t0 = e.bar || e.t, tgt = e.target ?? e.mid;
  await dsLoad(e.sym); // the server's copy first, so the box isn't lost when the chart page loads it
  CH.sym = e.sym; CH.tf = tf; CH.days = null; CH.fit = null; CH.range = null; CH.goT = t0;
  const list = CH.draw[e.sym] || (CH.draw[e.sym] = []), type = e.dir > 0 ? 'long' : 'short';
  if (tgt != null && !list.some(x => x.type === type && x.pts[0].t === t0 && x.pts[0].p === e.entry)) {
    const t1 = t0 + 20 * mins * 6e4, d = drNorm({type, pts: [{t: t0, p: e.entry}, {t: t1, p: e.stop}, {t: t1, p: tgt}]});
    if (d) { list.push(d); dsTouch(); }
  }
  location.hash = '#/chart/' + e.sym;
}
// A signal into the Trade ticket: a market order on its side with its stop and target, lots from the calculator's risk. Never sent from here.
function fxdSigTrade(e) {
  const i = FX.syms.get(e.sym); if (!i) return toast(`${e.sym} isn't in MetaTrader's Market Watch.`);
  const buy = e.dir > 0, q = fxdQuote(e.sym), ref = q ? (buy ? q.ask : q.bid) : null, pip = fxPip(i), tgt = e.target ?? e.mid, f = v => v == null ? '' : (+v).toFixed(i.digits);
  FXD.calc.sym = e.sym; FXD.calc.stop = +((ref ? Math.abs(ref - e.stop) : e.dist) / pip).toFixed(1); fxdSave();
  const L = fxdLots();
  FXD.form = {op: 'open', sym: e.sym, type: buy ? 'buy' : 'sell', volume: L.lots && !L.small ? L.lots.toFixed(L.dp) : FXD.form.volume, price: '', sl: f(e.stop), tp: f(tgt)};
  FXD.prev = null; fxdTicket(); fxdCalc();
  $('#fxTrade')?.scrollIntoView({behavior: 'smooth', block: 'start'});
  const moved = ref ? (ref - e.entry) / pip * (buy ? 1 : -1) : null, u = fxUnit(i);
  const bad = ref && (buy ? ref <= e.stop || (tgt != null && ref >= tgt) : ref >= e.stop || (tgt != null && ref <= tgt));
  toast(bad ? `Price is already past the ${buy ? (ref <= e.stop ? 'stop' : 'target') : (ref >= e.stop ? 'stop' : 'target')}: this signal is over.`
    : `Ticket filled: ${buy ? 'buy' : 'sell'} ${e.sym}, stop ${f(e.stop)}, target ${f(tgt)}${e.target == null ? ' (the middle band at the signal)' : ''}.${moved != null && Math.abs(moved) >= 0.1 ? ` Price is ${Math.abs(moved).toFixed(1)} ${u}s ${moved > 0 ? 'worse' : 'better'} than the signal's entry.` : ''} Check it, then Preview.`);
}
/* No Heroics FX backtest (#/fx/backtest): the server runs fxstrat.js over each market's MetaTrader history (POST
   /api/fxscan/backtest) and this page shows the numbers per market, sortable, with each market's trades and equity line. */
const FXB_KEY = 'strikelab.fxbt';
const FXB = {days: 20, costMult: 1, params: null, sort: ['netR', -1], open: new Set(), res: null, busy: false, err: ''};
const fxbR = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + 'R';
const fxbCls = v => v > 0 ? 'up' : v < 0 ? 'dn' : '';
function fxbCurve(c, w = 120, h = 28) {
  if (!c?.length) return '';
  const a = [0, ...c], lo = Math.min(0, ...a), hi = Math.max(0, ...a), sp = hi - lo || 1, X = i => (i / (a.length - 1) * (w - 2) + 1).toFixed(1), Y = v => (h - 2 - (v - lo) / sp * (h - 4)).toFixed(1);
  return `<svg class="fxb-sv ${fxbCls(a.at(-1))}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><line x1="0" x2="${w}" y1="${Y(0)}" y2="${Y(0)}" class="z"/><polyline points="${a.map((v, i) => X(i) + ',' + Y(v)).join(' ')}"/></svg>`;
}
function pageFxBacktest() {
  document.title = 'No Heroics FX backtest — StrikeLab';
  try { const p = JSON.parse(lsGet(FXB_KEY) || '{}') || {}; if (p.days) FXB.days = p.days; if (p.costMult != null) FXB.costMult = p.costMult; if (p.params) FXB.params = p.params; if (Array.isArray(p.sort)) FXB.sort = p.sort; } catch { /* defaults */ }
  const save = () => lsSet(FXB_KEY, JSON.stringify({days: FXB.days, costMult: FXB.costMult, params: FXB.params, sort: FXB.sort}));
  app.innerHTML = `<section class="wrap mk-page fx-page">
    <div class="mk-head"><div><h1>No Heroics FX backtest</h1><p class="muted"><a href="#/fx">← FX desk</a> · <a href="#/fx/lab">Strategy lab</a> · The strategy over each market's 5-minute MetaTrader history, trade by trade, after the spread.</p></div></div>
    <div class="mk-card" id="fxbCtl"></div><div id="fxbOut"></div></section>`;
  const root = $('.fx-page'), seq = routeSeq;
  const ctl = () => {
    const P = FxStrat.norm(FXB.params || FXD.scan?.params || {}), tbl = FxStrat.PARAMS.filter(Q => !['plots', 'labels', 'panel', 'alerts'].includes(Q[0]));
    const num = Q => Q[2] === 'bool' ? `<label class="chk"><input type="checkbox" data-fxbp="${Q[0]}"${P[Q[0]] ? ' checked' : ''}> ${esc(Q[1])}</label>`
      : `<label>${esc(Q[1])}<input type="number" min="${Q[2]}" max="${Q[3]}" step="${Q[4]}" value="${P[Q[0]]}" data-fxbp="${Q[0]}"></label>`;
    $('#fxbCtl').innerHTML = `<div class="fx-form">
        <label>History<select id="fxbDays">${[10, 20, 40, 60].map(d => `<option value="${d}"${d === FXB.days ? ' selected' : ''}>${d} days</option>`).join('')}</select></label>
        <label>Spread cost<select id="fxbCost">${[[0, 'None'], [0.5, 'Half today’s spread'], [1, 'Today’s spread'], [1.5, '1.5 × today’s'], [2, '2 × today’s']].map(([v, l]) => `<option value="${v}"${v === FXB.costMult ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
      <details class="fx-sd"${FXB.params ? ' open' : ''}><summary>Settings ${FXB.params ? '(your own for this test)' : '(the scanner’s)'}</summary><div class="fx-form">${tbl.map(num).join('')}</div>
        <div class="fx-tk-foot"><button class="btn xs" data-fxb="scanset">Use the scanner’s settings</button><button class="btn xs" data-fxb="tosc">Save these as the scanner’s settings</button></div></details>
      <div class="fx-tk-foot"><button class="btn blue" data-fxb="run"${FXB.busy ? ' disabled' : ''}>${FXB.busy ? `Running… (${FXB.days > 30 ? 'about 2 minutes' : 'about 15 seconds'})` : 'Run backtest'}</button><span class="muted">Markets: the scanner’s list (FX desk › Signals).</span></div>`;
  };
  const run = async () => {
    if (FXB.busy) return;
    FXB.busy = true; FXB.err = ''; ctl(); out();
    try { FXB.res = await api('/api/fxscan/backtest', {days: FXB.days, costMult: FXB.costMult, ...(FXB.params ? {params: FXB.params} : {})}); } catch (e) { FXB.err = e.message; }
    FXB.busy = false; if (seq === routeSeq) { ctl(); out(); }
  };
  const out = () => {
    const el = $('#fxbOut'); if (!el) return;
    const R = FXB.res;
    if (FXB.err) { el.innerHTML = `<div class="mk-card"><p class="dn">${esc(FXB.err)}</p></div>`; return; }
    if (!R) { el.innerHTML = FXB.busy ? '<div class="mk-card"><p class="muted">Fetching history from MetaTrader and testing each market…</p></div>' : ''; return; }
    const T = R.total, tile = (k, v, cls = '', tip = '') => `<div${tip ? ` title="${esc(tip)}"` : ''}><span>${k}</span><b class="${cls}">${v}</b></div>`;
    const [sk, sd] = FXB.sort, val = (m, k) => k === 'sym' ? m.sym : k === 'long' ? m.long?.r : k === 'short' ? m.short?.r : m[k];
    const ms = [...R.markets].sort((a, b) => { const x = val(a, sk), y = val(b, sk); return x == null ? 1 : y == null ? -1 : (typeof x === 'string' ? x.localeCompare(y) : x - y) * sd; });
    const pips = (m, v) => v == null || !m.pip ? '—' : (v / m.pip).toFixed(1);
    const cols = [['sym', 'Market'], ['n', 'Trades'], ['winRate', 'Win %'], ['netR', 'Net R'], ['grossR', 'Before spread'], ['avgR', 'Avg R'], ['pf', 'Profit factor'], ['maxDD', 'Max DD'],
      ['spread', 'Spread'], ['costR', 'Spread / trade'], ['avgDist', 'Avg stop'], ['long', 'Longs'], ['short', 'Shorts'], ['curve', 'Equity']];
    const th = cols.map(([k, l]) => `<th${k === 'curve' ? '' : ` data-fxbs="${k}" class="fxb-s${k === sk ? ' on' : ''}"`}>${l}${k === sk ? (sd > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('');
    const tradeRows = m => [...m.trades].reverse().map(t => `<tr><td class="muted">${new Date(t.t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}</td><td class="${t.dir > 0 ? 'up' : 'dn'}">${t.dir > 0 ? 'Long' : 'Short'}</td>
      <td>${t.entry.toFixed(m.digits)}</td><td>${t.stop.toFixed(m.digits)}</td><td>${t.target.toFixed(m.digits)}</td><td>${t.px.toFixed(m.digits)}</td><td>${{target: 'Target', stop: 'Stop', flip: 'Opposite signal'}[t.exit]}</td>
      <td>${pips(m, t.dist)}</td><td class="${fxbCls(t.r)}">${fxbR(t.r)}</td><td class="muted">${Math.round(t.bars * 5 / 60 * 10) / 10} h</td></tr>`).join('');
    const rows = ms.map(m => m.error ? `<tr><td><b>${esc(m.sym)}</b></td><td colspan="${cols.length - 1}" class="muted">${esc(m.error)}</td></tr>`
      : `<tr class="fxb-row${FXB.open.has(m.sym) ? ' on' : ''}" data-fxbm="${esc(m.sym)}"><td><b>${esc(m.sym)}</b>${m.open ? ` <small class="muted" title="A trade still open at the end, not counted">+1 open</small>` : ''}</td><td>${m.n}</td><td>${m.winRate ?? '—'}</td>
        <td class="${fxbCls(m.netR)}"><b>${fxbR(m.netR)}</b></td><td class="${fxbCls(m.grossR)}">${fxbR(m.grossR)}</td><td class="${fxbCls(m.avgR)}">${m.avgR == null ? '—' : m.avgR.toFixed(2)}</td>
        <td>${m.pf == null ? (m.n ? '∞' : '—') : m.pf}</td><td>${m.maxDD ? '−' + m.maxDD.toFixed(1) + 'R' : '0'}</td><td>${pips(m, m.spread)} <small class="muted">${m.unit}</small></td><td>${m.costR == null ? '—' : m.costR.toFixed(2) + 'R'}</td>
        <td>${pips(m, m.avgDist)}</td><td class="${fxbCls(m.long.r)}">${fxbR(m.long.r)} <small class="muted">${m.long.n}</small></td><td class="${fxbCls(m.short.r)}">${fxbR(m.short.r)} <small class="muted">${m.short.n}</small></td><td>${fxbCurve(m.curve)}</td></tr>
        ${FXB.open.has(m.sym) ? `<tr class="fxb-tr"><td colspan="${cols.length}">${m.trades.length ? `<table class="fx-tbl"><thead><tr><th>Entry time</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Exit</th><th>Why</th><th>Stop (${m.unit})</th><th>R</th><th>Held</th></tr></thead><tbody>${tradeRows(m)}</tbody></table>` : '<p class="muted">No finished trades.</p>'}
          <p><a href="#/chart/${esc(m.sym)}">Open the ${esc(m.sym)} chart</a> and pick No Heroics FX in its Strategy menu to see these trades.</p></td></tr>` : ''}`).join('');
    const good = R.markets.filter(m => !m.error && m.n >= 3 && m.netR > 0).map(m => m.sym);
    el.innerHTML = `<div class="mk-card"><div class="mk-h"><h2>All markets</h2><span class="muted">${R.failed ? `<b class="dn">${R.failed} couldn’t be tested</b> · ` : ''}${R.markets.length} markets · ${R.days} days · ${new Date(R.at).toLocaleTimeString()} · ${(R.took / 1000).toFixed(1)} s</span></div>
      <div class="fx-stats">${tile('Trades', T.n)}${tile('Win rate', T.winRate == null ? '—' : T.winRate + '%')}${tile('Net R', fxbR(T.netR), fxbCls(T.netR), 'After the spread')}${tile('Before spread', fxbR(T.grossR), fxbCls(T.grossR))}
        ${tile('Avg R / trade', T.avgR == null ? '—' : T.avgR.toFixed(3), fxbCls(T.avgR))}${tile('Profit factor', T.pf ?? '—', '', 'Winning R ÷ losing R')}${tile('Max drawdown', T.maxDD ? '−' + T.maxDD.toFixed(1) + 'R' : '0', '', 'Largest fall from a peak, all markets in time order')}
        ${tile('Longs', fxbR(T.long.r), fxbCls(T.long.r))}${tile('Shorts', fxbR(T.short.r), fxbCls(T.short.r))}${tile('Targets / stops / flips', `${T.targets} / ${T.stops} / ${T.flips}`)}</div>
      <div class="fxb-big">${fxbCurve(T.curve, 900, 90)}</div></div>
      <div class="mk-card"><div class="mk-h"><h2>By market</h2><span class="muted">Click a column to sort, a market for its trades</span></div>
        <div class="fx-tw"><table class="fx-tbl fxb-tbl"><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table></div>
        <div class="fx-tk-foot">${good.length ? `<button class="btn xs" data-fxb="keep" data-syms="${esc(good.join(','))}">Scan only the ${good.length} markets above 0R (3+ trades)</button>` : ''}<button class="btn xs" data-fxb="all">Scan the default list again</button></div>
        <p class="muted fx-note">R is the stop distance: a stop is −1R, the target +${R.params.rr}R. Each trade pays ${R.costMult ? `${R.costMult === 1 ? '' : R.costMult + ' × '}the spread MetaTrader quotes now` : 'no spread'}, which can be wider or tighter than when it traded (wider around the 5 pm New York rollover and in quiet hours). Not counted: commission, swap, slippage beyond gaps, and a trade still open at the end. A bar that reaches both the stop and the target counts as the stop. Past results on a few weeks of data say little about the next few weeks.</p></div>`;
  };
  root.addEventListener('click', async e => {
    const t = e.target, s = t.closest('[data-fxbs]'), m = t.closest('[data-fxbm]'), a = t.closest('[data-fxb]')?.dataset.fxb;
    if (s) { const k = s.dataset.fxbs; FXB.sort = FXB.sort[0] === k ? [k, -FXB.sort[1]] : [k, k === 'sym' ? 1 : -1]; save(); return out(); }
    if (m && !t.closest('a')) { const k = m.dataset.fxbm; FXB.open.has(k) ? FXB.open.delete(k) : FXB.open.add(k); return out(); }
    if (a === 'run') return run();
    if (a === 'scanset') { FXB.params = null; save(); return ctl(); }
    try {
      if (a === 'tosc') { FXD.scan = await api('/api/fxscan/save', {params: FxStrat.norm(FXB.params || FXD.scan?.params || {})}); FXB.params = null; save(); ctl(); toast('Saved as the scanner’s settings'); }
      else if (a === 'keep') { FXD.scan = await api('/api/fxscan/save', {syms: t.closest('[data-fxb]').dataset.syms.split(',')}); toast(`The scanner now checks ${FXD.scan.syms.length} markets`); }
      else if (a === 'all') { FXD.scan = await api('/api/fxscan/save', {syms: null}); toast(`The scanner checks the default list (${FXD.scan.syms.length} markets)`); }
    } catch (err) { toast(err.message); }
  });
  root.addEventListener('change', e => {
    const t = e.target;
    if (t.id === 'fxbDays') FXB.days = +t.value;
    else if (t.id === 'fxbCost') FXB.costMult = +t.value;
    else if (t.dataset.fxbp) { const P = FxStrat.norm(FXB.params || FXD.scan?.params || {}); P[t.dataset.fxbp] = t.type === 'checkbox' ? t.checked : +t.value; FXB.params = FxStrat.norm(P); ctl(); }
    save();
  });
  ctl(); out();
  api('/api/fxscan').then(s => { FXD.scan = s; if (seq === routeSeq) { ctl(); if (!FXB.res) run(); } }, e => { FXB.err = e.message; out(); });
  return () => {};
}
/* The strategy lab (#/fx/lab): results of the overnight run (tools/fxlab.js, GET /api/fxlab). Leads with the last 30% of
   history, which played no part in choosing each strategy's settings. */
const FXL = {open: null, res: null, prog: null};
const fxlHolds = r => r.oos.netR > 0 && r.is.netR > 0 && r.oos.n >= 30 && r.marketsUp * 2 >= r.markets && r.gridOos.up * 2 >= r.gridOos.of;
function pageFxLab() {
  document.title = 'Strategy lab — StrikeLab';
  app.innerHTML = `<section class="wrap mk-page fx-page">
    <div class="mk-head"><div><h1>Strategy lab</h1><p class="muted"><a href="#/fx">← FX desk</a> · <a href="#/fx/backtest">No Heroics FX backtest</a> · Published rule sets tested on your MetaTrader history, judged on data they weren't tuned on.</p></div></div>
    <div id="fxlOut"><div class="mk-card"><p class="muted">Loading…</p></div></div></section>`;
  const seq = routeSeq, dt = t => new Date(t).toLocaleDateString([], {month: 'short', day: 'numeric', year: '2-digit'});
  const render = () => {
    const el = $('#fxlOut'); if (!el) return;
    const R = FXL.res, P = FXL.prog, running = P && !['Done', 'Failed'].includes(P.phase) && Date.now() - P.at < 10 * 60e3;
    let h = '';
    if (running || P?.phase === 'Failed') h += `<div class="mk-card"><b>${running ? 'Running' : 'The last run failed'}:</b> ${esc(P.phase)}${P.total ? ` ${P.done} of ${P.total}` : ''}${P.note ? ` · ${esc(P.note)}` : ''} <span class="muted">(started ${new Date(P.started).toLocaleTimeString()})</span></div>`;
    if (!R) { el.innerHTML = h || `<div class="mk-card"><p>No results yet. Run <code>node tools/fxlab.js</code> in the StrikeLab folder with StrikeLab and MetaTrader running; it takes about half an hour.</p></div>`; return; }
    const pctR = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + 'R';
    const rows = R.rows.map((r, k) => `<tr class="fxb-row${FXL.open === k ? ' on' : ''}" data-fxl="${k}"><td><b>${esc(r.name)}</b>${fxlHolds(r) ? ' <span class="fxl-ok" title="Positive in and out of sample, on at least half the markets and half the settings tried, 30+ trades">holds up</span>' : ''}</td><td>${r.tf}</td>
      <td>${r.oos.n}</td><td class="${fxbCls(r.oos.netR)}"><b>${pctR(r.oos.netR)}</b></td><td>${r.oos.avgR == null ? '—' : r.oos.avgR.toFixed(3)}</td><td>${r.oos.winRate ?? '—'}</td><td>${r.oos.pf ?? '—'}</td><td>${r.oos.maxDD ? '−' + r.oos.maxDD.toFixed(1) + 'R' : '0'}</td>
      <td>${r.marketsUp}/${r.markets}</td><td class="${fxbCls(r.is.netR)}">${pctR(r.is.netR)}</td><td title="Out-of-sample net R across every setting tried: median (best to worst)">${pctR(r.gridOos.median)} <small class="muted">${r.gridOos.up}/${r.gridOos.of} up</small></td><td>${fxbCurve(r.oos.curve)}</td></tr>
      ${FXL.open === k ? `<tr class="fxb-tr"><td colspan="12"><p>${esc(r.desc)}</p><p class="muted">Chosen settings: <code>${esc(Object.entries(r.params).map(([a, b]) => a + ' ' + b).join(', '))}</code>${r.src?.length ? ' · Rules from: ' + r.src.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">${i + 1}</a>`).join(', ') : ''}</p>
        <div class="fxb-big">${fxbCurve(r.oos.curve, 900, 80)}</div>
        <table class="fx-tbl"><thead><tr><th>Market</th><th>Tuning trades</th><th>Tuning R</th><th>Test trades</th><th>Test R</th><th>Test win %</th><th>Test period</th></tr></thead><tbody>
        ${[...r.perMarket].sort((a, b) => b.oosR - a.oosR).map(m => `<tr><td><a href="#/chart/${esc(m.sym)}"><b>${esc(m.sym)}</b></a></td><td>${m.isN}</td><td class="${fxbCls(m.isR)}">${pctR(m.isR)}</td><td>${m.oosN}</td><td class="${fxbCls(m.oosR)}"><b>${pctR(m.oosR)}</b></td><td>${m.oosWin ?? '—'}</td><td class="muted">${dt(m.split)} – ${dt(m.to)}</td></tr>`).join('')}</tbody></table></td></tr>` : ''}`).join('');
    const n = R.rows.filter(fxlHolds).length;
    h += `<div class="mk-card"><div class="mk-h"><h2>Results</h2><span class="muted">${new Date(R.at).toLocaleString()} · ${R.markets.length} markets · ${Math.round(R.took / 60e3)} min</span></div>
      <p>${n ? `<b>${n}</b> of ${R.rows.length} strategy and timeframe pairs hold up out of sample.` : `<b>None</b> of the ${R.rows.length} strategy and timeframe pairs holds up out of sample.`} <span class="muted">Sorted by the test period's net R, after spreads. Click a row for its markets.</span></p>
      <div class="fx-tw"><table class="fx-tbl fxb-tbl"><thead><tr><th>Strategy</th><th>Bars</th><th>Test trades</th><th>Test net R</th><th>Avg R</th><th>Win %</th><th>Profit factor</th><th>Max DD</th><th>Markets up</th><th>Tuning R</th><th>All settings</th><th>Test equity</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted fx-note">How it's judged: each market's history is split at ${Math.round(R.split * 100)}% of its bars. One set of settings per strategy and timeframe, the same for every market, is picked on the first part ("tuning"); the "test" columns are the rest, which played no part in the choice. "Holds up" means positive in both parts, on at least half the markets and half the settings tried, with 30+ test trades. Every trade pays the market's median spread sampled during the run; commission, swap and slippage beyond gaps aren't counted. History: about 10,000 bars per market and timeframe from MetaTrader (5m about 7 weeks, 15m about 5 months, 1h and 4h about 2 years, as your broker has them).</p></div>`;
    el.innerHTML = h;
  };
  const load = async () => { try { const r = await api('/api/fxlab'); FXL.res = r.results; FXL.prog = r.progress; } catch (e) { FXL.res = null; FXL.prog = {phase: 'Failed', note: e.message, at: Date.now(), started: Date.now()}; } if (seq === routeSeq) render(); };
  $('.fx-page').addEventListener('click', e => { const r = e.target.closest('[data-fxl]'); if (!r || e.target.closest('a')) return; const k = +r.dataset.fxl; FXL.open = FXL.open === k ? null : k; render(); });
  load();
  const timer = setInterval(() => { if (!document.hidden && FXL.prog && !['Done', 'Failed'].includes(FXL.prog.phase)) load(); }, 10e3);
  return () => clearInterval(timer);
}
// Row buttons show only while trading is possible.
const fxdActs = (list, tk) => FX.st?.trading?.ready ? list.map(([a, l]) => `<button class="btn xs" data-fxact="${a}" data-tk="${esc(tk)}">${l}</button>`).join(' ') : '';
const FXD_TYPES = [['buy', 'Buy at market'], ['sell', 'Sell at market'], ['buy_limit', 'Buy limit'], ['sell_limit', 'Sell limit'], ['buy_stop', 'Buy stop'], ['sell_stop', 'Sell stop']];
const fxdTypeName = t => (FXD_TYPES.find(x => x[0] === t)?.[1] || t.replace(/_/g, ' ')).replace(' at market', '');
function fxdOrd() {
  const el = $('#fxOrd'); if (!el) return;
  const os = FX.st?.orders || [];
  el.hidden = !os.length; if (!os.length) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="mk-h"><h2>Pending orders</h2><span class="muted">${os.length} waiting</span></div><div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Symbol</th><th>Type</th><th>Lots</th><th>Price</th><th>Now</th><th>Stop</th><th>Target</th><th>Placed</th><th></th></tr></thead><tbody>
    ${os.map(o => { const q = fxdQuote(o.sym), buy = o.type.startsWith('buy');
      return `<tr><td><a href="#/chart/${esc(o.sym)}"><b>${esc(o.sym)}</b></a></td><td class="${buy ? 'up' : 'dn'}">${esc(fxdTypeName(o.type))}</td><td>${o.volume ?? '—'}</td><td>${fxPx(o.sym, o.price)}</td>
        <td>${fxPx(o.sym, q ? (buy ? q.ask : q.bid) : null)}</td><td>${o.sl ? fxPx(o.sym, o.sl) : '—'}</td><td>${o.tp ? fxPx(o.sym, o.tp) : '—'}</td>
        <td class="muted">${o.time ? new Date(o.time).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : ''}</td>
        <td class="fx-acts">${fxdActs([['omod', 'Change'], ['ocancel', 'Cancel']], o.ticket)}</td></tr>`; }).join('')}</tbody></table></div>`;
}
// The switch and the three locks. A real-money account says so in red.
function fxdLocks() {
  const sw = $('#fxSw'), el = $('#fxLocks'); if (!sw || !el) return;
  const tr = FX.st?.trading, a = FX.st?.account, real = a?.mode === 'real';
  if (!tr || !FX.st?.connected) { sw.innerHTML = ''; el.innerHTML = `<p class="muted">${FX.st?.seen ? 'MetaTrader isn’t connected.' : 'Connect MetaTrader first.'}</p>`; return; }
  sw.innerHTML = `<button class="fx-switch${tr.armed ? ' on' : ''}" data-fxact="arm" role="switch" aria-checked="${tr.armed}" title="${tr.armed ? 'Turn trading off' : 'Turn trading on'}"${tr.enabled ? '' : ' disabled'}><i></i>Trading ${tr.armed ? 'ON' : 'off'}</button>`;
  const lock = (ok, txt) => `<li class="${ok ? 'ok' : ''}">${ok ? '✓' : '✗'} ${txt}</li>`;
  el.innerHTML = (real ? `<p class="fx-real">Real money: account ${esc(a.login)} on ${esc(FX.st.term?.server || 'your broker')}. Orders placed here are live trades.</p>` : '')
    + (tr.ready ? '' : `<ul class="fx-locks">${lock(tr.enabled, tr.enabled ? 'Allowed in .env (MT5_TRADING=true)' : 'Add <code>MT5_TRADING=true</code> to .env and restart StrikeLab')}
      ${lock(tr.ea, tr.ea ? 'The EA can trade' : `The EA can’t trade: ${esc(tr.why || 'set its AllowTrading input to true and turn on Algo Trading in MT5')}`)}
      ${lock(tr.armed, tr.armed ? 'Trading switch on' : 'Trading switch off (it starts off whenever StrikeLab restarts)')}</ul>`)
    + `<p class="muted fx-note">${tr.requireSl ? 'Every new order needs a stop loss. ' : ''}New orders stop for the day once closed + open losses reach ${tr.dayLossPct}% of the day’s starting balance${tr.day ? ` (today ${fxMoney(tr.day.pl, a?.currency)} of −${fxMoney(tr.day.cap, a?.currency)})` : ''}.${tr.day?.hit ? ' <b class="dn">Daily loss stop reached: only closes and changes are allowed.</b>' : ''}</p>`;
  const was = el.dataset.ready === '1';
  el.dataset.ready = tr.ready ? '1' : '0';
  if (was !== tr.ready) fxdTicket();
}
// The ticket: a new order, or a change to the position or pending order picked from a table.
function fxdTicket() {
  const el = $('#fxTicket'); if (!el) return;
  const F = FXD.form, ready = !!FX.st?.trading?.ready, list = [...FX.syms.values()].sort((a, b) => fxdGroupOf(a).localeCompare(fxdGroupOf(b)) || a.sym.localeCompare(b.sym));
  if (!list.length) { el.innerHTML = ''; return; }
  const inp = (k, label, ph = '') => `<label>${label}<input type="number" min="0" step="any" value="${esc(String(F[k] ?? ''))}" placeholder="${ph}" data-fxf="${k}"${ready ? '' : ' disabled'}></label>`;
  let body, title;
  if (F.op === 'open') {
    if (!FX.syms.has(F.sym)) F.sym = FX.syms.has(FXD.calc.sym) ? FXD.calc.sym : list[0].sym;
    const pend = F.type !== 'buy' && F.type !== 'sell';
    title = 'New order';
    body = `<label>Symbol<select data-fxf="sym"${ready ? '' : ' disabled'}>${list.map(x => `<option${x.sym === F.sym ? ' selected' : ''}>${esc(x.sym)}</option>`).join('')}</select></label>
      <label>Order<select data-fxf="type"${ready ? '' : ' disabled'}>${FXD_TYPES.map(([v, l]) => `<option value="${v}"${v === F.type ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      ${inp('volume', 'Lots', FX.syms.get(F.sym)?.volMin ?? '')}${pend ? inp('price', 'Price') : ''}${inp('sl', 'Stop loss', FX.st?.trading?.requireSl ? 'required' : 'none')}${inp('tp', 'Take profit', 'none')}`;
  } else {
    const p = (F.op === 'omodify' || F.op === 'cancel' ? FX.st?.orders : FX.st?.positions)?.find(x => x.ticket === F.ticket);
    if (!p) { FXD.form = {...FXD.form, op: 'open', ticket: null}; return fxdTicket(); }
    title = {close:`Close ${p.side} ${p.volume} ${p.sym}`, modify: `Stop and target: ${p.side} ${p.volume} ${p.sym}`, omodify: `Change ${fxdTypeName(p.type)} ${p.volume} ${p.sym}`, cancel: `Cancel ${fxdTypeName(p.type)} ${p.volume} ${p.sym} at ${fxPx(p.sym, p.price)}`}[F.op];
    body = F.op === 'close' ? inp('volume', `Lots to close (of ${p.volume})`, p.volume) : F.op === 'modify' ? inp('sl', 'Stop loss') + inp('tp', 'Take profit', 'none')
      : F.op === 'omodify' ? inp('price', 'Price') + inp('sl', 'Stop loss') + inp('tp', 'Take profit', 'none') : '';
  }
  el.innerHTML = `<h3 class="fx-th">${esc(title)}${F.op !== 'open' ? ' <button class="btn xs" data-fxact="newform">New order instead</button>' : ''}</h3>
    <div class="fx-form">${body}</div><div class="fx-tk-foot"><span class="muted" id="fxHint"></span>
      ${F.op === 'open' ? `<button class="btn xs" data-fxact="usecalc"${ready ? '' : ' disabled'} title="Lots and stop from the position-size calculator">Use calculator</button>` : ''}
      <button class="btn" data-fxact="preview"${ready && !FXD.busy ? '' : ' disabled'}>Preview</button></div>`;
  fxdHint(); fxdPrev();
}
// Live distance of the stop and target, in pips or points.
function fxdHint() {
  const el = $('#fxHint'); if (!el) return;
  const F = FXD.form, p = F.op === 'open' ? null : (F.op === 'omodify' || F.op === 'cancel' ? FX.st?.orders : FX.st?.positions)?.find(x => x.ticket === F.ticket);
  const sym = p?.sym || F.sym, i = FX.syms.get(sym), q = fxdQuote(sym); if (!i || !q?.bid) { el.textContent = ''; return; }
  const type = p ? (p.side || p.type) : F.type, buy = type.startsWith('buy'), pend = !['buy', 'sell'].includes(type);
  const ref = pend ? +(F.price || p?.price) || null : F.op === 'open' ? (buy ? q.ask : q.bid) : (buy ? q.bid : q.ask), u = fxUnit(i), pip = fxPip(i);
  const d = v => +v > 0 && ref ? `${(Math.abs(ref - v) / pip).toFixed(1)} ${u}s` : null, sl = d(F.sl), tp = d(F.tp);
  el.textContent = [`Bid ${fxPx(sym, q.bid)} · ask ${fxPx(sym, q.ask)}`, sl && `stop ${sl} away`, tp && `target ${tp} away`].filter(Boolean).join(' · ');
}
function fxdPrev() {
  const el = $('#fxPrev'); if (!el) return;
  const P = FXD.prev; if (!P) { el.innerHTML = ''; return; }
  const s = P.res.summary, cur = s.currency, buy = /^buy/.test(s.type), real = s.mode === 'real';
  el.innerHTML = `<div class="fx-prev${real ? ' real' : ''}"><b>${esc(s.text)}</b>
    <div class="muted">${s.risk != null ? `Loss at the stop: <b>${fxMoney(s.risk, cur)}</b> · ` : ''}${s.pl != null ? `Closing at about ${fxMoney(s.pl, cur)} · ` : ''}${s.bid ? `bid ${fxPx(s.sym, s.bid)} / ask ${fxPx(s.sym, s.ask)} · ` : ''}${real ? '<b class="dn">REAL MONEY</b>' : esc(s.mode)} account ${esc(s.account)}</div>
    ${P.res.warnings?.length ? `<ul class="fx-warn">${P.res.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <div class="fx-prev-b"><button class="btn ${s.op === 'open' ? (buy ? 'green' : 'red') : 'blue'}" data-fxact="place"${FXD.busy ? ' disabled' : ''}>${FXD.busy ? 'Sending…' : 'Place it'}</button>
      <button class="btn" data-fxact="unprev">Cancel</button><span class="muted">Good for ${P.res.expiresIn / 60} minutes; MetaTrader fills market orders at its price then.</span></div></div>`;
}
const fxdBody = () => { const F = FXD.form; return F.op === 'open' ? {op: 'open', sym: F.sym, type: F.type, volume: F.volume, price: F.price, sl: F.sl, tp: F.tp} : {op: F.op, ticket: F.ticket, volume: F.volume, price: F.price, sl: F.sl, tp: F.tp}; };
async function fxdAction(a, d, seq) {
  const tr = FX.st?.trading, a0 = FX.st?.account;
  if (a === 'arm') {
    if (!tr?.armed && a0?.mode === 'real' && !confirm(`Turn on trading for your REAL-money account ${a0.login}? Orders you place here will be live trades.`)) return;
    try { FX.st.trading = await api('/api/mt5/arm', {on: !tr?.armed}); } catch (e) { toast(e.message); }
    if (seq === routeSeq) { fxdLocks(); fxdTicket(); fxdPos(); fxdOrd(); }
    return;
  }
  if (/^scan/.test(a)) return fxdScanAct(a, seq, d);
  if (a === 'newform' || a === 'unprev') {
    if (a === 'newform') FXD.form = {op: 'open', sym: FXD.form.sym, type: 'buy', volume: '', price: '', sl: '', tp: ''};
    FXD.prev = null; return a === 'newform' ? fxdTicket() : fxdPrev();
  }
  if (['pmod', 'pclose', 'omod', 'ocancel'].includes(a)) {
    const p = (a[0] === 'o' ? FX.st?.orders : FX.st?.positions)?.find(x => x.ticket === d.tk); if (!p) return;
    FXD.form = {op: {pmod: 'modify', pclose: 'close', omod: 'omodify', ocancel: 'cancel'}[a], ticket: p.ticket, sym: FXD.form.sym, type: FXD.form.type,
      volume: a === 'pclose' ? String(p.volume) : '', price: a === 'omod' ? String(p.price) : '', sl: p.sl ? String(p.sl) : '', tp: p.tp ? String(p.tp) : ''};
    FXD.prev = null; fxdTicket(); $('#fxTrade')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    if (a === 'ocancel') fxdAction('preview', {}, seq);
    return;
  }
  if (a === 'usecalc') {
    const F = FXD.form, i = FX.syms.get(FXD.calc.sym), L = fxdLots(); if (!i) return;
    F.sym = i.sym; if (L.lots && !L.small) F.volume = L.lots.toFixed(L.dp);
    const q = fxdQuote(i.sym), buy = F.type.startsWith('buy'), pend = !['buy', 'sell'].includes(F.type), ref = pend ? +F.price : q ? (buy ? q.bid : q.ask) : null;
    if (ref > 0 && FXD.calc.stop > 0) F.sl = (ref + (buy ? -1 : 1) * FXD.calc.stop * fxPip(i)).toFixed(i.digits);
    FXD.prev = null; return fxdTicket();
  }
  if (a === 'preview' || a === 'place') {
    if (FXD.busy) return;
    FXD.busy = true; fxdPrev();
    try {
      if (a === 'preview') { const body = fxdBody(); FXD.prev = {body, res: await api('/api/mt5/preview', body)}; }
      else {
        const r = await api('/api/mt5/place', {...FXD.prev.body, confirm: FXD.prev.res.confirm});
        toast(`MetaTrader: ${r.message || 'done'}${r.price ? ` at ${fxPx(FXD.prev.res.summary.sym, r.price)}` : ''}.`);
        FXD.prev = null; FXD.form = {op: 'open', sym: FXD.form.sym, type: FXD.form.type, volume: FXD.form.op === 'open' ? FXD.form.volume : '', price: '', sl: '', tp: ''};
        await fxLoad(true);
      }
    } catch (e) { toast(e.message); if (a === 'place') FXD.prev = null; }
    FXD.busy = false;
    if (seq === routeSeq) { fxdTicket(); fxdPos(); fxdOrd(); fxdAcct(); }
  }
}
// Market Watch, grouped by the first part of each symbol's path (Forex, Metals, Indices…).
const fxdGroupOf = i => (i.path || '').split(/[\\/]/)[0] || 'Other';
function fxdGroups() {
  const g = new Map();
  for (const i of FX.syms.values()) { const k = fxdGroupOf(i); if (!g.has(k)) g.set(k, []); g.get(k).push(i); }
  return [...g.entries()].sort((a, b) => b[1].length - a[1].length);
}
function fxdSyms() {
  const gs = fxdGroups(); if (!gs.length) return [];
  if (!gs.some(([k]) => k === FXD.group)) FXD.group = gs[0][0];
  return gs.find(([k]) => k === FXD.group)[1].map(i => i.sym).sort().slice(0, 100);
}
async function fxdQuotes(seq) {
  const syms = fxdSyms(), parts = [];
  for (let i = 0; i < syms.length; i += 20) parts.push(syms.slice(i, i + 20));
  const res = await Promise.allSettled(parts.map(p => api('/api/quotes?symbols=' + p.map(encodeURIComponent).join(','))));
  for (const r of res) if (r.status === 'fulfilled') for (const q of r.value.quotes) FXD.q.set(q.symbol, q);
  if (seq === routeSeq) { fxdPairs(); fxdCalcOut(); }
}
function fxdPairs() {
  const el = $('#fxPairs'); if (!el) return;
  const gs = fxdGroups(), syms = fxdSyms();
  if (!gs.length) { el.innerHTML = '<div class="mk-h"><h2>Market Watch</h2></div><p class="muted">The symbol list arrives when MetaTrader connects.</p>'; return; }
  const rows = syms.map(s => {
    const i = FX.syms.get(s), q = fxdQuote(s), sp = q?.ask > 0 && q.bid > 0 ? (q.ask - q.bid) / fxPip(i) : null, pct = q?.prev ? (q.bid / q.prev - 1) * 100 : null, cls = pct > 0 ? 'up' : pct < 0 ? 'dn' : '';
    return `<tr><td><a href="#/chart/${esc(s)}"><b>${esc(s)}</b></a><small class="muted fx-desc">${esc(i.desc && i.desc !== s ? i.desc : '')}</small></td><td>${fxPx(s, q?.bid)}</td><td>${fxPx(s, q?.ask)}</td>
      <td title="Spread in ${fxUnit(i)}s">${sp == null ? '—' : sp.toFixed(1)}</td><td class="${cls}">${pct == null ? '—' : signPct(pct, 2)}</td></tr>`;
  }).join('');
  el.innerHTML = `<div class="mk-h"><h2>Market Watch</h2><span class="muted">Click a symbol for its chart</span></div>
    <div class="seg fx-groups">${gs.map(([k, l]) => `<button data-fxgroup="${esc(k)}"${k === FXD.group ? ' class="on"' : ''}>${esc(k)} <small>${l.length}</small></button>`).join('')}</div>
    <div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Symbol</th><th>Bid</th><th>Ask</th><th>Spread</th><th>Today</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
function fxdCalc() {
  const el = $('#fxCalc'); if (!el) return;
  const list = [...FX.syms.values()].sort((a, b) => fxdGroupOf(a).localeCompare(fxdGroupOf(b)) || a.sym.localeCompare(b.sym));
  if (!FX.syms.has(FXD.calc.sym)) FXD.calc.sym = (FX.syms.has('EURUSD') ? 'EURUSD' : list.find(fxForex)?.sym || list[0]?.sym) || '';
  const i = FX.syms.get(FXD.calc.sym), C = FXD.calc;
  el.innerHTML = `<div class="mk-h"><h2>Position size</h2><span class="muted">From your equity and stop distance</span></div>` + (!i ? '<p class="muted">The symbol list arrives when MetaTrader connects.</p>'
    : `<div class="fx-form">
      <label>Symbol<select data-fxcalc="sym">${list.map(x => `<option${x.sym === C.sym ? ' selected' : ''}>${esc(x.sym)}</option>`).join('')}</select></label>
      <label>Risk<span class="fx-in"><input type="number" min="0" step="${C.mode === 'pct' ? 0.1 : 10}" value="${C.risk}" data-fxcalc="risk"><select data-fxcalc="mode"><option value="pct"${C.mode === 'pct' ? ' selected' : ''}>% of equity</option><option value="amt"${C.mode === 'amt' ? ' selected' : ''}>${esc(FX.st?.account?.currency || 'amount')}</option></select></span></label>
      <label>Stop distance<span class="fx-in"><input type="number" min="0" step="0.1" value="${C.stop}" data-fxcalc="stop"><em>${fxUnit(i)}s</em></span></label>
    </div><div id="fxCalcOut"></div>`);
  fxdCalcOut();
}
// The calculator's lot size: the risk over the stop's value per lot, rounded down to the lot step.
function fxdLots() {
  const i = FX.syms.get(FXD.calc.sym), a = FX.st?.account, C = FXD.calc; if (!i) return {};
  const pv = fxPipValue(i), eq = a?.equity ?? a?.balance;
  const risk = C.mode === 'pct' ? (eq > 0 ? eq * C.risk / 100 : null) : C.risk;
  const raw = risk > 0 && pv > 0 && C.stop > 0 ? risk / (C.stop * pv) : null, step = i.volStep || 0.01, dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  let lots = raw == null ? null : Math.floor(raw / step + 1e-9) * step;
  if (lots != null && i.volMax) lots = Math.min(lots, i.volMax);
  return {i, pv, risk, step, dp, lots, small: lots != null && i.volMin && lots < i.volMin};
}
function fxdCalcOut() {
  const el = $('#fxCalcOut'); if (!el) return;
  const {i, pv, risk, step, dp, lots, small} = fxdLots(), C = FXD.calc; if (!i) return;
  const cur = FX.st?.account?.currency, u = fxUnit(i), q = fxdQuote(i.sym), st = (k, v, cls = '') => `<div><span>${k}</span><b class="${cls}">${v}</b></div>`;
  el.innerHTML = `<div class="fx-stats fx-out">${st('Lots', lots == null ? '—' : small ? `under ${i.volMin}` : lots.toFixed(dp), 'fx-big')}${st('Risk', fxMoney(risk, cur))}
      ${st(`At ${lots == null || small ? '—' : lots.toFixed(dp)} lots`, lots && !small ? fxMoney(lots * C.stop * pv, cur) : '—')}${st(`1 ${u}, 1 lot`, fxMoney(pv, cur))}
      ${st(`1 ${u}`, fxPx(i.sym, fxPip(i)))}${st('Contract', i.contract ? `${i.contract.toLocaleString()} ${esc(i.base || '')}` : '—')}</div>
    <p class="muted fx-note">${small ? `That risk is below the smallest trade (${i.volMin} lots, ${fxMoney(i.volMin * C.stop * pv, cur)} at this stop). ` : ''}Lots are rounded down to the ${step}-lot step. ${u === 'pip' ? 'A pip is the 4th decimal (the 2nd on yen pairs)' : `A point is ${fxPx(i.sym, fxPip(i))} here`}; values are in your account currency at MetaTrader's current rate${q?.bid ? '' : ' (no price yet)'}. Margin and commission aren't included.</p>`;
}
function fxdSess() {
  const el = $('#fxSess'); if (!el) return;
  const now = Date.now(), open = fxTrading(now), ss = fxSessions(now), hm2 = t => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  const on = ss.filter(x => x.open).map(x => x.name);
  el.innerHTML = `<div class="mk-h"><h2>Sessions</h2><span class="muted">${!open ? 'Closed for the weekend' : on.length > 1 ? `${on.join(' and ')} overlap` : on.length ? `${on[0]} open` : 'Between sessions'}</span></div>
    <div class="fx-sess">${ss.map(x => `<div class="${x.open ? 'on' : ''}"><b>${x.name}</b><span>${hm2(x.from)}–${hm2(x.to)}</span><em>${x.open ? 'Open' : 'Closed'}</em></div>`).join('')}</div>
    <p class="muted fx-note">Shown in your time. Each session is that city's trading day by its own clock (Sydney 7–4, Tokyo 9–6, London and New York 8–5). The FX week runs from 5 pm New York on Sunday to 5 pm Friday; the London–New York overlap is usually the busiest.</p>`;
}

/* ============ guide ============ */
// The Guide (#/guide): how StrikeLab's options strategies and forex strategies work, with pictures. The forex example charts
// are drawn by the strategy modules themselves (FxStrat, FxLab) on made-up prices (gdWalk), so each picture shows what the
// code actually does; EXAMPLES pins each series to a seed that holds a clean example trade.

/* ---------- a small SVG candle chart with annotations ---------- */
// o: {bars, lines: [{a, color, w, dash}], boxes: [{i0, i1, lo, hi, cls, label}], shade: [{i0, i1, cls, label}],
// vlines: [{i, label}], trade: {i, j, dir, entry, stop, stopPath, target, px, why, r}, lower: {a, lo, hi, levels, label, color}}
function gdChart(o, w = 700) {
  const b = o.bars, n = b.length, top = 18, ph = 230, lh = o.lower ? 80 : 0, h = top + ph + (lh ? lh + 14 : 0) + 22, padR = 64;
  const vals = [];
  for (const x of b) vals.push(x.h, x.l);
  const T = o.trade; if (T) vals.push(T.entry, T.stop, ...(T.target != null ? [T.target] : []));
  for (const B of o.boxes || []) vals.push(B.lo, B.hi);
  let lo = Math.min(...vals), hi = Math.max(...vals); const pad = (hi - lo) * 0.08; lo -= pad; hi += pad; // the candles and the trade set the scale; indicator lines are clipped to it
  const cw = (w - padR) / n, X = i => (i + 0.5) * cw, Y = v => top + (hi - v) / (hi - lo) * ph, dg = o.digits ?? 5, f = v => v.toFixed(dg);
  const cid = 'gdc' + (++svgSeq);
  let s = `<svg class="gd-ch" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(o.alt || 'Example chart')}"><defs><clipPath id="${cid}"><rect x="0" y="${top}" width="${w - padR}" height="${ph}"/></clipPath></defs>`;
  for (const S of o.shade || []) s += `<rect x="${(S.i0 * cw).toFixed(1)}" y="${top}" width="${((S.i1 - S.i0 + 1) * cw).toFixed(1)}" height="${ph}" class="gd-shade ${S.cls || ''}"/>${S.label ? `<text x="${(S.i0 * cw + 4).toFixed(1)}" y="${top + 12}" class="gd-t">${esc(S.label)}</text>` : ''}`;
  for (const B of o.boxes || []) s += `<rect x="${(B.i0 * cw).toFixed(1)}" y="${Y(B.hi).toFixed(1)}" width="${((B.i1 - B.i0 + 1) * cw).toFixed(1)}" height="${(Y(B.lo) - Y(B.hi)).toFixed(1)}" class="gd-box ${B.cls || ''}"/>${B.label ? `<text x="${(B.i0 * cw + 4).toFixed(1)}" y="${(Y(B.hi) - 4).toFixed(1)}" class="gd-t">${esc(B.label)}</text>` : ''}`;
  for (const V of o.vlines || []) s += `<line x1="${X(V.i).toFixed(1)}" x2="${X(V.i).toFixed(1)}" y1="${top}" y2="${top + ph}" class="gd-vl"/>${V.label ? `<text x="${(X(V.i) + 3).toFixed(1)}" y="${top + ph - 4}" class="gd-t">${esc(V.label)}</text>` : ''}`;
  for (let i = 0; i < n; i++) {
    const x = b[i], up = x.c >= x.o, xx = X(i).toFixed(1), bw = Math.max(1, cw * 0.62);
    s += `<line x1="${xx}" x2="${xx}" y1="${Y(x.h).toFixed(1)}" y2="${Y(x.l).toFixed(1)}" class="${up ? 'gd-up' : 'gd-dn'}"/><rect x="${(X(i) - bw / 2).toFixed(1)}" y="${Y(Math.max(x.o, x.c)).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.8, Math.abs(Y(x.o) - Y(x.c))).toFixed(1)}" class="${up ? 'gd-upb' : 'gd-dnb'}"/>`;
  }
  const path = (a, Yf) => { let d = '', pen = false; a.forEach((v, i) => { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Yf(v).toFixed(1); pen = true; }); return d; };
  for (const L of o.lines || []) s += `<path clip-path="url(#${cid})" d="${path(L.a, Y)}" fill="none" stroke="${L.color}" stroke-width="${L.w || 1.4}"${L.dash ? ` stroke-dasharray="${L.dash}"` : ''}/>`;
  if (T) {
    const x0 = X(T.i), x1 = X(T.j), tags = [], seg = (v, cls, lab) => { tags.push([Y(v), cls, lab]); return `<line x1="${x0.toFixed(1)}" x2="${x1.toFixed(1)}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="${cls}"/>`; };
    s += seg(T.entry, 'gd-en', 'Entry');
    if (T.stopPath) { s += `<path d="${path(T.stopPath, Y)}" fill="none" class="gd-sl"/>`; tags.push([Y(T.stopPath.filter(v => v != null)[0]), 'gd-sl', 'Stop']); }
    else s += seg(T.stop, 'gd-sl', 'Stop');
    if (T.target != null) s += seg(T.target, 'gd-tp', 'Target');
    tags.sort((p1, p2) => p1[0] - p2[0]);
    for (let k = 1; k < tags.length; k++) tags[k][0] = Math.max(tags[k][0], tags[k - 1][0] + 13);
    for (const [ty, cls, lab] of tags) s += `<text x="${(w - padR + 4).toFixed(1)}" y="${(ty + 4).toFixed(1)}" class="gd-tag ${cls}">${lab}</text>`;
    const d = T.dir > 0 ? 1 : -1, ay = T.dir > 0 ? Y(b[T.i].l) + 10 : Y(b[T.i].h) - 10;
    s += `<path d="M${x0.toFixed(1)} ${(ay - 6 * d).toFixed(1)}l-6 ${10 * d}h12z" class="${T.dir > 0 ? 'gd-upb' : 'gd-dnb'}"/><text x="${x0.toFixed(1)}" y="${(ay + 18 * d + (d > 0 ? 4 : 0)).toFixed(1)}" class="gd-t gd-c">${T.dir > 0 ? 'Buy' : 'Sell'}</text>`;
    s += `<circle cx="${x1.toFixed(1)}" cy="${Y(T.px).toFixed(1)}" r="4.5" class="gd-ex"/><text x="${x1.toFixed(1)}" y="${(Y(T.px) + (T.r >= 0 === T.dir > 0 ? -10 : 18)).toFixed(1)}" class="gd-t gd-c">${esc(T.why)} ${T.r >= 0 ? '+' : ''}${T.r.toFixed(2)}R</text>`;
  }
  s += `<text x="${w - padR + 4}" y="${top + 8}" class="gd-t">${f(hi)}</text><text x="${w - padR + 4}" y="${top + ph}" class="gd-t">${f(lo)}</text>`;
  if (o.lower) {
    const L = o.lower, y0 = top + ph + 14, Yl = v => y0 + (L.hi - v) / (L.hi - L.lo) * lh;
    s += `<rect x="0" y="${y0}" width="${w - padR}" height="${lh}" class="gd-pane"/>`;
    for (const lv of L.levels || []) s += `<line x1="0" x2="${w - padR}" y1="${Yl(lv.v).toFixed(1)}" y2="${Yl(lv.v).toFixed(1)}" class="gd-vl"/><text x="${w - padR + 4}" y="${(Yl(lv.v) + 4).toFixed(1)}" class="gd-t">${esc(lv.label)}</text>`;
    s += `<path d="${path(L.a, Yl)}" fill="none" stroke="${L.color || '#a855f7'}" stroke-width="1.5"/><text x="4" y="${y0 + 12}" class="gd-t">${esc(L.label)}</text>`;
  }
  s += `<text x="4" y="${h - 6}" class="gd-t">${esc(o.foot || '')}</text></svg>`;
  return s + (o.legend ? `<div class="gd-leg">${o.legend.map(([c, t]) => `<span><i style="background:${c}"></i>${esc(t)}</span>`).join('')}</div>` : '');
}

/* ---------- made-up prices for the examples ---------- */
function gdRnd(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function gdWalk(seed, n, stepMin, vol) { // weekday bars from Monday 2 March 2026, with the trend changing every 60 bars
  const r = gdRnd(seed), out = []; let p = 1.085, drift = 0, t = Date.UTC(2026, 2, 2), k = 0;
  while (out.length < n) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) {
      if (k++ % 60 === 0) drift = (r() - 0.5) * vol * 0.9;
      const o = p, c = o * (1 + drift + (r() - 0.5) * vol * 2.2), h = Math.max(o, c) * (1 + r() * vol * 0.9), l = Math.min(o, c) * (1 - r() * vol * 0.9);
      out.push({t, o: +o.toFixed(5), h: +h.toFixed(5), l: +l.toFixed(5), c: +c.toFixed(5), v: Math.round(80 + r() * 400)}); p = c;
    }
    t += stepMin * 6e4;
  }
  return out;
}
// [seed, bars, minutes a bar, settings, smallest R for the example trade]; found by searching seeds for a clean example
const GD_VOL = {5: 0.0004, 15: 0.0007, 60: 0.0013};
const EXAMPLES = {london: [1, 700, 15, {rr: 1.5, stopAt: 'opp', maxW: 0}, 1.2], nyorb: [1, 700, 5, {orMins: 30, rr: 2, stopAt: 'opp'}, 1.2], turtle: [1, 900, 60, {n: 20, exitN: 10, stopAtr: 2}, 1.2],
  rsi2: [1, 900, 60, {lo: 10, trend: 100}, 0.15], squeeze: [1, 900, 60, {minBars: 6, trend: 1}, 1.2], emax: [2, 900, 60, {pair: '20/50', k: 3}, 1.2], bbrev: [1, 700, 15, {dev: 2, adxMax: 20}, 0.4], nhfx: [3, 700, 5, null, 1.2]};
const GD_CACHE = {};
function gdExample(id) {
  if (GD_CACHE[id]) return GD_CACHE[id];
  const [seed, n, mins, p0, minR] = EXAMPLES[id], b = gdWalk(seed, n, mins, GD_VOL[mins]), p = p0 || FxStrat.norm({}), idx = new Map(b.map((x, i) => [x.t, i]));
  const tr = FxLab.trades(b, id, p).find(x => { const i = idx.get(x.t), j = idx.get(x.exitT); return i >= 120 && j - i >= 4 && j - i <= 45 && x.r >= minR && j < b.length - 8; });
  if (!tr) return (GD_CACHE[id] = null);
  const i = idx.get(tr.t), j = idx.get(tr.exitT), a = Math.max(0, i - (mins === 60 ? 70 : 60)), z = Math.min(b.length - 1, j + 10), C = FxLab.ctx(b), cut = arr => arr.slice(a, z + 1);
  const why = {target: 'Target', stop: 'Stop', rule: 'Exit', flip: 'Reversed'}[tr.exit], ex = {bars: b.slice(a, z + 1), trade: {i: i - a, j: j - a, dir: tr.dir, entry: tr.entry, stop: tr.entry - tr.dir * tr.dist, target: null, px: tr.px, why, r: tr.r}};
  const T = ex.trade, rr = p.rr;
  if (['london', 'nyorb', 'nhfx'].includes(id)) T.target = tr.entry + tr.dir * rr * tr.dist;
  const clock = id === 'london' ? C.ldn : id === 'nyorb' ? C.ny : null;
  if (clock) { // the range box and the window that follows
    const d = clock[i].day, r0 = id === 'london' ? 0 : 480, r1 = id === 'london' ? 480 : 480 + p.orMins;
    const ks = []; for (let k = a; k <= z; k++) if (clock[k].day === d && clock[k].min >= r0 && clock[k].min < r1) ks.push(k);
    if (ks.length) ex.boxes = [{i0: ks[0] - a, i1: ks.at(-1) - a, lo: Math.min(...ks.map(k => b[k].l)), hi: Math.max(...ks.map(k => b[k].h)), label: id === 'london' ? 'Asian range (midnight–8 am London)' : `Opening range (first ${p.orMins} min after 8 am NY)`}];
    const open = ks.length ? ks.at(-1) + 1 - a : null; if (open != null) ex.vlines = [{i: open, label: id === 'london' ? '8 am London' : 'Range set'}];
  }
  if (id === 'turtle') { ex.lines = [{a: cut(C.hh(p.n, 1)), color: '#22c55e', w: 1.2}, {a: cut(C.ll(p.n, 1)), color: '#ef4444', w: 1.2}, {a: cut(tr.dir > 0 ? C.ll(p.exitN, 1) : C.hh(p.exitN, 1)), color: '#f59e0b', w: 1.2, dash: '4 3'}];
    ex.legend = [['#22c55e', `${p.n}-bar high`], ['#ef4444', `${p.n}-bar low`], ['#f59e0b', `${p.exitN}-bar exit channel`]]; }
  if (id === 'rsi2') { ex.lines = [{a: cut(C.sma(p.trend)), color: '#a855f7', w: 1.6}, {a: cut(C.sma(5)), color: '#3b82f6', w: 1.2}];
    ex.lower = {a: cut(C.rsi(2)), lo: 0, hi: 100, levels: [{v: p.lo, label: String(p.lo)}, {v: 100 - p.lo, label: String(100 - p.lo)}], label: 'RSI(2)'};
    ex.legend = [['#a855f7', `${p.trend}-bar SMA (trend filter)`], ['#3b82f6', '5-bar SMA (exit)']]; }
  if (id === 'squeeze' || id === 'bbrev') {
    const m = C.sma(20), sd = C.sd(20), dev = id === 'bbrev' ? p.dev : 2;
    ex.lines = [{a: cut(m.map((v, k) => v == null ? null : v + dev * sd[k])), color: '#3b82f6', w: 1.2}, {a: cut(m.map((v, k) => v == null ? null : v - dev * sd[k])), color: '#3b82f6', w: 1.2}, {a: cut(m), color: '#94a3b8', w: 1, dash: '3 3'}];
    ex.legend = [['#3b82f6', `Bollinger bands (20, ${dev})`], ['#94a3b8', 'Middle band (20 SMA)']];
    if (id === 'squeeze') {
      const e = C.ema(20), at = C.atr(20); ex.lines.push({a: cut(e.map((v, k) => v == null || at[k] == null ? null : v + 1.5 * at[k])), color: '#f59e0b', w: 1.1, dash: '5 3'}, {a: cut(e.map((v, k) => v == null || at[k] == null ? null : v - 1.5 * at[k])), color: '#f59e0b', w: 1.1, dash: '5 3'});
      ex.legend.push(['#f59e0b', 'Keltner channel (20, 1.5 ATR)']);
      let k0 = null; ex.shade = [];
      for (let k = a; k <= i; k++) { const on = m[k] != null && e[k] != null && m[k] + 2 * sd[k] < e[k] + 1.5 * at[k] && m[k] - 2 * sd[k] > e[k] - 1.5 * at[k]; if (on && k0 == null) k0 = k; if ((!on || k === i) && k0 != null) { ex.shade.push({i0: k0 - a, i1: k - 1 - a, cls: 'gd-sq'}); k0 = null; } }
      if (ex.shade.length) ex.shade.at(-1).label = 'Squeeze';
    }
  }
  if (id === 'emax') {
    const [fn, sn] = p.pair.split('/').map(Number), at = C.atr(14); ex.lines = [{a: cut(C.ema(fn)), color: '#3b82f6', w: 1.4}, {a: cut(C.ema(sn)), color: '#f59e0b', w: 1.4}];
    const path = new Array(z - a + 1).fill(null); let best = tr.entry, stop = tr.entry - tr.dir * tr.dist; path[i - a] = stop;
    for (let k = i + 1; k <= j; k++) { path[k - a] = stop; best = tr.dir > 0 ? Math.max(best, b[k].h) : Math.min(best, b[k].l); const ns = best - tr.dir * p.k * at[k]; if (tr.dir > 0 ? ns > stop : ns < stop) stop = ns; }
    T.stopPath = path; ex.legend = [['#3b82f6', `${fn} EMA`], ['#f59e0b', `${sn} EMA`], ['#ef4444', `Chandelier stop (${p.k} ATR behind the best price)`]];
  }
  if (id === 'nhfx') {
    const R = FxStrat.run(b, p, x => FxLab.fxDay(x));
    const vw = cut(R.vw), days = cut(b).map(x => FxLab.fxDay(x));
    for (let k = vw.length - 1; k > 0; k--) if (days[k] !== days[k - 1]) vw[k - 1] = null; // VWAP restarts each FX day: no line across the reset
    ex.lines = [{a: cut(R.ef), color: '#3b82f6', w: 1.3}, {a: cut(R.es), color: '#f59e0b', w: 1.3}, {a: cut(R.et), color: '#94a3b8', w: 1.2}, {a: vw, color: '#a855f7', w: 2}];
    ex.legend = [['#3b82f6', '9 EMA'], ['#f59e0b', '21 EMA'], ['#94a3b8', '50 EMA'], ['#a855f7', 'VWAP (FX day)']];
  }
  ex.foot = `Made-up prices, ${mins === 60 ? '1-hour' : mins + '-minute'} bars. Drawn by the strategy's own code.`;
  return (GD_CACHE[id] = ex);
}

/* ---------- the text ---------- */
const GD_OPT = {
  bull: ['Bullish: you expect the stock to rise', [
    ['long-call', 'A strong, fast move up. Cheap to try, and the most it can lose is what you paid.', 'Time decay works against you every day; a slow rise can still lose.'],
    ['bull-call-spread', 'A moderate rise to a target. Selling the upper call cuts the cost and the break-even.', 'Gains stop at the upper strike.'],
    ['bull-put-spread', 'You think it holds above a level. You collect a credit up front and keep it if it does.', 'Risk is the width minus the credit, and it\'s usually larger than the reward.'],
    ['cash-secured-put', 'You\'d happily buy the shares lower. You\'re paid to wait.', 'A crash still leaves you owning the stock at the strike.']]],
  bear: ['Bearish: you expect it to fall', [
    ['long-put', 'A sharp drop. The premium is the most you can lose.', 'Like the long call, it bleeds time value.'],
    ['bear-put-spread', 'A moderate decline to a target, cheaper than the put alone.', 'Gains stop at the lower strike.'],
    ['bear-call-spread', 'You think it stays below a level. Collect the credit.', 'A rally through the short strike costs up to the width minus the credit.']]],
  neutral: ['Neutral: you expect it to stay put', [
    ['iron-condor', 'A quiet market inside a range. Two credit spreads, one each side.', 'A break of either short strike; the loss is capped by the wings.'],
    ['iron-butterfly', 'A pin at one price. A bigger credit than the condor, a narrower sweet spot.', 'Profit falls off quickly as price moves away from the middle.'],
    ['long-call-butterfly', 'A cheap bet on landing near a price by expiration.', 'Pays little unless it finishes near the middle strike.'],
    ['calendar-call-spread', 'Quiet now, and you expect the near option to decay faster than the later one.', 'A big move either way, or a drop in volatility, hurts it.']]],
  vol: ['Volatility: you expect a big move, direction unknown', [
    ['long-straddle', 'Earnings or news that should move it a lot.', 'Implied volatility often collapses after the event; the move has to beat the price paid.'],
    ['long-strangle', 'A cheaper straddle that needs a bigger move.', 'Both options can expire worthless.']]]};
const GD_FX = [
  ['nhfx', 'No Heroics FX', 'Trend pullback: trade with the trend after price dips to VWAP and turns back.', [
    'The EMA stack is in order: close above the 9 EMA, the 9 above the 21, the 21 above the 50 (reversed for shorts).',
    'The 15-minute and 1-hour trends agree (each one\'s close above its 9 EMA and the 9 above the 21).',
    'Price touched the day\'s VWAP within the last 6 bars, then closes back above the 9 EMA, still above VWAP.',
    'The last 3 bars moved between 0.5 and 2.5 ATR (moving, not a chase), and the chop filter is off.',
    'Stop past the recent swing (1 to 3 ATR away); target 2× the stop.'], 'In every chart\'s Strategy menu, the FX desk\'s Signals scanner (alerts) and the Backtest report.'],
  ['bbrev', 'Bollinger band fade', 'Mean reversion: in a quiet market, fade a close outside the bands back to the middle.', [
    'ADX(14) is under 20: no trend to fight.',
    'A close below the lower Bollinger band (20 bars, 2–2.5 standard deviations) buys; above the upper band sells.',
    'Exit when price gets back to the middle band (the 20 SMA).',
    'Stop 1.5 ATR from the entry, in case the quiet market turns into a trend.'], 'In the FX desk\'s Signals scanner (alerts on each 15-minute close) and the Strategy lab.'],
  ['london', 'London breakout', 'Session breakout: the Asian session\'s range, broken when London opens.', [
    'Mark the high and low from midnight to 8 am London time.',
    'Between 8 am and noon London, the first close outside that range enters in that direction. One trade a day.',
    'Stop at the other side of the range (or its middle); target 1–2× the stop.',
    'Close anything still open at 5 pm London.'], 'In the Strategy lab for now.'],
  ['nyorb', 'New York opening range breakout', 'Session breakout: the first minutes after New York\'s 8 am open set a range; trade its break.', [
    'Mark the high and low of the first 15, 30 or 60 minutes after 8 am New York.',
    'The first close outside it before noon enters. One trade a day.',
    'Stop at the other side (or the middle); target 1–2× the stop; flat at 4 pm New York.'], 'In the Strategy lab for now.'],
  ['turtle', 'Turtle (Donchian breakout)', 'Trend following: buy new highs, sell new lows, and let winners run.', [
    'A close above the highest high of the last 20 (or 55) bars buys; below the lowest low sells.',
    'Stop 2 ATR from the entry.',
    'Exit when price closes through the opposite 10- (or 20-) bar channel. No fixed target: a few big trends pay for many small losses.'], 'In the Strategy lab for now.'],
  ['rsi2', 'RSI(2) mean reversion', 'Buy short, sharp dips in an uptrend (Larry Connors\' rule set).', [
    'The close is above its 100- or 200-bar moving average (the trend).',
    'RSI over 2 bars drops under 10 (or 5): an oversold dip. Shorts mirror it under the average, with RSI(2) above 90.',
    'Exit on the first close back above the 5-bar average.',
    'A protective stop 3 ATR away.'], 'In the Strategy lab for now.'],
  ['squeeze', 'Squeeze breakout', 'Volatility breakout: quiet markets coil, then move.', [
    'The squeeze is on while the Bollinger bands (20, 2) sit inside the Keltner channel (20, 1.5 ATR).',
    'When the bands widen out of the channel after a squeeze of at least 6 bars, trade in the direction of momentum (and of the 50 EMA).',
    'Stop 2 ATR; exit when momentum turns.'], 'In the Strategy lab for now.'],
  ['emax', 'EMA crossover with a chandelier stop', 'Classic trend following with a trailing stop.', [
    'The fast EMA (20 or 50) crosses the slow one (50 or 200) while ADX(14) is above 20 (a trending market).',
    'The stop starts 2–3 ATR away and trails that far behind the best price since entry (a "chandelier" stop).',
    'An opposite cross reverses the trade.'], 'In the Strategy lab for now.']];

/* ---------- the page ---------- */
const GD_TOC = [['start', 'Start here'], ['payoff', 'Reading a payoff diagram'], ['outlook', 'Options by outlook'], ['noheroics', 'No Heroics (SPX 0DTE desk)'],
  ['fxbasics', 'Forex basics'], ['fxstrats', 'Forex strategies'], ['fxresults', 'What the tests say'], ['fxdesk', 'Trading from the FX desk']];
function pageGuide(sec) {
  document.title = 'Guide — StrikeLab';
  const card = (slug, when, watch) => { const d = BY_SLUG[slug]; if (!d) return ''; const r = refInfo(d);
    return `<div class="gd-card"><div class="gd-card-h"><b>${esc(d.name)}</b>${tagsHTML(d)}</div>${refSVG(d, 300, 120)}<ol class="gd-steps">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>
      <p><b>When it fits:</b> ${esc(when)}</p><p><b>Watch out:</b> ${esc(watch)}</p><a class="btn xs" href="#/build/${d.slug}">Open in the builder</a></div>`; };
  const bcs = BY_SLUG['bull-call-spread'], r0 = refInfo(bcs), a0 = r0.a, usd = v => v === Infinity || v === -Infinity ? 'unlimited' : '$' + Math.abs(v).toFixed(0);
  const nhCard = (slug, label, text) => { const d = BY_SLUG[slug]; return `<div class="gd-card"><div class="gd-card-h"><b>${esc(label)}</b> <span class="muted">${esc(d.name)}</span></div>${refSVG(d, 300, 110)}<p>${esc(text)}</p></div>`; };
  app.innerHTML = `<section class="wrap gd-page"><div class="gd-grid"><nav class="gd-toc" aria-label="Guide contents"><b>Guide</b>${GD_TOC.map(([k, l]) => `<a href="#/guide/${k}" data-gd="${k}">${l}</a>`).join('')}</nav><div class="gd-body">
  <h1>The StrikeLab guide</h1>
  <p class="muted">How the options strategies and the forex strategies work, with pictures. Everything here can be tried in StrikeLab: links open the builder, a chart or the FX desk.</p>

  <h2 id="g-start">Start here</h2>
  <div class="gd-cols"><div><h3>Options (Tradier)</h3><ul>
    <li><a href="#/strategies">Strategy Library</a>: ${DEFS.length} structures, each with its payoff diagram.</li>
    <li><a href="#/build/bull-call-spread">Builder</a>: pick a strategy and symbol, see profit and loss across prices and dates, adjust strikes by dragging, then preview and place the order yourself.</li>
    <li><a href="#/optimize">Optimizer</a>: give an outlook and an expiration; it ranks the trades that pay if you're right.</li>
    <li><a href="#/chart/SPX">Charts</a>: indicators, Pine scripts, the No Heroics desk and options overlays (expected move, walls, gamma).</li>
    <li><a href="#/flow">Flow</a>: large options trades as they print.</li></ul></div>
  <div><h3>Forex, metals, oil, crypto (MetaTrader 5)</h3><ul>
    <li><a href="#/fx">FX desk</a>: your MT5 account, positions, prices, a position-size calculator, sessions and the order ticket.</li>
    <li>Charts for every Market Watch symbol, e.g. <a href="#/chart/EURUSD">EURUSD</a> or <a href="#/chart/XAUUSD">XAUUSD</a>.</li>
    <li>FX desk › Signals: the No Heroics FX scanner, which alerts and never trades.</li>
    <li><a href="#/fx/backtest">Backtest report</a> and <a href="#/fx/lab">Strategy lab</a>: how the strategies did on your broker's history.</li></ul></div></div>

  <h2 id="g-payoff">Reading a payoff diagram</h2>
  <div class="gd-cols"><div>${payoffSVG(r0.legs, 76, 124, 420, 190, {markers: r0.markers})}</div><div>
    <p>Every options card in StrikeLab has one of these. It shows the profit or loss of the whole position <b>at expiration</b> for each stock price: price runs left to right, profit up (green), loss down (red).</p>
    <p>This one is a <b>bull call spread</b> on a $100 stock: buy the call at strike A, sell the call at strike B.</p>
    <table class="fx-tbl"><tbody><tr><th>Most it can make</th><td class="up">${usd(a0.maxProfit)}</td><td class="muted">the flat line on the right: above B both calls are in the money</td></tr>
      <tr><th>Most it can lose</th><td class="dn">${usd(a0.maxLoss)}</td><td class="muted">the flat line on the left: the price paid</td></tr>
      <tr><th>Break-even</th><td>${a0.bes.map(v => '$' + v.toFixed(2)).join(', ')}</td><td class="muted">where the line crosses zero</td></tr></tbody></table>
    <p class="muted">Per one spread (100 shares). The builder adds the curve for today and for dates before expiration, which bend because the options still have time value.</p></div></div>
  <div class="gd-note"><b>Four words worth knowing.</b> <b>Delta</b>: how much the position gains per $1 up in the stock. <b>Theta</b>: what a day of time passing is worth (negative for bought options). <b>Vega</b>: the gain per 1 point rise in implied volatility. <b>Implied volatility</b>: the move the market is pricing in; high IV makes options expensive, which favors selling them.</div>

  <h2 id="g-outlook">Options by outlook</h2>
  <p>Start from what you expect, then pick how much you want to pay, how much you could lose and how much you could make. A few common choices for each outlook (the <a href="#/strategies">library</a> has all ${DEFS.length}):</p>
  ${Object.entries(GD_OPT).map(([k, [title, list]]) => `<h3>${esc(title)}</h3><div class="gd-cards">${list.map(x => card(...x)).join('')}</div>`).join('')}
  <div class="gd-note"><b>Rules of thumb.</b> Buying options (long calls, puts, straddles) needs a move big enough and soon enough to beat the premium and time decay. Selling them (credit spreads, condors) wins more often but risks more than it makes on each trade. Spreads cap both. The <a href="#/optimize">Optimizer</a> weighs exactly this trade-off with its return-to-chance slider.</div>

  <h2 id="g-noheroics">No Heroics (SPX 0DTE desk)</h2>
  <p>Your own SPX desk, ported from your Pine script into the chart's <b>Strategy</b> menu. It reads the tape on 1- or 5-minute SPX bars and names the structure to trade, which <b>Open in builder</b> hands to the builder (it never places anything). It decides on a <b>regime</b> first:</p>
  <div class="gd-cards">${nhCard('bull-call-spread', 'TREND → debit spread', 'Fast tape with the 5m and 15m bias, the EMAs and VWAP all pointing one way, and a reclaim (or reject) of the fast EMA after touching VWAP: buy a call (or put) debit spread from spot.')}
    ${nhCard('iron-condor', 'PIN → EM iron condor', 'Slow tape sitting near VWAP for a few bars: sell the condor with its short strikes at the magnet ± the 1σ expected move from your morning brief. No new premium after the lock time; flat by the hard-flat time.')}
    ${nhCard('call-broken-wing', 'PIN with a drift → broken-wing butterfly', 'A pin that leans one way at medium speed: a broken-wing butterfly centered on the magnet, wider on the side it\'s drifting toward.')}</div>
  <p>The desk inputs (regime, magnet, expected move, gamma flip) come from your morning brief and apply to that day only. Without them it estimates the regime from price alone (AUTO), its weakest mode. The trigger works like No Heroics FX below: an EMA reclaim after a VWAP touch, with the higher-timeframe bias.</p>

  <h2 id="g-fxbasics">Forex basics</h2>
  <div class="gd-cols"><div>${gdRDiagram()}</div><div>
    <p><b>Pips and points.</b> A pip is the 4th decimal on most pairs (0.0001), the 2nd on yen pairs (0.01). StrikeLab counts gold, oil, indices and crypto in points (their smallest price step).</p>
    <p><b>Lots.</b> 1 lot is 100,000 of the base currency; a pip on 1 lot of EURUSD is worth about $10. The FX desk's <b>Position size</b> card works out lots from your risk and stop distance with your broker's own pip values.</p>
    <p><b>R.</b> Results here are in R, the distance to the stop: a stopped trade is −1R, a 2R target is +2R. Risking $20 a trade, +10R is $200.</p>
    <p><b>The spread</b> is paid on every trade. With a 5-pip stop, a 1-pip spread costs 0.2R before the trade starts, which is why short-timeframe strategies struggle.</p></div></div>
  <h3>Sessions</h3>${gdSessions()}
  <p class="muted">The FX day starts at 5 pm New York, so StrikeLab's daily candles, VWAP and prior-day levels reset there. The London–New York overlap is usually the busiest stretch; the hour around 5 pm New York (the rollover) has the widest spreads.</p>

  <h2 id="g-fxstrats">Forex strategies</h2>
  <p>Each example below is a real trade by the strategy's own code, on made-up prices so the picture is clean. Green and red lines are the target and stop; the dot is where the trade ended.</p>
  <div id="gdFx">${GD_FX.map(([id, name, what, rules, where]) => { const ex = gdExample(id), S = FxLab.S[id];
    return `<div class="gd-fx" id="g-${id}"><h3>${esc(name)}</h3><p class="gd-what">${esc(what)} <span class="muted">Bars: ${S.tfs.join(', ')}.</span></p>
      <div class="gd-fx-b"><div>${ex ? gdChart({...ex, alt: name + ' example'}) : ''}</div><div><ol>${rules.map(r => `<li>${esc(r)}</li>`).join('')}</ol>
      <p class="muted">${esc(where)}${S.src?.length ? ' Rules from: ' + S.src.map((u, k) => `<a href="${esc(u)}" target="_blank" rel="noopener">${k + 1}</a>`).join(', ') + '.' : ''}</p><p class="gd-verdict" data-gdv="${id}"></p></div></div></div>`; }).join('')}</div>

  <h2 id="g-fxresults">What the tests say</h2>
  <div id="gdRes"><p class="muted">Loading the Strategy lab's last run…</p></div>

  <h2 id="g-fxdesk">Trading from the FX desk</h2>
  <ol class="gd-how">
    <li><b>Connect once:</b> the FX desk walks you through copying the StrikeLab Bridge EA into MetaTrader, allowing <code>http://127.0.0.1:8787</code> and pasting the bridge key.</li>
    <li><b>Three locks for orders:</b> <code>MT5_TRADING=true</code> in .env, the EA's <b>AllowTrading</b> input with MT5's Algo Trading on, and the desk's <b>Trading</b> switch, which is off after every restart and asks before it turns on for a real-money account.</li>
    <li><b>Size it:</b> set your risk and stop in <b>Position size</b>, then <b>Use calculator</b> fills the ticket's lots and stop.</li>
    <li><b>Preview, then place:</b> the preview shows the order and the loss at the stop. Every new order needs a stop, and new orders stop for the day once losses reach the daily limit (5% by default). Everything is logged with your account number masked.</li>
    <li><b>Signals don't trade:</b> the scanner only alerts. Check the chart, size it and place it yourself, or not.</li></ol>
  <div class="gd-note"><b>A word on backtests.</b> A strategy that did well on a few months of history can stop working, and spreads, slippage and swap make real results worse. Before trading one with money, watch its live signals for a few weeks and compare them with the backtest.</div>
  </div></div></section>`;
  $('.gd-toc').addEventListener('click', e => { const a = e.target.closest('[data-gd]'); if (!a) return; e.preventDefault(); $('#g-' + a.dataset.gd)?.scrollIntoView({behavior: 'smooth', block: 'start'}); history.replaceState(null, '', '#/guide/' + a.dataset.gd); });
  if (sec) requestAnimationFrame(() => $('#g-' + sec)?.scrollIntoView({block: 'start'}));
  const seq = routeSeq;
  api('/api/fxlab').then(r => { if (seq === routeSeq) gdResults(r.results); }, () => { if (seq === routeSeq) gdResults(null); });
}
// The Strategy lab's last run, per strategy (its best timeframe on the test period).
function gdResults(R) {
  const el = $('#gdRes'); if (!el) return;
  if (!R) { el.innerHTML = '<p class="muted">No Strategy lab run yet (run <code>node tools/fxlab.js</code> with StrikeLab and MetaTrader running), or this StrikeLab has no server.</p>'; return; }
  const holds = r => r.oos.netR > 0 && r.is.netR > 0 && r.oos.n >= 30 && r.marketsUp * 2 >= r.markets && r.gridOos.up * 2 >= r.gridOos.of;
  const pr = v => (v > 0 ? '+' : '') + v.toFixed(1) + 'R';
  for (const [id] of GD_FX) {
    const rows = R.rows.filter(r => r.id === id).sort((a, b) => b.oos.netR - a.oos.netR), v = $(`[data-gdv="${id}"]`); if (!v || !rows.length) continue;
    const r = rows[0];
    v.innerHTML = `<b>Lab verdict:</b> ${holds(r) ? '<span class="fxl-ok">holds up</span>' : r.oos.netR > 0 ? 'barely positive, not convincing' : '<span class="dn">lost money</span>'} · best on ${r.tf}: ${pr(r.oos.netR)} over ${r.oos.n} test trades after spreads, ${r.marketsUp} of ${r.markets} markets up. ${rows.length > 1 ? `Other bars: ${rows.slice(1).map(x => `${x.tf} ${pr(x.oos.netR)}`).join(', ')}.` : ''}`;
  }
  el.innerHTML = `<p>From the <a href="#/fx/lab">Strategy lab</a> run of ${new Date(R.at).toLocaleDateString()}: each strategy's settings were chosen on the first ${Math.round(R.split * 100)}% of ${R.markets.length} markets' history and tested on the rest, after spreads.</p>
    ${gdBars(R.rows)}
    <p class="muted">${R.rows.filter(holds).length ? `Holding up: ${R.rows.filter(holds).map(r => `${esc(r.name)} on ${r.tf}`).join(', ')}.` : 'Nothing held up.'} A short test period can flatter or punish a strategy; the lab page has each market's numbers.</p>`;
}
// horizontal bars of test-period net R
const GD_SHORT = {nhfx: 'No Heroics FX', bbrev: 'Bollinger fade', london: 'London breakout', nyorb: 'NY opening range', turtle: 'Turtle', rsi2: 'RSI(2)', squeeze: 'Squeeze', emax: 'EMA crossover'};
function gdBars(rows) {
  const w = 700, rh = 20, mx = Math.max(1, ...rows.map(r => Math.abs(r.oos.netR))), lab = 170, mid = lab + (w - lab) / 2, sc = (w - lab) / 2 / mx, h = rows.length * rh + 24;
  return `<svg class="gd-ch" viewBox="0 0 ${w} ${h}" role="img" aria-label="Test-period net R by strategy">${rows.map((r, k) => { const y = k * rh + 4, v = r.oos.netR, x = v >= 0 ? mid : mid + v * sc;
    return `<text x="${lab - 6}" y="${y + 13}" class="gd-t" text-anchor="end">${esc(GD_SHORT[r.id] || r.name)} · ${r.tf}</text><rect x="${x.toFixed(1)}" y="${y + 2}" width="${Math.max(1, Math.abs(v) * sc).toFixed(1)}" height="${rh - 6}" class="${v >= 0 ? 'gd-upb' : 'gd-dnb'}"/>${(() => { const inside = v < 0 && mid + v * sc - 50 < lab; return `<text x="${(v >= 0 ? mid + v * sc + 4 : inside ? mid + v * sc + 4 : mid + v * sc - 4).toFixed(1)}" y="${y + 13}" class="gd-t${inside ? ' gd-w' : ''}" text-anchor="${v >= 0 || inside ? 'start' : 'end'}">`; })()}${(v > 0 ? '+' : '') + v.toFixed(1)}R</text>`; }).join('')}
    <line x1="${mid}" x2="${mid}" y1="0" y2="${h - 18}" class="gd-vl"/><text x="${mid}" y="${h - 4}" class="gd-t" text-anchor="middle">0R (break-even after spreads)</text></svg>`;
}
// entry, stop and a 2R target, with an example size
function gdRDiagram() {
  return `<svg class="gd-ch" viewBox="0 0 360 200" role="img" aria-label="Entry, stop and target in R">
    <rect x="40" y="30" width="200" height="80" class="gd-zone-up"/><rect x="40" y="110" width="200" height="40" class="gd-zone-dn"/>
    <line x1="40" x2="240" y1="30" y2="30" class="gd-tp"/><line x1="40" x2="240" y1="110" y2="110" class="gd-en"/><line x1="40" x2="240" y1="150" y2="150" class="gd-sl"/>
    <text x="248" y="34" class="gd-t">Target +2R · 1.0890</text><text x="248" y="114" class="gd-t">Entry · 1.0850</text><text x="248" y="154" class="gd-t">Stop −1R · 1.0830</text>
    <text x="140" y="74" class="gd-t gd-c">+40 pips = +2R</text><text x="140" y="134" class="gd-t gd-c">−20 pips = −1R</text>
    <text x="40" y="186" class="gd-t">Risk $100 ÷ (20 pips × $10 a pip a lot) = 0.5 lots of EURUSD</text></svg>`;
}
// the four sessions over one FX day (5 pm to 5 pm New York), in your own time
function gdSessions() {
  const now = Date.now(), ny = FxLab.tzClock('America/New_York')(now), start = now - ((ny.min - 1020 + 1440) % 1440) * 6e4, w = 700, X = t => 60 + ((t - start) % 864e5 + 864e5) % 864e5 / 864e5 * (w - 70);
  const ss = fxSessions(now), cls = {Sydney: 's1', Tokyo: 's2', London: 's3', 'New York': 's4'}, hm2 = t => new Date(t).toLocaleTimeString([], {hour: 'numeric'});
  let s = `<svg class="gd-ch" viewBox="0 0 ${w} 150" role="img" aria-label="The four forex sessions in your time">`;
  ss.forEach((x, k) => { const a = X(x.from), len = (x.to - x.from) / 864e5 * (w - 70), y = 10 + k * 26;
    s += `<text x="0" y="${y + 13}" class="gd-t">${esc(x.name)}</text>`;
    const seg = (x0, ww) => `<rect x="${x0.toFixed(1)}" y="${y}" width="${ww.toFixed(1)}" height="18" rx="4" class="gd-ss ${cls[x.name]}"/>`;
    s += a + len <= w - 10 ? seg(a, len) : seg(a, w - 10 - a) + seg(60, a + len - (w - 10));
    s += `<text x="${(a + 4).toFixed(1)}" y="${y + 13}" class="gd-t gd-w">${hm2(x.from)}–${hm2(x.to)}</text>`; });
  for (let hr = 0; hr <= 24; hr += 3) { const x = 60 + hr / 24 * (w - 70); s += `<line x1="${x}" x2="${x}" y1="114" y2="120" class="gd-vl"/><text x="${x}" y="134" class="gd-t" text-anchor="middle">${hm2(start + hr * 36e5)}</text>`; }
  return s + `<text x="60" y="148" class="gd-t">Your time, starting at 5 pm New York (the FX day's start)</text></svg>`;
}

/* ============ SPX straddle desk ============ */
// #/straddle (pageStraddle): the user's 0DTE rules monitor (noon zone condor, ±20 iron fly), moved here from n8n. The server
// (server.js "SPX straddle desk", server/straddle.js) logs the snapshots, the early-entry ledger, the 12:30 mark and the 13:20
// score into data/straddle; this page reads GET /api/straddle every 30 s and draws it. It reports; it never trades.
const SDK = {res: null, date: null, busy: false};
const sdN = (v, d = 2) => v == null || v === '' || isNaN(+v) ? '—' : (+v).toFixed(d);
const sdUsd = v => v == null || v === '' || isNaN(+v) ? '—' : (+v < 0 ? '−$' : '+$') + Math.abs(Math.round(+v)).toLocaleString();
const sdCls = v => +v > 0 ? 'up' : +v < 0 ? 'dn' : '';
// a 12:30 market P&L, repriced when the mark was stale (the server's mark check), with the raw mark on hover
const sdMkt = (raw, adj, bad) => bad && adj != null ? `<span class="${sdCls(adj)}" title="Repriced: the 12:30 mark (${sdUsd(raw)}) was well below the fair cost implied by the 12:30 straddle, a stale quote">${sdUsd(adj)} ⚠</span>` : `<span class="${sdCls(raw)}">${sdUsd(raw)}</span>`;
const SD_SRC = {strikelab: 'StrikeLab (live)', monitor: 'n8n monitor (live, rebuilt)', n8n: 'n8n ledger (sandbox)'};
const sdMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
function pageStraddle(date) {
  document.title = 'SPX straddle desk — StrikeLab';
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) SDK.date = date;
  app.innerHTML = `<section class="wrap mk-page sd-page">
    <div class="mk-head"><div><h1 id="sdHead">SPX 0DTE straddle desk</h1><p class="muted">Rules monitor for the noon zone condor and the ±20 iron fly: where the rules stand, not a signal to trade. Live Tradier marks every 2 minutes from 6:30 to 13:00 PT, logged with the early-entry ledger for the backtest model.</p>
      <div class="sd-meta" id="sdMeta"></div></div><span class="muted mk-upd" id="sdClockNow"></span></div>
    <div class="sd-hero"><div><div class="sd-slab" id="sdSlab"></div><div class="sd-tickets" id="sdTickets"></div></div>
      <div class="mk-card"><div class="mk-h"><h2>Spot through the zone</h2><span class="muted">Shaded: the zone · dashed: the noon shorts</span></div><div id="sdDay"></div></div></div>
    <div class="mk-card"><div class="mk-h"><h2>Rule clock</h2><span class="muted">Pacific time</span></div><div class="sd-clock" id="sdClock"></div><p class="muted fx-note" id="sdShadow"></p></div>
    <div class="mk-row2"><div class="mk-card"><div class="mk-h"><h2>Straddle decay</h2><span class="muted">Today vs the backtest and the logged history</span></div><div id="sdDecay"></div></div>
      <div class="mk-card"><div class="mk-h"><h2>Open position (noon entry)</h2></div><div id="sdPos"></div></div></div>
    <div class="mk-card"><div class="mk-h"><h2>Forward ledger by entry time</h2><span class="muted" id="sdLedgerN"></span></div><div id="sdLedger"></div></div>
    <div class="mk-card"><div class="mk-h"><h2>Noon, both sources</h2><span class="muted">n8n's sandbox ledger vs the monitor's live quotes</span></div><div id="sdNoon"></div></div>
    <div class="mk-card"><div class="mk-h"><h2>History</h2><span class="muted">Everything logged, for the backtest model</span></div><div id="sdHist"></div></div>
  </section>`;
  const root = $('.sd-page'), seq = routeSeq;
  const load = async () => { try { SDK.res = await api('/api/straddle' + (SDK.date ? '?date=' + SDK.date : '')); } catch (e) { SDK.res = {error: e.message}; } if (seq === routeSeq) sdRender(); };
  root.addEventListener('change', e => { if (e.target.id === 'sdDate') { SDK.date = e.target.value; history.replaceState(null, '', '#/straddle/' + SDK.date); load(); } });
  root.addEventListener('click', async e => {
    const act = e.target.closest('[data-sd]')?.dataset.sd; if (!act) return;
    if (SDK.busy) return; SDK.busy = true; sdRender();
    if (act === 'n8n') { try { const r = await api('/api/straddle/n8n', {}); SDK.res = await api('/api/straddle' + (SDK.date ? '?date=' + SDK.date : '')); toast(`Synced from n8n: ${r.imported.snapshots} snapshots, ${r.imported.ledger} ledger rows`); } catch (err) { toast(err.message); } SDK.busy = false; if (seq === routeSeq) sdRender(); return; }
    try { SDK.res = await api('/api/straddle/run', {}); toast(SDK.res.snap?.valid ? `Snapshot ${SDK.res.snap.pt_time} PT: straddle ${sdN(SDK.res.snap.straddle)}` : `Snapshot taken, not valid: ${SDK.res.snap?.skip_reason || 'no chain'}`); }
    catch (err) { toast(err.message); }
    SDK.busy = false; if (seq === routeSeq) sdRender();
  });
  load();
  const tick = setInterval(() => { if (seq === routeSeq) sdClockRender(); }, 1000), poll = setInterval(() => { if (!document.hidden) load(); }, 30e3);
  const ro = new ResizeObserver(() => { if (seq === routeSeq && SDK.res) { sdDayRender(); sdDecayRender(); } }); ro.observe(root);
  return () => { clearInterval(tick); clearInterval(poll); ro.disconnect(); };
}
function sdRender() {
  const R = SDK.res; if (!R || !$('#sdMeta')) return;
  if (R.error) { $('#sdMeta').innerHTML = `<span class="pill-s dn">${esc(R.error)}</span>`; return; }
  const L = R.latest, live = L && R.date === R.today && L.ts && Date.now() - Date.parse(L.ts) < 5 * 60e3;
  $('#sdHead').textContent = L ? `Straddle ${sdN(L.straddle)} at ${L.pt_time} PT, zone ${sdN(L.zone_lo, 0)}–${sdN(L.zone_hi, 0)}${L.valid ? '' : ' (incomplete chain)'}` : 'SPX 0DTE straddle desk';
  $('#sdMeta').innerHTML = `<span class="pill-s ${live ? 'up' : ''}">${live ? 'Live' : L ? (R.date === R.today ? 'Waiting for the next snapshot' : 'Past session') : 'No snapshots yet'}</span>
    <span class="pill-s ${R.on ? '' : 'dn'}">${R.on ? 'Logging every 2 min, 6:30–13:00 PT' : 'Logging off'}</span>
    ${R.err ? `<span class="pill-s dn" title="${esc(R.err)}">Last error: ${esc(R.err.slice(0, 60))}</span>` : ''}
    <label class="muted">Day <select id="sdDate">${[...new Set([...R.dates, R.date])].sort().reverse().map(d => `<option${d === R.date ? ' selected' : ''}>${d}</option>`).join('')}</select></label>
    <button class="btn xs" data-sd="run"${SDK.busy ? ' disabled' : ''} title="Take a snapshot now (market data only), outside the 2-minute schedule">${SDK.busy ? 'Taking…' : 'Snapshot now'}</button>`;
  const B = R.backtest; let j = 0; if (L) B.t.forEach((t, k) => { if (t <= L.pt_time) j = k; });
  const kv = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  $('#sdSlab').innerHTML = `<div class="sd-lab">ATM straddle</div><div class="sd-big">${L ? sdN(L.straddle) : '—'}</div><div class="sd-sub">${L ? `${L.pt_time} PT · backtest median at ${B.t[j]}: ${B.med[j]}` : 'First snapshot at 6:30 PT on the next session'}</div>
    <dl class="sd-kv">${kv('Spot (parity)', L ? sdN(L.spot) : '—')}${kv('SPX print', L ? sdN(L.spx_quote) : '—')}${kv('Zone', L ? `${sdN(L.zone_lo, 1)} – ${sdN(L.zone_hi, 1)}` : '—')}</dl>`;
  $('#sdTickets').innerHTML = `<div class="sd-tk"><b>Zone condor</b><div class="sd-legs">${L?.short_put ? `${L.long_put}/${L.short_put} · ${L.short_call}/${L.long_call}` : '—'}</div><div class="muted">${L?.condor_credit != null ? `Credit ${sdN(L.condor_credit)} · max risk ${sdUsd((10 - L.condor_credit) * 100).slice(1)}` : ''}</div></div>
    <div class="sd-tk"><b>Iron fly ±20</b><div class="sd-legs">${L?.fly_center ? `${L.fly_long_put}/${L.fly_center}/${L.fly_long_call}` : '—'}</div><div class="muted">${L?.fly_credit != null ? `Credit ${sdN(L.fly_credit)} · max risk ${sdUsd(L.fly_max_risk).slice(1)}` : ''}</div></div>`;
  sdDayRender(); sdDecayRender(); sdPosRender(); sdLedgerRender(); sdNoonRender(); sdHistRender(); sdClockRender();
}
const sdW = id => Math.max(300, Math.round($(id)?.clientWidth || 600));
function sdDayRender() {
  const R = SDK.res, el = $('#sdDay'); if (!el || !R?.snaps) return;
  const pts = R.snaps.filter(r => r.spot != null), W = sdW('#sdDay'), H = 280, noon = R.noonSnap;
  if (pts.length < 2) { el.innerHTML = `<p class="muted sd-empty">${pts.length ? 'One snapshot so far.' : 'No snapshots for this day yet; the first lands at 6:30 PT.'}</p>`; return; }
  const pad = {l: 52, r: 14, t: 12, b: 26}, x0 = 390, x1 = 780;
  let lo = Infinity, hi = -Infinity; for (const r of pts) { lo = Math.min(lo, r.zone_lo ?? r.spot, r.spot); hi = Math.max(hi, r.zone_hi ?? r.spot, r.spot); }
  if (noon) { lo = Math.min(lo, noon.short_put - 5); hi = Math.max(hi, noon.short_call + 5); }
  const X = t => pad.l + (sdMin(t) - x0) / (x1 - x0) * (W - pad.l - pad.r), Y = v => pad.t + (hi - v) / (hi - lo || 1) * (H - pad.t - pad.b);
  const band = pts.filter(r => r.zone_lo != null), poly = band.map(r => `${X(r.pt_time).toFixed(1)},${Y(r.zone_hi).toFixed(1)}`).concat([...band].reverse().map(r => `${X(r.pt_time).toFixed(1)},${Y(r.zone_lo).toFixed(1)}`)).join(' ');
  let g = '';
  for (let k = 0; k < 5; k++) { const v = lo + (hi - lo) * k / 4; g += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v)}" y2="${Y(v)}" class="sd-grid"/><text x="${pad.l - 6}" y="${Y(v) + 4}" text-anchor="end" class="sd-t">${v.toFixed(0)}</text>`; }
  for (const t of W < 520 ? ['07:00', '10:00', '13:00'] : ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00']) g += `<text x="${X(t)}" y="${H - 6}" text-anchor="middle" class="sd-t">${t}</text>`;
  for (const t of ['10:00', '12:00', '12:30']) g += `<line x1="${X(t)}" x2="${X(t)}" y1="${pad.t}" y2="${H - pad.b}" class="sd-vl${t === '12:00' ? ' on' : ''}"/>`;
  if (noon) for (const k of [noon.short_put, noon.short_call]) g += `<line x1="${X(noon.pt_time)}" x2="${W - pad.r}" y1="${Y(k)}" y2="${Y(k)}" class="sd-rail"/><text x="${W - pad.r - 2}" y="${Y(k) - 4}" text-anchor="end" class="sd-t dn">${k}</text>`;
  const last = pts.at(-1), line = pts.map((r, i) => `${i ? 'L' : 'M'}${X(r.pt_time).toFixed(1)},${Y(r.spot).toFixed(1)}`).join('');
  el.innerHTML = `<svg class="sd-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Spot and the zone through the day">${g}<polygon points="${poly}" class="sd-zone"/><path d="${line}" class="sd-spot"/><circle cx="${X(last.pt_time)}" cy="${Y(last.spot)}" r="4.5" class="sd-dot"/></svg>`;
}
function sdDecayRender() {
  const R = SDK.res, el = $('#sdDecay'); if (!el || !R?.snaps) return;
  const W = sdW('#sdDecay'), H = 260, pad = {l: 40, r: 14, t: 12, b: 26}, x0 = 390, x1 = 780, B = R.backtest, F = R.decay.filter(x => x.med != null);
  const pts = R.snaps.filter(r => r.straddle != null), hi = Math.max(32, ...pts.map(r => r.straddle), ...F.map(x => x.mean)) * 1.05;
  const X = t => pad.l + (sdMin(t) - x0) / (x1 - x0) * (W - pad.l - pad.r), Y = v => pad.t + (hi - v) / hi * (H - pad.t - pad.b);
  let g = '';
  for (const v of [0, 10, 20, 30, 40].filter(v => v < hi)) g += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v)}" y2="${Y(v)}" class="sd-grid"/><text x="${pad.l - 6}" y="${Y(v) + 4}" text-anchor="end" class="sd-t">${v}</text>`;
  for (const t of W < 520 ? ['07:00', '10:00', '12:00'] : B.t) g += `<text x="${X(t)}" y="${H - 6}" text-anchor="middle" class="sd-t">${t}</text>`;
  g += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(17)}" y2="${Y(17)}" class="sd-rail"/><text x="${W - pad.r}" y="${Y(17) - 4}" text-anchor="end" class="sd-t dn">17 (10:00 shadow line)</text>`;
  g += `<path d="${B.t.map((t, i) => `${i ? 'L' : 'M'}${X(t)},${Y(B.med[i])}`).join('')}" class="sd-bt"/>`;
  B.t.forEach((t, i) => { g += `<circle cx="${X(t)}" cy="${Y(B.med[i])}" r="4" class="sd-btd"/><circle cx="${X(t)}" cy="${Y(B.mean[i])}" r="4" class="sd-btm"/>`; });
  if (F.length > 1) g += `<path d="${F.map((x, i) => `${i ? 'L' : 'M'}${X(x.t)},${Y(x.med)}`).join('')}" class="sd-fw"/>`;
  F.forEach(x => { g += `<rect x="${X(x.t) - 4}" y="${Y(x.med) - 4}" width="8" height="8" class="sd-fwd"><title>Logged history: median ${x.med}, mean ${x.mean} over ${x.n} days</title></rect>`; });
  if (pts.length > 1) g += `<path d="${pts.map((r, i) => `${i ? 'L' : 'M'}${X(r.pt_time).toFixed(1)},${Y(r.straddle).toFixed(1)}`).join('')}" class="sd-today"/>`;
  const nF = Math.max(0, ...R.decay.map(x => x.n));
  el.innerHTML = `<svg class="sd-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Straddle decay">${g}</svg>
    <div class="gd-leg"><span><i style="background:var(--cta)"></i>Today</span><span><i style="background:var(--muted)"></i>Backtest median (dots) and mean (rings), ${B.days} days to ${B.to}</span><span><i style="background:var(--accent)"></i>Logged history median (squares), ${nF} day${nF === 1 ? '' : 's'}</span></div>`;
}
function sdPosRender() {
  const R = SDK.res, el = $('#sdPos'); if (!el || !R) return;
  const n0 = R.noonSnap, L = R.latest;
  if (!n0) { el.innerHTML = `<p class="muted sd-empty">No noon entry yet for ${esc(R.date)}. The first valid snapshot at or after 12:00 PT becomes the reference position; every later snapshot marks it at live mids.</p>`; return; }
  const S0 = n0.spot, sp = n0.short_put, sc = n0.short_call, cur = L.spot, putL = S0 - 0.8 * (S0 - sp), callL = S0 + 0.8 * (sc - S0), lo = sp - 8, hi = sc + 8, P = v => clamp((v - lo) / (hi - lo) * 100, 0, 100);
  const br = L.pos_breach || 'OK', brTxt = {OK: 'Inside the 80% lines', PUT_80: 'Past the put-side 80% line', CALL_80: 'Past the call-side 80% line', PUT_SHORT_BREACHED: 'Short put breached', CALL_SHORT_BREACHED: 'Short call breached'}[br] || br;
  el.innerHTML = `<p class="muted" style="margin:0 0 8px">Entered ${esc(n0.pt_time)} PT at spot ${sdN(S0)}. ${L.pt_time >= '12:30' ? 'Past the 12:30 exit: the rule says flat; the marks below are hold-to-settle.' : 'Exit rule: buy back at 12:30 PT.'}</p>
    <div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Structure</th><th>Strikes</th><th>Credit</th><th>Buyback now</th><th>P&amp;L (1 lot)</th></tr></thead><tbody>
      <tr><td>Zone condor</td><td>${n0.long_put}/${sp} · ${sc}/${n0.long_call}</td><td>${sdN(n0.condor_credit)}</td><td>${sdN(L.pos_condor_cost)}</td><td class="${sdCls(L.pos_condor_pnl)}">${sdUsd(L.pos_condor_pnl)}</td></tr>
      <tr><td>Iron fly ±20</td><td>${n0.fly_long_put}/${n0.fly_center}/${n0.fly_long_call}</td><td>${sdN(n0.fly_credit)}</td><td>${sdN(L.pos_fly_cost)}</td><td class="${sdCls(L.pos_fly_pnl)}">${sdUsd(L.pos_fly_pnl)}</td></tr></tbody></table></div>
    <p style="margin:12px 0 0"><span class="pill-s ${br === 'OK' ? 'up' : 'dn'}">${esc(brTxt)}</span> Spot ${sdN(cur)} · ${sdN(L.pos_dist_put, 1)} pts above the short put · ${sdN(L.pos_dist_call, 1)} pts below the short call</p>
    <div class="sd-rail-b" aria-label="Spot between the condor shorts"><i style="left:${P(sp)}%"></i><i style="left:${P(sc)}%"></i><i class="l80" style="left:${P(putL)}%"></i><i class="l80" style="left:${P(callL)}%"></i><span class="dot" style="left:${P(cur)}%"></span>
      <em style="left:${P(sp)}%">${sp}P</em><em style="left:${P(sc)}%">${sc}C</em></div><p class="muted fx-note" style="margin-top:26px">Thin red lines: 80% of the way from the entry spot to each short.</p>`;
}
function sdLedgerRender() {
  const R = SDK.res, el = $('#sdLedger'); if (!el || !R) return;
  const tm = k => k.slice(0, 2) + ':' + k.slice(2), rows = R.stats;
  $('#sdLedgerN').textContent = `${R.counts.scored} scored entries over ${new Set(R.stats.flatMap(o => o.days.map(d => d.d))).size} days`;
  const head = '<thead><tr><th>Entry PT</th><th>Logged</th><th>Scored</th><th>Condor 12:30 intrinsic</th><th>Condor 12:30 market</th><th>Win % (market)</th><th>Condor settle</th><th>Fly 12:30 market</th><th>Fly settle</th><th>Per day (market)</th></tr></thead>';
  const spark = o => { const v = o.days.map(d => d.mkt).filter(x => x != null); if (!v.length) return ''; let eq = 0; const c = v.map(x => (eq += x)); return fxbCurve(c.map(x => x / 100), 90, 22); };
  el.innerHTML = rows.length ? `<div class="fx-tw"><table class="fx-tbl">${head}<tbody>${rows.map(o => `<tr><td>${tm(o.entry_time)}${o.entry_time === '1200' ? ' <span class="pill-s y">rule</span>' : ''}</td><td>${o.logged}</td><td>${o.scored}</td>
      <td class="${sdCls(o.pnl_1230)}">${sdUsd(o.pnl_1230)}</td><td class="${sdCls(o.pnl_1230_mkt)}"><b>${o.n_mkt ? sdUsd(o.pnl_1230_mkt) : '—'}</b></td><td>${o.n_mkt ? Math.round(o.wins_mkt / o.n_mkt * 100) + '%' : '—'}</td>
      <td class="${sdCls(o.pnl_settle)}">${o.scored ? sdUsd(o.pnl_settle) : '—'}</td><td class="${sdCls(o.fly_pnl_1230_mkt)}">${o.n_fly ? sdUsd(o.fly_pnl_1230_mkt) : '—'}</td><td class="${sdCls(o.fly_pnl_settle)}">${o.n_fly ? sdUsd(o.fly_pnl_settle) : '—'}</td><td>${spark(o)}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted fx-note">1 lot, in dollars. The 12:30 intrinsic column flatters every entry (it ignores time value left at 12:30); the market column is the honest exit: the buyback at mids. One row per day and entry time: StrikeLab's own (live quotes), else the noon entry rebuilt from the n8n monitor's live snapshots, else the n8n ledger (delayed sandbox quotes). ${R.counts.live} of ${R.counts.scored} scored entries are from live quotes. ${R.counts.repriced ? `<b>${R.counts.repriced} stale 12:30 mark${R.counts.repriced > 1 ? 's were' : ' was'} repriced</b> at the fair cost implied by the 12:30 straddle (marked ⚠ in the day table; the totals use the repriced values).` : 'No 12:30 marks needed repricing.'}</p>`
    : '<p class="muted sd-empty">No ledger rows yet. Entries log at 7:00, 7:30, 8:30, 10:00 and 12:00 PT; the mark runs at 12:30 and the score at 13:20.</p>';
  const today = R.ledger;
  if (today.length) el.innerHTML += `<h3 class="fx-th">${esc(R.date)}</h3><div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Entry</th><th>Source</th><th>Spot</th><th>Straddle</th><th>Condor</th><th>Credit</th><th>Fly</th><th>12:30 market</th><th>Settle</th><th>Fly 12:30</th><th>Fly settle</th></tr></thead><tbody>
    ${today.map(r => `<tr><td>${tm(r.entry_time)}</td><td class="muted">${SD_SRC[r.src] || esc(r.src)}${r.derived ? ` <small title="Entry ${esc(r.entry_pt || '')} PT and its 12:30 buyback (${esc(r.mark_pt || '')} PT) from the monitor's live snapshots; settle from SPX's close">ⓘ</small>` : ''}</td><td>${sdN(r.spot)}</td><td>${sdN(r.straddle)}</td><td>${r.valid ? `${r.long_put}/${r.short_put} · ${r.short_call}/${r.long_call}` : `<span class="dn">${esc(r.skip_reason || 'invalid')}</span>`}</td><td>${sdN(r.credit)}</td>
      <td>${r.fly_center ? `${r.fly_center} @ ${sdN(r.fly_credit)}` : '—'}</td><td>${sdMkt(r.pnl_1230_mkt, r.pnl_1230_adj, r.mark_suspect)}</td><td class="${sdCls(r.pnl_settle)}">${sdUsd(r.pnl_settle)}</td><td>${sdMkt(r.fly_pnl_1230_mkt, r.fly_pnl_1230_adj, r.fly_mark_suspect)}</td><td class="${sdCls(r.fly_pnl_settle)}">${sdUsd(r.fly_pnl_settle)}</td></tr>`).join('')}</tbody></table></div>`;
}
// Noon, both ways: the n8n ledger priced its 12:00 entry off delayed sandbox quotes; the monitor priced and marked its own
// noon entry off live quotes. The desk counts the live one.
function sdNoonRender() {
  const R = SDK.res, el = $('#sdNoon'); if (!el || !R) return;
  const N = R.noon || []; if (!N.length) { el.innerHTML = '<p class="muted sd-empty">No noon entries yet.</p>'; return; }
  const cell = x => x ? `<td>${x.short_put}/${x.short_call} @ ${sdN(x.credit)}</td><td>${sdMkt(x.pnl_1230_mkt, x.pnl_1230_adj, x.mark_suspect)}</td><td>${sdMkt(x.fly_pnl_1230_mkt, x.fly_pnl_1230_adj, x.fly_mark_suspect)}</td>` : '<td class="muted">—</td><td></td><td></td>';
  const sum = k => N.reduce((s, x) => { const v = x[k] && (x[k].pnl_1230_adj ?? x[k].pnl_1230_mkt); return v == null ? s : {n: s.n + 1, t: s.t + v, w: s.w + (v > 0)}; }, {n: 0, t: 0, w: 0});
  const S = sum('sandbox'), L = sum('live');
  el.innerHTML = `<div class="fx-tw"><table class="fx-tbl"><thead><tr><th>Day</th><th>Sandbox condor</th><th>12:30 market</th><th>Fly 12:30</th><th>Live condor</th><th>12:30 market</th><th>Fly 12:30</th><th>Counted</th></tr></thead><tbody>
    ${N.map(x => `<tr><td>${x.date}</td>${cell(x.sandbox)}${cell(x.live)}<td class="muted">${SD_SRC[x.used] || '—'}</td></tr>`).join('')}
    <tr><th>Total</th><td></td><td><b class="${sdCls(S.t)}">${S.n ? sdUsd(S.t) : '—'}</b> <small class="muted">${S.w}/${S.n} wins</small></td><td></td><td></td><td><b class="${sdCls(L.t)}">${L.n ? sdUsd(L.t) : '—'}</b> <small class="muted">${L.w}/${L.n} wins</small></td><td></td><td></td></tr></tbody></table></div>
    <p class="muted fx-note">Both are the 12:00 PT zone condor and iron fly, exited at 12:30 PT. The n8n ledger priced its entry at 12:00 from Tradier's sandbox, whose quotes run behind; the monitor priced its own noon entry from live quotes and marked it at live mids every 2 minutes, so its 12:30 snapshot is the live exit. They often chose different strikes because of that lag. The desk counts the live one (and StrikeLab's own from 2026-12-08 on).</p>`;
}
function sdHistRender() {
  const R = SDK.res, el = $('#sdHist'); if (!el || !R) return;
  const c = R.counts, x = (kind, fmt, label) => `<a class="btn xs" href="/api/straddle/export?kind=${kind}&format=${fmt}" download>${label}</a>`;
  el.innerHTML = `<div class="fx-stats"><div><span>Days logged</span><b>${c.days}</b></div><div><span>Snapshots</span><b>${c.snaps.toLocaleString()}</b></div><div><span>Ledger entries</span><b>${c.ledger}</b></div><div><span>Scored</span><b>${c.scored}</b></div>
    <div><span>First day</span><b>${R.dates[0] || '—'}</b></div><div><span>Last snapshot</span><b>${R.latest?.ts ? new Date(R.latest.ts).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : R.latest ? ` ${R.latest.pt_time} PT` : '—'}</b></div></div>
    <div class="fx-tk-foot">${R.n8n?.on ? `<button class="btn xs" data-sd="n8n"${SDK.busy ? ' disabled' : ''} title="Import the n8n dashboard webhook's recent snapshots and ledger rows now (it also runs at 13:35 PT)">Sync from n8n</button>` : ''}${x('ledger', 'csv', 'Ledger CSV')}${x('ledger', 'json', 'Ledger JSON')}${x('snapshots', 'csv', 'Snapshots CSV')}${x('snapshots', 'json', 'Snapshots JSON')}</div>
    <p class="muted fx-note">Every snapshot and ledger row is kept in <code>data/straddle/YYYY-MM-DD.json</code> (one file a day, with its source: StrikeLab's live quotes or the n8n import). ${R.n8n?.on ? `n8n syncs each afternoon at 13:35 PT${R.n8n.at ? `; last ${new Date(R.n8n.at).toLocaleString()}` : ''}${R.n8n.err ? ` (<span class="dn">${esc(R.n8n.err)}</span>)` : ''}.` : 'Set <code>STRADDLE_N8N_URL</code> in .env to keep importing the n8n workflow\'s rows while it runs.'} The exports hold all of it, for re-running the backtest model on the forward data; the decay chart's history squares and the ledger table above already update from it as days are added.</p>`;
}
function sdClockRender() {
  const el = $('#sdClock'); if (!el) return;
  const f = new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'}).formatToParts(new Date());
  const g = k => f.find(p => p.type === k).value, h = +g('hour') % 24, now = h * 60 + +g('minute') + +g('second') / 60, wk = !['Sat', 'Sun'].includes(g('weekday'));
  const fmt = m => { if (m <= 0) return 'done'; const hh = Math.floor(m / 60), mm = Math.floor(m % 60), ss = Math.floor((m * 60) % 60); return (hh ? hh + 'h ' : '') + String(mm).padStart(hh ? 2 : 1, '0') + 'm ' + String(ss).padStart(2, '0') + 's'; };
  const ev = [['No-sell window ends', '10:00'], ['Entry (rule)', '12:00'], ['Exit at buyback', '12:30']], next = wk ? ev.findIndex(e => sdMin(e[1]) > now) : -1;
  el.innerHTML = ev.map((e, i) => `<div class="sd-cbox${i === next ? ' now' : ''}"><span>${e[0]} · ${e[1]} PT</span><b>${wk && now < 780 ? fmt(sdMin(e[1]) - now) : 'next session'}</b></div>`).join('');
  $('#sdClockNow').textContent = `PT now ${String(h).padStart(2, '0')}:${g('minute')}`;
  const t = SDK.res?.ten, sh = $('#sdShadow');
  if (sh) sh.innerHTML = t ? `<span class="pill-s ${t.straddle < 17 ? 'y' : ''}">10:00 shadow ${t.straddle < 17 ? 'ON' : 'off'}</span> The straddle at ${esc(t.pt_time)} was ${sdN(t.straddle)} (${t.straddle < 17 ? 'below' : 'not below'} 17). Shadow only: it tied noon in-sample (n=13); log it, don't trade it.`
    : '<span class="pill-s">10:00 shadow pending</span> Set from the first snapshot at or after 10:00 PT when the straddle is under 17.';
}

/* ============ mega menu ============ */
function megaHTML() {
  const cols = LEVELS.map(lv => {
    const groups = [...new Set(DEFS.filter(d => d.level === lv).map(d => d.group))];
    return `<div><h3>${lv}</h3>${groups.map(g => `<h5>${g}</h5>${DEFS.filter(d => d.level === lv && d.group === g).map(d => `<a href="#/build/${d.slug}" data-prev="${d.slug}">${d.name}</a>`).join('')}`).join('')}
    ${lv === 'Expert' ? '<a class="scratch" href="#/build/custom">+ Start from scratch</a>' : ''}</div>`;
  }).join('');
  return `<div class="wrap mega-inner">${cols}<div class="mega-preview" id="megaPrev"></div></div>`;
}
function megaPreview(slug) {
  const d = BY_SLUG[slug], el = $('#megaPrev'); if (!d || !el) return;
  $$('#mega a.hl').forEach(a => a.classList.remove('hl'));
  const a = $(`#mega a[data-prev="${slug}"]`); if (a) a.classList.add('hl');
  el.innerHTML = `<h4>${esc(d.name)}</h4>${tagsHTML(d)}${refSVG(d, 300, 130)}<p>${esc(d.desc)}</p><ul class="leg-list">${refInfo(d).steps.map(s => `<li>${s}</li>`).join('')}</ul>`;
}
$('#mega').innerHTML = megaHTML();
megaPreview('long-call');

/* ============ daily tips ============ */
// One tip a day per page, rotating by date; closing it hides that page's tip until tomorrow. [lead, body, optional link]
const TIPS = {
  markets: [
    ['Click an index to chart it.', 'Every row on the Markets page opens its chart; Options opens the same symbol in the builder.'],
    ['Read the VIX term structure.', 'When the 9-day VIX9D sits above the 30-day VIX, near-term fear is running hot. Short-dated option premium is rich then, and spreads can be cheaper than single options.'],
    ['Some markets are ETFs here.', 'Tradier has no futures, currency, crypto or bond prices, so gold, oil, the dollar, bitcoin and Treasuries are shown through ETFs that track them roughly.']
  ],
  home: [
    ['Start from an outlook.', 'Open the Build menu and pick a strategy by what you expect the stock to do: up, down, sideways, or a big move either way.', ['Browse the strategy library', '#/strategies']],
    ['Connect Tradier for real chains.', 'With a Tradier token in .env, the builder prices legs from live bid/ask quotes and implied volatility instead of a simulation. The pill at the top says which you have.'],
    ['Everything runs on your machine.', 'StrikeLab is a local server. Your Tradier tokens stay in .env and are only ever sent to Tradier.'],
    ['Save a trade to track it.', 'Save Trade locks each leg at its current price. Reopen it from Saved to see the return since then, or copy its link to share it.']
  ],
  build: [
    ['Shift-drag to slide a whole spread.', 'Hold Shift while you drag any strike chip and every open leg moves with it, keeping its spacing. Handy for trying the same spread a few strikes higher or lower.'],
    ['Right-click the ruler to add a leg.', 'Right-click anywhere on the strike ruler to buy or sell a call or put at that strike, priced from the chain.'],
    ['Click a leg for its quote and greeks.', 'The leg menu shows bid, ask, volume, open interest and IV, and lets you close, exclude or change the expiration of just that leg.'],
    ['Mind the bid/ask spread.', 'A ⚠ on a chip means the spread is 10% of the mid or wider. Wide markets cost you on the way in and again on the way out, so use limit orders near the mid.'],
    ['Time decay speeds up near expiration.', 'An option loses time value slowly at first and fastest in its final weeks. Drag the date slider under the payoff chart to watch the dashed curve sink toward the expiration line.'],
    ['Chance of profit is not a forecast.', 'It comes from implied volatility, which is the market’s price for uncertainty rather than a prediction. Treat it as a rough guide, not odds you can bank on.'],
    ['You can be right and still lose.', 'Vega shows roughly what the position gains or loses per point of implied volatility. Long options often drop after earnings as IV falls, even when the stock moves your way.'],
    ['Type the price you actually paid.', 'Set a leg’s price in its menu or the Positions panel and it keeps that cost basis instead of re-marking to the mid.'],
    ['Breakeven today is not breakeven at expiration.', 'Before expiration the options still hold time value, so the heatmap’s earlier columns can show a profit where the expiration line doesn’t, or the reverse.']
  ],
  flow: [
    ['Narrow it down by expiration.', 'Use the Expiration slider or its buttons to separate same-day speculation from positions with weeks to run. A big print means something different at 0 days than at 30.', ['How to read flow', '#/flow/guide']],
    ['0DTE size is often noise.', 'Same-day options are opened and closed within hours and used as hedges. A large 0DTE print says less about the coming week than the same premium a month out.'],
    ['Opening means it really opened.', 'The Opening tag marks a print with more contracts than the open interest, so at least part of it can’t be closing an existing position. Opening only in the filters keeps just those.'],
    ['A ? means it might be a close.', 'Bullish? and Bearish? mark sales at the bid that aren’t tagged Opening. After a big move, those are often traders taking profits, not new bets. Hover a sentiment to see why it reads that way.'],
    ['Ask side is a hint, not proof.', 'A print is tagged Ask when it filled in the top quarter of the spread. That usually means a buyer, but in a fast market a seller can hit a high bid too.'],
    ['A sweep signals urgency.', 'Fills on several exchanges within a second suggest someone wanted the whole size now rather than waiting for a better price.'],
    ['One print can be half a trade.', 'A large put may be the hedge on a stock position or one leg of a spread. Flow shows trades, not intentions.', ['How to read flow', '#/flow/guide']],
    ['Click a symbol to model it.', 'Opening a print in the builder shows what the move has to be, and by when, for that bet to pay.'],
    ['Try the quick filters.', 'Short-dated bets, Likely opening and Big money each combine side, size, premium and days to expiration. Click one again to clear it.']
  ],
  account: [
    ['Pick any date range for your P&L.', 'Use the presets or the From and To boxes in Profit & loss. The chart switches between days, weeks and months to fit the range.'],
    ['Click a symbol to see only its trades.', 'The By symbol table narrows the cards, the chart and the closed positions to one underlying. Click it again to see everything.'],
    ['Profit factor beats win rate.', 'It’s total dollars won divided by total lost. A high win rate with a profit factor under 1 means the losses are bigger than the wins.'],
    ['Export your closed positions.', 'Export CSV saves the rows on screen for a spreadsheet or your records.'],
    ['Open a position in the builder.', 'Open in Builder loads every leg on that underlying at your real cost basis, so you can see its payoff and greeks.'],
    ['Reprice instead of cancel and replace.', 'Change price on an open limit order modifies it in place at Tradier.']
  ],
  chart: [
    ['Scroll to zoom, drag to pan.', 'Drag the price axis up or down to stretch it, and double-click it to fit the candles again. The » button jumps back to the latest bar.'],
    ['Mark a level with a line.', 'Use the horizontal or trend line tool. Drag a line to move it; right-click it, or click it and press Delete, to remove it. Lines are kept per symbol in this browser.'],
    ['Indexes have no volume.', 'On SPX and other indexes the VWAP line becomes a time-weighted average for the session, and the volume pane stays empty.'],
    ['Read the trend chips.', '5m and 15m show ▲ when price is above the 9 EMA and the 9 is above the 21, ▼ for the reverse, and – when they disagree.'],
    ['Chart an option contract.', 'Type an OCC symbol, like SPXW261120C06900000, in the symbol box to chart that contract.'],
    ['Pick the range, then zoom.', 'The buttons under the chart (1D to All) choose a timeframe that fits the range. Intraday bars only go back a few weeks.']
  ],
  optimize: [
    ['Outlooks follow the market\'s own expected move.', 'Bullish is half of one expected move up by the expiration you pick, Very bullish a full one, using the at-the-money option\'s implied volatility. Each button shows its price before you click.'],
    ['Higher return usually means lower odds.', 'Slide toward Max return for cheap options that need a big move, toward Max chance for trades that win across more prices. The middle weighs both.'],
    ['Max risk sizes every idea.', 'Each idea is scaled to as many units as fit your max risk, and ideas that cost more are left out, so results compare dollar for dollar.'],
    ['Ranked at the price you\'d pay.', 'With Tradier connected, ideas are priced buying at the ask and selling at the bid, so wide markets can\'t make a trade look better than it is. The builder marks at the mid, so it can show a little more.']
  ],
  strategies: [
    ['Filter by outlook.', 'Bullish, bearish, neutral and volatility strategies each have a different payoff shape. Start with what you expect the stock to do.'],
    ['Know where your risk ends.', 'Spreads cap both profit and loss. A naked short option doesn’t, which is why undefined-risk strategies need more care and more margin.'],
    ['Debit or credit, same shape.', 'A bull call spread and a bull put spread on the same strikes have nearly the same payoff. One costs money up front, the other pays you and ties up margin.'],
    ['Every card opens in the builder.', 'Click a strategy to load it on a real chain and adjust the strikes and expirations from there.']
  ]
};
const TIP_KEY = 'strikelab.tips';
const TIPST = (() => { try { return JSON.parse(lsGet(TIP_KEY) || '{}') || {}; } catch { return {}; } })(); // {off, seen: {page: date}}
const tipSave = () => lsSet(TIP_KEY, JSON.stringify(TIPST));
const TIP = {page: null, i: 0, t: 0};
// On each page change: forget the last page's tip and, unless tips are off or today's was closed, show this page's shortly.
function maybeTip(page, auto) {
  clearTimeout(TIP.t); hideTip();
  TIP.page = page;
  if (auto && !TIPST.off && TIPST.seen?.[page] !== ymd(new Date())) TIP.t = setTimeout(() => { if (TIP.page === page) showTip(page); }, 1500);
}
function showTip(page, i) {
  const list = TIPS[page]; if (!list) return;
  const day = Math.floor((Date.now() - new Date().getTimezoneOffset() * 6e4) / DAY); // today's tip, by local date
  TIP.page = page; TIP.i = ((i ?? day) % list.length + list.length) % list.length;
  const [lead, body, link] = list[TIP.i];
  let el = $('#dailyTip');
  if (!el) { el = document.createElement('aside'); el.id = 'dailyTip'; el.className = 'dtip'; el.setAttribute('aria-label', 'Daily tip'); document.body.append(el); }
  el.innerHTML = `<div class="dtip-h"><span class="dtip-i">${ICON.bulb}</span><b>Daily tip</b><small>${TIP.i + 1} of ${list.length}</small><button class="x" data-act="tip-close" aria-label="Close tip">&times;</button></div>
    <p><b>${esc(lead)}</b> ${esc(body)}</p>${link ? `<a class="dtip-a" href="${link[1]}" data-act="tip-close">${esc(link[0])} &rsaquo;</a>` : ''}
    <div class="dtip-f"><label class="chk"><input type="checkbox" id="tipOn"${TIPST.off ? '' : ' checked'}> Show daily tips</label><button class="btn xs" data-act="tip-next">Next tip &rsaquo;</button></div>`;
  el.hidden = false;
}
function hideTip(seen) {
  const el = $('#dailyTip'); if (!el || el.hidden) return;
  el.hidden = true;
  if (seen && TIP.page) { (TIPST.seen ||= {})[TIP.page] = ymd(new Date()); tipSave(); }
}

/* ============ demo feedback ============ */
// Only on the published demo: the form fills in a new GitHub issue on the demo repo and opens it in a new tab.
const FEEDBACK_REPO = 'ejsellers/strikelab-demo';
const FB_KINDS = [['bug', 'Bug', 'Something broke'], ['confusing', 'Confusing', 'Something was confusing'], ['idea', 'Idea', 'Idea or request'], ['like', 'Liked it', 'Something I liked']];
const FB = {kind: 'bug', what: '', expected: ''};
function openFeedback() {
  closeMenus();
  renderFeedback();
  $('#feedback').classList.add('open');
  $('#fbWhat').focus();
}
function closeFeedback() { $('#feedback').classList.remove('open'); }
function renderFeedback(err) {
  const k = FB_KINDS.find(x => x[0] === FB.kind);
  $('#fbBody').innerHTML = `<div class="seg" id="fbKind">${FB_KINDS.map(([id, label]) => `<button data-fbkind="${id}"${id === FB.kind ? ' class="on"' : ''}>${label}</button>`).join('')}</div>
    <label>${FB.kind === 'bug' ? 'What happened? What were you trying to do?' : FB.kind === 'confusing' ? 'What was confusing?' : FB.kind === 'idea' ? 'What would you like to see?' : 'What worked well for you?'}
      <textarea id="fbWhat" maxlength="2500" rows="4">${esc(FB.what)}</textarea></label>
    ${FB.kind === 'bug' || FB.kind === 'confusing' ? `<label>What did you expect instead? <span class="muted" style="font-weight:500">(optional)</span><textarea id="fbExpected" maxlength="1500" rows="3">${esc(FB.expected)}</textarea></label>` : ''}
    ${err ? `<p class="fb-err">${err}</p>` : ''}
    <p class="fb-note">${esc(k[2])} on <b>${esc(location.hash || '#/')}</b>. This opens GitHub in a new tab with your note filled in; you'll need a GitHub account to submit it. Issues there are public, so leave out personal or account details.</p>`;
}
function fbKeep() { FB.what = $('#fbWhat')?.value ?? FB.what; FB.expected = $('#fbExpected')?.value ?? FB.expected; }
function sendFeedback() {
  fbKeep();
  const what = FB.what.trim(), expected = FB.kind === 'bug' || FB.kind === 'confusing' ? FB.expected.trim() : '';
  if (!what) { renderFeedback('Write a sentence or two first.'); return $('#fbWhat').focus(); }
  const label = FB_KINDS.find(x => x[0] === FB.kind)[1], first = what.split('\n')[0];
  const title = `[${label}] ${first.length > 70 ? first.slice(0, 67) + '…' : first}`;
  const body = [`**Type:** ${label}`, `**Page:** \`${location.hash || '#/'}\``, `**Browser:** ${navigator.userAgent} · window ${innerWidth}×${innerHeight}`,
    '', '### ' + (FB.kind === 'bug' ? 'What happened' : 'Feedback'), what, ...(expected ? ['', '### What I expected', expected] : [])].join('\n');
  window.open(`https://github.com/${FEEDBACK_REPO}/issues/new?` + new URLSearchParams({title, body}), '_blank', 'noopener');
  FB.what = FB.expected = '';
  closeFeedback();
  toast('Opened GitHub in a new tab. Submit the issue there.');
}

/* ============ routing & events ============ */
const app = $('#app');
let cleanup = null;
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
// The theme menu in the header; a change repaints the canvases, since they read the tokens only when they draw.
function thMenu() {
  const el = $('#themeMenu'); if (!el) return;
  el.innerHTML = THEMES.map(([k, n, sw]) => `<button type="button" data-act="theme" data-v="${k}" role="menuitemradio" aria-checked="${k === TH.name}"><i style="background:${sw}"></i>${n}${k === TH.name ? '<b>&#10003;</b>' : ''}</button>`).join('');
}
function thSet(k) {
  if (!THEMES.some(t => t[0] === k)) return;
  TH.name = k; lsSet('strikelab.theme', k);
  if (k === 'navy') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = k;
  thRead(); thMenu();
  if ($('#chCv')) { chRedrawAll(); if (TEST.html) { TEST.html = ''; chTestRender(); } }
}
function closeMenus(except) {
  $$('.nav-item.open, .dd.open').forEach(n => { if (n !== except) n.classList.remove('open'); });
  hideStrikeMenu(); hideLegMenu();
}
function route() {
  if (cleanup) { cleanup(); cleanup = null; }
  routeSeq++;
  closeTicket(); ACCT.editing = ACCT.confirmCancel = null;
  streamWant([], eventsAccount()); // pages that show prices subscribe to their own symbols
  closeMenus(); $('#hdr').classList.remove('mobile-open');
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  scrollTo(0, 0);
  const page = parts[0] || '';
  if (LOCKED) { renderPill(); return pageLocked(); }
  if (page !== 'build') EXPS = SIM_EXPS; // other pages run on simulated data
  if (page === 't') return openTradeLink(parts[1]);
  if (page === 'build') cleanup = pageBuild(parts[1] || 'long-call', parts[2]);
  else if (page === 'strategies') pageStrategies();
  else if (page === 'saved') cleanup = pageSaved();
  else if (page === 'guide') pageGuide(parts[1]);
  else if (page === 'straddle') cleanup = pageStraddle(parts[1]);
  else if (page === 'optimize') cleanup = pageOptimize(parts[1], parts[2], parts[3]);
  else if (page === 'flow') cleanup = parts[1] === 'guide' ? pageFlowGuide() : pageFlow(parts[1]);
  else if (page === 'chart') cleanup = pageChart(parts[1]);
  else if (page === 'account') cleanup = pageAccount();
  else if (page === 'markets') cleanup = parts[1] === 'heatmap' ? pageHeatmap() : pageMarkets();
  else if (page === 'fx') cleanup = parts[1] === 'backtest' ? pageFxBacktest() : parts[1] === 'lab' ? pageFxLab() : pageFx();
  else cleanup = pageHome();
  $$('.menu-main .nav-link, .menu-side .nav-link').forEach(n => n.classList.remove('active'));
  const act = page === 'build' ? $('#buildItem .nav-link') : page === 'markets' ? $('.menu-main a[href="#/markets"]') : page === 'fx' ? $('.menu-main a[href="#/fx"]') : page === 'chart' ? $('.menu-main a[href="#/chart"]') : page === 'optimize' ? $('.menu-main a[href="#/optimize"]') : page === 'flow' ? $('#flowItem .nav-link') : page === 'strategies' ? $('.menu-side a[href="#/strategies"]') : page === 'guide' ? $('.menu-side a[href="#/guide"]') : page === 'straddle' ? $('.menu-side a[href="#/straddle"]') : page === 'saved' ? $('.menu-side a[href="#/saved"]') : page === 'account' ? $('.menu-side a[href="#/account"]') : null;
  if (act) act.classList.add('active');
  const guide = page === 'flow' && parts[1] === 'guide';
  maybeTip(guide ? 'flow' : TIPS[page] ? page : 'home', !guide);
}
addEventListener('hashchange', route);

document.addEventListener('click', e => {
  const t = e.target;
  const act = t.closest('[data-act]');
  if (act) {
    const a = act.dataset.act;
    if (a === 'toggle-mega') { const it = $('#buildItem'); closeMenus(it); it.classList.toggle('open'); if (act.closest('.b-title')) scrollTo(0, 0); return; }
    if (a === 'toggle-flow') { const it = $('#flowItem'); closeMenus(it); it.classList.toggle('open'); return; }
    if (a === 'toggle-theme') { const it = $('#themeItem'); closeMenus(it); thMenu(); it.classList.toggle('open'); return; }
    if (a === 'theme') { thSet(act.dataset.v); closeMenus(); return; }
    if (a === 'dd') { const dd = act.closest('.dd'); closeMenus(dd); dd.classList.toggle('open'); return; }
    if (a === 'save') return saveTrade();
    if (a === 'clear-saved') { if (confirm(`Delete all ${TR.list.length} saved trades?`)) trCall('clear', {}).then(() => toast('Saved trades deleted'), er => toast(er.message)); return; }
    if (a === 'sv-close') return $('#saveDlg')?.classList.remove('open');
    if (a === 'sv-copy') { const inp = $('#svLink'); inp.select(); navigator.clipboard?.writeText(inp.value).then(() => toast('Link copied'), () => toast('Select the link and copy it')); return; }
    if (a === 'sv-list') { $('#saveDlg')?.classList.remove('open'); return go('#/saved'); }
    if (a === 'svp-edit') { SVP.edit = !SVP.edit; SVP.sel.clear(); return svpRender(); }
    if (a === 'svp-gadd') { svpNewGroup().then(id => { if (id) { SVP.group = id; svpSave(); svpRender(); } }); return; }
    if (a === 'svp-gren') {
      const g = TR.groups.find(x => x.id === SVP.group); if (!g) return;
      const name = prompt('Rename the group:', g.name);
      if (name != null && name.trim() && name.trim() !== g.name) trCall('group', {op: 'rename', id: g.id, name}).then(() => toast('Group renamed'), er => toast(er.message, 4000));
      return;
    }
    if (a === 'svp-gdel') {
      const g = TR.groups.find(x => x.id === SVP.group); if (!g) return;
      const n = TR.list.filter(s => s.group === g.id).length;
      if (confirm(`Delete the group “${g.name}”?${n ? ` Its ${n} trade${n === 1 ? '' : 's'} stay${n === 1 ? 's' : ''} saved, just not in a group.` : ''}`))
        trCall('group', {op: 'delete', id: g.id}).then(() => { SVP.group = 'all'; svpSave(); svpRender(); toast(`Deleted the group ${g.name}`); }, er => toast(er.message, 4000));
      return;
    }
    if (a === 'svp-delsel') {
      const ids = svpSelIds(); if (!ids.length || !confirm(`Delete ${ids.length} saved trade${ids.length === 1 ? '' : 's'}?`)) return;
      (async () => { let n = 0; for (const id of ids) { try { await trCall('delete', {id}); n++; } catch { /* already gone */ } } SVP.sel.clear(); svpRender(); toast(`Deleted ${n} trade${n === 1 ? '' : 's'}`); })();
      return;
    }
    if (a === 'svp-csv') return svpCsv();
    if (a === 'sv-hide') { B.saved = null; return renderSavedBar(); }
    if (a === 'ac-refresh') { plLoad(true); rhRefresh(true); return refreshAccount(); }
    if (a === 'rh-connect') return rhConnect(act);
    if (a === 'rh-disconnect') return rhDisconnect(act);
    if (a === 'rh-refresh') return rhRefresh(true);
    if (a === 'pl-csv') return plCsv();
    if (a === 'pl-more') { PL.show += 100; return plRender(); }
    if (a === 'pl-clear') { PL.sym = null; PL.show = 25; return plRender(); }
    if (a === 'trade') return openTicket();
    if (a === 'tk-close') return closeTicket();
    if (a === 'fb-open') return openFeedback();
    if (a === 'fb-close') { fbKeep(); return closeFeedback(); }
    if (a === 'fb-send') return sendFeedback();
    if (a === 'tk-preview') return ticketPreview();
    if (a === 'tk-place') return ticketPlace();
    if (a === 'flow-clear') { FLOW.f = {...FLOW_F0(), q: ''}; return renderFlow(); }
    if (a === 'tip-close') return hideTip(true); // a link in the tip still navigates
    if (a === 'tip-next') return showTip(TIP.page, TIP.i + 1);
    if (a === 'tip-open') return showTip(TIP.page || 'home');
    if (a === 'flow-live') { FLOW.live = !FLOW.live; act.classList.toggle('on', FLOW.live); act.innerHTML = '&#9679; ' + (FLOW.live ? 'Live' : 'Paused'); if (FLOW.live) renderFlow(); return; }
  }
  if (t.closest('#legMenu')) return legMenuClick(t);
  const chip = t.closest('#ruler .chip');
  if (chip && !t.closest('.xb')) { if (Date.now() - (B.dragEnd || 0) > 300) toggleLegMenu(chip.dataset.leg); return; } // not the click that ends a drag
  if (t.isConnected && !t.closest('.nav-item, .dd')) closeMenus(); // a click that re-rendered its own menu leaves the target detached
  const add = t.closest('[data-add]');
  if (add) { const [k, s, K] = add.dataset.add.split(','); closeMenus(); return addLeg(k, +s, K ? +K : null); }
  const xs = t.closest('[data-expsel]'); if (xs) return selectExp(+xs.dataset.expsel);
  const ex = t.closest('[data-exp]'); if (ex) return setExp(+ex.dataset.exp);
  const md = t.closest('[data-mode]'); if (md) { B.mode = md.dataset.mode; return updateBuilder(false); }
  const un = t.closest('[data-unit]'); if (un) { B.unit = un.dataset.unit; return updateBuilder(false); }
  const ld = t.closest('[data-load]'); if (ld) { closeMenus(); return openSaved(ld.dataset.load); }
  const tdl = t.closest('[data-trdel]');
  if (tdl) { const s = TR.list.find(x => String(x.id) === tdl.dataset.trdel); if (s && confirm(`Delete the saved trade “${s.name}”?`)) trCall('delete', {id: s.id}).then(() => toast(`Deleted ${s.name}`), er => toast(er.message)); return; }
  const svs = t.closest('[data-svp-show]'); if (svs) { SVP.show = svs.dataset.svpShow; svpSave(); return svpRender(); }
  if (t.closest('[data-svp-sel], [data-svp-all]')) return; // ticking a box (handled on change) doesn't open the trade
  const svo = t.closest('[data-svp-open]'); if (svo) { const id = svo.dataset.svpOpen; SVP.open = SVP.open === id ? null : id; return svpRender(); }
  const svl = t.closest('[data-svp-link]');
  if (svl) { const s = TR.list.find(x => String(x.id) === svl.dataset.svpLink); if (s) navigator.clipboard?.writeText(tradeLink(s)).then(() => toast('Link copied'), () => toast('Couldn’t copy the link')); return; }
  const pos = t.closest('button[data-pos]');
  if (pos) {
    const leg = B.legs.find(l => String(l.id) === pos.closest('.pos-row').dataset.id); if (!leg) return;
    const k = pos.dataset.pos;
    if (k === 'side') leg.side = -leg.side;
    if (k === 'inc') leg.qty = Math.min(99, leg.qty + 1);
    if (k === 'dec') leg.qty = Math.max(1, leg.qty - 1);
    if (k === 'remove') B.legs = B.legs.filter(l => l !== leg);
    if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
    return updateBuilder(true);
  }
  const lo = t.closest('[data-lib-out]'); if (lo) { LIB.outlook = lo.dataset.libOut; return renderLib(); }
  const ll = t.closest('[data-lib-lvl]'); if (ll) { LIB.level = ll.dataset.libLvl; return renderLib(); }
  const lk = t.closest('[data-look]'); if (lk) { OPT.look = lk.dataset.look; return runOpt(); }
  const ox = t.closest('[data-oexp]'); if (ox) return optSetExp(+ox.dataset.oexp);
  const oo = t.closest('[data-open-opt]');
  if (oo) {
    const r = optResults[+oo.dataset.openOpt]; if (!r) return;
    pendingLegs = {name: r.name, legs: r.legs.map(l => ({...l, id: ++legSeq, qty: l.qty * r.n}))};
    return go(`#/build/${slugify(r.name)}/${OPT.sym}`);
  }
  if (t.id === 'ticket') return closeTicket(); // backdrop click
  if (t.id === 'feedback') { fbKeep(); return closeFeedback(); }
  const fk = t.closest('[data-fbkind]'); if (fk) { fbKeep(); FB.kind = fk.dataset.fbkind; renderFeedback(); return $('#fbWhat').focus(); }
  const tkd = t.closest('[data-tk-dur]');
  if (tkd) { TK.duration = tkd.dataset.tkDur; $$('[data-tk-dur]').forEach(b => b.classList.toggle('on', b === tkd)); return ticketEdited(); }
  const tkr = t.closest('[data-tk-rev]');
  if (tkr) { TK.reverse = tkr.dataset.tkRev === '1'; Object.assign(TK, {preview: null, err: null, ack: false}); resetTicketPrice(); return renderTicket(); }
  const af = t.closest('[data-ac-filter]'); if (af) { ACCT.filter = af.dataset.acFilter; if (ACCT.data) renderAcctOrders(ACCT.data.ord.orders); return; }
  const acx = t.closest('[data-ac-cancel]'); if (acx) return cancelAcctOrder(acx);
  const ace = t.closest('[data-ac-edit]'); if (ace) { ACCT.editing = ace.dataset.acEdit; renderAcctOrders(ACCT.data.ord.orders); $('#acNewPx')?.focus(); return; }
  if (t.closest('[data-ac-edit-x]')) { ACCT.editing = null; return renderAcctOrders(ACCT.data.ord.orders); }
  const acs = t.closest('[data-ac-save]'); if (acs) return repriceAcctOrder(acs);
  const ab = t.closest('[data-ac-build]'); if (ab) return openPositionInBuilder(ab.dataset.acBuild, !!ab.dataset.rh);
  const pp = t.closest('[data-pl-preset]'); if (pp) { Object.assign(PL, {preset: pp.dataset.plPreset, group: null, show: 25}); plSave(); return plLoad(); }
  const pg = t.closest('[data-pl-group]'); if (pg) { PL.group = pg.dataset.plGroup; return plRender(); }
  const ps = t.closest('[data-pl-sym]'); if (ps) { PL.sym = PL.sym === ps.dataset.plSym ? null : ps.dataset.plSym; PL.show = 25; return plRender(); }
  const fs = t.closest('.flow-filters .seg[data-f] button'); if (fs) { FLOW.f[fs.parentElement.dataset.f] = fs.dataset.v; FLOW.f.preset = null; return renderFlow(); }
  const fd = t.closest('[data-dte]'); if (fd) { FLOW.f.dte = fd.dataset.dte.split(',').map(Number); FLOW.f.preset = null; return renderFlow(); }
  const fp = t.closest('[data-fp]'); if (fp) { flowPreset(fp.dataset.fp); return renderFlow(); }
});
document.addEventListener('mouseover', e => { const p = e.target.closest('[data-prev]'); if (p) megaPreview(p.dataset.prev); });
document.addEventListener('contextmenu', e => {
  if (e.target.closest('#legMenu')) return;
  const chip = e.target.closest('#ruler .chip');
  if (chip && !B.dragging) { e.preventDefault(); return openLegMenu(chip.dataset.leg); }
  if (!e.target.closest('#ruler') || !B.rul || B.dragging) { hideLegMenu(); return hideStrikeMenu(); }
  e.preventDefault(); openStrikeMenu(e);
});
addEventListener('scroll', hideStrikeMenu, {passive: true});
document.addEventListener('keydown', e => {
  if (chKey(e)) return e.preventDefault();
  if (e.key === 'Escape') { closeMenus(); closeTicket(); if ($('#feedback').classList.contains('open')) { fbKeep(); closeFeedback(); } }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target.closest('#strikeMenu')) {
    const items = $$('#strikeMenu button'), i = items.indexOf(e.target);
    e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  }
  if (e.key === 'Enter' && e.target.id === 'acNewPx') $('[data-ac-save]')?.click();
});
$('#burger').addEventListener('click', () => $('#hdr').classList.toggle('mobile-open'));

document.addEventListener('input', e => {
  const id = e.target.id;
  if (id === 'rangeIn') { B.range = +e.target.value; $('#rangeLbl').textContent = '±' + B.range + '%'; renderView(); }
  if (id === 'svpSym') { SVP.sym = e.target.value.toUpperCase().replace(/[^A-Z.]/g, ''); return svpRender(); }
  if (id === 'svpSort') { SVP.sort = e.target.value; svpSave(); return svpRender(); }
  if (id === 'ivIn') { B.ivm = +e.target.value; updateBuilder(false); }
  if (id === 'tkQty') { TK.n = Math.max(1, Math.floor(+e.target.value) || 1); ticketEdited(); }
  if (id === 'tkPrice') { TK.price = Math.max(0, +e.target.value || 0); ticketEdited(); }
  if (id === 'lmClosePx') LM.closePx = Math.max(0, +e.target.value || 0);
  if (id === 'dateIn') { B.dateIdx = +e.target.value; renderView(); }
  if (id === 'fQ') { FLOW.f.q = e.target.value; renderFlow(); }
  if (id === 'fDteLo' || id === 'fDteHi') {
    const v = +e.target.value, d = FLOW.f.dte;
    FLOW.f.dte = id === 'fDteLo' ? [Math.min(v, d[1]), d[1]] : [d[0], Math.max(v, d[0])];
    FLOW.f.preset = null; renderFlow();
  }
  if (id === 'oTarget' && +e.target.value > 0) { OPT.target = +e.target.value; OPT.tgtSym = OPT.sym; OPT.look = null; runOpt(); }
  if (id === 'oBudget' && (e.target.value === '' || +e.target.value > 0)) { OPT.budget = +e.target.value || null; optSave(); runOpt(); }
  if (id === 'oBias') { OPT.bias = +e.target.value; optSave(); optRank(); }
});
document.addEventListener('change', e => {
  const el = e.target, id = el.id;
  if (id === 'svpGroup') { SVP.group = el.value; SVP.sel.clear(); SVP.open = null; svpSave(); return svpRender(); }
  if (el.dataset?.svpSel) { if (el.checked) SVP.sel.add(el.dataset.svpSel); else SVP.sel.delete(el.dataset.svpSel); return svpRender(); }
  if (el.dataset && 'svpAll' in el.dataset) { const ids = svpRows().shown.map(r => String(r.s.id)); if (el.checked) ids.forEach(x => SVP.sel.add(x)); else SVP.sel.clear(); return svpRender(); }
  // move trades: the Edit list bar (ticked ones), a trade's details, or the save dialog
  if (id === 'svpMoveTo' || el.dataset?.svpMv || id === 'svGroup') {
    const ids = id === 'svpMoveTo' ? svpSelIds() : id === 'svGroup' ? [el.dataset.trade] : [el.dataset.svpMv], v = el.value;
    (async () => {
      const g = v === '+' ? await svpNewGroup() : v === '-' || v === '' ? null : v;
      if (v === '+' && !g) { if (id === 'svpMoveTo') svpRender(); else el.value = ''; return; }
      await svpMove(ids.filter(Boolean), g);
      if (id === 'svpMoveTo') SVP.sel.clear();
      if (id === 'svGroup') el.innerHTML = svpGroupOpts(g || '');
      svpRender();
    })();
    return;
  }
  if (id === 'lmPx') { // no menu redraw: this can fire on the way to clicking one of the menu's buttons
    const l = menuLeg(); if (!l) return;
    l.cost = Math.max(0, +el.value || 0); l.custom = true;
    if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
    return updateBuilder(true);
  }
  if (id === 'rangeIn') renderRuler();
  if (id === 'fMin') { FLOW.f.min = +el.value; FLOW.f.preset = null; renderFlow(); }
  if (id === 'fUoa') { FLOW.f.uoa = el.checked; FLOW.f.preset = null; renderFlow(); }
  if (id === 'tipOn') { TIPST.off = !el.checked; tipSave(); }
  if (id === 'tkAck') { TK.ack = el.checked; setTicketButtons('place'); }
  if (id === 'tkAcct') { TK.account = ACCT.id = el.value; lsSet(ACCT_KEY, el.value); ticketEdited(); builderStream(); }
  if (id === 'rhSel') { RHS.id = el.value; lsSet(RH_KEY, el.value); RHS.data = null; $('#rhCards').innerHTML = ''; $('#rhPos').innerHTML = ''; CHO.acctAt = 0; return rhRefresh(true); }
  if (id === 'acSel') { ACCT.id = el.value; lsSet(ACCT_KEY, el.value); ACCT.data = null; PL.sym = null; $('#acCards').innerHTML = ''; $('#acPos').innerHTML = ''; $('#acOrd').innerHTML = ''; renderAccount(); refreshAccount(); plLoad(); }
  if (id === 'plFrom' || id === 'plTo') {
    let a = $('#plFrom').value, b = $('#plTo').value;
    if (a && b && a > b) [a, b] = [b, a];
    Object.assign(PL, {preset: 'custom', from: a, to: b, group: null, show: 25}); plSave(); return plLoad();
  }
  const k = el.dataset.pos;
  if (k) {
    const leg = B.legs.find(l => String(l.id) === el.closest('.pos-row').dataset.id); if (!leg) return;
    if (k === 'strike') { leg.K = +el.value; reprice(leg, B.q); }
    if (k === 'exp') { leg.exp = EXPS[+el.value]; reprice(leg, B.q); }
    if (k === 'cost') { leg.cost = Math.max(0, +el.value || 0); leg.custom = true; }
    if (B.def && B.name === B.def.name) B.name = B.def.name + ' (modified)';
    updateBuilder(true);
    const dd = $('#posPanel'); if (dd) dd.parentElement.classList.add('open');
    if (k === 'exp') refineLegs();
  }
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'lmPx') e.target.blur();
  if (e.target.dataset?.svpOpen) { e.preventDefault(); e.target.click(); }
  if (e.target.id === 'lmClosePx') $('[data-lm="close-ok"]')?.click();
});
document.addEventListener('pointermove', e => { if (e.target.id === 'gOverlay') graphHover(e); });
document.addEventListener('pointerout', e => { if (e.target.id === 'gOverlay') graphLeave(); });
let resizeT = 0;
addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if ($('#ruler') && B.legs) { renderRuler(); renderView(); } if ($('#plChart') && PL.view) plChart(PL.view); }, 150); });

initLive().then(() => { $('#fbBtn').hidden = !isDemo(); route(); alInit(); }); // price alerts: on the server, or checked by this page (see alInit)
})();
