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

async function fetchFills(orderId: number): Promise<LegFill[]> {
  const { data } = await getSupabase()
    .from('ib_fills')
    .select('side, quantity, fill_price, filled_at')
    .eq('order_id', orderId);
  return (data ?? []) as LegFill[];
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
