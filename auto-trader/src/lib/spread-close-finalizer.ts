/**
 * DB-facing helpers for vertical spread positions (credit spreads + bear puts).
 *
 * The deployed `sync_ib_fill_to_paper_trades` trigger cannot finalize a spread close (combo fills have
 * `realized_pnl = null`) and stores a single LEG price in `fill_price`. See `spread-fills.ts`.
 * Managers call these helpers instead of trusting `fill_price` / waiting on the trigger.
 */

import { getSupabase, createAutoTradeEvent } from './supabase.js';
import { recordTradeClose } from './trade-closer.js';
import { spreadCashPerShare, estimatedEntryCash, spreadClosePnl, type LegFill } from './spread-fills.js';

export interface SpreadRow {
  id: string | number;
  ticker: string;
  spread_type?: string | null;
  ib_order_id?: string | null;
  ib_close_order_id?: string | null;
  option_contracts?: number | null;
  quantity?: number | null;
  spread_net_credit?: number | null;
  entry_price?: number | null;
  close_reason?: string | null;
  spread_short_strike?: number | null;
  spread_long_strike?: number | null;
}

export type FinalizeResult =
  /** Close fills complete → row closed with fill-derived P&L. */
  | 'finalized'
  /** Fills exist but a leg / contracts are still missing — keep waiting. */
  | 'partial'
  /** No fills for the close order. */
  | 'none'
  /** Row already closed/changed by someone else. */
  | 'skipped';

const contractsOf = (pos: SpreadRow): number => Math.max(1, Number(pos.option_contracts ?? pos.quantity ?? 1));

export async function fetchFills(orderId: number): Promise<LegFill[]> {
  const { data } = await getSupabase()
    .from('ib_fills')
    .select('side, quantity, fill_price, filled_at, exec_id')
    .eq('order_id', orderId);
  return (data ?? []) as LegFill[];
}

// ── In-flight close order guard (process memory) ─────────────────────────────

/** Close orders IB accepted whose ib_close_order_id stamp failed. A second close must never be placed for these. */
const unstampedCloseOrders = new Map<string, { orderId: number; closeReason: string }>();
/** Close orders cancelled as stale. Replacement waits until the cancel has had time to land and the order shows no fills. */
const cancelledCloseOrders = new Map<string, { orderId: number; closeReason: string | null; at: number }>();
/** Both managers run back-to-back in one scheduler pass; this keeps the second from re-placing in the same pass. */
const CANCEL_SETTLE_MS = 5 * 60_000;

/**
 * Stamp a just-placed close order (and its intended reason) on the row. On failure the order is kept in
 * memory so no second close is placed for the row, and a CRITICAL event is logged.
 */
export async function stampCloseOrder(pos: SpreadRow, orderId: number, closeReason: string, tag: string): Promise<boolean> {
  let errMsg: string | null = null;
  try {
    const { error } = await getSupabase()
      .from('paper_trades')
      .update({ ib_close_order_id: String(orderId), close_reason: closeReason })
      .eq('id', pos.id);
    if (error) errMsg = error.message;
  } catch (err) {
    errMsg = err instanceof Error ? err.message : String(err);
  }
  if (!errMsg) return true;

  unstampedCloseOrders.set(String(pos.id), { orderId, closeReason });
  console.error(`${tag} CRITICAL: ${pos.ticker} close order #${orderId} placed but ib_close_order_id stamp failed — ${errMsg}`);
  await createAutoTradeEvent({
    ticker: pos.ticker,
    mode: 'CREDIT_SPREAD',
    event_type: 'error',
    action: 'failed',
    message: `⚠️ CRITICAL: ${pos.spread_type ?? 'Spread'} ${pos.spread_short_strike ?? '?'}/${pos.spread_long_strike ?? '?'} close order #${orderId} (${closeReason}) is live in IB but the row could not be stamped (${errMsg}) — no further close will be placed until it is; check the row`,
    metadata: { ibCloseOrderId: orderId, closeReason, tradeId: pos.id, error: errMsg, reconcile_type: 'close_stamp_failed' },
  }).catch(() => {});
  return false;
}

