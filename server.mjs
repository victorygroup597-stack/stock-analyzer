// Stock Analyzer — NSE / BSE
// Run: node server.mjs   then open http://localhost:3000
// Data: Yahoo Finance (≈15 min delayed). No npm packages needed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = process.env.PORT || 3000;
const DIR = path.dirname(fileURLToPath(import.meta.url));
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36' };

// ---------------- Yahoo session (cookie + crumb) ----------------
// Yahoo's fundamentals endpoints need a cookie + "crumb". Some cloud hosts get refused,
// so we try a few cookie/crumb sources, and if all fail we remember that for 10 minutes
// and the app falls back to the no-login chart endpoint (prices + technicals still work).
let session = null, authBlockedUntil = 0, sessionPending = null;
const NO_AUTH = process.env.YAHOO_NO_AUTH === '1'; // for testing the fallback locally

// Every Yahoo request gets a time limit (a hung request used to freeze the page forever),
// and at most 12 run at once so Yahoo doesn't throttle the server.
let active = 0; const waiting = [];
async function tfetch(url, opts = {}, ms = 8000) {
  if (active >= 12) await new Promise(r => waiting.push(r));
  active++;
  try { return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) }); }
  catch (e) { throw new Error(e.name === 'TimeoutError' ? 'Yahoo ne time par jawab nahi diya' : e.message); }
  finally { active--; waiting.shift()?.(); }
}
async function getSession(force = false) {
  if (NO_AUTH || Date.now() < authBlockedUntil) throw new Error('Yahoo auth failed');
  if (session && !force && Date.now() - session.t < 30 * 60e3) return session;
  // only one login attempt at a time; everyone else waits for its result
  if (!sessionPending) sessionPending = login().finally(() => { sessionPending = null; });
  return sessionPending;
}
async function login() {
  for (const src of ['https://fc.yahoo.com', 'https://finance.yahoo.com/']) {
    try {
      const c = await tfetch(src, { headers: { ...UA, Accept: 'text/html' }, redirect: 'manual' }, 5000);
      const cookie = (c.headers.getSetCookie?.() || []).map(s => s.split(';')[0]).join('; ');
      if (!cookie) { console.log(`[yahoo] ${src} -> ${c.status}, no cookie`); continue; }
      for (const host of ['query2', 'query1']) {
        const r = await tfetch(`https://${host}.finance.yahoo.com/v1/test/getcrumb`, { headers: { ...UA, Cookie: cookie } }, 5000);
        const crumb = (await r.text()).trim();
        if (r.ok && crumb && crumb.length < 40 && !/[<\s]/.test(crumb)) { session = { cookie, crumb, t: Date.now() }; console.log(`[yahoo] session ok via ${src} / ${host}`); return session; }
        console.log(`[yahoo] crumb ${host} via ${src} -> ${r.status} ${crumb.slice(0, 60)}`);
      }
    } catch (e) { console.log(`[yahoo] ${src} error ${e.message}`); }
  }
  authBlockedUntil = Date.now() + 10 * 60e3;
  console.log('[yahoo] login blocked — using chart-only fallback for 10 min');
  throw new Error('Yahoo auth failed');
}
const cache = new Map(), inflight = new Map();
async function yget(url, ttl = 60e3, auth = true) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  // the same URL requested twice at once (e.g. finder + a user) is fetched only once
  const key = url + '|' + auth;
  if (inflight.has(key)) return inflight.get(key);
  const p = ygetFetch(url, auth).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
async function ygetFetch(url, auth) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = auth ? await getSession(attempt > 0) : null;
    const full = auth ? url + (url.includes('?') ? '&' : '?') + 'crumb=' + encodeURIComponent(s.crumb) : url;
    const r = await tfetch(full, { headers: auth ? { ...UA, Cookie: s.cookie } : UA });
    if (r.status === 401 || r.status === 403) continue;
    if (!r.ok) throw new Error(`Yahoo ${r.status}`);
    const v = await r.json();
    cache.set(url, { t: Date.now(), v });
    return v;
  }
  throw new Error('Yahoo auth failed');
}

