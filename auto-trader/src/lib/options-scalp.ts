/**
 * Options Scalp — Kaycapitals ATM directional options strategy.
 *
 * Strategy (intraday, same-day exit):
 *   - Stock moves >1.5% from today's open → momentum signal confirmed
 *   - Up: buy ATM call.  Down: buy ATM put.
 *   - ATM = closest whole-dollar strike to current price (~0.40–0.60 delta)
 *   - Limit order at ask price (or market if spread < 3%)
 *   - Nearest weekly expiry (current or next Friday, at least 1 day out)
 *   - Exit rules:
 *       • 100% profit (premium doubles) → take profit
 *       • 50% loss (premium halves) → stop out
 *       • 3:45 PM ET → forced EOD close
 *   - Max 2 scalp trades per day, 1 contract each, $500 max premium per trade
 *
 * This is SEPARATE from the wheel (OPTIONS_PUT/OPTIONS_CALL) — that strategy
 * SELLS options to collect premium over weeks. This strategy BUYS options to
 * profit from same-day directional moves.
 */

import { getSupabase, createAutoTradeEvent } from './supabase.js';
import {
  isConnected, placeOptionsOrder, cancelOrder, getDefaultAccount, resolveOptionConId,
  getNextOrderId, requestPositions, requestOpenOrders, getOrderExecFills,
  type OptionsOrderResult, type PositionData,
} from '../ib-connection.js';
import { findAtmStrike, getOptionGreeksForContract, optionTradingClassFor, type AtmPricingSource } from './options-chain.js';
import { fetchQuote, fetchIntradayBars, fetchDailyBars, type IntradayBar } from './yahoo-finance.js';
import { detectVwapReclaim, fetchVwap, VWAP_RELIABLE_HOUR_ET } from './vwap.js';
import {
  getEtDateKey, getEtMinutes, etWallTimeToDate, getMarketCloseMinutesET, isRegularSessionOpen,
  MARKET_OPEN_MINUTES_ET,
} from './market-calendar.js';

// ── Constants ────────────────────────────────────────────
const MAX_SCALP_TRADES_PER_DAY = 5;
const MAX_PREMIUM_PER_TRADE = 1_500;     // max $1,500 total premium for the trade (2 contracts × ask × 100). If 2 contracts exceed this, skip — never fall back to 1.
const MAX_CONTRACTS = 2;                 // 2 contracts enables partial exits (sell half at first target, runner to break-even)
const PARTIAL_TARGET_MULT = 1.5;         // sell half when premium up 50%, move stop on runner to break-even
const PROFIT_TARGET_MULT = 2.0;          // close all remaining when premium doubles
const STOP_LOSS_MULT = 0.50;             // close all when premium halves (only before first partial)
const MAX_SPREAD_MARKET_ORDER_PCT = 3;   // use market order only if spread < 3% of mid
const LAST_ENTRY_MINUTES_ET = 13 * 60 + 30;   // no new scalp entries after 1:30 PM ET
const ENTRY_CUTOFF_BEFORE_CLOSE_MIN = 150;    // …or 2.5h before an early close (10:30 AM on 1 PM days)
const MANAGE_CUTOFF_BEFORE_CLOSE_MIN = 35;    // 3:25 PM normally — EOD closes own open scalps after this
const EOD_DEADLINE_BEFORE_CLOSE_MIN = 2;      // stop cancel/replace 2 min before the bell
const EOD_ORDER_TIMEOUT_MS = 30_000;
const CLOSE_ORDER_TIMEOUT_MS = 120_000;
const ORB_START_MINUTES_ET = MARKET_OPEN_MINUTES_ET;  // ORB forms during 9:30–9:45; no entries before 9:45
const ORB_END_MINUTES_ET   = MARKET_OPEN_MINUTES_ET + 15;
const ORB_RETEST_BUFFER_PCT = 0.0015;   // retest buffer = 0.15% of ORB level (relative, not absolute)
                                        // SPY $752 → $1.13, TSLA $280 → $0.42, AMD $130 → $0.20
                                        // Was $0.15 fixed — at SPY $750 that's 0.02%, impossibly tight for 5-min bars
const ORB_SMA200_PERIOD  = 200;          // 200-period SMA on 5-min bars — Kay Capitals direction filter (needs 5d range)

/** Daily-cap filter: NULL close_reason (open trades) counts; reconcile covers and trigger ghosts don't. */
export const SCALP_CAP_CLOSE_REASON_FILTER = 'close_reason.is.null,close_reason.not.in.(ib_reconciliation_cover,ib_fill_auto_created)';

/** Last ET minute for new scalp entries: 1:30 PM, or 150 min before an early close. */
export function scalpEntryCutoffMinutesET(d: Date = new Date()): number {
  return Math.min(LAST_ENTRY_MINUTES_ET, getMarketCloseMinutesET(d) - ENTRY_CUTOFF_BEFORE_CLOSE_MIN);
}

const fmtEtMinutes = (m: number) => `${((Math.floor(m / 60) + 11) % 12) + 1}:${String(m % 60).padStart(2, '0')} ${m >= 720 ? 'PM' : 'AM'} ET`;

/** UTC ms bounds of the 9:30–9:45 ET opening range on an ET date (YYYY-MM-DD). */
export function orbWindowMs(dateKey: string = getEtDateKey()): { startMs: number; endMs: number } {
  return {
    startMs: etWallTimeToDate(dateKey, ORB_START_MINUTES_ET).getTime(),
    endMs: etWallTimeToDate(dateKey, ORB_END_MINUTES_ET).getTime(),
  };
}

function todayStartIso(): string {
  return etWallTimeToDate(getEtDateKey(), 0).toISOString();
}

// ── NTZ / ORB helpers ────────────────────────────────────

/**
 * Fetch No-Trading-Zone boundaries for a ticker.
 * NTZ = box formed by max(premarket_high, yesterday_high) and min(premarket_low, yesterday_low).
 * Returns null if data is unavailable.
 */
async function fetchNtz(ticker: string): Promise<{ ntzTop: number; ntzBottom: number } | null> {
  const [preBars, dailyBars] = await Promise.all([
    fetchIntradayBars(ticker, '5m', '1d', true),   // pre-market data included
    fetchDailyBars(ticker, '5d'),
  ]);

  // Pre-market high/low: bars before 9:30 AM ET
  if (!preBars?.length) return null;
  const todayKey = getEtDateKey();
  const { startMs: marketOpenMs } = orbWindowMs(todayKey);
  const preMarketBars = preBars.filter(b => b.timestamp * 1000 < marketOpenMs);
  if (!preMarketBars.length) return null;

  const preHigh = Math.max(...preMarketBars.map(b => b.high));
  const preLow  = Math.min(...preMarketBars.map(b => b.low));

  // Yesterday's high/low from daily bars
  if (!dailyBars?.length || dailyBars.length < 2) return null;
  const todayDateStr = todayKey.replace(/-/g, '');
  const yesterday = dailyBars.filter(b => b.date < todayDateStr).at(-1);
  if (!yesterday) return null;

  const ntzTop    = Math.max(preHigh, yesterday.high);
  const ntzBottom = Math.min(preLow,  yesterday.low);

  return { ntzTop, ntzBottom };
}

/**
 * Calculate the ORB (Opening Range Breakout) for a ticker.
 * ORB = high and low of the first 15 minutes of market open (9:30–9:45 AM ET).
 * Returns null if not enough bars.
 */
async function fetchOrb(ticker: string): Promise<{ orbHigh: number; orbLow: number } | null> {
  const bars = await fetchIntradayBars(ticker, '5m', '1d', false);
  if (!bars?.length) return null;

  const { startMs, endMs } = orbWindowMs();
  const orbBars = bars.filter(b => {
    const ts = b.timestamp * 1000;
    return ts >= startMs && ts < endMs;
  });
  if (orbBars.length < 2) return null; // need at least 2 5-min bars (9:30 and 9:35)

  return {
    orbHigh: Math.max(...orbBars.map(b => b.high)),
    orbLow:  Math.min(...orbBars.map(b => b.low)),
  };
}

/**
 * Detect ORB breakout + retest setup on 5-min bars.
 *
 * Returns direction ('C' for calls if broke above, 'P' for puts if broke below)
 * and whether the current price is retesting the ORB level with low volume.
 *
 * Kay's "sexy ORB" rule:
 *  1. Wait for 2 independent candles to fully close above/below ORB (no part touching the line)
 *  2. Then price comes back and retests the ORB level
 *  3. Retest candle volume < breakout candle volume (otherwise it's a trap)
 *  4. Enter on the NEXT candle after the retest
 */
function detectOrbSetup(
  bars: IntradayBar[],
  orb: { orbHigh: number; orbLow: number },
  currentPrice: number,
  ticker?: string,
): { direction: 'C' | 'P'; breakoutVol: number; retestVol: number } | null {
  // Only look at bars after ORB formation (after 9:45 AM ET)
  const { endMs: orbEndMs } = orbWindowMs();
  const postOrbBars = bars.filter(b => b.timestamp * 1000 >= orbEndMs);
  if (postOrbBars.length < 3) return null;

  // Compute relative retest buffers (0.15% of ORB level)
  const retestBufHigh = orb.orbHigh * ORB_RETEST_BUFFER_PCT;
  const retestBufLow  = orb.orbLow  * ORB_RETEST_BUFFER_PCT;
  const tag = ticker ? `[Options Scalp] ${ticker}` : '[Options Scalp]';

  // Scan for 2 independent candles fully closed above orbHigh
  for (let i = 0; i <= postOrbBars.length - 3; i++) {
    const b1 = postOrbBars[i];
    const b2 = postOrbBars[i + 1];
    const b3 = postOrbBars[i + 2]; // potential retest candle

    // ── Bullish: 2 candles fully above orbHigh, then retest from above ──
    if (b1.low > orb.orbHigh && b2.low > orb.orbHigh) {
      // b3 is the retest: its low touches near orbHigh (within 0.15% of orbHigh)
      const isRetest = b3.low <= orb.orbHigh + retestBufHigh && b3.close > orb.orbHigh - retestBufHigh;
      if (isRetest) {
        const breakoutVol = Math.max(b1.volume, b2.volume);
        if (b3.volume < breakoutVol) {
          if (currentPrice > orb.orbHigh - retestBufHigh) {
            return { direction: 'C', breakoutVol, retestVol: b3.volume };
          } else {
            console.log(`${tag}: bullish ORB retest found (buf=$${retestBufHigh.toFixed(2)}) but price $${currentPrice.toFixed(2)} moved away from orbHigh $${orb.orbHigh.toFixed(2)} — missed window`);
          }
        } else {
          console.log(`${tag}: bullish ORB retest found but volume too high (retest ${b3.volume} >= breakout ${breakoutVol}) — trap signal`);
        }
      }
    }

    // ── Bearish: 2 candles fully below orbLow, then retest from below ──
    if (b1.high < orb.orbLow && b2.high < orb.orbLow) {
      const isRetest = b3.high >= orb.orbLow - retestBufLow && b3.close < orb.orbLow + retestBufLow;
      if (isRetest) {
        const breakoutVol = Math.max(b1.volume, b2.volume);
        if (b3.volume < breakoutVol) {
          if (currentPrice < orb.orbLow + retestBufLow) {
            return { direction: 'P', breakoutVol, retestVol: b3.volume };
          } else {
            console.log(`${tag}: bearish ORB retest found (buf=$${retestBufLow.toFixed(2)}) but price $${currentPrice.toFixed(2)} moved away from orbLow $${orb.orbLow.toFixed(2)} — missed window`);
          }
        } else {
          console.log(`${tag}: bearish ORB retest found but volume too high (retest ${b3.volume} >= breakout ${breakoutVol}) — trap signal`);
        }
      }
    }
  }

  return null;
}