export function noteCancelledCloseOrder(tradeId: string | number, orderId: number, closeReason: string | null): void {
  cancelledCloseOrders.set(String(tradeId), { orderId, closeReason, at: Date.now() });
}

/**
 * Run before exit rules on a row. 'wait' = leave the row alone this cycle. 'proceed' = continue; if a
 * close order was recovered, `pos.ib_close_order_id` is now set and must be handled as in-flight.
 */
export async function checkCloseOrderGuard(pos: SpreadRow, tag: string): Promise<'proceed' | 'wait'> {
  if (pos.ib_close_order_id) return 'proceed';
  const key = String(pos.id);
  const sb = getSupabase();

  const unstamped = unstampedCloseOrders.get(key);
  if (unstamped) {
    const { error } = await sb
      .from('paper_trades')
      .update({ ib_close_order_id: String(unstamped.orderId), close_reason: unstamped.closeReason })
      .eq('id', pos.id);
    if (error) {
      console.error(`${tag} ${pos.ticker}: close order #${unstamped.orderId} is live in IB but still not stamped on the row (${error.message}) — not placing another close`);
      return 'wait';
    }
    unstampedCloseOrders.delete(key);
    pos.ib_close_order_id = String(unstamped.orderId);
    pos.close_reason = unstamped.closeReason;
    console.log(`${tag} ${pos.ticker}: re-stamped close order #${unstamped.orderId}`);
    return 'proceed';
  }

  const cancelled = cancelledCloseOrders.get(key);
  if (!cancelled) return 'proceed';
  if (Date.now() - cancelled.at < CANCEL_SETTLE_MS) {
    console.log(`${tag} ${pos.ticker}: close #${cancelled.orderId} cancel sent ${((Date.now() - cancelled.at) / 1000).toFixed(0)}s ago — re-placing next cycle`);
    return 'wait';
  }
  const { data: lateFills, error: fillsErr } = await sb
    .from('ib_fills')
    .select('order_id')
    .eq('order_id', cancelled.orderId)
    .limit(1);
  if (fillsErr) return 'wait';
  if (!lateFills?.length) {
    cancelledCloseOrders.delete(key);
    return 'proceed';
  }

  // The cancel lost the race and the order (partly) filled — track it again instead of closing twice.
  const { error: restampErr } = await sb
    .from('paper_trades')
    .update({ ib_close_order_id: String(cancelled.orderId), close_reason: cancelled.closeReason })
    .eq('id', pos.id);
  if (restampErr) {
    console.error(`${tag} ${pos.ticker}: cancelled close #${cancelled.orderId} has fills but re-stamp failed (${restampErr.message}) — not placing another close`);
    return 'wait';
  }
  cancelledCloseOrders.delete(key);
  pos.ib_close_order_id = String(cancelled.orderId);
  pos.close_reason = cancelled.closeReason;
  await createAutoTradeEvent({
    ticker: pos.ticker,
    mode: 'CREDIT_SPREAD',
    event_type: 'warning',
    action: 'proceeding',
    message: `${pos.spread_type ?? 'Spread'} ${pos.spread_short_strike ?? '?'}/${pos.spread_long_strike ?? '?'}: close #${cancelled.orderId} filled despite the stale-cancel — re-attached to the row`,
    metadata: { reconcile_type: 'cancelled_close_filled', closeOrderId: cancelled.orderId },
  }).catch(() => {});
  return 'proceed';
}

/**
 * Net entry cash per share for a spread: from the entry order's fills when both legs are in,
 * otherwise from the stored estimate (`spread_net_credit`, signed by spread type).
 * Positive = credit received, negative = debit paid.
 */
