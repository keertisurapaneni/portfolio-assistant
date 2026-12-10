/**
 * Options Position Manager
 *
 * Monitors open options positions every 30 minutes and:
 *   - Auto-closes puts at 50% of max profit (Check 3b)
 *   - At 21 DTE: closes winners, rolls or closes deep losers (loss > premium),
 *     holds mild losers to let theta decay work (Check 4)
 *   - Detects assignment and suggests covered call
 *   - Tracks P&L on open positions
 */

import { getSupabase, createAutoTradeEvent } from './supabase.js';
import { recordTradeClose } from './trade-closer.js';
import { ACTIVE_STATUSES, CLOSED_STATUSES, OPTIONS_MODES } from '../../../shared/trade-status-sets.js';
import { getOptionsAutoTradeConfig, autoTradeOption, type OptionsTradeTicket } from './options-scanner.js';
import { getOptionsChain, getOptionGreeksForContract, findCoveredCallContract, optionTradingClassFor } from './options-chain.js';
import { finnhubFetch, FINNHUB_KEY } from './finnhub.js';
import { fetchExpiryDayClose } from './option-settlement.js';
import {
  isConnected,
  placeOptionsOrder,
  getDefaultAccount,
  cancelOrder,
  requestPositions,
  requestOpenOrders,
  placeMarketOrder,
  getNextOrderId,
} from '../ib-connection.js';
import {
  getWheelShareLots, isWheelQualityTicker, WHEEL_UNDERWATER_PCT, WHEEL_REPAIR_CALL_DELTA,
  etDaysUntil, canSettleExpiry, isPendingBtcStale, ibHoldingsFor, coveredCallCapacity,
  isPutAssignmentConfirmed, settleShortOption, calledAwayPnl, settledPutPremium,
  shouldCloseWinnerAt21, isOrderTimeoutError, type IbTickerHoldings,
} from './wheel-policy.js';

/** scanner_reason for synthetic BUY share lots created on put assignment */
export const WHEEL_ASSIGNED_SHARES_REASON = 'wheel_assigned_shares';
/** scanner_reason for covered calls opened after assignment */
export const WHEEL_ASSIGNMENT_CC_REASON = 'wheel_assignment_covered_call';

import type { AutoTradeEventType } from '../../../shared/auto-trade-events.js';

function persistEvent(ticker: string, eventType: AutoTradeEventType, message: string, extra?: Record<string, unknown>): void {
  createAutoTradeEvent({ ticker, event_type: eventType, message, ...extra })
    .catch(err => console.warn(`[Options persistEvent] ${ticker}/${eventType} failed:`, err instanceof Error ? err.message : err));
}

// ── Types ────────────────────────────────────────────────

export interface OpenOptionsPosition {
  id: string;
  ticker: string;
  mode: 'OPTIONS_PUT' | 'OPTIONS_CALL';
  strike: number;
  expiry: string;          // ISO date YYYY-MM-DD
  expiryDate: Date;
  daysToExpiry: number;
  premiumCollected: number;  // per share at entry
  currentPremium: number;    // current mid price (what it costs to buy back)
  profitCapturePct: number;  // (1 - currentPremium/premiumCollected) * 100
  pnl: number;               // (premiumCollected - currentPremium) * 100
  capitalRequired: number;
  status: string;
  isAssigned: boolean;
}

interface PositionRow {
  id: string;
  ticker: string;
  mode: string;
  signal?: string;
  option_strike: number;
  option_expiry: string;
  option_premium: number;
  option_contracts?: number | null;
  option_capital_req: number;
  option_assigned: boolean;
  fill_price: number;
  status: string;
  pnl: number | null;
  ib_order_id: number | null;
  ib_close_order_id?: string | null;
  roll_count: number;
  rolled_from_id: string | null;
  metadata?: Record<string, unknown> | null;
}

// ── Roll Constants (from rolling-options video strategy) ──

/** Target DTE for the new leg when rolling */
const ROLL_TARGET_DTE = 45;
/** Target delta for the new put leg when rolling down */
const ROLL_PUT_DELTA = 0.20;

function daysToExpiryStr(yyyymmdd: string): number {
  const y = parseInt(yyyymmdd.slice(0, 4), 10);
  const m = parseInt(yyyymmdd.slice(4, 6), 10) - 1;
  const d = parseInt(yyyymmdd.slice(6, 8), 10);
  return Math.ceil((new Date(y, m, d).getTime() - Date.now()) / 86_400_000);
}

/**
 * Evaluate and execute a "roll down and out" for a sell-put position.
 *
 * Strategy (from rolling-options video):
 *   1. Buy back the current put at current market price
 *   2. Sell a new put at or below current stock price, ~45 DTE
 *   3. Only proceed if the roll is a net credit (credit rolls are unlimited)
 *
 * Returns true if the roll was executed, false if we should fall back to closing.
 */
async function evaluateAndRollPut(
  pos: PositionRow,
  stockPrice: number,
  currentPremium: number,
): Promise<{ rolled: boolean; reason: string; logLine: string }> {
  const sb = getSupabase();
  const premiumCollected = pos.option_premium ?? 0;
  const rollCount = pos.roll_count ?? 0;
  const contracts = Math.max(1, pos.option_contracts ?? 1);

  // Fetch next-month chain at a 20-delta strike at/below current price
  const chain = await getOptionsChain(pos.ticker, stockPrice, null, ROLL_PUT_DELTA, ROLL_TARGET_DTE).catch(() => null);
  if (!chain?.bestPut) {
    return { rolled: false, reason: 'no_chain', logLine: `${pos.ticker}: no options chain available for roll` };
  }

  const newPut = chain.bestPut;
  const newStrike = newPut.strike;
  const newExpiry = newPut.expiry;         // YYYYMMDD
  const newPremium = newPut.bid;           // conservative: bid price
  const newDte = daysToExpiryStr(newExpiry);

  // Net credit = new premium collected − cost to buy back current
  const netCredit = newPremium - currentPremium;
  const isCredit = netCredit >= 0;

  if (!isCredit) {
    return {
      rolled: false,
      reason: `roll_not_credit`,
      logLine: `${pos.ticker}: roll would cost a $${Math.abs(netCredit).toFixed(2)} debit — credit-only rolls, closing instead`,
    };
  }

  // Roll math sanity check (video's annualized return test):
  // (strike improvement + net credit) / capital × (365 / newDte) must be meaningful
  const strikeImprovement = Math.max(0, pos.option_strike - newStrike); // going down
  const totalBenefit = strikeImprovement + Math.max(0, netCredit);      // credit adds; debit subtracts
  const capital = pos.option_capital_req ?? pos.option_strike * 100;
  const annualizedRollReturn = newDte > 0 ? (totalBenefit / capital) * (365 / newDte) * 100 : 0;

  if (annualizedRollReturn < 2) {
    return {
      rolled: false,
      reason: `low_return`,
      logLine: `${pos.ticker}: roll annualized return ${annualizedRollReturn.toFixed(1)}% < 2% threshold — not worth it, closing instead`,
    };
  }

  // ── Execute the roll ─────────────────────────────────────

  // 1. Close the current leg via IB buy-to-close
  const ibCloseOldPut = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
  if (!ibCloseOldPut) {
    return {
      rolled: false,
      reason: 'ib_close_failed',
      logLine: `${pos.ticker}: IB buy-to-close failed for old put leg $${pos.option_strike}P (${_lastBtcError ?? 'unknown'}) — roll aborted`,
    };
  }
  if (ibCloseOldPut.timedOut) {
    await stampPendingBtcOrder(pos.id, ibCloseOldPut.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
    return {
      rolled: false,
      reason: 'btc_gtc_pending',
      logLine: `${pos.ticker}: buy-to-close order #${ibCloseOldPut.orderId} placed GTC — roll deferred until fill confirmed`,
    };
  }
  const rollClosePremium = ibCloseOldPut.avgFillPrice;
  const pnl = (premiumCollected - rollClosePremium) * 100 * contracts;

  await recordTradeClose({
    tradeId: pos.id,
    closePrice: rollClosePremium,
    closeReason: 'rolled',
    status: 'CLOSED',
    orderId: ibCloseOldPut.orderId,
    accountType: 'paper',
    overridePnl: pnl,
    overridePnlPct: (pnl / capital) * 100,
    overridePnlSource: 'ib_fill_calculated',
    extraUpdates: { option_close_pct: Math.max(0, (1 - rollClosePremium / premiumCollected) * 100) },
  });

  // 2. Open the new leg — record in DB (+ IB order if connected)
  const newExpiryISO = `${newExpiry.slice(0, 4)}-${newExpiry.slice(4, 6)}-${newExpiry.slice(6, 8)}`;
  let ibOrderId: number | null = null;
  if (isConnected()) {
    try {
      const r = await placeOptionsOrder({
        symbol: pos.ticker,
        right: 'P',
        strike: newStrike,
        expiry: newExpiry,
        contracts,
        limitPrice: newPremium,
        tradingClass: optionTradingClassFor(pos.ticker),
        account: getDefaultAccount() ?? undefined,
      });
      ibOrderId = r.orderId;
    } catch (err) {
      console.warn(`[Roll] IB order failed for ${pos.ticker} — new leg not opened: ${err}`);
    }
  }

  // The old leg is already bought back. A failed new leg is recorded CANCELLED — a FILLED row
  // with no IB order would be managed (and bought back) as if we were short the put.
  await sb.from('paper_trades').insert({
    ticker: pos.ticker,
    mode: 'OPTIONS_PUT',
    signal: 'SELL',
    entry_price: stockPrice,
    fill_price: null,
    quantity: 1,
    position_size: newStrike * 100 * contracts,
    status: ibOrderId ? 'SUBMITTED' : 'CANCELLED',
    ...(ibOrderId ? {} : { close_reason: 'roll_new_leg_failed', closed_at: new Date().toISOString() }),
    opened_at: new Date().toISOString(),
    option_strike: newStrike,
    option_expiry: newExpiryISO,
    option_premium: newPremium,
    option_contracts: contracts,
    option_delta: newPut.delta,
    option_prob_profit: newPut.probProfit,
    option_capital_req: newStrike * 100 * contracts,
    option_annual_yield: newPut.annualYield,
    option_net_price: newStrike - newPremium,
    ib_order_id: ibOrderId,
    roll_count: rollCount + 1,
    rolled_from_id: pos.id,
    notes: `[ROLL ${rollCount + 1}] ${isCredit ? `+$${(netCredit * 100).toFixed(0)} credit` : `-$${(Math.abs(netCredit) * 100).toFixed(0)} debit`} — rolled from $${pos.option_strike} → $${newStrike} strike, ${newDte}d DTE`,
    scanner_reason: `Roll ${rollCount + 1}: ann. return ${annualizedRollReturn.toFixed(1)}%, ${isCredit ? 'credit' : 'debit'} $${Math.abs(netCredit * 100).toFixed(0)}, strike ${pos.option_strike}→${newStrike}`,
  });

  const creditTag = isCredit
    ? `+$${(netCredit * 100).toFixed(0)} credit`
    : `-$${(Math.abs(netCredit) * 100).toFixed(0)} debit`;

  // rolled stays true: the old leg is closed, so callers must not buy it back again.
  if (!ibOrderId) {
    persistEvent(pos.ticker, 'error',
      `${pos.ticker} roll: bought back $${pos.option_strike}P but the new $${newStrike}P ${newExpiryISO} order failed — no put open on ${pos.ticker} now`,
      { action: 'failed', source: 'options', metadata: { reason: 'roll_new_leg_failed', oldStrike: pos.option_strike, newStrike, newExpiry: newExpiryISO } },
    );
    return {
      rolled: true,
      reason: 'new_leg_failed',
      logLine: `${pos.ticker}: closed $${pos.option_strike}P for the roll but the new $${newStrike}P ${newExpiryISO} order failed — position flat`,
    };
  }

  return {
    rolled: true,
    reason: isCredit ? 'credit_roll' : 'debit_roll',
    logLine: `${pos.ticker}: rolled $${pos.option_strike}→$${newStrike}P ${newExpiryISO} (${creditTag}, ${annualizedRollReturn.toFixed(1)}% ann.) IB#${ibOrderId}`,
  };
}

// ── Helpers ──────────────────────────────────────────────

/** ET calendar days to expiry: 0 on expiry day (a UTC diff hit 0 at 7 PM ET the evening before). */
function daysUntil(dateStr: string): number {
  return etDaysUntil(dateStr);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** IB holdings for one ticker; null when IB is down or returned no positions. */
async function readIbHoldings(ticker: string): Promise<IbTickerHoldings | null> {
  if (!isConnected()) return null;
  return ibHoldingsFor(await requestPositions().catch(() => []), ticker);
}

/** Contracts of short puts we hold open on the ticker (IB-backed rows only). */
async function trackedShortPutContracts(ticker: string): Promise<number> {
  const { data } = await getSupabase()
    .from('paper_trades')
    .select('option_contracts')
    .eq('ticker', ticker)
    .eq('mode', 'OPTIONS_PUT')
    .eq('signal', 'SELL')
    .in('status', ['FILLED', 'PARTIAL'])
    .not('ib_order_id', 'is', null);
  return (data ?? []).reduce((s: number, r: { option_contracts: number | null }) => s + Math.max(1, r.option_contracts ?? 1), 0);
}

function metaOf(pos: { metadata?: Record<string, unknown> | null }): Record<string, unknown> {
  return pos.metadata && typeof pos.metadata === 'object' ? pos.metadata : {};
}

function positiveNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Cancel a pending GTC buy-to-close and clear the stamp once IB confirms it's gone.
 * Returns true only when the row is free for a fresh close order: the order isn't open,
 * has no fills, and IB still shows the short option (otherwise the BTC filled and the
 * trigger will close the row — a second BTC would leave us long).
 */
async function clearPendingBtc(pos: PositionRow, right: 'P' | 'C', reason: 'stale' | 'stop_loss'): Promise<boolean> {
  const sb = getSupabase();
  const orderId = Number(pos.ib_close_order_id);
  const tag = `${pos.ticker} $${pos.option_strike}${right}`;
  const contracts = Math.max(1, pos.option_contracts ?? 1);
  const hasFills = async () => {
    const { data } = await sb.from('ib_fills').select('order_id').eq('order_id', orderId).limit(1);
    return !!data?.length;
  };

  if (Number.isFinite(orderId)) {
    if (await hasFills()) {
      console.log(`[Options Manager] ${tag}: BTC #${orderId} has fills — waiting for the trigger to close the row`);
      return false;
    }
    try {
      cancelOrder(orderId);
    } catch (err) {
      console.warn(`[Options Manager] ${tag}: cancel of BTC #${orderId} failed: ${err instanceof Error ? err.message : err}`);
      return false;
    }
    await sleep(3_000);
    let openIds: Set<number>;
    try {
      openIds = new Set((await requestOpenOrders()).map(o => o.orderId));
    } catch {
      return false;
    }
    if (openIds.has(orderId)) {
      console.log(`[Options Manager] ${tag}: cancel of BTC #${orderId} not confirmed yet — retrying next cycle`);
      return false;
    }
    if (await hasFills()) return false;
  }
  const holdings = await readIbHoldings(pos.ticker);
  if (!holdings || holdings.shortOptContracts < contracts) {
    console.log(`[Options Manager] ${tag}: IB no longer shows ${contracts} short contract(s) — BTC #${pos.ib_close_order_id} likely filled, waiting for the trigger`);
    return false;
  }

  const metadata = { ...metaOf(pos) };
  delete metadata.btc_placed_at;
  await sb.from('paper_trades')
    .update({ ib_close_order_id: null, metadata })
    .eq('id', pos.id)
    .in('status', ['FILLED', 'PARTIAL']);
  pos.ib_close_order_id = null;
  pos.metadata = metadata;
  persistEvent(pos.ticker, 'warning',
    reason === 'stop_loss'
      ? `${tag} stop-loss fired while buy-to-close #${orderId} was pending — cancelled it to place the stop close`
      : `${tag} buy-to-close #${orderId} unfilled for >30 min — cancelled; position re-evaluated from a fresh quote`,
    { action: 'cancelled', source: 'options', metadata: { reason: reason === 'stop_loss' ? 'btc_replaced_by_stop' : 'btc_stale_cancelled', closeOrderId: orderId } },
  );
  return true;
}

/** Called-away share basis: recorded basis → IB avgCost (shares still held) → put-derived basis. Never fill_price. */
async function resolveShareBasis(pos: PositionRow, ib: IbTickerHoldings | null): Promise<{ basis: number; source: string } | null> {
  const recorded = positiveNumber(metaOf(pos).share_basis);
  if (recorded) return { basis: recorded, source: 'metadata' };
  if (ib && ib.shares > 0 && ib.avgCost > 0) return { basis: ib.avgCost, source: 'ib_avg_cost' };
  const { data } = await getSupabase()
    .from('paper_trades')
    .select('option_strike, option_net_price, option_premium')
    .eq('ticker', pos.ticker)
    .eq('mode', 'OPTIONS_PUT')
    .eq('close_reason', 'assigned')
    .order('closed_at', { ascending: false })
    .limit(1);
  const put = (data ?? [])[0] as { option_strike: number; option_net_price: number | null; option_premium: number | null } | undefined;
  const derived = put ? positiveNumber(put.option_net_price ?? (put.option_strike - (put.option_premium ?? 0))) : null;
  return derived ? { basis: derived, source: 'assigned_put' } : null;
}

/** Covered-call rows opened before metadata.share_basis existed: record IB's basis while the shares are still held. */
async function backfillShareBasis(pos: PositionRow): Promise<void> {
  const meta = metaOf(pos);
  if (positiveNumber(meta.share_basis)) return;
  const ib = await readIbHoldings(pos.ticker);
  const contracts = Math.max(1, pos.option_contracts ?? 1);
  if (!ib || ib.shares < 100 * contracts || ib.avgCost <= 0) return;
  const metadata = { ...meta, share_basis: ib.avgCost, share_basis_source: 'ib_avg_cost_backfill' };
  const { error } = await getSupabase().from('paper_trades').update({ metadata }).eq('id', pos.id);
  if (error) {
    console.warn(`[Options Manager] ${pos.ticker}: share_basis backfill failed: ${error.message}`);
    return;
  }
  pos.metadata = metadata;
  console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}C: recorded share basis $${ib.avgCost.toFixed(2)} from IB avgCost`);
}

async function getCurrentPremium(
  ticker: string,
  strike: number,
  expiryISO: string,
  stockPrice: number,
): Promise<number | null> {
  return quoteHeldOption(ticker, 'P', strike, expiryISO, stockPrice);
}

async function getCurrentCallPremium(
  ticker: string,
  strike: number,
  expiryISO: string,
  stockPrice: number,
): Promise<number | null> {
  return quoteHeldOption(ticker, 'C', strike, expiryISO, stockPrice);
}

/**
 * Value the exact contract we hold (strike + expiry). Bid/ask mid when IB quotes it,
 * else IB's model price; null when neither is available (skip management this cycle).
 */
async function quoteHeldOption(
  ticker: string,
  right: 'P' | 'C',
  strike: number,
  expiryISO: string,
  stockPrice: number,
): Promise<number | null> {
  if (!isConnected()) return null;
  const q = await getOptionGreeksForContract(ticker, strike, expiryISO, right, stockPrice).catch(() => null);
  if (!q) return null;
  if (q.bid > 0 && q.ask > 0) return (q.bid + q.ask) / 2;
  return q.modelPrice && q.modelPrice > 0 ? q.modelPrice : null;
}

/**
 * Discriminated union result for ibBuyToCloseOption.
 *
 * - timedOut=false: order filled immediately — use avgFillPrice for P&L
 * - timedOut=true:  GTC order is live in IB, orderId known — stamp ib_close_order_id
 *                   and skip recordTradeClose; the Postgres trigger will close the
 *                   trade when the fill arrives
 * - null:           hard failure (IB disconnected or order rejected) — no action
 */
type IBCloseResult =
  | { timedOut: false; orderId: number; avgFillPrice: number; filledQty: number }
  | { timedOut: true;  orderId: number };

/**
 * Place an IB buy-to-close order for a short option position.
 *
 * Returns an IBCloseResult (see above), or null on hard failure.
 * The limit is set 5% above currentPremium (the mid) to improve fill probability;
 * the actual fill price (avgFillPrice) is what gets used for P&L when timedOut=false.
 */
async function ibBuyToCloseOption(
  ticker: string,
  right: 'P' | 'C',
  strike: number,
  expiryISO: string,
  currentPremium: number,
  contracts = 1,
): Promise<IBCloseResult | null> {
  _lastBtcError = null;
  if (!isConnected()) { _lastBtcError = 'IB disconnected'; return null; }
  const expiry = expiryISO.replace(/-/g, '');
  const buyLimit = Math.max(0.01, currentPremium * 1.05);
  try {
    const result = await placeOptionsOrder({
      symbol: ticker,
      right,
      strike,
      expiry,
      contracts: Math.max(1, contracts),
      limitPrice: buyLimit,
      action: 'BUY',
      tradingClass: optionTradingClassFor(ticker),
      account: getDefaultAccount() ?? undefined,
    });
    if (result.timedOut) {
      // GTC order is live in IB but didn't fill within the await window.
      // Return the orderId so the caller can stamp ib_close_order_id immediately.
      // The Postgres trigger will close the trade when the fill eventually arrives.
      console.warn(`[Options Manager] IB buy-to-close for ${ticker} $${strike}${right} timed out (order #${result.orderId}) — GTC order live, stamping ib_close_order_id`);
      return { timedOut: true, orderId: result.orderId };
    }
    return { timedOut: false, orderId: result.orderId, avgFillPrice: result.avgFillPrice, filledQty: result.filledQty };
  } catch (err) {
    _lastBtcError = err instanceof Error ? err.message : String(err);
    console.warn(`[Options Manager] IB buy-to-close FAILED for ${ticker} $${strike}${right}: ${_lastBtcError}`);
    return null;
  }
}

