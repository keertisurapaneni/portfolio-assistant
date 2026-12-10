/**
 * SPY Basketball Strategy — Kay Capitals
 *
 * SPX moves in 50-point increments (7050, 7000, 6950, …).
 * Each of these levels ±2 SPX points (≈ ±$0.20 SPY) is a high-probability
 * rejection/support zone. When price freshly enters one of these zones from
 * outside, institutional order flow creates a powerful bounce — like a
 * basketball hitting the rim.
 *
 * Entry conditions (all must pass):
 *   1. Market near its 52-week high (SPY ≥ 95% of h52) — basketball zones
 *      only produce strong rejections when the market is extended near ATH.
 *   2. Time window: 10:00 AM – 3:00 PM ET.
 *   3. A 5-min bar freshly enters a $5 SPY zone (prior bar was outside,
 *      current bar is inside the ±$0.20 band around the round level).
 *   4. Approaching from BELOW → resistance rejection → buy 0DTE ATM PUT.
 *      Approaching from ABOVE → support bounce → buy 0DTE ATM CALL.
 *
 * Exit rules (managed by existing manageScalpPositions loop):
 *   - 100% profit target (premium doubles)
 *   - 50% stop loss (premium halves)
 *   - No +50% partial — a 1-contract position has nothing to split
 *   - 3:30 PM ET forced close (0DTE — 15 min earlier than regular scalp; 12:30 on early-close days)
 *
 * Limits:
 *   - Max 1 basketball trade per day (0DTE is higher risk than weekly scalp)
 *   - Max $500 premium per trade, 1 contract
 *   - Uses OPTIONS_SCALP mode so management/EOD loops already handle it
 *   - Identified by notes '[BASKETBALL] …' (and metadata.strategy = 'basketball')
 */

import { getSupabase, createAutoTradeEvent } from './supabase.js';
import { isConnected, placeOptionsOrder, getDefaultAccount, resolveOptionConId } from '../ib-connection.js';
import { findAtmStrike, getOptionGreeksForContract, type AtmPricingSource } from './options-chain.js';
import { finnhubFetch, FINNHUB_KEY, FINNHUB_BASE } from './finnhub.js';
import { fetchVwap } from './vwap.js';
import { fetchDailyBars } from './yahoo-finance.js';
import { closeScalpRowsAtEod, settleEntryOrder, SCALP_ROW_COLUMNS, type ScalpRow } from './options-scalp.js';
import { getEtDateKey, getEtMinutes, etWallTimeToDate, getMarketCloseMinutesET } from './market-calendar.js';

// ── Constants ───────────────────────────────────────────────────────────────

const TICKER = 'SPY';

/** Every $5 SPY level corresponds to a ~50 SPX-point psychological level */
const SPY_ZONE_INTERVAL = 5;

/**
 * ±$0.20 band around each $5 level.
 * Kay Capitals specifies ±2 SPX points → ±$0.20 SPY (SPY ≈ SPX/10).
 */
const ZONE_HALF_WIDTH = 0.20;

/**
 * ATH proximity gate: basketball strategy only works near all-time highs.
 * Below 95% of 52-week high = too far from ATH = zones are less reliable.
 */
const ATH_PROXIMITY_THRESHOLD = 0.95;

const MAX_TRADES_PER_DAY = 1;   // 0DTE — max 1 basketball trade per day
const CONTRACTS = 1;
const MAX_PREMIUM = 500;        // $500 cap (1 contract × $5.00 premium)

// Reuse the same profit/loss multipliers as regular scalp
const PROFIT_TARGET_MULT = 2.0;
const STOP_LOSS_MULT = 0.50;

const ENTRY_START_MINUTES_ET = 10 * 60;
const ENTRY_END_BEFORE_CLOSE_MIN = 60;   // 3:00 PM normally, 12:00 PM on early-close days

/** notes prefix written at entry — the only marker older basketball rows carry. */
export const BASKETBALL_NOTES_LIKE = '[BASKETBALL]%';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Nearest $5 SPY level to a given price */
function nearestFiveLevel(price: number): number {
  return Math.round(price / SPY_ZONE_INTERVAL) * SPY_ZONE_INTERVAL;
}

