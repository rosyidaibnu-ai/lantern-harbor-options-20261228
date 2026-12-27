// Lantern Harbor Options — live bot for predicted-options-all-week-01 (Node 22+, stdlib only).
//
// Scoring is MPPM(gamma=10) over five NYSE-day splits, paid only above the cash
// par (MPPM > 0). Gamma 10 punishes variance roughly five times harder than it
// rewards mean return, so this bot is built to be boring on purpose:
//
//   * No lottery tickets. Only deep in-the-money, far-from-expiry single legs
//     (Deribit BTC/ETH USDC options expiring 29 Jan 2027, traded 24/7, plus US
//     listed ETF options expiring on/after 15 Jan 2027 during the NYSE regular
//     session). Deep ITM means most of the premium is intrinsic value: delta is
//     high, time-value bleed and implied-vol exposure are small, and the quoted
//     spread is a small fraction of the premium.
//   * At least one US listed option is always part of the plan: a window whose
//     fills are all Deribit is signed on a 365-day UTC grid that this race's
//     252-period annualisation does not suit.
//   * Exposure is budgeted in delta, not premium. Total delta notional is capped
//     near 36% of equity; premium tied up per position stays under ~8% of equity
//     and under ~25% in total (in practice near 11%). One order never opens more
//     than the venue's 25%-of-equity limit, and clips are far below it.
//   * Direction comes from a slow daily trend read (EMA12 vs EMA26 plus 5-day
//     momentum) per underlying: long calls in an uptrend, long puts in a
//     downtrend, half size when the trend is faint. Long options only — maximum
//     loss on any leg is the premium paid, so there is no liquidation path.
//   * Entries are staged in three clips per crypto sleeve (and one contract per
//     US sleeve), spaced in time, which also clears the >=10 window-fills gate
//     together with the staged exits. Take-profit / stop-loss are set on premium
//     (+20% / -14%), a strong trend flip exits, and everything is flattened well
//     before the 2027-01-04T21:30Z deadline (US legs first, while NYSE is open).
//   * Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a
//     persistent monotonic counter, so >=80% tagged orders is structural.
//
// Prices: predicted.gg serves no quotes. Deribit option quotes come from its
// public book-summary API (coin-denominated, converted at the index price);
// underlying daily closes and US spots come from Yahoo Finance's public chart
// API, and US option premia are estimated with Black-Scholes for sizing only
// (fills happen at the venue's ask/bid regardless). Instruments, minimum
// quantities and quantity steps are read from GET /v1/instruments.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex of submitted commit),
// PREDICTED_API_URL/CT_API_URL, DRY_RUN=1 (plan only, never orders), ONCE=1,
// POLL_INTERVAL_SEC (default 600), BOT_STATE (state file path).

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEADLINE = Date.parse('2027-01-04T21:30:00Z');
export const NO_NEW_ENTRIES = Date.parse('2027-01-04T14:00:00Z');
export const FLATTEN_US = Date.parse('2027-01-04T19:00:00Z');
export const FLATTEN_ALL = Date.parse('2027-01-04T20:00:00Z');
export const DELTA_BUDGET = 0.36;          // max total delta notional / equity
export const MAX_PREMIUM_PER_POS = 0.08;   // max premium tied up per position
export const MAX_PREMIUM_TOTAL = 0.25;     // max premium tied up overall
export const MAX_SPREAD_FRAC = 0.04;       // skip Deribit quotes wider than 4% of mid
export const TAKE_PROFIT = 0.20;           // premium gain that banks a leg
export const STOP_LOSS = -0.14;            // premium loss that cuts a leg
export const CLIPS = 3;                    // staged clips per crypto sleeve
export const CLIP_SPACING_MS = 20 * 60 * 1000;
const NYSE_HOLIDAYS = new Set(['2027-01-01']);
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