export async function resolveEntryCash(pos: SpreadRow): Promise<{ cash: number; source: 'fills' | 'estimate' }> {
  const contracts = contractsOf(pos);
  const orderId = pos.ib_order_id ? Number(pos.ib_order_id) : NaN;
  if (Number.isFinite(orderId)) {
    const fills = await fetchFills(orderId);
    const c = spreadCashPerShare(fills, contracts);
    if (c.cash !== null && c.complete) return { cash: c.cash, source: 'fills' };
  }
  const net = Number(pos.spread_net_credit ?? pos.entry_price ?? 0);
  return { cash: estimatedEntryCash(pos.spread_type, net), source: 'estimate' };
}

/**
 * If the position's stamped close order has fully filled (both legs, all contracts), close the row
 * with P&L computed from the actual fills: P&L/share = entryCash + closeCash.
 */
export async function finalizeSpreadClose(pos: SpreadRow): Promise<FinalizeResult> {
  if (!pos.ib_close_order_id) return 'none';
  const closeOrderId = Number(pos.ib_close_order_id);
  if (!Number.isFinite(closeOrderId)) return 'none';

  const contracts = contractsOf(pos);
  const closeFills = await fetchFills(closeOrderId);
  if (closeFills.length === 0) return 'none';

  const close = spreadCashPerShare(closeFills, contracts);
  if (close.cash === null || !close.complete) return 'partial';

  // Re-read status: another manager pass may have finalized this row since `pos` was loaded.
  const sb = getSupabase();
  const { data: fresh } = await sb
    .from('paper_trades')
    .select('status, close_reason')
    .eq('id', pos.id)
    .single();
  if (!fresh || !['FILLED', 'PARTIAL'].includes(String(fresh.status))) return 'skipped';

  const entry = await resolveEntryCash(pos);
  const { pnl, pnlPct, pnlPerShare } = spreadClosePnl({ entryCash: entry.cash, closeCash: close.cash, contracts });
  const closeReason = (fresh.close_reason as string | null) ?? pos.close_reason ?? 'spread_close_filled';

  await recordTradeClose({
    tradeId: String(pos.id),
    closePrice: Math.abs(close.cash),
    closeReason,
    status: 'CLOSED',
    orderId: closeOrderId,
    accountType: 'paper',
    overridePnl: pnl,
    overridePnlPct: pnlPct,
    overridePnlSource: 'ib_fill_calculated',
    extraUpdates: { closed_at: close.filledAt ?? new Date().toISOString() },
  });

  await createAutoTradeEvent({
    ticker: pos.ticker,
    mode: 'CREDIT_SPREAD',
    event_type: pnl >= 0 ? 'info' : 'warning',
    action: 'closed',
    message: `${pos.spread_type ?? 'Spread'} ${pos.spread_short_strike ?? '?'}/${pos.spread_long_strike ?? '?'} closed via order #${closeOrderId} (${closeReason}) | entry ${entry.cash >= 0 ? 'credit' : 'debit'} $${Math.abs(entry.cash).toFixed(2)} (${entry.source}), close ${close.cash >= 0 ? 'credit' : 'debit'} $${Math.abs(close.cash).toFixed(2)} | P&L ${pnl < 0 ? '-' : ''}$${Math.abs(pnl).toFixed(0)} (commissions excluded)`,
    metadata: {
      reconcile_type: 'spread_close_finalized',
      closeOrderId,
      entryCash: entry.cash,
      entrySource: entry.source,
      closeCash: close.cash,
      pnlPerShare,
      pnl,
    },
  }).catch((err) => console.warn(`[Spread Close] ${pos.ticker}: close recorded but event log failed — ${err instanceof Error ? err.message : err}`));

  console.log(`[Spread Close] ${pos.ticker} ${pos.spread_type} finalized from fills: entry ${entry.cash.toFixed(2)} + close ${close.cash.toFixed(2)} = ${pnlPerShare.toFixed(2)}/sh → P&L $${pnl.toFixed(2)} (entry via ${entry.source})`);
  return 'finalized';
}
