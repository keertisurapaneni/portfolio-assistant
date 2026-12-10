/**
 * Option position reconciler — IB vs paper_trades.
 *
 * The auto-trader is the only operator of this account, so an IB short option with no
 * open paper_trade behind it is always a bug (partial BTCs that marked the row CLOSED,
 * double scalp sells, …). Left alone it gets assigned into untracked stock at expiry.
 *
 * Each run: compute the net position the DB expects per contract, compare with IB, and
 * buy back any short that is in IB but not in the DB. A mismatch must persist across two
 * runs ≥ 10 min apart, and the symbol must have no working orders, so fills in flight are
 * never mistaken for orphans. Long-side mismatches are alerted, never traded.
 */

import { getSupabase, createAutoTradeEvent } from './supabase.js';
import {
  isConnected, requestPositions, requestOpenOrders, placeOptionsOrder, getNextOrderId,
  getDefaultAccount, cancelOrder, type PositionData,
} from '../ib-connection.js';
import { getOptionGreeksForContract } from './options-chain.js';
import { fetchQuote } from './yahoo-finance.js';

const CONFIRM_AFTER_MS = 10 * 60 * 1000;
/** Stored option_expiry can be a day off IB's (settlement-date offset). */
const EXPIRY_TOLERANCE_DAYS = 3;
export const ORPHAN_CLOSE_REASON = 'orphan_option_closed';