// Sleeves: delta share of equity at full signal, and how to reach the venue.
export const SLEEVES = [
  { key: 'btc', kind: 'deribit', underlying: 'BTC-USD', yahoo: 'BTC-USD', deltaShare: 0.13, clips: CLIPS },
  { key: 'eth', kind: 'deribit', underlying: 'ETH-USD', yahoo: 'ETH-USD', deltaShare: 0.08, clips: CLIPS },
  { key: 'iwm', kind: 'us', underlying: 'IWM', yahoo: 'IWM', deltaShare: 0.15, clips: 1, iv: 0.22 },
  { key: 'tlt', kind: 'us', underlying: 'TLT', yahoo: 'TLT', deltaShare: 0.09, clips: 1, iv: 0.12 },
  { key: 'hyg', kind: 'us', underlying: 'HYG', yahoo: 'HYG', deltaShare: 0.08, clips: 1, iv: 0.10 },
];

// ---------- pure helpers (unit-tested in bot.test.mjs) ----------

export function tagFor(commit8, n) {
  return `mf1.${String(commit8).toLowerCase()}.${n}`;
}

/** Round a quantity down to the instrument step; returns a decimal string. */
export function floorToStep(qty, step) {
  if (!(qty > 0) || !(step > 0)) return '0';
  const units = Math.floor(qty / step + 1e-9);
  const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
  return (units * step).toFixed(Math.min(decimals, 8)).replace(/\.?0+$/, '') || '0';
}

export function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

/**
 * Slow trend read from daily closes. Returns {direction: +1|-1, strength: 0.5..1}
 * or null without enough history. Faint trends still trade at half size: cash
 * scores exactly par, and par does not pay.
 */
export function trendSignal(closes) {
  const clean = (closes ?? []).filter((x) => Number.isFinite(x) && x > 0);
  if (clean.length < 27) return null;
  const fast = ema(clean, 12);
  const slow = ema(clean, 26);
  const mom5 = clean[clean.length - 1] / clean[clean.length - 6] - 1;
  const score = (fast - slow) / slow + 0.5 * mom5;
  const strength = Math.min(1, 0.5 + Math.abs(score) * 12);
  return { direction: score >= 0 ? 1 : -1, strength, score };
}

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}

/** Black-Scholes premium + delta estimate for sizing US listed legs. */
export function bsEstimate(spot, strike, years, iv, type, rate = 0.04) {
  if (!(spot > 0) || !(strike > 0) || !(years > 0) || !(iv > 0)) return null;
  const vol = iv * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (rate + iv * iv / 2) * years) / vol;
  const d2 = d1 - vol;
  if (type === 'call') {
    return {
      premium: spot * normCdf(d1) - strike * Math.exp(-rate * years) * normCdf(d2),
      delta: normCdf(d1),
    };
  }
  return {
    premium: strike * Math.exp(-rate * years) * normCdf(-d2) - spot * normCdf(-d1),
    delta: normCdf(d1) - 1,
  };
}

/** Intrinsic value of a leg at the current spot. */
export function intrinsic(spot, strike, type) {
  return type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
}

/**
 * Pick the deep-ITM contract for a direction from candidate rows
 * {symbol, strike, type, premium, delta, spreadFrac}. Calls want strike well
 * below spot, puts well above; time value must be a small share of premium and
 * the spread (when known) tight. Returns the best row or null.
 */
