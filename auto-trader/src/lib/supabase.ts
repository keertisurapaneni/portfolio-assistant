/**
 * Supabase client for the auto-trader server.
 *
 * Uses SUPABASE_SERVICE_ROLE_KEY to bypass RLS — this is a trusted
 * server-side process, not a browser client.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { ACTIVE_STATUSES, CLOSED_STATUSES } from '../../../shared/trade-status-sets.js';
import type { AccountType } from '../../../shared/trade-types.js';

const SUPABASE_URL = process.env.SUPABASE_URL ?? '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY ?? '';

let _client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!_client) {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
    }
    _client = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
  return _client;
}

export function getSupabaseUrl(): string { return SUPABASE_URL; }
export function getSupabaseAnonKey(): string { return SUPABASE_ANON_KEY; }
export function getSupabaseServiceRoleKey(): string { return SUPABASE_SERVICE_KEY; }
export function isConfigured(): boolean {
  return !!(SUPABASE_URL && SUPABASE_SERVICE_KEY && SUPABASE_ANON_KEY);
}

// ── Dual-Account Table Routing ───────────────────────────

export function tradesTable(acct: AccountType): 'paper_trades' | 'live_trades' {
  return acct === 'live' ? 'live_trades' : 'paper_trades';
}

export function eventsTable(acct: AccountType): 'auto_trade_events' | 'live_trade_events' {
  return acct === 'live' ? 'live_trade_events' : 'auto_trade_events';
}

export function fillsTable(acct: AccountType): 'ib_fills' | 'live_ib_fills' {
  return acct === 'live' ? 'live_ib_fills' : 'ib_fills';
}

export function streakTable(acct: AccountType): 'strategy_streak_state' | 'live_strategy_streak_state' {
  return acct === 'live' ? 'live_strategy_streak_state' : 'strategy_streak_state';
}

// ── Auto-Trader Config (shared single source of truth) ──
export type { AutoTraderConfig } from '../../../shared/config-defaults.js';
import { type AutoTraderConfig, DEFAULT_CONFIG as SHARED_DEFAULTS } from '../../../shared/config-defaults.js';
const DEFAULT_CONFIG = SHARED_DEFAULTS;

export async function loadConfig(): Promise<AutoTraderConfig> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('auto_trader_config')
    .select('*')
    .eq('id', 'default')
    .single();

  if (error || !data) return DEFAULT_CONFIG;

  return {
    enabled: data.enabled ?? DEFAULT_CONFIG.enabled,
    maxPositions: data.max_positions ?? DEFAULT_CONFIG.maxPositions,
    maxSwingPositions: data.max_swing_positions ?? DEFAULT_CONFIG.maxSwingPositions,
    positionSize: Number(data.position_size) || DEFAULT_CONFIG.positionSize,
    minScannerConfidence: data.min_scanner_confidence ?? DEFAULT_CONFIG.minScannerConfidence,
    minSwingScannerConfidence: data.min_swing_scanner_confidence ?? DEFAULT_CONFIG.minSwingScannerConfidence,
    minFAConfidence: data.min_fa_confidence ?? DEFAULT_CONFIG.minFAConfidence,
    minSuggestedFindsConviction: data.min_suggested_finds_conviction ?? DEFAULT_CONFIG.minSuggestedFindsConviction,
    accountId: data.account_id ?? DEFAULT_CONFIG.accountId,
    dayTradeAutoClose: data.day_trade_auto_close ?? DEFAULT_CONFIG.dayTradeAutoClose,
    maxTotalAllocation: Number(data.max_total_allocation) || DEFAULT_CONFIG.maxTotalAllocation,
    maxDailyDeployment: Number(data.max_daily_deployment) || DEFAULT_CONFIG.maxDailyDeployment,
    useDynamicSizing: data.use_dynamic_sizing ?? DEFAULT_CONFIG.useDynamicSizing,
    portfolioValue: Number(data.portfolio_value) || DEFAULT_CONFIG.portfolioValue,
    baseAllocationPct: Number(data.base_allocation_pct) || DEFAULT_CONFIG.baseAllocationPct,
    maxPositionPct: Number(data.max_position_pct) || DEFAULT_CONFIG.maxPositionPct,
    riskPerTradePct: Number(data.risk_per_trade_pct) || DEFAULT_CONFIG.riskPerTradePct,
    dipBuyEnabled: data.dip_buy_enabled ?? DEFAULT_CONFIG.dipBuyEnabled,
    dipBuyTier1Pct: Number(data.dip_buy_tier1_pct) || DEFAULT_CONFIG.dipBuyTier1Pct,
    dipBuyTier1SizePct: Number(data.dip_buy_tier1_size_pct) || DEFAULT_CONFIG.dipBuyTier1SizePct,
    dipBuyTier2Pct: Number(data.dip_buy_tier2_pct) || DEFAULT_CONFIG.dipBuyTier2Pct,
    dipBuyTier2SizePct: Number(data.dip_buy_tier2_size_pct) || DEFAULT_CONFIG.dipBuyTier2SizePct,
    dipBuyTier3Pct: Number(data.dip_buy_tier3_pct) || DEFAULT_CONFIG.dipBuyTier3Pct,
    dipBuyTier3SizePct: Number(data.dip_buy_tier3_size_pct) || DEFAULT_CONFIG.dipBuyTier3SizePct,
    dipBuyCooldownHours: data.dip_buy_cooldown_hours ?? DEFAULT_CONFIG.dipBuyCooldownHours,
    profitTakeEnabled: data.profit_take_enabled ?? DEFAULT_CONFIG.profitTakeEnabled,
    profitTakeTier1Pct: Number(data.profit_take_tier1_pct) || DEFAULT_CONFIG.profitTakeTier1Pct,
    profitTakeTier1TrimPct: Number(data.profit_take_tier1_trim_pct) || DEFAULT_CONFIG.profitTakeTier1TrimPct,
    profitTakeTier2Pct: Number(data.profit_take_tier2_pct) || DEFAULT_CONFIG.profitTakeTier2Pct,
    profitTakeTier2TrimPct: Number(data.profit_take_tier2_trim_pct) || DEFAULT_CONFIG.profitTakeTier2TrimPct,
    profitTakeTier3Pct: Number(data.profit_take_tier3_pct) || DEFAULT_CONFIG.profitTakeTier3Pct,
    profitTakeTier3TrimPct: Number(data.profit_take_tier3_trim_pct) || DEFAULT_CONFIG.profitTakeTier3TrimPct,
    minHoldPct: Number(data.min_hold_pct) || DEFAULT_CONFIG.minHoldPct,
    lossCutEnabled: data.loss_cut_enabled ?? DEFAULT_CONFIG.lossCutEnabled,
    lossCutTier1Pct: Number(data.loss_cut_tier1_pct) || DEFAULT_CONFIG.lossCutTier1Pct,
    lossCutTier1SellPct: Number(data.loss_cut_tier1_sell_pct) || DEFAULT_CONFIG.lossCutTier1SellPct,
    lossCutTier2Pct: Number(data.loss_cut_tier2_pct) || DEFAULT_CONFIG.lossCutTier2Pct,
    lossCutTier2SellPct: Number(data.loss_cut_tier2_sell_pct) || DEFAULT_CONFIG.lossCutTier2SellPct,
    lossCutTier3Pct: Number(data.loss_cut_tier3_pct) || DEFAULT_CONFIG.lossCutTier3Pct,
    lossCutTier3SellPct: Number(data.loss_cut_tier3_sell_pct) || DEFAULT_CONFIG.lossCutTier3SellPct,
    lossCutMinHoldDays: data.loss_cut_min_hold_days ?? DEFAULT_CONFIG.lossCutMinHoldDays,
    marketRegimeEnabled: data.market_regime_enabled ?? DEFAULT_CONFIG.marketRegimeEnabled,
    maxSectorPct: Number(data.max_sector_pct) || DEFAULT_CONFIG.maxSectorPct,
    earningsAvoidEnabled: data.earnings_avoid_enabled ?? DEFAULT_CONFIG.earningsAvoidEnabled,
    earningsBlackoutDays: data.earnings_blackout_days ?? DEFAULT_CONFIG.earningsBlackoutDays,
    kellyAdaptiveEnabled: data.kelly_adaptive_enabled ?? DEFAULT_CONFIG.kellyAdaptiveEnabled,
    longTermBucketPct: Number(data.long_term_bucket_pct) || DEFAULT_CONFIG.longTermBucketPct,
    externalSignalPositionSize: Number(data.external_signal_position_size) || DEFAULT_CONFIG.externalSignalPositionSize,
    swingMaxHoldDays: Number(data.swing_max_hold_days ?? DEFAULT_CONFIG.swingMaxHoldDays),
    swingPositionSize: Number(data.swing_position_size ?? DEFAULT_CONFIG.swingPositionSize),
    capitalPressureEnabled: data.capital_pressure_enabled ?? DEFAULT_CONFIG.capitalPressureEnabled,
    ltStopLossPct: Number(data.lt_stop_loss_pct ?? DEFAULT_CONFIG.ltStopLossPct),
    ltProfitTakePct: Number(data.lt_profit_take_pct ?? DEFAULT_CONFIG.ltProfitTakePct),
    ltMaxHoldDays: Number(data.lt_max_hold_days ?? DEFAULT_CONFIG.ltMaxHoldDays),
    ltTrailingStopPct: Number(data.lt_trailing_stop_pct ?? DEFAULT_CONFIG.ltTrailingStopPct),
    dayTradeMaxDailyLoss: Number(data.day_trade_max_daily_loss ?? DEFAULT_CONFIG.dayTradeMaxDailyLoss),
    dayTradeRiskPerTrade: Number(data.day_trade_risk_per_trade ?? DEFAULT_CONFIG.dayTradeRiskPerTrade),
    dayTradeMaxPositionSize: Number(data.day_trade_max_position_size ?? DEFAULT_CONFIG.dayTradeMaxPositionSize),
    influencerDailyLossMax: Number(data.influencer_daily_loss_max ?? DEFAULT_CONFIG.influencerDailyLossMax),
    tradeSignalsEnabled: data.trade_signals_enabled ?? DEFAULT_CONFIG.tradeSignalsEnabled,
    suggestedFindsEnabled: data.suggested_finds_enabled ?? DEFAULT_CONFIG.suggestedFindsEnabled,
    optionsWheelEnabled: data.options_wheel_enabled ?? DEFAULT_CONFIG.optionsWheelEnabled,
    pennyEnabled: data.penny_enabled ?? DEFAULT_CONFIG.pennyEnabled,
    pennyPositionSize: Number(data.penny_position_size ?? DEFAULT_CONFIG.pennyPositionSize),
    pennyMaxDailyLoss: Number(data.penny_max_daily_loss ?? DEFAULT_CONFIG.pennyMaxDailyLoss),
    pennyMaxDailyTrades: Number(data.penny_max_daily_trades ?? DEFAULT_CONFIG.pennyMaxDailyTrades),
    trendFilterEnabled: data.trend_filter_enabled ?? DEFAULT_CONFIG.trendFilterEnabled,
    // Dual-account routing — reconcile with boolean flags to prevent drift.
    // If a boolean flag says disabled but mode_routing says enabled, the boolean wins
    // (more restrictive). This guards against the migration that added mode_routing
    // with all-"paper" defaults without reading the pre-existing boolean state.
    modeRouting: (() => {
      const routing = { ...(data.mode_routing ?? DEFAULT_CONFIG.modeRouting) };
      if (data.suggested_finds_enabled === false && routing.LONG_TERM !== 'off') {
        console.warn('[Config] suggested_finds_enabled=false but mode_routing.LONG_TERM=%s — forcing to off', routing.LONG_TERM);
        routing.LONG_TERM = 'off';
      }
      if (data.trade_signals_enabled === false) {
        if (routing.DAY_TRADE !== 'off') routing.DAY_TRADE = 'off';
        if (routing.SWING_TRADE !== 'off') routing.SWING_TRADE = 'off';
      }
      if (data.options_wheel_enabled === false) {
        if (routing.OPTIONS_PUT !== 'off') routing.OPTIONS_PUT = 'off';
        if (routing.OPTIONS_CALL !== 'off') routing.OPTIONS_CALL = 'off';
        if (routing.CREDIT_SPREAD !== 'off') routing.CREDIT_SPREAD = 'off';
      }
      if (data.penny_enabled === false && routing.DAY_PENNY !== 'off') {
        routing.DAY_PENNY = 'off';
      }
      return routing;
    })(),
    liveKillSwitch: data.live_kill_switch ?? DEFAULT_CONFIG.liveKillSwitch,
    liveDailyLossLimit: Number(data.live_daily_loss_limit ?? DEFAULT_CONFIG.liveDailyLossLimit),
    livePortfolioValue: Number(data.live_portfolio_value ?? DEFAULT_CONFIG.livePortfolioValue),
    livePositionSize: Number(data.live_position_size ?? DEFAULT_CONFIG.livePositionSize),
    liveMaxPositions: Number(data.live_max_positions ?? DEFAULT_CONFIG.liveMaxPositions),
    liveMaxDailyDeployment: Number(data.live_max_daily_deployment ?? DEFAULT_CONFIG.liveMaxDailyDeployment),
  };
}

export async function saveConfigPartial(
  updates: Record<string, unknown>
): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb.from('auto_trader_config').upsert({
    id: 'default',
    ...updates,
    updated_at: new Date().toISOString(),
  });
  if (error) {
    console.error(`[Supabase] saveConfigPartial failed: ${error.message}`);
  }
}

// ── Paper Trades ─────────────────────────────────────────

export type { PaperTrade, TradeStatus, TradeMode, CloseReason, TradeSignal } from '../../../shared/trade-types.js';
import type { PaperTrade } from '../../../shared/trade-types.js';

export type ExternalStrategySignalStatus =
  | 'PENDING'
  | 'EXECUTED'
  | 'FAILED'
  | 'SKIPPED'
  | 'EXPIRED'
  | 'CANCELLED';

export interface ExternalStrategySignal {
  id: string;
  source_name: string;
  source_url: string | null;
  strategy_video_id: string | null;
  strategy_video_heading: string | null;
  ticker: string;
  signal: 'BUY' | 'SELL';
  mode: 'DAY_TRADE' | 'DAY_PENNY' | 'SWING_TRADE' | 'LONG_TERM' | 'OPTIONS_PUT' | 'OPTIONS_CALL';
  confidence: number;
  entry_price: number | null;
  stop_loss: number | null;
  target_price: number | null;
  position_size_override: number | null;
  execute_on_date: string;
  execute_at: string | null;
  expires_at: string | null;
  notes: string | null;
  status: ExternalStrategySignalStatus;
  failure_reason: string | null;
  executed_trade_id: string | null;
  executed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StrategySourcePerformance {
  source: string;
  sourceUrl: string | null;
  totalTrades: number;
  activeTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  avgPnl: number;
}

export interface StrategyClosedTradeOutcome {
  pnl: number | null;
  closed_at: string | null;
  opened_at: string | null;
}

import { formatDateToEtIso } from '../../../shared/date-helpers.js';

export async function getActiveTrades(accountType: AccountType = 'paper'): Promise<PaperTrade[]> {
  const sb = getSupabase();
  // Include legacy 'ACTIVE' status from old reconciler that used a non-standard status string.
  // New reconciler now sets FILLED instead, but existing DB rows may still carry ACTIVE.
  const { data, error } = await sb
    .from(tradesTable(accountType))
    .select('*')
    .in('status', [...ACTIVE_STATUSES, 'ACTIVE'])
    .order('opened_at', { ascending: false });
  if (error) throw new Error(`getActiveTrades: ${error.message}`);
  return (data ?? []) as PaperTrade[];
}

/** Get LONG_TERM exposure by tag (Gold Mine vs Compounders vs Dip Discovery) for tag-level caps. */
export async function getLongTermExposureByTag(): Promise<{
  totalGoldMineExposure: number;
  totalCompounderExposure: number;
  totalDipDiscoveryExposure: number;
  dipDiscoveryCount: number;
  dipDiscoverySectors: Set<string>;
  longTermTotal: number;
}> {
  const activeTrades = await getActiveTrades();
  const longTerm = activeTrades.filter(t => t.mode === 'LONG_TERM');

  const tagByTicker = new Map<string, 'Gold Mine' | 'Compounder' | 'Dip Discovery'>();
  for (const t of longTerm) {
    if ((t.notes ?? '').startsWith('Dip buy')) continue;
    if (!tagByTicker.has(t.ticker)) {
      const notes = (t.notes ?? '') + (t.scanner_reason ?? '');
      const isDipDiscovery = /Dip Discovery/i.test(notes);
      const isGoldMine = /Gold Mine/i.test(notes);
      tagByTicker.set(t.ticker, isDipDiscovery ? 'Dip Discovery' : isGoldMine ? 'Gold Mine' : 'Compounder');
    }
  }

  let totalGoldMineExposure = 0;
  let totalCompounderExposure = 0;
  let totalDipDiscoveryExposure = 0;
  let dipDiscoveryCount = 0;
  const dipDiscoverySectors = new Set<string>();

  for (const t of longTerm) {
    const tag = tagByTicker.get(t.ticker);
    if (!tag) continue;
    const size = t.position_size ?? 0;
    if (tag === 'Gold Mine') totalGoldMineExposure += size;
    else if (tag === 'Dip Discovery') {
      totalDipDiscoveryExposure += size;
      dipDiscoveryCount++;
      const sectorMatch = (t.notes ?? '').match(/Sector:\s*([^|]+)/);
      if (sectorMatch) dipDiscoverySectors.add(sectorMatch[1].trim());
    }
    else totalCompounderExposure += size;
  }
  const longTermTotal = totalGoldMineExposure + totalCompounderExposure + totalDipDiscoveryExposure;
  return { totalGoldMineExposure, totalCompounderExposure, totalDipDiscoveryExposure, dipDiscoveryCount, dipDiscoverySectors, longTermTotal };
}