export interface OpenOptionRow {
  ticker: string;
  mode: string;
  signal: string | null;
  spread_type: string | null;
  option_strike: number | null;
  spread_short_strike: number | null;
  spread_long_strike: number | null;
  option_expiry: string | null;
  option_contracts: number | null;
  quantity: number | null;
  status?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface Leg { ticker: string; right: 'P' | 'C'; strike: number; expiry: string; qty: number }

export interface OrphanShort {
  ticker: string;
  right: 'P' | 'C';
  strike: number;
  expiry: string;   // YYYYMMDD, as IB reports it
  contracts: number;
  avgCost: number;
}

const ymd = (s: string) => s.replace(/-/g, '');

function dayDiff(a: string, b: string): number {
  const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  return Math.abs(t(ymd(a)) - t(ymd(b))) / 86_400_000;
}

/** Signed legs (+long / −short) the DB says IB should hold for one open row. */
export function expectedLegs(r: OpenOptionRow): Leg[] {
  if (!r.option_expiry) return [];
  const expiry = ymd(r.option_expiry);
  const remaining = Number(r.metadata?.contracts_remaining);
  const n = r.mode === 'OPTIONS_SCALP' && r.status === 'PARTIAL' && remaining > 0
    ? remaining
    : r.option_contracts ?? r.quantity ?? 0;
  if (n <= 0) return [];
  const leg = (right: 'P' | 'C', strike: number | null, qty: number): Leg[] =>
    strike == null ? [] : [{ ticker: r.ticker, right, strike: Number(strike), expiry, qty }];

  if (r.mode === 'CREDIT_SPREAD') {
    const right = r.spread_type === 'BEAR_CALL' ? 'C' : 'P';
    return [...leg(right, r.spread_short_strike, -n), ...leg(right, r.spread_long_strike, n)];
  }
  if (r.mode === 'OPTIONS_PUT' && r.signal === 'SELL') return leg('P', r.option_strike, -n);
  if (r.mode === 'OPTIONS_CALL' && r.signal === 'SELL') return leg('C', r.option_strike, -n);
  if (r.mode === 'OPTIONS_LEAP') return leg('C', r.option_strike, n);
  // Scalps are long premium: BUY = call, SELL = put.
  if (r.mode === 'OPTIONS_SCALP') return leg(r.signal === 'SELL' ? 'P' : 'C', r.option_strike, n);
  return [];
}

export interface UntrackedOption extends OrphanShort { side: 'short' | 'long' }

/** IB option contracts (either side) in excess of what open DB rows account for. */
export function findUntrackedOptions(positions: PositionData[], rows: OpenOptionRow[]): UntrackedOption[] {
  const legs = rows.flatMap(expectedLegs);
  const found: UntrackedOption[] = [];
  for (const p of positions) {
    if (p.secType !== 'OPT' || p.position === 0 || !p.right || p.strike == null || !p.expiry) continue;
    const expected = legs
      .filter(l => l.ticker === p.symbol && l.right === p.right && l.strike === p.strike
        && dayDiff(l.expiry, p.expiry!) <= EXPIRY_TOLERANCE_DAYS)
      .reduce((s, l) => s + l.qty, 0);
    const side = p.position < 0 ? 'short' : 'long';
    const excess = side === 'short'
      ? Math.min(expected - p.position, -p.position)
      : Math.min(p.position - expected, p.position);
    if (excess > 0) {
      found.push({
        side, ticker: p.symbol, right: p.right, strike: p.strike, expiry: p.expiry,
        contracts: excess, avgCost: p.avgCost,
      });
    }
  }
  return found;
}

/** IB short contracts in excess of what open DB rows account for. */
export function findOrphanShorts(positions: PositionData[], rows: OpenOptionRow[]): OrphanShort[] {
  return findUntrackedOptions(positions, rows)
    .filter(o => o.side === 'short')
    .map(({ side: _side, ...o }) => o);
}

const orphanKey = (o: UntrackedOption) => `${o.side}|${o.ticker}|${o.right}|${o.strike}|${o.expiry}|${o.contracts}`;
const firstSeen = new Map<string, number>();
const alertedLongs = new Set<string>();
const unfilledBuybacks = new Map<string, number>();

/** Delayed paper quotes can leave the ask stale: each unfilled retry pays up 5% of the ask (≥ $0.05), capped at +25%. */
export function buybackLimit(ask: number, priorUnfilled: number): number {
  const step = Math.max(0.05, ask * 0.05);
  return Math.ceil(Math.min(ask + step * priorUnfilled, ask * 1.25 + 0.05) * 100) / 100;
}

function etMinutes(now = new Date()): { mins: number; weekday: boolean } {
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.getDay();
  return { mins: et.getHours() * 60 + et.getMinutes(), weekday: day >= 1 && day <= 5 };
}

export async function reconcileOptionPositions(): Promise<void> {
  const { mins, weekday } = etMinutes();
  if (!weekday || mins < 9 * 60 + 45 || mins > 15 * 60 + 45) return;
  if (!isConnected()) return;

  const sb = getSupabase();
  const [positions, { data: rows, error }] = await Promise.all([
    requestPositions(),
    sb.from('paper_trades')
      .select('ticker, mode, signal, spread_type, option_strike, spread_short_strike, spread_long_strike, option_expiry, option_contracts, quantity, status, metadata')
      .in('status', ['PENDING', 'SUBMITTED', 'FILLED', 'PARTIAL'])
      .or('mode.like.OPTIONS*,mode.eq.CREDIT_SPREAD'),
  ]);
  if (error) {
    console.error(`[OptionRecon] paper_trades query failed — skipping: ${error.message}`);
    return;
  }

  const untracked = findUntrackedOptions(positions, (rows ?? []) as OpenOptionRow[]);
  const liveKeys = new Set(untracked.map(orphanKey));
  for (const k of firstSeen.keys()) if (!liveKeys.has(k)) firstSeen.delete(k);
  for (const k of alertedLongs) if (!liveKeys.has(k)) alertedLongs.delete(k);
  if (!untracked.length) return;

  const workingSymbols = new Set((await requestOpenOrders()).map(o => o.symbol));
  const now = Date.now();

  for (const o of untracked) {
    const key = orphanKey(o);
    const label = `${o.ticker} $${o.strike}${o.right} ${o.expiry} ×${o.contracts}`;
    if (!firstSeen.has(key)) {
      firstSeen.set(key, now);
      console.warn(`[OptionRecon] Untracked ${o.side} ${label} — confirming next run`);
      continue;
    }
    if (now - firstSeen.get(key)! < CONFIRM_AFTER_MS) continue;
    if (workingSymbols.has(o.ticker)) {
      console.warn(`[OptionRecon] Untracked ${o.side} ${label} — ${o.ticker} has working orders, waiting`);
      continue;
    }

    if (o.side === 'long') {
      if (alertedLongs.has(key)) continue;
      alertedLongs.add(key);
      console.error(`[OptionRecon] CRITICAL: untracked long ${label} in IB — not traded, needs attention`);
      await createAutoTradeEvent({
        ticker: o.ticker, event_type: 'error', action: 'failed', source: 'scanner',
        message: `CRITICAL: untracked long ${label} in IB with no open paper_trade — not traded automatically, needs attention`,
        metadata: { ...o, reconcile_type: 'orphan_long_option' },
      }).catch(() => {});
      continue;
    }

    await createAutoTradeEvent({
      ticker: o.ticker, event_type: 'error', action: 'failed', source: 'scanner',
      message: `CRITICAL: untracked short ${label} in IB with no open paper_trade — buying it back`,
      metadata: { ...o, reconcile_type: 'orphan_short_option' },
    }).catch(() => {});
    await buyBackOrphan(o, label);
    firstSeen.delete(key);
  }
}

async function buyBackOrphan(o: OrphanShort, label: string): Promise<void> {
  const sb = getSupabase();
  const stock = await fetchQuote(o.ticker);
  const quote = stock?.price ? await getOptionGreeksForContract(o.ticker, o.strike, o.expiry, o.right, stock.price) : null;
  if (!quote || !(quote.ask > 0) || quote.ask < quote.bid) {
    console.error(`[OptionRecon] Untracked short ${label} — no valid quote, not buying back`);
    await createAutoTradeEvent({
      ticker: o.ticker, event_type: 'error', action: 'failed', source: 'scanner',
      message: `CRITICAL: untracked short ${label} in IB — no valid quote to buy back, needs attention`,
      metadata: { ...o, reconcile_type: 'orphan_short_option' },
    }).catch(() => {});
    return;
  }

  const contractKey = `${o.ticker}|${o.right}|${o.strike}|${o.expiry}`;
  const limitPrice = buybackLimit(quote.ask, unfilledBuybacks.get(contractKey) ?? 0);
  const orderId = getNextOrderId();
  const expiryIso = `${o.expiry.slice(0, 4)}-${o.expiry.slice(4, 6)}-${o.expiry.slice(6, 8)}`;
  const premiumSold = o.avgCost / 100;
  const { data: row, error } = await sb.from('paper_trades').insert({
    ticker: o.ticker,
    mode: o.right === 'P' ? 'OPTIONS_PUT' : 'OPTIONS_CALL',
    signal: 'SELL',
    status: 'FILLED',
    quantity: o.contracts,
    entry_price: premiumSold,
    fill_price: premiumSold,
    option_strike: o.strike,
    option_expiry: expiryIso,
    option_premium: premiumSold,
    option_contracts: o.contracts,
    ib_close_order_id: String(orderId),
    scanner_reason: ORPHAN_CLOSE_REASON,
    opened_at: new Date().toISOString(),
    notes: `Untracked short ${label} found in IB with no open paper_trade — bought back by the option reconciler`,
  }).select('id').single();
  if (error || !row) {
    console.error(`[OptionRecon] Could not record buy-back for ${label} — not placing order: ${error?.message}`);
    return;
  }

  try {
    const result = await placeOptionsOrder({
      symbol: o.ticker, right: o.right, strike: o.strike, expiry: o.expiry,
      contracts: o.contracts, limitPrice, action: 'BUY', tif: 'DAY',
      preAllocatedOrderId: orderId,
      ...(getDefaultAccount() ? { account: getDefaultAccount()! } : {}),
    });
    if (result.timedOut || !(result.avgFillPrice > 0)) {
      try { cancelOrder(orderId); } catch { /* best-effort */ }
      await sb.from('paper_trades').update({ status: 'CANCELLED', close_reason: 'orphan_buyback_unfilled' }).eq('id', row.id);
      unfilledBuybacks.set(contractKey, (unfilledBuybacks.get(contractKey) ?? 0) + 1);
      console.warn(`[OptionRecon] Buy-back of ${label} @ $${limitPrice.toFixed(2)} did not fill — cancelled, will retry higher`);
      return;
    }
    unfilledBuybacks.delete(contractKey);
    const pnl = Math.round((premiumSold - result.avgFillPrice) * 100 * o.contracts * 100) / 100;
    await sb.from('paper_trades').update({
      status: 'CLOSED', close_reason: ORPHAN_CLOSE_REASON, closed_at: new Date().toISOString(),
      close_price: result.avgFillPrice, pnl,
    }).eq('id', row.id);
    console.warn(`[OptionRecon] Bought back untracked short ${label} @ $${result.avgFillPrice.toFixed(2)} (#${orderId})`);
    await createAutoTradeEvent({
      ticker: o.ticker, event_type: 'warning', action: 'closed', source: 'scanner',
      message: `Untracked short ${label} in IB — bought back @ $${result.avgFillPrice.toFixed(2)} (#${orderId}), P&L ${pnl < 0 ? '-' : ''}$${Math.abs(pnl).toFixed(2)}`,
      metadata: { ...o, orderId, pnl, reconcile_type: 'orphan_short_option' },
    }).catch(() => {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await sb.from('paper_trades').update({ status: 'CANCELLED', close_reason: 'orphan_buyback_failed' }).eq('id', row.id);
    await createAutoTradeEvent({
      ticker: o.ticker, event_type: 'error', action: 'failed', source: 'scanner',
      message: `CRITICAL: untracked short ${label} in IB — buy-back order failed: ${msg}`,
      metadata: { ...o, orderId, reconcile_type: 'orphan_short_option' },
    }).catch(() => {});
  }
}
