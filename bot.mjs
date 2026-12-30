// Harbor Spot Trend — conservative spot-only, long-only crypto trend bot
// for the make.fun "predicted-crypto-week-02" race on predicted.gg.
//
// Strategy in one paragraph: every poll, pull 1h closes for BTC/ETH/SOL/
// XRP/LINK (Binance Vision primary, Hyperliquid fallback), score each coin
// with a multi-horizon momentum z-score (24h/72h/168h log returns divided
// by realised hourly vol), and hold only coins whose composite signal is
// clearly positive. Position size is vol-scaled, capped at 10% of equity
// per coin and 30% gross, and built in three tranches so one bad tick
// never commits the full target. A -3% stop per position (with a 24h
// cooldown) and a soft drawdown brake (peak-to-trough > 1.5% halves
// targets for 48h and resets the peak — deliberately NOT a permanent
// halt, so the bot can always recover and keep trading) bound the loss.
// Everything is flattened two hours before the race deadline, and an
// activity floor places small round-trips late in the window if fills
// are below the race minimum. Paper trading only; no real money moves.
//
// Env: CT_API_KEY (required unless --selftest), RACE_COMMIT8 (order tag),
// STATE_FILE, POLL_SEC (default 180), DRY_RUN=1, ONCE=1.
// Usage: node bot.mjs [--selftest]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const API = 'https://api.predicted.gg/v1';
const SYMBOLS = ['BTC', 'ETH', 'SOL', 'XRP', 'LINK'];
const RACE_END_MS = Date.parse('2027-01-04T21:54:00Z');
const FLATTEN_BEFORE_MS = 2 * 3600e3; // all flat 2h before the deadline
const GROSS_CAP = 0.30;               // max total exposure / equity
const PER_COIN_CAP = 0.10;            // max single-coin weight
const SIGNAL_THRESHOLD = 0.35;        // composite z below this = stay flat;
                                      // 0.35 (not 0.30) keeps the spot book
                                      // out of marginal chop where spread
                                      // and fees eat the whole edge
const TRANCHES = 3;                   // build a target over >= 3 ticks
const STOP_LOSS = -0.03;              // per-position stop vs avg cost
const COOLDOWN_MS = 24 * 3600e3;      // no re-entry after a stop
const DD_TRIGGER = 0.015;             // peak drawdown that trips the brake
const DD_HALVE_MS = 48 * 3600e3;      // brake duration, then peak resets
const MIN_TRADE_USD = 100;            // ignore dust rebalances; on a
                                      // ~$100k paper account anything
                                      // smaller is noise, not signal
const FLOOR_TRADE_USD = 150;          // activity-floor round-trip size
const MIN_FILLS = 10;                 // race hard gate
const HTTP_TIMEOUT_MS = 15_000;

const env = process.env;
const DRY_RUN = env.DRY_RUN === '1';
const ONCE = env.ONCE === '1';
const POLL_SEC = Math.max(30, Number(env.POLL_SEC || 180));
const COMMIT8 = (env.RACE_COMMIT8 || 'dev00000').slice(0, 8);
const STATE_FILE = env.STATE_FILE || './state.json';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---------------------------------------------------------------- state
function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { seq: 0, peakEquity: 0, halveUntil: 0, cooldownUntil: {},
             startedAt: Date.now(), fillsSeen: 0, floorSymbol: null,
             flattened: false, halted402: false };
  }
}
function saveState(s) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
  } catch (e) { log('state save failed:', e.message); }
}

// ------------------------------------------------------------ pure math
// Hourly log-return volatility from a close series.
export function hourlyVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 10) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(varr);
}

// Composite momentum z: 24h/72h/168h log returns, each normalised by
// vol*sqrt(horizon) so horizons are comparable, weighted toward recent.
export function momentumZ(closes) {
  const vol = hourlyVol(closes);
  if (!vol || vol <= 0 || closes.length < 30) return null;
  const last = closes[closes.length - 1];
  const horizons = [[24, 0.5], [72, 0.3], [168, 0.2]];
  let num = 0, den = 0;
  for (const [h, w] of horizons) {
    if (closes.length > h && closes[closes.length - 1 - h] > 0) {
      const ret = Math.log(last / closes[closes.length - 1 - h]);
      num += w * (ret / (vol * Math.sqrt(h)));
      den += w;
    }
  }
  if (!den) return null;
  return { z: num / den, vol, last };
}