export async function hasActiveTrade(
  ticker: string,
  opts?: {
    excludeMode?: 'LONG_TERM';
    signal?: 'BUY' | 'SELL';
    excludeOptions?: boolean;
    accountType?: AccountType;
    /** When true, only counts trades from our own system (strategy_source IS NULL
     *  and strategy_video_id IS NULL). Allows our scanner to trade a ticker
     *  independently even when an influencer signal already has a position open. */
    systemTradesOnly?: boolean;
  }
): Promise<boolean> {
  const sb = getSupabase();
  let query = sb
    .from(tradesTable(opts?.accountType ?? 'paper'))
    .select('id', { count: 'exact', head: true })
    .eq('ticker', ticker)
    .in('status', [...ACTIVE_STATUSES]);
  if (opts?.excludeMode) {
    query = query.neq('mode', opts.excludeMode);
  }
  if (opts?.excludeOptions) {
    query = query.not('mode', 'in', '(OPTIONS_PUT,OPTIONS_CALL)');
  }
  if (opts?.signal) {
    query = query.eq('signal', opts.signal);
  }
  if (opts?.systemTradesOnly) {
    query = query.is('strategy_source', null).is('strategy_video_id', null);
  }
  if (opts?.excludeOptions && _stockEntryBlocks.has(ticker.toUpperCase())) return true;
  const { count } = await query;
  return (count ?? 0) > 0;
}

