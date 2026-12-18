/**
 * IB Gateway connection manager using @stoqey/ib (TWS API).
 *
 * Dual-account architecture:
 *   - paperConn: port 4002, clientId=1 (paper trading — existing)
 *   - liveConn:  port 4001, clientId=2 (live trading — new)
 *
 * All existing module-level exports (isConnected, placeMarketOrder, etc.)
 * are backward-compatible thin wrappers delegating to paperConn.
 * New dual-account code uses the IBConnection class API directly.
 */

import { IBApi, EventName, Contract, Order, OrderAction, OrderType, SecType, TimeInForce, OptionType, ScanCode, LocationCode, Instrument } from '@stoqey/ib';
import type { ScannerSubscription } from '@stoqey/ib';
export { LocationCode } from '@stoqey/ib';
import { insertIbFill, updateIbFillCommission, getTodayFillPrices, getFillPriceByOrderId, getOpenOrderIdToSymbol, saveConfigPartial, createAutoTradeEvent } from './lib/supabase.js';
import type { AccountType } from '../../shared/trade-types.js';
import { planVertical } from './lib/vertical-geometry.js';
import { isRegularSessionOpen, isMarketHoliday, getEtDateKey } from './lib/market-calendar.js';

// ── Constants ────────────────────────────────────────────

const IB_HOST = process.env.IB_HOST ?? '127.0.0.1';
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
const MAX_CONCURRENT_REQUESTS = 8;
const MKT_ORDER_TIMEOUT_MS = 30_000;
const OPT_ORDER_TIMEOUT_MS = 120_000;

// ── Interfaces (unchanged from original, re-exported) ────

export interface AccountPnL {
  dailyPnL: number | null;
  unrealizedPnL: number | null;
  realizedPnL: number | null;
}

export interface ContractSearchResult {
  conId: number;
  symbol: string;
  secType: string;
  primaryExch: string;
  currency: string;
  description: string;
}

export interface BracketOrderParams {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  tif?: 'DAY' | 'GTC';
  /** TIF for the TP/SL children; defaults to `tif`. GTC keeps the stop alive if the EOD sweep never runs. */
  childTif?: 'DAY' | 'GTC';
}

export interface BracketOrderResult {
  parentOrderId: number;
  takeProfitOrderId: number;
  stopLossOrderId: number;
  timedOut?: boolean; // true = IB did not ACK within timeout; treat as SUBMITTED pending reconciliation
}

export interface MarketOrderParams {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  /** Pre-allocate the IB order ID before calling placeMarketOrder, so callers can stamp
   *  ib_close_order_id on the paper_trade BEFORE placing the order. This prevents the
   *  DB trigger from creating ghost records when the fill arrives before recordTradeClose runs. */
  preAllocatedOrderId?: number;
  /** Use IB's Adaptive Algo instead of a plain MKT order.
   *  Recommended for sub-$1 stocks to avoid IB error 2161
   *  (regulatory price cap on plain market orders). */
  useAdaptiveAlgo?: boolean;
}

export interface MarketOrderResult {
  orderId: number;
  avgFillPrice: number;
  filledQty: number;
}

export interface PositionData {
  account: string;
  symbol: string;
  secType: string;
  position: number;
  avgCost: number;
  conId: number;
  /** Options only. */
  right?: 'P' | 'C';
  strike?: number;
  /** Options only, YYYYMMDD. */
  expiry?: string;
}

export interface OpenOrderData {
  orderId: number;
  symbol: string;
  action: string;
  orderType: string;
  totalQuantity: number;
  lmtPrice: number;
  auxPrice: number;
  status: string;
  parentId: number;
}

export interface OptionsOrderParams {
  symbol: string;
  right: 'P' | 'C';
  strike: number;
  expiry: string;
  contracts: number;
  limitPrice: number;
  account?: string;
  action?: 'BUY' | 'SELL';
  tradingClass?: string;
  /** When provided, IB routes by conId rather than symbol/strike/expiry — avoids
   *  code=200 rejections when the working expiry offset differs from the stored date. */
  conId?: number;
  /** Override TIF. Default: DAY for same-day (0DTE) expiry, GTC otherwise. */
  tif?: 'DAY' | 'GTC';
  /** Lets the caller stamp paper_trades.ib_close_order_id before the fill can arrive. */
  preAllocatedOrderId?: number;
  /** Override the fill-wait timeout (default OPT_ORDER_TIMEOUT_MS). */
  timeoutMs?: number;
}

export interface ResolveOptionOpts {
  /** Only try the requested expiry — no ±day settlement-offset retries. */
  exactExpiry?: boolean;
  /** Prefer this trading class when IB returns several (e.g. AMD vs adjusted 2AMD). */
  preferTradingClass?: string;
}

export interface OptionsOrderResult {
  orderId: number;
  avgFillPrice: number;
  filledQty: number;
  /** True when the order was placed but no fill/reject arrived before the timeout.
   *  The order is live in IB as a pending DAY order — callers must record it as
   *  SUBMITTED (not FILLED) and wait for the execDetails callback to update status. */
  timedOut?: boolean;
}

/**
 * A vertical spread, described by what we end up holding rather than by leg order.
 *
 * The previous shape took `sellStrike`/`buyStrike` plus an optional `action`, and
 * that cost real money (PLTR 175/130, Aug 20 2026). IB multiplies a BAG's parent
 * action into every leg: parent BUY executes the legs as written, parent SELL
 * reverses all of them. `action` was optional and defaulted to SELL, so the one
 * call site that omitted it had its legs silently flipped — a bull put credit
 * spread was submitted, and a bear put debit spread was filled.
 *
 * So direction is no longer carried by the parent action. The legs are built to
 * say exactly what we want, the parent is always BUY, and `netPrice` is signed
 * from our side of the trade. There is no second place for a sign to hide.
 */
export interface VerticalSpreadOrderParams {
  symbol: string;
  right: 'P' | 'C';
  /** The strike we are short while the spread is open. */
  shortStrike: number;
  /** The strike we are long while the spread is open. */
  longStrike: number;
  expiry: string;
  contracts: number;
  /**
   * `open` sells the short strike and buys the long strike.
   * `close` does the reverse, unwinding exactly that position.
   */
  intent: 'open' | 'close';
  /**
   * Net price for the whole combo, signed from our perspective:
   * positive = we pay a debit, negative = we receive a credit.
   *
   * Passed to IB unaltered. IB's convention for a BUY combo is that lmtPrice is
   * what the buyer pays, so a negative value means the buyer is paid — which is
   * precisely a credit. Keeping the parent action fixed at BUY is what makes
   * that convention unambiguous.
   */
  netPrice: number;
  account?: string;
}

export interface VerticalSpreadOrderResult {
  orderId: number;
}

interface PendingOrder {
  resolve: (result: { orderId: number; avgFillPrice: number; filledQty: number }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  symbol: string;
}

// ── IBConnection Class ───────────────────────────────────

export class IBConnection {
  readonly label: AccountType;
  readonly port: number;
  readonly clientId: number;

  private ib: IBApi | null = null;
  private _connected = false;
  private _readyForOrdersAt = 0; // epoch ms — orders blocked until this time after each connect
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _accounts: string[] = [];
  private _nextOrderId = 0;
  private _orderIdFloor = 0;
  private connectionListeners: Array<(state: boolean) => void> = [];

  private _pnlReqId = 0;
  private _pnlSubscribed = false;
  private _dailyPnL: number | null = null;
  private _unrealizedPnL: number | null = null;
  private _realizedPnL: number | null = null;
  private _pnlEtDate: string | null = null;

  private _orderFillPrices = new Map<number, number>();
  private _pendingReqCallbacks = new Map<number, (code: number, msg: string) => void>();
  private _pendingOrderCallbacks = new Map<number, PendingOrder>();
  /** Persists orderId → ticker even after the order callback resolves — used as
   *  fallback in execDetails when IB sends contract.symbol = '' */
  private _orderIdToSymbol = new Map<number, string>();
  private _positionsInFlight: Promise<PositionData[]> | null = null;
  private _openOrdersInFlight: Promise<OpenOrderData[]> | null = null;
  /** Last seen contract + order per open orderId — needed to modify an order in place. */
  private _rawOpenOrders = new Map<number, { contract: Contract; order: Order }>();

  private _activeRequests = 0;
  private _requestQueue: Array<() => void> = [];

  private _consecutiveCode200 = 0;
  private static readonly CODE_200_RECONNECT_THRESHOLD = 8;

  private get tag(): string { return `[IB:${this.label}]`; }

  constructor(label: AccountType, port: number, clientId: number) {
    this.label = label;
    this.port = port;
    this.clientId = clientId;
  }

  // ── Semaphore ────────────────────────────────────────

  async acquireRequestSlot(): Promise<void> {
    if (this._activeRequests < MAX_CONCURRENT_REQUESTS) {
      this._activeRequests++;
      return;
    }
    return new Promise<void>(resolve => {
      this._requestQueue.push(() => { this._activeRequests++; resolve(); });
    });
  }

  releaseRequestSlot(): void {
    this._activeRequests--;
    const next = this._requestQueue.shift();
    if (next) next();
  }

  registerReqErrorCallback(reqId: number, cb: (code: number, msg: string) => void): void {
    this._pendingReqCallbacks.set(reqId, cb);
  }

  unregisterReqErrorCallback(reqId: number): void {
    this._pendingReqCallbacks.delete(reqId);
  }