/** IB's reason for the most recent failed ibBuyToCloseOption call (null after a success). */
let _lastBtcError: string | null = null;

/**
 * Stamp ib_close_order_id on a paper_trade after a GTC buy-to-close order is placed
 * but before the fill arrives. This ensures the Postgres trigger can match the fill
 * and auto-close the trade when it eventually executes.
 *
 * Called only when ibBuyToCloseOption returns { timedOut: true }.
 *
 * If a prior GTC BTC order ID is already stamped, cancel it in IB first — otherwise
 * both orders stay live and the orphaned one can fill days later against a flat
 * (or partially closed) position (GOOGL $335P Jul 8→13: #103274 left live after
 * #108139 was stamped over it).
 */
async function stampPendingBtcOrder(
  tradeId: string,
  orderId: number,
  ticker: string,
  strike: number,
  right: 'P' | 'C',
  priorCloseOrderId?: string | null,
): Promise<void> {
  if (priorCloseOrderId && priorCloseOrderId !== orderId.toString()) {
    const oldId = parseInt(priorCloseOrderId, 10);
    if (!Number.isNaN(oldId)) {
      try {
        cancelOrder(oldId);
        console.log(`[Options Manager] Cancelled prior GTC BTC #${oldId} for ${ticker} $${strike}${right} before stamping #${orderId}`);
      } catch (err) {
        console.warn(`[Options Manager] Failed to cancel prior BTC #${oldId}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
  const sb = getSupabase();
  const { data: row } = await sb.from('paper_trades').select('metadata').eq('id', tradeId).single();
  const metadata = { ...metaOf((row ?? {}) as { metadata?: Record<string, unknown> | null }), btc_placed_at: new Date().toISOString() };
  await sb
    .from('paper_trades')
    .update({ ib_close_order_id: orderId.toString(), metadata })
    .eq('id', tradeId);
  persistEvent(
    ticker,
    'info',
    `⏳ ${ticker} $${strike}${right} buy-to-close order #${orderId} placed GTC — awaiting fill (trade will auto-close when IB fills)`,
    { action: 'pending', source: 'options', metadata: { reason: 'btc_gtc_pending', ibOrderId: orderId } },
  );
}

// ── Load Open Positions ──────────────────────────────────

export async function getOpenOptionsPositions(): Promise<OpenOptionsPosition[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('paper_trades')
    .select('id, ticker, mode, option_strike, option_expiry, option_premium, option_capital_req, option_assigned, fill_price, status, pnl')
    .in('mode', [...OPTIONS_MODES])
    .in('status', [...ACTIVE_STATUSES]);

  if (error || !data) return [];

  const positions: OpenOptionsPosition[] = [];

  for (const row of data as PositionRow[]) {
    if (!row.option_strike || !row.option_expiry) continue;

    const dte = daysUntil(row.option_expiry);
    const premiumCollected = row.option_premium ?? 0;

    // Use stored P&L from the manage cycle (updated every 30 min via IB/Finnhub)
    const storedPnl = row.pnl ?? 0;
    const currentPremium = premiumCollected > 0
      ? Math.max(0, premiumCollected - storedPnl / 100)
      : 0;
    const profitCapturePct = premiumCollected > 0
      ? Math.max(0, (1 - currentPremium / premiumCollected) * 100)
      : 0;
    const pnl = storedPnl;

    positions.push({
      id: row.id,
      ticker: row.ticker,
      mode: row.mode as 'OPTIONS_PUT' | 'OPTIONS_CALL',
      strike: row.option_strike,
      expiry: row.option_expiry,
      expiryDate: new Date(row.option_expiry),
      daysToExpiry: dte,
      premiumCollected,
      currentPremium,
      profitCapturePct,
      pnl,
      capitalRequired: row.option_capital_req ?? row.option_strike * 100,
      status: row.status,
      isAssigned: row.option_assigned ?? false,
    });
  }

  return positions;
}

// ── Manage Cycle (runs every 30 min) ─────────────────────

export interface ManageCycleResult {
  closed50Pct: string[];
  rollAlerts: string[];
  assignmentAlerts: string[];
  expiredPositions: string[];
  stopLossAlerts: string[];
  stopLossMultiplier: number;
  profitClosePct: number;
}

export async function runOptionsManageCycle(): Promise<ManageCycleResult> {
  const sb = getSupabase();
  const result: ManageCycleResult = {
    closed50Pct: [],
    rollAlerts: [],
    assignmentAlerts: [],
    expiredPositions: [],
    stopLossAlerts: [],
    stopLossMultiplier: 3,
    profitClosePct: 50,
  };

  // Load auto-tuned wheel parameters from DB
  const wheelConfig = await getOptionsAutoTradeConfig();
  const profitClosePct = wheelConfig.profitClosePct;
  const stopLossMultiplier = wheelConfig.stopLossMultiplier;
  result.stopLossMultiplier = stopLossMultiplier;
  result.profitClosePct = profitClosePct;

  // ── Clean up stale SUBMITTED options orders ──────────────
  // Only cancel SUBMITTED orders that have NO ib_order_id — those are pure
  // paper records that never made it to IB (process restart, timeout before
  // placeOrder was called, etc.).
  // Orders WITH an ib_order_id are live GTC orders in IB awaiting a fill —
  // do NOT auto-cancel them here; they will be updated when IB fills them or
  // when the user explicitly discards them.
  {
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: stale } = await sb
      .from('paper_trades')
      .select('id, ticker, option_strike, ib_order_id')
      .in('mode', [...OPTIONS_MODES])
      .eq('status', 'SUBMITTED')
      .is('ib_order_id', null)
      .lt('opened_at', fiveMinAgo);

    if (stale?.length) {
      for (const row of stale as Array<{ id: string; ticker: string; option_strike: number; ib_order_id: number | null }>) {
        await sb.from('paper_trades').update({
          status: 'CANCELLED',
          close_reason: 'expired',
          closed_at: new Date().toISOString(),
          notes: `[AUTO] Stale SUBMITTED order — no IB fill confirmation received`,
        }).eq('id', row.id);

        console.log(`[Options Manager] Cancelled stale SUBMITTED order for ${row.ticker} $${row.option_strike}P (ib_order=${row.ib_order_id})`);
        persistEvent(row.ticker, 'warning',
          `⚠️ ${row.ticker} $${row.option_strike}P order expired — no IB fill confirmation`,
          { action: 'skipped', source: 'scanner', mode: 'OPTIONS_PUT', metadata: { ibOrderId: row.ib_order_id } }
        );
      }
    }
  }

  const { data, error } = await sb
    .from('paper_trades')
    .select('id, ticker, mode, signal, option_strike, option_expiry, option_premium, option_contracts, option_capital_req, option_assigned, fill_price, status, ib_order_id, ib_close_order_id, roll_count, rolled_from_id, metadata')
    .in('mode', [...OPTIONS_MODES])
    .in('status', ['FILLED', 'PARTIAL']);

  if (error || !data) return result;

  const noIbRows: string[] = [];
  for (const pos of data as PositionRow[]) {
    if (!pos.option_strike || !pos.option_expiry) continue;
    // Covered calls are settled and managed by the call loop below; here they would fall into
    // the generic expiry branch and book expired_worthless even when called away.
    if (pos.mode === 'OPTIONS_CALL') continue;
    // No IB order = no IB position. A BTC would open a long put; a settlement would book phantom P&L.
    if (pos.mode === 'OPTIONS_PUT' && pos.ib_order_id == null) {
      noIbRows.push(`${pos.ticker} $${pos.option_strike}P`);
      continue;
    }

    const settleNow = canSettleExpiry(pos.option_expiry);
    let pendingBtc = false;

    // GTC buy-to-close already live in IB — do NOT place another. Overwriting
    // ib_close_order_id without cancelling the prior order left orphaned GTCs
    // that filled days later (GOOGL Jul 13). Wait for the trigger to close on fill.
    // A pending put BTC is re-evaluated below: replaced if the stop fires, cancelled when stale.
    // EXCEPTION: once the option is past expiry, a lingering unfilled BTC stamp must not
    // block settlement (NOW $126P / VRTX sat FILLED for weeks after expiry, Nov 2026). If the
    // order actually has fills, wait for the trigger; otherwise cancel (best-effort), clear
    // the stamp and fall through to the expiry check below.
    if (pos.ib_close_order_id && !settleNow) {
      if (pos.mode !== 'OPTIONS_PUT') {
        console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}: skipping — GTC BTC #${pos.ib_close_order_id} already pending`);
        continue;
      }
      pendingBtc = true;
    } else if (pos.ib_close_order_id) {
      const staleId = Number(pos.ib_close_order_id);
      const { data: staleFills } = await sb.from('ib_fills').select('order_id').eq('order_id', staleId).limit(1);
      if (staleFills?.length) {
        console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}: expired but BTC #${staleId} has fills — waiting for trigger to finalize`);
        continue;
      }
      if (isConnected() && Number.isFinite(staleId)) {
        try { cancelOrder(staleId); } catch { /* order may already be gone */ }
      }
      await sb.from('paper_trades').update({ ib_close_order_id: null }).eq('id', pos.id);
      pos.ib_close_order_id = null;
      console.warn(`[Options Manager] ${pos.ticker} $${pos.option_strike}: cleared stale unfilled BTC #${staleId} on expired option — proceeding to expiry settlement`);
      persistEvent(pos.ticker, 'warning',
        `Cleared stale unfilled buy-to-close #${staleId} on expired $${pos.option_strike} option — settling at expiry`,
        { action: 'proceeding', source: 'options', metadata: { reconcile_type: 'stale_close_cleared', closeOrderId: staleId } }
      );
    }

    const dte = daysUntil(pos.option_expiry);
    const premiumCollected = pos.option_premium ?? 0;
    const contracts = Math.max(1, pos.option_contracts ?? 1);

    // ── Check 1: Expired — from 16:15 ET on expiry day. Before that, expiry-day positions
    // are still live (scalps can gain value, short puts get the ≤3 DTE close below).
    if (settleNow) {
      let expiredPnl: number;
      let expiredPct: number;
      let closeReason: string;
      let logMessage: string;

      if (pos.mode === 'OPTIONS_SCALP') {
        // OPTIONS_SCALP: both BUY and SELL signals are LONG options (paid premium).
        //   BUY signal = long call  → profits if stock > strike at expiry
        //   SELL signal = long put  → profits if stock < strike at expiry
        // Fetch current stock price to determine exercise value.
        let stockPriceAtExpiry: number | null = null;
        try {
          const q = await finnhubFetch<{ c?: number }>(
            `https://finnhub.io/api/v1/quote?symbol=${pos.ticker}&token=${FINNHUB_KEY}`,
          );
          stockPriceAtExpiry = q?.c ?? null;
        } catch { /* non-fatal — fall back to worthless */ }

        let exerciseValue = 0;
        if (stockPriceAtExpiry !== null) {
          exerciseValue = pos.signal === 'BUY'
            ? Math.max(0, stockPriceAtExpiry - pos.option_strike)   // long call
            : Math.max(0, pos.option_strike - stockPriceAtExpiry);  // long put
        }

        expiredPnl = (exerciseValue - premiumCollected) * 100;
        expiredPct = (expiredPnl / (pos.option_strike * 100)) * 100;
        const isItm = exerciseValue > 0;
        closeReason = isItm ? 'expired_itm' : 'expired_worthless';

        if (isItm) {
          logMessage = `✅ ${pos.ticker} $${pos.option_strike} ${pos.signal === 'BUY' ? 'call' : 'put'} expired ITM — P&L $${expiredPnl >= 0 ? '+' : ''}${expiredPnl.toFixed(0)} (exercise $${exerciseValue.toFixed(2)} vs premium $${premiumCollected.toFixed(2)})`;
        } else {
          logMessage = `❌ ${pos.ticker} $${pos.option_strike} ${pos.signal === 'BUY' ? 'call' : 'put'} expired worthless — lost $${(premiumCollected * 100).toFixed(0)} premium`;
        }
      } else if (pos.mode === 'OPTIONS_PUT' && pos.signal === 'SELL') {
        // Short put: OTM (expired worthless, keep premium) vs ITM (assigned). The expiry-day
        // CLOSE decides ITM — a live quote is wrong for late settlements and, on expiry day,
        // is just the intraday price. IB share delivery confirms the assignment.
        let expiryClose: number | null = null;
        try {
          expiryClose = await fetchExpiryDayClose(pos.ticker, String(pos.option_expiry).slice(0, 10));
        } catch { /* settleShortOption defers without a close */ }
        const outcome = settleShortOption({
          right: 'P',
          strike: pos.option_strike,
          contracts,
          expiryClose,
          ib: await readIbHoldings(pos.ticker),
          daysPastExpiry: -dte,
        });

        if (outcome === 'defer') {
          console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}P expired — settlement deferred (expiry close ${expiryClose ?? 'n/a'}, IB assignment not confirmed yet)`);
          continue;
        }
        if (outcome === 'exercised') {
          // handleAssignment() books $0 (premium is in IB's share basis) and sells the covered call.
          await handleAssignment(pos.id);
          result.expiredPositions.push(pos.ticker);
          continue; // handleAssignment() already called recordTradeClose + persistEvent
        }

        // OTM at expiry — keep the premium IB actually paid us (fill), not the limit we sent.
        const keptPremium = settledPutPremium(pos);
        expiredPnl = keptPremium * 100;
        expiredPct = (keptPremium / pos.option_strike) * 100;
        closeReason = 'expired_worthless';
        logMessage = `✅ ${pos.ticker} $${pos.option_strike} put expired worthless (OTM) — kept $${(keptPremium * 100 * contracts).toFixed(0)} premium`;
      } else {
        // Other option modes (OPTIONS_WHEEL, OPTIONS_LEAP, long options with BUY signal):
        //   SELL signal = sold option (credit received) → profit if expires worthless
        //   BUY signal  = bought option (debit paid) → loss if expires worthless
        const isLong = pos.signal === 'BUY';
        expiredPnl = isLong ? -(premiumCollected * 100) : premiumCollected * 100;
        expiredPct = isLong
          ? -(premiumCollected / pos.option_strike) * 100
          : (premiumCollected / pos.option_strike) * 100;
        closeReason = 'expired_worthless';
        logMessage = isLong
          ? `❌ ${pos.ticker} $${pos.option_strike} expired worthless — lost $${(premiumCollected * 100).toFixed(0)} premium`
          : `✅ ${pos.ticker} $${pos.option_strike} put expired worthless — kept $${(premiumCollected * 100).toFixed(0)} premium`;
      }

      // All expiry branches above compute P&L PER CONTRACT ((premium − …) × 100). Scale by the
      // contract count (VRTX 2× booked $707 instead of $1,410, Nov 17). And date the close at
      // the expiry (never in the future) so late settlements don't inflate today's activity.
      const expiryContracts = Math.max(1, pos.option_contracts ?? 1);
      expiredPnl *= expiryContracts;
      const expiryStampMs = Date.parse(`${String(pos.option_expiry).slice(0, 10)}T20:00:00Z`);
      const expiryClosedAt = new Date(Number.isFinite(expiryStampMs) ? Math.min(expiryStampMs, Date.now()) : Date.now()).toISOString();

      await recordTradeClose({
        tradeId: pos.id,
        closePrice: 0,
        closeReason,
        status: 'CLOSED',
        accountType: 'paper',
        overridePnl: expiredPnl,
        overridePnlPct: expiredPct,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: 100, closed_at: expiryClosedAt },
      });

      result.expiredPositions.push(pos.ticker);
      persistEvent(pos.ticker, expiredPnl >= 0 ? 'success' : 'error',
        logMessage,
        { action: 'closed', source: 'options', metadata: { reason: closeReason, pnl: expiredPnl, contracts: expiryContracts } }
      );
      continue;
    }

    // Everything below manages a SHORT put (BTC = buy). Scalps and LEAPs are long options
    // managed by their own modules, and covered calls have their own loop — a "close" here
    // would buy more of a long option, or buy a put we don't hold.
    if (pos.mode !== 'OPTIONS_PUT') continue;

    // ── Check 2: Get current premium from IB ──
    if (!isConnected()) continue;

    let stockPrice: number | null = null;
    const q = await finnhubFetch<{ c?: number; dp?: number }>(
      `https://finnhub.io/api/v1/quote?symbol=${pos.ticker}&token=${FINNHUB_KEY}`,
    );
    stockPrice = q?.c ?? null;
    // Green day: stock up ≥1.5% on the day. IV compresses on green days → premium shrinks faster.
    // Rule: on a green day, take profit earlier (35% capture instead of the usual 50%).
    // "Close sold puts for profit on green days" — kaycapitals wheel playbook.
    const todayChangePct = q?.dp ?? 0;
    const isGreenDay = todayChangePct >= 1.5;

    if (!stockPrice) continue;

    // Skip P&L computation if no premium was collected (order filled at $0 = data error).
    // Computing (0 - currentPremium)*100 would write a phantom loss to the DB.
    if (premiumCollected <= 0) continue;

    const currentPremium = await getCurrentPremium(pos.ticker, pos.option_strike, pos.option_expiry, stockPrice);
    if (currentPremium === null) continue;

    const profitCapturePct = Math.max(0, (1 - currentPremium / premiumCollected) * 100);
    const pnl = (premiumCollected - currentPremium) * 100 * contracts;

    // Live mark — only while still open (the trigger may have closed it since the select).
    await sb.from('paper_trades').update({ pnl }).eq('id', pos.id).in('status', ['FILLED', 'PARTIAL']);

    // ── Check 3: Hard stop-loss — close when premium exceeds stopLossMultiplier × original ──
    // IMPORTANT: We require the stock to ALSO be below strike before triggering.
    // A put premium can triple purely from an IV spike (market fear) while the stock is still
    // safely above strike — that is NOT a real loss. Closing there crystallizes a loss for nothing.
    // Only close when both conditions are true: premium blew up AND the stock is under the strike.
    const stopLossMultiplierBreached = currentPremium > premiumCollected * stopLossMultiplier;
    const stockBelowStrike = stockPrice < pos.option_strike;
    const stopFires = stopLossMultiplierBreached && stockBelowStrike;

    // Pending BTC: a stop replaces it; otherwise it is left working for 30 min, then cancelled
    // so the rules below re-run on a fresh quote (AVGO $325P sat ITM behind an unfilled $8.10
    // BTC for weeks). Expiry day keeps the working order — no bare cancel into assignment.
    if (pendingBtc) {
      const stale = dte > 0 && isPendingBtcStale(metaOf(pos).btc_placed_at as string | undefined);
      if (!stopFires && !stale) {
        console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}: skipping — GTC BTC #${pos.ib_close_order_id} already pending`);
        continue;
      }
      if (!(await clearPendingBtc(pos, 'P', stopFires ? 'stop_loss' : 'stale'))) continue;
    }

    if (stopFires) {
      const ibClose = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
      if (!ibClose) {
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike}P stop-loss triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
          { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: 'stop_loss', currentPremium, premiumCollected } }
        );
        continue;
      }
      if (ibClose.timedOut) {
        await stampPendingBtcOrder(pos.id, ibClose.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
        continue;
      }
      const closePremium = ibClose.avgFillPrice;
      const closePnl = (premiumCollected - closePremium) * 100 * contracts;
      const closeProfitPct = premiumCollected > 0 ? Math.max(0, (1 - closePremium / premiumCollected) * 100) : 0;
      const lossAmount = Math.abs(closePnl);
      await recordTradeClose({
        tradeId: pos.id,
        closePrice: closePremium,
        closeReason: 'stop_loss',
        status: 'CLOSED',
        orderId: ibClose.orderId,
        accountType: 'paper',
        overridePnl: closePnl,
        overridePnlPct: (closePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: closeProfitPct },
      });

      console.log(`[Options Manager] STOP-LOSS: ${pos.ticker} $${pos.option_strike}P — stock $${stockPrice.toFixed(2)} below strike + premium ${stopLossMultiplier}×+ original, closing for -$${lossAmount.toFixed(0)} (IB fill @ $${closePremium.toFixed(4)})`);
      persistEvent(pos.ticker, 'error',
        `🛑 ${pos.ticker} $${pos.option_strike} put stopped — stock at $${stockPrice.toFixed(2)} (below strike) and premium blew past ${stopLossMultiplier}× ($${closePremium.toFixed(2)} vs collected $${premiumCollected.toFixed(2)}), taking -$${lossAmount.toFixed(0)} loss`,
        { action: 'closed', source: 'options', metadata: { reason: 'stop_loss', pnl: closePnl, closePremium, premiumCollected, stopLossMultiplier, stockPrice, ibOrderId: ibClose.orderId } }
      );
      result.stopLossAlerts.push(pos.ticker);
      continue;
    }

    // ── Check 3b: Profit capture threshold — auto close when target % reached ──
    // profitClosePct is auto-tuned by Rule G (default 50%).
    // On a green day (stock up ≥1.5%), lower the threshold to 35%: IV compresses as fear drops,
    // so we capture gains faster rather than watching premium bleed back up if the stock reverses.
    // Use distinct close_reason for green-day closes so Rule G calibration isn't distorted.
    const effectiveProfitClosePct = isGreenDay ? Math.min(profitClosePct, 35) : profitClosePct;
    const closeReason = (isGreenDay && effectiveProfitClosePct < profitClosePct) ? 'green_day_profit' : '50pct_profit';
    if (profitCapturePct >= effectiveProfitClosePct) {
      const ibClose = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
      if (!ibClose) {
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike}P profit target hit but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
          { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '50pct_profit', currentPremium, premiumCollected } }
        );
        continue;
      }
      if (ibClose.timedOut) {
        await stampPendingBtcOrder(pos.id, ibClose.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
        continue;
      }
      const closePremium = ibClose.avgFillPrice;
      const closePnl = (premiumCollected - closePremium) * 100 * contracts;
      const closeProfitPct = premiumCollected > 0 ? Math.max(0, (1 - closePremium / premiumCollected) * 100) : 0;
      await recordTradeClose({
        tradeId: pos.id,
        closePrice: closePremium,
        closeReason,
        status: 'CLOSED',
        orderId: ibClose.orderId,
        accountType: 'paper',
        overridePnl: closePnl,
        overridePnlPct: (closePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: closeProfitPct },
      });

      result.closed50Pct.push(pos.ticker);
      persistEvent(pos.ticker, 'success',
        `💰 ${pos.ticker} $${pos.option_strike} put closed at ${closeProfitPct.toFixed(0)}% profit (target ${profitClosePct}%) — captured $${closePnl.toFixed(0)} (IB fill @ $${closePremium.toFixed(4)})`,
        { action: 'closed', source: 'options', metadata: { reason: '50pct_profit', pnl: closePnl, closeProfitPct, profitClosePct, ibOrderId: ibClose.orderId } }
      );
      continue;
    }

    // ── Check 3c: Early roll when stock threatens strike ──
    // Trigger: stock 3%+ below strike AND premium grown 1.2× AND ≥22 DTE.
    // At this point there's still enough time value on a new leg to collect a good credit.
    // Try to roll; if not viable, fire a warning alert for manual review.
    if (stockPrice < pos.option_strike * 0.97 && currentPremium > premiumCollected * 1.2 && dte > 21) {
      console.log(`[Options Manager] EARLY ROLL CHECK: ${pos.ticker} $${pos.option_strike}P — stock $${stockPrice.toFixed(2)}, premium ${(currentPremium / premiumCollected * 100).toFixed(0)}% of collected, ${dte}d left`);
      const rollResult = await evaluateAndRollPut(pos, stockPrice, currentPremium);
      console.log(`[Options Manager] Early roll eval: ${rollResult.logLine}`);

      if (rollResult.rolled) {
        result.rollAlerts.push(pos.ticker);
        persistEvent(pos.ticker, 'info',
          `↩️ ${pos.ticker} $${pos.option_strike} put rolled early (stock threatened strike) — ${rollResult.logLine.split(': ')[1]}`,
          { action: 'rolled', source: 'options', metadata: { reason: 'early_roll_' + rollResult.reason, dte, stockPrice } }
        );
      } else {
        result.rollAlerts.push(pos.ticker);
        persistEvent(pos.ticker, 'warning',
          `↩️ ${pos.ticker} $${pos.option_strike} put needs attention — stock at $${stockPrice.toFixed(2)} (${(((pos.option_strike - stockPrice) / pos.option_strike) * 100).toFixed(1)}% below strike), ${dte}d left. Roll not viable (${rollResult.reason}) — manual review recommended.`,
          { action: 'flagged', source: 'options', metadata: { reason: 'roll_needed', rollDeclineReason: rollResult.reason, stockPrice, strike: pos.option_strike, dte, currentPremium, premiumCollected } }
        );
      }
      continue;
    }

    // ── Check 4: 21 DTE — roll down-and-out, or close if roll isn't worth it ──
    // At 21 DTE gamma risk accelerates; risk/reward of holding degrades sharply.
    // ── Check 4: 21 DTE management ──
    // At 21 DTE, theta decay accelerates — this is actually peak profitability territory.
    // Only force-close if the position is deeply underwater (loss > premium collected).
    // Mildly underwater or near-breakeven positions should ride the final theta curve.
    // Winners: lock in profit. Losers within 1× premium: let theta work. Deep losers: try roll, then close.
    // A winner must have captured ≥25% of the premium — bear-mode puts open at ~21 DTE and
    // would otherwise close on their first non-negative mark.
    if (dte <= 21 && dte >= 0) {
      const premiumInDollars = premiumCollected * 100 * contracts;
      const isWinner = shouldCloseWinnerAt21(pnl, premiumInDollars);
      const isDeepLoser = pnl < 0 && Math.abs(pnl) > premiumInDollars;

      if (isWinner) {
        const ibClose = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
        if (!ibClose) {
          persistEvent(pos.ticker, 'warning',
            `⚠️ ${pos.ticker} $${pos.option_strike}P 21 DTE winner close triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
            { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '21dte_profit', currentPremium, premiumCollected } }
          );
          continue;
        }
        if (ibClose.timedOut) {
          await stampPendingBtcOrder(pos.id, ibClose.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
          continue;
        }
        const closePremium = ibClose.avgFillPrice;
        const closePnl = (premiumCollected - closePremium) * 100 * contracts;
        const closeProfitPct = premiumCollected > 0 ? Math.max(0, (1 - closePremium / premiumCollected) * 100) : 0;
        const closeReason = '21dte_profit';
        await recordTradeClose({
          tradeId: pos.id,
          closePrice: closePremium,
          closeReason,
          status: 'CLOSED',
          orderId: ibClose.orderId,
          accountType: 'paper',
          overridePnl: closePnl,
          overridePnlPct: (closePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
          overridePnlSource: 'ib_fill_calculated',
          extraUpdates: { option_close_pct: closeProfitPct },
        });

        result.rollAlerts.push(pos.ticker);
        console.log(`[Options Manager] 21 DTE CLOSE (winner): ${pos.ticker} $${pos.option_strike}P — profit +$${closePnl.toFixed(0)} (${dte}d left, IB fill @ $${closePremium.toFixed(4)})`);
        persistEvent(pos.ticker, 'success',
          `⏱️ ${pos.ticker} $${pos.option_strike} put closed at 21 DTE — locked in +$${closePnl.toFixed(0)} with ${dte} days remaining`,
          { action: 'closed', source: 'options', metadata: { reason: closeReason, dte, pnl: closePnl, closeProfitPct, ibOrderId: ibClose.orderId } }
        );
        continue;
      }

      if (isDeepLoser) {
        // Deep loser (loss exceeds premium collected) — try to roll, then close as last resort
        if (isConnected() && stockPrice) {
          const rollResult = await evaluateAndRollPut(pos, stockPrice, currentPremium);
          console.log(`[Options Manager] 21 DTE roll eval: ${rollResult.logLine}`);

          if (rollResult.rolled) {
            result.rollAlerts.push(pos.ticker);
            persistEvent(pos.ticker, 'info',
              `↩️ ${pos.ticker} $${pos.option_strike} put rolled at 21 DTE — ${rollResult.logLine.split(': ')[1]}`,
              { action: 'rolled', source: 'options', metadata: { reason: rollResult.reason, dte } }
            );
            continue;
          }
          console.log(`[Options Manager] 21 DTE roll declined (${rollResult.reason}) — closing deep loser ${pos.ticker}`);
        }

        // Hard close deep loser — place IB buy-to-close first
        const ibCloseDeep = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
        if (!ibCloseDeep) {
          persistEvent(pos.ticker, 'warning',
            `⚠️ ${pos.ticker} $${pos.option_strike}P 21 DTE deep loser close triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
            { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '21dte_close', currentPremium, premiumCollected } }
          );
          continue;
        }
        if (ibCloseDeep.timedOut) {
          await stampPendingBtcOrder(pos.id, ibCloseDeep.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
          continue;
        }
        const deepClosePremium = ibCloseDeep.avgFillPrice;
        const deepClosePnl = (premiumCollected - deepClosePremium) * 100 * contracts;
        const deepCloseProfitPct = premiumCollected > 0 ? Math.max(0, (1 - deepClosePremium / premiumCollected) * 100) : 0;
        const closeReason = '21dte_close';
        await recordTradeClose({
          tradeId: pos.id,
          closePrice: deepClosePremium,
          closeReason,
          status: 'CLOSED',
          orderId: ibCloseDeep.orderId,
          accountType: 'paper',
          overridePnl: deepClosePnl,
          overridePnlPct: (deepClosePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
          overridePnlSource: 'ib_fill_calculated',
          extraUpdates: { option_close_pct: deepCloseProfitPct },
        });

        result.rollAlerts.push(pos.ticker);
        console.log(`[Options Manager] 21 DTE CLOSE (deep loser): ${pos.ticker} $${pos.option_strike}P — loss -$${Math.abs(deepClosePnl).toFixed(0)} exceeds premium $${premiumInDollars.toFixed(0)} (${dte}d left, IB fill @ $${deepClosePremium.toFixed(4)})`);
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike} put closed at 21 DTE — cut deep loss at -$${Math.abs(deepClosePnl).toFixed(0)} (>${premiumInDollars.toFixed(0)} premium) with ${dte} days remaining`,
          { action: 'closed', source: 'options', metadata: { reason: closeReason, dte, pnl: deepClosePnl, deepCloseProfitPct, ibOrderId: ibCloseDeep.orderId } }
        );
        continue;
      }

      // Mild loser (loss within 1× premium) or small winner (<25% captured) — let theta work.
      // EXCEPTION: at ≤3 DTE force-close to avoid weekend / expiry-day assignment risk.
      // Between 21 DTE and 4 DTE we intentionally ride theta; the final 3 days carry
      // asymmetric assignment risk that outweighs the remaining theta left to capture.
      if (dte <= 3) {
        const ibClose = await ibBuyToCloseOption(pos.ticker, 'P', pos.option_strike, pos.option_expiry, currentPremium, contracts);
        if (!ibClose) {
          persistEvent(pos.ticker, 'warning',
            `⚠️ ${pos.ticker} $${pos.option_strike}P ≤3 DTE forced close triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — will retry next cycle`,
            { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '3dte_forced_close', currentPremium, premiumCollected, dte } }
          );
          continue;
        }
        if (ibClose.timedOut) {
          await stampPendingBtcOrder(pos.id, ibClose.orderId, pos.ticker, pos.option_strike, 'P', pos.ib_close_order_id);
          continue;
        }
        const closePremium = ibClose.avgFillPrice;
        const closePnl = (premiumCollected - closePremium) * 100 * contracts;
        const closeProfitPct = premiumCollected > 0 ? Math.max(0, (1 - closePremium / premiumCollected) * 100) : 0;
        await recordTradeClose({
          tradeId: pos.id,
          closePrice: closePremium,
          closeReason: '3dte_forced_close',
          status: 'CLOSED',
          orderId: ibClose.orderId,
          accountType: 'paper',
          overridePnl: closePnl,
          overridePnlPct: (closePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
          overridePnlSource: 'ib_fill_calculated',
          extraUpdates: { option_close_pct: closeProfitPct },
        });
        result.rollAlerts.push(pos.ticker);
        console.log(`[Options Manager] 3 DTE FORCED CLOSE: ${pos.ticker} $${pos.option_strike}P — closed at $${closePnl.toFixed(0)} with ${dte}d left`);
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike} put force-closed at ${dte} DTE — ${closePnl < 0 ? `capped loss at -$${Math.abs(closePnl).toFixed(0)}` : `kept +$${closePnl.toFixed(0)}`} to avoid assignment risk`,
          { action: 'closed', source: 'options', metadata: { reason: '3dte_forced_close', dte, pnl: closePnl, ibOrderId: ibClose.orderId } }
        );
        // The put is closed — falling into assignment detection would sell a call against
        // shares we never received (naked call).
        continue;
      }
      const pnlStr = `${pnl < 0 ? '-' : '+'}$${Math.abs(pnl).toFixed(0)}`;
      console.log(`[Options Manager] 21 DTE HOLD: ${pos.ticker} $${pos.option_strike}P — P&L ${pnlStr} on $${premiumInDollars.toFixed(0)} premium, riding theta (${dte}d left)`);
    }

    // ── Check 5: Early assignment (stock below strike in expiry week) ──
    // Only IB share delivery counts: the shares are there and the short put has left IB.
    // A price-only guess here once flagged the put and sold a call against shares that never
    // arrived. A stock below strike with 20 DTE remaining is a roll candidate, not an assignment.
    if (stockPrice < pos.option_strike && dte <= 5 && !pos.option_assigned) {
      const holdings = await readIbHoldings(pos.ticker);
      const trackedPuts = await trackedShortPutContracts(pos.ticker);
      if (!holdings || !isPutAssignmentConfirmed(holdings, contracts, trackedPuts)) {
        console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}P ITM at ${dte} DTE — no confirmed share delivery in IB, not marking assigned`);
        continue;
      }
      // The put is gone from IB: close it now (managing it further would buy a put we don't
      // hold). handleAssignment books $0 and sells the covered call against the shares.
      result.assignmentAlerts.push(pos.ticker);
      await handleAssignment(pos.id);
    }
  }
  if (noIbRows.length) {
    console.warn(`[Options Manager] Not managing ${noIbRows.length} OPTIONS_PUT row(s) with no ib_order_id (no IB position behind them): ${noIbRows.join(', ')}`);
  }

  // ── Process Covered Calls ─────────────────────────────────
  const { data: callData } = await sb
    .from('paper_trades')
    .select('id, ticker, mode, option_strike, option_expiry, option_premium, option_contracts, option_capital_req, option_assigned, fill_price, status, ib_order_id, ib_close_order_id, roll_count, rolled_from_id, metadata')
    .eq('mode', 'OPTIONS_CALL')
    .in('status', ['FILLED', 'PARTIAL']);

  const noIbCalls: string[] = [];
  for (const pos of (callData ?? []) as PositionRow[]) {
    if (!pos.option_strike || !pos.option_expiry) continue;
    if (pos.ib_order_id == null) {
      noIbCalls.push(`${pos.ticker} $${pos.option_strike}C`);
      continue;
    }

    const dte = daysUntil(pos.option_expiry);
    const premiumCollected = pos.option_premium ?? 0;
    const contracts = Math.max(1, pos.option_contracts ?? 1);

    // Check A: Expired (from 16:15 ET on expiry day) — OTM (keep premium) vs ITM (called away)
    if (canSettleExpiry(pos.option_expiry)) {
      if (pos.ib_close_order_id) {
        const staleId = Number(pos.ib_close_order_id);
        const { data: staleFills } = await sb.from('ib_fills').select('order_id').eq('order_id', staleId).limit(1);
        if (staleFills?.length) {
          console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}C: expired but BTC #${staleId} has fills — waiting for trigger to finalize`);
          continue;
        }
        if (isConnected() && Number.isFinite(staleId)) {
          try { cancelOrder(staleId); } catch { /* order may already be gone */ }
        }
        await sb.from('paper_trades').update({ ib_close_order_id: null }).eq('id', pos.id);
        pos.ib_close_order_id = null;
      }

      let expiryClose: number | null = null;
      try {
        expiryClose = await fetchExpiryDayClose(pos.ticker, String(pos.option_expiry).slice(0, 10));
      } catch { /* settleShortOption defers without a close */ }
      const ib = await readIbHoldings(pos.ticker);
      const outcome = settleShortOption({
        right: 'C',
        strike: pos.option_strike,
        contracts,
        expiryClose,
        ib,
        daysPastExpiry: -dte,
      });
      if (outcome === 'defer') {
        console.log(`[Options Manager] ${pos.ticker} $${pos.option_strike}C expired — settlement deferred (expiry close ${expiryClose ?? 'n/a'}, IB delivery not confirmed yet)`);
        continue;
      }

      if (outcome === 'exercised') {
        // Shares called away at the strike: premium + (strike − share basis). fill_price is not
        // the basis — the fill trigger overwrote it with the option fill (SNOW $335C: 8.30).
        const premiumDollars = premiumCollected * 100 * contracts;
        const resolved = await resolveShareBasis(pos, ib);
        const totalPnl = resolved
          ? calledAwayPnl(premiumCollected, pos.option_strike, resolved.basis, contracts)
          : premiumDollars;
        const sharePnl = totalPnl - premiumDollars;
        const totalPnlPct = resolved ? (totalPnl / (resolved.basis * 100 * contracts)) * 100 : (premiumCollected / pos.option_strike) * 100;
        await recordTradeClose({
          tradeId: pos.id,
          closePrice: pos.option_strike,
          closeReason: 'called_away',
          status: 'CLOSED',
          accountType: 'paper',
          overridePnl: totalPnl,
          overridePnlPct: totalPnlPct,
          overridePnlSource: 'ib_fill_calculated',
        });
        const usd = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(0)}`;
        if (resolved) {
          persistEvent(pos.ticker, totalPnl >= 0 ? 'success' : 'warning',
            `📤 ${pos.ticker} $${pos.option_strike} covered call expired ITM — called away at $${pos.option_strike} (premium ${usd(premiumDollars)} + shares ${usd(sharePnl)} vs basis $${resolved.basis.toFixed(2)} = total ${usd(totalPnl)})`,
            { action: 'closed', source: 'options', metadata: { reason: 'called_away', premium: premiumDollars, sharePnl, totalPnl, shareBasis: resolved.basis, shareBasisSource: resolved.source, callStrike: pos.option_strike, contracts } }
          );
        } else {
          persistEvent(pos.ticker, 'error',
            `${pos.ticker} $${pos.option_strike} covered call called away but the share cost basis is unknown — booked premium ${usd(premiumDollars)} only; share P&L must come from IB`,
            { action: 'closed', source: 'options', metadata: { reason: 'called_away_basis_unknown', premium: premiumDollars, callStrike: pos.option_strike, contracts } }
          );
        }
      } else {
        // OTM — stock stayed below call strike; keep full premium
        await recordTradeClose({
          tradeId: pos.id,
          closePrice: 0,
          closeReason: 'expired_worthless',
          status: 'CLOSED',
          accountType: 'paper',
          overridePnl: premiumCollected * 100 * contracts,
          overridePnlPct: (premiumCollected / pos.option_strike) * 100,
          overridePnlSource: 'ib_fill_calculated',
        });
        persistEvent(pos.ticker, 'success',
          `✅ ${pos.ticker} $${pos.option_strike} covered call expired worthless (OTM) — kept $${(premiumCollected * 100 * contracts).toFixed(0)} premium`,
          { action: 'closed', source: 'options', metadata: { reason: 'expired_worthless', premium: premiumCollected * 100 * contracts, contracts } }
        );
      }
      continue;
    }

    if (!isConnected()) continue;

    // Called-away P&L needs the share basis after IB no longer holds the shares.
    await backfillShareBasis(pos);

    let stockPrice: number | null = null;
    const ccQ = await finnhubFetch<{ c?: number }>(
      `https://finnhub.io/api/v1/quote?symbol=${pos.ticker}&token=${FINNHUB_KEY}`,
    );
    stockPrice = ccQ?.c ?? null;
    if (!stockPrice) continue;

    // Get current call premium
    const currentCallPremium = await getCurrentCallPremium(pos.ticker, pos.option_strike, pos.option_expiry, stockPrice);
    if (currentCallPremium === null) continue;

    const profitCapturePct = premiumCollected > 0
      ? Math.max(0, (1 - currentCallPremium / premiumCollected) * 100)
      : 0;
    const pnl = (premiumCollected - currentCallPremium) * 100 * contracts;
    await sb.from('paper_trades').update({ pnl }).eq('id', pos.id).in('status', ['FILLED', 'PARTIAL']);

    // Pending BTC: same rule as puts — the stop (Check D) replaces it, otherwise it is
    // cancelled after 30 min so the checks below re-run; expiry day keeps the working order.
    const callStopMultiplier = 2.0;
    const callStopFires = currentCallPremium > premiumCollected * callStopMultiplier && stockPrice > pos.option_strike;
    if (pos.ib_close_order_id) {
      const stale = dte > 0 && isPendingBtcStale(metaOf(pos).btc_placed_at as string | undefined);
      if (!callStopFires && !stale) continue;
      if (!(await clearPendingBtc(pos, 'C', callStopFires ? 'stop_loss' : 'stale'))) continue;
    }

    // Check B: Profit capture threshold — auto close when target % reached (same as puts)
    if (profitCapturePct >= profitClosePct) {
      const ibCloseCall = await ibBuyToCloseOption(pos.ticker, 'C', pos.option_strike, pos.option_expiry, currentCallPremium, contracts);
      if (!ibCloseCall) {
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike}C profit target hit but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
          { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '50pct_profit', currentCallPremium, premiumCollected } }
        );
        continue;
      }
      if (ibCloseCall.timedOut) {
        await stampPendingBtcOrder(pos.id, ibCloseCall.orderId, pos.ticker, pos.option_strike, 'C', pos.ib_close_order_id);
        continue;
      }
      const callClosePremium = ibCloseCall.avgFillPrice;
      const callClosePnl = (premiumCollected - callClosePremium) * 100 * contracts;
      const callCloseProfitPct = premiumCollected > 0 ? Math.max(0, (1 - callClosePremium / premiumCollected) * 100) : 0;
      await recordTradeClose({
        tradeId: pos.id,
        closePrice: callClosePremium,
        closeReason: '50pct_profit',
        status: 'CLOSED',
        orderId: ibCloseCall.orderId,
        accountType: 'paper',
        overridePnl: callClosePnl,
        overridePnlPct: (callClosePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: callCloseProfitPct },
      });
      result.closed50Pct.push(pos.ticker);
      persistEvent(pos.ticker, 'success',
        `💰 ${pos.ticker} $${pos.option_strike} covered call closed at ${callCloseProfitPct.toFixed(0)}% profit (target ${profitClosePct}%) — captured $${callClosePnl.toFixed(0)} (IB fill @ $${callClosePremium.toFixed(4)})`,
        { action: 'closed', source: 'options', metadata: { reason: '50pct_profit', pnl: callClosePnl, callCloseProfitPct, profitClosePct, ibOrderId: ibCloseCall.orderId } }
      );
      continue;
    }

    // Check C: 21 DTE — buy back if stock is safely below strike (≥10% OTM).
    // Mirrors the put 21 DTE rule: free up capital once theta has done most of its work
    // and the remaining time value isn't worth the assignment risk into expiry.
    if (dte <= 21 && stockPrice < pos.option_strike * 0.90) {
      const ibCloseCall21 = await ibBuyToCloseOption(pos.ticker, 'C', pos.option_strike, pos.option_expiry, currentCallPremium, contracts);
      if (!ibCloseCall21) {
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike}C 21 DTE close triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
          { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: '21dte_close', currentCallPremium, premiumCollected } }
        );
        continue;
      }
      if (ibCloseCall21.timedOut) {
        await stampPendingBtcOrder(pos.id, ibCloseCall21.orderId, pos.ticker, pos.option_strike, 'C', pos.ib_close_order_id);
        continue;
      }
      const call21ClosePremium = ibCloseCall21.avgFillPrice;
      const call21ClosePnl = (premiumCollected - call21ClosePremium) * 100 * contracts;
      const call21CloseProfitPct = premiumCollected > 0 ? Math.max(0, (1 - call21ClosePremium / premiumCollected) * 100) : 0;
      await recordTradeClose({
        tradeId: pos.id,
        closePrice: call21ClosePremium,
        closeReason: '21dte_close',
        status: 'CLOSED',
        orderId: ibCloseCall21.orderId,
        accountType: 'paper',
        overridePnl: call21ClosePnl,
        overridePnlPct: (call21ClosePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: call21CloseProfitPct },
      });
      persistEvent(pos.ticker, 'success',
        `📅 ${pos.ticker} $${pos.option_strike} covered call closed at 21 DTE — captured $${call21ClosePnl.toFixed(0)} (${call21CloseProfitPct.toFixed(0)}% of premium, IB fill @ $${call21ClosePremium.toFixed(4)})`,
        { action: 'closed', source: 'options', metadata: { reason: '21dte_close', pnl: call21ClosePnl, dte, call21CloseProfitPct, ibOrderId: ibCloseCall21.orderId } }
      );
      continue;
    }

    // Check D: Stop — call premium exceeded 2× collected (stock deep ITM, call is a loser).
    // At 2× collected we've lost as much in the buyback as we originally collected — cut it.
    if (callStopFires) {
      const ibCloseCallStop = await ibBuyToCloseOption(pos.ticker, 'C', pos.option_strike, pos.option_expiry, currentCallPremium, contracts);
      if (!ibCloseCallStop) {
        persistEvent(pos.ticker, 'warning',
          `⚠️ ${pos.ticker} $${pos.option_strike}C stop-loss triggered but IB buy-to-close failed (${_lastBtcError ?? 'unknown'}) — position left open for retry`,
          { action: 'skipped', source: 'options', metadata: { reason: 'ib_close_failed', ibError: _lastBtcError, trigger: 'call_stop', currentCallPremium, premiumCollected } }
        );
        continue;
      }
      if (ibCloseCallStop.timedOut) {
        await stampPendingBtcOrder(pos.id, ibCloseCallStop.orderId, pos.ticker, pos.option_strike, 'C', pos.ib_close_order_id);
        continue;
      }
      const callStopClosePremium = ibCloseCallStop.avgFillPrice;
      const callStopClosePnl = (premiumCollected - callStopClosePremium) * 100 * contracts;
      const callStopCloseProfitPct = premiumCollected > 0 ? Math.max(0, (1 - callStopClosePremium / premiumCollected) * 100) : 0;
      await recordTradeClose({
        tradeId: pos.id,
        closePrice: callStopClosePremium,
        closeReason: 'stop_loss',
        status: 'CLOSED',
        orderId: ibCloseCallStop.orderId,
        accountType: 'paper',
        overridePnl: callStopClosePnl,
        overridePnlPct: (callStopClosePnl / (pos.option_capital_req ?? pos.option_strike * 100)) * 100,
        overridePnlSource: 'ib_fill_calculated',
        extraUpdates: { option_close_pct: callStopCloseProfitPct },
      });
      persistEvent(pos.ticker, 'warning',
        `🛑 ${pos.ticker} $${pos.option_strike} covered call stopped — buyback $${callStopClosePremium.toFixed(2)} > ${callStopMultiplier}× collected $${premiumCollected.toFixed(2)}, P&L $${callStopClosePnl.toFixed(0)} (IB fill @ $${callStopClosePremium.toFixed(4)})`,
        { action: 'closed', source: 'options', metadata: { reason: 'call_stop', pnl: callStopClosePnl, dte, callStopClosePremium, premiumCollected, ibOrderId: ibCloseCallStop.orderId } }
      );
      continue;
    }

    // Check F: Roll UP and out when stock threatens call strike (within 2%, DTE > 5).
    // Strategy (covered-calls video): instead of alerting and waiting, attempt an automated
    // "roll up and out" to a higher strike at ~45 DTE for a credit.
    // This preserves more upside on recovery while continuing to collect premium.
    // Falls back to a human-review warning if the roll math doesn't work.
    if (stockPrice >= pos.option_strike * 0.98 && dte > 5) {
      console.log(`[Options Manager] CALL ROLL CHECK: ${pos.ticker} $${pos.option_strike}C — stock $${stockPrice.toFixed(2)}, ${dte}d left`);
      const rollResult = await evaluateAndRollCall(pos, stockPrice, currentCallPremium);
      console.log(`[Options Manager] Call roll eval: ${rollResult.logLine}`);

      if (rollResult.rolled) {
        result.rollAlerts.push(pos.ticker);
        persistEvent(pos.ticker, 'info',
          `↩️ ${pos.ticker} $${pos.option_strike} covered call rolled UP — ${rollResult.logLine.split(': ')[1]}`,
          { action: 'rolled', source: 'options', metadata: { reason: 'call_roll_' + rollResult.reason, dte, stockPrice } }
        );
      } else {
        result.rollAlerts.push(pos.ticker);
        persistEvent(pos.ticker, 'warning',
          `↩️ ${pos.ticker} covered call at risk — stock $${stockPrice.toFixed(2)} within 2% of call strike $${pos.option_strike} (${dte}d left). Auto-roll declined (${rollResult.reason}) — manual review needed.`,
          { action: 'flagged', source: 'options', metadata: { reason: 'call_roll_needed', rollDeclineReason: rollResult.reason, stockPrice, strike: pos.option_strike, dte } }
        );
      }
    }
  }
  if (noIbCalls.length) {
    console.warn(`[Options Manager] Not managing ${noIbCalls.length} OPTIONS_CALL row(s) with no ib_order_id (no IB position behind them): ${noIbCalls.join(', ')}`);
  }

  return result;
}