/**
 * Tickers where a new stock entry must not open (wheel shares held, IB/DB quantity mismatch,
 * untracked IB stock) → reason. Refreshed by the stock position reconciler; consulted by every
 * stock entry path through hasActiveTrade(…, { excludeOptions: true }).
 */
let _stockEntryBlocks = new Map<string, string>();
export function setStockEntryBlocks(blocks: Map<string, string>): void { _stockEntryBlocks = blocks; }
export function getStockEntryBlock(ticker: string): string | undefined { return _stockEntryBlocks.get(ticker.toUpperCase()); }

/**
 * Returns true if the ticker had a closed loss within the last `lookbackDays` days.
 * Used to prevent re-entering a ticker that recently stopped out — particularly
 * important for LONG_TERM positions where consecutive losses (e.g. POOL ×2) destroy capital.
 */
export async function hasRecentLoss(
  ticker: string,
  lookbackDays = 21,
  opts?: { excludeOptions?: boolean },
): Promise<boolean> {
  const since = new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
  const sb = getSupabase();
  let query = sb
    .from('paper_trades')
    .select('id', { count: 'exact', head: true })
    .eq('ticker', ticker)
    .lt('pnl', 0)
    .gte('closed_at', since);
  if (opts?.excludeOptions) {
    query = query.not('mode', 'in', '(OPTIONS_PUT,OPTIONS_CALL)');
  }
  const { count } = await query;
  return (count ?? 0) > 0;
}