  // ── Public API ───────────────────────────────────────

  isConnected(): boolean { return this._connected; }
  isReadyForOrders(): boolean { return this._connected && Date.now() >= this._readyForOrdersAt; }
  getAccounts(): string[] { return this._accounts; }
  getDefaultAccount(): string | null { return this._accounts[0] ?? null; }
  getIBApi(): IBApi | null { return this.ib; }

  getNextOrderId(): number {
    if (this._nextOrderId <= this._orderIdFloor) this._nextOrderId = this._orderIdFloor + 1;
    return this._nextOrderId++;
  }

  /**
   * IB's nextValidId after a reconnect can fall below ids we already used (Dec 8: #301602 was
   * issued twice), and fills/rows are matched by order id. Floor the counter at the highest
   * order id recorded in ib_fills / paper_trades.
   */
  private async _loadOrderIdFloor(): Promise<void> {
    try {
      const { getSupabase } = await import('./lib/supabase.js');
      const sb = getSupabase();
      const [{ data: fill }, { data: rows }] = await Promise.all([
        sb.from('ib_fills').select('order_id').order('order_id', { ascending: false }).limit(1).maybeSingle(),
        sb.from('paper_trades').select('ib_order_id, ib_close_order_id, ib_tp_order_id, ib_sl_order_id')
          .order('created_at', { ascending: false }).limit(500),
      ]);
      const ids = [Number((fill as { order_id?: number } | null)?.order_id ?? 0)];
      for (const r of (rows ?? []) as Record<string, string | null>[]) {
        for (const v of Object.values(r)) if (v && /^\d+$/.test(v)) ids.push(Number(v));
      }
      const floor = Math.max(...ids);
      if (floor > this._orderIdFloor) {
        this._orderIdFloor = floor;
        if (this._nextOrderId <= floor) {
          console.warn(`${this.tag} IB next order id ${this._nextOrderId} is at/below highest recorded id ${floor} — starting from ${floor + 1}`);
        }
      }
    } catch (err) {
      console.error(`${this.tag} Could not load order id floor: ${err instanceof Error ? err.message : err}`);
    }
  }

  onConnectionChange(fn: (state: boolean) => void): () => void {
    this.connectionListeners.push(fn);
    return () => {
      this.connectionListeners = this.connectionListeners.filter(l => l !== fn);
    };
  }

  getDailyPnL(): AccountPnL {
    // A value last pushed on a prior ET day is that day's P&L, not today's.
    if (this._pnlEtDate !== getEtDateKey()) return { dailyPnL: null, unrealizedPnL: null, realizedPnL: null };
    return { dailyPnL: this._dailyPnL, unrealizedPnL: this._unrealizedPnL, realizedPnL: this._realizedPnL };
  }

  private _clearPnl(): void {
    this._pnlSubscribed = false;
    this._dailyPnL = null;
    this._unrealizedPnL = null;
    this._realizedPnL = null;
    this._pnlEtDate = null;
  }

  getOrderFillPrice(orderId: number): number | undefined {
    return this._orderFillPrices.get(orderId);
  }

  async getOrderFillPriceWithFallback(orderId: number): Promise<number | undefined> {
    const cached = this._orderFillPrices.get(orderId);
    if (cached !== undefined) return cached;
    const dbPrice = await getFillPriceByOrderId(orderId, this.label);
    if (dbPrice !== undefined) {
      this._orderFillPrices.set(orderId, dbPrice);
    }
    return dbPrice;
  }

  private _subscribeToPnlIfReady(): void {
    if (this._pnlSubscribed) return;
    if (this._accounts.length === 0 || this._nextOrderId === 0 || !this.ib) return;

    // Cancel any stale subscription from a prior connect cycle
    if (this._pnlReqId) {
      try { this.ib.cancelPnL(this._pnlReqId); } catch { /* ignore */ }
    }

    this._pnlReqId = this.getNextOrderId();
    this._dailyPnL = null;
    this._unrealizedPnL = null;
    this._realizedPnL = null;
    try {
      this.ib.reqPnL(this._pnlReqId, this._accounts[0], '');
      this._pnlSubscribed = true;
      console.log(`${this.tag} Subscribed to account PnL (reqId=${this._pnlReqId}, account=${this._accounts[0]})`);
    } catch (pnlErr) {
      console.warn(`${this.tag} reqPnL failed:`, pnlErr instanceof Error ? pnlErr.message : pnlErr);
    }

    // Reconcile any SUBMITTED paper_trades that were cancelled while we were offline.
    // Give IB 15s to finish delivering all open orders after a fresh connection —
    // the 2s window was too short and caused false cancellations of legitimately open orders.
    setTimeout(() => this._reconcileSubmittedOrders(), 15000);
  }