/**
 * Evaluate and execute a "roll up and out" for a covered call position.
 *
 * Strategy (from covered-calls video + tastytrade roll playbook):
 *   1. Buy back the current call at current market price
 *   2. Sell a new call at a HIGHER strike (~20-delta), ~45 DTE
 *   3. Only proceed if the roll is a net credit
 *
 * The "up" in "up and out" is critical: rolling to a higher strike gives the
 * stock MORE room to rally before being called away — preserving recovery upside.
 *
 * Returns true if the roll was executed, false if we should fall back to alerting.
 */
async function evaluateAndRollCall(
  pos: PositionRow,
  stockPrice: number,
  currentCallPremium: number,
): Promise<{ rolled: boolean; reason: string; logLine: string }> {
  const sb = getSupabase();
  const premiumCollected = pos.option_premium ?? 0;
  const rollCount = pos.roll_count ?? 0;
  const contracts = Math.max(1, pos.option_contracts ?? 1);

  // Fetch next month's chain at 20-delta call — must be ABOVE current call strike
  // (rolling up, not sideways) to give the stock room to recover
  const chain = await getOptionsChain(pos.ticker, stockPrice, null, 0.20, 45).catch(() => null);
  if (!chain?.bestCall) {
    return { rolled: false, reason: 'no_chain', logLine: `${pos.ticker}: no call chain available for roll` };
  }

  const newCall = chain.bestCall;
  const newStrike = newCall.strike;
  const newExpiry = newCall.expiry;       // YYYYMMDD
  const newPremium = newCall.bid;         // conservative: bid price
  const newDte = daysToExpiryStr(newExpiry);

  // Must roll UP — new strike must be higher than current (otherwise it's not a roll up, it's doubling down)
  if (newStrike <= pos.option_strike) {
    return {
      rolled: false,
      reason: 'no_higher_strike',
      logLine: `${pos.ticker}: chain didn't return a strike above current $${pos.option_strike} — alerting instead`,
    };
  }

  const netCredit = newPremium - currentCallPremium;
  const isCredit = netCredit >= 0;

  if (!isCredit) {
    return {
      rolled: false,
      reason: 'roll_not_credit',
      logLine: `${pos.ticker}: call roll would cost a $${Math.abs(netCredit).toFixed(2)} debit — credit-only rolls, alerting instead`,
    };
  }

  // Roll math: (strike improvement + credit) / capital, annualized
  const strikeImprovement = newStrike - pos.option_strike; // going UP is good — more room
  const totalBenefit = strikeImprovement + Math.max(0, netCredit);
  const capital = pos.option_capital_req ?? stockPrice * 100;
  const annualizedReturn = newDte > 0 ? (totalBenefit / capital) * (365 / newDte) * 100 : 0;

  if (annualizedReturn < 2) {
    return {
      rolled: false,
      reason: 'low_return',
      logLine: `${pos.ticker}: call roll ann. return ${annualizedReturn.toFixed(1)}% < 2% — not worth it, alerting instead`,
    };
  }

  // ── Execute the roll ─────────────────────────────────────

  // 1. Close current call leg via IB buy-to-close
  const ibCloseOldCall = await ibBuyToCloseOption(pos.ticker, 'C', pos.option_strike, pos.option_expiry, currentCallPremium, contracts);
  if (!ibCloseOldCall) {
    return {
      rolled: false,
      reason: 'ib_close_failed',
      logLine: `${pos.ticker}: IB buy-to-close failed for old call leg $${pos.option_strike}C (${_lastBtcError ?? 'unknown'}) — roll aborted`,
    };
  }
  if (ibCloseOldCall.timedOut) {
    await stampPendingBtcOrder(pos.id, ibCloseOldCall.orderId, pos.ticker, pos.option_strike, 'C', pos.ib_close_order_id);
    return {
      rolled: false,
      reason: 'btc_gtc_pending',
      logLine: `${pos.ticker}: buy-to-close order #${ibCloseOldCall.orderId} placed GTC — roll deferred until fill confirmed`,
    };
  }
  const rollCallClosePremium = ibCloseOldCall.avgFillPrice;
  const pnl = (premiumCollected - rollCallClosePremium) * 100 * contracts;

  await recordTradeClose({
    tradeId: pos.id,
    closePrice: rollCallClosePremium,
    closeReason: 'rolled',
    status: 'CLOSED',
    orderId: ibCloseOldCall.orderId,
    accountType: 'paper',
    overridePnl: pnl,
    overridePnlPct: (pnl / capital) * 100,
    overridePnlSource: 'ib_fill_calculated',
    extraUpdates: { option_close_pct: Math.max(0, (1 - rollCallClosePremium / premiumCollected) * 100) },
  });

  // 2. Open new call leg
  const newExpiryISO = `${newExpiry.slice(0, 4)}-${newExpiry.slice(4, 6)}-${newExpiry.slice(6, 8)}`;
  let ibOrderId: number | null = null;
  if (isConnected()) {
    try {
      const r = await placeOptionsOrder({
        symbol: pos.ticker,
        right: 'C',
        strike: newStrike,
        expiry: newExpiry,
        contracts,
        limitPrice: newPremium,
        tradingClass: optionTradingClassFor(pos.ticker),
        account: getDefaultAccount() ?? undefined,
      });
      ibOrderId = r.orderId;
    } catch (err) {
      console.warn(`[Roll Call] IB order failed for ${pos.ticker} — new leg not opened: ${err}`);
    }
  }

  const shareBasis = positiveNumber(metaOf(pos).share_basis);
  await sb.from('paper_trades').insert({
    ticker: pos.ticker,
    mode: 'OPTIONS_CALL',
    signal: 'SELL',
    entry_price: stockPrice,
    fill_price: null,
    quantity: 1,
    position_size: stockPrice * 100 * contracts,
    status: ibOrderId ? 'SUBMITTED' : 'CANCELLED',
    ...(ibOrderId ? {} : { close_reason: 'roll_new_leg_failed', closed_at: new Date().toISOString() }),
    ...(shareBasis ? { metadata: { share_basis: shareBasis, share_basis_source: 'rolled_from' } } : {}),
    opened_at: new Date().toISOString(),
    option_strike: newStrike,
    option_expiry: newExpiryISO,
    option_premium: newPremium,
    option_contracts: contracts,
    option_delta: newCall.delta,
    option_prob_profit: newCall.probProfit,
    option_capital_req: capital,
    option_annual_yield: newCall.annualYield,
    ib_order_id: ibOrderId,
    roll_count: rollCount + 1,
    rolled_from_id: pos.id,
    notes: `[CALL ROLL ${rollCount + 1}] ${isCredit ? `+$${(netCredit * 100).toFixed(0)} credit` : `-$${(Math.abs(netCredit) * 100).toFixed(0)} debit`} — rolled UP from $${pos.option_strike}→$${newStrike} strike, ${newDte}d DTE`,
    scanner_reason: `Call Roll ${rollCount + 1}: ann. ${annualizedReturn.toFixed(1)}%, ${isCredit ? 'credit' : 'debit'} $${Math.abs(netCredit * 100).toFixed(0)}, strike ${pos.option_strike}→${newStrike}`,
  });

  const creditTag = isCredit
    ? `+$${(netCredit * 100).toFixed(0)} credit`
    : `-$${(Math.abs(netCredit) * 100).toFixed(0)} debit`;

  if (!ibOrderId) {
    persistEvent(pos.ticker, 'error',
      `${pos.ticker} call roll: bought back $${pos.option_strike}C but the new $${newStrike}C ${newExpiryISO} order failed — shares uncovered until the wheel reconcile re-sells a call`,
      { action: 'failed', source: 'options', metadata: { reason: 'roll_new_leg_failed', oldStrike: pos.option_strike, newStrike, newExpiry: newExpiryISO } },
    );
    return {
      rolled: true,
      reason: 'new_leg_failed',
      logLine: `${pos.ticker}: closed $${pos.option_strike}C for the roll but the new $${newStrike}C ${newExpiryISO} order failed — shares uncovered`,
    };
  }

  return {
    rolled: true,
    reason: isCredit ? 'credit_roll' : 'debit_roll',
    logLine: `${pos.ticker}: call rolled UP $${pos.option_strike}→$${newStrike}C ${newExpiryISO} (${creditTag}, ${annualizedReturn.toFixed(1)}% ann.) IB#${ibOrderId}`,
  };
}