async function candles(sym, range, interval, ttl = 60e3) {
  const j = await yget(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false&events=div`, ttl, false);
  const r = j.chart?.result?.[0];
  const out = [];
  out.divs = Object.values(r?.events?.dividends || {});
  if (!r || !r.timestamp) { out.meta = r?.meta || null; return out; }
  const q = r.indicators.quote[0];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null || q.open[i] == null) continue;
    out.push({ t: r.timestamp[i], o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] || 0 });
  }
  out.meta = r.meta || null;
  return out;
}

// Some Indian companies (e.g. Infosys, Wipro) report results in USD: convert to INR.
async function fxToINR(cur) {
  if (!cur || cur === 'INR') return 1;
  const b = await candles(`${cur}INR=X`, '5d', '1d', 3600e3).catch(() => null);
  return b?.meta?.regularMarketPrice || (b?.length ? last(b).c : 1);
}
// Parse a timeseries response into { type: [{d, v}] } with money converted to INR.
async function parseSeries(j) {
  const out = {}, curs = new Set();
  for (const x of j?.timeseries?.result || []) for (const e of x[x.meta.type[0]] || []) if (e?.currencyCode) curs.add(e.currencyCode);
  const rates = {}; for (const c of curs) rates[c] = await fxToINR(c);
  for (const x of j?.timeseries?.result || []) {
    const t = x.meta.type[0], isCount = /SharesNumber|ShareIssued/.test(t);
    out[t] = (x[t] || []).filter(e => e?.reportedValue?.raw != null)
      .map(e => ({ d: e.asOfDate, v: e.reportedValue.raw * (isCount ? 1 : (rates[e.currencyCode] || 1)) }))
      .sort((a, b) => a.d.localeCompare(b.d));
  }
  return out;
}

// No-login fundamentals: trailing-12-month profit/revenue + latest shares, equity, debt.
// Used to compute P/E, P/B, ROE, market cap when the login-only endpoints are refused.
async function fundLite(sym) {
  const now = Math.floor(Date.now() / 1000);
  const types = 'trailingNetIncome,trailingTotalRevenue,trailingOperatingIncome,quarterlyOrdinarySharesNumber,annualOrdinarySharesNumber,quarterlyStockholdersEquity,annualStockholdersEquity,quarterlyTotalDebt';
  const j = await yget(`https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(sym)}?type=${types}&period1=1600000000&period2=${now}`, 6 * 3600e3, false);
  const ser = await parseSeries(j), latest = {};
  for (const [t, arr] of Object.entries(ser)) if (arr.length) latest[t] = last(arr).v;
  return {
    ttmNI: latest.trailingNetIncome ?? null, ttmRev: latest.trailingTotalRevenue ?? null, ttmOp: latest.trailingOperatingIncome ?? null,
    shares: latest.quarterlyOrdinarySharesNumber ?? latest.annualOrdinarySharesNumber ?? null,
    equity: latest.quarterlyStockholdersEquity ?? latest.annualStockholdersEquity ?? null, debt: latest.quarterlyTotalDebt ?? null,
  };
}
const ttmDividend = divs => { const cut = Date.now() / 1000 - 365 * 86400; return divs.filter(d => d.date >= cut).reduce((a, d) => a + (d.amount || 0), 0); };

// Quote built from the no-login chart endpoint (used when Yahoo refuses the login).
// Same field names as the /v7/quote endpoint; with withFund, P/E, P/B, market cap and
// dividend yield are calculated from fundLite + dividend history.
async function chartQuote(sym, ttl, withFund = false) {
  const b = await candles(sym, '1y', '1d', ttl);
  const m = b.meta; if (!m || !b.length) return null;
  const C = b.map(x => x.c), V = b.map(x => x.v);
  const lastBar = b[b.length - 1];
  const price = m.regularMarketPrice ?? lastBar.c;
  const todayIsLast = m.regularMarketTime && Math.abs(m.regularMarketTime - lastBar.t) < 86400;
  const prev = todayIsLast && b.length > 1 ? b[b.length - 2].c : lastBar.c;
  const avg = (a, n) => a.length >= n ? a.slice(-n).reduce((x, y) => x + y, 0) / n : null;
  let f = {};
  if (withFund && !sym.startsWith('^')) {
    try {
      const L = await fundLite(sym), dv = ttmDividend(b.divs || []);
      f = {
        trailingPE: L.ttmNI > 0 && L.shares ? price / (L.ttmNI / L.shares) : null,
        priceToBook: L.equity > 0 && L.shares ? price / (L.equity / L.shares) : null,
        marketCap: L.shares ? price * L.shares : null,
        trailingAnnualDividendYield: dv ? dv / price : null,
      };
    } catch { /* keep nulls */ }
  }
  return {
    symbol: sym, shortName: m.shortName || m.longName || sym, longName: m.longName,
    regularMarketPrice: price, regularMarketChange: price - prev, regularMarketChangePercent: (price / prev - 1) * 100,
    regularMarketDayHigh: m.regularMarketDayHigh ?? lastBar.h, regularMarketDayLow: m.regularMarketDayLow ?? lastBar.l, regularMarketOpen: todayIsLast ? lastBar.o : null,
    regularMarketPreviousClose: prev, regularMarketVolume: m.regularMarketVolume ?? lastBar.v, regularMarketTime: m.regularMarketTime,
    averageDailyVolume3Month: avg(V, 63), fiftyDayAverage: avg(C, 50), twoHundredDayAverage: avg(C, 200),
    fiftyTwoWeekHigh: m.fiftyTwoWeekHigh ?? Math.max(...b.map(x => x.h)), fiftyTwoWeekLow: m.fiftyTwoWeekLow ?? Math.min(...b.map(x => x.l)),
    trailingPE: null, priceToBook: null, marketCap: null, trailingAnnualDividendYield: null, ...f, _fallback: true,
  };
}
async function chartQuotes(symbols, ttl) {
  const out = [], withFund = ttl >= 60e3; // screener/peers need P/E; the 1-second live panel doesn't
  for (let i = 0; i < symbols.length; i += 10) {
    const part = await Promise.all(symbols.slice(i, i + 10).map(s => chartQuote(s, ttl, withFund).catch(() => null)));
    out.push(...part.filter(Boolean));
  }
  return out;
}

// ---------------- Indicators ----------------
const last = a => a[a.length - 1];
const sma = (a, n) => a.map((_, i) => i < n - 1 ? null : a.slice(i - n + 1, i + 1).reduce((x, y) => x + y, 0) / n);
function ema(a, n) {
  const k = 2 / (n + 1); const out = []; let p = null;
  a.forEach((v, i) => {
    if (v == null) { out.push(null); return; }
    if (p == null) { if (i >= n - 1) { p = a.slice(i - n + 1, i + 1).reduce((x, y) => x + y, 0) / n; out.push(p); } else out.push(null); return; }
    p = v * k + p * (1 - k); out.push(p);
  });
  return out;
}
function rsi(c, n = 14) {
  const out = Array(c.length).fill(null); if (c.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; d > 0 ? g += d : l -= d; }
  g /= n; l /= n; out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function macd(c) {
  const e12 = ema(c, 12), e26 = ema(c, 26);
  const line = c.map((_, i) => e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null);
  const first = line.findIndex(v => v != null);
  if (first < 0) return { line, sig: line.slice(), hist: line.slice() }; // too few bars
  const sig = Array(first).fill(null).concat(ema(line.slice(first), 9));
  return { line, sig, hist: line.map((v, i) => v != null && sig[i] != null ? v - sig[i] : null) };
}
function boll(c, n = 20, k = 2) {
  const m = sma(c, n);
  return c.map((_, i) => {
    if (m[i] == null) return null;
    const sl = c.slice(i - n + 1, i + 1); const sd = Math.sqrt(sl.reduce((s, x) => s + (x - m[i]) ** 2, 0) / n);
    return { mid: m[i], up: m[i] + k * sd, lo: m[i] - k * sd, bw: (2 * k * sd) / m[i] };
  });
}
function crossUpRecent(a, b, lookback = 3) {
  for (let i = a.length - lookback; i < a.length; i++) if (i > 0 && a[i - 1] != null && b[i - 1] != null && a[i - 1] <= b[i - 1] && a[i] > b[i]) return true;
  return false;
}
function swingLevels(bars, price, win = 5) {
  const res = [], sup = [];
  for (let i = win; i < bars.length - win; i++) {
    const sl = bars.slice(i - win, i + win + 1);
    if (bars[i].h === Math.max(...sl.map(b => b.h))) res.push(bars[i].h);
    if (bars[i].l === Math.min(...sl.map(b => b.l))) sup.push(bars[i].l);
  }
  const all = [...res, ...sup].sort((a, b) => a - b);
  // cluster levels within 1.5%
  const clusters = [];
  for (const v of all) { const c = last(clusters); if (c && (v - c.avg) / c.avg < 0.015) { c.n++; c.sum += v; c.avg = c.sum / c.n; } else clusters.push({ n: 1, sum: v, avg: v }); }
  const lv = clusters.map(c => ({ price: c.avg, touches: c.n }));
  return {
    support: lv.filter(l => l.price < price).sort((a, b) => b.price - a.price).slice(0, 3),
    resistance: lv.filter(l => l.price > price).sort((a, b) => a.price - b.price).slice(0, 3),
  };
}
function toWeekly(bars) {
  const out = []; let cur = null;
  for (const b of bars) {
    const d = new Date(b.t * 1000); const wk = Math.floor((d.getTime() / 864e5 + 3) / 7);
    if (!cur || cur.wk !== wk) { cur && out.push(cur); cur = { wk, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }; }
    else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v; }
  }
  cur && out.push(cur); return out;
}
function betaVs(stock, index) {
  const m = new Map(index.map(b => [new Date(b.t * 1000).toISOString().slice(0, 10), b.c]));
  const pairs = [];
  for (let i = 1; i < stock.length; i++) {
    const d0 = new Date(stock[i - 1].t * 1000).toISOString().slice(0, 10), d1 = new Date(stock[i].t * 1000).toISOString().slice(0, 10);
    if (m.has(d0) && m.has(d1)) pairs.push([stock[i].c / stock[i - 1].c - 1, m.get(d1) / m.get(d0) - 1]);
  }
  const n = pairs.length; if (n < 30) return null;
  const mx = pairs.reduce((s, p) => s + p[1], 0) / n, my = pairs.reduce((s, p) => s + p[0], 0) / n;
  let cov = 0, vr = 0; for (const [y, x] of pairs) { cov += (x - mx) * (y - my); vr += (x - mx) ** 2; }
  return cov / vr;
}
// ---------------- Chart Reader ----------------
// Classifies a stretch of prices as UP / DOWN / SIDEWAYS and explains why in plain words.
// th = % move over the window that counts as a real trend for that timeframe.
function readTrend(bars, th, label) {
  if (!bars || bars.length < 3) return { label, trend: 'NA', text: 'Data kam hai' };
  const C = bars.map(b => b.c), n = C.length, mean = C.reduce((a, b) => a + b, 0) / n;
  // linear regression of close vs bar number
  const xm = (n - 1) / 2; let sxy = 0, sxx = 0, sst = 0;
  C.forEach((y, x) => { sxy += (x - xm) * (y - mean); sxx += (x - xm) ** 2; sst += (y - mean) ** 2; });
  const slope = sxy / sxx, fitMove = slope * (n - 1) / mean * 100;
  const r2 = sst ? (sxy * sxy) / (sxx * sst) : 0;
  const chg = (C[n - 1] / bars[0].o - 1) * 100;
  const third = Math.max(1, Math.floor(n / 3)), a = bars.slice(0, third), z = bars.slice(-third);
  const hh = Math.max(...z.map(b => b.h)) > Math.max(...a.map(b => b.h)), hl = Math.min(...z.map(b => b.l)) > Math.min(...a.map(b => b.l));
  const lh = !hh, ll = !hl;
  const hi = Math.max(...bars.map(b => b.h)), lo = Math.min(...bars.map(b => b.l)), pos = hi > lo ? (C[n - 1] - lo) / (hi - lo) : 0.5;
  let trend = 'SIDEWAYS';
  if (fitMove > th && r2 > 0.25 && chg > 0) trend = 'UP'; else if (fitMove < -th && r2 > 0.25 && chg < 0) trend = 'DOWN';
  const strength = Math.round(Math.min(100, Math.abs(fitMove) / th * 35 + r2 * 65) * (trend === 'SIDEWAYS' ? 0.5 : 1));
  const why = [];
  why.push(`Price ${chg >= 0 ? 'upar' : 'neeche'} gaya: ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`);
  if (hh && hl) why.push('Naye high aur oonche low ban rahe hain — tezi (uptrend) ka pattern');
  else if (lh && ll) why.push('High aur low dono neeche aa rahe hain — mandi (downtrend) ka pattern');
  else why.push('High aur low ek range me hain — koi saaf disha nahi');
  why.push(r2 > 0.6 ? 'Chaal seedhi aur saaf hai (consistent move)' : r2 > 0.3 ? 'Chaal me thode jhatke hain' : 'Chaal bahut jhatkedaar hai — upar-neeche ho raha hai');
  why.push(pos > 0.8 ? 'Price is period ke top ke paas hai' : pos < 0.2 ? 'Price is period ke bottom ke paas hai' : `Price range ke beech me hai (${Math.round(pos * 100)}% par)`);
  return { label, trend, chg, strength, r2, hi, lo, from: bars[0].t, to: bars[n - 1].t, bars: n, why };
}
function readCandle(b, prev, avgRange) {
  const body = Math.abs(b.c - b.o), rng = (b.h - b.l) || 1, up = b.h - Math.max(b.o, b.c), dn = Math.min(b.o, b.c) - b.l;
  const green = b.c >= b.o, big = rng > avgRange * 1.3, out = [];
  if (body / rng < 0.1) out.push('➖ Doji candle — buyers aur sellers barabar, market confused hai. Agle candle ka wait karein.');
  else if (dn > body * 2 && up < body) out.push(green ? '🔨 Hammer — neeche gira par neeche se kharidari aayi. Girawat ruk sakti hai (bullish sign).' : '🔨 Hanging-man jaisa — neeche se kharidari aayi par close kamzor. Savdhaan.');
  else if (up > body * 2 && dn < body) out.push(green ? '⭐ Upar lambi wick — upar jaakar bikwali aayi. Upar resistance hai.' : '🌠 Shooting star — upar jaakar zor se bikwali. Girawat ka sign ho sakta hai.');
  else if (body / rng > 0.7) out.push(green ? '🟩 Bada hara candle — poore din buyers haavi rahe (strong tezi).' : '🟥 Bada laal candle — poore din sellers haavi rahe (strong mandi).');
  else out.push(green ? '🟢 Hara candle — close open se upar, buyers thode aage.' : '🔴 Laal candle — close open se neeche, sellers thode aage.');
  if (prev && green && prev.c < prev.o && b.c > prev.o && b.o < prev.c) out.push('🔄 Bullish Engulfing — aaj ke hare candle ne kal ka laal candle poora dhak liya. Tezi palat sakti hai.');
  if (prev && !green && prev.c > prev.o && b.o > prev.c && b.c < prev.o) out.push('🔄 Bearish Engulfing — aaj ke laal candle ne kal ka hara candle dhak liya. Mandi aa sakti hai.');
  if (big) out.push('📏 Aaj ki range normal se badi hai — tez halchal (volatility) hai.');
  return out;
}
const pct = (a, b) => a != null && b ? (a / b - 1) * 100 : null;
const cagr = (first, lastV, years) => first > 0 && lastV > 0 && years > 0 ? ((lastV / first) ** (1 / years) - 1) * 100 : null;
const median = a => { const s = a.filter(x => x != null && isFinite(x) && x > 0).sort((x, y) => x - y); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// ---------------- Static maps ----------------
const SECTOR_INDEX = {
  'Technology': ['^CNXIT', 'Nifty IT'], 'Financial Services': ['^NSEBANK', 'Nifty Bank'], 'Consumer Cyclical': ['^CNXAUTO', 'Nifty Auto'],
  'Healthcare': ['^CNXPHARMA', 'Nifty Pharma'], 'Consumer Defensive': ['^CNXFMCG', 'Nifty FMCG'], 'Basic Materials': ['^CNXMETAL', 'Nifty Metal'],
  'Energy': ['^CNXENERGY', 'Nifty Energy'], 'Real Estate': ['^CNXREALTY', 'Nifty Realty'], 'Industrials': ['^CNXINFRA', 'Nifty Infra'],
  'Utilities': ['^CNXENERGY', 'Nifty Energy'], 'Communication Services': ['^CNXMEDIA', 'Nifty Media'],
};
const PEERS = {
  'Technology': ['TCS', 'INFY', 'HCLTECH', 'WIPRO', 'TECHM', 'LTM', 'PERSISTENT', 'COFORGE'],
  'Financial Services': ['HDFCBANK', 'ICICIBANK', 'KOTAKBANK', 'AXISBANK', 'SBIN', 'BAJFINANCE', 'INDUSINDBK', 'BAJAJFINSV'],
  'Energy': ['RELIANCE', 'ONGC', 'BPCL', 'IOC', 'COALINDIA', 'GAIL', 'HINDPETRO'],
  'Consumer Defensive': ['HINDUNILVR', 'ITC', 'NESTLEIND', 'BRITANNIA', 'DABUR', 'TATACONSUM', 'MARICO', 'GODREJCP'],
  'Consumer Cyclical': ['MARUTI', 'M&M', 'BAJAJ-AUTO', 'EICHERMOT', 'HEROMOTOCO', 'TITAN', 'TVSMOTOR', 'TRENT'],
  'Healthcare': ['SUNPHARMA', 'DRREDDY', 'CIPLA', 'DIVISLAB', 'APOLLOHOSP', 'LUPIN', 'ZYDUSLIFE'],
  'Industrials': ['LT', 'SIEMENS', 'ABB', 'BEL', 'HAL', 'BHEL', 'CUMMINSIND', 'POLYCAB'],
  'Basic Materials': ['TATASTEEL', 'JSWSTEEL', 'HINDALCO', 'ULTRACEMCO', 'GRASIM', 'ASIANPAINT', 'VEDL', 'PIDILITIND'],
  'Utilities': ['NTPC', 'POWERGRID', 'TATAPOWER', 'ADANIPOWER', 'NHPC', 'JSWENERGY'],
  'Communication Services': ['BHARTIARTL', 'IDEA', 'INDUSTOWER', 'TATACOMM'],
  'Real Estate': ['DLF', 'GODREJPROP', 'OBEROIRLTY', 'PRESTIGE', 'LODHA', 'PHOENIXLTD'],
};
const NIFTY50 = ['ADANIENT', 'ADANIPORTS', 'APOLLOHOSP', 'ASIANPAINT', 'AXISBANK', 'BAJAJ-AUTO', 'BAJFINANCE', 'BAJAJFINSV', 'BEL', 'BHARTIARTL', 'CIPLA', 'COALINDIA', 'DRREDDY', 'EICHERMOT', 'ETERNAL', 'GRASIM', 'HCLTECH', 'HDFCBANK', 'HDFCLIFE', 'HINDALCO', 'HINDUNILVR', 'ICICIBANK', 'INDIGO', 'INFY', 'ITC', 'JIOFIN', 'JSWSTEEL', 'KOTAKBANK', 'LT', 'M&M', 'MARUTI', 'MAXHEALTH', 'NESTLEIND', 'NTPC', 'ONGC', 'POWERGRID', 'RELIANCE', 'SBILIFE', 'SBIN', 'SHRIRAMFIN', 'SUNPHARMA', 'TATACONSUM', 'TATASTEEL', 'TCS', 'TECHM', 'TITAN', 'TMPV', 'TRENT', 'ULTRACEMCO', 'WIPRO'];

async function quotes(symbols, ttl = 60e3) {
  try { return await quotesV7(symbols, ttl); }
  catch (e) { return chartQuotes(symbols, Math.max(ttl, 3000)); }
}
async function quotesV7(symbols, ttl) {
  const out = [];
  for (let i = 0; i < symbols.length; i += 50) {
    const j = await yget(`https://query2.finance.yahoo.com/v7/finance/quote?symbols=${symbols.slice(i, i + 50).map(encodeURIComponent).join(',')}`, ttl);
    out.push(...(j.quoteResponse?.result || []));
  }
  return out;
}

