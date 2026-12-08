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

export function isWheelQualityTicker(ticker: string): boolean {
  return WHEEL_PUT_UNIVERSE.has(ticker.toUpperCase());
}

/** Assigned shares (at cost) + cash backing open puts, as a share of account value. */
export const WHEEL_MAX_EXPOSURE_PCT = 0.30;
export const WHEEL_MAX_PER_NAME_PCT = 0.05;
export const WHEEL_MAX_PER_NAME_PCT_INDEX_ETF = 0.10;

/** Assigned shares more than this far below cost basis leave the "calls ≥ basis" rule. */
export const WHEEL_UNDERWATER_PCT = 0.15;
/** Call delta used for quality names that are deep underwater (basis ignored). */
export const WHEEL_REPAIR_CALL_DELTA = 0.25;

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