// Target weight for one coin from its signal. Weak signal = flat (the
// long-only spot book earns nothing by forcing trades in chop). Stronger
// signal and lower vol both argue for more size, hard-capped per coin.
export function targetWeight(z, vol) {
  if (z == null || z < SIGNAL_THRESHOLD) return 0;
  const strength = 0.04 + 0.05 * (z - SIGNAL_THRESHOLD);
  const volScale = clamp(0.006 / Math.max(vol, 1e-6), 0.4, 1.25);
  return clamp(strength * volScale, 0, PER_COIN_CAP);
}

// Scale a weight map down proportionally if it breaches the gross cap.
export function applyGrossCap(weights, cap = GROSS_CAP) {
  const gross = Object.values(weights).reduce((a, b) => a + b, 0);
  if (gross <= cap || gross === 0) return { ...weights };
  const k = cap / gross;
  return Object.fromEntries(Object.entries(weights).map(([s, w]) => [s, w * k]));
}

// Sell quantity text: floor to 6 decimals so a partial sell never asks
// for more than we hold. Full closes bypass this and use the venue's
// exact qty string instead.
export function floorQtyStr(qty) {
  const floored = Math.floor(qty * 1e6) / 1e6;
  return floored.toFixed(6).replace(/\.?0+$/, '') || '0';
}

export function orderTag(commit8, n) {
  return `mf1.${commit8}.${n}`;
}

// Soft drawdown brake: tripping halves targets for a while and resets
// the peak, so the bot de-risks without ever locking itself out.
export function drawdownBrake(state, equity, now) {
  if (equity > state.peakEquity) state.peakEquity = equity;
  if (state.peakEquity > 0 && equity < state.peakEquity * (1 - DD_TRIGGER)
      && now >= state.halveUntil) {
    state.halveUntil = now + DD_HALVE_MS;
    state.peakEquity = equity; // reset: recovery is measured from here
    return true;
  }
  return false;
}

// ----------------------------------------------------------------- http
async function httpJson(url, opts = {}, retries = 0) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep raw */ }
      if (r.status === 402) {
        const e = new Error('HTTP 402 payment required');
        e.status = 402; e.body = body;
        throw e;
      }
      if (!r.ok) {
        const e = new Error(`HTTP ${r.status} ${url.split('?')[0]}: ${text.slice(0, 200)}`);
        e.status = r.status; e.body = body;
        // 4xx will not fix itself by hammering; only retry 5xx/network.
        if (r.status < 500) throw e;
        lastErr = e;
      } else {
        return body;
      }
    } catch (e) {
      if (e.status && e.status < 500) throw e;
      lastErr = e;
    }
    if (attempt < retries) await sleep(1000 * 2 ** attempt);
  }
  throw lastErr;
}

const authHeaders = () => ({
  authorization: `Bearer ${env.CT_API_KEY}`,
  'content-type': 'application/json',
});