/** True if the price is inside the ±$0.20 band around a $5 level */
function isInBasketballZone(price: number): { inZone: boolean; level: number } {
  const level = nearestFiveLevel(price);
  return { inZone: Math.abs(price - level) <= ZONE_HALF_WIDTH, level };
}

/** Today's expiry in YYYYMMDD format (ET timezone) */
function getTodayExpiry(): string {
  const etStr = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const et = new Date(etStr);
  const y  = et.getFullYear();
  const mo = String(et.getMonth() + 1).padStart(2, '0');
  const d  = String(et.getDate()).padStart(2, '0');
  return `${y}${mo}${d}`;
}

let _high52Cache: { date: string; value: number } | null = null;

/** Finnhub's /quote has no 52-week high, so derive it from a year of Yahoo daily highs (cached per day). */
async function getSpy52WeekHigh(): Promise<number | null> {
  const today = getTodayExpiry();
  if (_high52Cache?.date === today) return _high52Cache.value;
  const bars = await fetchDailyBars(TICKER, '1y');
  if (!bars?.length) return null;
  const value = Math.max(...bars.map(b => b.high));
  _high52Cache = { date: today, value };
  return value;
}

/**
 * Fetch recent SPY 5-min closes from Yahoo Finance.
 * Returns the last `n` valid closes, or null on failure.
 */
async function getRecentSpyBars(n = 6): Promise<number[] | null> {
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=1d&interval=5m&includePrePost=false';
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PortfolioAssistant/1.0)' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;

    const data = await res.json();
    const closes: (number | null)[] = data?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
    const valid = closes.filter((c): c is number => c != null && c > 0);
    return valid.length >= n ? valid.slice(-n) : valid.length >= 2 ? valid : null;
  } catch {
    return null;
  }
}

// ── Zone Detection ─────────────────────────────────────────────────────────

interface BasketballSignal {
  detected: boolean;
  direction: 'BUY' | 'SELL' | null;  // BUY = calls (support), SELL = puts (resistance)
  level: number;
  currentPrice: number;
  log: string;
}

/**
 * Core basketball detection:
 *   - Previous bar was OUTSIDE the zone
 *   - Current bar is INSIDE the zone
 *   - Approach direction determines call/put
 */
function detectBasketballEntry(bars: number[]): BasketballSignal {
  const fail = (log: string): BasketballSignal => ({
    detected: false, direction: null, level: 0, currentPrice: 0, log,
  });

  if (bars.length < 2) return fail('Not enough bars');

  const current = bars[bars.length - 1];
  const prev    = bars[bars.length - 2];

  const curZone  = isInBasketballZone(current);
  const prevZone = isInBasketballZone(prev);

  // Must be a FRESH entry: prev was outside, current is inside
  if (!curZone.inZone) return fail(`$${current.toFixed(2)} outside zone (nearest: $${curZone.level})`);
  if (prevZone.inZone) return fail(`Already inside zone $${curZone.level} last bar — no fresh entry`);

  // Determine approach: was price coming from below or above?
  const approachFromBelow = prev < curZone.level - ZONE_HALF_WIDTH;
  const approachFromAbove = prev > curZone.level + ZONE_HALF_WIDTH;

  if (!approachFromBelow && !approachFromAbove) {
    return fail(`Approach direction unclear (prev $${prev.toFixed(2)} vs level $${curZone.level})`);
  }

  // From below = resistance → SELL (buy PUT)
  // From above = support  → BUY (buy CALL)
  const direction: 'BUY' | 'SELL' = approachFromBelow ? 'SELL' : 'BUY';

  return {
    detected: true,
    direction,
    level: curZone.level,
    currentPrice: current,
    log: `${direction === 'SELL' ? 'Resistance' : 'Support'} zone $${curZone.level} — `
       + `price $${current.toFixed(2)} entered from ${approachFromBelow ? 'below' : 'above'} `
       + `(prev $${prev.toFixed(2)}) → ${direction === 'SELL' ? 'PUT' : 'CALL'}`,
  };
}

// ── Main Scanner ─────────────────────────────────────────────────────────────

/**
 * Run the basketball zone scan for SPY.
 * Called every 5 minutes by the scheduler between 10 AM and 3 PM ET.
 */