/**
 * Returns the number of times a ticker was stopped out (loss cut fired)
 * within the given lookback window. Used to block repeated re-entry on
 * structurally broken theses — e.g. POOL stopped out 5+ times.
 */
export async function countRecentStopOuts(
  ticker: string,
  lookbackDays = 90,
  opts?: { excludeOptions?: boolean },
): Promise<number> {
  const since = new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
  const sb = getSupabase();
  let query = sb
    .from('paper_trades')
    .select('id', { count: 'exact', head: true })
    .eq('ticker', ticker)
    .eq('signal', 'SELL')
    .eq('entry_trigger_type', 'loss_cut')
    .gte('created_at', since);
  if (opts?.excludeOptions) {
    query = query.not('mode', 'in', '(OPTIONS_PUT,OPTIONS_CALL)');
  }
  return (await query).count ?? 0;
}

/**
 * Returns the win rate and trade count for a ticker over the last N days.
 * Only counts closed trades with non-zero PnL in DAY_TRADE and SWING_TRADE modes.
 * Used to block chronic losers from being re-traded.
 */
export async function getTickerWinRate(
  ticker: string,
  lookbackDays = 30,
): Promise<{ wins: number; losses: number; winRate: number; total: number }> {
  const since = new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
  const sb = getSupabase();
  const { data } = await sb
    .from('paper_trades')
    .select('pnl')
    .eq('ticker', ticker)
    .eq('status', 'CLOSED')
    .in('mode', ['DAY_TRADE', 'DAY_PENNY', 'SWING_TRADE'])
    .not('pnl', 'is', null)
    .neq('pnl', 0)
    .gte('closed_at', since);

  const trades = data ?? [];
  const wins = trades.filter(t => (t.pnl as number) > 0).length;
  const losses = trades.filter(t => (t.pnl as number) < 0).length;
  const total = wins + losses;
  const winRate = total > 0 ? wins / total : 0;
  return { wins, losses, winRate, total };
}