// ------------------------------------------------------------- market data
async function binanceCloses(coin) {
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1h&limit=200`;
  const rows = await httpJson(url, {}, 1);
  return rows.map((r) => Number(r[4])).filter((x) => x > 0);
}

async function hyperliquidCloses(coin) {
  const now = Date.now();
  const body = await httpJson('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: now - 200 * 3600e3, endTime: now } }),
  }, 1);
  return body.map((c) => Number(c.c)).filter((x) => x > 0);
}

// One coin failing must never crash the tick: return null and skip it.
async function closesFor(coin) {
  try {
    const c = await binanceCloses(coin);
    if (c.length >= 30) return c;
    throw new Error(`only ${c.length} binance closes`);
  } catch (e1) {
    try {
      const c = await hyperliquidCloses(coin);
      if (c.length >= 30) return c;
      throw new Error(`only ${c.length} hyperliquid closes`);
    } catch (e2) {
      log(`market data ${coin} failed: binance=${e1.message} hl=${e2.message}; skipping coin`);
      return null;
    }
  }
}

// ---------------------------------------------------------------- orders
async function placeOrder(state, order) {
  // Persist the bumped sequence BEFORE sending so a crash cannot reuse a
  // client_order_id; on an idempotency conflict, skip a number and retry
  // exactly once.
  for (let attempt = 0; attempt < 2; attempt++) {
    state.seq += 1;
    saveState(state);
    const tag = orderTag(COMMIT8, state.seq);
    const payload = { ...order, client_order_id: tag };
    if (DRY_RUN) {
      log('DRY would order', JSON.stringify(payload));
      return { dry: true, tag };
    }
    try {
      const res = await httpJson(`${API}/orders`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(payload),
      });
      log('order', tag, order.side, order.symbol,
          order.notional ? `$${order.notional}` : `qty ${order.qty}`,
          '->', res?.order?.status || 'accepted',
          'filled', res?.order?.filled_qty ?? '?');
      return res;
    } catch (e) {
      const msg = `${e.message} ${JSON.stringify(e.body || '')}`;
      if (/idempot/i.test(msg) && attempt === 0) {
        log('idempotency conflict on', tag, '; skipping a number and retrying once');
        continue;
      }
      throw e;
    }
  }
}

const buyUsd = (state, coin, usd) => placeOrder(state, {
  symbol: `${coin}-USD`, asset_class: 'crypto', side: 'buy',
  type: 'market', time_in_force: 'gtc', notional: usd.toFixed(2),
});
const sellQty = (state, coin, qtyStr) => placeOrder(state, {
  symbol: `${coin}-USD`, asset_class: 'crypto', side: 'sell',
  type: 'market', time_in_force: 'gtc', qty: qtyStr, position_effect: 'close',
});

// ------------------------------------------------------------------ tick
async function tick(state) {
  const now = Date.now();
  if (state.halted402) { log('halted after HTTP 402; idling, needs a human'); return; }

  const [account, posList] = await Promise.all([
    httpJson(`${API}/account`, { headers: authHeaders() }, 2),
    httpJson(`${API}/positions`, { headers: authHeaders() }, 2),
  ]);
  const equity = Number(account.equity);
  const cash = Number(account.cash);
  const positions = {};
  for (const p of posList.items || []) {
    if (p.asset_class === 'crypto' && Number(p.qty) !== 0) {
      positions[p.symbol.replace(/-USD$/, '')] = p;
    }
  }
  const posValue = (coin) => {
    const p = positions[coin];
    if (!p) return 0;
    if (p.market_value != null) return Number(p.market_value);
    return Number(p.qty) * Number(p.mark_price || p.avg_cost || 0);
  };

  // Fill count for the activity floor (fresh agent: all fills are ours).
  try {
    const fills = await httpJson(`${API}/fills?limit=200`, { headers: authHeaders() }, 1);
    const n = (fills.items || []).length;
    if (n > state.fillsSeen) state.fillsSeen = n;
  } catch (e) { log('fills fetch failed:', e.message); }

  const held = Object.keys(positions)
    .map((c) => `${c} $${posValue(c).toFixed(0)}`).join(' ') || 'flat';
  log(`tick equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} fills=${state.fillsSeen} held: ${held}`);

  // ---- final flatten -------------------------------------------------
  if (now >= RACE_END_MS - FLATTEN_BEFORE_MS) {
    for (const coin of Object.keys(positions)) {
      log('final flatten sell', coin, positions[coin].qty);
      await sellQty(state, coin, String(positions[coin].qty));
    }
    state.flattened = true;
    saveState(state);
    return;
  }

  // ---- drawdown brake ------------------------------------------------
  if (drawdownBrake(state, equity, now)) {
    log(`drawdown brake tripped: targets halved until ${new Date(state.halveUntil).toISOString()}, peak reset`);
  }
  const brakeK = now < state.halveUntil ? 0.5 : 1;

  // ---- signals -------------------------------------------------------
  const signals = {};
  await Promise.all(SYMBOLS.map(async (coin) => {
    const closes = await closesFor(coin);
    if (closes) signals[coin] = momentumZ(closes);
  }));
  let weights = {};
  for (const coin of SYMBOLS) {
    const s = signals[coin];
    weights[coin] = s ? targetWeight(s.z, s.vol) * brakeK : 0;
    if (now < (state.cooldownUntil[coin] || 0)) weights[coin] = 0;
  }
  weights = applyGrossCap(weights);
  log('signals', SYMBOLS.map((c) => {
    const s = signals[c];
    return s ? `${c} z=${s.z.toFixed(2)} w=${(weights[c] * 100).toFixed(1)}%` : `${c} n/a`;
  }).join(' '), brakeK < 1 ? '(brake on)' : '');

  // ---- stops first ---------------------------------------------------
  for (const coin of Object.keys(positions)) {
    const p = positions[coin];
    const mark = Number(p.mark_price || signals[coin]?.last || 0);
    const avg = Number(p.avg_cost || 0);
    if (mark > 0 && avg > 0 && mark / avg - 1 <= STOP_LOSS) {
      log(`stop-loss ${coin}: mark ${mark} vs avg ${avg} (${((mark / avg - 1) * 100).toFixed(2)}%); selling all, 24h cooldown`);
      await sellQty(state, coin, String(p.qty));
      state.cooldownUntil[coin] = now + COOLDOWN_MS;
      delete positions[coin];
      saveState(state);
    }
  }

  // ---- rebalance toward targets --------------------------------------
  for (const coin of SYMBOLS) {
    if (!signals[coin] && !positions[coin]) continue; // no data, no position
    const targetUsd = (weights[coin] || 0) * equity;
    const currentUsd = posValue(coin);
    const delta = targetUsd - currentUsd;
    if (Math.abs(delta) < MIN_TRADE_USD) continue;
    // Deadband: don't churn for small drift around a held target.
    if (targetUsd > 0 && currentUsd > 0 && Math.abs(delta) < 0.15 * targetUsd) continue;
    if (delta > 0) {
      // Tranche in: at most one tranche of the target per tick.
      const usd = Math.min(delta, Math.max(targetUsd / TRANCHES, MIN_TRADE_USD), cash * 0.98);
      if (usd >= MIN_TRADE_USD) await buyUsd(state, coin, usd);
    } else if (positions[coin]) {
      const p = positions[coin];
      if (targetUsd <= 0) {
        await sellQty(state, coin, String(p.qty)); // exact qty, full close
      } else {
        const price = Number(p.mark_price || signals[coin]?.last || 0);
        if (price > 0) {
          const qtyStr = floorQtyStr(Math.min(Number(p.qty), -delta / price));
          if (Number(qtyStr) > 0) await sellQty(state, coin, qtyStr);
        }
      }
    }
  }

  // ---- activity floor --------------------------------------------------
  // The race needs >= 10 fills. If the strategy has been too quiet, do
  // small round-trips in a coin we do not hold: buy one tick, sell the
  // next. Thresholds tighten as the deadline approaches; the final
  // flatten above still wins in the last two hours.
  const msLeft = RACE_END_MS - now;
  const floorTarget = msLeft < 36 * 3600e3 ? MIN_FILLS + 2
    : msLeft < 72 * 3600e3 ? 6
    : now - state.startedAt > 24 * 3600e3 ? 2 : 0;
  if (state.fillsSeen < floorTarget) {
    if (state.floorSymbol && positions[state.floorSymbol]) {
      const coin = state.floorSymbol;
      log(`activity floor: selling round-trip ${coin} (fills ${state.fillsSeen}/${floorTarget})`);
      await sellQty(state, coin, String(positions[coin].qty));
      state.floorSymbol = null;
    } else {
      const coin = SYMBOLS.find((c) => !positions[c] && signals[c]) || 'BTC';
      log(`activity floor: buying $${FLOOR_TRADE_USD} ${coin} (fills ${state.fillsSeen}/${floorTarget})`);
      await buyUsd(state, coin, FLOOR_TRADE_USD);
      state.floorSymbol = coin;
    }
    saveState(state);
  }

  saveState(state);
}

// -------------------------------------------------------------- selftest
function selftest() {
  const assert = (cond, name) => {
    if (!cond) { console.error('SELFTEST FAIL:', name); process.exit(1); }
    console.log('ok -', name);
  };
  // Steady uptrend: +0.2%/h for 200h with tiny noise -> strong positive z.
  const up = Array.from({ length: 200 }, (_, i) => 100 * Math.exp(0.002 * i) * (1 + 0.0005 * Math.sin(i)));
  const sUp = momentumZ(up);
  assert(sUp && sUp.z > 1, `uptrend z positive (${sUp?.z.toFixed(2)})`);
  assert(targetWeight(sUp.z, sUp.vol) > 0, 'uptrend gets weight');
  assert(targetWeight(sUp.z, sUp.vol) <= PER_COIN_CAP, 'weight respects per-coin cap');
  // Downtrend and flat series must stay flat (long-only).
  const down = Array.from({ length: 200 }, (_, i) => 100 * Math.exp(-0.002 * i));
  assert(momentumZ(down).z < 0, 'downtrend z negative');
  assert(targetWeight(momentumZ(down).z, 0.005) === 0, 'downtrend weight zero');
  assert(targetWeight(0.1, 0.005) === 0, 'weak signal weight zero');
  // Higher vol -> smaller or equal size for the same signal.
  assert(targetWeight(1.0, 0.02) < targetWeight(1.0, 0.003), 'vol scaling shrinks size');
  // Gross cap scales proportionally and preserves ratios.
  const capped = applyGrossCap({ BTC: 0.1, ETH: 0.1, SOL: 0.1, XRP: 0.1, LINK: 0.1 });
  const gross = Object.values(capped).reduce((a, b) => a + b, 0);
  assert(Math.abs(gross - GROSS_CAP) < 1e-9, `gross cap holds (${gross.toFixed(3)})`);
  assert(Math.abs(capped.BTC - capped.ETH) < 1e-12, 'gross cap keeps ratios');
  // Quantity flooring never rounds up.
  assert(floorQtyStr(1.23456789) === '1.234567', 'floorQtyStr floors');
  assert(floorQtyStr(0.0000009) === '0', 'floorQtyStr dust to zero');
  assert(floorQtyStr(2500.5) === '2500.5', 'floorQtyStr trims zeros');
  // Order tag format.
  assert(/^mf1\.[0-9a-f]{8}\.\d+$/.test(orderTag('abcd1234', 7)), 'tag format mf1.<commit8>.<n>');
  // Drawdown brake trips once, halves, resets peak, does not lock forever.
  const st = { peakEquity: 100000, halveUntil: 0 };
  assert(drawdownBrake(st, 98400, 1000) === true, 'brake trips at -1.6%');
  assert(st.peakEquity === 98400, 'brake resets peak');
  assert(drawdownBrake(st, 98300, 2000) === false, 'brake does not re-trip while halved');
  assert(drawdownBrake(st, 96000, 1000 + DD_HALVE_MS + 1) === true, 'brake can trip again after expiry');
  // Short series is rejected, not crashed on.
  assert(momentumZ([1, 2, 3]) === null, 'short series -> null signal');
  console.log('SELFTEST PASS');
}

// ------------------------------------------------------------------ main
if (process.argv.includes('--selftest')) {
  selftest();
} else {
  if (!env.CT_API_KEY) { console.error('CT_API_KEY is required'); process.exit(1); }
  const state = loadState();
  log(`harbor-spot-trend start commit8=${COMMIT8} poll=${POLL_SEC}s dry=${DRY_RUN} once=${ONCE} seq=${state.seq}`);
  const run = async () => {
    try {
      await tick(state);
    } catch (e) {
      if (e.status === 402) {
        state.halted402 = true;
        saveState(state);
        log('FATAL HTTP 402 — paper race must never charge; halting trading, needs a human');
      } else {
        log('tick error:', e.message);
      }
    }
  };
  await run();
  if (!ONCE) {
    for (;;) {
      await sleep(POLL_SEC * 1000);
      await run();
    }
  }
}