/**
 * Mark a put as assigned — creates a synthetic LONG_TERM position
 * for the assigned shares and suggests a covered call.
 */
export async function handleAssignment(positionId: string): Promise<void> {
  const sb = getSupabase();
  const { data: pos } = await sb
    .from('paper_trades')
    .select('*')
    .eq('id', positionId)
    .single();

  if (!pos) return;

  // Close the put position with ZERO realized P&L.
  //
  // On assignment IB does NOT book a realized gain/loss on the option — the premium
  // collected is folded into the cost basis of the 100 assigned shares (IB avgCost =
  // strike - premium). The resulting share loss/gain stays UNREALIZED until the shares
  // are sold, and shows up via the IB position (source of truth), not here.
  //
  // The previous formula `-(strike - premium - fill) * 100` treated the strike as a
  // per-share P&L term and produced phantom five-figure losses (ORCL $177.5P →
  // -$16,467.97 on Jul 10 2026) that IB never recorded. Booking 0 keeps our realized
  // P&L consistent with IB's realizedPnl and avoids double-counting the premium (which
  // is already embedded in the share cost basis).
  const assignmentPnl = 0;
  await recordTradeClose({
    tradeId: positionId,
    closePrice: pos.option_strike,
    closeReason: 'assigned',
    status: 'CLOSED',
    accountType: 'paper',
    overridePnl: assignmentPnl,
    overridePnlSource: 'ib_assignment',
    extraUpdates: { option_assigned: true },
  });

  const costBasis = pos.option_net_price ?? pos.option_strike;
  const contracts = pos.option_contracts ?? 1;

  // Log assignment event
  persistEvent(pos.ticker, 'warning',
    `📌 ${pos.ticker} put assigned — now own ${contracts * 100} shares at $${costBasis?.toFixed(2) ?? pos.option_strike} effective cost. Selling covered call…`,
    { action: 'flagged', source: 'options', metadata: { reason: 'assigned', strike: pos.option_strike, netPrice: pos.option_net_price } }
  );

  // Sell a real covered call against the assigned shares (the wheel).
  // This is what represents / manages the shares — an open OPTIONS_CALL is how
  // reconcileIBLongs knows the long isn't an orphan. Idempotent + defers if IB
  // is down or no chain is available (retried by reconcileAssignedWheelShares).
  await ensureCoveredCallForAssignedShares({
    ticker: pos.ticker,
    acquisitionPrice: costBasis,
    contracts,
  });
}