export async function countActivePositions(accountType: AccountType = 'paper', tradeMode?: string): Promise<number> {
  const sb = getSupabase();
  let query = sb
    .from(tradesTable(accountType))
    .select('id', { count: 'exact', head: true })
    .in('status', [...ACTIVE_STATUSES])
    .not('mode', 'in', '(OPTIONS_PUT,OPTIONS_CALL)');
  if (tradeMode) query = query.eq('mode', tradeMode);
  const { count } = await query;
  return count ?? 0;
}

export async function createPaperTrade(
  trade: Record<string, unknown>,
  accountType: AccountType = 'paper',
): Promise<PaperTrade> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from(tradesTable(accountType))
    .insert(trade)
    .select()
    .single();
  if (error) throw new Error(`createPaperTrade: ${error.message}`);
  return data as PaperTrade;
}

export async function updatePaperTrade(
  id: string,
  updates: Record<string, unknown>,
  accountType: AccountType = 'paper',
): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb
    .from(tradesTable(accountType))
    .update(updates)
    .eq('id', id);
  if (error) throw new Error(`updatePaperTrade: ${error.message}`);
}

// ── Swing Trade Metrics (diagnostics logging) ─────────────

export async function upsertSwingMetrics(params: {
  date: string;
  swing_signals?: number;
  swing_confident?: number;
  swing_skipped_distance?: number;
  swing_orders_placed?: number;
  swing_orders_expired?: number;
  swing_orders_filled?: number;
}): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb.rpc('upsert_swing_metrics', {
    p_date: params.date,
    p_swing_signals: params.swing_signals ?? 0,
    p_swing_confident: params.swing_confident ?? 0,
    p_swing_skipped_distance: params.swing_skipped_distance ?? 0,
    p_swing_orders_placed: params.swing_orders_placed ?? 0,
    p_swing_orders_expired: params.swing_orders_expired ?? 0,
    p_swing_orders_filled: params.swing_orders_filled ?? 0,
  });
  if (error) console.warn('[SwingMetrics] upsert failed:', error.message);
}

// ── External Strategy Signals ────────────────────────────

export async function createExternalStrategySignal(
  signal: Record<string, unknown>
): Promise<ExternalStrategySignal | null> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('external_strategy_signals')
    .insert(signal)
    .select()
    .single();
  if (error) {
    // 23505 = unique_violation — a PENDING signal for this (ticker, signal,
    // entry_price, execute_on_date) already exists (race between cycle and
    // realtime execution, or two videos with the same ticker+entry today).
    // Treat it as a dedup hit rather than crashing the entire cycle.
    if (error.code === '23505') return null;
    throw new Error(`createExternalStrategySignal: ${error.message}`);
  }
  return data as ExternalStrategySignal;
}

export async function getExternalStrategySignals(
  limit = 100,
  status?: ExternalStrategySignalStatus
): Promise<ExternalStrategySignal[]> {
  const sb = getSupabase();
  let query = sb
    .from('external_strategy_signals')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (status) query = query.eq('status', status);
  const { data, error } = await query;
  if (error) throw new Error(`getExternalStrategySignals: ${error.message}`);
  return (data ?? []) as ExternalStrategySignal[];
}

export async function findExternalStrategySignal(params: {
  sourceName: string;
  ticker: string;
  signal: 'BUY' | 'SELL';
  mode: 'DAY_TRADE' | 'DAY_PENNY' | 'SWING_TRADE' | 'LONG_TERM' | 'OPTIONS_PUT' | 'OPTIONS_CALL';
  executeOnDate: string;
  strategyVideoId?: string;
}): Promise<ExternalStrategySignal | null> {
  const sb = getSupabase();
  // Only treat a signal as "already exists" if it is actionable (PENDING /
  // EXECUTED / EXECUTING). FAILED, SKIPPED, and EXPIRED signals must not block
  // re-creation — the auto-trader should get a fresh PENDING attempt.
  let query = sb
    .from('external_strategy_signals')
    .select('*')
    .eq('source_name', params.sourceName)
    .eq('ticker', params.ticker.toUpperCase())
    .eq('signal', params.signal)
    .eq('mode', params.mode)
    .eq('execute_on_date', params.executeOnDate)
    .in('status', ['PENDING', 'EXECUTED', 'EXECUTING'])
    .order('created_at', { ascending: false });

  if (params.strategyVideoId) {
    query = query.eq('strategy_video_id', params.strategyVideoId);
  }

  const { data, error } = await query.limit(1);

  if (error) throw new Error(`findExternalStrategySignal: ${error.message}`);
  return ((data ?? [])[0] as ExternalStrategySignal | undefined) ?? null;
}

export async function getExternalStrategySignalById(id: string): Promise<ExternalStrategySignal | null> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('external_strategy_signals')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`getExternalStrategySignalById: ${error.message}`);
  return data as ExternalStrategySignal | null;
}

export async function getDueExternalStrategySignals(
  now = new Date()
): Promise<ExternalStrategySignal[]> {
  const sb = getSupabase();
  const today = formatDateToEtIso(now);
  const { data, error } = await sb
    .from('external_strategy_signals')
    .select('*')
    .eq('status', 'PENDING')
    .lte('execute_on_date', today)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`getDueExternalStrategySignals: ${error.message}`);
  return (data ?? []) as ExternalStrategySignal[];
}

export async function updateExternalStrategySignal(
  id: string,
  updates: Record<string, unknown>
): Promise<void> {
  const sb = getSupabase();
  const payload = {
    ...updates,
    updated_at: new Date().toISOString(),
  };
  const { error } = await sb
    .from('external_strategy_signals')
    .update(payload)
    .eq('id', id);
  if (error) throw new Error(`updateExternalStrategySignal: ${error.message}`);
}

// ── Source Performance ───────────────────────────────────