/**
 * Compute 200-period SMA from 5-min bars — Kay Capitals direction filter.
 * Returns 'C' if price above SMA (calls only), 'P' if below (puts only), null if chopping.
 */
/**
 * SPY VWAP market regime gate.
 *
 * Historical data (Jun 2–4, 2026 — our only true 0DTE cohort):
 *   - ALL 3 winning scalps were PUTS during a downtrend week
 *   - ALL 4 losing scalps were CALLS during the same downtrend week
 *
 * Mechanism: in downtrends, VWAP reclaims are traps. Price briefly reclaims
 * VWAP, triggers the ORB/VWAP call setup, then fails as the market resumes lower.
 * Kay Capitals runs this filter by eye — we encode it explicitly.
 *
 * Rule: only take a CALL when SPY is above its daily VWAP (BULLISH regime),
 * only take a PUT when SPY is below (BEARISH). NEUTRAL (exactly at VWAP) → skip.
 *
 * Falsification threshold (per Mary/roundtable Jun 29):
 *   If after 30+ trades >40% of filter-approved entries still lose, revisit
 *   confidence-weighted approach (require magnitude / candle confirmation).
 */
export type SpyRegime = 'BULLISH' | 'BEARISH' | 'NEUTRAL';

export async function getSpyRegime(): Promise<SpyRegime> {
  const result = await fetchVwap('SPY');
  if (!result) return 'NEUTRAL';
  if (result.side === 'above') return 'BULLISH';
  if (result.side === 'below') return 'BEARISH';
  return 'NEUTRAL';
}

function get5mSmaDirection(bars: IntradayBar[], currentPrice: number): 'C' | 'P' | null {
  if (bars.length < ORB_SMA200_PERIOD) return null;
  const closes = bars.map(b => b.close);
  const sum = closes.slice(-ORB_SMA200_PERIOD).reduce((a, b) => a + b, 0);
  const sma200 = sum / ORB_SMA200_PERIOD;
  const distPct = Math.abs(currentPrice - sma200) / sma200 * 100;
  if (distPct < 0.3) return null; // within 0.3% = chopping, no edge
  return currentPrice > sma200 ? 'C' : 'P';
}

/**
 * Return today's expiry date as YYYYMMDD — 0DTE (same-day expiration).
 *
 * Kay Capitals (Somesh) explicitly uses "same day expiration contracts on SPY."
 * 0DTE options:
 *   - SPY has daily expirations Mon–Fri so there is always a valid 0DTE chain.
 *   - Cheap premium → 100–200% moves happen in minutes when the setup is right.
 *   - Hard EOD close at 3:45 PM ensures we never hold overnight.
 *   - If IB rejects the 0DTE order (e.g. expiry no longer tradeable), executeScalp
 *     returns false and the trade is skipped — no fallback to weekly.
 *
 * Previous implementation picked "next Friday at least 1 day out" which meant
 * we were buying expensive multi-day options. When the EOD close failed (pre-Jun-5
 * fix) those held overnight and expired worthless. Even with the EOD close working,
 * multi-day options require a larger move to double, reducing win rate.
 */
/**
 * Return the nearest weekly Friday expiry as YYYYMMDD.
 * All tickers — ETFs and individual stocks — have listed Friday options,
 * so this is the only expiry format guaranteed to resolve in IB for any ticker.
 * On Fridays this is 0DTE; otherwise it is the upcoming Friday (1–4 DTE).
 */
function getNearestFridayExpiry(): string {
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const dow = nowET.getDay(); // 0=Sun … 5=Fri
  const daysUntilFriday = dow === 5 ? 0 : (5 - dow + 7) % 7;
  const friday = new Date(nowET);
  friday.setDate(nowET.getDate() + daysUntilFriday);
  const y  = friday.getFullYear();
  const mo = String(friday.getMonth() + 1).padStart(2, '0');
  const d  = String(friday.getDate()).padStart(2, '0');
  return `${y}${mo}${d}`;
}

function getTodayExpiry(): string {
  // Always use TODAY's date for true 0DTE. Tickers without a same-day chain
  // (most individual stocks on Mon–Thu) will get IB code-200 and be skipped.
  // ETFs (SPY, QQQ, IWM) and mega-caps have daily chains every session.
  // NEVER fall back to next Friday — that produces multi-day options, not scalps.
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const y  = nowET.getFullYear();
  const mo = String(nowET.getMonth() + 1).padStart(2, '0');
  const d  = String(nowET.getDate()).padStart(2, '0');
  return `${y}${mo}${d}`;
}

// ── Scan ─────────────────────────────────────────────────

/**
 * Main entry point — called by the scheduler at 10:00 AM and 11:00 AM ET.
 * Scans HIGH_VOL options watchlist tickers for intraday momentum, then buys
 * the ATM call (bullish) or ATM put (bearish) when conditions are met.
 */
export async function runOptionScalpScan(): Promise<void> {
  const sb = getSupabase();
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const etMinutes = getEtMinutes();

  // Wait for ORB to form — no entries before 9:45 AM ET
  if (etMinutes < ORB_END_MINUTES_ET) {
    console.log('[Options Scalp] Before 9:45 AM ET — waiting for ORB to form');
    return;
  }

  // 90-minute rule removed — entries allowed 9:45 AM–1:30 PM ET (earlier on early-close days)
  const entryCutoff = scalpEntryCutoffMinutesET();
  if (etMinutes >= entryCutoff) {
    console.log(`[Options Scalp] Past ${fmtEtMinutes(entryCutoff)} — no new entries`);
    return;
  }

  // Guard: IB must be connected to get live chain data
  if (!isConnected()) {
    console.log('[Options Scalp] IB not connected — skipping scan');
    return;
  }

  // Daily cap check — only count trades that actually filled or are still live.
  // CANCELLED/REJECTED trades (e.g. IB code-200 rejections) must not consume a slot —
  // a failed order attempt is not a trade. Also exclude ib_reconciliation_cover records
  // and ib_fill_auto_created ghosts.
  const todayStart = todayStartIso();
  const { data: todayTrades } = await sb
    .from('paper_trades')
    .select('id')
    .eq('mode', 'OPTIONS_SCALP')
    .or(SCALP_CAP_CLOSE_REASON_FILTER)
    .not('status', 'in', '(CANCELLED,REJECTED,EXPIRED)')
    .gte('opened_at', todayStart);
  const usedToday = (todayTrades ?? []).length;
  if (usedToday >= MAX_SCALP_TRADES_PER_DAY) {
    console.log(`[Options Scalp] Daily cap reached (${usedToday}/${MAX_SCALP_TRADES_PER_DAY})`);
    return;
  }

  // Load HIGH_VOL options watchlist tickers
  // On Mon–Thu only ETFs have daily chains → restrict to ETF-only universe to avoid
  // burning premium on individual stocks that only have Friday weekly expiry.
  // On Fridays every ticker has a 0DTE chain, so run the full watchlist.
  const isFriday = nowET.getDay() === 5;
  const { data: watchlistRaw } = await sb
    .from('options_watchlist')
    .select('ticker')
    .eq('active', true)
    .eq('tier', 'HIGH_VOL');
  if (!watchlistRaw?.length) return;

  const watchlist = isFriday
    ? watchlistRaw
    : watchlistRaw.filter(({ ticker }) => VWAP_ETF_ONLY_UNIVERSE.includes(ticker));

  if (!watchlist.length) {
    console.log(`[Options Scalp] ORB scan: no ETF tickers in HIGH_VOL watchlist (Mon–Thu ETF-only mode) — skipping`);
    return;
  }

  const expiry = getTodayExpiry();
  const slotsLeft = MAX_SCALP_TRADES_PER_DAY - usedToday;

  console.log(`[Options Scalp] Scanning ${watchlist.length} ${isFriday ? 'HIGH_VOL' : 'ETF-only'} tickers (${isFriday ? 'full watchlist — Fri' : 'Mon–Thu ETF-only'}) | expiry ${expiry} | slots ${slotsLeft}`);

  let placed = 0;
  for (const { ticker } of watchlist) {
    if (placed >= slotsLeft) break;

    // Skip if already in an open scalp trade for this ticker today
    const { data: existing } = await sb
      .from('paper_trades')
      .select('id')
      .eq('mode', 'OPTIONS_SCALP')
      .eq('ticker', ticker)
      .in('status', ['SUBMITTED', 'FILLED', 'PARTIAL'])
      .gte('opened_at', todayStart);
    if (existing?.length) continue;

    // ── Get quote + 5-min bars ───────────────────────────────────────────────
    const [q, bars5m] = await Promise.all([
      fetchQuote(ticker),
      fetchIntradayBars(ticker, '5m', '5d'),  // 5d = ~390 bars; Kay Capitals 200-period SMA requires ≥200 bars
    ]);
    if (!q?.price || !bars5m?.length) {
      console.log(`[Options Scalp] ${ticker}: data unavailable (quote=${q?.price ?? 'null'}, bars=${bars5m?.length ?? 'null'})`);
      continue;
    }
    const price = q.price;

    // ── 200 SMA direction filter (Kay Capitals) ─────────────────────────────
    const smaDirection = get5mSmaDirection(bars5m, price);
    if (smaDirection === null) {
      console.log(`[Options Scalp] ${ticker}: price $${price.toFixed(2)} chopping around 200 SMA (${bars5m.length} bars) — no edge, skipping`);
      continue;
    }

    // ── NTZ filter ───────────────────────────────────────────────────────────
    const ntz = await fetchNtz(ticker);
    if (ntz) {
      const insideNtz = price > ntz.ntzBottom && price < ntz.ntzTop;
      if (insideNtz) {
        console.log(`[Options Scalp] ${ticker}: price $${price.toFixed(2)} inside NTZ ($${ntz.ntzBottom.toFixed(2)}–$${ntz.ntzTop.toFixed(2)}) — skipping`);
        continue;
      }
    }

    // ── ORB calculation ──────────────────────────────────────────────────────
    const orb = await fetchOrb(ticker);
    if (!orb) {
      console.log(`[Options Scalp] ${ticker}: ORB not available — skipping`);
      continue;
    }

    // ── Detect ORB breakout + retest ─────────────────────────────────────────
    const setup = detectOrbSetup(bars5m, orb, price, ticker);
    if (!setup) {
      console.log(`[Options Scalp] ${ticker}: no valid ORB retest setup (ORB $${orb.orbLow.toFixed(2)}–$${orb.orbHigh.toFixed(2)}, price $${price.toFixed(2)}, SMA→${smaDirection})`);
      continue;
    }

    // ── Direction agreement: SMA must agree with ORB setup ──────────────────
    if (setup.direction !== smaDirection) {
      console.log(`[Options Scalp] ${ticker}: ORB says ${setup.direction} but 200 SMA says ${smaDirection} — conflicting, skipping`);
      continue;
    }

    const right  = setup.direction;
    const signal = right === 'C' ? 'BUY' : 'SELL';

    // ── SPY VWAP regime gate ─────────────────────────────────────────────────
    // Only take calls in a BULLISH regime (SPY > VWAP), puts in BEARISH.
    // Prevents buying calls during downtrend VWAP-reclaim traps and vice-versa.
    const regime = await getSpyRegime();
    if ((right === 'C' && regime !== 'BULLISH') || (right === 'P' && regime !== 'BEARISH')) {
      console.log(`[Options Scalp] ${ticker}: ORB ${right === 'C' ? 'CALL' : 'PUT'} blocked by SPY regime (${regime}) — skipping`);
      continue;
    }

    console.log(`[Options Scalp] ${ticker}: ORB retest setup — ${right === 'C' ? 'CALL' : 'PUT'} | regime ${regime} ✓ | breakout vol ${setup.breakoutVol} vs retest vol ${setup.retestVol} | price $${price.toFixed(2)}`);

    // ── Find ATM strike ──────────────────────────────────────────────────────
    const atm = await findAtmStrike(ticker, right, price, expiry);
    if (!atm) {
      console.log(`[Options Scalp] ${ticker}: no ATM strike found`);
      continue;
    }

    if (atm.bid < 0.10) {
      console.log(`[Options Scalp] ${ticker}: bid too thin ($${atm.bid}) — skipping`);
      continue;
    }

    const premiumCost = atm.ask * 100 * MAX_CONTRACTS;
    if (premiumCost > MAX_PREMIUM_PER_TRADE) {
      console.log(`[Options Scalp] ${ticker}: premium $${premiumCost.toFixed(0)} > cap $${MAX_PREMIUM_PER_TRADE} — skipping`);
      continue;
    }

    const intradayMovePct = q.open ? ((price - q.open) / q.open) * 100 : 0;

    // Execute
    const ok = await executeScalp({
      ticker, right, signal: signal as 'BUY' | 'SELL',
      strike: atm.strike, expiry,
      limitPrice: atm.ask, contracts: MAX_CONTRACTS,
      price, intradayMovePct, delta: atm.delta,
      spreadPct: atm.spreadPct,
      pricingSource: atm.pricingSource,
    });
    if (ok) placed++;
  }

  console.log(`[Options Scalp] Scan done — placed ${placed} trade(s)`);
}