/** Minimum covered-call mid ($/share) worth selling. */
const MIN_CC_PREMIUM = 0.10;
const CC_RETRY_COOLDOWN_MS = 60 * 60 * 1000;
/** Per-ticker earliest retry after an IB rejection — stops re-sending a bad order every cycle. */
const _ccRetryAfter = new Map<string, number>();
/** Unfilled wheel covered calls older than this are cancelled and re-priced from a fresh quote. */
const STALE_CC_MS = 24 * 60 * 60 * 1000;

/**
 * Sell a covered call against shares acquired via put assignment.
 *
 * This is the single source of truth for post-assignment covered-call creation,
 * used by both the expiry assignment path (`handleAssignment`) and the early
 * assignment-detection path (Check 5), plus the self-healing reconcile.
 *
 * Idempotent: if an open OPTIONS_CALL already exists for the ticker, does nothing.
 * Places a REAL IB order (so the record carries an ib_order_id and survives the
 * EOD paper-only auto-discard sweep). If IB is disconnected or no chain premium
 * is available, it DEFERS (no paper-only row) so a later cycle can retry.
 *
 * Strike (cost basis = IB avgCost), at a real ~45 DTE expiry:
 *   - shares ≤15% below basis: lowest LISTED strike ≥ max(basis, 2% OTM) with delta ≤ 0.30
 *   - >15% below, quality name: lowest strike ≥ 2% OTM with delta ≤ 0.25, basis ignored
 *   - >15% below, not a quality name: no call — exitUnderwaterWheelShares sells the shares
 */