  private _reconcileSubmittedOrders(): void {
    if (!this.ib) return;
    const emitter = this.ib as unknown as { on: Function; off: Function };

    const openIbOrderIds = new Set<number>();
    const orderHandler = (orderId: number) => { openIbOrderIds.add(orderId); };
    const endHandler = () => {
      emitter.off(EventName.openOrder, orderHandler);
      emitter.off(EventName.openOrderEnd, endHandler);

      import('./lib/supabase.js').then(async ({ getSupabase }) => {
        // Only reconcile orders submitted more than 10 minutes ago — very recent orders
        // may not yet be visible in reqAllOpenOrders on a fresh connection.
        const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const sb = getSupabase();

        const { data, error } = await sb
          .from('paper_trades')
          .select('id, ticker, ib_order_id')
          .eq('status', 'SUBMITTED')
          .not('ib_order_id', 'is', null)
          .lt('opened_at', tenMinutesAgo);

        if (error || !data?.length) return;

        const missingFromIb = data.filter(t => !openIbOrderIds.has(Number(t.ib_order_id)));
        if (!missingFromIb.length) {
          console.log(`${this.tag} Reconcile: all SUBMITTED orders still open in IB`);
          return;
        }

        // Before cancelling, check ib_fills — a filled order is no longer "open"
        // in IB's open-orders list, so we must not treat it as cancelled.
        const missingOrderIds = missingFromIb.map(t => Number(t.ib_order_id));
        const { data: fills } = await sb
          .from('ib_fills')
          .select('order_id')
          .in('order_id', missingOrderIds);

        const filledOrderIds = new Set((fills ?? []).map(f => Number(f.order_id)));

        const toActivate = missingFromIb.filter(t => filledOrderIds.has(Number(t.ib_order_id)));
        const toCancel   = missingFromIb.filter(t => !filledOrderIds.has(Number(t.ib_order_id)));

        if (toActivate.length) {
          console.log(`${this.tag} Reconcile: ${toActivate.length} order(s) already filled in IB — marking FILLED: ${toActivate.map(t => `${t.ticker}#${t.ib_order_id}`).join(', ')}`);
          await sb
            .from('paper_trades')
            .update({ status: 'FILLED' })
            .in('ib_order_id', toActivate.map(t => t.ib_order_id!))
            .eq('status', 'SUBMITTED');
        }

        if (toCancel.length) {
          console.log(`${this.tag} Reconcile: cancelling ${toCancel.length} order(s) missing from IB (no fill): ${toCancel.map(t => `${t.ticker}#${t.ib_order_id}`).join(', ')}`);
          await sb
            .from('paper_trades')
            .update({ status: 'CANCELLED', close_reason: 'IB order cancelled (reconciled at startup)' })
            .in('ib_order_id', toCancel.map(t => t.ib_order_id!))
            .eq('status', 'SUBMITTED');
        }
      }).catch(() => {});
    };

    emitter.on(EventName.openOrder, orderHandler);
    emitter.on(EventName.openOrderEnd, endHandler);
    try {
      this.ib.reqAllOpenOrders();
      console.log(`${this.tag} Reconcile: checking SUBMITTED orders vs IB open orders...`);
    } catch {
      emitter.off(EventName.openOrder, orderHandler);
      emitter.off(EventName.openOrderEnd, endHandler);
    }
  }

  // ── Connect ──────────────────────────────────────────

  connect(): void {
    if (this.ib) {
      try { this.ib.disconnect(); } catch { /* ignore */ }
    }

    this.ib = new IBApi({ host: IB_HOST, port: this.port, clientId: this.clientId });
    const ib = this.ib;

    ib.on(EventName.connected, () => {
      console.log(`${this.tag} Connected to IB Gateway at ${IB_HOST}:${this.port}`);
      this._connected = true;
      // Hold off new order placement for 60s after each connect — IB paper accounts
      // show "connected" before they're fully ready to ack bracket orders.
      this._readyForOrdersAt = Date.now() + 60_000;
      this.reconnectAttempts = 0;
      // A reqPnL subscription dies with the old socket; without this the reconnect skipped
      // reqPnL and kept serving the previous day's numbers (Dec 18: IB "−$1,956" = Dec 17).
      this._clearPnl();
      ib.reqManagedAccts();
      ib.reqIds();
      // Switch to delayed market data (type 3) BEFORE notifying the scheduler so
      // options greeks reqMktData calls succeed on paper accounts without live
      // data subscriptions. Delayed data includes Greeks and bid/ask; type 3
      // falls back to frozen prices when the market is closed.
      (ib as unknown as { reqMarketDataType: (type: number) => void }).reqMarketDataType(3);
      console.log(`${this.tag} Market data type set to delayed (type 3)`);
      this.connectionListeners.forEach(fn => fn(true));

      // Replay today's executions 10s after connect to recover any ExecDetails/commissions
      // that were missed during downtime (e.g. bracket TP/SL fills during the EOD
      // cancel-then-replace race: EOD sweep cancels TP bracket, but fill arrives before IB
      // processes the cancel. ExecDetails fires but auto-trader may not receive it if the
      // order was already removed from its internal map. commissionReport arrives with
      // realizedPnl but updateIbFillCommission finds no ib_fills row to update → P&L lost.
      //
      // reqExecutions replays both execDetails AND commissionReport for today's fills.
      // The global handlers in this file pick them up: insertIbFill (idempotent INSERT,
      // duplicates suppressed) and updateIbFillCommission (UPDATE with realized_pnl).
      // Postgres trigger then fires and updates paper_trades.ib_pnl automatically.
      setTimeout(() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (ib as any).reqExecutions(7999, {});
          console.log(`${this.tag} reqExecutions(7999): replaying today's fills to hydrate ib_fills`);
        } catch (replayErr) {
          console.warn(`${this.tag} reqExecutions replay failed:`, replayErr instanceof Error ? replayErr.message : replayErr);
        }
      }, 10_000);
    });

    ib.on(EventName.disconnected, () => {
      console.log(`${this.tag} Disconnected from IB Gateway`);
      this._connected = false;
      this._clearPnl();
      this.connectionListeners.forEach(fn => fn(false));

      if (this.label === 'live') {
        console.log(`${this.tag} Live connection lost — auto-engaging kill switch`);
        saveConfigPartial({ liveKillSwitch: true }).catch(err => {
          console.error(`${this.tag} Failed to auto-engage kill switch: ${err}`);
        });
        createAutoTradeEvent({
          ticker: 'SYSTEM',
          event_type: 'error',
          action: 'failed',
          source: 'system',
          message: `[IB:live] Connection lost — kill switch auto-engaged`,
        }, 'live').catch(() => {});
      }

      this.scheduleReconnect();
    });

    ib.on(EventName.error, (err: Error, code?: number, reqId?: number) => {
      const infoOnly = code && [2104, 2106, 2108, 2158].includes(code);
      if (infoOnly) {
        console.log(`${this.tag} Info (${code}): ${err.message}`);
        return;
      }

      // 10167/10090: "displaying delayed / partial market data" — a notice, not a failure;
      // the paper account sends it with every option quote and the ticks still follow.
      if (code === 10167 || code === 10090) return;

      if (reqId != null && code != null && this._pendingReqCallbacks.has(reqId)) {
        const cb = this._pendingReqCallbacks.get(reqId)!;
        this._pendingReqCallbacks.delete(reqId);
        cb(code, err.message);
        return;
      }

      if (reqId != null && this._pendingOrderCallbacks.has(reqId)) {
        const pending = this._pendingOrderCallbacks.get(reqId)!;

        // Code 399 = "order repriced to avoid crossing a resting order" — advisory WARNING.
        // Code 2161 = IB regulatory price cap — IB converts MKT to a capped limit order but
        //   the order stays ALIVE and fills when the market cooperates. Rejecting here causes
        //   placeMarketOrder to throw before createPaperTrade runs, so the IB fill arrives but
        //   no paper_trade record is ever created (confirmed: XOS on 2026-06-03, 869 shares).
        // Solution for both: swallow the advisory, keep the callback alive, let fill resolve it.
        if (code === 399 || code === 2161) {
          console.warn(`${this.tag} Order ${reqId} (${pending.symbol}) advisory code=${code}: ${err.message} — order still live, waiting for fill`);
          return;
        }

        clearTimeout(pending.timer);
        this._pendingOrderCallbacks.delete(reqId);
        const msg = `IB order ${reqId} (${pending.symbol}) rejected: code=${code} ${err.message}`;
        console.error(`${this.tag} ${msg}`);
        pending.reject(new Error(msg));

        if (code === 200) {
          this._consecutiveCode200++;
          if (this._consecutiveCode200 >= IBConnection.CODE_200_RECONNECT_THRESHOLD) {
            console.error(`${this.tag} ⚠️ ${this._consecutiveCode200} consecutive code-200 rejections — gateway session likely degraded, forcing reconnect`);
            this._consecutiveCode200 = 0;
            this._connected = false;
            this.connectionListeners.forEach(fn => fn(false));
            try { this.ib?.disconnect(); } catch { /* ignore */ }
            this.scheduleReconnect();
          }
        } else {
          this._consecutiveCode200 = 0;
        }
        return;
      }

      console.error(`${this.tag} Error (code=${code}, reqId=${reqId}): ${err.message}`);

      if (code === 1100) {
        this._connected = false;
        this.connectionListeners.forEach(fn => fn(false));
      }
    });

    ib.on(EventName.managedAccounts, (accountsList: string) => {
      this._accounts = accountsList.split(',').map(a => a.trim()).filter(Boolean);
      console.log(`${this.tag} Managed accounts: ${this._accounts.join(', ')}`);
      this._subscribeToPnlIfReady();
    });

    ib.on(EventName.nextValidId, (orderId: number) => {
      // IB broadcasts nextValidId proactively (not just on reqIds()). Only accept
      // the new value when it's strictly higher than our current counter — otherwise
      // IB's stale broadcast would reset our counter backwards and cause duplicate
      // order-ID rejections on the next placeOrder call.
      if (orderId > this._nextOrderId) {
        this._nextOrderId = orderId;
        console.log(`${this.tag} Next valid order ID: ${this._nextOrderId}`);
      } else {
        console.log(`${this.tag} nextValidId broadcast ${orderId} ignored (current counter already at ${this._nextOrderId})`);
      }
      void this._loadOrderIdFloor();
      this._subscribeToPnlIfReady();
    });

    ib.on(EventName.pnl, (reqId: number, dailyPnL: number, unrealizedPnL?: number, realizedPnL?: number) => {
      if (reqId !== this._pnlReqId) return;
      this._dailyPnL = dailyPnL;
      this._unrealizedPnL = unrealizedPnL ?? null;
      this._realizedPnL = realizedPnL ?? null;
      this._pnlEtDate = getEtDateKey();
    });

    ib.on(EventName.orderStatus, (
      orderId: number, status: string, filled: number,
      _remaining: number, avgFillPrice: number,
    ) => {
      if (status === 'Filled' && avgFillPrice > 0) {
        this._orderFillPrices.set(orderId, avgFillPrice);
        this._consecutiveCode200 = 0;
        console.log(`${this.tag} Order ${orderId} filled @ $${avgFillPrice.toFixed(4)}`);

        if (this._pendingOrderCallbacks.has(orderId)) {
          const pending = this._pendingOrderCallbacks.get(orderId)!;
          clearTimeout(pending.timer);
          this._pendingOrderCallbacks.delete(orderId);
          pending.resolve({ orderId, avgFillPrice, filledQty: filled });
        }

        insertIbFill({
          order_id: orderId,
          ticker: '',
          side: '',
          quantity: filled,
          fill_price: avgFillPrice,
          filled_at: new Date().toISOString(),
        }, this.label).catch(fillErr => console.warn(`${this.tag} Failed to persist orderStatus fill: ${fillErr instanceof Error ? fillErr.message : fillErr}`));
      }

      if (status === 'Cancelled' || status === 'Inactive') {
        if (this._pendingOrderCallbacks.has(orderId)) {
          const pending = this._pendingOrderCallbacks.get(orderId)!;
          clearTimeout(pending.timer);
          this._pendingOrderCallbacks.delete(orderId);
          console.error(`${this.tag} Order ${orderId} (${pending.symbol}) ${status}`);
          pending.reject(new Error(`IB order ${orderId} (${pending.symbol}) ${status}`));
        } else if (status === 'Cancelled') {
          // Only hard-cancel in DB for true Cancelled status — never for Inactive,
          // which is a normal transient state for GTC orders outside market hours.
          console.log(`${this.tag} Order ${orderId} Cancelled by IB/user — syncing to DB`);
          import('./lib/supabase.js').then(({ getSupabase }) => {
            getSupabase()
              .from('paper_trades')
              .update({ status: 'CANCELLED', close_reason: 'IB order cancelled' })
              .eq('ib_order_id', String(orderId))
              .eq('status', 'SUBMITTED')
              .then(({ error }) => {
                if (error) console.warn(`${this.tag} Failed to sync cancellation for order ${orderId}: ${error.message}`);
                else console.log(`${this.tag} Order ${orderId} marked CANCELLED in DB`);
              });
          }).catch(() => {});
        }
      }
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ib as any).on(EventName.execDetails, (_reqId: number, contract: any, execution: any) => {
      const orderId = execution?.orderId ?? execution?.order?.orderId;
      const price = execution?.price ?? execution?.avgPrice;
      const qty = execution?.shares ?? execution?.cumQty ?? 0;
      const execId = execution?.execId ?? null;
      const side = execution?.side ?? '';
      // IB sometimes sends contract.symbol = '' for bracket TP/SL fills.
      // Fall back to our persistent orderIdToSymbol map registered at order placement.
      const ticker = (contract?.symbol || this._orderIdToSymbol.get(orderId) || '');

      if (orderId && price > 0) {
        this._orderFillPrices.set(orderId, price);
        console.log(`${this.tag} ExecDetails: order ${orderId} ${side} ${qty}x ${ticker || '?'} @ $${price.toFixed(4)} (execId=${execId})`);
        insertIbFill({
          order_id: orderId,
          exec_id: execId,
          ticker,
          side,
          quantity: qty,
          fill_price: price,
          filled_at: new Date().toISOString(),
        }, this.label).catch(fillErr => console.warn(`${this.tag} Failed to persist execDetails fill: ${fillErr instanceof Error ? fillErr.message : fillErr}`));
      }
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ib as any).on(EventName.commissionReport, (report: any) => {
      const execId = report?.execId;
      const commission = report?.commission;
      const realizedPnl: number | undefined = report?.realizedPNL ?? report?.realizedPnl;
      if (execId && commission != null && commission < 1e6) {
        const rpnlStr = realizedPnl != null && isFinite(realizedPnl) && Math.abs(realizedPnl) < 1e6
          ? ` realizedPnl=$${realizedPnl.toFixed(2)}` : '';
        console.log(`${this.tag} Commission: execId=${execId} commission=$${commission.toFixed(4)}${rpnlStr}`);
        updateIbFillCommission(execId, commission, realizedPnl != null && isFinite(realizedPnl) && Math.abs(realizedPnl) < 1e6 ? realizedPnl : null, this.label)
          .catch(commErr => console.warn(`${this.tag} Failed to update commission: ${commErr instanceof Error ? commErr.message : commErr}`));
      }
    });

    this.hydrateOrderFillPrices().catch(() => {});
    this.hydrateOrderIdToSymbol().catch(() => {});

    console.log(`${this.tag} Connecting to ${IB_HOST}:${this.port} (clientId=${this.clientId})...`);
    ib.connect();
  }

  // ── Reconnect ────────────────────────────────────────

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
      RECONNECT_MAX_MS
    );
    this.reconnectAttempts++;

    console.log(`${this.tag} Reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempts})...`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  // ── Fill Price Hydration ─────────────────────────────

  private async hydrateOrderFillPrices(): Promise<void> {
    try {
      const fills = await getTodayFillPrices(this.label);
      let count = 0;
      for (const [orderId, price] of fills) {
        if (!this._orderFillPrices.has(orderId)) {
          this._orderFillPrices.set(orderId, price);
          count++;
        }
      }
      if (count > 0) {
        console.log(`${this.tag} Hydrated ${count} fill prices from DB`);
      }
    } catch (err) {
      console.warn(`${this.tag} Failed to hydrate fill prices from DB:`, err instanceof Error ? err.message : err);
    }
  }

  private async hydrateOrderIdToSymbol(): Promise<void> {
    try {
      const map = await getOpenOrderIdToSymbol(this.label);
      let count = 0;
      for (const [orderId, ticker] of map) {
        if (!this._orderIdToSymbol.has(orderId)) {
          this._orderIdToSymbol.set(orderId, ticker);
          count++;
        }
      }
      if (count > 0) {
        console.log(`${this.tag} Hydrated ${count} orderId→symbol mappings from DB`);
      }
    } catch (err) {
      console.warn(`${this.tag} Failed to hydrate orderId→symbol:`, err instanceof Error ? err.message : err);
    }
  }

  // ── Contract Helper ──────────────────────────────────

  // Tickers that IB's SMART router fails to disambiguate without an explicit primary exchange.
  // Add a ticker here if you see error code 200 "No security definition found" for a US stock.
  private static readonly PRIMARY_EXCH_OVERRIDES: Record<string, string> = {
    ASTS: 'NASDAQ',
  };

  createStockContract(symbol: string): Contract {
    const upper = symbol.toUpperCase();
    const primaryExch = IBConnection.PRIMARY_EXCH_OVERRIDES[upper];
    return {
      symbol: upper,
      secType: SecType.STK,
      exchange: 'SMART',
      currency: 'USD',
      ...(primaryExch ? { primaryExch } : {}),
    };
  }

  // ── Contract Search ──────────────────────────────────

  async searchContract(symbol: string): Promise<ContractSearchResult | null> {
    if (!this.ib || !this._connected) {
      throw new Error(`${this.tag} Not connected to IB Gateway`);
    }

    await this.acquireRequestSlot();
    try {
      return await new Promise<ContractSearchResult | null>((resolve) => {
        const reqId = this.getNextOrderId();
        const contract: Contract = {
          symbol: symbol.toUpperCase(),
          secType: SecType.STK,
          currency: 'USD',
        };
        let resolved = false;

        const cleanup = () => { this.unregisterReqErrorCallback(reqId); };

        const timeout = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve(null);
          }
        }, 10_000);

        this.registerReqErrorCallback(reqId, (_code: number, _msg: string) => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timeout);
          resolve(null);
        });

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const emitter = this.ib as any;

        emitter.on(EventName.contractDetails, (rId: number, details: { contract: { conId?: number; symbol?: string; secType?: string; primaryExch?: string; currency?: string }; longName?: string }) => {
          if (rId !== reqId || resolved) return;
          resolved = true;
          clearTimeout(timeout);
          cleanup();
          resolve({
            conId: details.contract.conId ?? 0,
            symbol: details.contract.symbol ?? symbol,
            secType: details.contract.secType ?? 'STK',
            primaryExch: details.contract.primaryExch ?? '',
            currency: details.contract.currency ?? 'USD',
            description: details.longName ?? '',
          });
        });

        emitter.on(EventName.contractDetailsEnd, (rId: number) => {
          if (rId !== reqId || resolved) return;
          resolved = true;
          clearTimeout(timeout);
          cleanup();
          resolve(null);
        });

        this.ib!.reqContractDetails(reqId, contract);
      });
    } finally {
      this.releaseRequestSlot();
    }
  }

  // ── Contract Resolution ──────────────────────────────
  // For tickers in PRIMARY_EXCH_OVERRIDES, pre-resolve the conId via searchContract.
  // A conId-based contract bypasses all symbol/exchange ambiguity in IB SMART routing.
  // Falls back to the symbol-based contract if searchContract returns null.

  private async resolveContractForOrder(symbol: string): Promise<Contract> {
    const upper = symbol.toUpperCase();
    if (IBConnection.PRIMARY_EXCH_OVERRIDES[upper]) {
      try {
        const resolved = await this.searchContract(upper);
        if (resolved?.conId) {
          console.log(`${this.tag} Resolved ${upper} conId=${resolved.conId} (${resolved.primaryExch}) — using conId contract`);
          return { conId: resolved.conId, exchange: 'SMART', currency: 'USD' };
        }
        console.warn(`${this.tag} searchContract returned null for ${upper} — falling back to symbol contract`);
      } catch (err) {
        console.warn(`${this.tag} searchContract failed for ${upper}: ${err instanceof Error ? err.message : err} — falling back to symbol contract`);
      }
    }
    return this.createStockContract(upper);
  }

  // ── Place Bracket Order ──────────────────────────────

  async placeBracketOrder(params: BracketOrderParams): Promise<BracketOrderResult> {
    if (!this.ib || !this._connected) {
      throw new Error(`${this.tag} Not connected to IB Gateway`);
    }
    if (!this.isReadyForOrders()) {
      const waitSec = Math.ceil((this._readyForOrdersAt - Date.now()) / 1000);
      throw new Error(`${this.tag} IB connection warming up — orders blocked for ${waitSec}s more after reconnect`);
    }

    const { symbol, side, quantity, entryPrice, stopLoss, takeProfit, tif = 'GTC', childTif = tif } = params;

    if (tif === 'DAY') {
      const etNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const etDay = etNow.getDay();
      const etMins = etNow.getHours() * 60 + etNow.getMinutes();
      const marketOpen = 9 * 60 + 30;
      if (etDay !== 0 && etDay !== 6 && etMins < marketOpen) {
        const etStr = `${String(etNow.getHours()).padStart(2, '0')}:${String(etNow.getMinutes()).padStart(2, '0')} ET`;
        console.error(`${this.tag} DAY bracket order for ${symbol} rejected — market not open yet (${etStr})`);
        throw new Error(`DAY order rejected: market not open (${etStr}) — order would be invalid before 9:30 AM ET`);
      }
    }

    const contract = await this.resolveContractForOrder(symbol);
    return new Promise((resolve, reject) => {
      const parentId = this.getNextOrderId();
      const tpId = this.getNextOrderId();
      const slId = this.getNextOrderId();
      const closeSide = side === 'BUY' ? OrderAction.SELL : OrderAction.BUY;
      const ibTif = tif === 'DAY' ? TimeInForce.DAY : TimeInForce.GTC;
      const ibChildTif = childTif === 'DAY' ? TimeInForce.DAY : TimeInForce.GTC;

      const parentOrder: Order = {
        action: side === 'BUY' ? OrderAction.BUY : OrderAction.SELL,
        orderType: OrderType.LMT,
        totalQuantity: quantity,
        lmtPrice: entryPrice,
        tif: ibTif,
        transmit: false,
      };

      const takeProfitOrder: Order = {
        action: closeSide,
        orderType: OrderType.LMT,
        totalQuantity: quantity,
        lmtPrice: takeProfit,
        parentId,
        tif: ibChildTif,
        transmit: false,
      };

      const stopLossOrder: Order = {
        action: closeSide,
        orderType: OrderType.STP,
        totalQuantity: quantity,
        auxPrice: stopLoss,
        parentId,
        tif: ibChildTif,
        transmit: true,
      };

      // Wait for IB to acknowledge the parent order (PreSubmitted or Submitted)
      // before resolving. We resolve with timedOut=true if IB doesn't respond in
      // time — the caller saves a SUBMITTED paper_trade so the reconciler can
      // verify/close it later. We never reject on timeout alone because IB paper
      // frequently accepts bracket orders but sends the ack >30s later, creating
      // orphaned IB positions with no corresponding DB record.
      // Track all three order IDs so execDetails can look up ticker by orderId
      // when IB sends contract.symbol = '' (happens ~5% of fills).
      this._orderIdToSymbol.set(parentId, symbol);
      this._orderIdToSymbol.set(tpId, symbol);
      this._orderIdToSymbol.set(slId, symbol);

      let ackResolved = false;
      const ACK_TIMEOUT_MS = 30_000;

      const ackTimer = setTimeout(() => {
        if (ackResolved) return;
        ackResolved = true;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (this.ib as any).off(EventName.orderStatus, onOrderStatus);
        console.warn(`${this.tag} Bracket order ${parentId} (${symbol}) not acknowledged within ${ACK_TIMEOUT_MS / 1000}s — saving as SUBMITTED for reconciler`);
        resolve({ parentOrderId: parentId, takeProfitOrderId: tpId, stopLossOrderId: slId, timedOut: true });
      }, ACK_TIMEOUT_MS);

      const onOrderStatus = (ordId: number, status: string) => {
        if (ordId !== parentId || ackResolved) return;
        if (status === 'PreSubmitted' || status === 'Submitted' || status === 'Filled') {
          ackResolved = true;
          clearTimeout(ackTimer);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (this.ib as any).off(EventName.orderStatus, onOrderStatus);
          console.log(`${this.tag} Bracket order acknowledged by IB: ${side} ${quantity}x ${symbol} entry=$${entryPrice} tp=$${takeProfit} sl=$${stopLoss} (status=${status})`);
          resolve({ parentOrderId: parentId, takeProfitOrderId: tpId, stopLossOrderId: slId });
        } else if (status === 'Cancelled' || status === 'Inactive') {
          ackResolved = true;
          clearTimeout(ackTimer);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (this.ib as any).off(EventName.orderStatus, onOrderStatus);
          reject(new Error(`Bracket order ${parentId} (${symbol}) rejected by IB — status: ${status}`));
        }
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this.ib as any).on(EventName.orderStatus, onOrderStatus);

      try {
        this.ib!.placeOrder(parentId, contract, parentOrder);
        this.ib!.placeOrder(tpId, contract, takeProfitOrder);
        this.ib!.placeOrder(slId, contract, stopLossOrder);
        console.log(`${this.tag} Bracket order dispatched: ${side} ${quantity}x ${symbol} entry=$${entryPrice} tp=$${takeProfit} sl=$${stopLoss} (parentId=${parentId}) — awaiting IB ack...`);
        // Force IB to emit orderStatus for all submitted orders — paper account
        // sometimes doesn't proactively push status back in degraded sessions.
        setTimeout(() => { if (!ackResolved) this.requestOpenOrders().catch(() => {}); }, 2000);
      } catch (err) {
        ackResolved = true;
        clearTimeout(ackTimer);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (this.ib as any).off(EventName.orderStatus, onOrderStatus);
        reject(err);
      }
    });
  }

  // ── Place Market Order ───────────────────────────────

  async placeMarketOrder(params: MarketOrderParams): Promise<MarketOrderResult> {
    if (!this.ib || !this._connected) {
      throw new Error(`${this.tag} Not connected to IB Gateway`);
    }

    const { symbol, side, quantity, useAdaptiveAlgo, preAllocatedOrderId } = params;
    if (!isRegularSessionOpen() || isMarketHoliday()) {
      throw new Error(`${this.tag} Market order ${side} ${quantity}x ${symbol} refused — outside regular trading hours`);
    }
    const contract = await this.resolveContractForOrder(symbol);

    return new Promise((resolve, reject) => {
      const orderId = preAllocatedOrderId ?? this.getNextOrderId();

      const order: Order = {
        action: side === 'BUY' ? OrderAction.BUY : OrderAction.SELL,
        orderType: OrderType.MKT,
        totalQuantity: quantity,
        tif: TimeInForce.DAY,
        transmit: true,
        // IB Adaptive Algo: avoids error 2161 (regulatory price cap) on sub-$1 stocks.
        // Set algoStrategy="Adaptive" + adaptivePriority="Urgent" so it fills quickly
        // while still routing through IB's algo infrastructure (bypassing the plain
        // MKT order price cap). Confirmed via IB TWS API docs: ibalgos.html
        ...(useAdaptiveAlgo ? {
          algoStrategy: 'Adaptive',
          algoParams: [{ tag: 'adaptivePriority', value: 'Urgent' }],
        } : {}),
      };

      const timer = setTimeout(() => {
        this._pendingOrderCallbacks.delete(orderId);
        const msg = `IB order ${orderId} (${symbol} ${side} ${quantity}) timed out after ${MKT_ORDER_TIMEOUT_MS / 1000}s — no fill/error received`;
        console.error(`${this.tag} ${msg}`);
        reject(new Error(msg));
      }, MKT_ORDER_TIMEOUT_MS);

      this._pendingOrderCallbacks.set(orderId, { resolve, reject, timer, symbol });
      this._orderIdToSymbol.set(orderId, symbol);

      try {
        this.ib!.placeOrder(orderId, contract, order);
        console.log(`${this.tag} Market order dispatched: ${side} ${quantity}x ${symbol} (orderId=${orderId}) — awaiting fill...`);
      } catch (err) {
        clearTimeout(timer);
        this._pendingOrderCallbacks.delete(orderId);
        reject(err);
      }
    });
  }

  // ── Cancel Order ─────────────────────────────────────

  cancelOrder(orderId: number): void {
    if (!this.ib || !this._connected) {
      throw new Error(`${this.tag} Not connected to IB Gateway`);
    }
    this.ib.cancelOrder(orderId);
  }

  // ── Positions ────────────────────────────────────────

  /**
   * IB answers reqPositions / reqAllOpenOrders on one shared event stream: two overlapping
   * requests interleave, and the first End event hands the later caller a partial list
   * (positions "missing" → rows closed at a quote with no fill). Overlapping callers share
   * one request, and a timeout rejects instead of resolving whatever arrived.
   */
  requestPositions(): Promise<PositionData[]> {
    if (!this._positionsInFlight) {
      this._positionsInFlight = this._fetchPositions().finally(() => { this._positionsInFlight = null; });
    }
    return this._positionsInFlight.then(ps => ps.map(p => ({ ...p })));
  }

  private _fetchPositions(): Promise<PositionData[]> {
    return new Promise((resolve, reject) => {
      if (!this.ib || !this._connected) {
        return reject(new Error(`${this.tag} Not connected to IB Gateway`));
      }

      const positions: PositionData[] = [];
      let resolved = false;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const emitter = this.ib as any;

      const timeout = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        emitter.off(EventName.position, posHandler);
        emitter.off(EventName.positionEnd, endHandler);
        reject(new Error(`${this.tag} reqPositions timed out after 10s (${positions.length} received, no positionEnd) — snapshot incomplete`));
      }, 10_000);

      const posHandler = (account: string, contract: Contract, pos: number, avgCost: number) => {
        if (resolved) return;
        positions.push({
          account,
          symbol: contract.symbol ?? '',
          secType: contract.secType ?? '',
          position: pos,
          avgCost,
          conId: contract.conId ?? 0,
          ...(contract.secType === 'OPT' ? {
            right: String(contract.right ?? '').startsWith('P') ? 'P' as const : 'C' as const,
            strike: contract.strike,
            expiry: contract.lastTradeDateOrContractMonth,
          } : {}),
        });
      };

      const endHandler = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        emitter.off(EventName.position, posHandler);
        emitter.off(EventName.positionEnd, endHandler);
        resolve(positions);
      };

      emitter.on(EventName.position, posHandler);
      emitter.on(EventName.positionEnd, endHandler);
      this.ib.reqPositions();
    });
  }

  // ── Open Orders ──────────────────────────────────────

  requestOpenOrders(): Promise<OpenOrderData[]> {
    if (!this._openOrdersInFlight) {
      this._openOrdersInFlight = this._fetchOpenOrders().finally(() => { this._openOrdersInFlight = null; });
    }
    return this._openOrdersInFlight.then(os => os.map(o => ({ ...o })));
  }

  private _fetchOpenOrders(): Promise<OpenOrderData[]> {
    return new Promise((resolve, reject) => {
      if (!this.ib || !this._connected) {
        return reject(new Error(`${this.tag} Not connected to IB Gateway`));
      }

      const orders: OpenOrderData[] = [];
      const raw = new Map<number, { contract: Contract; order: Order }>();
      let resolved = false;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const emitter = this.ib as any;

      const timeout = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        emitter.off(EventName.openOrder, orderHandler);
        emitter.off(EventName.openOrderEnd, endHandler);
        reject(new Error(`${this.tag} reqAllOpenOrders timed out after 10s (${orders.length} received, no openOrderEnd) — snapshot incomplete`));
      }, 10_000);

      const orderHandler = (orderId: number, contract: Contract, order: Order, orderState: { status?: string }) => {
        if (resolved) return;
        if (orders.some(o => o.orderId === orderId)) return;
        raw.set(orderId, { contract, order });
        orders.push({
          orderId,
          symbol: contract.symbol ?? '',
          action: String(order.action ?? ''),
          orderType: String(order.orderType ?? ''),
          totalQuantity: Number(order.totalQuantity ?? 0),
          lmtPrice: Number(order.lmtPrice ?? 0),
          auxPrice: Number(order.auxPrice ?? 0),
          status: orderState.status ?? '',
          parentId: Number(order.parentId ?? 0),
        });
      };

      const endHandler = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        emitter.off(EventName.openOrder, orderHandler);
        emitter.off(EventName.openOrderEnd, endHandler);
        this._rawOpenOrders = raw;
        resolve(orders);
      };

      emitter.on(EventName.openOrder, orderHandler);
      emitter.on(EventName.openOrderEnd, endHandler);
      this.ib.reqAllOpenOrders();
    });
  }

  /**
   * Change a working order's quantity in place (re-sending the same orderId is an IB modify,
   * so price, OCA group and parent link are kept). 'resized' only once IB reports the new
   * quantity on a fresh open-orders snapshot; 'not_open' when the order isn't working.
   */
  async resizeOrder(orderId: number, quantity: number): Promise<'resized' | 'not_open' | 'failed'> {
    if (!this.ib || !this._connected) throw new Error(`${this.tag} Not connected to IB Gateway`);
    await this.requestOpenOrders();
    const raw = this._rawOpenOrders.get(orderId);
    if (!raw) return 'not_open';
    this.ib.placeOrder(orderId, raw.contract, { ...raw.order, totalQuantity: quantity, transmit: true });
    await new Promise(r => setTimeout(r, 2_000));
    const live = (await this.requestOpenOrders()).find(o => o.orderId === orderId);
    return live != null && live.totalQuantity === quantity ? 'resized' : 'failed';
  }

  // ── Options Order ────────────────────────────────────

  placeOptionsOrder(params: OptionsOrderParams): Promise<OptionsOrderResult> {
    return new Promise((resolve, reject) => {
      if (!this.ib || !this._connected) {
        return reject(new Error(`${this.tag} Not connected to IB Gateway`));
      }

      const { symbol, right, strike, contracts, account } = params;
      // paper_trades stores option_expiry as YYYY-MM-DD; IB rejects that (code 200, FIX field 541).
      const expiry = params.expiry.replace(/-/g, '');
      const tick = params.limitPrice >= 3.0 ? 0.05 : 0.01;
      const limitPrice = Math.round(params.limitPrice / tick) * tick;

      // 0DTE (expiry = today ET) must be DAY — GTC on same-day options leaves
      // orphaned working orders after the contract expires / is exercised.
      // Multi-day wheel/LEAP/BTC closes keep GTC so they survive overnight.
      const todayEt = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '');
      const is0Dte = expiry === todayEt;
      const ibTif = params.tif === 'DAY' ? TimeInForce.DAY
        : params.tif === 'GTC' ? TimeInForce.GTC
        : is0Dte ? TimeInForce.DAY : TimeInForce.GTC;

      // When a conId is provided (from resolveOptionConId), use it as the sole
      // contract identifier — IB resolves the exact series from its database,
      // bypassing any symbol/strike/expiry mismatch (e.g. settlement date offset).
      const contract: Contract = params.conId
        ? { conId: params.conId, exchange: 'SMART', currency: 'USD' }
        : {
            symbol: symbol.toUpperCase(),
            secType: SecType.OPT,
            exchange: 'SMART',
            currency: 'USD',
            strike,
            right: right === 'P' ? OptionType.Put : OptionType.Call,
            lastTradeDateOrContractMonth: expiry,
            multiplier: 100,
            // tradingClass intentionally omitted — let IB resolve by symbol/strike/expiry.
            // Hardcoding the symbol as tradingClass causes rejections for tickers where
            // IB's internal trading class differs (e.g. ADI, DOCU, RBRK).
            ...(params.tradingClass ? { tradingClass: params.tradingClass } : {}),
          };

      const orderId = params.preAllocatedOrderId ?? this.getNextOrderId();

      const orderAction = params.action === 'BUY' ? OrderAction.BUY : OrderAction.SELL;

      const order: Order = {
        action: orderAction,
        orderType: OrderType.LMT,
        totalQuantity: contracts,
        lmtPrice: limitPrice,
        tif: ibTif,
        transmit: true,
        ...(account ? { account } : {}),
      };

      const timeoutMs = params.timeoutMs ?? OPT_ORDER_TIMEOUT_MS;
      const timer = setTimeout(async () => {
        this._pendingOrderCallbacks.delete(orderId);
        // Before declaring a timeout failure, check ib_fills — the order may have
        // filled in IB but the execDetails callback arrived after our deadline.
        try {
          // Give IB a few extra seconds to write the fill, then check
          await new Promise(r => setTimeout(r, 5_000));
          const fills = await getOrderExecFills(orderId);
          if (fills && fills.filledQty > 0) {
            const partial = fills.filledQty < contracts;
            console.log(`${this.tag} Options order ${orderId} (${symbol}) timed out locally but ${fills.filledQty}/${contracts} filled in ib_fills — resolving${partial ? ' as partial (remainder still working)' : ''}`);
            resolve({ orderId, avgFillPrice: fills.avgFillPrice, filledQty: fills.filledQty, ...(partial ? { timedOut: true } : {}) });
            return;
          }
        } catch {
          // fall through to reject
        }
        const msg = `IB options order ${orderId} (${symbol} $${strike}${right}) timed out after ${timeoutMs / 1000}s — no fill/reject received`;
        console.error(`${this.tag} ${msg}`);
        // Resolve with a sentinel so the caller can save orderId as SUBMITTED
        // rather than leaving the trade fully orphaned. The fill will arrive
        // via execDetails when the order eventually fills (e.g. next market open).
        resolve({ orderId, avgFillPrice: 0, filledQty: 0, timedOut: true });
      }, timeoutMs);

      this._pendingOrderCallbacks.set(orderId, { resolve, reject, timer, symbol });
      this._orderIdToSymbol.set(orderId, symbol);

      const actionLabel = params.action === 'BUY' ? 'BUY' : 'SELL';
      try {
        this.ib.placeOrder(orderId, contract, order);
        console.log(`${this.tag} Options order dispatched: ${actionLabel} ${contracts}x ${symbol} $${strike}${right} ${expiry} @ $${limitPrice} (orderId=${orderId}) — awaiting fill...`);
      } catch (err) {
        clearTimeout(timer);
        this._pendingOrderCallbacks.delete(orderId);
        reject(err);
      }
    });
  }

  // ── Resolve Option ConId ─────────────────────────────

  async resolveOptionConId(
    symbol: string, right: 'P' | 'C', strike: number, expiry: string,
    onIbError?: (error: string) => void,
    opts: ResolveOptionOpts = {},
  ): Promise<{ conId: number; resolvedExpiry: string; resolvedStrike: number } | null> {
    if (!this.ib || !this._connected) return null;
    const preferClass = opts.preferTradingClass?.toUpperCase();

    // Helper that fires one reqContractDetails request and waits up to 8s.
    // We deliberately omit `tradingClass` — setting it causes exact-match failures
    // for tickers where IB's internal trading class differs from the ticker symbol
    // (e.g. ADI, DOCU, RBRK). IB resolves to the correct series without it.
    const tryResolve = async (
      expDate: string,
    ): Promise<{ conId: number; resolvedStrike: number } | null> => {
      await this.acquireRequestSlot();
      try {
        return await new Promise<{ conId: number; resolvedStrike: number } | null>((resolve) => {
          const reqId = this.getNextOrderId();
          const emitter = this.ib! as unknown as NodeJS.EventEmitter;
          let resolved = false;

          // Multi-class symbols (AMD + adjusted 2AMD) return one detail per class; with
          // preferClass we wait for the standard class and fall back to the first seen.
          let fallback: { conId: number; resolvedStrike: number } | null = null;

          const finish = (result: { conId: number; resolvedStrike: number } | null) => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timeout);
            this.unregisterReqErrorCallback(reqId);
            emitter.removeListener(EventName.contractDetails, onDetails);
            emitter.removeListener(EventName.contractDetailsEnd, onEnd);
            resolve(result);
          };

          const timeout = setTimeout(() => finish(fallback), 8_000);

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const onDetails = (_rId: number, details: any) => {
            // Filter to our reqId to avoid cross-wiring concurrent requests
            if (_rId !== reqId) return;
            const conId = details?.contract?.conId;
            const resolvedStrike = Number(details?.contract?.strike);
            if (conId == null || !Number.isFinite(resolvedStrike)) {
              if (!preferClass) finish(null);
              return;
            }
            if (preferClass && String(details?.contract?.tradingClass ?? '').toUpperCase() !== preferClass) {
              fallback ??= { conId, resolvedStrike };
              return;
            }
            finish({ conId, resolvedStrike });
          };
          const onEnd = (_rId: number) => {
            if (_rId === reqId) finish(fallback);
          };
          emitter.on(EventName.contractDetails, onDetails);
          if (preferClass) emitter.on(EventName.contractDetailsEnd, onEnd);

          this.registerReqErrorCallback(reqId, (code, msg) => {
            onIbError?.(`IB error ${code}: ${msg}`);
            finish(null);
          });

          this.ib!.reqContractDetails(reqId, {
            symbol: symbol.toUpperCase(),
            secType: SecType.OPT,
            // exchange intentionally omitted — IB returns the canonical contract
            // definition across all exchanges; SMART routing is applied at order time
            currency: 'USD',
            strike,
            right: right === 'P' ? OptionType.Put : OptionType.Call,
            lastTradeDateOrContractMonth: expDate,
            multiplier: 100,
            // tradingClass intentionally omitted — let IB resolve by symbol
          });
        });
      } finally {
        this.releaseRequestSlot();
      }
    };

    // Try the exact expiry first, then ±1 day (IB settlement vs last-trade-date
    // differs by a day for monthly options).
    const base = new Date(
      parseInt(expiry.slice(0, 4)),
      parseInt(expiry.slice(4, 6)) - 1,
      parseInt(expiry.slice(6, 8)),
    );
    for (const offsetDays of opts.exactExpiry ? [0] : [0, 1, -1, 2]) {
      const d = new Date(base);
      d.setDate(d.getDate() + offsetDays);
      const candidate = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const resolved = await tryResolve(candidate);
      // Return conId, expiry that worked, and the strike IB actually resolved —
      // callers must reject if resolvedStrike ≠ requested (leg-swap / wrong series).
      if (resolved) {
        return { conId: resolved.conId, resolvedExpiry: candidate, resolvedStrike: resolved.resolvedStrike };
      }
    }
    return null;
  }

  // ── Vertical Spread ──────────────────────────────────

  async placeVerticalSpreadOrder(
    params: VerticalSpreadOrderParams,
  ): Promise<VerticalSpreadOrderResult> {
    if (!this.ib || !this._connected) {
      throw new Error(`${this.tag} Not connected to IB Gateway`);
    }

    const { symbol, right, shortStrike, longStrike, expiry, contracts, intent, account } = params;

    // The old gate demanded sellStrike > buyStrike for every put, which is bull
    // put geometry. A bear put debit spread is the other way round and equally
    // valid, so that gate rejected every order the bear put scanner placed.
    // What is actually invariant is geometry agreeing with the sign of the price.
    const { sellStrike, buyStrike, expectDebit } = planVertical({
      right,
      shortStrike,
      longStrike,
      intent,
    });

    if (expectDebit !== params.netPrice > 0) {
      throw new Error(
        `Sign/geometry mismatch for ${symbol} ${shortStrike}/${longStrike}${right} ${intent}: ` +
          `geometry implies a ${expectDebit ? 'debit' : 'credit'} but netPrice is ${params.netPrice}. ` +
          `Refusing — this is the shape of the Aug 2026 inversion.`,
      );
    }

    // Resolve conIds SEQUENTIALLY (not in Promise.all) to eliminate any possible
    // race condition between concurrent reqContractDetails listeners sharing the
    // same EventEmitter. Concurrent resolution has been linked to occasional leg
    // inversions (Bear Put Debit instead of Bull Put Credit).
    const sellResult = await this.resolveOptionConId(symbol, right, sellStrike, expiry);
    const buyResult  = await this.resolveOptionConId(symbol, right, buyStrike, expiry);
    if (!sellResult || !buyResult) {
      throw new Error(`Could not resolve conIds for ${symbol} ${sellStrike}/${buyStrike}${right} ${expiry}`);
    }
    const sellConId = sellResult.conId;
    const buyConId  = buyResult.conId;
    // Validate both legs resolved to the same expiry — a mismatch creates a calendar
    // spread instead of a vertical, which IB may display as an unexpected spread type.
    if (sellResult.resolvedExpiry !== buyResult.resolvedExpiry) {
      console.warn(`${this.tag} WARNING: leg expiry mismatch for ${symbol} ${sellStrike}/${buyStrike}${right} — sell leg resolved to ${sellResult.resolvedExpiry}, buy leg to ${buyResult.resolvedExpiry}. Aborting order to prevent diagonal spread.`);
      throw new Error(`Leg expiry mismatch: ${symbol} ${sellStrike} resolved ${sellResult.resolvedExpiry} vs ${buyStrike} resolved ${buyResult.resolvedExpiry}`);
    }
    // Reject if IB returned a different strike than requested (wrong series / cross-wire).
    if (Math.abs(sellResult.resolvedStrike - sellStrike) > 0.001) {
      throw new Error(`Sell-leg strike mismatch: requested ${sellStrike}, IB resolved ${sellResult.resolvedStrike} (conId ${sellConId})`);
    }
    if (Math.abs(buyResult.resolvedStrike - buyStrike) > 0.001) {
      throw new Error(`Buy-leg strike mismatch: requested ${buyStrike}, IB resolved ${buyResult.resolvedStrike} (conId ${buyConId})`);
    }
    if (sellConId === buyConId) {
      throw new Error(`Both legs resolved to same conId ${sellConId} for ${symbol} ${sellStrike}/${buyStrike}${right}`);
    }
    console.log(`${this.tag} Resolved conIds: ${symbol} sell-leg (${sellStrike}${right})=conId${sellConId} buy-leg (${buyStrike}${right})=conId${buyConId} expiry=${sellResult.resolvedExpiry}`);

    // Rounded on magnitude so a credit does not round the wrong way across zero.
    const tick = Math.abs(params.netPrice) >= 3.0 ? 0.05 : 0.01;
    const limitPrice = Math.round(params.netPrice / tick) * tick;

    const contract: Contract = {
      symbol: symbol.toUpperCase(),
      secType: SecType.BAG,
      exchange: 'SMART',
      currency: 'USD',
      comboLegs: [
        { conId: sellConId, ratio: 1, action: OrderAction.SELL, exchange: 'SMART' },
        { conId: buyConId,  ratio: 1, action: OrderAction.BUY,  exchange: 'SMART' },
      ],
    };

    const orderId = this.getNextOrderId();

    // Always BUY. The legs above already say what we want, and a parent SELL
    // would reverse every one of them — which is exactly how the PLTR spread
    // came out backwards. lmtPrice therefore needs no adjustment: for a BUY
    // combo IB reads it as what the buyer pays, and `netPrice` is already
    // signed that way.
    const ibLmtPrice = limitPrice;
    const creditDebitLabel = limitPrice > 0 ? 'net debit' : 'net credit';

    const order: Order = {
      action: OrderAction.BUY,
      orderType: OrderType.LMT,
      totalQuantity: contracts,
      lmtPrice: ibLmtPrice,
      tif: TimeInForce.GTC,
      transmit: true,
      // NonGuaranteed allows IB SMART routing to fill each leg independently,
      // greatly improving fill probability for multi-leg options orders.
      smartComboRoutingParams: [{ tag: 'NonGuaranteed', value: '1' }],
      ...(account ? { account } : {}),
    };

    try {
      this.ib.placeOrder(orderId, contract, order);
      // Logged as the legs, not as an action, so the journal says what was sent.
      console.log(`${this.tag} Vertical ${intent}: ${contracts}x ${symbol} ${expiry}${right} SELL ${sellStrike} / BUY ${buyStrike} @ $${Math.abs(limitPrice).toFixed(2)} ${creditDebitLabel} (IB lmtPrice=${ibLmtPrice}, orderId=${orderId})`);
      return { orderId };
    } catch (err) {
      throw err;
    }
  }

  // ── Market Scanner ───────────────────────────────────

  /**
   * Fetch top % gainers from IB's built-in market scanner.
   * Replaces Yahoo Finance screener — no external auth needed.
   * Returns tickers with IB-provided % gain distance string parsed as number.
   */
  async scanTopGainers(opts: {
    abovePrice?: number;
    belowPrice?: number;
    aboveVolume?: number;
    numberOfRows?: number;
    openGap?: boolean;
    locationCode?: LocationCode;
  } = {}): Promise<Array<{ ticker: string; distancePct: number | null }>> {
    if (!this.ib || !this._connected) return [];

    const reqId = this.getNextOrderId();
    const params: ScannerSubscription = {
      instrument: Instrument.STK,
      locationCode: opts.locationCode ?? LocationCode.STK_US_MAJOR,
      scanCode: opts.openGap ? ScanCode.TOP_OPEN_PERC_GAIN : ScanCode.TOP_PERC_GAIN,
      numberOfRows: opts.numberOfRows ?? 30,
      ...(opts.abovePrice != null ? { abovePrice: opts.abovePrice } : {}),
      ...(opts.belowPrice != null ? { belowPrice: opts.belowPrice } : {}),
      ...(opts.aboveVolume != null ? { aboveVolume: opts.aboveVolume } : {}),
    };

    return new Promise(resolve => {
      const results: Array<{ ticker: string; distancePct: number | null }> = [];
      const emitter = this.ib! as unknown as NodeJS.EventEmitter;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        emitter.removeListener(EventName.scannerData, onData);
        emitter.removeListener(EventName.scannerDataEnd, onEnd);
        try { this.ib?.cancelScannerSubscription(reqId); } catch { /* ignore */ }
        resolve(results);
      };

      const timeout = setTimeout(finish, 10_000);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const onData = (rId: number, _rank: number, contractDetails: any, distance: string) => {
        if (rId !== reqId) return;
        const ticker = contractDetails?.contract?.symbol as string | undefined;
        if (!ticker) return;
        const pct = parseFloat(distance);
        results.push({ ticker, distancePct: isNaN(pct) ? null : pct });
      };

      const onEnd = (rId: number) => {
        if (rId !== reqId) return;
        finish();
      };

      emitter.on(EventName.scannerData, onData);
      emitter.on(EventName.scannerDataEnd, onEnd);

      try {
        this.ib!.reqScannerSubscription(reqId, params);
      } catch (err) {
        console.warn(`${this.tag} scanTopGainers failed: ${err instanceof Error ? err.message : err}`);
        finish();
      }
    });
  }

  // ── Disconnect ───────────────────────────────────────

  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ib) {
      if (this._pnlReqId) {
        try { this.ib.cancelPnL(this._pnlReqId); } catch { /* ignore */ }
      }
      try { this.ib.disconnect(); } catch { /* ignore */ }
      this.ib = null;
    }
    this._clearPnl();
    this._connected = false;
  }
}