// ── VWAP Retest Scalp ─────────────────────────────────────
//
// Kay Capitals "Advanced VWAP Strategy":
//   1. Price was below VWAP → 5-min candle closes ABOVE VWAP (reclaim)
//   2. Next candle pulls back toward VWAP (retest)
//   3. Enter ATM CALL at the bounce — stop below VWAP, target intraday high
//
//   Mirror for puts:
//   1. Price was above VWAP → candle closes BELOW VWAP (breakdown)
//   2. Retest from below → enter ATM PUT
//
// Runs every 15 min between 10 AM–3 PM ET (wired into the management cron).
// Scans a broad universe of liquid tickers (not just the 15-ticker watchlist).

const VWAP_RETEST_UNIVERSE = [
  // Index ETFs — most liquid options, tight spreads
  'QQQ', 'SPY', 'IWM', 'SMH',
  // Mega cap — huge options flow, reliable VWAP levels
  'AAPL', 'NVDA', 'TSLA', 'META', 'AMZN', 'GOOGL', 'MSFT', 'AVGO',
  // High-vol growth — frequent VWAP retests
  'AMD', 'PLTR', 'CRDO', 'HOOD', 'COIN', 'RKLB', 'APP', 'ALAB',
  // Momentum names often in play
  'MSTR', 'SOFI', 'SOXL', 'TQQQ',
  // Leveraged single-asset ETFs — daily chains, high vol
  'NVDL', 'TSLL',
];

// ETF-only subset for Mon–Thu: these have daily (Mon–Fri) options chains in IB.
// Individual stocks and even mega-caps only have weekly Friday expirations — they
// get code-200 on 0DTE Mon–Thu. executeScalp now skips (no CANCELLED History row)
// when resolveOptionConId fails. On Friday all tickers are valid (weekly = 0DTE).
// NVDL/TSLL included: leveraged single-asset ETFs with daily chains like SOXL/TQQQ.
const VWAP_ETF_ONLY_UNIVERSE = ['QQQ', 'SPY', 'IWM', 'SMH', 'SOXL', 'TQQQ', 'NVDL', 'TSLL'];

// Individual stocks added to Mon–Thu VWAP scan using NEXT-FRIDAY weekly expiry.
// These are Kay Capitals' top VWAP retest performers (AMD 100%, PLTR 67% win rate
// from historical data). Weekly options are closed SAME DAY by the 3:45 PM EOD sweep
// (closeAllScalpPositionsEod has no date filter and handles non-expiry positions).
// NOT 0DTE — individual stocks don't have Mon–Thu daily chains.
// Do NOT expand this list aggressively. Previous $2k loss (Jun 29) came from running
// APP, MSFT, GOOGL etc. with multi-day expiry + a broken management cycle.
// The management cycle is now fixed (#475) but keep this list tight.
const VWAP_STOCK_WEEKLY_UNIVERSE = ['AMD', 'PLTR', 'NVDA'];

/**
 * VWAP retest scalp scanner — runs every 15 min 10 AM–3 PM ET.
 * Detects VWAP reclaim/breakdown + retest pattern and buys ATM call/put.
 */
export async function runVwapRetestScalpScan(): Promise<void> {
  // Only reliable after 10 AM ET; no new entries after 1:30 PM ET
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const etMinutes = getEtMinutes();
  if (etMinutes < VWAP_RELIABLE_HOUR_ET * 60) return;
  const entryCutoff = scalpEntryCutoffMinutesET();
  if (etMinutes >= entryCutoff) {
    console.log(`[VWAP Scalp] Past ${fmtEtMinutes(entryCutoff)} — no new entries`);
    return;
  }

  if (!isConnected()) {
    console.log('[VWAP Scalp] IB not connected — skipping');
    return;
  }

  const sb = getSupabase();
  const todayStart = todayStartIso();

  // Combined daily cap — VWAP retests count toward the same limit.
  // Only count filled/live trades — CANCELLED/REJECTED (e.g. IB code-200 failures)
  // must not consume a slot. Also exclude ib_reconciliation_cover records and
  // ib_fill_auto_created ghosts.
  const { data: todayTrades } = await sb
    .from('paper_trades')
    .select('id')
    .eq('mode', 'OPTIONS_SCALP')
    .or(SCALP_CAP_CLOSE_REASON_FILTER)
    .not('status', 'in', '(CANCELLED,REJECTED,EXPIRED)')
    .gte('opened_at', todayStart);
  const usedToday = (todayTrades ?? []).length;
  if (usedToday >= MAX_SCALP_TRADES_PER_DAY) {
    console.log(`[VWAP Scalp] Daily cap reached (${usedToday}/${MAX_SCALP_TRADES_PER_DAY})`);
    return;
  }

  const slotsLeft = MAX_SCALP_TRADES_PER_DAY - usedToday;
  let placed = 0;

  // Mon–Thu: ETFs use 0DTE (daily chains); individual stocks use next-Friday weekly
  // (same-day close via 3:45 PM EOD sweep — no overnight hold risk).
  // On Fridays weekly = 0DTE for all tickers, so run the full universe.
  const isFriday = nowET.getDay() === 5;
  const universe = isFriday
    ? VWAP_RETEST_UNIVERSE
    : [...VWAP_ETF_ONLY_UNIVERSE, ...VWAP_STOCK_WEEKLY_UNIVERSE];

  // Per-ticker expiry: ETFs get 0DTE; individual stocks (Mon-Thu) get next Friday.
  // On Fridays everything is 0DTE.
  const getTickerExpiry = (ticker: string): string =>
    (isFriday || VWAP_ETF_ONLY_UNIVERSE.includes(ticker))
      ? getTodayExpiry()
      : getNearestFridayExpiry();

  const expiryLabel = isFriday ? getTodayExpiry() : `ETFs=${getTodayExpiry()} stocks=${getNearestFridayExpiry()}`;
  console.log(`[VWAP Scalp] Scanning ${universe.length} tickers (${isFriday ? 'full universe — Fri' : 'ETF 0DTE + AMD/PLTR weekly — Mon–Thu'}) | expiry ${expiryLabel} | slots ${slotsLeft}`);

  for (const ticker of universe) {
    if (placed >= slotsLeft) break;

    // Skip if already in an open scalp for this ticker today
    const { data: existing } = await sb
      .from('paper_trades')
      .select('id')
      .eq('mode', 'OPTIONS_SCALP')
      .eq('ticker', ticker)
      .in('status', ['SUBMITTED', 'FILLED', 'PARTIAL'])
      .gte('opened_at', todayStart);
    if (existing?.length) continue;

    // Check both directions — whichever reclaim/breakdown is active
    let direction: 'BUY' | 'SELL' | null = null;
    let reclaimLog = '';

    const bullish = await detectVwapReclaim(ticker, 'BUY');
    if (bullish.reclaimed) {
      direction = 'BUY';
      reclaimLog = bullish.log;
    } else {
      const bearish = await detectVwapReclaim(ticker, 'SELL');
      if (bearish.reclaimed) {
        direction = 'SELL';
        reclaimLog = bearish.log;
      }
    }

    if (!direction) {
      console.log(`[VWAP Scalp] ${ticker}: no retest signal`);
      continue;
    }

    // ── SPY VWAP regime gate ─────────────────────────────────────────────────
    const right: 'C' | 'P' = direction === 'BUY' ? 'C' : 'P';
    const regime = await getSpyRegime();
    if ((right === 'C' && regime !== 'BULLISH') || (right === 'P' && regime !== 'BEARISH')) {
      console.log(`[VWAP Scalp] ${ticker}: ${right === 'C' ? 'CALL' : 'PUT'} blocked by SPY regime (${regime}) — skipping`);
      continue;
    }

    // Get current quote for strike selection
    const q = await fetchQuote(ticker);
    if (!q?.price || q.price <= 0) continue;

    const price = q.price;
    const expiry = getTickerExpiry(ticker);
    const vwapLevel = direction === 'BUY'
      ? (await detectVwapReclaim(ticker, 'BUY')).vwap
      : (await detectVwapReclaim(ticker, 'SELL')).vwap;

    console.log(`[VWAP Scalp] ${ticker}: ${reclaimLog} → ${right === 'C' ? 'CALL' : 'PUT'} | regime ${regime} ✓`);

    // Find ATM strike
    const atm = await findAtmStrike(ticker, right, price, expiry);
    if (!atm) {
      console.log(`[VWAP Scalp] ${ticker}: no ATM strike found`);
      continue;
    }

    if (atm.bid < 0.10) {
      console.log(`[VWAP Scalp] ${ticker}: bid too thin ($${atm.bid}) — skipping`);
      continue;
    }

    const limitPrice = atm.ask;
    const premiumCost = limitPrice * 100 * MAX_CONTRACTS;
    if (premiumCost > MAX_PREMIUM_PER_TRADE) {
      console.log(`[VWAP Scalp] ${ticker}: premium $${premiumCost.toFixed(0)} > cap $${MAX_PREMIUM_PER_TRADE} — skipping`);
      continue;
    }

    const ok = await executeScalp({
      ticker, right, signal: direction,
      strike: atm.strike, expiry,
      limitPrice, contracts: MAX_CONTRACTS,
      price, intradayMovePct: 0,
      delta: atm.delta, spreadPct: atm.spreadPct,
      entryType: 'vwap_retest',
      vwap: vwapLevel,
      pricingSource: atm.pricingSource,
    });

    if (ok) {
      placed++;
      console.log(`[VWAP Scalp] ✅ ${ticker} ${right === 'C' ? 'CALL' : 'PUT'} placed — ${reclaimLog}`);
    }
  }

  if (placed > 0) {
    console.log(`[VWAP Scalp] Done — placed ${placed} trade(s)`);
  }
}