export async function getStrategySourcePerformance(): Promise<StrategySourcePerformance[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('paper_trades')
    .select('strategy_source, strategy_source_url, status, pnl, fill_price')
    .not('strategy_source', 'is', null);
  if (error) throw new Error(`getStrategySourcePerformance: ${error.message}`);

  const trades = (data ?? []) as Array<{
    strategy_source: string | null;
    strategy_source_url: string | null;
    status: string;
    pnl: number | null;
    fill_price: number | null;
  }>;

  const bySource = new Map<string, {
    sourceUrl: string | null;
    totalTrades: number;
    activeTrades: number;
    wins: number;
    losses: number;
    closedCount: number;
    closedPnl: number;
    activeUnrealizedPnl: number;
  }>();

  const activeStatuses = new Set<string>(ACTIVE_STATUSES);
  const closedStatuses = new Set<string>(CLOSED_STATUSES);

  for (const trade of trades) {
    const source = (trade.strategy_source ?? '').trim();
    if (!source) continue;
    const curr = bySource.get(source) ?? {
      sourceUrl: trade.strategy_source_url ?? null,
      totalTrades: 0,
      activeTrades: 0,
      wins: 0,
      losses: 0,
      closedCount: 0,
      closedPnl: 0,
      activeUnrealizedPnl: 0,
    };

    if (!curr.sourceUrl && trade.strategy_source_url) {
      curr.sourceUrl = trade.strategy_source_url;
    }

    curr.totalTrades += 1;

    if (activeStatuses.has(trade.status)) {
      curr.activeTrades += 1;
      if (trade.status === 'FILLED' && trade.pnl != null) {
        curr.activeUnrealizedPnl += trade.pnl;
      }
    }

    if (closedStatuses.has(trade.status) && trade.fill_price != null && trade.pnl != null) {
      curr.closedCount += 1;
      curr.closedPnl += trade.pnl;
      if (trade.pnl > 0) curr.wins += 1;
      if (trade.pnl < 0) curr.losses += 1;
    }

    bySource.set(source, curr);
  }

  return [...bySource.entries()]
    .map(([source, s]) => {
      const totalPnl = s.closedPnl + s.activeUnrealizedPnl;
      return {
        source,
        sourceUrl: s.sourceUrl,
        totalTrades: s.totalTrades,
        activeTrades: s.activeTrades,
        wins: s.wins,
        losses: s.losses,
        winRate: s.closedCount > 0 ? (s.wins / s.closedCount) * 100 : 0,
        totalPnl,
        avgPnl: s.closedCount > 0 ? s.closedPnl / s.closedCount : 0,
      };
    })
    .sort((a, b) => b.totalPnl - a.totalPnl);
}

export async function getRecentClosedStrategyOutcomes(params: {
  sourceName: string;
  mode?: 'DAY_TRADE' | 'DAY_PENNY' | 'SWING_TRADE' | 'LONG_TERM' | 'OPTIONS_PUT' | 'OPTIONS_CALL';
  strategyVideoId?: string | null;
  limit?: number;
}): Promise<StrategyClosedTradeOutcome[]> {
  const sb = getSupabase();
  let query = sb
    .from('paper_trades')
    .select('pnl, closed_at, opened_at')
    .eq('strategy_source', params.sourceName)
    .in('status', [...CLOSED_STATUSES])
    .not('fill_price', 'is', null)
    .order('closed_at', { ascending: false, nullsFirst: false })
    .order('opened_at', { ascending: false });

  if (params.mode) {
    query = query.eq('mode', params.mode);
  }

  if (params.strategyVideoId) {
    query = query.eq('strategy_video_id', params.strategyVideoId);
  }

  const { data, error } = await query.limit(Math.max(1, Math.min(50, params.limit ?? 10)));
  if (error) throw new Error(`getRecentClosedStrategyOutcomes: ${error.message}`);
  return (data ?? []) as StrategyClosedTradeOutcome[];
}

// ── Auto Trade Events ────────────────────────────────────

export type { AutoTradeAction, AutoTradeSource, AutoTradeEventInput, AutoTradeEventRecord } from '../../../shared/auto-trade-events.js';
import type { AutoTradeAction, AutoTradeSource, AutoTradeEventInput } from '../../../shared/auto-trade-events.js';

export async function createAutoTradeEvent(
  event: AutoTradeEventInput,
  accountType: AccountType = 'paper',
): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb.from(eventsTable(accountType)).insert(event);
  if (error) {
    throw new Error(`Failed to persist event for ${event.ticker}: ${error.message}`);
  }
}

export async function getRecentDipBuyEvents(
  ticker: string
): Promise<{ created_at: string }[]> {
  const sb = getSupabase();
  const { data } = await sb
    .from('auto_trade_events')
    .select('created_at')
    .eq('ticker', ticker)
    .eq('source', 'dip_buy')
    .eq('action', 'executed')
    .order('created_at', { ascending: false })
    .limit(1);
  return data ?? [];
}

export async function getPastTrimEvents(
  ticker: string
): Promise<{ metadata: Record<string, unknown> }[]> {
  const sb = getSupabase();
  const { data } = await sb
    .from('auto_trade_events')
    .select('metadata')
    .eq('ticker', ticker)
    .eq('source', 'profit_take')
    .eq('action', 'executed');
  return (data ?? []) as { metadata: Record<string, unknown> }[];
}

export async function getPastLossCutEvents(
  ticker: string,
  sinceIso?: string,
): Promise<{ metadata: Record<string, unknown> }[]> {
  const sb = getSupabase();
  // Loss cut events are persisted with action='closed' (from persistEvent in scheduler).
  // Previously queried for 'executed' which never matched → dedup was silently broken.
  // Scoped to the position's lifetime (`sinceIso` = when it opened) so each tier fires once
  // per position; without it, today only.
  const todayEt = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York' });
  const todayStart = sinceIso ?? new Date(`${todayEt} 00:00:00 EST`).toISOString();
  const { data } = await sb
    .from('auto_trade_events')
    .select('metadata')
    .eq('ticker', ticker)
    .eq('source', 'loss_cut')
    .in('action', ['closed', 'executed'])   // handle both spellings
    .gte('created_at', todayStart);
  return (data ?? []) as { metadata: Record<string, unknown> }[];
}

