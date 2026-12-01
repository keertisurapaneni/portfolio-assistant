/**
 * Pure helpers that turn the per-leg `ib_fills` rows of a combo (BAG) order into a net price.
 *
 * Why this exists (Dec 1 2026): IB reports a vertical spread fill as TWO rows — one per leg —
 * each with `realized_pnl = null`. The deployed `sync_ib_fill_to_paper_trades` trigger
 *   (a) copies whichever leg arrived last into `paper_trades.fill_price` (a single LEG price,
 *       not the spread's net price), and
 *   (b) only closes a position on a close fill when `realized_pnl IS NOT NULL`, so a filled
 *       spread close is never finalized by the DB (the Jun 10 credit-spread close block was
 *       replaced by the Jun 16 / Jul 1 redefinitions).
 * So net prices and close confirmation must be derived from the fills in code.
 *
 * Sign convention — "cash per share" = (avg SLD price) − (avg BOT price):
 *   positive = we received money, negative = we paid money.
 *   Entry credit spread  → +credit        Entry debit spread (bear put) → −debit
 *   Close credit spread  → −debit paid    Close debit spread            → +credit received
 * Therefore, for any vertical:  P&L per share = entryCash + closeCash.
 */

export interface LegFill {
  side: string; // 'BOT' | 'SLD'
  quantity: number;
  fill_price: number;
  filled_at?: string | null;
}

export interface SpreadCash {
  /** (avg SLD) − (avg BOT) per share; null when either side has no fills yet. */
  cash: number | null;
  /** Both legs filled for at least `contracts`. */
  complete: boolean;
  /** Latest fill timestamp seen (ISO), if any. */
  filledAt: string | null;
}

export function spreadCashPerShare(fills: LegFill[], contracts: number): SpreadCash {
  let boughtQty = 0;
  let boughtNotional = 0;
  let soldQty = 0;
  let soldNotional = 0;
  let filledAt: string | null = null;

  for (const f of fills) {
    const qty = Number(f.quantity);
    const px = Number(f.fill_price);
    if (!Number.isFinite(qty) || !Number.isFinite(px) || qty <= 0) continue;
    if (f.side === 'BOT') {
      boughtQty += qty;
      boughtNotional += qty * px;
    } else if (f.side === 'SLD') {
      soldQty += qty;
      soldNotional += qty * px;
    } else {
      continue;
    }
    if (f.filled_at && (!filledAt || f.filled_at > filledAt)) filledAt = f.filled_at;
  }

  if (boughtQty === 0 || soldQty === 0) return { cash: null, complete: false, filledAt };

  const cash = soldNotional / soldQty - boughtNotional / boughtQty;
  const need = Math.max(1, contracts) - 1e-9;
  return { cash, complete: boughtQty >= need && soldQty >= need, filledAt };
}

/** Entry cash estimate when entry fills are missing/incomplete (uses the stored net amount). */
export function estimatedEntryCash(spreadType: string | null | undefined, netAmount: number): number {
  const mag = Math.abs(netAmount);
  return spreadType === 'BEAR_PUT' ? -mag : mag;
}

export interface SpreadPnl {
  pnlPerShare: number;
  pnl: number;
  /** P&L as % of the premium at risk/earned at entry (|entryCash|). */
  pnlPct: number;
}

export function spreadClosePnl(p: { entryCash: number; closeCash: number; contracts: number }): SpreadPnl {
  const contracts = Math.max(1, p.contracts);
  const pnlPerShare = p.entryCash + p.closeCash;
  const pnl = Math.round(pnlPerShare * 100 * contracts * 100) / 100;
  const premium = Math.abs(p.entryCash) * 100 * contracts;
  const pnlPct = premium > 0 ? Math.round((pnl / premium) * 10000) / 100 : 0;
  return { pnlPerShare, pnl, pnlPct };
}