export function pickContract(rows, spot, direction, equity = null) {
  const type = direction >= 0 ? 'call' : 'put';
  const scored = [];
  for (const r of rows ?? []) {
    if (r.type !== type || !(r.premium > 0) || !(r.strike > 0)) continue;
    const moneyness = r.strike / spot;
    if (type === 'call' && (moneyness < 0.62 || moneyness > 0.90)) continue;
    if (type === 'put' && (moneyness < 1.10 || moneyness > 1.45)) continue;
    // One unit must respect the per-position premium cap (binds for US contracts).
    if (equity && r.premium * (r.multiplier ?? 1) > equity * MAX_PREMIUM_PER_POS) continue;
    const tv = r.premium - intrinsic(spot, r.strike, type);
    const tvFrac = tv / r.premium;
    if (tvFrac > 0.35 || tv < -0.06 * r.premium) continue; // deep-ITM puts can quote a touch under intrinsic
    if (r.spreadFrac != null && r.spreadFrac > MAX_SPREAD_FRAC) continue;
    const deltaAbs = Math.abs(r.delta ?? (type === 'call' ? 0.9 : -0.9));
    if (deltaAbs < 0.72) continue;
    // Prefer high delta, low time-value share, tight spread.
    const score = -1.5 * Math.abs(deltaAbs - 0.92) - 0.8 * Math.max(0, tvFrac) - 2 * (r.spreadFrac ?? 0.01);
    scored.push({ ...r, tvFrac, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0] ?? null;
}

/**
 * Quantity for a sleeve clip: aim at the sleeve's delta share of equity,
 * never tying up more than the per-position premium cap, respecting the
 * instrument minimum/step. Returns a decimal string ('0' = skip).
 */
export function clipQty({ equity, deltaShare, strength, spot, premium, delta, multiplier, minQty, step, clipsLeft, targetQty }) {
  const wantDeltaNotional = equity * deltaShare * strength;
  const byDelta = wantDeltaNotional / (Math.abs(delta) * spot * multiplier);
  const byPremium = (equity * MAX_PREMIUM_PER_POS) / (premium * multiplier);
  const total = Math.min(byDelta, byPremium);
  const clip = targetQty != null ? targetQty / Math.max(1, clipsLeft) : total / Math.max(1, clipsLeft);
  const text = floorToStep(clip, step);
  return Number(text) >= minQty ? text : '0';
}

/** Exit decision for an open leg. Returns 'take-profit'|'stop-loss'|'flatten'|null. */
export function exitReason({ avgPremium, markPremium, now, kind, trendFlip }) {
  if (kind === 'us' && now >= FLATTEN_US) return 'flatten';
  if (now >= FLATTEN_ALL) return 'flatten';
  if (avgPremium > 0 && markPremium > 0) {
    const ret = markPremium / avgPremium - 1;
    if (ret >= TAKE_PROFIT) return 'take-profit';
    if (ret <= STOP_LOSS) return 'stop-loss';
  }
  if (trendFlip) return 'trend-flip';
  return null;
}

/** NYSE regular session check (Mon-Fri 09:30-16:00 America/New_York, holidays out). */
export function nyseOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  if (NYSE_HOLIDAYS.has(day)) return false;
  if (['Sat', 'Sun'].includes(get('weekday'))) return false;
  const mins = Number(get('hour')) % 24 * 60 + Number(get('minute'));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

// ---------- IO ----------

async function fetchJson(url, { headers = {}, timeout = 20_000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeout) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return { status: res.status, body };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function api(state, path, init = {}) {
  const isGet = !init.method || init.method === 'GET';
  let lastErr;
  for (let attempt = 0; attempt < (isGet ? 4 : 1); attempt++) {
    try { return await apiOnce(state, path, init); }
    catch (err) {
      lastErr = err;
      if (!/fetch failed|HTTP (429|5\d\d)/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function apiOnce(state, path, init = {}) {
  const res = await fetch(`${state.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

/** Paginate GET /v1/instruments for one underlying, stopping past the target expiries. */
async function listInstruments(state, underlying, stopAfter = '2027-03-01') {
  const cachePath = join(dirname(state.statePath), '.instruments-cache.json');
  let cache = {};
  try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch { /* no cache yet */ }
  const hit = cache[underlying];
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000 && Array.isArray(hit.items)) return hit.items;
  const out = [];
  let cursor = null;
  for (let page = 0; page < 14; page++) {
    const q = new URLSearchParams({ asset_class: 'option', underlying, limit: '500' });
    if (cursor) q.set('cursor', cursor);
    const doc = await api(state, `/v1/instruments?${q}`);
    const items = doc.items ?? [];
    out.push(...items);
    cursor = doc.next_cursor ?? null;
    const lastExp = items[items.length - 1]?.expiration ?? '';
    if (!cursor || !items.length || lastExp > stopAfter) break;
  }
  // Note: `tradable` is false for every US listed contract while NYSE is closed,
  // so it must not filter the list; the session check gates US orders instead.
  const items = out.filter((x) => x.close_only !== true);
  cache[underlying] = { at: Date.now(), items };
  try { writeFileSync(cachePath, JSON.stringify(cache)); } catch { /* cache is best-effort */ }
  return items;
}

/** Daily closes + spot from Yahoo's public chart API. */
async function yahooDaily(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const { status, body } = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const result = body?.chart?.result?.[0];
  if (status !== 200 || !result) throw new Error(`Yahoo chart HTTP ${status} for ${symbol}`);
  const closes = (result.indicators?.quote?.[0]?.close ?? []).filter((x) => Number.isFinite(x) && x > 0);
  const spot = Number(result.meta?.regularMarketPrice) || closes[closes.length - 1];
  return { closes, spot };
}

/** Deribit public book summary for one currency, keyed by instrument name. */
async function deribitBook(currency) {
  const url = `https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${currency}&kind=option`;
  const { status, body } = await fetchJson(url);
  if (status !== 200 || !Array.isArray(body?.result)) {
    throw new Error(`Deribit book summary HTTP ${status} for ${currency}`);
  }
  return new Map(body.result.map((r) => [r.instrument_name, r]));
}

// BTC_USDC-29JAN27-35000-C (predicted.gg) <-> BTC-29JAN27-35000-C (Deribit public)
export function deribitName(predictedSymbol) {
  return predictedSymbol.replace('_USDC-', '-');
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fall through */ }
  }
  // Counter starts at epoch seconds so a lost state file can never reuse an id.
  return { seq: Math.floor(Date.now() / 1000), legs: {}, clipsDone: {}, lastClipAt: {}, fills: 0 };
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

async function placeOrder(state, order) {
  state.book.seq += 1;
  const clientOrderId = tagFor(state.commit8, state.book.seq);
  if (!state.dryRun) saveState(state.statePath, state.book); // persist counter before sending
  const req = { client_order_id: clientOrderId, asset_class: 'option', type: 'market', time_in_force: 'day', ...order };
  if (state.dryRun) {
    console.log(`[dry] would ${req.side} ${req.qty} ${req.symbol} id=${clientOrderId}`);
    return { dry: true, clientOrderId };
  }
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(req) });
  const status = accepted.order?.status ?? 'accepted';
  console.log(`[${new Date().toISOString()}] ${req.side} ${req.qty} ${req.symbol} id=${clientOrderId} status=${status}`);
  state.book.fills += 1;
  saveState(state.statePath, state.book);
  return { accepted, clientOrderId, status };
}

async function tick(state) {
  const now = Date.now();
  const [account, posDoc] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), p]));
  console.log(`[${new Date(now).toISOString()}] equity=${equity.toFixed(2)} open=${positions.size} dry=${state.dryRun} nyse=${nyseOpen(new Date(now))}`);

  // Market data, fetched once per tick and shared across sleeves.
  const books = {};
  for (const cur of ['BTC', 'ETH']) {
    try { books[cur] = await deribitBook(cur); }
    catch (err) { console.warn(`deribit ${cur}: ${err.message}`); books[cur] = state.lastBooks[cur] ?? new Map(); }
    state.lastBooks[cur] = books[cur];
  }
  const daily = {};
  for (const sleeve of SLEEVES) {
    try { daily[sleeve.key] = await yahooDaily(sleeve.yahoo); }
    catch (err) { console.warn(`yahoo ${sleeve.yahoo}: ${err.message}`); }
  }

  // Candidate rows per sleeve from the live instrument list.
  const plans = [];
  for (const sleeve of SLEEVES) {
    const data = daily[sleeve.key];
    if (!data) continue;
    const signal = trendSignal(data.closes);
    if (!signal) { console.warn(`${sleeve.key}: not enough daily history`); continue; }
    let instruments;
    try { instruments = await listInstruments(state, sleeve.underlying, sleeve.kind === 'deribit' ? '2027-01-29' : '2027-02-19'); }
    catch (err) { console.warn(`${sleeve.key} instruments: ${err.message}`); continue; }
    const type = signal.direction >= 0 ? 'call' : 'put';
    const rows = [];
    for (const ins of instruments) {
      if (ins.option_type !== type) continue;
      const strike = Number(ins.strike);
      if (sleeve.kind === 'deribit') {
        if (!ins.symbol.includes('29JAN27')) continue; // far expiry: minimal theta
        const q = books[sleeve.underlying.slice(0, 3)]?.get(deribitName(ins.symbol));
        if (!q) continue;
        const spot = Number(q.underlying_price) || data.spot;
        const bid = Number(q.bid_price) * spot;
        const ask = Number(q.ask_price) * spot;
        if (!(bid > 0) || !(ask > bid)) continue;
        const mid = (bid + ask) / 2;
        const est = bsEstimate(spot, strike, 32 / 365, sleeve.key === 'btc' ? 0.55 : 0.65, type);
        rows.push({
          symbol: ins.symbol, strike, type, premium: mid, ask, bid,
          spreadFrac: (ask - bid) / mid, delta: est?.delta ?? (type === 'call' ? 0.9 : -0.9),
          minQty: Number(ins.min_qty), step: Number(ins.qty_increment || ins.min_qty),
          multiplier: Number(ins.multiplier || 1), spot, expiry: ins.expiration,
        });
      } else {
        if (ins.expiration < '2027-01-15' || ins.expiration > '2027-02-19') continue;
        const years = Math.max(1, (Date.parse(ins.expiration) - now) / 86400000) / 365;
        const est = bsEstimate(data.spot, strike, years, sleeve.iv, type);
        if (!est) continue;
        rows.push({
          symbol: ins.symbol, strike, type, premium: est.premium, ask: est.premium, bid: est.premium,
          spreadFrac: null, delta: est.delta,
          minQty: Number(ins.min_qty), step: Number(ins.qty_increment || 1),
          multiplier: Number(ins.multiplier || 100), spot: data.spot, expiry: ins.expiration,
        });
      }
    }
    const pick = pickContract(rows, data.spot, signal.direction, equity);
    plans.push({ sleeve, signal, spot: data.spot, pick });
    console.log(`${sleeve.key}: spot=${data.spot} trend=${signal.direction > 0 ? 'up' : 'down'} strength=${signal.strength.toFixed(2)} pick=${pick ? `${pick.symbol} premium~${pick.premium.toFixed(2)} delta=${pick.delta.toFixed(2)} spread=${pick.spreadFrac == null ? 'n/a' : (pick.spreadFrac * 100).toFixed(2) + '%'}` : 'none'}`);
  }

  // US sleeve choice: prefer the smaller-delta ETF legs (TLT/HYG) so the US
  // fill required for the NYSE grid does not blow the delta budget; fall back
  // to IWM alone. Crypto targets shrink if the US leg is oversized.
  const usPlans = plans.filter((p) => p.sleeve.kind === 'us' && p.pick);
  const smallUs = usPlans.filter((p) => p.sleeve.key !== 'iwm');
  const chosenUs = smallUs.length ? smallUs : usPlans.filter((p) => p.sleeve.key === 'iwm');
  const usDelta = chosenUs.reduce((sum, p) => sum + Math.abs(p.pick.delta) * p.spot * p.pick.multiplier, 0) / equity;
  const cryptoScale = Math.max(0.35, Math.min(1, (DELTA_BUDGET - Math.min(usDelta, 0.20)) / 0.21));

  // --- exits first ---
  for (const [symbol, leg] of Object.entries(state.book.legs)) {
    const pos = positions.get(symbol);
    const qty = Number(pos?.qty ?? 0);
    if (!(qty > 0)) { delete state.book.legs[symbol]; continue; }
    const plan = plans.find((p) => p.sleeve.key === leg.sleeve);
    const trendFlip = plan && Math.abs(plan.signal.score) > 0.01 &&
      ((leg.type === 'call' && plan.signal.direction < 0) || (leg.type === 'put' && plan.signal.direction > 0));
    const mark = Number(pos.mark_price) || leg.lastMark || leg.avgPremium;
    const reason = exitReason({ avgPremium: leg.avgPremium, markPremium: mark, now, kind: leg.kind, trendFlip });
    if (!reason) continue;
    if (leg.kind === 'us' && !nyseOpen(new Date(now)) && now < FLATTEN_US) continue;
    console.log(`exit ${symbol}: ${reason} qty=${pos.qty} avg=${leg.avgPremium} mark=${mark}`);
    try {
      await placeOrder(state, { symbol, side: 'sell', qty: String(pos.qty) });
      if (!state.dryRun) { delete state.book.legs[symbol]; state.book.clipsDone[leg.sleeve] = 99; }
    } catch (err) { console.warn(`exit ${symbol} refused: ${err.message}`); }
  }

  // --- staged entries ---
  if (now >= NO_NEW_ENTRIES) { console.log('no new entries: inside the flatten window'); return; }
  let premiumTied = Object.values(state.book.legs)
    .reduce((sum, leg) => sum + leg.avgPremium * leg.qty * leg.multiplier, 0);
  for (const plan of plans) {
    const { sleeve, signal, pick } = plan;
    if (!pick) continue;
    if (sleeve.kind === 'us' && !chosenUs.includes(plan)) continue;
    if (sleeve.kind === 'us' && !nyseOpen(new Date(now))) { console.log(`${sleeve.key}: NYSE closed, waiting`); continue; }
    const done = state.book.clipsDone[sleeve.key] ?? 0;
    if (done >= sleeve.clips) continue;
    const lastAt = state.book.lastClipAt[sleeve.key] ?? 0;
    if (now - lastAt < CLIP_SPACING_MS && done > 0) continue;
    const scale = sleeve.kind === 'deribit' ? cryptoScale : 1;
    const qtyText = sleeve.kind === 'us'
      ? String(pick.minQty) // one contract: granularity is the risk control
      : clipQty({
          equity, deltaShare: sleeve.deltaShare * scale, strength: signal.strength,
          spot: plan.spot, premium: pick.ask, delta: pick.delta, multiplier: pick.multiplier,
          minQty: pick.minQty, step: pick.step, clipsLeft: sleeve.clips - done,
          targetQty: state.book.legs[pick.symbol]?.targetQty,
        });
    const qty = Number(qtyText);
    if (!(qty >= pick.minQty)) { console.log(`${sleeve.key}: clip below minimum, skipping`); continue; }
    const clipPremium = qty * pick.ask * pick.multiplier;
    if (clipPremium > equity * 0.25) { console.log(`${sleeve.key}: clip over 25% order cap, skipping`); continue; }
    if (premiumTied + clipPremium > equity * MAX_PREMIUM_TOTAL) { console.log(`${sleeve.key}: premium budget full`); continue; }
    console.log(`entry ${sleeve.key}: buy ${qtyText} ${pick.symbol} premium~${clipPremium.toFixed(0)} clip ${done + 1}/${sleeve.clips}`);
    try {
      await placeOrder(state, { symbol: pick.symbol, side: 'buy', qty: qtyText });
    } catch (err) {
      console.warn(`entry ${sleeve.key} refused: ${err.message}`);
      continue;
    }
    premiumTied += clipPremium;
    if (!state.dryRun) {
      const leg = state.book.legs[pick.symbol] ?? {
        sleeve: sleeve.key, kind: sleeve.kind, type: pick.type, qty: 0,
        avgPremium: 0, multiplier: pick.multiplier,
        targetQty: sleeve.kind === 'deribit' ? qty * sleeve.clips : qty,
      };
      leg.avgPremium = (leg.avgPremium * leg.qty + pick.ask * qty) / (leg.qty + qty);
      leg.qty += qty;
      leg.lastMark = pick.premium;
      state.book.legs[pick.symbol] = leg;
      state.book.clipsDone[sleeve.key] = done + 1;
      state.book.lastClipAt[sleeve.key] = now;
      saveState(state.statePath, state.book);
    }
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  const here = dirname(fileURLToPath(import.meta.url));
  const statePath = process.env.BOT_STATE?.trim() || join(here, '.bot-state.json');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath,
    book: loadState(statePath),
    lastBooks: {},
  };
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '600'));
  console.log(`Lantern Harbor Options bot: commit8=${commit8} dry=${state.dryRun} poll=${pollSec}s deadline=2027-01-04T21:30Z`);
  while (true) {
    try { await tick(state); }
    catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
