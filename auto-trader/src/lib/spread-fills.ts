/**
 * Pure helpers that turn the per-leg `ib_fills` rows of a combo (BAG) order into a net price,
 * plus pure pricing/sizing rules used by the spread scanners and managers.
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
  exec_id?: string | null;
}

const execIdSegments = (f: LegFill): number => (f.exec_id ? String(f.exec_id).split('.').length : 0);

/**
 * Drop the combo-level (BAG) execution rows of a spread order, keeping only per-leg executions.
 *
 * IB reports a filled combo as one execution per leg (execId with 5 dot-separated parts, e.g.
 * `00012f18.6b1a3684.03.01.01`) and, since Dec 2026, also one execution for the BAG itself at the
 * NET price (4 parts, e.g. `0002b340.6b1a4efe.01.01`, no commission). Averaging the BAG row in with
 * the legs corrupts the net: VIK #298860 → 2.925 instead of 3.35, AMZN #303514 → −6.775 instead of
 * −9.50. Single-contract orders also use 4-part execIds, so 4-part rows are dropped only when the
 * same order has 5-part leg rows.
 */
export function legExecutionsOnly<T extends LegFill>(fills: T[]): T[] {
  if (!fills.some(f => execIdSegments(f) === 5)) return fills;
  return fills.filter(f => execIdSegments(f) !== 4);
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

  for (const f of legExecutionsOnly(fills)) {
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

/** A credit spread (BULL_PUT or BEAR_CALL) whose entry filled as a net debit — legs inverted. */
export function isInvertedCreditEntry(spreadType: string | null | undefined, entryCash: number | null): boolean {
  return (spreadType === 'BULL_PUT' || spreadType === 'BEAR_CALL') && entryCash !== null && entryCash < -0.05;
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

// ── Live management / entry sizing ──────────────────────────────────────────

/**
 * A leg quote usable for profit-take / stop decisions. IB returns bid/ask = 0 when market data
 * times out; pricing a spread off that produced a bogus 100% profit-take (RKLB 60/45, Dec 9 16:30 ET).
 */
export function isValidQuote<T extends { bid: number; ask: number }>(q: T | null | undefined): q is T {
  if (!q) return false;
  const { bid, ask } = q;
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0 && ask >= bid;
}

/**
 * Buy-back value of a credit spread that triggers the stop: 2× credit, capped at 90% of width so
 * high-credit spreads still have a reachable stop. Width is absolute — a BEAR_CALL's short strike is
 * the lower one (signed width made AMZN 250/270's stop −$18 on Dec 10).
 */
export function creditSpreadStopValue(netCredit: number, shortStrike: number, longStrike: number): number {
  const width = Math.abs(shortStrike - longStrike);
  return Math.min(2 * netCredit, width * 0.9);
}

export interface BearPutStrikes {
  /** Higher (≈ATM) put — the bear put's LONG leg. */
  sellStrike: number;
  /** Lower (OTM) put — the bear put's SHORT leg. */
  buyStrike: number;
  /** Premium of the higher put (as quoted by findSpreadStrikes). */
  sellPremium: number;
  /** Premium of the lower put (as quoted by findSpreadStrikes). */
  buyPremium: number;
}

export interface BearPutDebit {
  longStrike: number;
  shortStrike: number;
  width: number;
  /** Per share: long-leg premium − short-leg premium. Null when the quotes don't form a debit. */
  netDebit: number | null;
  debitPct: number | null;
}

/**
 * Net debit of a bear put built from findSpreadStrikes' put pair. A bear put is the same spread as
 * the bull put the finder priced, held the other way round, so its cost is the premium difference —
 * NOT width − credit (VIK 100/90: that estimated 6.15, the fill was 3.35).
 */
export function bearPutDebit(s: BearPutStrikes): BearPutDebit {
  const longStrike = s.sellStrike;
  const shortStrike = s.buyStrike;
  const width = longStrike - shortStrike;
  const debit = s.sellPremium - s.buyPremium;
  if (!(width > 0) || !Number.isFinite(debit) || !(debit > 0) || debit >= width) {
    return { longStrike, shortStrike, width, netDebit: null, debitPct: null };
  }
  return { longStrike, shortStrike, width, netDebit: debit, debitPct: debit / width };
}

export interface BearPutExitInput {
  spreadValue: number;
  debitPaid: number;
  /** 'greeks' only when both legs had valid two-sided quotes. */
  pricingSource: 'greeks' | 'intrinsic';
  dte: number;
  profitTargetMult: number;
  stopLossMult: number;
  dteBackstop: number;
}

/**
 * Exit decision for a bear put. Target and stop need validated quotes: the intrinsic estimate ignores
 * time value and fired a false stop on VIK 100/90 (estimate $1.00 vs debit). Intrinsic allows only the time exit.
 */
export function bearPutExitReason(p: BearPutExitInput): string | null {
  if (p.pricingSource === 'greeks' && p.debitPaid > 0) {
    if (p.spreadValue <= p.debitPaid * p.stopLossMult) return 'stop_loss_50pct';
    if (p.spreadValue >= p.debitPaid * p.profitTargetMult) return 'profit_target_75pct';
  }
  if (p.dte <= p.dteBackstop) return 'dte_backstop';
  return null;
}

export type RiskCapResult = { ok: true; contracts: number } | { ok: false; reason: string };

/** Contracts that fit the per-trade risk cap. Skips (never floors to 1) when one contract is already over it. */
export function riskCapContracts(riskPerContract: number, accountBalance: number, maxRiskPct: number): RiskCapResult {
  const cap = accountBalance * maxRiskPct;
  if (!(riskPerContract > 0) || !Number.isFinite(riskPerContract)) {
    return { ok: false, reason: `invalid_risk_per_contract:${riskPerContract}` };
  }
  const contracts = Math.floor(cap / riskPerContract);
  if (contracts < 1) {
    return { ok: false, reason: `risk_per_contract_exceeds_cap:$${riskPerContract.toFixed(0)}>$${cap.toFixed(0)}` };
  }
  return { ok: true, contracts };
}