export async function ensureCoveredCallForAssignedShares(params: {
  ticker: string;
  acquisitionPrice: number; // share cost basis (put strike − premium)
  contracts: number;        // shares / 100
}): Promise<{ placed: boolean; reason: string }> {
  const { ticker, contracts } = params;
  let acquisitionPrice = params.acquisitionPrice;
  const sb = getSupabase();

  if (!isConnected()) return { placed: false, reason: 'ib_disconnected' };

  // Idempotency — one covered call per ticker at a time.
  const { data: openCalls } = await sb
    .from('paper_trades')
    .select('id')
    .eq('ticker', ticker)
    .eq('mode', 'OPTIONS_CALL')
    .in('status', ['FILLED', 'PARTIAL', 'SUBMITTED'])
    .limit(1);
  if (openCalls && openCalls.length > 0) {
    return { placed: false, reason: 'already_covered' };
  }

  // Live stock price.
  let stockPrice: number | null = null;
  try {
    const q = await finnhubFetch<{ c?: number }>(
      `https://finnhub.io/api/v1/quote?symbol=${ticker}&token=${FINNHUB_KEY}`,
    );
    stockPrice = q?.c ?? null;
  } catch { /* defer below */ }
  if (!stockPrice || stockPrice <= 0) {
    return { placed: false, reason: 'no_stock_price' };
  }

  const retryAt = _ccRetryAfter.get(ticker) ?? 0;
  if (Date.now() < retryAt) return { placed: false, reason: 'cooldown_after_failure' };

  // A stale call we cancelled must be confirmed dead in IB before re-selling — if the
  // cancel lost a race with a fill, a second call would leave the shares short a naked call.
  const { data: repriced } = await sb
    .from('paper_trades')
    .select('id, ib_order_id')
    .eq('ticker', ticker)
    .eq('mode', 'OPTIONS_CALL')
    .eq('status', 'CANCELLED')
    .eq('close_reason', 'cc_unfilled_repriced')
    .gte('closed_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  if (repriced?.length) {
    let openIds: Set<number>;
    try {
      openIds = new Set((await requestOpenOrders()).map(o => o.orderId));
    } catch {
      return { placed: false, reason: 'cancel_unverified' };
    }
    for (const r of repriced as Array<{ id: string; ib_order_id: string | null }>) {
      const oid = Number(r.ib_order_id);
      if (!Number.isFinite(oid)) continue;
      if (openIds.has(oid)) return { placed: false, reason: 'cancel_pending' };
      const { data: fills } = await sb.from('ib_fills').select('fill_price').eq('order_id', oid).limit(1);
      if (fills?.length) {
        await sb.from('paper_trades')
          .update({ status: 'FILLED', close_reason: null, closed_at: null, fill_price: (fills[0] as { fill_price: number }).fill_price })
          .eq('id', r.id);
        persistEvent(ticker, 'warning',
          `${ticker} covered call #${oid} filled before its stale-cancel took effect — restored as FILLED, not re-selling`,
          { action: 'skipped', source: 'options', metadata: { reason: 'cc_cancel_lost_race', ibOrderId: oid } }
        );
        return { placed: false, reason: 'already_covered' };
      }
    }
  }

  // A call is sold only against shares IB has actually delivered (selling ahead of delivery
  // left a naked call when the put was closed instead of assigned), and only if no other
  // short option on the ticker already covers them. IB's avgCost is the real basis: shares
  // from several assignments blend, and any fill that sold and re-bought them resets it.
  let holdings: IbTickerHoldings | null;
  try {
    holdings = ibHoldingsFor(await requestPositions(), ticker);
  } catch {
    return { placed: false, reason: 'no_ib_positions' };
  }
  if (!holdings || holdings.shares < 100 * contracts || holdings.avgCost <= 0) {
    return { placed: false, reason: 'shares_not_delivered' };
  }
  if (coveredCallCapacity(holdings, await trackedShortPutContracts(ticker)) < contracts) {
    return { placed: false, reason: 'ib_short_option_on_ticker' };
  }
  acquisitionPrice = holdings.avgCost;

  // Within 15% of basis: lowest listed ≤30-delta call at or above cost basis, ~45 DTE.
  // Deeper than that the basis is a sunk cost: quality names sell a 25-delta call wherever it
  // falls; anything else is sold outright by exitUnderwaterWheelShares, so no new call here.
  const deepUnderwater = 1 - stockPrice / acquisitionPrice > WHEEL_UNDERWATER_PCT;
  if (deepUnderwater && !isWheelQualityTicker(ticker)) {
    return { placed: false, reason: 'underwater_exit_pending' };
  }
  const cc = await (deepUnderwater
    ? findCoveredCallContract(ticker, stockPrice, 0, 45, WHEEL_REPAIR_CALL_DELTA)
    : findCoveredCallContract(ticker, stockPrice, acquisitionPrice, 45, 0.30)
  ).catch(() => null);
  if (!cc) {
    // No quote (after hours) or nothing listed above cost basis → defer; do NOT insert a
    // paper-only row (it would be auto-discarded at EOD and never protect the shares).
    return { placed: false, reason: 'no_listed_call_quote' };
  }
  const ccPremium = Math.round(((cc.bid + cc.ask) / 2) * 100) / 100;
  if (ccPremium < MIN_CC_PREMIUM) {
    return { placed: false, reason: `premium_below_min:${ccPremium.toFixed(2)}` };
  }
  const ccStrike = cc.strike;
  const ccExpiryISO = `${cc.expiry.slice(0, 4)}-${cc.expiry.slice(4, 6)}-${cc.expiry.slice(6, 8)}`;
  const inCostBasisProtectionMode = !deepUnderwater && ccStrike <= acquisitionPrice * 1.02;

  // Place the real IB order (SELL to open). Multi-day expiry → rests as GTC LMT.
  let ibOrderId: number | null = null;
  let timedOut = false;
  try {
    const r = await placeOptionsOrder({
      symbol: ticker,
      right: 'C',
      strike: ccStrike,
      expiry: cc.expiry,
      contracts,
      limitPrice: ccPremium,
      action: 'SELL',
      tradingClass: optionTradingClassFor(ticker),
      account: getDefaultAccount() ?? undefined,
    });
    ibOrderId = r.orderId;
    timedOut = r.timedOut ?? false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    _ccRetryAfter.set(ticker, Date.now() + CC_RETRY_COOLDOWN_MS);
    console.warn(`[Options Manager] Covered-call IB order failed for ${ticker} $${ccStrike}C ${cc.expiry}: ${msg}`);
    persistEvent(ticker, 'warning',
      `⚠️ ${ticker} covered call ${contracts}x $${ccStrike}C ${ccExpiryISO} @ $${ccPremium.toFixed(2)} rejected by IB (${msg}) — retrying in 1h`,
      { action: 'failed', source: 'options', metadata: { reason: 'cc_order_failed', ibError: msg, ccStrike, ccExpiry: ccExpiryISO, ccPremium } }
    );
    return { placed: false, reason: 'ib_order_failed' };
  }
  _ccRetryAfter.delete(ticker);

  await sb.from('paper_trades').insert({
    ticker,
    mode: 'OPTIONS_CALL',
    signal: 'SELL',
    entry_price: stockPrice,
    // The fill trigger may overwrite fill_price with the option fill; called-away P&L reads
    // metadata.share_basis.
    fill_price: acquisitionPrice,
    metadata: { share_basis: acquisitionPrice, share_basis_source: 'ib_avg_cost' },
    quantity: contracts,
    position_size: acquisitionPrice * 100 * contracts,
    status: timedOut ? 'SUBMITTED' : 'FILLED',
    filled_at: timedOut ? null : new Date().toISOString(),
    opened_at: new Date().toISOString(),
    option_strike: ccStrike,
    option_expiry: ccExpiryISO,
    option_premium: ccPremium,
    option_contracts: contracts,
    option_capital_req: acquisitionPrice * 100 * contracts,
    option_assigned: false,
    ib_order_id: ibOrderId ? String(ibOrderId) : null,
    scanner_reason: WHEEL_ASSIGNMENT_CC_REASON,
    notes: `Covered call after assignment on ${ticker} (cost basis $${acquisitionPrice.toFixed(2)}) — ${contracts}x $${ccStrike}C exp ${ccExpiryISO}, premium $${(ccPremium * 100 * contracts).toFixed(0)}`,
  });

  const modeTag = deepUnderwater
    ? ` [BELOW BASIS — ${((1 - stockPrice / acquisitionPrice) * 100).toFixed(0)}% underwater, ${WHEEL_REPAIR_CALL_DELTA * 100}-delta repair call]`
    : inCostBasisProtectionMode ? ' [COST BASIS PROTECTION — premium minimal]' : '';
  console.log(`[Options Manager] Covered call placed: ${ticker} ${contracts}x $${ccStrike}C exp ${ccExpiryISO} IB#${ibOrderId}${modeTag}`);
  persistEvent(ticker, 'success',
    `📞 ${ticker} covered call sold: ${contracts}x $${ccStrike}C exp ${ccExpiryISO}, premium $${(ccPremium * 100 * contracts).toFixed(0)}${modeTag}`,
    { action: 'executed', source: 'options', mode: 'OPTIONS_CALL', metadata: { reason: 'wheel_covered_call', acquisitionPrice, ccStrike, ccExpiry: ccExpiryISO, ccPremium, contracts, ibOrderId, inCostBasisProtectionMode } }
  );
  return { placed: true, reason: 'placed' };
}