export async function runBasketballScan(): Promise<void> {
  // Time gate: 10 AM–3 PM ET only (10 AM–noon on early-close days)
  const etMinutes = getEtMinutes();
  if (etMinutes < ENTRY_START_MINUTES_ET || etMinutes >= getMarketCloseMinutesET() - ENTRY_END_BEFORE_CLOSE_MIN) return;

  if (!isConnected()) {
    console.log('[Basketball] IB not connected — skipping');
    return;
  }

  const sb = getSupabase();
  const todayExpiry = getTodayExpiry();
  const todayStart  = etWallTimeToDate(getEtDateKey(), 0);

  // Daily cap: max 1 basketball trade — other 0DTE scalps (SPY/QQQ ORB, VWAP) don't count
  const { data: todayTrades } = await sb
    .from('paper_trades')
    .select('id')
    .eq('mode', 'OPTIONS_SCALP')
    .like('notes', BASKETBALL_NOTES_LIKE)
    .not('status', 'in', '(CANCELLED,REJECTED)')
    .gte('opened_at', todayStart.toISOString());

  if ((todayTrades ?? []).length >= MAX_TRADES_PER_DAY) {
    console.log('[Basketball] Daily cap reached — skipping');
    return;
  }

  // ATH gate: only valid when market is near 52-week high
  const [quote, high52] = await Promise.all([
    finnhubFetch<{ c?: number }>(`${FINNHUB_BASE}/quote?symbol=${TICKER}&token=${FINNHUB_KEY}`),
    getSpy52WeekHigh(),
  ]);

  if (!quote?.c) {
    console.log('[Basketball] SPY quote unavailable');
    return;
  }
  if (!high52) {
    console.log('[Basketball] SPY 52-week high unavailable');
    return;
  }

  const spyPrice = quote.c;

  if (spyPrice < high52 * ATH_PROXIMITY_THRESHOLD) {
    console.log(
      `[Basketball] ATH gate failed — SPY $${spyPrice.toFixed(2)} is < ${(ATH_PROXIMITY_THRESHOLD * 100).toFixed(0)}% `
      + `of 52w high $${high52.toFixed(2)} ($${(high52 * ATH_PROXIMITY_THRESHOLD).toFixed(2)} threshold)`,
    );
    return;
  }

  // Skip if we're NOT near a $5 level right now (avoids fetching bars for nothing)
  const { inZone: nearLevel, level } = isInBasketballZone(spyPrice);
  if (!nearLevel) {
    // Quick early exit with minimal logging (runs every 5 min, keep noise low)
    return;
  }

  console.log(`[Basketball] SPY $${spyPrice.toFixed(2)} in zone $${level} — checking entry pattern`);

  // Fetch recent 5-min bars for direction analysis
  const bars = await getRecentSpyBars(6);
  if (!bars) {
    console.log('[Basketball] Unable to fetch SPY bars');
    return;
  }

  const signal = detectBasketballEntry(bars);
  console.log(`[Basketball] ${signal.log}`);

  if (!signal.detected || !signal.direction) return;

  // Check no active position already open for today
  const { data: existing } = await sb
    .from('paper_trades')
    .select('id')
    .eq('mode', 'OPTIONS_SCALP')
    .eq('ticker', TICKER)
    .in('status', ['SUBMITTED', 'FILLED', 'PARTIAL'])
    .gte('opened_at', todayStart.toISOString());
  if (existing?.length) {
    console.log('[Basketball] Already have an open SPY scalp today — skipping');
    return;
  }

  const right: 'C' | 'P' = signal.direction === 'BUY' ? 'C' : 'P';

  // Find ATM strike for 0DTE
  const atm = await findAtmStrike(TICKER, right, spyPrice, todayExpiry);
  if (!atm) {
    console.log('[Basketball] No ATM 0DTE strike found — chain may not be loaded');
    return;
  }

  if (atm.bid < 0.10) {
    console.log(`[Basketball] Bid too thin ($${atm.bid}) — no fill expected`);
    return;
  }

  const limitPrice = atm.ask;
  const premiumCost = limitPrice * 100 * CONTRACTS;
  if (premiumCost > MAX_PREMIUM) {
    console.log(`[Basketball] Premium $${premiumCost.toFixed(0)} > cap $${MAX_PREMIUM} — skip`);
    return;
  }

  // Get VWAP as a context note (basketball targets VWAP, open, ORB)
  const vwapResult = await fetchVwap(TICKER).catch(() => null);
  const vwapNote   = vwapResult ? ` | VWAP target $${vwapResult.vwap.toFixed(2)}` : '';

  console.log(
    `[Basketball] Placing 0DTE ${right === 'C' ? 'CALL' : 'PUT'} $${atm.strike} `
    + `@ $${limitPrice.toFixed(2)}${vwapNote}`,
  );

  await executeBaskeball({
    right, signal: signal.direction,
    strike: atm.strike, expiry: todayExpiry,
    limitPrice, contracts: CONTRACTS,
    price: spyPrice, delta: atm.delta,
    spreadPct: atm.spreadPct,
    level: signal.level,
    vwap: vwapResult?.vwap ?? null,
    pricingSource: atm.pricingSource,
  });
}