export async function getRecentSuggestedFindAlerts(
  ticker: string
): Promise<{ created_at: string }[]> {
  const sb = getSupabase();
  const { data } = await sb
    .from('auto_trade_events')
    .select('created_at')
    .eq('ticker', ticker)
    .eq('source', 'suggested_finds_review')
    .eq('action', 'flagged')
    .order('created_at', { ascending: false })
    .limit(1);
  return data ?? [];
}

export async function getAtRiskPositionEvents(): Promise<
  { ticker: string; message: string; created_at: string; metadata: Record<string, unknown> }[]
> {
  const sb = getSupabase();
  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const { data } = await sb
    .from('auto_trade_events')
    .select('ticker, message, created_at, metadata')
    .eq('source', 'suggested_finds_review')
    .eq('action', 'flagged')
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false });
  return (data ?? []) as { ticker: string; message: string; created_at: string; metadata: Record<string, unknown> }[];
}

// ── IB Fills (persistent fill price storage) ─────────────

export interface IbFill {
  order_id: number;
  exec_id?: string | null;
  ticker: string;
  side: string;
  quantity: number;
  fill_price: number;
  commission?: number | null;
  filled_at: string;
}

export async function insertIbFill(fill: IbFill, accountType: AccountType = 'paper'): Promise<void> {
  const sb = getSupabase();
  // The unique index on ib_fills uses a functional expression (COALESCE(exec_id,''))
  // which PostgREST cannot match via onConflict column names. Use plain INSERT instead;
  // the DB trigger is idempotent so duplicate rows are harmless in practice.
  const { error } = await sb.from(fillsTable(accountType)).insert(fill);
  if (error && !error.message.includes('duplicate')) {
    console.warn(`[Supabase] Failed to persist IB fill for order ${fill.order_id}: ${error.message}`);
  }
}

export async function updateIbFillCommission(execId: string, commission: number, realizedPnl?: number | null, accountType: AccountType = 'paper'): Promise<void> {
  const sb = getSupabase();
  const updates: Record<string, unknown> = { commission };
  if (realizedPnl != null && isFinite(realizedPnl) && Math.abs(realizedPnl) < 1e6) {
    updates.realized_pnl = realizedPnl;
  }
  const { error } = await sb.from(fillsTable(accountType)).update(updates).eq('exec_id', execId);
  if (error) {
    console.warn(`[Supabase] Failed to update commission for exec ${execId}: ${error.message}`);
  }
}

export async function getTodayFillPrices(accountType: AccountType = 'paper'): Promise<Map<number, number>> {
  const sb = getSupabase();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const { data, error } = await sb
    .from(fillsTable(accountType))
    .select('order_id, fill_price')
    .gte('filled_at', todayStart.toISOString());
  if (error || !data) return new Map();
  const map = new Map<number, number>();
  for (const row of data) {
    map.set(row.order_id, row.fill_price);
  }
  return map;
}

/**
 * Returns a Map<orderId, ticker> for all open (FILLED) positions that have IB
 * order IDs recorded.  Used on startup to seed _orderIdToSymbol so that TP/SL
 * execDetails arriving after a restart can still resolve the ticker even when
 * IB sends contract.symbol = ''.
 */
export async function getOpenOrderIdToSymbol(accountType: AccountType = 'paper'): Promise<Map<number, string>> {
  const sb = getSupabase();
  const table = accountType === 'live' ? 'live_trades' : 'paper_trades';
  const { data, error } = await sb
    .from(table)
    .select('ticker, ib_order_id, ib_tp_order_id, ib_sl_order_id')
    .eq('status', 'FILLED')
    .not('ib_order_id', 'is', null);
  if (error || !data) return new Map();
  const map = new Map<number, string>();
  for (const row of data) {
    if (row.ib_order_id)    map.set(Number(row.ib_order_id),    row.ticker);
    if (row.ib_tp_order_id) map.set(Number(row.ib_tp_order_id), row.ticker);
    if (row.ib_sl_order_id) map.set(Number(row.ib_sl_order_id), row.ticker);
  }
  return map;
}

export async function getFillPriceByOrderId(orderId: number, accountType: AccountType = 'paper'): Promise<number | undefined> {
  const sb = getSupabase();
  const { data } = await sb
    .from(fillsTable(accountType))
    .select('fill_price')
    .eq('order_id', orderId)
    .order('filled_at', { ascending: false })
    .limit(1)
    .single();
  return data?.fill_price ?? undefined;
}

// ── Portfolio Snapshot ───────────────────────────────────

export async function savePortfolioSnapshot(
  snapshot: Record<string, unknown>
): Promise<void> {
  const sb = getSupabase();
  // Upsert on the actual unique constraint (snapshot_date, account_id, account_type) — see
  // migration 20260517000001 which replaced the old 2-col key. One row per account per day.
  // Avoids duplicate-key errors when the backend + frontend both write the same day.
  const { error } = await sb
    .from('portfolio_snapshots')
    .upsert(snapshot, { onConflict: 'snapshot_date,account_id,account_type' });
  if (error) {
    console.error(`[Supabase] savePortfolioSnapshot failed: ${error.message}`);
  }
}

// ── Performance ──────────────────────────────────────────

export async function getPerformance(): Promise<{
  total_trades: number;
  win_rate: number;
  avg_win: number;
  avg_loss: number;
} | null> {
  const sb = getSupabase();
  const { data } = await sb
    .from('trade_performance')
    .select('total_trades, win_rate, avg_win, avg_loss')
    .limit(1)
    .single();
  return data as { total_trades: number; win_rate: number; avg_win: number; avg_loss: number } | null;
}