// ══════════════════════════════════════════════════════════
// ── Connection Registry (Module-Level) ───────────────────
// ══════════════════════════════════════════════════════════

let paperConn: IBConnection | null = null;
let liveConn: IBConnection | null = null;

export function initConnections(opts?: { liveKillSwitch?: boolean }): void {
  paperConn = new IBConnection('paper', 4002, 1);
  liveConn = new IBConnection('live', 4001, 2);

  paperConn.connect();

  if (!opts?.liveKillSwitch) {
    liveConn.connect();
  } else {
    console.log('[IB:live] Not connecting — kill switch is active');
  }
}

export function getPaperConnection(): IBConnection {
  if (!paperConn) throw new Error('Paper connection not initialized — call initConnections() first');
  return paperConn;
}

/**
 * Minimal stub returned when liveConn hasn't been initialized (e.g. index.ts
 * uses the legacy connect() path instead of initConnections()). Every call
 * site checks isConnected() and skips when false, so this prevents crashes
 * without changing behavior.
 */
const disconnectedStub = Object.freeze({
  label: 'live' as AccountType,
  port: 4001,
  clientId: 2,
  isConnected: () => false,
  getAccounts: () => [] as string[],
  getDefaultAccount: () => null,
  getIBApi: () => null,
  getNextOrderId: () => 0,
  getDailyPnL: (): AccountPnL => ({ dailyPnL: null, unrealizedPnL: null, realizedPnL: null }),
  getOrderFillPrice: () => undefined,
  getOrderFillPriceWithFallback: async () => undefined,
  onConnectionChange: () => (() => {}),
  connect: () => {},
  disconnect: () => {},
  acquireRequestSlot: async () => {},
  releaseRequestSlot: () => {},
  registerReqErrorCallback: () => {},
  unregisterReqErrorCallback: () => {},
  createStockContract: (symbol: string) => ({
    symbol: symbol.toUpperCase(),
    secType: SecType.STK,
    exchange: 'SMART',
    currency: 'USD',
  }),
  searchContract: async () => null,
  placeBracketOrder: () => Promise.reject(new Error('Live connection not initialized')),
  placeMarketOrder: () => Promise.reject(new Error('Live connection not initialized')),
  placeOptionsOrder: () => Promise.reject(new Error('Live connection not initialized')),
  placeVerticalSpreadOrder: () => Promise.reject(new Error('Live connection not initialized')),
  cancelOrder: () => { throw new Error('Live connection not initialized'); },
  requestPositions: () => Promise.reject(new Error('Live connection not initialized')),
  requestOpenOrders: () => Promise.reject(new Error('Live connection not initialized')),
  resolveOptionConId: async () => null,
}) as unknown as IBConnection;