// ── Execute ──────────────────────────────────────────────

interface ScalpParams {
  ticker: string;
  right: 'C' | 'P';
  signal: 'BUY' | 'SELL';
  strike: number;
  expiry: string;
  limitPrice: number;
  contracts: number;
  price: number;
  intradayMovePct: number;
  delta: number;
  spreadPct: number;
  /** How findAtmStrike priced the contract — BS-only must not place. */
  pricingSource: AtmPricingSource;
  /** 'momentum' = classic >1.5% intraday move; 'vwap_retest' = VWAP bounce entry */
  entryType?: 'momentum' | 'vwap_retest';
  /** VWAP level at entry time (only set for vwap_retest entries) */
  vwap?: number;
}

async function logScalpSkip(ticker: string, reason: string, metadata: Record<string, unknown> = {}): Promise<void> {
  console.log(`[Options Scalp] ${ticker} — skipped: ${reason}`);
  createAutoTradeEvent({
    ticker,
    event_type: 'warning',
    action: 'skipped',
    source: 'scanner',
    mode: 'OPTIONS_SCALP',
    message: `Scalp skipped — ${reason}`,
    metadata,
  }).catch(() => {});
}

/**
 * Place a scalp only when IB can resolve the contract AND we have a live bid/ask.
 * paper_trades is inserted only after a confirmed fill — failed attempts must not
 * flood Trade History as CANCELLED/ib_error rows (Jul 2026 cancel storm).
 */