// ── System Heartbeat ──────────────────────────────────────

export interface HeartbeatPayload {
  status: 'ok' | 'degraded' | 'error';
  ibConnected: boolean;
  activeTrades: number;
  lastCycleResult: string | null;
  lastCycleAt: string | null;
  runCount: number;
}

/**
 * Upserts a single-row heartbeat record so the dashboard can detect
 * whether the auto-trader is alive even when the HTTP endpoint is unreachable.
 * Silently swallows errors — a failed heartbeat write must never crash the service.
 */
// ── Scan Evaluations ──────────────────────────────────────
// Written by the auto-trader after each evaluation cycle so the UI can
// show Armed / Watching / Blocked status on Trade Idea cards.

export type ScanEvaluationStatus = 'armed' | 'watching' | 'blocked' | 'executed';

export interface ScanEvaluation {
  status: ScanEvaluationStatus;
  reason: string;
  evaluated_at: string;
}

export async function writeScanEvaluations(
  scanId: 'day_trades' | 'swing_trades',
  evals: Record<string, { status: ScanEvaluationStatus; reason: string }>
): Promise<void> {
  if (Object.keys(evals).length === 0) return;
  try {
    const sb = getSupabase();
    const evaluated_at = new Date().toISOString();
    // Read-merge-write so we don't clobber evaluations from the other scan row.
    const { data: existing } = await sb
      .from('trade_scans')
      .select('auto_evaluations')
      .eq('id', scanId)
      .single();
    // Prune stale evaluations older than 4 hours before merging
    const staleThreshold = Date.now() - 4 * 60 * 60 * 1000;
    const prev = existing?.auto_evaluations ?? {};
    const pruned: Record<string, ScanEvaluation> = {};
    for (const [t, ev] of Object.entries(prev) as [string, ScanEvaluation][]) {
      if (ev.evaluated_at && new Date(ev.evaluated_at).getTime() > staleThreshold) {
        pruned[t] = ev;
      }
    }
    const merged: Record<string, ScanEvaluation> = {
      ...pruned,
      ...Object.fromEntries(
        Object.entries(evals).map(([ticker, ev]) => [ticker, { ...ev, evaluated_at }])
      ),
    };
    const { error } = await sb
      .from('trade_scans')
      .update({ auto_evaluations: merged })
      .eq('id', scanId);
    if (error) {
      console.error(`[Supabase] writeScanEvaluations update failed for ${scanId}: ${error.message}`);
    }
  } catch (err) {
    console.error(`[Supabase] writeScanEvaluations threw for ${scanId}:`, err instanceof Error ? err.message : err);
  }
}

// ── Scanner Watchlist helpers ──────────────────────────────────────────────

const SCANNER_WATCHLIST_TTL_DAYS = 10;

export interface ScannerWatchlistRow {
  ticker: string;
  added_at: string;
  expires_at: string;
  last_win_at: string;
  win_count: number;
  consecutive_wins: number;
  avg_pnl: number | null;
  source: string;
  notes: string | null;
  active: boolean;
}

export async function upsertScannerWatchlistTicker(
  ticker: string,
  pnl: number,
  source = 'day_trade_gainer',
): Promise<void> {
  const sb = getSupabase();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SCANNER_WATCHLIST_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const { data: existing } = await sb
    .from('scanner_watchlist')
    .select('win_count, consecutive_wins, avg_pnl')
    .eq('ticker', ticker.toUpperCase())
    .maybeSingle();

  if (existing) {
    const newWinCount = existing.win_count + 1;
    const newConsec = existing.consecutive_wins + 1;
    const oldAvg = existing.avg_pnl ?? 0;
    const newAvg = (oldAvg * existing.win_count + pnl) / newWinCount;
    await sb.from('scanner_watchlist').update({
      last_win_at: now,
      expires_at: expiresAt,
      win_count: newWinCount,
      consecutive_wins: newConsec,
      avg_pnl: newAvg,
      active: true,
      source,
    }).eq('ticker', ticker.toUpperCase());
  } else {
    await sb.from('scanner_watchlist').insert({
      ticker: ticker.toUpperCase(),
      added_at: now,
      expires_at: expiresAt,
      last_win_at: now,
      win_count: 1,
      consecutive_wins: 1,
      avg_pnl: pnl,
      source,
      active: true,
    });
  }
}

export async function getActiveScannerWatchlist(): Promise<ScannerWatchlistRow[]> {
  const sb = getSupabase();
  const now = new Date().toISOString();
  const { data } = await sb
    .from('scanner_watchlist')
    .select('*')
    .eq('active', true)
    .gte('expires_at', now);
  return (data ?? []) as ScannerWatchlistRow[];
}

export async function resetScannerWatchlistStreak(ticker: string): Promise<void> {
  const sb = getSupabase();
  await sb.from('scanner_watchlist')
    .update({ consecutive_wins: 0 })
    .eq('ticker', ticker.toUpperCase());
}

export async function upsertHeartbeat(payload: HeartbeatPayload): Promise<void> {
  try {
    const sb = getSupabase();
    const { error } = await sb.from('system_heartbeats').upsert({
      id: 'auto-trader',
      last_seen_at: new Date().toISOString(),
      status: payload.status,
      ib_connected: payload.ibConnected,
      active_trades: payload.activeTrades,
      last_cycle_result: payload.lastCycleResult,
      last_cycle_at: payload.lastCycleAt,
      run_count: payload.runCount,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'id' });
    if (error) {
      console.error(`[Supabase] upsertHeartbeat failed: ${error.message}`);
    }
  } catch (err) {
    console.error(`[Supabase] upsertHeartbeat threw:`, err instanceof Error ? err.message : err);
  }
}