// ---------------- Analysis ----------------
// Accepts a symbol OR a company name / old symbol ("tata steel", "TATAMOTORS"):
// if Yahoo doesn't know it, look it up with Yahoo search and use the best match.
async function analyze(rawSym, ex) {
  const input = rawSym.trim();
  const looksLikeSymbol = /^[A-Za-z0-9&\-.^_]+$/.test(input) && !searchIndices(input).some(x => x.ex === 'IDX' && INDICES.some(i => i[2].includes(input.toLowerCase())));
  if (looksLikeSymbol) {
    try { return await analyzeCore(input, ex); }
    catch (e) { if (!/404|nahi mila|data bahut kam/.test(e.message)) throw e; }
  }
  const found = await search(input.replace(/\.(NS|BO)$/i, ''));
  const pick = (found[0]?.ex === 'IDX' ? found[0] : null) || found.find(f => f.ex === ex) || found[0];
  if (!pick) throw new Error(`"${input}" naam ka koi NSE/BSE stock nahi mila. Spelling check karein ya search box ke suggestions me se chunein.`);
  const res = await analyzeCore(pick.symbol, pick.ex);
  res.resolvedFrom = input;
  res.alternatives = found.filter((f, i) => f.symbol !== pick.symbol && found.findIndex(g => g.symbol === f.symbol) === i).slice(0, 5);
  return res;
}
async function analyzeCore(rawSym, ex) {
  const idxInfo = INDICES.find(i => i[0] === rawSym.toUpperCase().trim());
  const isIndex = ex === 'IDX' || rawSym.trim().startsWith('^') || !!idxInfo;
  const base = isIndex ? rawSym.toUpperCase().trim() : rawSym.toUpperCase().trim().replace(/\.(NS|BO)$/, '');
  const sym = isIndex ? base : base + (ex === 'BO' ? '.BO' : '.NS');
  if (isIndex) ex = 'IDX';
  const now = Math.floor(Date.now() / 1000);
  const types = ['annualTotalRevenue', 'annualNetIncome', 'annualEBIT', 'annualInterestExpense', 'annualFreeCashFlow', 'annualOperatingCashFlow',
    'annualCapitalExpenditure', 'annualTotalDebt', 'annualStockholdersEquity', 'annualOperatingIncome', 'annualResearchAndDevelopment',
    'annualTotalAssets', 'annualCurrentLiabilities', 'annualDilutedEPS', 'annualCashDividendsPaid', 'annualCashAndCashEquivalents',
    'quarterlyTotalRevenue', 'quarterlyNetIncome', 'quarterlyOperatingIncome', 'quarterlyDilutedEPS'].join(',');

  let [qsJ, tsJ, daily, weekly, monthly, m15, h1, nifty] = await Promise.all([
    yget(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=financialData,defaultKeyStatistics,summaryDetail,assetProfile,majorHoldersBreakdown,price,calendarEvents`, 5 * 60e3).catch(() => null),
    (async () => {
      const u = `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(sym)}?type=${types}&period1=1420070400&period2=${now}`;
      try { return await yget(u, 60 * 60e3); } catch { try { return await yget(u, 60 * 60e3, false); } catch { return null; } }
    })(),
    // daily is required; the other timeframes are optional (some indices have no intraday data)
    candles(sym, '2y', '1d'), candles(sym, '5y', '1wk', 10 * 60e3).catch(() => []), candles(sym, '10y', '1mo', 60 * 60e3).catch(() => []),
    candles(sym, '5d', '15m').catch(() => []), candles(sym, '1mo', '60m').catch(() => []), candles('^NSEI', '2y', '1d', 10 * 60e3).catch(() => []),
  ]);
  // Yahoo's BSE history is often sparse: use the same company's NSE history for charts and
  // indicators, but keep the BSE price.
  let historyFrom = null;
  if (ex === 'BO' && daily.length < 100) {
    const ns = base + '.NS';
    const [d2, w2, mo2, q2, h2] = await Promise.all([candles(ns, '2y', '1d'), candles(ns, '5y', '1wk', 10 * 60e3), candles(ns, '10y', '1mo', 60 * 60e3), candles(ns, '5d', '15m'), candles(ns, '1mo', '60m')].map(p => p.catch(() => [])));
    if (d2.length > daily.length) {
      const bseMeta = daily.meta; d2.meta = { ...d2.meta, ...(bseMeta || {}) }; d2.divs = daily.divs?.length ? daily.divs : d2.divs;
      daily = d2; weekly = w2.length ? w2 : weekly; monthly = mo2.length ? mo2 : monthly; m15 = q2.length ? q2 : m15; h1 = h2.length ? h2 : h1;
      historyFrom = 'NSE';
    }
  }
  if (daily.length < 30) throw new Error(`${sym} ka data bahut kam hai (${daily.length} din). NSE select karke try karein.`);
  let r = qsJ?.quoteSummary?.result?.[0];
  const limited = !r;
  if (!r) {
    // Login refused: build the basics from the chart data so price + technicals still work.
    const m = daily.meta || {}, L0 = daily.length - 1;
    const todayIsLast = m.regularMarketTime && Math.abs(m.regularMarketTime - daily[L0].t) < 86400;
    const px = m.regularMarketPrice ?? daily[L0].c, prev = todayIsLast && L0 ? daily[L0 - 1].c : daily[L0].c;
    r = {
      price: { regularMarketPrice: px, regularMarketChange: px - prev, regularMarketChangePercent: px / prev - 1, regularMarketOpen: todayIsLast ? daily[L0].o : null,
        regularMarketDayHigh: m.regularMarketDayHigh, regularMarketDayLow: m.regularMarketDayLow, regularMarketPreviousClose: prev, regularMarketVolume: m.regularMarketVolume,
        regularMarketTime: m.regularMarketTime, longName: m.longName, shortName: m.shortName, exchangeDataDelayedBy: 15 },
      summaryDetail: { fiftyTwoWeekHigh: m.fiftyTwoWeekHigh, fiftyTwoWeekLow: m.fiftyTwoWeekLow, averageVolume: daily.slice(-63).reduce((a, b) => a + b.v, 0) / Math.min(63, daily.length) },
    };
  }
  const v = (o, k) => o?.[k]?.raw ?? (typeof o?.[k] === 'number' ? o[k] : null);
  const fd = r.financialData || {}, ks = r.defaultKeyStatistics || {}, sd = r.summaryDetail || {}, pr = r.price || {}, ap = r.assetProfile || {}, mh = r.majorHoldersBreakdown || {};

  // annual / quarterly series
  const series = await parseSeries(tsJ); // money values converted to INR
  const S = k => series[k] || [];
  const lv = k => last(S(k))?.v ?? null;
  const yrs = k => S(k).length >= 2 ? (new Date(last(S(k)).d) - new Date(S(k)[0].d)) / (365.25 * 864e5) : 0;

  // Limited mode: calculate the login-only numbers ourselves from no-login data.
  if (limited && !isIndex) {
    const px = v(pr, 'regularMarketPrice') ?? last(daily).c;
    const [L, srch] = await Promise.all([fundLite(sym).catch(() => ({})), yget(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sym)}&quotesCount=3&newsCount=0`, 24 * 3600e3, false).catch(() => null)]);
    const hit = (srch?.quotes || []).find(q => q.symbol === sym) || {};
    if (hit.sector) { ap.sector = hit.sector; ap.industry = hit.industry; }
    if (hit.longname) pr.longName = hit.longname;
    const eps = L.ttmNI && L.shares ? L.ttmNI / L.shares : null;
    const peC = eps > 0 ? px / eps : null;
    sd.trailingPE = peC;
    if (L.shares) pr.marketCap = px * L.shares;
    if (L.equity > 0 && L.shares) ks.priceToBook = px / (L.equity / L.shares);
    if (L.ttmNI != null && L.equity > 0) fd.returnOnEquity = L.ttmNI / L.equity;
    const eqNow = L.equity ?? lv('annualStockholdersEquity'), dNow = L.debt ?? lv('annualTotalDebt');
    if (dNow != null && eqNow > 0) fd.debtToEquity = dNow / eqNow * 100;
    if (L.ttmOp != null && L.ttmRev) fd.operatingMargins = L.ttmOp / L.ttmRev;
    const dv = ttmDividend(daily.divs || []); if (dv) sd.trailingAnnualDividendYield = dv / px;
    // same quarter last year profit growth
    const qn = S('quarterlyNetIncome'), lq = last(qn);
    if (lq) { const ly = qn.find(x => x.d.slice(0, 4) == +lq.d.slice(0, 4) - 1 && x.d.slice(5, 7) === lq.d.slice(5, 7)); if (ly?.v > 0) ks.earningsQuarterlyGrowth = lq.v / ly.v - 1; }
    // PEG = P/E ÷ yearly profit growth %
    const ni = S('annualNetIncome'); const g = ni.length >= 2 ? cagr(ni[0].v, last(ni).v, yrs('annualNetIncome')) : null;
    if (peC && g > 0) ks.pegRatio = peC / g;
  }

  const price = v(pr, 'regularMarketPrice') ?? last(daily).c;
  const sector = ap.sector || null;
  const pe = v(sd, 'trailingPE');

  // Peer P/E
  let peerPE = null, peers = [];
  if (sector && PEERS[sector]) {
    try {
      const qs = await quotes(PEERS[sector].filter(p => p !== base).map(p => p + '.NS'));
      peers = qs.map(q => ({ symbol: q.symbol.replace('.NS', ''), name: q.shortName, pe: q.trailingPE ?? null, pb: q.priceToBook ?? null, mcap: q.marketCap ?? null, chg: q.regularMarketChangePercent ?? null }));
      peerPE = median(peers.map(p => p.pe));
    } catch { /* ignore */ }
  }

  const ebit = lv('annualEBIT') ?? lv('annualOperatingIncome');
  const equity = lv('annualStockholdersEquity');
  const debt = lv('annualTotalDebt') ?? v(fd, 'totalDebt');
  const capEmp = (lv('annualTotalAssets') && lv('annualCurrentLiabilities')) ? lv('annualTotalAssets') - lv('annualCurrentLiabilities') : (equity != null ? equity + (debt || 0) : null);
  const roce = ebit != null && capEmp ? ebit / capEmp * 100 : null;
  const roe = v(fd, 'returnOnEquity') != null ? v(fd, 'returnOnEquity') * 100 : null;
  const de = v(fd, 'debtToEquity') != null ? v(fd, 'debtToEquity') / 100 : (debt != null && equity ? debt / equity : null);
  const intExp = lv('annualInterestExpense');
  const icr = ebit != null && intExp ? ebit / Math.abs(intExp) : null;
  const revS = S('annualTotalRevenue'), niS = S('annualNetIncome');
  const salesCagr = revS.length >= 2 ? cagr(revS[0].v, last(revS).v, yrs('annualTotalRevenue')) : null;
  const profitCagr = niS.length >= 2 ? cagr(niS[0].v, last(niS).v, yrs('annualNetIncome')) : null;
  const rising = arr => arr.length >= 2 && arr.every((x, i) => i === 0 || x.v >= arr[i - 1].v);
  const opmS = S('annualOperatingIncome').map(o => { const rv = revS.find(x => x.d === o.d); return rv ? { d: o.d, v: o.v / rv.v * 100 } : null; }).filter(Boolean);
  const qRev = S('quarterlyTotalRevenue'), qNi = S('quarterlyNetIncome');
  // series values are already in INR (financialData can be in USD for USD-reporting companies)
  const fcf = lv('annualFreeCashFlow') ?? v(fd, 'freeCashflow');
  const ocf = lv('annualOperatingCashFlow') ?? v(fd, 'operatingCashflow');
  const capex = lv('annualCapitalExpenditure');
  const capexS = S('annualCapitalExpenditure').map(x => ({ d: x.d, v: Math.abs(x.v) }));
  const rnd = lv('annualResearchAndDevelopment');
  const promoter = v(mh, 'insidersPercentHeld') != null ? v(mh, 'insidersPercentHeld') * 100 : null;
  const inst = v(mh, 'institutionsPercentHeld') != null ? v(mh, 'institutionsPercentHeld') * 100 : null;
  const peg = v(ks, 'pegRatio');
  const pb = v(ks, 'priceToBook');
  // trailing (last 12 months paid) yield matches NSE/Screener; forward yield as fallback
  const divY = v(sd, 'trailingAnnualDividendYield') > 0 ?v(sd, 'trailingAnnualDividendYield') * 100 : (v(sd, 'dividendYield') != null ? v(sd, 'dividendYield') * 100 : null);

  const chk = (pass, warn) => pass == null ? 'na' : pass ? 'good' : (warn ? 'warn' : 'bad');
  const fund = [
    { group: 'Valuation', name: 'P/E Ratio', value: pe, fmt: 'x', rule: 'Peer median P/E se kam ya barabar', status: chk(pe != null && peerPE != null ? pe <= peerPE : null, pe != null && peerPE != null && pe <= peerPE * 1.2), extra: (peerPE != null ? `Sector peer median P/E: ${peerPE.toFixed(1)}` : 'Peer P/E nahi mila') + (limited ? ' · Calculated (12 mahine ka profit ÷ shares) — one-time profit ho to Screener se alag aa sakta hai' : '') },
    { group: 'Valuation', name: 'PEG Ratio', value: peg, fmt: 'x', rule: '< 1 = undervalued', status: chk(peg != null ? peg < 1 : null, peg != null && peg < 1.5) },
    { group: 'Valuation', name: 'Price to Book (P/B)', value: pb, fmt: 'x', rule: 'Kam behtar (sector pe depend)', status: chk(pb != null ? pb < 3 : null, pb != null && pb < 6) },
    { group: 'Profitability', name: 'ROCE (approx)', value: roce, fmt: '%', rule: '> 15%', status: chk(roce != null ? roce > 15 : null, roce != null && roce > 10), extra: 'EBIT ÷ (Total Assets − Current Liabilities)' },
    { group: 'Profitability', name: 'ROE', value: roe, fmt: '%', rule: '> 15%', status: chk(roe != null ? roe > 15 : null, roe != null && roe > 10) },
    { group: 'Profitability', name: 'Operating Margin (OPM)', value: v(fd, 'operatingMargins') != null ? v(fd, 'operatingMargins') * 100 : null, fmt: '%', rule: 'Stable / badhta hua', status: chk(opmS.length >= 2 ? last(opmS).v >= opmS[0].v - 1 : null, true), extra: opmS.length ? 'Saal-dar-saal: ' + opmS.map(o => o.d.slice(0, 4) + ': ' + o.v.toFixed(1) + '%').join(', ') : '' },
    { group: 'Growth', name: `Sales CAGR (${Math.round(yrs('annualTotalRevenue'))}Y)`, value: salesCagr, fmt: '%', rule: '> 10% aur lagatar badhna', status: chk(salesCagr != null ? salesCagr > 10 && rising(revS) : null, salesCagr != null && salesCagr > 5), extra: rising(revS) ? 'Har saal sales badhi ✓' : 'Kisi saal sales giri' },
    { group: 'Growth', name: `Profit CAGR (${Math.round(yrs('annualNetIncome'))}Y)`, value: profitCagr, fmt: '%', rule: '> 10% aur lagatar badhna', status: chk(profitCagr != null ? profitCagr > 10 && rising(niS) : null, profitCagr != null && profitCagr > 5), extra: rising(niS) ? 'Har saal profit badha ✓' : 'Kisi saal profit gira' },
    { group: 'Growth', name: 'Quarterly Profit Growth (YoY)', value: v(ks, 'earningsQuarterlyGrowth') != null ? v(ks, 'earningsQuarterlyGrowth') * 100 : null, fmt: '%', rule: '> 0% (positive)', status: chk(v(ks, 'earningsQuarterlyGrowth') != null ? v(ks, 'earningsQuarterlyGrowth') > 0 : null) },
    { group: 'Financial Health', name: 'Debt-to-Equity', value: de, fmt: 'x', rule: '< 1 (0 = best)', status: chk(de != null ? de < 1 : null, de != null && de < 1.5), extra: de != null && de < 0.05 ? 'Almost Debt-Free ✓' : '' },
    { group: 'Financial Health', name: 'Interest Coverage', value: icr, fmt: 'x', rule: '> 3x', status: chk(icr != null ? icr > 3 : (de != null && de < 0.05 ? true : null), icr != null && icr > 1.5) },
    { group: 'Financial Health', name: 'Free Cash Flow', value: fcf, fmt: 'cr', rule: 'Positive', status: chk(fcf != null ? fcf > 0 : null) },
    { group: 'Financial Health', name: 'Operating Cash Flow', value: ocf, fmt: 'cr', rule: 'Positive', status: chk(ocf != null ? ocf > 0 : null) },
    { group: 'Shareholding', name: 'Promoter / Insider Holding', value: promoter, fmt: '%', rule: '> 50%', status: chk(promoter != null ? promoter > 50 : null, promoter != null && promoter > 35), extra: 'Yahoo "insiders" = promoter proxy. Change / pledge ke liye NSE shareholding dekhein.' },
    { group: 'Shareholding', name: 'FII + DII (Institutions, approx)', value: inst, fmt: '%', rule: 'Zyada / badhta hua = positive', status: chk(inst != null ? inst > 15 : null, inst != null && inst > 5), extra: 'Yahoo ka figure asli FII+DII se kam aata hai — exact ke liye NSE/Screener shareholding dekhein' },
    { group: 'Shareholding', name: 'Pledged Shares', value: null, fmt: '', rule: '0% ideal', status: 'na', extra: 'Free data me nahi — NSE "Shareholding Pattern" ya Screener par check karein', link: `https://www.nseindia.com/get-quotes/equity?symbol=${encodeURIComponent(base)}` },
    { group: 'Dividend', name: 'Dividend Yield', value: divY, fmt: '%', rule: '> 1% steady income', status: chk(divY != null ? divY > 1 : null, divY != null && divY > 0.3) },
  ];

  // ---------- Technicals ----------
  const C = daily.map(b => b.c), V = daily.map(b => b.v);
  const s20 = sma(C, 20), s50 = sma(C, 50), s200 = sma(C, 200), e20 = ema(C, 20), r14 = rsi(C), md = macd(C), bb = boll(C);
  const avgVol20 = sma(V, 20);
  const L = daily.length - 1;
  const lb = daily[L], pb1 = daily[L - 1];
  const volRatio = avgVol20[L - 1] ? lb.v / avgVol20[L - 1] : null;
  const ranges = daily.slice(-7).map(b => b.h - b.l);
  const nr7 = ranges.length === 7 && ranges[6] === Math.min(...ranges);
  const nr7Prev = daily.length > 8 && (() => { const rr = daily.slice(-8, -1).map(b => b.h - b.l); return rr[6] === Math.min(...rr); })();
  const nr7Breakout = nr7Prev && (lb.c > pb1.h || lb.c < pb1.l);
  const hi20 = Math.max(...daily.slice(-21, -1).map(b => b.h)), lo20 = Math.min(...daily.slice(-21, -1).map(b => b.l));
  const breakout = lb.c > hi20 && volRatio > 1.5, breakdown = lb.c < lo20 && volRatio > 1.5;
  const body = Math.abs(lb.c - lb.o), rng = lb.h - lb.l || 1, lowerWick = Math.min(lb.o, lb.c) - lb.l, upperWick = lb.h - Math.max(lb.o, lb.c);
  const hammer = lowerWick >= 2 * body && upperWick <= body && body / rng < 0.4;
  const engulf = pb1.c < pb1.o && lb.c > lb.o && lb.c >= pb1.o && lb.o <= pb1.c;
  const bwArr = bb.map(x => x?.bw).filter(x => x != null);
  const bwNow = last(bwArr), bwRank = bwArr.slice(-120).filter(x => x < bwNow).length / Math.min(120, bwArr.length);
  const levels = swingLevels(daily.slice(-250), price);
  const P = { p: (pb1.h + pb1.l + pb1.c) / 3 }; P.r1 = 2 * P.p - pb1.l; P.s1 = 2 * P.p - pb1.h; P.r2 = P.p + (pb1.h - pb1.l); P.s2 = P.p - (pb1.h - pb1.l);
  const beta = betaVs(daily.slice(-250), nifty);

  // intraday (15m) — today only VWAP
  let vwap = null, e9 = null, e15 = null, intraLast = null;
  if (m15.length) {
    const lastDay = new Date(last(m15).t * 1000 + 19800e3).toISOString().slice(0, 10);
    const today = m15.filter(b => new Date(b.t * 1000 + 19800e3).toISOString().slice(0, 10) === lastDay);
    let pv = 0, vv = 0; for (const b of today) { pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; }
    vwap = vv ? pv / vv : null;
    const c15 = m15.map(b => b.c); e9 = last(ema(c15, 9)); e15 = last(ema(c15, 15)); intraLast = last(c15);
  }
  const rsiH = h1.length ? last(rsi(h1.map(b => b.c))) : null;

  // weekly
  const wC = weekly.map(b => b.c); const wBB = boll(wC); const wbw = wBB.map(x => x?.bw).filter(x => x != null);
  const wSqueeze = wbw.length > 30 && wbw.slice(-6, -1).some(b => b <= Math.min(...wbw.slice(-52))) * 1;
  const wBBnow = last(wBB); const wExpand = wbw.length > 2 && last(wbw) > wbw[wbw.length - 2] && last(wC) > (wBBnow?.mid ?? Infinity);
  const wRsi = last(rsi(wC));

  // sector momentum
  let sectorInfo = null;
  if (sector && SECTOR_INDEX[sector]) {
    const [isym, iname] = SECTOR_INDEX[sector];
    try {
      const sb = await candles(isym, '2y', '1d', 10 * 60e3);
      if (sb.length > 200) {
        const sc = sb.map(b => b.c); const ss200 = last(sma(sc, 200)), ss50 = last(sma(sc, 50));
        const ret3m = pct(last(sc), sc[sc.length - 64]); const nC = nifty.map(b => b.c); const n3m = pct(last(nC), nC[nC.length - 64]);
        sectorInfo = { symbol: isym, name: iname, price: last(sc), above200: last(sc) > ss200, above50: last(sc) > ss50, ret3m, niftyRet3m: n3m };
      }
    } catch { /* ignore */ }
  }
  const stockRet3m = pct(last(C), C[C.length - 64]);
  const niftyRet3m = pct(last(nifty.map(b => b.c)), nifty[nifty.length - 64]?.c);

  const T = (name, pass, detail, warn) => ({ name, status: pass == null ? 'na' : pass ? 'good' : (warn ? 'warn' : 'bad'), detail });
  const f2 = x => x == null ? '—' : (+x).toFixed(2);
  const dailyTrend = [
    T('Price VWAP ke upar (15m)', vwap != null ? intraLast > vwap : null, `Price ${f2(intraLast)} | VWAP ${f2(vwap)}`),
    T('Price 9 & 15 EMA ke upar (15m)', e9 != null ? intraLast > e9 && intraLast > e15 : null, `9 EMA ${f2(e9)} | 15 EMA ${f2(e15)}`, intraLast > (e15 ?? Infinity)),
    T('Hourly RSI > 60', rsiH != null ? rsiH > 60 : null, `RSI(1h) ${f2(rsiH)}`, rsiH > 50),
    T('Volume avg se zyada', volRatio != null ? volRatio > 1.2 : null, `Aaj ka volume = ${f2(volRatio)}x (20-day avg)`, volRatio > 0.9),
    T('Bullish candle (Hammer / Engulfing)', hammer || engulf || lb.c > lb.o, hammer ? 'Hammer pattern' : engulf ? 'Bullish Engulfing' : lb.c > lb.o ? 'Green candle (pattern nahi)' : 'Red candle', lb.c > lb.o),
  ];
  const weeklyTrend = [
    T('Price 50-day SMA ke upar', s50[L] != null ? price > s50[L] : null, `50 SMA ${f2(s50[L])}`),
    T('Price 20-day EMA ke upar', e20[L] != null ? price > e20[L] : null, `20 EMA ${f2(e20[L])}`),
    T('MACD bullish (line > signal)', md.line[L] != null ? md.line[L] > md.sig[L] : null, `MACD ${f2(md.line[L])} | Signal ${f2(md.sig[L])}${crossUpRecent(md.line, md.sig) ? ' | 🔔 Fresh crossover (3 din me)' : ''}`),
    T('Daily RSI 50–70 (healthy momentum)', r14[L] != null ? r14[L] >= 50 && r14[L] <= 70 : null, `RSI(14) ${f2(r14[L])}${r14[L] > 70 ? ' — Overbought' : r14[L] < 30 ? ' — Oversold' : ''}`, r14[L] > 70),
    T('20-day breakout with volume', breakout ? true : breakdown ? false : null, breakout ? `Close ${f2(lb.c)} > 20D high ${f2(hi20)}, vol ${f2(volRatio)}x` : breakdown ? 'Breakdown with volume' : `Range ${f2(lo20)} – ${f2(hi20)} (no breakout)`),
    T('Delivery % badh rahi hai', null, 'NSE free API band hai — NSE website par "Security-wise Delivery" dekhein'),
  ];
  const monthlyTrend = [
    T('Price 200-day SMA ke upar', s200[L] != null ? price > s200[L] : null, `200 SMA ${f2(s200[L])} (${f2(pct(price, s200[L]))}% door)`),
    T('Golden alignment (50 SMA > 200 SMA)', s200[L] != null ? s50[L] > s200[L] : null, s50[L] > s200[L] ? 'Golden Cross zone' : 'Death Cross zone'),
    T('Weekly Bollinger squeeze → expansion', wSqueeze ? !!wExpand : null, wSqueeze ? (wExpand ? 'Squeeze ke baad upar expansion 🚀' : 'Squeeze chal raha hai — breakout ka wait') : 'Abhi squeeze nahi'),
    T('Weekly RSI > 50', wRsi != null ? wRsi > 50 : null, `RSI(weekly) ${f2(wRsi)}`),
    T('Sector index uptrend', sectorInfo ? sectorInfo.above200 && sectorInfo.above50 : null, sectorInfo ? `${sectorInfo.name}: ${sectorInfo.above200 ? '200 DMA ke upar' : '200 DMA ke neeche'}, 3M ${f2(sectorInfo.ret3m)}%` : 'Sector index nahi mila', sectorInfo?.above200),
    T('Relative strength vs Nifty (3M)', stockRet3m != null && niftyRet3m != null ? stockRet3m > niftyRet3m : null, `Stock ${f2(stockRet3m)}% vs Nifty ${f2(niftyRet3m)}%`),
  ];
  const optionSetup = [
    T('High Beta (> 1)', beta != null ? beta > 1 : null, `Beta (1Y vs Nifty) = ${f2(beta)}`, beta > 0.8),
    T('NR7 (7-din ki sabse choti range)', nr7 || nr7Breakout ? true : null, nr7 ? 'Aaj NR7 — kal explosive move possible' : nr7Breakout ? 'Kal NR7 tha, aaj breakout/breakdown hua!' : 'NR7 nahi'),
    T('Volume Shocker (≥ 2x avg)', volRatio != null ? volRatio >= 2 : null, `${f2(volRatio)}x of 20-day avg`, volRatio >= 1.5),
    T('Trending (sideways nahi)', bwRank != null ? bwRank > 0.3 || breakout || breakdown : null, `Bollinger width percentile (6M): ${(bwRank * 100).toFixed(0)}%`, true),
    T('Liquidity (avg volume > 10 lakh)', v(sd, 'averageVolume') != null ? v(sd, 'averageVolume') > 1e6 : null, `Avg volume: ${(v(sd, 'averageVolume') / 1e5).toFixed(1)} lakh`, v(sd, 'averageVolume') > 3e5),
  ];
  const direction = (() => {
    let b = 0; if (price > s50[L]) b++; else b--; if (md.line[L] > md.sig[L]) b++; else b--; if (r14[L] > 55) b++; else if (r14[L] < 45) b--; if (vwap && intraLast > vwap) b++; else if (vwap) b--;
    return b >= 2 ? 'CE (Bullish bias)' : b <= -2 ? 'PE (Bearish bias)' : 'Sideways — option buying avoid karein';
  })();

  const score = arr => { const s = arr.filter(x => x.status !== 'na'); if (!s.length) return null; return Math.round(s.reduce((a, x) => a + (x.status === 'good' ? 1 : x.status === 'warn' ? 0.5 : 0), 0) / s.length * 100); };

  // ---------- Yearly increase (saal-dar-saal) ----------
  // Every annual line is aligned on its fiscal year-end date; ratios are computed per year.
  const yearly = (() => {
    const dates = [...new Set(['annualTotalRevenue', 'annualNetIncome', 'annualStockholdersEquity'].flatMap(k => S(k).map(x => x.d)))].sort();
    if (!dates.length) return null;
    const at = (k, d) => S(k).find(x => x.d === d)?.v ?? null;
    const div = (a, b) => a != null && b ? a / b : null;
    // fiscal year-end share price from monthly candles (last close on/before year-end)
    const priceAt = d => { const t = new Date(d).getTime() / 1000 + 86400; const b = monthly.filter(x => x.t <= t); return b.length ? last(b).c : null; };
    const col = d => {
      const rev = at('annualTotalRevenue', d), ni = at('annualNetIncome', d), op = at('annualOperatingIncome', d);
      const ebitY = at('annualEBIT', d) ?? op, eq = at('annualStockholdersEquity', d), dbt = at('annualTotalDebt', d);
      const ta = at('annualTotalAssets', d), cl = at('annualCurrentLiabilities', d), it = at('annualInterestExpense', d);
      const eps = at('annualDilutedEPS', d), px = priceAt(d), ce = ta != null && cl != null ? ta - cl : (eq != null ? eq + (dbt || 0) : null);
      return {
        sales: rev, profit: ni, opProfit: op, opm: div(op, rev) != null ? div(op, rev) * 100 : null, npm: div(ni, rev) != null ? div(ni, rev) * 100 : null,
        eps, price: px, pe: eps > 0 && px ? px / eps : null,
        roe: div(ni, eq) != null ? div(ni, eq) * 100 : null, roce: div(ebitY, ce) != null ? div(ebitY, ce) * 100 : null,
        de: div(dbt, eq), icr: it ? div(ebitY, Math.abs(it)) : null,
        ocf: at('annualOperatingCashFlow', d), fcf: at('annualFreeCashFlow', d), capex: at('annualCapitalExpenditure', d) != null ? Math.abs(at('annualCapitalExpenditure', d)) : null,
        dividend: at('annualCashDividendsPaid', d) != null ? Math.abs(at('annualCashDividendsPaid', d)) : null, equity: eq, debt: dbt,
      };
    };
    const cols = dates.map(col);
    // name, key, unit, whether "up" is good, whether to show YoY % (amounts) or point change (ratios)
    const defs = [
      ['Sales (Revenue)', 'sales', 'cr', true, 'pct'], ['Operating Profit', 'opProfit', 'cr', true, 'pct'], ['Net Profit', 'profit', 'cr', true, 'pct'],
      ['EPS (₹)', 'eps', 'rs', true, 'pct'], ['Operating Margin (OPM)', 'opm', '%', true, 'pts'], ['Net Profit Margin', 'npm', '%', true, 'pts'],
      ['ROE', 'roe', '%', true, 'pts'], ['ROCE', 'roce', '%', true, 'pts'], ['Debt-to-Equity', 'de', 'x', false, 'abs'],
      ['Interest Coverage', 'icr', 'x', true, 'abs'], ['Operating Cash Flow', 'ocf', 'cr', true, 'pct'], ['Free Cash Flow', 'fcf', 'cr', true, 'pct'],
      ['CapEx (expansion)', 'capex', 'cr', true, 'pct'], ['Dividend Paid', 'dividend', 'cr', true, 'pct'], ['Net Worth (Equity)', 'equity', 'cr', true, 'pct'],
      ['Total Debt', 'debt', 'cr', false, 'pct'], ['Share Price (FY end)', 'price', 'rs', true, 'pct'], ['P/E (FY end)', 'pe', 'x', null, 'abs'],
    ];
    const rows = defs.map(([name, key, unit, upGood, mode]) => {
      const vals = cols.map(c => c[key]);
      const chg = vals.map((x, i) => {
        if (i === 0 || x == null || vals[i - 1] == null) return null;
        if (mode === 'pct') return vals[i - 1] !== 0 ? (x - vals[i - 1]) / Math.abs(vals[i - 1]) * 100 : null;
        return x - vals[i - 1];
      });
      const known = chg.filter(x => x != null);
      const ups = known.filter(x => upGood === false ? x < 0 : x > 0).length;
      const n = vals.filter(x => x != null);
      const growth = mode === 'pct' && n.length >= 2 && n[0] > 0 && last(n) > 0 ? cagr(n[0], last(n), n.length - 1) : null;
      return { name, key, unit, upGood, mode, vals, chg, better: upGood == null ? null : ups, total: known.length, cagr: growth };
    }).filter(r => r.vals.some(x => x != null));
    const core = rows.filter(r => ['sales', 'profit', 'eps', 'ocf'].includes(r.key));
    const sc = core.reduce((a, r) => a + r.better, 0), tot = core.reduce((a, r) => a + r.total, 0);
    return { years: dates.map(d => d.slice(5, 7) === '03' ? 'FY' + d.slice(2, 4) : new Date(d).toLocaleString('en-US', { month: 'short' }) + ' ' + d.slice(0, 4)), dates, rows, consistency: tot ? Math.round(sc / tot * 100) : null };
  })();

  // quarterly (last 5 quarters) with YoY where the same quarter last year exists
  const quarterly = (() => {
    const ds = S('quarterlyTotalRevenue').map(x => x.d);
    if (!ds.length) return null;
    const at = (k, d) => S(k).find(x => x.d === d)?.v ?? null;
    const rows = [['Sales', 'quarterlyTotalRevenue'], ['Operating Profit', 'quarterlyOperatingIncome'], ['Net Profit', 'quarterlyNetIncome'], ['EPS (₹)', 'quarterlyDilutedEPS']]
      .map(([name, k]) => { const vals = ds.map(d => at(k, d)); return { name, unit: k.includes('EPS') ? 'rs' : 'cr', vals, chg: vals.map((x, i) => i && x != null && vals[i - 1] ? (x - vals[i - 1]) / Math.abs(vals[i - 1]) * 100 : null) }; })
      .filter(r => r.vals.some(x => x != null));
    return { quarters: ds.map(d => new Date(d).toLocaleString('en-US', { month: 'short' }) + ' ' + d.slice(2, 4)), rows };
  })();

  // earnings date
  const ed = r.calendarEvents?.earnings?.earningsDate?.[0]?.raw;

  // ---------- Chart Reader (aaj / hafta / mahina / saal) ----------
  const istDay = t => new Date(t * 1000 + 19800e3).toISOString().slice(0, 10);
  const lastSession = m15.length ? m15.filter(b => istDay(b.t) === istDay(last(m15).t)) : [];
  const avgRange = daily.slice(-20).reduce((a, b) => a + (b.h - b.l), 0) / Math.min(20, daily.length);
  const reader = {
    frames: [
      readTrend(lastSession.length >= 3 ? lastSession : daily.slice(-2), 0.4, 'Aaj (Day)'),
      readTrend(daily.slice(-5), 1.5, 'Is Hafte (Week)'),
      readTrend(daily.slice(-21), 3, 'Is Mahine (Month)'),
      readTrend(weekly.length > 20 ? weekly.slice(-52) : daily.slice(-250), 10, 'Is Saal (Year)'),
    ],
    candle: readCandle(daily[daily.length - 1], daily[daily.length - 2], avgRange),
    sessionDate: lastSession.length ? istDay(last(lastSession).t) : null,
  };
  // one-line summary in plain words
  {
    const [d, w, m, y] = reader.frames.map(f => f.trend);
    const word = t => t === 'UP' ? 'upar' : t === 'DOWN' ? 'neeche' : 'ek range me';
    let s = `Aaj stock ${word(d)}, is hafte ${word(w)}, is mahine ${word(m)} aur is saal ${word(y)} chal raha hai.`;
    if (y === 'UP' && m === 'UP') s += ' Bada trend tezi ka hai — girawat par support dekhna samajhdari hai.';
    else if (y === 'DOWN' && m === 'DOWN') s += ' Bada trend mandi ka hai — jaldbaazi me kharidna risky hai.';
    else if (y === 'UP' && m === 'DOWN') s += ' Lambe samay me tezi hai par abhi correction (girawat) chal raha hai.';
    else if (y === 'DOWN' && m === 'UP') s += ' Lambe samay me mandi thi, abhi recovery (upar aana) dikh rahi hai.';
    else s += ' Saaf disha nahi hai — breakout ka intezaar karein.';
    const nr = levels.resistance[0], ns = levels.support[0];
    if (nr) s += ` Agla rukawat (resistance) ₹${nr.price.toFixed(1)} par hai`;
    if (ns) s += `${nr ? ' aur' : ' Agla'} sahara (support) ₹${ns.price.toFixed(1)} par.`;
    reader.summary = s;
  }
  const bar = b => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
  const chartTF = { intraday: m15.map(bar), weekly: weekly.slice(-260).map(bar), monthly: monthly.map(bar) };

  // chart data
  const chart = daily.map((b, i) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, s50: s50[i], s200: s200[i], e20: e20[i], bu: bb[i]?.up, bl: bb[i]?.lo, rsi: r14[i], macd: md.line[i], sig: md.sig[i], hist: md.hist[i] }));

  return {
    symbol: base, yahoo: sym, exchange: isIndex ? 'Index' : ex === 'BO' ? 'BSE' : 'NSE', isIndex, name: idxInfo?.[1] || pr.longName || pr.shortName || base, sector: isIndex ? null : sector, industry: isIndex ? null : ap.industry || null,
    website: ap.website || null, summary: ap.longBusinessSummary || '', employees: ap.fullTimeEmployees || null,
    price, change: v(pr, 'regularMarketChange'), changePct: v(pr, 'regularMarketChangePercent') != null ? v(pr, 'regularMarketChangePercent') * 100 : null,
    marketState: pr.marketState, delayed: pr.exchangeDataDelayedBy, time: v(pr, 'regularMarketTime'),
    open: v(pr, 'regularMarketOpen'), high: v(pr, 'regularMarketDayHigh'), low: v(pr, 'regularMarketDayLow'), prevClose: v(pr, 'regularMarketPreviousClose'),
    volume: v(pr, 'regularMarketVolume'), mcap: v(pr, 'marketCap'), wk52h: v(sd, 'fiftyTwoWeekHigh'), wk52l: v(sd, 'fiftyTwoWeekLow'),
    target: { mean: v(fd, 'targetMeanPrice'), high: v(fd, 'targetHighPrice'), low: v(fd, 'targetLowPrice'), analysts: v(fd, 'numberOfAnalystOpinions'), rec: fd.recommendationKey },
    nextEarnings: ed || null,
    fund: isIndex ? [] : fund, peers, peerPE, yearly: isIndex ? null : yearly, quarterly: isIndex ? null : quarterly, limited: limited && !isIndex,
    trends: { daily: dailyTrend, weekly: weeklyTrend, monthly: monthlyTrend, option: optionSetup },
    scores: { fundamental: isIndex ? null : score(fund), daily: score(dailyTrend), weekly: score(weeklyTrend), monthly: score(monthlyTrend), option: score(optionSetup) },
    direction,
    levels, pivots: P, beta, rsi: r14[L], vwap,
    future: {
      capexSeries: capexS, capex, rnd, rndPct: rnd && lv('annualTotalRevenue') ? rnd / lv('annualTotalRevenue') * 100 : null,
      revSeries: revS, niSeries: niS, qRev, qNi, ocfSeries: S('annualOperatingCashFlow'), fcfSeries: S('annualFreeCashFlow'),
    },
    chart, chartTF, reader, historyFrom,
  };
}