async function executeScalp(p: ScalpParams): Promise<boolean> {
  const sb = getSupabase();
  const account = getDefaultAccount() ?? undefined;

  // Gate 1: IB must resolve the exact option (kills invented interval-strike contracts).
  // exactExpiry: a 0DTE request must never silently become 1DTE.
  const resolved = await resolveOptionConId(p.ticker, p.right, p.strike, p.expiry, undefined, {
    exactExpiry: true, preferTradingClass: p.ticker,
  });
  if (!resolved) {
    await logScalpSkip(p.ticker, `no IB security definition for $${p.strike}${p.right} ${p.expiry}`, {
      strike: p.strike, expiry: p.expiry, right: p.right, pricingSource: p.pricingSource,
    });
    return false;
  }

  // Gate 2: require live NBBO — BS-only asks caused code-202 (limit too far from market).
  let limitPrice = p.limitPrice;
  let delta = p.delta;
  let liveQuote = p.pricingSource === 'live';

  if (!liveQuote) {
    const greeks = await getOptionGreeksForContract(
      p.ticker, p.strike, resolved.resolvedExpiry, p.right, p.price,
    );
    if (greeks && greeks.bid >= 0.10 && greeks.ask > 0) {
      limitPrice = greeks.ask;
      delta = greeks.delta;
      liveQuote = true;
      console.log(
        `[Options Scalp] ${p.ticker} — refreshed live quote after resolve: `
        + `bid $${greeks.bid.toFixed(2)} ask $${greeks.ask.toFixed(2)} (was ${p.pricingSource})`,
      );
    }
  }

  if (!liveQuote) {
    await logScalpSkip(
      p.ticker,
      `no live option quote (pricing=${p.pricingSource}) — refusing BS-only limit`,
      { strike: p.strike, expiry: resolved.resolvedExpiry, right: p.right, pricingSource: p.pricingSource },
    );
    return false;
  }

  if (limitPrice < 0.10) {
    await logScalpSkip(p.ticker, `limit too thin ($${limitPrice.toFixed(2)})`, {
      strike: p.strike, expiry: resolved.resolvedExpiry,
    });
    return false;
  }

  // Place first — only persist paper_trades after a real fill.
  let result;
  try {
    result = await placeOptionsOrder({
      symbol:     p.ticker,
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
    console.error(`[Options Scalp] IB order failed for ${p.ticker}:`, msg);
    await logScalpSkip(p.ticker, `IB reject — ${msg}`, {
      strike: p.strike, expiry: resolved.resolvedExpiry, right: p.right, conId: resolved.conId,
    });
    return false;
  }

  const fill = await settleEntryOrder(result, p.contracts, p.ticker);
  if (!fill) {
    await logScalpSkip(p.ticker, 'no fill (timed out)', {
      strike: p.strike, expiry: resolved.resolvedExpiry, orderId: result.orderId,
    });
    return false;
  }
  const contracts = fill.filledQty;
  const fillPrice = fill.avgFillPrice;

  const notes = p.entryType === 'vwap_retest'
    ? `[SCALP] Buy ${p.right === 'C' ? 'call' : 'put'}: $${p.strike} exp ${resolved.resolvedExpiry} — VWAP retest @ $${(p.vwap ?? 0).toFixed(2)}`
    : `[SCALP] Buy ${p.right === 'C' ? 'call' : 'put'}: $${p.strike} exp ${resolved.resolvedExpiry} — intraday ${p.intradayMovePct > 0 ? '+' : ''}${p.intradayMovePct.toFixed(1)}%`;
  const scannerReason = p.entryType === 'vwap_retest'
    ? `VWAP retest scalp — δ ${Math.abs(delta).toFixed(2)}, bounce off VWAP $${(p.vwap ?? 0).toFixed(2)}, spread ${p.spreadPct.toFixed(1)}%`
    : `Options scalp — δ ${Math.abs(delta).toFixed(2)}, ${p.intradayMovePct > 0 ? '+' : ''}${p.intradayMovePct.toFixed(1)}% intraday, spread ${p.spreadPct.toFixed(1)}%`;

  const { data: trade, error } = await sb
    .from('paper_trades')
    .insert({
      ticker:           p.ticker,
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
      notes,
      scanner_reason:   scannerReason,
      metadata:         { con_id: resolved.conId, strategy: p.entryType ?? 'orb', contracts_requested: p.contracts },
    })
    .select('id')
    .single();

  if (error || !trade) {
    // Fill happened in IB but DB insert failed — CRITICAL so it surfaces for manual link.
    console.error(`[Options Scalp] DB insert failed AFTER fill for ${p.ticker} IB #${result.orderId}:`, error?.message);
    createAutoTradeEvent({
      ticker: p.ticker,
      event_type: 'error',
      action: 'failed',
      source: 'scanner',
      mode: 'OPTIONS_SCALP',
      message: `CRITICAL: scalp FILLED ${contracts}x in IB #${result.orderId} @ $${fillPrice.toFixed(2)} but paper_trades insert failed — link manually`,
      metadata: {
        orderId: result.orderId, fillPrice, contracts,
        strike: p.strike, expiry: resolved.resolvedExpiry, right: p.right, conId: resolved.conId,
        dbError: error?.message ?? 'unknown',
      },
    }).catch(() => {});
    return false;
  }

  console.log(`[Options Scalp] ✅ ${p.ticker} ${p.right === 'C' ? 'CALL' : 'PUT'} $${p.strike} ${contracts}/${p.contracts}x @ $${fillPrice.toFixed(2)} | IB #${result.orderId}`);

  createAutoTradeEvent({
    ticker:     p.ticker,
    event_type: 'success',
    action:     'executed',
    source:     'scanner',
    mode:       'OPTIONS_SCALP',
    message: p.entryType === 'vwap_retest'
      ? `📈 Scalp ${p.right === 'C' ? 'CALL' : 'PUT'} $${p.strike} exp ${resolved.resolvedExpiry} @ $${fillPrice.toFixed(2)} — VWAP retest (${p.right === 'C' ? 'bounce' : 'breakdown'}) @ $${(p.vwap ?? 0).toFixed(2)}`
      : `📈 Scalp ${p.right === 'C' ? 'CALL' : 'PUT'} $${p.strike} exp ${resolved.resolvedExpiry} @ $${fillPrice.toFixed(2)} — intraday ${p.intradayMovePct > 0 ? '+' : ''}${p.intradayMovePct.toFixed(1)}%`,
    metadata:   { strike: p.strike, expiry: resolved.resolvedExpiry, premium: fillPrice, contracts, delta, right: p.right, conId: resolved.conId },
  }).catch(() => {});

  return true;
}

// ── Runner Stop Trailing ──────────────────────────────────

/**
 * Trail the runner stop based on stock structure (higher lows for calls,
 * lower highs for puts) — Kay Capitals: "base your stop on the stock price,
 * not the option price. Every time a new higher low forms, bring your stop up."
 *
 * Uses the last N completed 5-min bars (excludes the current incomplete bar).
 * Returns the new stop price if a better level is found, or null if not.
 *
 * Minimum improvement required ($MIN_TRAIL_MOVE) prevents stop from creeping
 * on noise — the new level must be meaningfully better than the current stop.
 */
const MIN_TRAIL_MOVE = 0.15; // stock must move at least $0.15 to trail stop

function trailRunnerStop(
  bars: IntradayBar[],
  currentStop: number,
  right: 'C' | 'P',
): number | null {
  // Exclude last bar — it may still be forming (incomplete candle)
  const completed = bars.slice(0, -1);
  if (completed.length < 3) return null;

  // Scan backwards to find the most recent confirmed structure point
  for (let i = completed.length - 1; i >= 1; i--) {
    if (right === 'C') {
      // For calls: trail stop up to higher lows
      const thisLow = completed[i].low;
      const prevLow = completed[i - 1].low;
      if (thisLow > prevLow && thisLow > currentStop + MIN_TRAIL_MOVE) {
        return thisLow;
      }
    } else {
      // For puts: trail stop down to lower highs
      const thisHigh = completed[i].high;
      const prevHigh = completed[i - 1].high;
      if (thisHigh < prevHigh && thisHigh < currentStop - MIN_TRAIL_MOVE) {
        return thisHigh;
      }
    }
  }
  return null;
}

// ── Pure exit / sizing helpers ────────────────────────────

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ymd = (s: string) => s.replace(/-/g, '');
const round2 = (n: number) => Math.round(n * 100) / 100;
const OPEN_STATUSES = ['FILLED', 'PARTIAL'];

export interface ScalpRow {
  id: string;
  ticker: string;
  signal: string;
  status: string;
  option_strike: number;
  option_expiry: string;
  option_premium: number | null;
  option_contracts: number | null;
  quantity: number | null;
  ib_close_order_id: string | null;
  metadata: Record<string, unknown> | null;
  filled_at: string | null;
  notes: string | null;
}

export const SCALP_ROW_COLUMNS =
  'id, ticker, signal, status, option_strike, option_expiry, option_premium, option_contracts, quantity, ib_close_order_id, metadata, filled_at, notes';

/** Scalps are long premium: BUY = call, SELL = put. */
export const scalpRight = (signal: string): 'C' | 'P' => (signal === 'BUY' ? 'C' : 'P');

/** Contracts the row still holds — option_contracts until a close has filled part of it. */
export function scalpContractsRemaining(
  row: Pick<ScalpRow, 'status' | 'option_contracts' | 'quantity' | 'metadata'>,
): number {
  const total = row.option_contracts ?? row.quantity ?? 1;
  const rem = (row.metadata ?? {}).contracts_remaining;
  if (row.status === 'PARTIAL' && typeof rem === 'number' && rem >= 0) return Math.min(rem, total);
  return total;
}

/** First-target partial size: half (rounded down); none when fewer than 2 remain. */
export function partialContracts(remaining: number): number {
  return remaining >= 2 ? Math.floor(remaining / 2) : 0;
}

/** Never sell more than wanted, more than the row holds, or more than IB holds. */
export function planSellQty(desired: number, remaining: number, held: number): number {
  return Math.max(0, Math.floor(Math.min(desired, remaining, held)));
}

/** Round a sell limit DOWN to the option tick ($0.05 at/above $3, else $0.01), min $0.01. */
export function floorToTick(px: number): number {
  const tick = px >= 3 ? 0.05 : 0.01;
  return Math.max(0.01, round2(Math.floor(px / tick + 1e-9) * tick));
}

/** A tradeable two-sided quote, or null. Thresholds must not act on model prices or one-sided books. */
export function liveQuote(g: { bid: number; ask: number } | null | undefined): { bid: number; ask: number; mid: number } | null {
  if (!g || !(g.bid > 0) || !(g.ask > 0) || g.ask < g.bid) return null;
  return { bid: g.bid, ask: g.ask, mid: (g.bid + g.ask) / 2 };
}

/** Kay Capitals exits on raw mid: partial at +50%, full at +100%, stop at −50% before any partial. */
export function decideScalpExit(i: {
  premiumPaid: number; mid: number; isPartial: boolean; remaining: number;
}): { reason: string; contracts: number; partial: boolean } | null {
  if (!(i.premiumPaid > 0) || i.remaining <= 0) return null;
  const partialQty = i.isPartial ? 0 : partialContracts(i.remaining);
  if (partialQty > 0 && i.mid >= i.premiumPaid * PARTIAL_TARGET_MULT) {
    return { reason: 'partial_profit', contracts: partialQty, partial: true };
  }
  if (i.mid >= i.premiumPaid * PROFIT_TARGET_MULT) {
    return { reason: 'profit_target', contracts: i.remaining, partial: false };
  }
  if (!i.isPartial && i.mid <= i.premiumPaid * STOP_LOSS_MULT) {
    return { reason: 'stop_loss', contracts: i.remaining, partial: false };
  }
  return null;
}

/** EOD cancel/replace ladder: start at `base` (bid), step down max(1 tick, 5%) per re-price. */
export function eodSellLimit(base: number, step: number): number {
  const dec = Math.max(base >= 3 ? 0.05 : 0.01, base * 0.05);
  return floorToTick(Math.max(0.01, base - dec * step));
}

/** Expiry-day limit with no option quote: intrinsic − $0.05 from the stock price, min $0.01. */
export function expiryDaySellLimit(right: 'C' | 'P', strike: number, stockPrice: number): number {
  const intrinsic = Math.max(0, right === 'C' ? stockPrice - strike : strike - stockPrice);
  return floorToTick(Math.max(0.01, intrinsic - 0.05));
}

export function applyCloseFill(
  s: { remaining: number; realized: number; premiumPaid: number },
  filledQty: number,
  avgPx: number,
): { sold: number; remaining: number; realized: number } {
  const sold = Math.max(0, Math.min(filledQty, s.remaining));
  return { sold, remaining: s.remaining - sold, realized: s.realized + (avgPx - s.premiumPaid) * 100 * sold };
}

/**
 * Long contracts IB holds for one option. Matches conId when we stored it, else
 * symbol + right + strike + expiry (±1 day only if that is the single candidate).
 * Deduped per account+conId: overlapping reqPositions calls replay the same rows.
 */
export function findHeldContracts(
  positions: PositionData[],
  spec: { symbol: string; right: 'C' | 'P'; strike: number; expiry: string; conId?: number | null },
): { held: number; conId: number | null } {
  const sym = spec.symbol.toUpperCase();
  const byKey = new Map<string, PositionData>();
  for (const p of positions) {
    if (p.secType !== 'OPT' || (p.symbol ?? '').toUpperCase() !== sym) continue;
    byKey.set(`${p.account}:${p.conId || `${p.right}${p.strike}${p.expiry}`}`, p);
  }
  const opts = [...byKey.values()];
  const target = ymd(spec.expiry);
  const dayDiff = (e: string) => {
    const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    return Math.abs(t(ymd(e)) - t(target)) / 86_400_000;
  };
  const sameSeries = (p: PositionData) => p.right === spec.right && Math.abs((p.strike ?? NaN) - spec.strike) < 0.001;

  let matches = spec.conId ? opts.filter(p => p.conId === spec.conId) : [];
  if (!matches.length) matches = opts.filter(p => sameSeries(p) && ymd(p.expiry ?? '') === target);
  if (!matches.length) {
    const near = opts.filter(p => sameSeries(p) && p.expiry && dayDiff(p.expiry) <= 1);
    if (near.length === 1) matches = near;
  }
  const held = matches.reduce((s, p) => s + Math.max(0, p.position), 0);
  const best = matches.filter(p => p.position > 0).sort((a, b) => b.position - a.position)[0];
  return { held, conId: best?.conId || null };
}

// ── IB order settlement ───────────────────────────────────

/**
 * Cancel an order and wait until IB no longer lists it as working, so no fill can
 * land after we read ib_fills. False if IB still shows it working after ~12s.
 */
async function cancelAndConfirm(orderId: number, tag: string): Promise<boolean> {
  if (!isConnected()) return false;
  try {
    cancelOrder(orderId);
  } catch (err) {
    console.warn(`${tag} — cancel IB #${orderId} failed: ${err instanceof Error ? err.message : err}`);
  }
  for (let i = 0; i < 6; i++) {
    await sleep(2_000);
    const open = await requestOpenOrders().catch(() => null);
    if (open && !open.some(o => o.orderId === orderId && !/^(Cancelled|ApiCancelled|Filled|Inactive)$/.test(o.status))) {
      return true;
    }
  }
  return false;
}

/** Executions for an order once execDetails inserts have landed (two reads 1.5s apart). */
async function readSettledFills(orderId: number): Promise<{ filledQty: number; avgFillPrice: number } | null> {
  const first = await getOrderExecFills(orderId);
  await sleep(1_500);
  const second = await getOrderExecFills(orderId);
  if (!first || !second) return second ?? first;
  return second.filledQty >= first.filledQty ? second : first;
}

/**
 * What a BUY actually filled. A timed-out entry (including a 1-of-2 partial) is
 * cancelled first and its executions read from ib_fills — any filled quantity must
 * get a paper_trades row, or IB holds an untracked long.
 */
export async function settleEntryOrder(
  result: OptionsOrderResult,
  requested: number,
  ticker: string,
): Promise<{ filledQty: number; avgFillPrice: number } | null> {
  const tag = `[Options Scalp] ${ticker}`;
  if (!result.timedOut && result.avgFillPrice > 0) {
    const qty = result.filledQty > 0 ? Math.min(result.filledQty, requested) : requested;
    return { filledQty: qty, avgFillPrice: result.avgFillPrice };
  }
  if (!result.orderId) return null;

  const confirmed = await cancelAndConfirm(result.orderId, tag);
  const fills = await readSettledFills(result.orderId);
  if (!confirmed || !fills) {
    createAutoTradeEvent({
      ticker, event_type: 'error', action: 'failed', source: 'scanner', mode: 'OPTIONS_SCALP',
      message: `CRITICAL: scalp entry IB #${result.orderId} timed out and ${!confirmed ? 'IB did not confirm the cancel' : 'ib_fills could not be read'} — check IB for an untracked long`,
      metadata: { orderId: result.orderId, requested, filledSoFar: fills?.filledQty ?? null },
    }).catch(() => {});
  }
  if (!fills || fills.filledQty <= 0) return null;
  const qty = Math.min(fills.filledQty, requested);
  console.warn(`${tag} — entry IB #${result.orderId} timed out with ${qty}/${requested} filled @ $${fills.avgFillPrice.toFixed(2)} — recording the filled quantity`);
  return { filledQty: qty, avgFillPrice: fills.avgFillPrice };
}

// ── Close: one path for the manager, EOD sweep and basketball ──

interface PendingClose {
  order_id: number;
  qty: number;
  reason: string;
  partial: boolean;
  limit: number;
  placed_at: string;
  /** Another caller may cancel/settle the order only after this. */
  expires_at: string;
}

export type CloseOutcome = 'closed' | 'partial' | 'pending' | 'busy' | 'skipped' | 'failed';

export interface CloseRequest {
  /** Contracts wanted; capped at the row's remaining and at what IB holds. Default: all remaining. */
  contracts?: number;
  /** Sell limit — price it off the bid. */
  limitPrice: number;
  reason: string;
  /** First-target partial: the rest becomes a break-even runner. */
  partial?: boolean;
  /** Expiry day or later: book a write-off when IB holds none (never while IB still holds it). */
  writeOffIfFlat?: boolean;
  writeOffReason?: 'expired_worthless' | 'auto_exercised';
  timeoutMs?: number;
}

const _closeLocks = new Set<string>();
const _inFlightCloseOrders = new Set<number>();
const _timedOutCloseOrders = new Set<number>();
const _eodInProgress = new Set<string>();

async function withCloseLock<T>(tradeId: string, fn: () => Promise<T>): Promise<T | 'busy'> {
  if (_closeLocks.has(tradeId)) return 'busy';
  _closeLocks.add(tradeId);
  try {
    return await fn();
  } finally {
    _closeLocks.delete(tradeId);
  }
}

async function loadScalpRow(id: string): Promise<ScalpRow | null> {
  const { data, error } = await getSupabase().from('paper_trades').select(SCALP_ROW_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new Error(`load ${id}: ${error.message}`);
  return (data as ScalpRow | null) ?? null;
}

function withoutPending(meta: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...meta };
  delete rest.pending_close;
  return rest;
}

/** Merge into metadata under the close lock so a concurrent claim's pending_close isn't overwritten. */
async function patchScalpMetadata(id: string, patch: Record<string, unknown>): Promise<void> {
  await withCloseLock(id, async () => {
    const row = await loadScalpRow(id);
    if (!row || !OPEN_STATUSES.includes(row.status)) return;
    await getSupabase().from('paper_trades').update({ metadata: { ...(row.metadata ?? {}), ...patch } }).eq('id', id);
  });
}

function scalpAlert(ticker: string, eventType: 'error' | 'warning', message: string, metadata: Record<string, unknown>): void {
  createAutoTradeEvent({ ticker, event_type: eventType, action: 'failed', source: 'scanner', mode: 'OPTIONS_SCALP', message, metadata })
    .catch(() => {});
}

/**
 * Sell-to-close under a per-trade lock. Steps: settle any earlier close order
 * (cancel, then book its fills), cap the quantity at IB's held contracts, claim the
 * row by moving ib_close_order_id off the value we read (a second caller's update
 * matches nothing), place with that pre-allocated id, then book the actual fill.
 * A timeout leaves the status unchanged and the stamp in place for the ib_fills trigger.
 */
export async function closeScalpPosition(tradeId: string, req: CloseRequest): Promise<CloseOutcome> {
  return withCloseLock(tradeId, async () => {
    try {
      return await closeScalpPositionLocked(tradeId, req);
    } catch (err) {
      console.error(`[Options Scalp] close ${tradeId} [${req.reason}] errored — left as is: ${err instanceof Error ? err.message : err}`);
      return 'busy' as const;
    }
  });
}

async function closeScalpPositionLocked(tradeId: string, req: CloseRequest): Promise<CloseOutcome> {
  const loaded = await loadScalpRow(tradeId);
  if (!loaded) return 'skipped';
  if (!OPEN_STATUSES.includes(loaded.status)) return 'closed';

  const settled = await settlePendingClose(loaded);
  if (settled === 'busy' || settled === 'closed') return settled;
  const row = settled;

  const tag = `[Options Scalp] ${row.ticker}`;
  const right = scalpRight(row.signal);
  const label = `${right === 'C' ? 'CALL' : 'PUT'} $${row.option_strike}`;
  const meta = row.metadata ?? {};
  const remaining = scalpContractsRemaining(row);
  const expiry = ymd(row.option_expiry ?? '');
  const today = ymd(getEtDateKey());

  if (!isConnected()) {
    console.warn(`${tag} — IB disconnected, cannot close [${req.reason}], leaving open`);
    return 'busy';
  }
  let positions: PositionData[];
  try {
    positions = await requestPositions();
  } catch (err) {
    console.warn(`${tag} — IB positions unavailable (${err instanceof Error ? err.message : err}), leaving open`);
    return 'busy';
  }
  if (!positions.length) {
    console.warn(`${tag} — IB returned an empty position snapshot; not trusting it, leaving open`);
    return 'busy';
  }

  const { held, conId } = findHeldContracts(positions, {
    symbol: row.ticker, right, strike: row.option_strike, expiry,
    conId: typeof meta.con_id === 'number' ? meta.con_id : null,
  });

  if (held <= 0) {
    if (req.writeOffIfFlat && expiry <= today) {
      await writeOffScalp(row, req.writeOffReason ?? 'expired_worthless', remaining);
      return 'closed';
    }
    console.error(`${tag} — DB has ${remaining}x ${label} ${expiry} open but IB holds none; not selling [${req.reason}]`);
    scalpAlert(row.ticker, 'error', `Scalp ${label} ${expiry} open in DB (${remaining}x) but IB holds none — not selling; needs review`, {
      tradeId, reason: req.reason, expiry, strike: row.option_strike, right,
    });
    return 'skipped';
  }
  if (expiry < today) {
    scalpAlert(row.ticker, 'error', `CRITICAL: scalp ${label} expired ${expiry} but IB still holds ${held}x — manual review`, {
      tradeId, expiry, held,
    });
    return 'skipped';
  }
  if (!isRegularSessionOpen()) {
    scalpAlert(row.ticker, 'warning', `Scalp ${label} close [${req.reason}] deferred — market closed, IB holds ${held}x`, {
      tradeId, reason: req.reason, held,
    });
    return 'skipped';
  }

  if (held < remaining) console.warn(`${tag} — IB holds ${held}, DB expects ${remaining}; selling at most ${held}`);
  const qty = planSellQty(req.contracts ?? remaining, remaining, held);
  if (qty <= 0) return 'skipped';
  const limitPrice = floorToTick(req.limitPrice);

  const orderId = getNextOrderId();
  if (!(orderId > 0)) return 'busy';
  const timeoutMs = req.timeoutMs ?? CLOSE_ORDER_TIMEOUT_MS;
  const now = Date.now();
  const pending: PendingClose = {
    order_id: orderId, qty, reason: req.reason, partial: !!req.partial && qty < remaining, limit: limitPrice,
    placed_at: new Date(now).toISOString(), expires_at: new Date(now + timeoutMs + 15_000).toISOString(),
  };
  const priorIds = Array.isArray(meta.close_order_ids) ? meta.close_order_ids : [];
  const claimedMeta = { ...meta, pending_close: pending, close_order_ids: [...priorIds, orderId] };

  const sb = getSupabase();
  let claim = sb.from('paper_trades')
    .update({ ib_close_order_id: String(orderId), metadata: claimedMeta })
    .eq('id', row.id)
    .in('status', OPEN_STATUSES);
  claim = row.ib_close_order_id == null
    ? claim.is('ib_close_order_id', null)
    : claim.eq('ib_close_order_id', row.ib_close_order_id);
  const { data: claimed, error: claimErr } = await claim.select('id');
  if (claimErr || !claimed?.length) {
    console.warn(`${tag} — close claim lost [${req.reason}] (${claimErr?.message ?? 'row changed underneath'}) — another close owns it`);
    return 'busy';
  }
  const claimedRow: ScalpRow = { ...row, ib_close_order_id: String(orderId), metadata: claimedMeta };

  const account = getDefaultAccount() ?? undefined;
  console.log(`${tag} — SELL ${qty}x ${label} @ $${limitPrice.toFixed(2)} [${req.reason}] IB #${orderId} (IB holds ${held}, row ${remaining})`);
  _inFlightCloseOrders.add(orderId);
  let result: OptionsOrderResult;
  try {
    result = await placeOptionsOrder({
      symbol: row.ticker, right, strike: row.option_strike, expiry,
      contracts: qty, limitPrice, action: 'SELL', tif: 'DAY',
      preAllocatedOrderId: orderId, timeoutMs,
      ...(conId ? { conId } : { tradingClass: optionTradingClassFor(row.ticker) }),
      ...(account ? { account } : {}),
    });
  } catch (err) {
    _inFlightCloseOrders.delete(orderId);
    const msg = err instanceof Error ? err.message : String(err);
    // A DAY order IB cancels after a partial fill also lands here.
    const fills = await readSettledFills(orderId);
    if (fills && fills.filledQty > 0) return applyScalpCloseFill(claimedRow, pending, fills.filledQty, fills.avgFillPrice);
    await sb.from('paper_trades').update({ metadata: withoutPending(claimedMeta) }).eq('id', row.id).in('status', OPEN_STATUSES);
    console.error(`${tag} — close order FAILED [${req.reason}] — leaving open, will retry: ${msg}`);
    scalpAlert(row.ticker, 'error', `Close order failed [${req.reason}] — position left OPEN in IB: ${msg}`, {
      reason: req.reason, limitPrice, qty, orderId,
    });
    return 'failed';
  }
  _inFlightCloseOrders.delete(orderId);

  if (result.timedOut) {
    _timedOutCloseOrders.add(orderId);
    console.warn(
      `${tag} — close IB #${orderId} [${req.reason}] not filled in ${timeoutMs / 1000}s`
      + `${result.filledQty > 0 ? ` (${result.filledQty}/${qty} so far)` : ''} — status unchanged; cancelled and booked before any re-attempt`,
    );
    return 'pending';
  }
  return applyScalpCloseFill(claimedRow, pending, result.filledQty > 0 ? result.filledQty : qty, result.avgFillPrice);
}

/**
 * Resolve a close order left by an earlier attempt: cancel it, wait for IB to stop
 * working it, then book whatever filled. Returns the fresh row, or 'busy' while the
 * order may still be live (never re-price on top of a working order).
 */
async function settlePendingClose(row: ScalpRow): Promise<ScalpRow | 'busy' | 'closed'> {
  const pending = (row.metadata ?? {}).pending_close as PendingClose | undefined;
  if (!pending?.order_id) return row;
  const id = pending.order_id;
  const tag = `[Options Scalp] ${row.ticker}`;
  if (_inFlightCloseOrders.has(id)) return 'busy';
  if (!_timedOutCloseOrders.has(id) && Date.now() < Date.parse(pending.expires_at)) return 'busy';

  if (!(await cancelAndConfirm(id, tag))) {
    console.warn(`${tag} — close IB #${id} still working after cancel; not re-pricing yet`);
    return 'busy';
  }
  const fills = await readSettledFills(id);
  if (!fills) return 'busy';
  _timedOutCloseOrders.delete(id);

  if (fills.filledQty > 0) {
    console.log(`${tag} — earlier close IB #${id} filled ${fills.filledQty}/${pending.qty} @ $${fills.avgFillPrice.toFixed(2)} — booking it`);
    if (await applyScalpCloseFill(row, pending, fills.filledQty, fills.avgFillPrice) === 'closed') return 'closed';
  } else {
    await getSupabase().from('paper_trades')
      .update({ metadata: withoutPending(row.metadata ?? {}) })
      .eq('id', row.id)
      .in('status', OPEN_STATUSES);
  }
  const fresh = await loadScalpRow(row.id);
  return fresh && OPEN_STATUSES.includes(fresh.status) ? fresh : 'closed';
}

async function applyScalpCloseFill(row: ScalpRow, pending: PendingClose, filledQty: number, avgPx: number): Promise<CloseOutcome> {
  const sb = getSupabase();
  const meta = withoutPending(row.metadata ?? {});
  const premiumPaid = row.option_premium ?? 0;
  const before = scalpContractsRemaining(row);
  const prevRealized = typeof meta.partial_realized_pnl === 'number' ? meta.partial_realized_pnl : 0;
  const { sold, remaining, realized } = applyCloseFill({ remaining: before, realized: prevRealized, premiumPaid }, filledQty, avgPx);
  const right = scalpRight(row.signal);
  const label = `${right === 'C' ? 'CALL' : 'PUT'} $${row.option_strike}`;
  const nowIso = new Date().toISOString();

  if (remaining <= 0) {
    const pnl = round2(realized);
    const { data: done } = await sb.from('paper_trades').update({
      status:       'CLOSED',
      close_reason: pending.reason,
      close_price:  avgPx,
      closed_at:    nowIso,
      pnl,
      metadata:     { ...meta, partial_realized_pnl: realized, contracts_remaining: 0 },
    }).eq('id', row.id).in('status', OPEN_STATUSES).select('id');
    if (!done?.length) {
      // The ib_fills trigger closed it first with IB's realized P&L — keep that, restore our reason.
      await sb.from('paper_trades').update({ close_reason: pending.reason }).eq('id', row.id).eq('close_reason', 'ib_close_fill');
    }

    const pnlStr = pnl >= 0 ? `+$${pnl.toFixed(0)}` : `-$${Math.abs(pnl).toFixed(0)}`;
    console.log(`[Options Scalp] ${row.ticker} closed [${pending.reason}] ${sold}x @ $${avgPx.toFixed(2)} | total P&L ${pnlStr}`);
    createAutoTradeEvent({
      ticker:     row.ticker,
      event_type: pnl >= 0 ? 'success' : 'warning',
      action:     'closed',
      source:     'scanner',
      mode:       'OPTIONS_SCALP',
      message:    `${pnl >= 0 ? '✅' : '🛑'} Scalp ${label} closed [${pending.reason}] @ $${avgPx.toFixed(2)} | P&L ${pnlStr}`,
      metadata:   { reason: pending.reason, totalPnl: pnl, closePremium: avgPx, premiumPaid, contractsSold: sold, orderId: pending.order_id },
    }).catch(() => {});
    return 'closed';
  }

  const contractPnl = realized - prevRealized;
  await sb.from('paper_trades').update({
    status: 'PARTIAL',
    pnl:    round2(realized), // realized portion only; unrealized updated each cycle
    metadata: {
      ...meta,
      partial_realized_pnl: realized,
      contracts_remaining:  remaining,
      ...(pending.partial
        ? { break_even_premium: premiumPaid, partial_close_reason: pending.reason, partial_closed_at: nowIso }
        : { close_intent: pending.reason }),
    },
  }).eq('id', row.id).in('status', OPEN_STATUSES);

  const pnlStr = contractPnl >= 0 ? `+$${contractPnl.toFixed(0)}` : `-$${Math.abs(contractPnl).toFixed(0)}`;
  const tail = pending.partial ? 'runner to break-even' : `${remaining} still open — will finish the ${pending.reason} close`;
  console.log(`[Options Scalp] ${row.ticker} partial close [${pending.reason}] ${sold}x @ $${avgPx.toFixed(2)} | realized ${pnlStr} | ${tail}`);
  createAutoTradeEvent({
    ticker:     row.ticker,
    event_type: 'success',
    action:     'closed',
    source:     'scanner',
    mode:       'OPTIONS_SCALP',
    message:    `📊 Scalp ${label} partial [${pending.reason}] ${sold}x @ $${avgPx.toFixed(2)} | ${pnlStr} locked | ${tail}`,
    metadata:   { reason: pending.reason, contractPnl, closePremium: avgPx, premiumPaid, contractsSold: sold, newRemaining: remaining, orderId: pending.order_id },
  }).catch(() => {});
  return 'partial';
}

/** Book a contract IB no longer holds after expiry: worthless, or exercised into stock. */
async function writeOffScalp(row: ScalpRow, reason: 'expired_worthless' | 'auto_exercised', remaining: number): Promise<void> {
  const meta = withoutPending(row.metadata ?? {});
  const premiumPaid = row.option_premium ?? 0;
  const prevRealized = typeof meta.partial_realized_pnl === 'number' ? meta.partial_realized_pnl : 0;
  const right = scalpRight(row.signal);
  const label = `${right === 'C' ? 'CALL' : 'PUT'} $${row.option_strike}`;

  // auto_exercised: the contract expired on a prior day and OCC exercised it into stock.
  // A PUT becomes a SHORT that reconcileIBShorts covers; a CALL becomes a LONG that
  // reconcileIBLongs does NOT auto-close. pnl stays null until the stock leg is reconciled.
  const pnl = reason === 'auto_exercised' ? null : round2(prevRealized - premiumPaid * 100 * remaining);

  await getSupabase().from('paper_trades').update({
    status:       'CLOSED',
    close_reason: reason,
    close_price:  0,
    closed_at:    new Date().toISOString(),
    pnl,
    metadata:     { ...meta, contracts_remaining: 0 },
  }).eq('id', row.id).in('status', OPEN_STATUSES);

  const pnlStr = pnl == null
    ? 'pending stock reconciliation'
    : pnl >= 0 ? `+$${pnl.toFixed(0)}` : `-$${Math.abs(pnl).toFixed(0)}`;
  console.log(`[Options Scalp] ${row.ticker} closed [${reason}] — IB holds none | total P&L ${pnlStr}`);
  const exercisedLeg = right === 'C' ? 'LONG shares (reconcileIBLongs will NOT auto-close — manual review)' : 'SHORT shares (reconcileIBShorts will cover)';
  createAutoTradeEvent({
    ticker:     row.ticker,
    event_type: pnl == null ? 'warning' : pnl >= 0 ? 'success' : 'warning',
    action:     'closed',
    source:     'scanner',
    mode:       'OPTIONS_SCALP',
    message:    pnl == null
      ? `⚠️ Scalp ${label} was auto-exercised ITM (missed intraday close) → ${exercisedLeg}; P&L pending stock reconciliation`
      : `🛑 Scalp ${label} closed [${reason}] @ $0.00 | P&L ${pnlStr}`,
    metadata:   { reason, totalPnl: pnl, closePremium: 0, premiumPaid, contractsRemaining: remaining },
  }).catch(() => {});
}

/** Past-expiry row: the contract no longer trades — book it once IB shows it gone. */
async function closeExpiredScalp(row: ScalpRow): Promise<CloseOutcome> {
  const right = scalpRight(row.signal);
  const q = await fetchQuote(row.ticker);
  const px = q?.price ?? null;
  const isItm = px != null && (right === 'C' ? px > row.option_strike : px < row.option_strike);
  const reason = isItm ? 'auto_exercised' : 'expired_worthless';
  console.log(`[Options Scalp] ${row.ticker} — option_expiry ${row.option_expiry} is past (stock ${px != null ? `$${px.toFixed(2)}` : 'n/a'}) → ${reason} if IB no longer holds it`);
  return closeScalpPosition(row.id, { limitPrice: 0.01, reason, writeOffIfFlat: true, writeOffReason: reason });
}

// ── Position Management ───────────────────────────────────

/**
 * Called every 15 min during market hours.
 * Implements Kay Capitals partial-exit framework:
 *   1. At +50% (PARTIAL_TARGET): sell half (2+ contracts only), move stop on runner to break-even
 *   2. At +100% (PROFIT_TARGET): close all remaining contracts
 *   3. Break-even stop: if already partially exited and premium drops to entry → close runner
 *   4. Stop loss at -50%: only applies before any partial exit
 * Thresholds use the raw bid/ask mid and need a real two-sided quote; sells are priced at the bid.
 */
export async function manageScalpPositions(): Promise<void> {
  const cutoff = getMarketCloseMinutesET() - MANAGE_CUTOFF_BEFORE_CLOSE_MIN;
  if (getEtMinutes() >= cutoff) {
    console.log(`[Options Scalp] Past ${fmtEtMinutes(cutoff)} — EOD close owns open scalps, skipping management`);
    return;
  }

  // No opened_at filter — include stale scalps from prior days so they get
  // management until the EOD close sweeps them.
  const { data: positions, error: posErr } = await getSupabase()
    .from('paper_trades')
    .select(SCALP_ROW_COLUMNS)
    .eq('mode', 'OPTIONS_SCALP')
    .in('status', OPEN_STATUSES);

  if (posErr) {
    console.error(`[Options Scalp] Management query failed — open scalps NOT managed: ${posErr.message}`);
    return;
  }
  if (!positions?.length) return;

  const today = ymd(getEtDateKey());
  for (const pos of positions as ScalpRow[]) {
    if (_closeLocks.has(pos.id) || _eodInProgress.has(pos.id)) continue;
    try {
      await manageOneScalp(pos, today);
    } catch (err) {
      console.error(`[Options Scalp] ${pos.ticker} — management error: ${err instanceof Error ? err.message : err}`);
    }
  }
}

async function manageOneScalp(listed: ScalpRow, today: string): Promise<void> {
  // Past expiry: the contract no longer trades; book it once IB shows it gone.
  if (ymd(listed.option_expiry ?? '') < today) {
    await closeExpiredScalp(listed);
    return;
  }

  let pos = listed;
  if ((pos.metadata ?? {}).pending_close) {
    const settled = await withCloseLock(pos.id, async () => {
      const fresh = await loadScalpRow(pos.id);
      return fresh && OPEN_STATUSES.includes(fresh.status) ? settlePendingClose(fresh) : 'closed' as const;
    });
    if (settled === 'busy' || settled === 'closed') return;
    pos = settled;
  }

  const premiumPaid = pos.option_premium ?? 0;
  if (premiumPaid <= 0) return;

  const right = scalpRight(pos.signal);
  const meta = pos.metadata ?? {};
  const isPartiallyExited = pos.status === 'PARTIAL';
  const contractsRemaining = scalpContractsRemaining(pos);
  // After first partial, runner stop moves to entry premium (break-even)
  const breakEvenPremium = (meta.break_even_premium as number | undefined) ?? premiumPaid;

  // Get current stock price for Greek lookup
  const q = await fetchQuote(pos.ticker);
  if (!q?.price) {
    console.log(`[Options Scalp] ${pos.ticker} — quote unavailable, skipping management cycle`);
    return;
  }

  const greeks = await getOptionGreeksForContract(
    pos.ticker, pos.option_strike, pos.option_expiry, right, q.price,
  );
  if (!greeks) {
    if (ymd(pos.option_expiry ?? '') === today) {
      const isItm = right === 'C' ? q.price > pos.option_strike : q.price < pos.option_strike;
      if (isItm) {
        // ITM with no quote: sell marketable now rather than risk auto-exercise into stock.
        const limit = expiryDaySellLimit(right, pos.option_strike, q.price);
        console.log(`[Options Scalp] ${pos.ticker} — Greeks null on expiry day, ITM (stock $${q.price.toFixed(2)} vs $${pos.option_strike}${right}) → SELL @ $${limit.toFixed(2)} (intrinsic − $0.05)`);
        await closeScalpPosition(pos.id, { limitPrice: limit, reason: 'eod_close', writeOffIfFlat: true });
      } else {
        console.log(`[Options Scalp] ${pos.ticker} — Greeks null on expiry day, OTM — no write-off while IB may still hold it; EOD close sells or books it`);
      }
      return;
    }
    console.log(`[Options Scalp] ${pos.ticker} — Greeks unavailable (IB disconnected?), skipping cycle`);
    return;
  }

  const quote = liveQuote(greeks);
  if (!quote) {
    console.log(`[Options Scalp] ${pos.ticker} — no two-sided quote (bid $${greeks.bid.toFixed(2)} ask $${greeks.ask.toFixed(2)}), skipping exit checks`);
    return;
  }
  const currentPremium = quote.mid;
  const sellAt = quote.bid;

  // A full close that only partly filled: finish it before any runner logic.
  if (typeof meta.close_intent === 'string') {
    console.log(`[Options Scalp] ${pos.ticker} — finishing ${meta.close_intent} close on ${contractsRemaining} remaining @ bid $${sellAt.toFixed(2)}`);
    await closeScalpPosition(pos.id, { limitPrice: sellAt, reason: meta.close_intent });
    return;
  }

  // Live P&L = already-realized partial P&L + unrealized on remaining contracts
  const partialRealized = (meta.partial_realized_pnl as number | undefined) ?? 0;
  const livePnl = partialRealized + (currentPremium - premiumPaid) * 100 * contractsRemaining;
  await getSupabase().from('paper_trades').update({ pnl: livePnl }).eq('id', pos.id).in('status', OPEN_STATUSES);

  const profitPct = ((currentPremium - premiumPaid) / premiumPaid) * 100;

  // ── Runner trailing stop (stock-price based, PARTIAL positions only) ──
  // Kay Capitals: "trail your stop based on higher highs and higher lows,
  // not the option premium."
  if (isPartiallyExited) {
    const runnerStop = (meta.runner_stop_price as number | undefined);

    if (runnerStop == null) {
      // First cycle after partial: initialize runner stop to current stock price
      // (with a tiny buffer so it doesn't exit immediately on noise)
      const initialStop = right === 'C'
        ? q.price * 0.998   // 0.2% below current for calls
        : q.price * 1.002;  // 0.2% above current for puts
      await patchScalpMetadata(pos.id, { runner_stop_price: initialStop });
      console.log(`[Options Scalp] ${pos.ticker} — runner stop initialized @ $${initialStop.toFixed(2)} (stock $${q.price.toFixed(2)})`);

    } else {
      // Kay Capitals: 2-min chart for first 30 min (9:30–10:00), 5-min chart 10:00–11:00.
      // Use whichever interval matches the session window the trade was entered in.
      const entryHour = pos.filled_at ? Math.floor(getEtMinutes(new Date(pos.filled_at)) / 60) : 10;
      const barInterval: '2m' | '5m' = entryHour < 10 ? '2m' : '5m';

      const intradayBars = await fetchIntradayBars(pos.ticker, barInterval, '1d');
      if (intradayBars && intradayBars.length >= 4) {
        console.log(`[Options Scalp] ${pos.ticker} — checking runner stop on ${barInterval} bars (${intradayBars.length} candles)`);
        const newStop = trailRunnerStop(intradayBars, runnerStop, right);
        if (newStop !== null) {
          await patchScalpMetadata(pos.id, { runner_stop_price: newStop });
          console.log(`[Options Scalp] ${pos.ticker} — runner stop trailed: $${runnerStop.toFixed(2)} → $${newStop.toFixed(2)}`);
          meta.runner_stop_price = newStop; // use updated value for exit check below
        }
      }

      // Check if stock price has crossed the runner stop
      const activeStop = (meta.runner_stop_price as number | undefined) ?? runnerStop;
      const stopHit = right === 'C'
        ? q.price <= activeStop
        : q.price >= activeStop;

      if (stopHit) {
        console.log(`[Options Scalp] ${pos.ticker} — runner stock stop hit (stock $${q.price.toFixed(2)} ${right === 'C' ? '<=' : '>='} stop $${activeStop.toFixed(2)})`);
        await closeScalpPosition(pos.id, { limitPrice: sellAt, reason: 'runner_stop' });
        return;
      }

      // Fallback: break-even option premium stop (in case stock stop isn't yet set or is stale)
      if (currentPremium <= breakEvenPremium) {
        console.log(`[Options Scalp] ${pos.ticker} — runner break-even stop @ mid $${currentPremium.toFixed(2)} (entry $${breakEvenPremium.toFixed(2)})`);
        await closeScalpPosition(pos.id, { limitPrice: sellAt, reason: 'break_even_stop' });
        return;
      }
    }
  }

  const exit = decideScalpExit({ premiumPaid, mid: currentPremium, isPartial: isPartiallyExited, remaining: contractsRemaining });
  if (!exit) return;
  console.log(
    `[Options Scalp] ${pos.ticker} — ${exit.reason} (${profitPct >= 0 ? '+' : ''}${profitPct.toFixed(0)}%) @ mid $${currentPremium.toFixed(2)}`
    + ` — selling ${exit.contracts}/${contractsRemaining} @ bid $${sellAt.toFixed(2)}${exit.partial ? ', runner to break-even' : ''}`,
  );
  await closeScalpPosition(pos.id, { contracts: exit.contracts, partial: exit.partial, limitPrice: sellAt, reason: exit.reason });
}

/**
 * EOD close — called at 3:45 PM ET (12:45 PM on early-close days).
 * Force-closes ALL open scalp positions regardless of when they were opened.
 * (The previous filter .gte('opened_at', todayStart) caused scalps from prior
 * days to get permanently stuck as FILLED with no close record.)
 */
export async function closeAllScalpPositionsEod(): Promise<void> {
  const { data: positions, error } = await getSupabase()
    .from('paper_trades')
    .select(SCALP_ROW_COLUMNS)
    .eq('mode', 'OPTIONS_SCALP')
    .in('status', OPEN_STATUSES);

  if (error) {
    console.error(`[Options Scalp] EOD close query failed — open scalps NOT closed: ${error.message}`);
    return;
  }
  if (!positions?.length) return;

  console.log(`[Options Scalp] EOD close — ${positions.length} open scalp(s)`);
  await closeScalpRowsAtEod(positions as ScalpRow[], '[Options Scalp]');
}

/**
 * Hard-close scalp rows before the bell: cancel/replace at the bid (stepping down)
 * until IB shows the contract flat or 2 min before close (early-close aware), then
 * raise a CRITICAL event for anything still held. Rows run concurrently; a row
 * already in another EOD loop (basketball 3:30 → scalp 3:45) is skipped.
 */
export async function closeScalpRowsAtEod(rows: ScalpRow[], tag: string): Promise<void> {
  await Promise.all(rows.map(async row => {
    if (_eodInProgress.has(row.id)) {
      console.log(`${tag} ${row.ticker} — EOD close already running for this trade`);
      return;
    }
    _eodInProgress.add(row.id);
    try {
      await closeOneAtEod(row, tag);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${tag} ${row.ticker} — EOD close errored: ${msg}`);
      scalpAlert(row.ticker, 'error', `CRITICAL: scalp EOD close errored (${msg}) — check IB for an open position`, { tradeId: row.id });
    } finally {
      _eodInProgress.delete(row.id);
    }
  }));
}

async function fetchStockPriceWithRetry(ticker: string, tag: string): Promise<number | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const q = await fetchQuote(ticker);
    if (q?.price) return q.price;
    if (attempt < 3) {
      console.log(`${tag} — Yahoo quote unavailable (attempt ${attempt}/3), retrying in 3s...`);
      await sleep(3_000);
    }
  }
  return null;
}

async function closeOneAtEod(row: ScalpRow, tag: string): Promise<void> {
  const t = `${tag} ${row.ticker}`;
  const right = scalpRight(row.signal);
  const label = `${right === 'C' ? 'CALL' : 'PUT'} $${row.option_strike}`;
  const expiry = ymd(row.option_expiry ?? '');
  const today = ymd(getEtDateKey());
  if (expiry < today) {
    await closeExpiredScalp(row);
    return;
  }

  const deadline = getMarketCloseMinutesET() - EOD_DEADLINE_BEFORE_CLOSE_MIN;
  let outcome: CloseOutcome = 'busy';
  let failures = 0;
  let step = 0;
  while (getEtMinutes() < deadline) {
    const stockPrice = await fetchStockPriceWithRetry(row.ticker, t);
    const greeks = stockPrice
      ? await getOptionGreeksForContract(row.ticker, row.option_strike, row.option_expiry, right, stockPrice)
      : null;
    const quote = liveQuote(greeks);
    // Expiry day: a missing quote means a dying contract, not a disconnect — intrinsic is the floor.
    let base: number | null = null;
    if (quote) base = quote.bid;
    else if (stockPrice != null && expiry === today) base = expiryDaySellLimit(right, row.option_strike, stockPrice);
    else if (greeks && greeks.bid > 0) base = greeks.bid;
    else if (greeks?.modelPrice && greeks.modelPrice > 0) base = greeks.modelPrice;

    if (base == null) {
      if (++failures >= 3) break;
      console.warn(`${t} — no price to close at (stock ${stockPrice ?? 'n/a'}, option quote unavailable), retrying in 10s`);
      await sleep(10_000);
      continue;
    }

    outcome = await closeScalpPosition(row.id, {
      limitPrice: eodSellLimit(base, step),
      reason: 'eod_close',
      writeOffIfFlat: expiry === today,
      timeoutMs: EOD_ORDER_TIMEOUT_MS,
    });
    if (outcome === 'closed' || outcome === 'skipped') break;
    if (outcome === 'failed' && ++failures >= 3) break;
    if (outcome === 'pending' || outcome === 'partial') step++;
    if (outcome === 'busy') await sleep(10_000);
  }
  if (outcome === 'closed') return;

  const fresh = await loadScalpRow(row.id).catch(() => null);
  if (fresh && !OPEN_STATUSES.includes(fresh.status)) return;
  const pending = (fresh?.metadata ?? {}).pending_close as PendingClose | undefined;
  console.error(`${t} — still open after EOD close attempts (last outcome ${outcome})`);
  scalpAlert(
    row.ticker, 'error',
    `CRITICAL: scalp ${label} ${expiry} still open after EOD close (${outcome})`
    + `${pending ? ` — IB #${pending.order_id} may still be working` : ''}; `
    + `${expiry === today ? 'ITM contracts auto-exercise at expiry' : 'will be held overnight'} unless closed manually`,
    { tradeId: row.id, outcome, expiry, strike: row.option_strike, right, pendingOrderId: pending?.order_id ?? null },
  );
}