// ── Execute ─────────────────────────────────────────────────────────────────

interface BasketballParams {
  right: 'C' | 'P';
  signal: 'BUY' | 'SELL';
  strike: number;
  expiry: string;
  limitPrice: number;
  contracts: number;
  price: number;
  delta: number;
  spreadPct: number;
  level: number;
  vwap: number | null;
  pricingSource: AtmPricingSource;
}

async function executeBaskeball(p: BasketballParams): Promise<boolean> {
  const sb      = getSupabase();
  const account = getDefaultAccount() ?? undefined;

  const zoneDesc = p.right === 'C'
    ? `Support bounce at $${p.level} zone`
    : `Resistance rejection at $${p.level} zone`;
  const targetDesc = p.vwap ? `, target VWAP $${p.vwap.toFixed(2)}` : '';

  const resolved = await resolveOptionConId(TICKER, p.right, p.strike, p.expiry, undefined, {
    exactExpiry: true, preferTradingClass: TICKER,
  });
  if (!resolved) {
    console.log(`[Basketball] No IB security definition for $${p.strike}${p.right} ${p.expiry} — skip`);
    createAutoTradeEvent({
      ticker: TICKER, event_type: 'warning', action: 'skipped', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: `Basketball skipped — no IB contract for $${p.strike}${p.right} ${p.expiry}`,
      metadata: { strike: p.strike, expiry: p.expiry, pricingSource: p.pricingSource },
    }).catch(() => {});
    return false;
  }

  let limitPrice = p.limitPrice;
  let delta = p.delta;
  let liveQuote = p.pricingSource === 'live';
  if (!liveQuote) {
    const greeks = await getOptionGreeksForContract(TICKER, p.strike, resolved.resolvedExpiry, p.right, p.price);
    if (greeks && greeks.bid >= 0.10 && greeks.ask > 0) {
      limitPrice = greeks.ask;
      delta = greeks.delta;
      liveQuote = true;
    }
  }
  if (!liveQuote) {
    console.log(`[Basketball] No live quote (pricing=${p.pricingSource}) — refusing BS-only limit`);
    createAutoTradeEvent({
      ticker: TICKER, event_type: 'warning', action: 'skipped', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: `Basketball skipped — no live option quote (pricing=${p.pricingSource})`,
      metadata: { strike: p.strike, expiry: resolved.resolvedExpiry, pricingSource: p.pricingSource },
    }).catch(() => {});
    return false;
  }

  let result;
  try {
    result = await placeOptionsOrder({
      symbol:     TICKER,
      right:      p.right,
      strike:     p.strike,
      expiry:     resolved.resolvedExpiry,
      contracts:  p.contracts,
      limitPrice,
      action:     'BUY',
      conId:      resolved.conId,
      ...(account ? { account } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[Basketball] IB order failed:', msg);
    createAutoTradeEvent({
      ticker: TICKER, event_type: 'warning', action: 'skipped', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: `Basketball skipped — IB reject: ${msg}`,
      metadata: { strike: p.strike, expiry: resolved.resolvedExpiry, conId: resolved.conId },
    }).catch(() => {});
    return false;
  }

  const fill = await settleEntryOrder(result, p.contracts, TICKER);
  if (!fill) {
    console.log('[Basketball] SPY 0DTE — no fill');
    createAutoTradeEvent({
      ticker: TICKER, event_type: 'warning', action: 'skipped', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: 'Basketball skipped — no fill (timed out)',
      metadata: { strike: p.strike, expiry: resolved.resolvedExpiry, orderId: result.orderId },
    }).catch(() => {});
    return false;
  }
  const contracts = fill.filledQty;
  const fillPrice = fill.avgFillPrice;

  const { data: trade, error } = await sb
    .from('paper_trades')
    .insert({
      ticker:           TICKER,
      mode:             'OPTIONS_SCALP',
      signal:           p.signal,
      entry_price:      p.price,
      quantity:         contracts,
      position_size:    Math.round(fillPrice * 100 * contracts),
      status:           'FILLED',
      fill_price:       fillPrice,
      filled_at:        new Date().toISOString(),
      ib_order_id:      result.orderId,
      option_strike:    p.strike,
      option_expiry:    resolved.resolvedExpiry,
      option_premium:   fillPrice,
      option_contracts: contracts,
      option_delta:     delta,
      notes:            `[BASKETBALL] Buy ${p.right === 'C' ? 'call' : 'put'}: $${p.strike} 0DTE — ${zoneDesc}${targetDesc}`,
      scanner_reason:   `Basketball zone $${p.level} — δ ${Math.abs(delta).toFixed(2)}, spread ${p.spreadPct.toFixed(1)}%, SPY $${p.price.toFixed(2)}`,
      metadata:         { con_id: resolved.conId, strategy: 'basketball', contracts_requested: p.contracts },
    })
    .select('id')
    .single();

  if (error || !trade) {
    console.error(`[Basketball] DB insert failed AFTER fill IB #${result.orderId}:`, error?.message);
    createAutoTradeEvent({
      ticker: TICKER, event_type: 'error', action: 'failed', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: `CRITICAL: basketball FILLED ${contracts}x in IB #${result.orderId} @ $${fillPrice.toFixed(2)} but paper_trades insert failed`,
      metadata: { orderId: result.orderId, fillPrice, contracts, strike: p.strike, expiry: resolved.resolvedExpiry, conId: resolved.conId },
    }).catch(() => {});
    return false;
  }

  console.log(
    `[Basketball] ✅ SPY ${p.right === 'C' ? 'CALL' : 'PUT'} $${p.strike} 0DTE `
    + `${contracts}x @ $${fillPrice.toFixed(2)} | IB #${result.orderId} | ${zoneDesc}`,
  );

  createAutoTradeEvent({
    ticker:     TICKER,
    event_type: 'success',
    action:     'executed',
    source:     'scanner',
    mode:       'OPTIONS_SCALP',
    message:    `🏀 Basketball 0DTE ${p.right === 'C' ? 'CALL' : 'PUT'} $${p.strike} @ $${fillPrice.toFixed(2)} — ${zoneDesc}${targetDesc}`,
    metadata:   { strike: p.strike, expiry: resolved.resolvedExpiry, premium: fillPrice, contracts, delta, right: p.right, level: p.level, conId: resolved.conId },
  }).catch(() => {});

  return true;
}

// ── 0DTE Early Close ─────────────────────────────────────────────────────────

/**
 * Force-close any open basketball (0DTE SPY) positions at 3:30 PM ET (12:30 PM on
 * early-close days). Runs 15 min before the regular scalp EOD to reduce assignment
 * risk. Uses the shared scalp close path: per-trade lock + DB claim, sells only what
 * IB holds (remaining contracts for a PARTIAL row), cancel/replace at the bid.
 */
export async function closeBasketballPositionsEod(): Promise<void> {
  const sb          = getSupabase();
  const todayExpiry = getTodayExpiry();
  const todayStart  = etWallTimeToDate(getEtDateKey(), 0);

  const { data: positions, error } = await sb
    .from('paper_trades')
    .select(SCALP_ROW_COLUMNS)
    .eq('mode', 'OPTIONS_SCALP')
    .eq('ticker', TICKER)
    .like('notes', BASKETBALL_NOTES_LIKE)   // only basketball — SPY ORB/VWAP scalps close at the scalp EOD
    .eq('option_expiry', todayExpiry)
    .in('status', ['FILLED', 'PARTIAL'])
    .gte('opened_at', todayStart.toISOString());

  if (error) {
    console.error(`[Basketball] EOD close query failed — positions NOT closed: ${error.message}`);
    return;
  }
  if (!positions?.length) return;

  console.log(`[Basketball] EOD — closing ${positions.length} 0DTE position(s)`);
  await closeScalpRowsAtEod(positions as ScalpRow[], '[Basketball]');
}