async function indices() {
  const list = [['^NSEI', 'NIFTY 50'], ['^BSESN', 'SENSEX'], ['^NSEBANK', 'BANK NIFTY'], ['^CNXIT', 'NIFTY IT'], ['^CNXAUTO', 'NIFTY AUTO'], ['^CNXPHARMA', 'NIFTY PHARMA'], ['^CNXFMCG', 'NIFTY FMCG'], ['^CNXMETAL', 'NIFTY METAL'], ['^CNXENERGY', 'NIFTY ENERGY'], ['^CNXREALTY', 'NIFTY REALTY'], ['^INDIAVIX', 'INDIA VIX']];
  const q = await quotes(list.map(x => x[0]));
  return list.map(([s, n]) => { const x = q.find(y => y.symbol === s); return x ? { symbol: s, name: n, price: x.regularMarketPrice, chg: x.regularMarketChange, chgPct: x.regularMarketChangePercent, above200: x.twoHundredDayAverage ? x.regularMarketPrice > x.twoHundredDayAverage : null } : null; }).filter(Boolean);
}
async function screener(ex) {
  const suf = ex === 'BO' ? '.BO' : '.NS';
  const q = await quotes(NIFTY50.map(s => s + suf));
  return q.map(x => ({
    symbol: x.symbol.replace(suf, ''), name: x.shortName, price: x.regularMarketPrice, chgPct: x.regularMarketChangePercent, pe: x.trailingPE ?? null, pb: x.priceToBook ?? null,
    mcap: x.marketCap, vol: x.regularMarketVolume, avgVol: x.averageDailyVolume3Month, dma50: x.fiftyDayAverage, dma200: x.twoHundredDayAverage, divY: x.trailingAnnualDividendYield != null ? x.trailingAnnualDividendYield * 100 : null,
    wk52h: x.fiftyTwoWeekHigh, wk52l: x.fiftyTwoWeekLow,
  }));
}
// ---------------- Best Stock Finder ----------------
// Scores Nifty 50 + Next 50 on Trend (40) + Momentum (30) + Fundamentals (30).
// Rules-based ranking for research, not a buy recommendation.
const NEXT50 = ['ABB', 'ADANIENSOL', 'ADANIGREEN', 'ADANIPOWER', 'AMBUJACEM', 'BAJAJHLDNG', 'BANKBARODA', 'BOSCHLTD', 'BPCL', 'BRITANNIA', 'CANBK', 'CGPOWER', 'CHOLAFIN',
  'DABUR', 'DIVISLAB', 'DLF', 'DMART', 'GAIL', 'GODREJCP', 'HAVELLS', 'HINDZINC', 'ICICIGI', 'ICICIPRULI', 'INDHOTEL', 'IOC', 'IRFC', 'JINDALSTEL', 'JSWENERGY',
  'LICI', 'LODHA', 'LTM', 'MOTHERSON', 'NAUKRI', 'PFC', 'PIDILITIND', 'PNB', 'RECLTD', 'SHREECEM', 'SIEMENS', 'SOLARINDS', 'TATAPOWER', 'TORNTPHARM', 'TVSMOTOR',
  'UNITDSPR', 'VBL', 'VEDL', 'ZYDUSLIFE', 'TMPV', 'TMCV', 'INDIGO'];
