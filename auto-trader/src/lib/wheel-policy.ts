/**
 * Wheel policy — which names we sell puts on, how much assignment risk we carry,
 * and what to do with assigned shares that are deep underwater.
 *
 * Decided Dec 8 2026 after the 90-day review: closed puts/calls booked +$6.7K while
 * the eight assigned names sat at −$37K unrealized (ORCL −$14K, NBIS −$11K). See
 * docs/cursor/2026-12-08-wheel-strategy-changes.md.
 */

import { getSupabase } from './supabase.js';
import { ACTIVE_STATUSES } from '../../../shared/trade-status-sets.js';
import { finnhubFetch, FINNHUB_KEY } from './finnhub.js';
import { requestPositions } from '../ib-connection.js';

/** Broad index ETFs — diversified, so they get a larger per-name cap. */
export const WHEEL_INDEX_ETFS = new Set(['QQQ', 'SPY', 'RSP']);

/**
 * The only names the wheel sells puts on. Index/sector ETFs, Brandon's quality list,
 * and the stable large caps. Deliberately not the shared options_watchlist: scalps,
 * spreads, LEAPs and the dip watcher read that table, and the weekly screener
 * auto-promotes new names into it.
 */
export const WHEEL_PUT_UNIVERSE = new Set([
  ...WHEEL_INDEX_ETFS, 'SMH',
  'NVDA', 'TSM', 'AVGO', 'META', 'GOOGL', 'ASML', 'BAC',
  'AAPL', 'MSFT', 'AMZN', 'JPM', 'V', 'MA', 'COST', 'HD', 'JNJ', 'KO', 'UNH', 'XOM',
  'ABBV', 'AMGN', 'GILD', 'VRTX', 'ADI', 'ORCL',
]);

/** ETFs in the universe — skip single-stock fundamentals and use the index-ETF yield floor. */
export const WHEEL_ETFS = new Set([...WHEEL_INDEX_ETFS, 'SMH']);

/** Tier for universe names that have no options_watchlist row (everything else defaults to STABLE). */
export const WHEEL_DEFAULT_TIER: Record<string, 'STABLE' | 'GROWTH'> = { TSM: 'GROWTH', ASML: 'GROWTH' };

/**
 * A held quality name that fails this many daily reviews in a row (fundamentals D/F or a hard
 * news red flag) is handled as off-list; it is restored after this many passes in a row.
 */
export const WHEEL_DEMOTE_AFTER_FAILS = 3;
export const WHEEL_RESTORE_AFTER_PASSES = 3;

/** Replays daily review results, oldest first. */
export function isDemotedByReviews(passes: boolean[]): boolean {
  let demoted = false;
  let streak = 0;
  let last: boolean | null = null;
  for (const p of passes) {
    streak = p === last ? streak + 1 : 1;
    last = p;
    if (!p && streak >= WHEEL_DEMOTE_AFTER_FAILS) demoted = true;
    if (p && demoted && streak >= WHEEL_RESTORE_AFTER_PASSES) demoted = false;
  }
  return demoted;
}

const _demotedQuality = new Set<string>();

export function setDemotedQualityTickers(tickers: Iterable<string>): void {
  _demotedQuality.clear();
  for (const t of tickers) _demotedQuality.add(t.toUpperCase());
}

export function getDemotedQualityTickers(): string[] {
  return [..._demotedQuality];
}

export function isWheelQualityTicker(ticker: string): boolean {
  const t = ticker.toUpperCase();
  return WHEEL_PUT_UNIVERSE.has(t) && !_demotedQuality.has(t);
}