/**
 * Self-heal: find IB stock longs that came from a put assignment but have no
 * open covered call, and sell one. Fixes shares stranded by an assignment that
 * happened before covered-call automation existed (e.g. ORCL 100 from Jul 10),
 * or any cycle where the covered call was deferred (IB down / no chain).
 */
export async function reconcileAssignedWheelShares(): Promise<{ covered: string[] }> {
  const covered: string[] = [];
  if (!isConnected()) return { covered };

  const sb = getSupabase();
  await cancelStaleWheelCoveredCalls();
  await exitUnderwaterWheelShares().catch(err =>
    console.warn(`[WheelExit] skipped this cycle: ${err instanceof Error ? err.message : err}`));

  let ibPositions: Awaited<ReturnType<typeof requestPositions>>;
  try {
    ibPositions = await requestPositions();
  } catch {
    return { covered };
  }
  const stockLongs = ibPositions.filter(p => p.position > 0 && p.secType === 'STK');
  if (stockLongs.length === 0) return { covered };

  // Tickers that already have an open covered call — skip.
  const { data: openCalls } = await sb
    .from('paper_trades')
    .select('ticker')
    .eq('mode', 'OPTIONS_CALL')
    .in('status', ['FILLED', 'PARTIAL', 'SUBMITTED']);
  const coveredTickers = new Set((openCalls ?? []).map((t: { ticker: string }) => t.ticker.toUpperCase()));

  // Tickers with an active BUY equity position tracked as a normal long — skip
  // (those are managed by the LONG_TERM/swing logic, not the wheel).
  const { data: activeLongs } = await sb
    .from('paper_trades')
    .select('ticker, signal, mode')
    .in('status', ['FILLED', 'SUBMITTED', 'PARTIAL'])
    .in('mode', ['LONG_TERM', 'SWING_TRADE', 'DAY_TRADE', 'DAY_PENNY']);
  const trackedLongTickers = new Set(
    (activeLongs ?? [])
      .filter((t: { signal: string }) => t.signal === 'BUY')
      .map((t: { ticker: string }) => t.ticker.toUpperCase())
  );

  const cutoff = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();

  for (const pos of stockLongs) {
    const sym = pos.symbol.toUpperCase();
    if (coveredTickers.has(sym) || trackedLongTickers.has(sym)) continue;

    // Only treat as wheel shares if there's a recent assigned put for this ticker.
    const { data: assignedPuts } = await sb
      .from('paper_trades')
      .select('option_strike, option_net_price, option_premium, option_contracts')
      .eq('ticker', pos.symbol)
      .eq('mode', 'OPTIONS_PUT')
      .eq('close_reason', 'assigned')
      .gte('closed_at', cutoff)
      .order('closed_at', { ascending: false })
      .limit(1);
    if (!assignedPuts || assignedPuts.length === 0) continue;

    const put = assignedPuts[0] as {
      option_strike: number; option_net_price: number | null;
      option_premium: number | null; option_contracts: number | null;
    };
    const costBasis = put.option_net_price
      ?? (put.option_strike - (put.option_premium ?? 0));
    // Cover exactly what IB holds (in round lots).
    const contracts = Math.max(1, Math.floor(pos.position / 100));

    const res = await ensureCoveredCallForAssignedShares({
      ticker: pos.symbol,
      acquisitionPrice: costBasis,
      contracts,
    });
    if (res.placed) covered.push(pos.symbol);
    else console.log(`[WheelReconcile] ${pos.symbol}: covered call deferred — ${res.reason}`);
  }

  return { covered };
}

export const WHEEL_SHARES_SOLD_REASON = 'wheel_shares_sold';
const WHEEL_EXIT_RETRY_MS = 60 * 60 * 1000;
const _wheelExitRetryAfter = new Map<string, number>();

/** 9:45–15:45 ET on weekdays — away from the open/close auctions. */
function isWheelExitWindowET(): boolean {
  const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const mins = et.getHours() * 60 + et.getMinutes();
  return et.getDay() >= 1 && et.getDay() <= 5 && mins >= 9 * 60 + 45 && mins < 15 * 60 + 45;
}