const SECTOR_OF = Object.fromEntries(Object.entries(PEERS).flatMap(([s, list]) => list.map(x => [x, s])));
let finderCache = null, finderRunning = null;
async function scoreStock(sym, niftyC) {
  const b = await candles(sym + '.NS', '1y', '1d', 15 * 60e3);
  if (b.length < 120) return null;
  const C = b.map(x => x.c), V = b.map(x => x.v), L = C.length - 1, price = b.meta?.regularMarketPrice ?? C[L];
  const s50 = last(sma(C, 50)), s200 = C.length >= 200 ? last(sma(C, 200)) : null, r = last(rsi(C)), md = macd(C);
  const hi52 = Math.max(...b.map(x => x.h)), lo52 = Math.min(...b.map(x => x.l));
  const ret1m = pct(C[L], C[L - 21]), ret3m = pct(C[L], C[L - 63]), nret3m = niftyC.length > 63 ? pct(last(niftyC), niftyC[niftyC.length - 64]) : 0;
  const volUp = V.slice(-20).reduce((a, x) => a + x, 0) / 20 > V.slice(-70, -20).reduce((a, x) => a + x, 0) / 50;
  const month = readTrend(b.slice(-21), 3, 'm');
  let F = {}; try { F = await fundLite(sym + '.NS'); } catch { }
  const pe = F.ttmNI > 0 && F.shares ? price / (F.ttmNI / F.shares) : null;
  const roe = F.ttmNI != null && F.equity > 0 ? F.ttmNI / F.equity * 100 : null;
  const de = F.debt != null && F.equity > 0 ? F.debt / F.equity : null;
  return { symbol: sym, name: b.meta?.shortName || b.meta?.longName || sym, sector: SECTOR_OF[sym] || null, price, chgPct: pct(C[L], C[L - 1]),
    s50, s200, rsi: r, macdUp: md.line[L] > md.sig[L], hi52, lo52, fromHigh: pct(price, hi52), ret1m, ret3m, rs3m: ret3m - nret3m, volUp, monthTrend: month.trend,
    pe, roe, de, profit: F.ttmNI, mcap: F.shares ? price * F.shares : null };
}
function finalizeScores(rows) {
  // sector median P/E (within this universe) for the value check
  const bySec = {}; rows.forEach(r => { if (r.sector && r.pe > 0) (bySec[r.sector] ||= []).push(r.pe); });
  const secMed = Object.fromEntries(Object.entries(bySec).map(([s, a]) => [s, median(a)]));
  const allMed = median(rows.map(r => r.pe));
  for (const r of rows) {
    const why = [], tags = []; let t = 0, m = 0, f = 0;
    if (r.s200 && r.price > r.s200) { t += 10; why.push('200 DMA ke upar (lambi tezi)'); } else if (r.s200) why.push('⚠ 200 DMA ke neeche');
    if (r.price > r.s50) t += 8;
    if (r.s200 && r.s50 > r.s200) t += 8;
    t += r.monthTrend === 'UP' ? 8 : r.monthTrend === 'SIDEWAYS' ? 4 : 0;
    if (r.fromHigh > -10) { t += 6; why.push(`52W high se sirf ${Math.abs(r.fromHigh).toFixed(1)}% door`); }
    if (r.rsi >= 50 && r.rsi <= 70) { m += 10; } else if ((r.rsi >= 40 && r.rsi < 50) || (r.rsi > 70 && r.rsi <= 78)) m += 5;
    if (r.rs3m > 0) { m += Math.min(10, 4 + r.rs3m / 2); why.push(`3 mahine me Nifty se ${r.rs3m.toFixed(1)}% aage`); }
    if (r.macdUp) m += 5;
    if (r.volUp) { m += 5; why.push('Volume badh raha hai'); }
    const med = (r.sector && secMed[r.sector]) || allMed;
    if (r.roe > 15) { f += 10; why.push(`ROE ${r.roe.toFixed(0)}% (achha)`); } else if (r.roe > 10) f += 5;
    if (r.pe > 0 && r.pe <= med) { f += 10; why.push(`P/E ${r.pe.toFixed(1)} — sector se sasta`); } else if (r.pe > 0 && r.pe <= med * 1.4) f += 5;
    if (r.de != null && r.de < 1) f += 5;
    if (r.profit > 0) f += 5;
    r.trendScore = Math.round(t); r.momScore = Math.round(m); r.fundScore = Math.round(f); r.score = Math.round(t + m + f);
    r.peerPE = med;
    if (t >= 32) tags.push('Strong Uptrend'); if (r.fromHigh > -3 && r.volUp) tags.push('Breakout ke paas');
    if (r.pe > 0 && r.pe <= med && r.roe > 15) tags.push('Value + Quality');
    if (r.s200 && r.price > r.s200 && r.rsi < 45) tags.push('Uptrend me girawat (dip)');
    if (r.rsi > 75) tags.push('Overbought'); if (r.s200 && r.price < r.s200 && r.monthTrend === 'DOWN') tags.push('Downtrend');
    r.tags = tags; r.why = why.slice(0, 4);
  }
  const by = (k) => (a, b) => b[k] - a[k];
  return {
    updated: Date.now(), count: rows.length,
    top: [...rows].sort(by('score')).slice(0, 10).map(r => r.symbol),
    momentum: [...rows].sort((a, b) => (b.trendScore + b.momScore) - (a.trendScore + a.momScore)).slice(0, 10).map(r => r.symbol),
    value: rows.filter(r => r.pe > 0 && r.pe <= r.peerPE && r.roe > 15).sort((a, b) => (b.fundScore + b.trendScore) - (a.fundScore + a.trendScore)).slice(0, 10).map(r => r.symbol),
    dip: rows.filter(r => r.s200 && r.price > r.s200 && r.rsi < 45 && r.roe > 12).sort((a, b) => a.rsi - b.rsi).slice(0, 10).map(r => r.symbol),
    weak: [...rows].sort((a, b) => a.score - b.score).slice(0, 10).map(r => r.symbol),
    rows: rows.sort(by('score')),
  };
}
async function computeFinder() {
  const niftyC = (await candles('^NSEI', '1y', '1d', 15 * 60e3).catch(() => [])).map(b => b.c);
  const list = [...new Set([...NIFTY50, ...NEXT50])], rows = [];
  for (let i = 0; i < list.length; i += 8) {
    const part = await Promise.all(list.slice(i, i + 8).map(s => scoreStock(s, niftyC).catch(() => null)));
    rows.push(...part.filter(Boolean));
  }
  finderCache = finalizeScores(rows);
  console.log(`[finder] scored ${rows.length} stocks`);
  return finderCache;
}
async function finder() {
  const fresh = finderCache && Date.now() - finderCache.updated < 15 * 60e3;
  if (fresh) return finderCache;
  if (!finderRunning) finderRunning = computeFinder().finally(() => { finderRunning = null; });
  if (finderCache) return finderCache; // serve the older result while refreshing
  return finderRunning;
}
setTimeout(() => finder().catch(e => console.log('[finder]', e.message)), 5000);