/** Reload demotions from wheel_quality_reviews; on a read error the previous set is kept. */
export async function refreshWheelQualityDemotions(): Promise<void> {
  const since = addDaysYmd(etParts().ymd, -60);
  const { data, error } = await getSupabase()
    .from('wheel_quality_reviews')
    .select('ticker, passed')
    .gte('review_date', since)
    .order('review_date', { ascending: true });
  if (error) {
    console.warn(`[WheelQuality] reviews unavailable (${error.message}) — keeping ${_demotedQuality.size} demotion(s)`);
    return;
  }
  const byTicker = new Map<string, boolean[]>();
  for (const r of (data ?? []) as Array<{ ticker: string; passed: boolean }>) {
    const t = r.ticker.toUpperCase();
    byTicker.set(t, [...(byTicker.get(t) ?? []), r.passed]);
  }
  setDemotedQualityTickers([...byTicker].filter(([, p]) => isDemotedByReviews(p)).map(([t]) => t));
}

/** Assigned shares (at cost) + cash backing open puts, as a share of account value. */
export const WHEEL_MAX_EXPOSURE_PCT = 0.30;
export const WHEEL_MAX_PER_NAME_PCT = 0.05;
export const WHEEL_MAX_PER_NAME_PCT_INDEX_ETF = 0.10;

/** Off-list assigned shares more than this far below cost basis leave the "calls ≥ basis" rule. */
export const WHEEL_UNDERWATER_PCT = 0.15;

/**
 * A covered call struck at or above the shares' cost is never bought back at a loss: being
 * called away books premium + (strike − basis) ≥ 0, so it is rolled up for a credit or held
 * into assignment (owner decision, Dec 18 2026). Unknown basis keeps the buy-back stop.
 */
export function acceptsCallAway(strike: number, shareBasis: number | null): boolean {
  return shareBasis != null && shareBasis > 0 && strike >= shareBasis;
}
/** Exit-call delta for off-list shares that are deep underwater (basis ignored). */
export const WHEEL_REPAIR_CALL_DELTA = 0.25;

/** Per-sector cap: assigned shares (at cost) + open-put collateral, as a share of account value. */
export const WHEEL_MAX_PER_SECTOR_PCT = 0.10;
/** Sectors for ETFs Finnhub has no industry for. Broad index ETFs are exempt from the cap. */
export const WHEEL_SECTOR_OVERRIDES: Record<string, string> = { SMH: 'Semiconductors' };

/** Null = exempt from the sector cap (broad index ETF, or no known sector). */
export function wheelSectorFor(ticker: string, finnhubIndustry: string | null | undefined): string | null {
  const t = ticker.toUpperCase();
  if (WHEEL_INDEX_ETFS.has(t)) return null;
  const s = WHEEL_SECTOR_OVERRIDES[t] ?? finnhubIndustry;
  return s && s !== 'Unknown' ? s : null;
}

/** Dollars left in the ticker's sector before the cap; Infinity when exempt. */
export function sectorRoom(sector: string | null, sectorExposure: Map<string, number>, accountValue: number): number {
  if (!sector) return Infinity;
  return accountValue * WHEEL_MAX_PER_SECTOR_PCT - (sectorExposure.get(sector) ?? 0);
}

export function perNameCap(ticker: string, accountValue: number): number {
  return accountValue * (WHEEL_INDEX_ETFS.has(ticker.toUpperCase())
    ? WHEEL_MAX_PER_NAME_PCT_INDEX_ETF
    : WHEEL_MAX_PER_NAME_PCT);
}

export interface WheelShareLot {
  ticker: string;
  shares: number;
  avgCost: number;
  /** Most recent assigned put that produced these shares. */
  put: { strike: number; expiry: string | null; contracts: number | null };
}

/**
 * IB stock longs that came from a put assignment (assigned OPTIONS_PUT in the last
 * 180 days) and aren't tracked as a regular long. Same definition the wheel reconcile
 * and the IB long reconcile use.
 */