export function getLiveConnection(): IBConnection {
  if (!liveConn) return disconnectedStub;
  return liveConn;
}

export function getConnectionForAccount(accountType: AccountType): IBConnection {
  return accountType === 'live' ? getLiveConnection() : getPaperConnection();
}

// ══════════════════════════════════════════════════════════
// ── Backward Compatibility Layer ─────────────────────────
// All existing module-level exports delegate to paperConn.
// Existing callers (scheduler.ts, routes, etc.) continue to
// work with ZERO changes during the transition.
// ══════════════════════════════════════════════════════════

export function isConnected(): boolean { return paperConn?.isConnected() ?? false; }
export function getAccounts(): string[] { return paperConn?.getAccounts() ?? []; }
export function getDefaultAccount(): string | null { return paperConn?.getDefaultAccount() ?? null; }
export function getIBApi(): IBApi | null { return paperConn?.getIBApi() ?? null; }
export function getNextOrderId(): number { return paperConn?.getNextOrderId() ?? 0; }

export function onConnectionChange(fn: (state: boolean) => void): () => void {
  if (!paperConn) return () => {};
  return paperConn.onConnectionChange(fn);
}

export function getDailyPnL(): AccountPnL {
  return paperConn?.getDailyPnL() ?? { dailyPnL: null, unrealizedPnL: null, realizedPnL: null };
}