// Search; if nothing matches (e.g. an old symbol like TATAMOTORS), retry with the words split
// ("TATA MOTORS") and then with shorter prefixes so the user still gets suggestions.
// Popular nicknames / old names that Yahoo search doesn't know
const ALIASES = { zomato: 'ETERNAL', sbi: 'SBIN', airtel: 'BHARTIARTL', hul: 'HINDUNILVR', 'l&t': 'LT', lnt: 'LT', 'larsen': 'LT', lic: 'LICI', dmart: 'DMART',
  'avenue supermarts': 'DMART', 'm&m': 'M&M', mahindra: 'M&M', 'bajaj finance': 'BAJFINANCE', 'maruti': 'MARUTI', 'jio': 'JIOFIN', 'jio financial': 'JIOFIN',
  'tata motors': 'TMPV', tatamotors: 'TMPV', 'hdfc': 'HDFCBANK', 'icici': 'ICICIBANK', 'kotak': 'KOTAKBANK', 'axis': 'AXISBANK', 'ongc': 'ONGC', 'infosys': 'INFY',
  'ultratech': 'ULTRACEMCO', 'asian paints': 'ASIANPAINT', 'sun pharma': 'SUNPHARMA', 'dr reddy': 'DRREDDY', 'hero': 'HEROMOTOCO', 'eicher': 'EICHERMOT', 'royal enfield': 'EICHERMOT',
  'swiggy': 'SWIGGY', 'paytm': 'PAYTM', 'nykaa': 'NYKAA', 'policybazaar': 'POLICYBZR', 'indigo': 'INDIGO', 'irctc': 'IRCTC', 'hal': 'HAL', 'bel': 'BEL' };