export async function getWheelShareLots(): Promise<WheelShareLot[]> {
  const sb = getSupabase();
  const positions = (await requestPositions())
    .filter(p => p.secType === 'STK' && p.position > 0);
  if (positions.length === 0) return [];

  const { data: activeLongs } = await sb
    .from('paper_trades')
    .select('ticker')
    .eq('signal', 'BUY')
    .in('status', ['FILLED', 'SUBMITTED', 'PARTIAL'])
    .in('mode', ['LONG_TERM', 'SWING_TRADE', 'DAY_TRADE', 'DAY_PENNY']);
  const tracked = new Set((activeLongs ?? []).map((t: { ticker: string }) => t.ticker.toUpperCase()));

  const cutoff = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();
  const { data: assigned } = await sb
    .from('paper_trades')
    .select('ticker, option_strike, option_expiry, option_contracts, closed_at')
    .eq('mode', 'OPTIONS_PUT')
    .eq('close_reason', 'assigned')
    .gte('closed_at', cutoff)
    .order('closed_at', { ascending: false });
  const latestPut = new Map<string, { strike: number; expiry: string | null; contracts: number | null }>();
  for (const r of (assigned ?? []) as Array<{ ticker: string; option_strike: number; option_expiry: string | null; option_contracts: number | null }>) {
    const t = r.ticker.toUpperCase();
    if (!latestPut.has(t)) latestPut.set(t, { strike: r.option_strike, expiry: r.option_expiry, contracts: r.option_contracts });
  }

  const lots: WheelShareLot[] = [];
  for (const p of positions) {
    const t = p.symbol.toUpperCase();
    const put = latestPut.get(t);
    if (!put || tracked.has(t)) continue;
    lots.push({ ticker: t, shares: p.position, avgCost: p.avgCost, put });
  }
  return lots;
}

export interface WheelExposure {
  total: number;
  byTicker: Map<string, number>;
  lots: WheelShareLot[];
}

/** Assigned shares at IB cost + strike × 100 × contracts for every open short put. */
export async function getWheelExposure(): Promise<WheelExposure> {
  const lots = await getWheelShareLots();
  const byTicker = new Map<string, number>();
  for (const l of lots) byTicker.set(l.ticker, (byTicker.get(l.ticker) ?? 0) + l.avgCost * l.shares);

  const { data: openPuts } = await getSupabase()
    .from('paper_trades')
    .select('ticker, option_strike, option_contracts')
    .eq('mode', 'OPTIONS_PUT')
    .in('status', [...ACTIVE_STATUSES]);
  for (const p of (openPuts ?? []) as Array<{ ticker: string; option_strike: number | null; option_contracts: number | null }>) {
    if (!p.option_strike) continue;
    const t = p.ticker.toUpperCase();
    byTicker.set(t, (byTicker.get(t) ?? 0) + p.option_strike * 100 * Math.max(1, p.option_contracts ?? 1));
  }

  let total = 0;
  for (const v of byTicker.values()) total += v;
  return { total, byTicker, lots };
}

// ── Pure helpers (time, settlement, sizing) — unit-tested in __tests__/wheel.test.ts ──

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
});
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function etParts(now: Date = new Date()): { ymd: string; minutes: number; weekday: number } {
  const p: Record<string, string> = {};
  for (const part of ET_PARTS.formatToParts(now)) p[part.type] = part.value;
  return {
    ymd: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    weekday: WEEKDAYS[p.weekday] ?? 0,
  };
}

/** Regular trading hours: weekdays 9:30–16:00 ET (exchange holidays not modelled). */
export function isRth(now: Date = new Date()): boolean {
  const { minutes, weekday } = etParts(now);
  return weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** Accepts YYYY-MM-DD, an ISO timestamp, or YYYYMMDD. */
function toYmd(expiry: string): string {
  const s = String(expiry);
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10);
}

function ymdUtcMs(ymd: string): number {
  return Date.parse(`${ymd}T00:00:00Z`);
}