export function getOrderFillPrice(orderId: number): number | undefined {
  return paperConn?.getOrderFillPrice(orderId);
}

export async function getOrderFillPriceWithFallback(orderId: number): Promise<number | undefined> {
  if (!paperConn) return undefined;
  return paperConn.getOrderFillPriceWithFallback(orderId);
}

export async function acquireRequestSlot(): Promise<void> {
  if (!paperConn) return;
  return paperConn.acquireRequestSlot();
}

export function releaseRequestSlot(): void {
  paperConn?.releaseRequestSlot();
}

export function registerReqErrorCallback(reqId: number, cb: (code: number, msg: string) => void): void {
  paperConn?.registerReqErrorCallback(reqId, cb);
}

export function unregisterReqErrorCallback(reqId: number): void {
  paperConn?.unregisterReqErrorCallback(reqId);
}

export function connect(): void {
  if (paperConn) {
    paperConn.connect();
  } else {
    paperConn = new IBConnection('paper', 4002, 1);
    paperConn.connect();
  }
}

export function createStockContract(symbol: string): Contract {
  return paperConn?.createStockContract(symbol) ?? {
    symbol: symbol.toUpperCase(),
    secType: SecType.STK,
    exchange: 'SMART',
    currency: 'USD',
  };
}

export async function searchContract(symbol: string): Promise<ContractSearchResult | null> {
  if (!paperConn) throw new Error('Not connected to IB Gateway');
  return paperConn.searchContract(symbol);
}