// Indices (Bank Nifty, Nifty, Sensex…) — Yahoo symbols start with ^ and have no .NS/.BO
const INDICES = [
  ['^NSEI', 'NIFTY 50', ['nifty', 'nifty 50', 'nifty50', 'nifty fifty']],
  ['^NSEBANK', 'NIFTY BANK (Bank Nifty)', ['bank nifty', 'banknifty', 'nifty bank', 'banking', 'bank index']],
  ['^BSESN', 'SENSEX', ['sensex', 'bse sensex', 'bse 30']],
  ['NIFTY_FIN_SERVICE.NS', 'NIFTY FINANCIAL SERVICES (Fin Nifty)', ['fin nifty', 'finnifty', 'nifty fin', 'nifty financial']],
  ['^NSMIDCP', 'NIFTY NEXT 50', ['nifty next 50', 'next 50', 'nifty junior']],
  // (Yahoo has only 1 day of history for Midcap 100 / Smallcap 100, so those aren't listed)
  ['NIFTYMIDCAP150.NS', 'NIFTY MIDCAP 150', ['midcap', 'nifty midcap', 'midcap 150', 'nifty midcap 150', 'midcap nifty', 'midcap 100']],
  ['^NSEMDCP50', 'NIFTY MIDCAP 50', ['midcap 50', 'nifty midcap 50', 'midcpnifty', 'midcap nifty 50']],
  ['^CNX100', 'NIFTY 100', ['nifty 100', 'nifty100']],
  ['^CNXIT', 'NIFTY IT', ['nifty it', 'it index']], ['^CNXAUTO', 'NIFTY AUTO', ['nifty auto', 'auto index']],
  ['^CNXPHARMA', 'NIFTY PHARMA', ['nifty pharma', 'pharma index']], ['^CNXFMCG', 'NIFTY FMCG', ['nifty fmcg', 'fmcg index']],
  ['^CNXMETAL', 'NIFTY METAL', ['nifty metal', 'metal index']], ['^CNXENERGY', 'NIFTY ENERGY', ['nifty energy', 'energy index']],
  ['^CNXREALTY', 'NIFTY REALTY', ['nifty realty', 'realty index']], ['^CNXINFRA', 'NIFTY INFRA', ['nifty infra', 'infra index']],
  ['^CNXMEDIA', 'NIFTY MEDIA', ['nifty media']], ['^CNXPSUBANK', 'NIFTY PSU BANK', ['psu bank', 'nifty psu bank', 'psu bank nifty']],
  ['^INDIAVIX', 'INDIA VIX', ['vix', 'india vix']],
];
// Index constituents (hand-maintained; NSE/BSE rebalance twice a year, so check the official list for exact membership)
const MEMBERS = {
  '^NSEI': NIFTY50,
  '^BSESN': ['ADANIPORTS', 'ASIANPAINT', 'AXISBANK', 'BAJAJFINSV', 'BAJFINANCE', 'BEL', 'BHARTIARTL', 'ETERNAL', 'HCLTECH', 'HDFCBANK', 'HINDUNILVR', 'ICICIBANK', 'INFY', 'ITC', 'KOTAKBANK',
    'LT', 'M&M', 'MARUTI', 'NTPC', 'POWERGRID', 'RELIANCE', 'SBIN', 'SUNPHARMA', 'TATASTEEL', 'TCS', 'TECHM', 'TITAN', 'TMPV', 'TRENT', 'ULTRACEMCO'],
  '^NSEBANK': ['HDFCBANK', 'ICICIBANK', 'SBIN', 'KOTAKBANK', 'AXISBANK', 'INDUSINDBK', 'BANKBARODA', 'PNB', 'CANBK', 'FEDERALBNK', 'IDFCFIRSTB', 'AUBANK', 'UNIONBANK', 'YESBANK'],
  'NIFTY_FIN_SERVICE.NS': ['HDFCBANK', 'ICICIBANK', 'SBIN', 'BAJFINANCE', 'AXISBANK', 'KOTAKBANK', 'BAJAJFINSV', 'SHRIRAMFIN', 'JIOFIN', 'SBILIFE', 'HDFCLIFE', 'CHOLAFIN', 'PFC', 'RECLTD',
    'ICICIGI', 'BSE', 'MUTHOOTFIN', 'SBICARD', 'ICICIPRULI', 'LICHSGFIN'],
  '^NSMIDCP': NEXT50,
  '^CNX100': [...NIFTY50, ...NEXT50.filter(s => !NIFTY50.includes(s))],
  '^CNXIT': ['TCS', 'INFY', 'HCLTECH', 'WIPRO', 'TECHM', 'LTM', 'PERSISTENT', 'COFORGE', 'MPHASIS', 'OFSS'],
  '^CNXAUTO': ['M&M', 'MARUTI', 'BAJAJ-AUTO', 'EICHERMOT', 'TMPV', 'TMCV', 'TVSMOTOR', 'HEROMOTOCO', 'ASHOKLEY', 'BOSCHLTD', 'MOTHERSON', 'BHARATFORG', 'SONACOMS', 'EXIDEIND', 'TIINDIA', 'UNOMINDA'],
  '^CNXPHARMA': ['SUNPHARMA', 'DIVISLAB', 'CIPLA', 'DRREDDY', 'LUPIN', 'TORNTPHARM', 'ZYDUSLIFE', 'AUROPHARMA', 'ALKEM', 'MANKIND', 'GLENMARK', 'BIOCON', 'IPCALAB', 'LAURUSLABS',
    'ABBOTINDIA', 'GLAND', 'AJANTPHARM', 'JBCHEPHARM', 'NATCOPHARM', 'GRANULES'],
  '^CNXFMCG': ['HINDUNILVR', 'ITC', 'NESTLEIND', 'TATACONSUM', 'BRITANNIA', 'VBL', 'GODREJCP', 'DABUR', 'MARICO', 'UNITDSPR', 'COLPAL', 'PGHH', 'UBL', 'PATANJALI', 'RADICO'],
  '^CNXMETAL': ['TATASTEEL', 'JSWSTEEL', 'HINDALCO', 'VEDL', 'ADANIENT', 'JINDALSTEL', 'NMDC', 'SAIL', 'HINDZINC', 'NATIONALUM', 'APLAPOLLO', 'JSL', 'HINDCOPPER', 'WELCORP', 'LLOYDSME'],
  '^CNXENERGY': ['RELIANCE', 'NTPC', 'ONGC', 'POWERGRID', 'COALINDIA', 'ADANIGREEN', 'TATAPOWER', 'IOC', 'BPCL', 'ADANIPOWER', 'GAIL', 'JSWENERGY', 'NHPC', 'ADANIENSOL', 'HINDPETRO'],
  '^CNXREALTY': ['DLF', 'LODHA', 'GODREJPROP', 'PRESTIGE', 'OBEROIRLTY', 'PHOENIXLTD', 'BRIGADE', 'SOBHA', 'ANANTRAJ', 'SIGNATURE'],
  '^CNXPSUBANK': ['SBIN', 'BANKBARODA', 'CANBK', 'PNB', 'UNIONBANK', 'INDIANB', 'BANKINDIA', 'IOB', 'UCOBANK', 'CENTRALBK', 'MAHABANK', 'PSB'],
};
async function members(idx) {
  const list = MEMBERS[idx];
  if (!list) return { index: idx, rows: [], note: idx === '^INDIAVIX' ? 'India VIX stocks ka group nahi hai — ye agle 30 din ke liye market ka "dar" (volatility) maapta hai. VIX upar = zyada utaar-chadhaav ka dar, neeche = market shaant.' : 'Is index ke stocks ki list abhi available nahi hai.' };
  const q = await quotes(list.map(s => s + '.NS'));
  const gaps = list.filter(s => !q.some(x => x.symbol === s + '.NS' && x.regularMarketPrice != null));
  if (gaps.length) q.push(...await chartQuotes(gaps.map(s => s + '.NS'), 60e3)); // v7 sometimes skips a symbol; fill from chart data
  const rows = q.filter(x => x.regularMarketPrice != null).map(x => ({
    symbol: x.symbol.replace('.NS', ''), name: x.shortName || x.longName || '', price: x.regularMarketPrice, chg: x.regularMarketChange, chgPct: x.regularMarketChangePercent,
    pe: x.trailingPE ?? null, mcap: x.marketCap ?? null, dma200: x.twoHundredDayAverage ?? null, wk52h: x.fiftyTwoWeekHigh ?? null, wk52l: x.fiftyTwoWeekLow ?? null,
    above200: x.twoHundredDayAverage ? x.regularMarketPrice > x.twoHundredDayAverage : null,
  })).filter(r => r.price != null);
  const adv = rows.filter(r => r.chgPct > 0).length, dec = rows.filter(r => r.chgPct < 0).length;
  return { index: idx, total: list.length, rows, adv, dec, unch: rows.length - adv - dec, above200: rows.filter(r => r.above200).length, missing: list.filter(s => !rows.some(r => r.symbol === s)) };
}
function searchIndices(q) {
  const s = q.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s.length < 2) return [];
  const exact = INDICES.filter(([sym, , al]) => al.includes(s) || sym.toLowerCase() === s);
  const part = INDICES.filter(x => !exact.includes(x) && (x[1].toLowerCase().includes(s) || x[2].some(a => a.startsWith(s))));
  return [...exact, ...part].map(([symbol, name]) => ({ symbol, ex: 'IDX', name }));
}
async function search(q) {
  const idx = searchIndices(q);
  if (idx.length && INDICES.some(x => x[2].includes(q.trim().toLowerCase().replace(/\s+/g, ' ')))) return idx; // clear index name: show indices only
  const res = await searchStocks(q);
  return [...idx, ...res];
}
async function searchStocks(q) {
  const alias = ALIASES[q.trim().toLowerCase()];
  if (alias) { const r = await searchOnce(alias); const exact = r.filter(x => x.symbol === alias); if (exact.length) return [...exact, ...r.filter(x => x.symbol !== alias)]; }
  const tries = [q];
  if (/^[A-Za-z]{6,}$/.test(q)) {
    for (const w of ['TATA', 'BAJAJ', 'ADANI', 'HINDUSTAN', 'HDFC', 'ICICI', 'BHARAT', 'INDIAN', 'MAHINDRA', 'RELIANCE', 'JSW', 'GODREJ'])
      if (q.toUpperCase().startsWith(w) && q.length > w.length) tries.push(w + ' ' + q.slice(w.length));
    for (let n = q.length - 2; n >= 5; n -= 2) tries.push(q.slice(0, n));
  }
  for (const t of tries) { const r = await searchOnce(t); if (r.length) return r; }
  return [];
}
async function searchOnce(q) {
  // search works without the Yahoo login, so it also works on Render
  const j = await yget(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=15&newsCount=0`, 10 * 60e3, false);
  return (j.quotes || []).filter(x => /\.(NS|BO)$/.test(x.symbol) && x.quoteType === 'EQUITY').map(x => ({ symbol: x.symbol.replace(/\.(NS|BO)$/, ''), ex: x.symbol.endsWith('.BO') ? 'BO' : 'NS', name: x.shortname || x.longname }));
}

// ---------------- Live stream (har second) ----------------
// One shared poller: every second it fetches all symbols any open panel is watching
// (one batched request), then pushes each panel its own symbols over Server-Sent Events.
const clients = new Set();
let pollDelay = 1000, polling = false;
async function pollLoop() {
  if (polling) return; polling = true;
  while (clients.size) {
    const syms = [...new Set([...clients].flatMap(c => c.symbols))];
    try {
      const q = await quotes(syms, 900);
      const map = new Map(q.map(x => [x.symbol, {
        symbol: x.symbol, name: x.shortName, price: x.regularMarketPrice, chg: x.regularMarketChange, chgPct: x.regularMarketChangePercent,
        high: x.regularMarketDayHigh, low: x.regularMarketDayLow, open: x.regularMarketOpen, prev: x.regularMarketPreviousClose,
        vol: x.regularMarketVolume, avgVol: x.averageDailyVolume3Month, time: x.regularMarketTime, state: x.marketState,
        bid: x.bid, ask: x.ask, wk52h: x.fiftyTwoWeekHigh, wk52l: x.fiftyTwoWeekLow,
      }]));
      const now = Date.now();
      for (const c of clients) c.res.write(`data: ${JSON.stringify({ t: now, every: pollDelay, quotes: c.symbols.map(s => map.get(s)).filter(Boolean) })}\n\n`);
      pollDelay = 1000;
    } catch (e) {
      // Yahoo rate-limit / network issue: slow down instead of hammering it
      pollDelay = Math.min(pollDelay * 2, 15000);
      for (const c of clients) c.res.write(`data: ${JSON.stringify({ t: Date.now(), every: pollDelay, error: e.message })}\n\n`);
    }
    await new Promise(r => setTimeout(r, pollDelay));
  }
  polling = false;
}
function stream(req, res, symbols) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const c = { res, symbols: symbols.slice(0, 100) };
  clients.add(c); req.on('close', () => clients.delete(c));
  pollLoop();
}

// ---------------- HTTP ----------------
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/analyze') return send(res, 200, await analyze(u.searchParams.get('symbol') || 'RELIANCE', u.searchParams.get('ex') || 'NS'));
    if (u.pathname === '/api/indices') return send(res, 200, await indices());
    if (u.pathname === '/api/screener') return send(res, 200, await screener(u.searchParams.get('ex') || 'NS'));
    if (u.pathname === '/api/finder') return send(res, 200, await finder());
    if (u.pathname === '/api/members') return send(res, 200, await members((u.searchParams.get('index') || '').toUpperCase()));
    if (u.pathname === '/api/stream') return stream(req, res, (u.searchParams.get('symbols') || '').split(',').map(s => s.trim()).filter(Boolean));
    if (u.pathname === '/api/search') return send(res, 200, await search(u.searchParams.get('q') || ''));
    const f = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
    // Look in public/ first; also accept index.html uploaded next to server.mjs (common GitHub upload mistake).
    let fp = path.join(DIR, 'public', path.normalize(f).replace(/^(\.\.[\\/])+/, ''));
    if (!fs.existsSync(fp) && f === 'index.html') fp = path.join(DIR, 'public', 'index.html');
    if (!fs.existsSync(fp) && f === 'index.html' && fs.existsSync(path.join(DIR, 'index.html'))) fp = path.join(DIR, 'index.html');
    if ((fp.startsWith(path.join(DIR, 'public')) || fp === path.join(DIR, 'index.html')) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp); res.writeHead(200, { 'Content-Type': { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream' });
      return fs.createReadStream(fp).pipe(res);
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { console.error(e); send(res, 500, { error: e.message }); }
}).listen(PORT, () => console.log(`Stock Analyzer chal raha hai: http://localhost:${PORT}`));