export function addDaysYmd(ymd: string, days: number): string {
  return new Date(ymdUtcMs(ymd) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Calendar days from today's ET date to the expiry date: 0 on expiry day, negative after. */
export function etDaysUntil(expiry: string, now: Date = new Date()): number {
  return Math.round((ymdUtcMs(toYmd(expiry)) - ymdUtcMs(etParts(now).ymd)) / 86_400_000);
}

/** Equity options are settled only from 16:15 ET on expiry day (or any time after it). */
export function canSettleExpiry(expiry: string, now: Date = new Date()): boolean {
  const d = etDaysUntil(expiry, now);
  return d < 0 || (d === 0 && etParts(now).minutes >= 16 * 60 + 15);
}

export const PENDING_BTC_STALE_MS = 30 * 60 * 1000;

/** Unknown placement time counts as stale (BTCs stamped before btc_placed_at existed). */
export function isPendingBtcStale(placedAt: string | null | undefined, now: Date = new Date(), maxAgeMs = PENDING_BTC_STALE_MS): boolean {
  if (!placedAt) return true;
  const t = Date.parse(placedAt);
  return !Number.isFinite(t) || now.getTime() - t >= maxAgeMs;
}

export interface IbTickerHoldings {
  shares: number;
  avgCost: number;
  /** Short option contracts of either right — PositionData carries no put/call flag. */
  shortOptContracts: number;
}

/** Null when IB returned no positions at all (a timed-out read looks the same as flat). */
export function ibHoldingsFor(
  positions: ReadonlyArray<{ symbol: string; secType: string; position: number; avgCost: number }>,
  ticker: string,
): IbTickerHoldings | null {
  if (positions.length === 0) return null;
  const sym = ticker.toUpperCase();
  let shares = 0;
  let avgCost = 0;
  let shortOptContracts = 0;
  for (const p of positions) {
    if (p.symbol.toUpperCase() !== sym) continue;
    if (p.secType === 'STK' && p.position > 0) { shares += p.position; avgCost = p.avgCost; }
    if (p.secType === 'OPT' && p.position < 0) shortOptContracts += Math.abs(p.position);
  }
  return { shares, avgCost, shortOptContracts };
}

/**
 * Contracts of covered call the IB shares can still back. Any short option on the ticker
 * beyond the short puts we track is assumed to be a call already written against the shares.
 */
export function coveredCallCapacity(h: IbTickerHoldings, trackedShortPuts: number): number {
  const untrackedShort = Math.max(0, h.shortOptContracts - trackedShortPuts);
  return Math.max(0, Math.floor(h.shares / 100) - untrackedShort);
}

/** Early assignment: the put has left IB (short count dropped by `contracts`) and the shares are there. */
export function isPutAssignmentConfirmed(h: IbTickerHoldings, contracts: number, trackedShortPuts: number): boolean {
  return h.shares >= 100 * contracts && h.shortOptContracts <= trackedShortPuts - contracts;
}

export type ShortOptionSettlement = 'exercised' | 'expired' | 'defer';

/**
 * Settle a short put (assigned?) or covered call (called away?) once the expiry window is open.
 * Price decides ITM/OTM; IB share delivery confirms the exercise. On expiry evening IB hasn't
 * processed assignments yet, so an ITM option without delivery waits for the next cycle.
 */
export function settleShortOption(i: {
  right: 'P' | 'C';
  strike: number;
  contracts: number;
  expiryClose: number | null;
  ib: IbTickerHoldings | null;
  daysPastExpiry: number;
}): ShortOptionSettlement {
  const lot = 100 * i.contracts;
  const delivered = (h: IbTickerHoldings) => (i.right === 'P' ? h.shares >= lot : h.shares < lot);
  if (i.expiryClose === null) {
    if (i.daysPastExpiry < 3 || !i.ib) return 'defer';
    if (i.ib.shortOptContracts > 0) return 'defer';
    return delivered(i.ib) ? 'exercised' : 'expired';
  }
  const itm = i.right === 'P' ? i.expiryClose < i.strike : i.expiryClose > i.strike;
  if (!itm) return 'expired';
  if (!i.ib || delivered(i.ib)) return 'exercised';
  if (i.daysPastExpiry < 1) return 'defer';
  return i.ib.shortOptContracts > 0 ? 'exercised' : 'expired';
}

/** Covered call assigned: premium kept plus the share gain/loss from basis to strike. */
export function calledAwayPnl(premium: number, strike: number, shareBasis: number, contracts: number): number {
  return (premium + (strike - shareBasis)) * 100 * contracts;
}

/** Real premium on a put row: the IB fill (trigger-maintained fill_price) beats the limit we sent. */
export function settledPutPremium(row: {
  fill_price: number | null;
  option_premium: number | null;
  option_strike: number;
  ib_order_id: number | string | null;
}): number {
  const f = row.fill_price;
  if (row.ib_order_id != null && f != null && f > 0 && f < row.option_strike) return f;
  return row.option_premium ?? 0;
}

export const WINNER_21DTE_MIN_CAPTURE = 0.25;

export function shouldCloseWinnerAt21(pnl: number, premiumDollars: number): boolean {
  return premiumDollars > 0 && pnl >= premiumDollars * WINNER_21DTE_MIN_CAPTURE;
}

/** 0 = the reduced size is under one contract → skip the ticket. */
export function bearModeContracts(contracts: number, factor: number): number {
  return Math.floor(contracts * factor);
}

/** (ask − bid) / mid; null when there is no two-sided market. */
export function liquiditySpreadPct(bid: number, ask: number): number | null {
  const mid = (bid + ask) / 2;
  return mid > 0 && ask >= bid ? (ask - bid) / mid : null;
}

export function isOrderTimeoutError(message: string): boolean {
  return /timed out/i.test(message);
}

export const EARNINGS_LOOKAHEAD_DAYS = 60;

/** Next earnings date on/after today (ET) for `ticker` from a Finnhub earningsCalendar. */
export function nextEarningsYmd(
  entries: ReadonlyArray<{ date?: string; symbol?: string }>,
  ticker: string,
  todayYmd: string,
): string | null {
  const sym = ticker.toUpperCase();
  const dates = entries
    .filter(e => e.date && (!e.symbol || e.symbol.toUpperCase() === sym))
    .map(e => e.date!.slice(0, 10))
    .filter(d => d >= todayYmd)
    .sort();
  return dates[0] ?? null;
}

/**
 * Finnhub needs from/to or it returns an empty calendar. Null = API failure (callers fail
 * closed); `{ ymd: null }` = no earnings in the next EARNINGS_LOOKAHEAD_DAYS.
 */
export async function fetchNextEarnings(ticker: string, now: Date = new Date()): Promise<{ ymd: string | null } | null> {
  const from = etParts(now).ymd;
  const to = addDaysYmd(from, EARNINGS_LOOKAHEAD_DAYS);
  const data = await finnhubFetch<{ earningsCalendar?: Array<{ date?: string; symbol?: string }> }>(
    `https://finnhub.io/api/v1/calendar/earnings?symbol=${ticker}&from=${from}&to=${to}&token=${FINNHUB_KEY}`,
  );
  if (!data) return null;
  return { ymd: nextEarningsYmd(data.earningsCalendar ?? [], ticker, from) };
}

/** Unrealized P&L on assigned wheel shares at live prices; null if any quote is missing. */
export async function getWheelSharesUnrealized(lots: WheelShareLot[]): Promise<number | null> {
  let total = 0;
  for (const l of lots) {
    const q = await finnhubFetch<{ c?: number }>(
      `https://finnhub.io/api/v1/quote?symbol=${l.ticker}&token=${FINNHUB_KEY}`,
    ).catch(() => null);
    if (!q?.c || q.c <= 0) return null;
    total += (q.c - l.avgCost) * l.shares;
  }
  return total;
}