export function placeBracketOrder(params: BracketOrderParams): Promise<BracketOrderResult> {
  if (!paperConn) return Promise.reject(new Error('Not connected to IB Gateway'));
  return paperConn.placeBracketOrder(params);
}

export function placeMarketOrder(params: MarketOrderParams): Promise<MarketOrderResult> {
  if (!paperConn) return Promise.reject(new Error('Not connected to IB Gateway'));
  return paperConn.placeMarketOrder(params);
}

export function cancelOrder(orderId: number): void {
  if (!paperConn) throw new Error('Not connected to IB Gateway');
  paperConn.cancelOrder(orderId);
}

export function requestPositions(): Promise<PositionData[]> {
  if (!paperConn) return Promise.reject(new Error('Not connected to IB Gateway'));
  return paperConn.requestPositions();
}

export function requestOpenOrders(): Promise<OpenOrderData[]> {
  if (!paperConn) return Promise.reject(new Error('Not connected to IB Gateway'));
  return paperConn.requestOpenOrders();
}

export function placeOptionsOrder(params: OptionsOrderParams): Promise<OptionsOrderResult> {
  if (!paperConn) return Promise.reject(new Error('Not connected to IB Gateway'));
  return paperConn.placeOptionsOrder(params);
}

/** Resolve an option to IB conId (+ working expiry). Null if IB has no matching contract. */
export async function resolveOptionConId(
  symbol: string,
  right: 'P' | 'C',
  strike: number,
  expiry: string,
  onIbError?: (error: string) => void,
  opts?: ResolveOptionOpts,
): Promise<{ conId: number; resolvedExpiry: string } | null> {
  if (!paperConn) return null;
  return paperConn.resolveOptionConId(symbol, right, strike, expiry.replace(/-/g, ''), onIbError, opts);
}