/**
 * Sell assigned wheel shares that are >15% below IB cost basis and not on the quality
 * list — holding a name we wouldn't buy today just to wait for break-even ties up the cash.
 *
 * Never leaves a short call naked: a held call blocks the exit; a working (unfilled) call is
 * cancelled first and the sale waits until IB shows no option position or open order on the
 * ticker. The sale is recorded as a CLOSED OPTIONS_PUT row (the wheel cycle's result) stamped
 * with the sell's order id before the order goes out, so the ib_fills trigger matches the fill.
 */
async function exitUnderwaterWheelShares(): Promise<void> {
  if (!isConnected() || !isWheelExitWindowET()) return;
  const sb = getSupabase();

  for (const lot of await getWheelShareLots()) {
    if (isWheelQualityTicker(lot.ticker)) continue;
    if (Date.now() < (_wheelExitRetryAfter.get(lot.ticker) ?? 0)) continue;

    const q = await finnhubFetch<{ c?: number }>(
      `https://finnhub.io/api/v1/quote?symbol=${lot.ticker}&token=${FINNHUB_KEY}`,
    ).catch(() => null);
    const price = q?.c ?? 0;
    if (price <= 0) continue;
    const underwater = 1 - price / lot.avgCost;
    if (underwater <= WHEEL_UNDERWATER_PCT) continue;

    const { data: calls } = await sb
      .from('paper_trades')
      .select('id, status, ib_order_id')
      .eq('ticker', lot.ticker)
      .eq('mode', 'OPTIONS_CALL')
      .in('status', ['SUBMITTED', 'FILLED', 'PARTIAL']);
    const callRows = (calls ?? []) as Array<{ id: string; status: string; ib_order_id: string | null }>;
    if (callRows.some(c => c.status !== 'SUBMITTED')) {
      console.log(`[WheelExit] ${lot.ticker}: ${(underwater * 100).toFixed(0)}% underwater but a covered call is open — exit waits for it to close`);
      continue;
    }
    if (callRows.length > 0) {
      for (const c of callRows) {
        const oid = Number(c.ib_order_id);
        if (Number.isFinite(oid) && oid > 0) cancelOrder(oid);
        await sb.from('paper_trades')
          .update({ status: 'CANCELLED', close_reason: 'cc_cancelled_wheel_exit', closed_at: new Date().toISOString() })
          .eq('id', c.id)
          .eq('status', 'SUBMITTED');
      }
      _wheelExitRetryAfter.set(lot.ticker, Date.now() + 10 * 60 * 1000);
      persistEvent(lot.ticker, 'info',
        `${lot.ticker} is ${(underwater * 100).toFixed(0)}% below its $${lot.avgCost.toFixed(2)} basis and off the wheel quality list — cancelled the unfilled covered call; shares will be sold once IB confirms`,
        { action: 'cancelled', source: 'options', metadata: { reason: 'cc_cancelled_wheel_exit', ibOrderIds: callRows.map(c => c.ib_order_id) } }
      );
      continue;
    }

    // IB is the source of truth: no option position or working order may remain on the ticker,
    // and the share count must match exactly (selling more than held would open a short).
    const [positions, openOrders] = await Promise.all([requestPositions(), requestOpenOrders()]);
    const sym = lot.ticker.toUpperCase();
    if (positions.some(p => p.symbol.toUpperCase() === sym && p.secType === 'OPT' && p.position !== 0)
      || openOrders.some(o => o.symbol.toUpperCase() === sym)) {
      console.log(`[WheelExit] ${sym}: option position or open order still on the ticker — waiting`);
      _wheelExitRetryAfter.set(sym, Date.now() + 10 * 60 * 1000);
      continue;
    }
    const stk = positions.find(p => p.symbol.toUpperCase() === sym && p.secType === 'STK');
    const qty = Math.round(stk?.position ?? 0);
    if (qty <= 0 || qty !== Math.round(lot.shares)) continue;

    // A prior sale that timed out stays recorded (pre-stamped) so a late fill can attach. Here IB
    // shows no working order and still holds every share, so it never executed: retire the row
    // unless the fill is already in ib_fills.
    const { data: unconfirmed } = await sb
      .from('paper_trades')
      .select('id, ib_close_order_id')
      .eq('ticker', sym)
      .eq('mode', 'OPTIONS_PUT')
      .eq('close_reason', WHEEL_SHARES_SOLD_REASON)
      .eq('status', 'CLOSED')
      .is('close_price', null)
      .gte('closed_at', new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());
    let priorSaleFilled = false;
    for (const u of (unconfirmed ?? []) as Array<{ id: string; ib_close_order_id: string | null }>) {
      const oid = Number(u.ib_close_order_id);
      const { data: fills } = Number.isFinite(oid)
        ? await sb.from('ib_fills').select('order_id').eq('order_id', oid).limit(1)
        : { data: [] };
      if (fills?.length) { priorSaleFilled = true; continue; }
      await sb.from('paper_trades')
        .update({ status: 'CANCELLED', close_reason: 'wheel_exit_failed' })
        .eq('id', u.id);
      console.log(`[WheelExit] ${sym}: prior sale #${u.ib_close_order_id} never executed (no IB order, no fill, ${qty} shares still held) — marked CANCELLED`);
    }
    if (priorSaleFilled) {
      console.log(`[WheelExit] ${sym}: a prior sale has IB fills but IB still shows ${qty} shares — waiting for positions to settle`);
      _wheelExitRetryAfter.set(sym, Date.now() + 10 * 60 * 1000);
      continue;
    }

    const orderId = getNextOrderId();
    const now = new Date().toISOString();
    const { data: row, error: insErr } = await sb.from('paper_trades').insert({
      ticker: sym,
      mode: 'OPTIONS_PUT',
      signal: 'BUY',
      status: 'CLOSED',
      quantity: qty,
      entry_price: lot.avgCost,
      fill_price: lot.avgCost,
      position_size: lot.avgCost * qty,
      option_strike: lot.put.strike,
      option_expiry: lot.put.expiry,
      option_contracts: Math.floor(qty / 100),
      option_assigned: false,
      ib_close_order_id: String(orderId),
      close_reason: WHEEL_SHARES_SOLD_REASON,
      scanner_reason: WHEEL_SHARES_SOLD_REASON,
      opened_at: now,
      filled_at: now,
      closed_at: now,
      notes: `Sold ${qty} assigned shares: ${(underwater * 100).toFixed(0)}% below IB basis $${lot.avgCost.toFixed(2)}, not on the wheel quality list`,
    }).select('id').single();
    if (insErr || !row) {
      console.warn(`[WheelExit] ${sym}: could not record exit row (${insErr?.message}) — not selling`);
      continue;
    }

    try {
      const fill = await placeMarketOrder({ symbol: sym, side: 'SELL', quantity: qty, preAllocatedOrderId: orderId });
      const pnl = (fill.avgFillPrice - lot.avgCost) * qty;
      await sb.from('paper_trades').update({
        close_price: fill.avgFillPrice,
        pnl: Math.round(pnl * 100) / 100,
        pnl_percent: Math.round((fill.avgFillPrice / lot.avgCost - 1) * 10000) / 100,
      }).eq('id', (row as { id: string }).id);
      const pnlStr = `${pnl < 0 ? '-' : '+'}$${Math.abs(pnl).toFixed(0)}`;
      console.log(`[WheelExit] ${sym}: sold ${qty} @ $${fill.avgFillPrice.toFixed(2)} (basis $${lot.avgCost.toFixed(2)}) — ${pnlStr}`);
      persistEvent(sym, 'warning',
        `🚪 ${sym} wheel shares sold: ${qty} @ $${fill.avgFillPrice.toFixed(2)} vs basis $${lot.avgCost.toFixed(2)} (${(underwater * 100).toFixed(0)}% underwater, off the quality list) — ${pnlStr} realized`,
        { action: 'closed', source: 'options', mode: 'OPTIONS_PUT', metadata: { reason: WHEEL_SHARES_SOLD_REASON, qty, avgCost: lot.avgCost, fillPrice: fill.avgFillPrice, pnl, ibOrderId: orderId } }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      _wheelExitRetryAfter.set(sym, Date.now() + WHEEL_EXIT_RETRY_MS);
      // Our 30s wait expiring is not an IB rejection — the MKT order may still fill. Keep the
      // pre-stamped row so the trigger attaches the fill; the next run retires it if IB never executed.
      if (isOrderTimeoutError(msg)) {
        persistEvent(sym, 'warning',
          `${sym} wheel share sale #${orderId} not confirmed within 30s — left pending; the IB fill will close it`,
          { action: 'pending', source: 'options', metadata: { reason: 'wheel_exit_unconfirmed', ibOrderId: orderId, error: msg } }
        );
        continue;
      }
      const still = (await requestPositions().catch(() => []))
        .find(p => p.symbol.toUpperCase() === sym && p.secType === 'STK');
      const unsold = Math.round(still?.position ?? 0) === qty;
      if (unsold) {
        await sb.from('paper_trades')
          .update({ status: 'CANCELLED', close_reason: 'wheel_exit_failed' })
          .eq('id', (row as { id: string }).id);
      }
      persistEvent(sym, 'error',
        unsold
          ? `${sym} wheel share sale rejected by IB (${msg}) — IB still holds ${qty}; retrying in 1h`
          : `${sym} wheel share sale unconfirmed (${msg}) — IB no longer shows ${qty} shares; P&L will come from the IB fill`,
        { action: 'failed', source: 'options', metadata: { reason: 'wheel_exit_failed', ibOrderId: orderId, error: msg } }
      );
    }
  }
}

/**
 * Cancel wheel covered calls that have rested unfilled for > STALE_CC_MS so the next
 * reconcile re-sells them from a fresh quote (AMD $510C @ $78.50 sat unfilled for a week).
 * Only orders confirmed open in IB are touched; anything with fills is left to the trigger.
 */
async function cancelStaleWheelCoveredCalls(): Promise<void> {
  const sb = getSupabase();
  const cutoff = new Date(Date.now() - STALE_CC_MS).toISOString();
  const { data: stale } = await sb
    .from('paper_trades')
    .select('id, ticker, ib_order_id, option_strike, option_expiry, option_premium')
    .eq('mode', 'OPTIONS_CALL')
    .eq('status', 'SUBMITTED')
    .eq('scanner_reason', WHEEL_ASSIGNMENT_CC_REASON)
    .not('ib_order_id', 'is', null)
    .lt('opened_at', cutoff);
  if (!stale?.length) return;

  let openIds: Set<number>;
  try {
    openIds = new Set((await requestOpenOrders()).map(o => o.orderId));
  } catch {
    return;
  }

  for (const row of stale as Array<{ id: string; ticker: string; ib_order_id: string; option_strike: number; option_expiry: string; option_premium: number | null }>) {
    const orderId = Number(row.ib_order_id);
    if (!Number.isFinite(orderId) || !openIds.has(orderId)) continue;
    const { data: fills } = await sb.from('ib_fills').select('order_id').eq('order_id', orderId).limit(1);
    if (fills?.length) continue;
    try {
      cancelOrder(orderId);
    } catch (err) {
      console.warn(`[WheelReconcile] ${row.ticker}: cancel of stale covered call #${orderId} failed: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    await sb.from('paper_trades')
      .update({ status: 'CANCELLED', close_reason: 'cc_unfilled_repriced', closed_at: new Date().toISOString() })
      .eq('id', row.id)
      .eq('status', 'SUBMITTED');
    // Give IB time to confirm the cancel before a replacement is sold against the same shares.
    _ccRetryAfter.set(row.ticker, Date.now() + 10 * 60 * 1000);
    persistEvent(row.ticker, 'info',
      `♻️ ${row.ticker} $${row.option_strike}C ${row.option_expiry} covered call unfilled for >24h @ $${(row.option_premium ?? 0).toFixed(2)} — cancelled #${orderId}, will re-sell from a fresh quote`,
      { action: 'cancelled', source: 'options', metadata: { reason: 'cc_unfilled_repriced', ibOrderId: orderId } }
    );
  }
}

/**
 * Get monthly options P&L summary.
 */
export async function getOptionsMonthlyStats(): Promise<{
  premiumCollected: number;
  wins: number;
  losses: number;
  winRate: number;
  openPositions: number;
  annualizedReturn: number;
}> {
  const sb = getSupabase();
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);

  const { data: closed } = await sb
    .from('paper_trades')
    .select('pnl, option_capital_req')
    .in('mode', [...OPTIONS_MODES])
    .in('status', [...CLOSED_STATUSES])
    .gte('closed_at', monthStart.toISOString());

  const { data: open } = await sb
    .from('paper_trades')
    .select('id')
    .in('mode', [...OPTIONS_MODES])
    .in('status', [...ACTIVE_STATUSES]);

  const trades = closed ?? [];
  // Filter out phantom $0 closes (data integrity guard)
  const realTrades = trades.filter(t => Math.abs(t.pnl ?? 0) > 1);
  const wins = realTrades.filter(t => (t.pnl ?? 0) > 0);
  const losses = realTrades.filter(t => (t.pnl ?? 0) < 0);
  // premiumCollected = total net P&L across all trades (wins minus losses)
  const premiumCollected = realTrades.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const totalCapital = trades.reduce((s, t) => s + (t.option_capital_req ?? 0), 0);
  // Use actual days elapsed since month start, not getDate() which gives today's date number.
  // On Apr 5, getDate()=5 would annualize as if only 5 days of data exist — wildly overstated.
  const msElapsed = Date.now() - monthStart.getTime();
  const daysElapsed = Math.max(1, msElapsed / (1000 * 60 * 60 * 24));
  const annualizedReturn = totalCapital > 0 ? (premiumCollected / totalCapital) * (365 / daysElapsed) * 100 : 0;

  return {
    premiumCollected,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length > 0 ? (wins.length / trades.length) * 100 : 0,
    openPositions: (open ?? []).length,
    annualizedReturn,
  };
}