export interface ExecFillRow {
  exec_id: string | null;
  ticker: string | null;
  quantity: number | null;
  fill_price: number | null;
}

/**
 * Filled quantity + VWAP of one order from its ib_fills rows. Each fill writes an
 * orderStatus row (empty ticker, no exec_id, cumulative qty) and an execDetails row per
 * execution — only the latter are summed, once per exec_id.
 */
export function summarizeExecFills(rows: ExecFillRow[]): { filledQty: number; avgFillPrice: number } {
  const seen = new Set<string>();
  let qty = 0;
  let notional = 0;
  for (const r of rows) {
    if (!r.exec_id || !r.ticker || seen.has(r.exec_id)) continue;
    const q = Number(r.quantity ?? 0);
    const px = Number(r.fill_price ?? 0);
    if (!(q > 0) || !(px > 0)) continue;
    seen.add(r.exec_id);
    qty += q;
    notional += q * px;
  }
  return { filledQty: qty, avgFillPrice: qty > 0 ? notional / qty : 0 };
}

/** Executions recorded in ib_fills for one paper-account order; null if the query fails. */
export async function getOrderExecFills(orderId: number): Promise<{ filledQty: number; avgFillPrice: number } | null> {
  const { getSupabase } = await import('./lib/supabase.js');
  const { data, error } = await getSupabase()
    .from('ib_fills')
    .select('exec_id, ticker, quantity, fill_price')
    .eq('order_id', orderId);
  if (error) return null;
  return summarizeExecFills((data ?? []) as ExecFillRow[]);
}

export async function placeVerticalSpreadOrder(
  params: VerticalSpreadOrderParams,
): Promise<VerticalSpreadOrderResult> {
  if (!paperConn) throw new Error('Not connected to IB Gateway');
  return paperConn.placeVerticalSpreadOrder(params);
}

export function disconnect(): void {
  paperConn?.disconnect();
  liveConn?.disconnect();
}
