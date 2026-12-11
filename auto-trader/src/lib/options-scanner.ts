/**
 * Options Wheel Scanner
 *
 * Runs the morning options scan against the watchlist.
 * Applies 14 entry gates and generates trade tickets
 * for qualifying put-selling opportunities.
 *
 * Entry gates (in order):
 *   0.  Time-of-day — skip first 30 min after open (wide spreads)
 *   1.  Bear market gate — SPY vs SMA200; applies conservative params in bear mode
 *   1.5 Duplicate ticker guard — no stacking puts on the same ticker
 *   2.  Position limit — max 12 open puts (6 in high-VIX)
 *   3.  Min stock price (default $20)
 *   3.2 Dip detection + Bollinger Bands — dip ≥5% from 20d high; SMA20 ± 2σ
 *   3.5 Stock trend — must be above 50-day SMA and not down >20% in 3 months
 *   3.6 Beta filter — skip high-beta (>1.5) stocks
 *   4.  Earnings blackout — skip if earnings within 7 days
 *   4.2 Fundamental quality — grade A-F from Finnhub metrics; skip D/F
 *   4.5 News sentiment — block on red-flag headlines or score < -0.3
 *   4.6 Sector concentration — max 2 open put positions per sector
 *   4.7 Bear mode sector filter — only defensive sectors in bear mode
 *   5.  RSI oversold + recovering (< 38, turning up) — soft signal, affects conviction
 *   6.  Options chain — fetches best put at VIX-tiered delta target:
 *       • VIX>30 + stock near 200 DMA (within 5%): 0.35 delta (max aggression on quality names)
 *       • VIX 25-30 or bear mode: 0.20 delta (STABLE) / 0.15 delta (others)
 *       • Normal market: tier override / RSI conviction / auto-tuned default
 *   6a. SMA20 strike floor — strike must be at/below 20-day SMA
 *   6b. Probability of profit — must be ≥ 75% OTM
 *   6.5 Liquidity — bid-ask spread < 30% of mid; must have a real bid
 *   7.  Premium yield — ≥1.5%/month regular; ≥5% leveraged ETFs
 *   8.  Capital sufficiency — must cover full strike × 100 in cash
 *   9.  IV Rank ≥ 50 (range-bound stocks allowed at ≥25)
 *   9.5 IV spike filter — sudden >20pt IV jump = news event, skip
 */

import { getSupabase, createAutoTradeEvent, loadConfig } from './supabase.js';
import { ACTIVE_STATUSES } from '../../../shared/trade-status-sets.js';
import { getOptionsChain, type OptionGreeks, type ExpiryConstraints } from './options-chain.js';
import { isConnected, placeOptionsOrder, getDefaultAccount, getPaperConnection } from '../ib-connection.js';
import { fetchDailyBars, fetchQuote, sma as calcSma, estimateHistoricalVol } from './yahoo-finance.js';
import { getFundamentalGrade } from './fundamental-grader.js';

import { finnhubFetch, FINNHUB_KEY } from './finnhub.js';
import {
  WHEEL_PUT_UNIVERSE, WHEEL_ETFS, WHEEL_INDEX_ETFS, WHEEL_DEFAULT_TIER, WHEEL_MAX_EXPOSURE_PCT,
  WHEEL_MAX_PER_SECTOR_PCT, WHEEL_SECTOR_OVERRIDES, getWheelExposure, getWheelShareLots, perNameCap,
  wheelSectorFor, sectorRoom, isWheelQualityTicker, refreshWheelQualityDemotions, getDemotedQualityTickers,
  isRth, etParts, etDaysUntil, bearModeContracts, liquiditySpreadPct, fetchNextEarnings,
} from './wheel-policy.js';

// ── Constants ────────────────────────────────────────────
const MIN_STOCK_PRICE = 20;
const MIN_PREMIUM_YIELD_PCT = 1.5;        // at least 1.5% of strike per 30 days (regular stocks)
const MIN_PREMIUM_YIELD_INDEX_ETF = 1.2;  // index ETFs (VPU/VYM/VIG): lower floor — assignment is a feature
const MIN_PREMIUM_YIELD_LEVERAGED = 5.0;  // leveraged ETFs must hit 5% monthly (their whole point)
const DIP_ENTRY_BONUS_THRESHOLD = 5;      // stock dropped ≥5% from recent high = premium entry
const MIN_IV_RANK = 50;                    // only sell when premium is elevated
const MIN_IV_RANK_RANGE_BOUND = 25;        // lower bar for range-bound stocks (steady chop = sell regardless)
const RANGE_BOUND_BAND_PCT = 25;           // stock stayed within ±25% of midpoint over 12m = range-bound
const RSI_OVERSOLD = 38;                   // RSI threshold for oversold
const DELTA_TARGET_NORMAL = 0.30;          // target 30-delta (0.20–0.40 window) for more premium
const DELTA_TARGET_HIGH_CONVICTION = 0.35; // nudge to 35-delta when RSI oversold + IV elevated
const DELTA_TARGET_LEVERAGED = 0.18;       // leveraged ETFs: 18-delta = ~82% prob OTM (higher vol needs more cushion)
const MAX_POSITIONS_NORMAL = 12;           // max concurrent open options puts (scaled for $1M paper capital)
const MAX_POSITIONS_HIGH_VIX = 6;          // VIX > 25 — half positions in stress
const EARNINGS_BLACKOUT_DAYS = 7;
const IV_SPIKE_THRESHOLD = 20;             // points — sudden IV jump = news event
const RED_DAY_THRESHOLD_PCT = 3;           // single-session drop ≥3% = red day entry (influencer: elevated IV, lower price)
const MIN_PROB_PROFIT = 75;                // minimum 75% OTM probability (video: 80-90%, we set 75 as floor)
const VIX_SPIKE_MIN_PROB_PROFIT = 60;      // VIX-spike + 200 DMA mode: accept higher assignment risk (0.35δ → ~65% OTM)
const MAX_SPREAD_PCT = 0.30;               // bid-ask spread must be < 30% of mid
const MIN_SENTIMENT_SCORE = -0.3;          // block if Finnhub bearish score < this
const NEWS_LOOKBACK_DAYS = 7;              // check news from last N days
const MAX_SECTOR_POSITIONS = 5;            // max concurrent positions in same sector
const MAX_BETA = 1.5;                      // skip high-beta stocks for put selling
const STOCK_TREND_SMA_DAYS = 50;           // stock must be above its own 50-day SMA
const MAX_STOCK_DECLINE_3M_PCT = 12;       // skip if stock down >12% in 3 months
const MARKET_OPEN_BUFFER_MS = 30 * 60_000; // don't trade in first 30 min after open

// Market discount gate — skip if stock is within this % of its 52-week high.
// Near all-time-highs = expensive entry, thin margin of safety, don't sell puts into euphoria.
// Exception: if dipEntry is already true, the stock has already corrected — allow.
const MAX_PCT_FROM_52W_HIGH = 5; // block if within 5% of 52-week high

// Extended DTE when fear is high — collect more premium when IV is elevated.
// Normal: 30-45 DTE. High-IV: 60 DTE for ~1.8× premium at ~1.4× capital tie-up.
const HIGH_IV_RANK_DTE = 60;       // target DTE when IV rank is very elevated
const HIGH_IV_RANK_DTE_THRESHOLD = 70; // IV rank floor for extended DTE

// Bear/elevated-VIX mode — conservative params when SPY < SMA200 or VIX 25-30
const BEAR_DELTA_TARGET = 0.15;            // 15-delta puts — used in bear mode for non-STABLE names
// VIX-spike + 200 DMA proximity → override to 0.35 delta (quality names at support = aggressive entry)
const VIX_SPIKE_THRESHOLD = 30;           // VIX > 30 = spike; trigger max aggression on quality names
const VIX_ELEVATED_THRESHOLD = 25;        // VIX 25-30 = elevated; use bear-mode conservative deltas
const BEAR_DTE_TARGET = 21;               // shorter expiry
const BEAR_POSITION_SIZE_FACTOR = 0.5;     // half size
const BEAR_DEFENSIVE_SECTORS = [           // only these sectors in bear mode
  'Consumer Staples', 'Utilities', 'Health Care', 'Financials',
];

// Hard stops — one headline is enough (existential / regulatory)
const RED_FLAG_HARD = [
  'sec investigation', 'doj', 'department of justice',
  'chapter 11', 'chapter 7', 'going concern', 'delisting',
  'fda rejection', 'restatement', 'accounting irregularit',
  'whistleblower', 'ponzi', 'subpoena',
];
// Soft stops — require 2+ headlines to avoid incidental mentions on large caps.
// 'fraud' moved here because AMZN/GOOGL regularly appear in headlines about
// marketplace/ad fraud by third parties — one mention is not company-level risk.
const RED_FLAG_SOFT = [
  'fraud', 'bankruptcy', 'class action', 'recall', 'ceo resign', 'cfo resign',
  'tariff', 'trade war', 'import duty', 'trade dispute',
];
// Payment/security companies sell fraud prevention — those headlines are product news.
const BENIGN_FRAUD = /anti-fraud|fraud (protection|prevention|detection|defen[cs]e|intelligence|tools?|solutions?|attempts|risk)|(fight|fighting|combat|combating|prevent|preventing|stop|stopping|detect|detecting) fraud|safe from fraud/;
// Multi-story roundups ("Top Midday Stories: A…; B…", "…: Stock Market Today") pair one
// company's name with another's headline.
const DIGEST_HEADLINE = /top (midday |morning |afternoon )?stories|stock market today|;/;
const NAME_ALIASES: Record<string, string[]> = {
  GOOGL: ['google'], META: ['facebook', 'instagram'], JPM: ['jpmorgan', 'jp morgan'],
  BAC: ['bofa'], JNJ: ['j&j'], TSM: ['tsmc'], KO: ['coke'],
};
const GENERIC_NAME_WORDS = new Set(['bank', 'home', 'taiwan', 'american', 'united', 'general', 'international', 'first', 'the']);
const companyNameCache = new Map<string, string[]>();

// ── Types ────────────────────────────────────────────────

export interface OptionsTradeTicket {
  ticker: string;
  currentPrice: number;
  signal: 'SELL_PUT' | 'SELL_CALL';
  strike: number;
  expiry: string;           // YYYYMMDD
  expiryFormatted: string;  // e.g. "Jan 31"
  daysToExpiry: number;
  premium: number;          // per share (bid price — conservative fill estimate)
  premiumTotal: number;     // premium × 100 (per contract)
  netPrice: number;         // strike - premium (effective cost if assigned)
  capitalRequired: number;  // strike × 100
  delta: number;
  ivRank: number | null;
  probProfit: number;
  annualYield: number;
  contracts: number;         // 1–3 based on conviction
  leverageFactor: number;    // 1 = regular stock, 2 = 2x ETF, 3 = 3x ETF
  dipEntry: boolean;         // true = stock dipped ≥5% from recent high = premium entry
  bbLower: number | null;    // Bollinger Band lower band (SMA20 - 2σ)
  bbUpper: number | null;    // Bollinger Band upper band (SMA20 + 2σ)
  bbSignal: 'at_lower' | 'near_lower' | null; // timing: at/near lower BB = prime entry
  rsiOversold: boolean;      // RSI < threshold and turning up
  checksPassedCount: number;
  checksDetail: Record<string, boolean | string>;
  bearMode: boolean;        // true = bear market conservative params applied
}

type WatchlistTier = 'STABLE' | 'GROWTH' | 'HIGH_VOL';

interface WatchlistEntry {
  ticker: string;
  min_price: number | null;
  notes: string | null;
  tier: WatchlistTier;
  is_index_etf: boolean;
  sector: string | null;
}

/**
 * Per-tier scanner thresholds.
 * STABLE   = blue-chip / dividend stocks → lower IV req, tighter delta, more contracts allowed
 * GROWTH   = quality large-cap tech     → standard rules
 * HIGH_VOL = high-beta / momentum       → higher IV floor, tighter delta (further OTM), 1 contract max
 */
const TIER_CONFIG: Record<WatchlistTier, {
  maxBeta: number;
  minIvRankOverride: number | null; // null = use auto-tuned ctx.minIvRank
  deltaTarget: number | null;       // null = use auto-tuned ctx.deltaTarget
  minProbProfit: number;
  maxContracts: number;
}> = {
  STABLE: {
    maxBeta: 1.2,
    minIvRankOverride: 35,   // sell premium even at lower IV — stable names don't spike often
    deltaTarget: 0.25,       // tighter = more margin of safety
    minProbProfit: 70,       // 70% floor (vs 75% default) — stable stocks move less
    maxContracts: 2,
  },
  GROWTH: {
    maxBeta: 1.8,
    minIvRankOverride: null, // use auto-tuned value (default 50)
    deltaTarget: null,       // use auto-tuned value (default 0.30)
    minProbProfit: 72,
    maxContracts: 1,
  },
  HIGH_VOL: {
    maxBeta: 2.5,
    minIvRankOverride: 60,   // only sell when premium is genuinely elevated
    deltaTarget: 0.20,       // further OTM — more cushion for volatile names
    minProbProfit: 75,       // strictest floor
    maxContracts: 1,
  },
};

/** Parse leverage factor from watchlist notes field. Format: "Nx|Description" */
function parseLeverageFactor(notes: string | null): number {
  if (!notes) return 1;
  const m = notes.match(/^(\d+)x\|/);
  return m ? parseInt(m[1]) : 1;
}

/** Map a date to its ISO week key (Monday-start) for expiry concentration tracking. */
function expiryWeekKey(dateStr: string): string {
  const d = new Date(dateStr);
  const day = d.getUTCDay();
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() - ((day + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

/** Convert YYYYMMDD to ISO date string. */
function expiryToIso(yyyymmdd: string): string {
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

interface ScanContext {
  spyAboveSma200: boolean;
  bearMode: boolean;           // true when SPY < SMA200 — applies conservative params
  vix: number;
  openPutCount: number;
  openTickerSet: Set<string>;  // tickers with existing open puts (prevent duplicates)
  deployedCapitalByTicker: Map<string, number>;
  sectorByTicker: Map<string, string>;
  openCountBySector: Map<string, number>;
  openExpiryWeekCount: Map<string, number>; // ISO week key → count of open positions expiring that week
  freeCapital: number;
  minIvRank: number;           // auto-tuned: minimum IV rank floor (default 50)
  deltaTarget: number;         // auto-tuned: base delta target for put selection (default 0.30)
}

const MAX_POSITIONS_SAME_EXPIRY_WEEK = 3;

// ── Finnhub Helpers ──────────────────────────────────────

async function getStockQuote(ticker: string): Promise<{ price: number; change: number; pctChange: number } | null> {
  const data = await finnhubFetch<{ c: number; d: number; dp: number }>(
    `https://finnhub.io/api/v1/quote?symbol=${ticker}&token=${FINNHUB_KEY}`
  );
  if (!data?.c) return null;
  return { price: data.c, change: data.d ?? 0, pctChange: data.dp ?? 0 };
}

async function getRSI(ticker: string): Promise<{ rsi: number; prevRsi: number } | null> {
  const basic = await finnhubFetch<{ rsi?: number[] }>(
    `https://finnhub.io/api/v1/indicator?symbol=${ticker}&resolution=D&from=${Math.floor(Date.now() / 1000) - 86400 * 60}&to=${Math.floor(Date.now() / 1000)}&indicator=rsi&timeperiod=14&token=${FINNHUB_KEY}`
  );
  if (!basic?.rsi || basic.rsi.length < 2) return null;
  const arr = basic.rsi.filter(v => v != null && v > 0);
  if (arr.length < 2) return null;
  return { rsi: arr[arr.length - 1], prevRsi: arr[arr.length - 2] };
}

/**
 * MACD trend signal for a ticker.
 * Bullish: MACD histogram turning positive (MACD line crossing above signal line).
 * Bearish: histogram turning negative.
 * Returns null if data unavailable (non-blocking — MACD is a soft signal).
 */
async function getMACD(ticker: string): Promise<{ bullish: boolean; histogram: number; histPrev: number } | null> {
  const data = await finnhubFetch<{ macd?: number[]; macdSignal?: number[]; macdHist?: number[] }>(
    `https://finnhub.io/api/v1/indicator?symbol=${ticker}&resolution=D&from=${Math.floor(Date.now() / 1000) - 86400 * 90}&to=${Math.floor(Date.now() / 1000)}&indicator=macd&fastperiod=12&slowperiod=26&signalperiod=9&token=${FINNHUB_KEY}`
  );
  const hist = data?.macdHist?.filter(v => v != null);
  if (!hist || hist.length < 2) return null;
  const histogram = hist[hist.length - 1];
  const histPrev  = hist[hist.length - 2];
  // Bullish: histogram is positive AND rising (momentum improving)
  const bullish = histogram > 0 && histogram > histPrev;
  return { bullish, histogram, histPrev };
}

/** Finnhub's VIX quote is all zeros without a CFD-index subscription, so read ^VIX from Yahoo. */
async function getVix(): Promise<number> {
  const bars = await fetchDailyBars('^VIX', '5d');
  const last = bars?.[bars.length - 1]?.close;
  return last != null && last > 0 ? last : 20;
}

async function getSpySma200(): Promise<{ price: number; sma200: number } | null> {
  const bars = await fetchDailyBars('SPY', '1y');
  if (!bars || bars.length < 200) return null;
  const closes = bars.map(b => b.close);
  const sma200 = calcSma(closes, 200);
  if (sma200 === null) return null;
  return { price: closes[closes.length - 1], sma200 };
}

// ── Market Hours ─────────────────────────────────────────

/** 10:00–16:00 ET on weekdays: past the first 30-min volatility window, before the close. */
export function isPastOpeningWindow(now: Date = new Date()): boolean {
  return isRth(now) && etParts(now).minutes >= 10 * 60;
}

// ── Stock Trend ───────────────────────────────────────────

interface StockTrendResult {
  aboveSma50: boolean;
  sma50: number;
  price: number;
  change3m: number;  // % change over last 3 months
}

async function getStockTrend(ticker: string): Promise<StockTrendResult | null> {
  const bars = await fetchDailyBars(ticker, '6mo');
  if (!bars || bars.length < 50) return null;
  const closes = bars.map(b => b.close);
  const price = closes[closes.length - 1];
  const sma50 = calcSma(closes, 50);
  if (sma50 === null) return null;
  const price3mAgo = closes[Math.max(0, closes.length - 63)]; // ~63 trading days = 3 months
  const change3m = price3mAgo > 0 ? ((price - price3mAgo) / price3mAgo) * 100 : 0;
  return { aboveSma50: price > sma50, sma50, price, change3m };
}

// ── Range-Bound Detection ────────────────────────────────
// A range-bound stock oscillates within a tight band — ideal for wheel selling
// even when IV rank is below our normal threshold.

async function isRangeBound(ticker: string): Promise<{ rangeBound: boolean; bandPct: number }> {
  const bars = await fetchDailyBars(ticker, '1y');
  if (!bars || bars.length < 100) return { rangeBound: false, bandPct: 0 };

  const yearHigh = Math.max(...bars.map(b => b.high));
  const yearLow  = Math.min(...bars.map(b => b.low));
  const midpoint = (yearHigh + yearLow) / 2;
  if (midpoint === 0) return { rangeBound: false, bandPct: 0 };

  const bandPct = ((yearHigh - yearLow) / midpoint) * 100;
  return { rangeBound: bandPct <= RANGE_BOUND_BAND_PCT, bandPct };
}

// ── Beta ──────────────────────────────────────────────────

async function getStockMetrics(ticker: string): Promise<{ beta: number | null; high52w: number | null }> {
  const q = await fetchQuote(ticker);
  return {
    beta:    q?.beta    ?? null,
    high52w: q?.high52w ?? null,
  };
}

// ── News & Sentiment ─────────────────────────────────────

interface NewsSentimentResult {
  bullishPct: number;
  bearishPct: number;
  score: number;           // bullishPct - bearishPct, range -1 to 1
  articlesCount: number;
  redFlagFound: boolean;
  redFlagReason: string | null;
}

async function getNewsSentiment(ticker: string): Promise<NewsSentimentResult> {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - NEWS_LOOKBACK_DAYS * 86400_000).toISOString().slice(0, 10);

  const [sentiment, news] = await Promise.all([
    finnhubFetch<{
      sentiment?: { bullishPercent?: number; bearishPercent?: number };
      buzz?: { articlesInLastWeek?: number };
    }>(`https://finnhub.io/api/v1/news-sentiment?symbol=${ticker}&token=${FINNHUB_KEY}`),
    finnhubFetch<Array<{ headline?: string; summary?: string }>>(
      `https://finnhub.io/api/v1/company-news?symbol=${ticker}&from=${from}&to=${to}&token=${FINNHUB_KEY}`
    ),
  ]);

  const bullishPct = sentiment?.sentiment?.bullishPercent ?? 0.5;
  const bearishPct = sentiment?.sentiment?.bearishPercent ?? 0.5;
  const score = bullishPct - bearishPct;
  const articlesCount = sentiment?.buzz?.articlesInLastWeek ?? (news?.length ?? 0);

  // Scan headlines only (not summaries — large caps always have incidental mentions).
  // Finnhub company-news includes market roundups and other companies' stories, so a
  // keyword only counts when the headline names this company.
  let redFlagFound = false;
  let redFlagReason: string | null = null;
  const softHits = new Map<string, number>();
  let names: string[] | null | undefined;
  for (const article of news ?? []) {
    const raw = article.headline ?? '';
    const headline = raw.toLowerCase();
    const hard = RED_FLAG_HARD.find(kw => headline.includes(kw));
    let soft = hard ? undefined : RED_FLAG_SOFT.find(kw => headline.includes(kw));
    if (soft === 'fraud' && BENIGN_FRAUD.test(headline)) soft = undefined;
    if (!hard && !soft) continue;
    if (DIGEST_HEADLINE.test(headline)) continue;
    if (names === undefined) names = await getCompanyNames(ticker);
    if (!headlineNamesCompany(raw, ticker, names)) continue;
    if (hard) { redFlagFound = true; redFlagReason = hard; break; }
    softHits.set(soft!, (softHits.get(soft!) ?? 0) + 1);
  }
  if (!redFlagFound) {
    for (const [kw, count] of softHits) {
      if (count >= 2) { redFlagFound = true; redFlagReason = kw; break; }
    }
  }

  return { bullishPct, bearishPct, score, articlesCount, redFlagFound, redFlagReason };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `names` null = profile lookup failed → count every hit (old strict behaviour). */
function headlineNamesCompany(headline: string, ticker: string, names: string[] | null): boolean {
  if (!names) return true;
  if (new RegExp(`(^|[^A-Za-z])${escapeRe(ticker)}([^A-Za-z]|$)`).test(headline)) return true;
  const lower = headline.toLowerCase();
  return names.some(n => new RegExp(`(^|[^a-z])${escapeRe(n)}([^a-z]|$)`).test(lower));
}

/** Lowercase name forms a headline would use for this company ("Amazon.com Inc" → ["amazon"]). */
async function getCompanyNames(ticker: string): Promise<string[] | null> {
  const cached = companyNameCache.get(ticker);
  if (cached) return cached;
  const data = await finnhubFetch<{ name?: string }>(
    `https://finnhub.io/api/v1/stock/profile2?symbol=${ticker}&token=${FINNHUB_KEY}`
  );
  if (!data) return null;
  // ETFs have no profile name: only headlines naming the ticker itself count.
  if (!data.name) { companyNameCache.set(ticker, []); return []; }
  const core = data.name.toLowerCase()
    .replace(/\.com\b/g, '')
    .replace(/[,.]/g, ' ')
    .replace(/\b(inc|corp|corporation|co|company|ltd|plc|holdings?|group|nv|sa|ag|class [a-c])\b/g, ' ')
    .replace(/&\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const names = new Set(NAME_ALIASES[ticker] ?? []);
  if (core.length >= 3) names.add(core);
  const first = core.split(' ')[0];
  if (first && first.length >= 4 && !GENERIC_NAME_WORDS.has(first)) names.add(first);
  const result = [...names];
  companyNameCache.set(ticker, result);
  return result;
}

// ── Sector Profile ────────────────────────────────────────

const sectorCache = new Map<string, string>();

async function getStockSector(ticker: string): Promise<string> {
  if (sectorCache.has(ticker)) return sectorCache.get(ticker)!;
  const data = await finnhubFetch<{ finnhubIndustry?: string }>(
    `https://finnhub.io/api/v1/stock/profile2?symbol=${ticker}&token=${FINNHUB_KEY}`
  );
  const sector = data?.finnhubIndustry ?? 'Unknown';
  sectorCache.set(ticker, sector);
  return sector;
}

/** Sector used by the wheel's dollar sector cap; null = exempt. */
async function wheelSector(ticker: string): Promise<string | null> {
  const t = ticker.toUpperCase();
  if (WHEEL_INDEX_ETFS.has(t) || WHEEL_SECTOR_OVERRIDES[t]) return wheelSectorFor(t, null);
  return wheelSectorFor(t, await getStockSector(t));
}

// ── Quality re-check for held names ───────────────────────

let _lastQualityReviewDay = '';

/**
 * Once a day (weekdays from 9:45 ET), re-check every quality name the wheel is exposed to
 * (assigned shares or an open put/call) against the gates a new put must pass: fundamentals
 * D/F, or a hard news red flag. Results go to wheel_quality_reviews; repeated failures demote
 * the name to off-list handling (isDemotedByReviews). Missing data skips the day — it never
 * counts as a failure.
 */
export async function reviewHeldQualityNames(): Promise<void> {
  const { ymd: today, minutes, weekday } = etParts();
  if (_lastQualityReviewDay === today || weekday < 1 || weekday > 5 || minutes < 9 * 60 + 45) return;
  const sb = getSupabase();
  await refreshWheelQualityDemotions();
  const before = new Set(getDemotedQualityTickers());

  const [{ data: optionRows, error: rowsErr }, { data: doneRows, error: doneErr }] = await Promise.all([
    sb.from('paper_trades').select('ticker').in('mode', ['OPTIONS_PUT', 'OPTIONS_CALL']).in('status', [...ACTIVE_STATUSES]),
    sb.from('wheel_quality_reviews').select('ticker').eq('review_date', today),
  ]);
  if (rowsErr || doneErr) {
    console.warn(`[WheelQuality] review skipped: ${(rowsErr ?? doneErr)?.message}`);
    return;
  }
  let lots: Awaited<ReturnType<typeof getWheelShareLots>>;
  try {
    lots = await getWheelShareLots();
  } catch (err) {
    console.warn(`[WheelQuality] review skipped: IB positions unavailable (${err instanceof Error ? err.message : err})`);
    return;
  }
  const done = new Set((doneRows ?? []).map((r: { ticker: string }) => r.ticker.toUpperCase()));
  const held = new Set([
    ...(optionRows ?? []).map((r: { ticker: string }) => r.ticker.toUpperCase()),
    ...lots.map(l => l.ticker),
  ]);

  let complete = true;
  for (const t of held) {
    if (!WHEEL_PUT_UNIVERSE.has(t) || WHEEL_ETFS.has(t) || done.has(t)) continue;
    const f = await getFundamentalGrade(t);
    if (Object.keys(f.breakdown).length === 0) {
      console.warn(`[WheelQuality] ${t}: fundamentals unavailable — no review today`);
      complete = false;
      continue;
    }
    const news = await getNewsSentiment(t);
    const redFlag = news.redFlagFound && RED_FLAG_HARD.includes(news.redFlagReason ?? '') ? news.redFlagReason : null;
    const passed = f.grade !== 'D' && f.grade !== 'F' && !redFlag;
    const { error } = await sb.from('wheel_quality_reviews').upsert({
      ticker: t, review_date: today, passed,
      fundamental_grade: f.grade, fundamental_score: f.score, red_flag: redFlag,
    });
    if (error) {
      console.warn(`[WheelQuality] ${t}: could not save review (${error.message})`);
      complete = false;
      continue;
    }
    console.log(`[WheelQuality] ${t}: ${passed ? 'pass' : 'FAIL'} — fundamentals ${f.grade}(${f.score})${redFlag ? `, red flag "${redFlag}"` : ''}`);
  }
  if (complete) _lastQualityReviewDay = today;

  await refreshWheelQualityDemotions();
  const after = new Set(getDemotedQualityTickers());
  for (const t of after) {
    if (before.has(t)) continue;
    createAutoTradeEvent({
      ticker: t, event_type: 'warning', action: 'proceeding', source: 'scanner', mode: 'OPTIONS_PUT',
      message: `${t} removed from the wheel quality list after failing 3 daily reviews in a row (fundamentals or a hard news red flag). Now handled as off-list: no new puts, losing puts are bought back, and shares more than 15% below cost exit through a 25-delta call.`,
      metadata: { reason: 'wheel_quality_demoted' },
    }).catch(() => {});
  }
  for (const t of before) {
    if (after.has(t)) continue;
    createAutoTradeEvent({
      ticker: t, event_type: 'info', action: 'proceeding', source: 'scanner', mode: 'OPTIONS_PUT',
      message: `${t} restored to the wheel quality list after passing 3 daily reviews in a row.`,
      metadata: { reason: 'wheel_quality_restored' },
    }).catch(() => {});
  }
}

// ── Earnings Date Daily Cache ─────────────────────────────
// Keyed by ticker, reset once per calendar day. Avoids re-fetching earnings
// on the 1:30 PM re-scan (105 tickers × 1 call each = 105 saved Finnhub hits).
// API failures are not cached so the next scan retries.
let earningsCacheDate = '';
const earningsCache = new Map<string, { ymd: string | null }>();

async function getEarningsDateCached(ticker: string): Promise<{ ymd: string | null } | null> {
  const today = etParts().ymd;
  if (earningsCacheDate !== today) {
    earningsCacheDate = today;
    earningsCache.clear();
  }
  if (earningsCache.has(ticker)) return earningsCache.get(ticker)!;
  const result = await fetchNextEarnings(ticker);
  if (result) earningsCache.set(ticker, result);
  return result;
}

// ── IV Spike Detection ────────────────────────────────────

async function checkIvSpike(ticker: string, currentIv: number): Promise<{ spiked: boolean; delta: number }> {
  const sb = getSupabase();
  const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);

  const { data } = await sb
    .from('options_iv_history')
    .select('iv')
    .eq('ticker', ticker)
    .lte('date', yesterday)
    .order('date', { ascending: false })
    .limit(1);

  if (!data?.length) return { spiked: false, delta: 0 };
  const prevIv = data[0].iv as number;
  const delta = currentIv - prevIv;
  return { spiked: delta >= IV_SPIKE_THRESHOLD, delta };
}

function formatExpiry(yyyymmdd: string): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = parseInt(yyyymmdd.slice(4, 6), 10) - 1;
  const d = parseInt(yyyymmdd.slice(6, 8), 10);
  return `${months[m]} ${d}`;
}

function daysToExpiryFromStr(yyyymmdd: string): number {
  const y = parseInt(yyyymmdd.slice(0, 4), 10);
  const m = parseInt(yyyymmdd.slice(4, 6), 10) - 1;
  const d = parseInt(yyyymmdd.slice(6, 8), 10);
  return Math.ceil((new Date(y, m, d).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
}

// ── IV Rank Helpers ──────────────────────────────────────

/**
 * Stores today's IV reading; returns the IV rank based on stored history.
 * IV rank = (current IV - 52w low) / (52w high - 52w low) * 100
 */
/** Read the most recently stored IV rank for a ticker — used for DTE selection before the chain call. */
async function getStoredIvRank(ticker: string): Promise<number | null> {
  const sb = getSupabase();
  const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { data } = await sb
    .from('options_iv_history')
    .select('iv')
    .eq('ticker', ticker)
    .gte('date', yearAgo)
    .order('date', { ascending: false });
  if (!data || data.length < 10) return null;
  const ivs = data.map(r => r.iv as number);
  const current = ivs[0];
  const min = Math.min(...ivs);
  const max = Math.max(...ivs);
  if (max === min) return 50;
  return Math.round(((current - min) / (max - min)) * 100);
}

async function getIvRank(ticker: string, currentIv: number): Promise<number | null> {
  const sb = getSupabase();
  const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // Upsert today's IV reading
  const today = new Date().toISOString().slice(0, 10);
  await sb.from('options_iv_history').upsert(
    { ticker, date: today, iv: currentIv },
    { onConflict: 'ticker,date' }
  );

  // Get min/max over last year
  const { data } = await sb
    .from('options_iv_history')
    .select('iv')
    .eq('ticker', ticker)
    .gte('date', yearAgo);

  if (!data || data.length < 10) return null; // not enough history yet

  const ivs = data.map(r => r.iv as number);
  const min = Math.min(...ivs);
  const max = Math.max(...ivs);
  if (max === min) return 50; // no range yet
  return Math.round(((currentIv - min) / (max - min)) * 100);
}

// ── Build Scan Context ───────────────────────────────────

/** Null when SPY daily bars are unavailable — the bull/bear regime can't be determined. */
async function buildScanContext(
  freeCapital: number,
  minIvRank: number,
  deltaTarget: number,
): Promise<ScanContext | null> {
  const sb = getSupabase();
  const [spyData, vix, openPositions] = await Promise.all([
    getSpySma200(),
    getVix(),
    sb.from('paper_trades')
      .select('ticker, mode, position_size, option_expiry')
      .eq('mode', 'OPTIONS_PUT')
      .in('status', [...ACTIVE_STATUSES]),
  ]);
  if (!spyData) return null;

  const sectorByTicker = new Map<string, string>();
  const openCountBySector = new Map<string, number>();
  const deployedByTicker = new Map<string, number>();

  // Populate sector map for open positions
  const openTickers = [...new Set((openPositions.data ?? []).map(p => p.ticker))];
  await Promise.all(openTickers.map(async t => {
    const sector = await getStockSector(t);
    sectorByTicker.set(t, sector);
    openCountBySector.set(sector, (openCountBySector.get(sector) ?? 0) + 1);
  }));

  const openExpiryWeekCount = new Map<string, number>();
  for (const pos of openPositions.data ?? []) {
    deployedByTicker.set(pos.ticker, (deployedByTicker.get(pos.ticker) ?? 0) + (pos.position_size ?? 0));
    if (pos.option_expiry) {
      const wk = expiryWeekKey(pos.option_expiry);
      openExpiryWeekCount.set(wk, (openExpiryWeekCount.get(wk) ?? 0) + 1);
    }
  }

  const spyAboveSma200 = spyData.price > spyData.sma200;
  const openTrades = (openPositions.data ?? []).filter(p => p.mode === 'OPTIONS_PUT');

  return {
    spyAboveSma200,
    bearMode: !spyAboveSma200,
    vix,
    openPutCount: openTrades.length,
    openTickerSet: new Set(openTrades.map(p => p.ticker)),
    deployedCapitalByTicker: deployedByTicker,
    sectorByTicker,
    openCountBySector,
    openExpiryWeekCount,
    freeCapital,
    minIvRank,
    deltaTarget,
  };
}

// ── Check One Stock ──────────────────────────────────────

async function checkStock(
  ticker: string,
  minPrice: number | null,
  ctx: ScanContext,
  leverageFactor = 1,
  tier: WatchlistTier = 'GROWTH',
  isIndexEtf = false,
  prefetchedSector?: string | null,
): Promise<OptionsTradeTicket | { ticker: string; skipped: true; reason: string }> {
  const tierCfg = TIER_CONFIG[tier];
  const checks: Record<string, boolean | string> = {};

  // Check 0: Time-of-day gate — skip first 30 min after open (wide spreads, erratic pricing)
  if (!isPastOpeningWindow()) {
    return { ticker, skipped: true, reason: 'too_early_opening_30min' };
  }

  // Check 1: Bear market gate — in bear mode, only allow defensive sectors
  checks.bearMarketGate = ctx.spyAboveSma200 ? 'bull' : 'bear_mode_active';
  // Don't hard-block bear market — instead apply bear mode restrictions below

  // Check 1.5: Duplicate ticker guard — don't stack puts on same ticker
  if (ctx.openTickerSet.has(ticker)) {
    return { ticker, skipped: true, reason: 'duplicate_open_position' };
  }

  // Check 2: Position limit
  const maxPositions = ctx.vix >= VIX_ELEVATED_THRESHOLD ? MAX_POSITIONS_HIGH_VIX : MAX_POSITIONS_NORMAL;
  checks.positionLimit = ctx.openPutCount < maxPositions;
  if (ctx.openPutCount >= maxPositions) return { ticker, skipped: true, reason: 'max_positions' };

  // Get current price
  const quote = await getStockQuote(ticker);
  if (!quote) return { ticker, skipped: true, reason: 'no_price_data' };
  const { price, pctChange: todayPctChange } = quote;
  // Single-session red day: stock dropped ≥3% today = same IV spike rationale as cumulative dip.
  // Influencer insight: entering on a hard red day captures elevated same-day IV at a lower strike.
  const redDayEntry = todayPctChange <= -RED_DAY_THRESHOLD_PCT;

  // Check 3: Min price
  const effectiveMinPrice = minPrice ?? MIN_STOCK_PRICE;
  checks.minPrice = price >= effectiveMinPrice;
  if (price < effectiveMinPrice) return { ticker, skipped: true, reason: `price_too_low_${price.toFixed(0)}` };

  // Check 3.2: Dip detection + SMA20 + Bollinger Bands (shared candle fetch — zero extra API calls)
  // Dip entry (cumulative): stock dropped ≥5% from 20-day high = elevated IV, larger OTM cushion
  // Red day entry: stock dropped ≥3% in a single session = same-day IV spike (new gate, influencer insight)
  // Either qualifies as "any dip entry" and unlocks the same benefits: yield floor reduction,
  // 52w-high exemption, SMA20 floor exemption, and +1 contract conviction.
  // SMA20 = BB middle band; ±2σ gives lower/upper bands.
  // BB lower band touch = prime entry: stock oversold, IV elevated, bigger OTM cushion.
  let dipEntry = false;
  let sma20: number | null = null;
  let bbLower: number | null = null;
  let bbUpper: number | null = null;
  let bbSignal: 'at_lower' | 'near_lower' | null = null;
  try {
    const dipBars = await fetchDailyBars(ticker, '2mo');
    if (dipBars && dipBars.length >= 5) {
      const recentHigh = Math.max(...dipBars.slice(-20).map(b => b.high));
      const dipPct = ((recentHigh - price) / recentHigh) * 100;
      dipEntry = dipPct >= DIP_ENTRY_BONUS_THRESHOLD;
      // Either a cumulative 5%+ dip OR a same-session 3%+ red day qualifies as a dip entry
      const anyDipEntry = dipEntry || redDayEntry;
      checks.dipEntry = `${dipPct.toFixed(1)}%_from_20d_high${dipEntry ? '_CUM_DIP' : ''}${redDayEntry ? `_RED_DAY(${todayPctChange.toFixed(1)}%)` : ''}${anyDipEntry && !dipEntry ? '_DIP' : ''}`;
      dipEntry = anyDipEntry;
    } else if (redDayEntry) {
      dipEntry = true;
      checks.dipEntry = `red_day(${todayPctChange.toFixed(1)}%)_DIP`;
    }
    // SMA20 + Bollinger Bands (needs ≥ 20 closes)
    if (dipBars && dipBars.length >= 20) {
      const closes20 = dipBars.slice(-20).map(b => b.close);
      const mean = closes20.reduce((a, b) => a + b, 0) / 20;
      const variance = closes20.reduce((sum, v) => sum + (v - mean) ** 2, 0) / 20;
      const stdDev = Math.sqrt(variance);
      sma20 = mean;
      bbLower = mean - 2 * stdDev;
      bbUpper = mean + 2 * stdDev;
      if (price <= bbLower) bbSignal = 'at_lower';
      else if (price <= bbLower * 1.05) bbSignal = 'near_lower';
      checks.bollingerBand = `lower:${bbLower.toFixed(2)}_upper:${bbUpper.toFixed(2)}_signal:${bbSignal ?? 'none'}`;
    } else if (dipBars && dipBars.length >= 5) {
      const closes = dipBars.slice(-20).map(b => b.close);
      sma20 = closes.reduce((a, b) => a + b, 0) / closes.length;
    }
  } catch { /* non-blocking */ }

  // Check 3.5: Stock trend — must be above its own 50-day SMA and not down >20% in 3 months
  const trend = await getStockTrend(ticker);
  if (trend) {
    checks.stockTrend = `sma50:${trend.sma50.toFixed(0)}_3m:${trend.change3m.toFixed(1)}%_${trend.aboveSma50 ? 'above' : 'below'}`;
    if (!trend.aboveSma50) {
      return { ticker, skipped: true, reason: `below_sma50:${trend.sma50.toFixed(0)}` };
    }
    if (trend.change3m < -MAX_STOCK_DECLINE_3M_PCT) {
      return { ticker, skipped: true, reason: `down_${Math.abs(trend.change3m).toFixed(0)}pct_3m` };
    }
  }

  // Check 3.6: Beta filter — threshold is per-tier (STABLE=1.2, GROWTH=1.8, HIGH_VOL=2.5).
  // In VIX-spike mode (VIX > 30), realized betas inflate market-wide due to panic selling.
  // Relax STABLE cap from 1.2→1.5 so quality defensive names (JNJ, BAC, etc.) still qualify.
  // Leveraged ETFs are intentionally high-beta; they have dedicated delta/yield gates instead.
  const metrics = await getStockMetrics(ticker);
  const { beta, high52w } = metrics;
  const vixSpikeNow = ctx.vix > VIX_SPIKE_THRESHOLD;
  const effectiveMaxBeta = (vixSpikeNow && tier === 'STABLE') ? 1.5 : tierCfg.maxBeta;
  checks.beta = beta !== null ? `${beta.toFixed(2)} (${tier} cap: ${effectiveMaxBeta}${vixSpikeNow && tier === 'STABLE' ? '_relaxed' : ''})` : 'unknown';
  if (beta !== null && beta > effectiveMaxBeta && leverageFactor === 1) {
    return { ticker, skipped: true, reason: `high_beta:${beta.toFixed(2)}` };
  }

  // Check 3.7: Market discount gate — don't sell puts near 52-week highs.
  // Near-highs = expensive entry, thin margin of safety, collecting tiny premium for big tail risk.
  // Logic: if stock is within MAX_PCT_FROM_52W_HIGH of 52-week high AND it's not already in a dip,
  // skip — wait for a better entry. dipEntry overrides this (stock already corrected ≥5%).
  if (high52w !== null && high52w > 0 && !dipEntry) {
    const pctFromHigh = ((high52w - price) / high52w) * 100;
    checks.marketDiscount = `${pctFromHigh.toFixed(1)}%_from_52w_high_${high52w.toFixed(0)}`;
    if (pctFromHigh < MAX_PCT_FROM_52W_HIGH) {
      return { ticker, skipped: true, reason: `near_52w_high:${pctFromHigh.toFixed(1)}pct_from_${high52w.toFixed(0)}` };
    }
  } else {
    checks.marketDiscount = high52w !== null ? `dip_entry_exempt` : 'no_52w_data';
  }

  // Check 4: Earnings blackout — use daily cache to avoid re-fetching on 1:30 PM re-scan
  const earnings = await getEarningsDateCached(ticker);
  if (!earnings) return { ticker, skipped: true, reason: 'earnings_data_unavailable' };
  const earningsYmd = earnings.ymd;
  const daysToEarnings = earningsYmd ? etDaysUntil(earningsYmd) : 999;
  checks.earningsBlackout = daysToEarnings > EARNINGS_BLACKOUT_DAYS;
  if (daysToEarnings <= EARNINGS_BLACKOUT_DAYS) return { ticker, skipped: true, reason: `earnings_in_${daysToEarnings}d` };

  // Check 4.2: Fundamental quality — grade A-F from Finnhub metrics; skip D/F
  const fundamental = await getFundamentalGrade(ticker, isIndexEtf);
  checks.fundamentalGrade = `${fundamental.grade}(${fundamental.score})`;
  if (fundamental.grade === 'D' || fundamental.grade === 'F') {
    return { ticker, skipped: true, reason: `weak_fundamentals:${fundamental.grade}(${fundamental.score})` };
  }

  // Check 4.5: News sentiment — block on red-flag headlines or strongly negative sentiment
  const newsSentiment = await getNewsSentiment(ticker);
  checks.newsSentiment = newsSentiment.redFlagFound
    ? `red_flag:${newsSentiment.redFlagReason}`
    : `score:${newsSentiment.score.toFixed(2)}`;
  if (newsSentiment.redFlagFound) {
    return { ticker, skipped: true, reason: `news_red_flag:${newsSentiment.redFlagReason}` };
  }
  if (newsSentiment.score < MIN_SENTIMENT_SCORE) {
    return { ticker, skipped: true, reason: `negative_sentiment:${newsSentiment.score.toFixed(2)}` };
  }

  // Check 4.6: Sector concentration — use pre-fetched sector from DB when available,
  // falling back to Finnhub only when the watchlist didn't have it stored.
  const sector = prefetchedSector != null
    ? (sectorCache.set(ticker, prefetchedSector), prefetchedSector)
    : await getStockSector(ticker);
  const sectorCount = ctx.openCountBySector.get(sector) ?? 0;
  checks.sectorConcentration = `${sector}(${sectorCount}/${MAX_SECTOR_POSITIONS})`;
  if (sectorCount >= MAX_SECTOR_POSITIONS) {
    return { ticker, skipped: true, reason: `sector_limit:${sector}` };
  }

  // Check 4.7: Bear mode sector filter — in bear market, only defensive sectors
  if (ctx.bearMode) {
    const isDefensive = BEAR_DEFENSIVE_SECTORS.some(s => sector.toLowerCase().includes(s.toLowerCase()));
    checks.bearModeSector = `${isDefensive ? 'defensive' : 'non_defensive'}:${sector}`;
    if (!isDefensive) {
      return { ticker, skipped: true, reason: `bear_mode_non_defensive:${sector}` };
    }
  }

  // Check 5: RSI oversold + recovering
  const rsiData = await getRSI(ticker);
  const rsiOk = rsiData ? (rsiData.rsi < RSI_OVERSOLD && rsiData.rsi > rsiData.prevRsi) : false;
  checks.rsiOversold = rsiData ? `${rsiData.rsi.toFixed(1)} (prev ${rsiData.prevRsi.toFixed(1)})` : 'no_data';
  // RSI check is a soft signal — don't hard-block, just reduce score
  const rsiBonus = rsiOk;

  // Check 5.5: MACD trend confirmation (soft signal — aligns entry with momentum).
  // Bullish MACD (histogram positive + rising) = trend is recovering, selling puts is aligned.
  // Bearish MACD alone doesn't block a trade but does prevent the delta from being nudged higher.
  const macdData = await getMACD(ticker);
  const macdBullish = macdData?.bullish ?? false;
  checks.macd = macdData
    ? `hist:${macdData.histogram.toFixed(3)}_prev:${macdData.histPrev.toFixed(3)}_${macdBullish ? 'bullish' : 'neutral_or_bearish'}`
    : 'no_data';


  //
  // ── VIX-Tiered Delta (confirmed by three independent video strategies) ──────────────────
  //
  // Delta priority (highest specificity wins):
  //
  //  Tier 1 — VIX Spike Mode (VIX > 30) + stock near its own 200 DMA (within 5%):
  //    STABLE/GROWTH → 0.35 delta (sell close to ATM, high premium, want assignment)
  //    HIGH_VOL → 0.20 delta (still cautious on volatile names even in spike)
  //    Logic: high VIX = inflated premiums; 200 DMA support = institutional buying zone;
  //           we WANT to get assigned on quality names at this price level.
  //           Video reference: "The reason you want to be selling at [200 DMA] is because
  //           there's a lot of volatility... This is how impactful it is... In one month I made 6%."
  //
  //  Tier 2 — VIX Elevated (VIX 25-30) OR bear mode:
  //    STABLE → 0.20 delta (more aggressive than standard bear mode 0.15)
  //    others → 0.15 delta (BEAR_DELTA_TARGET — conservative)
  //
  //  Tier 3 — Normal market (VIX < 25, SPY above SMA200):
  //    Leveraged ETF → 0.18 | Tier override | RSI high-conviction → 0.35 | auto-tuned default

  // Compute stock's own 200-day SMA for the 200 DMA proximity check.
  let stockSma200: number | null = null;
  try {
    const sma200Bars = await fetchDailyBars(ticker, '1y');
    if (sma200Bars && sma200Bars.length >= 200) {
      stockSma200 = calcSma(sma200Bars.map(b => b.close), 200);
    }
  } catch { /* non-blocking */ }

  const nearSma200 = stockSma200 !== null && price <= stockSma200 * 1.05; // within 5% of 200 DMA
  const vixSpike = ctx.vix > VIX_SPIKE_THRESHOLD;
  const vixElevated = ctx.vix >= VIX_ELEVATED_THRESHOLD;

  checks.vixTier = vixSpike
    ? `SPIKE:${ctx.vix.toFixed(1)}`
    : vixElevated
      ? `ELEVATED:${ctx.vix.toFixed(1)}`
      : `NORMAL:${ctx.vix.toFixed(1)}`;
  checks.sma200Proximity = stockSma200 !== null
    ? `price:${price.toFixed(0)}_sma200:${stockSma200.toFixed(0)}_near:${nearSma200}`
    : 'sma200_no_data';

  let deltaTarget = ctx.deltaTarget;

  if (vixSpike && nearSma200) {
    // Maximum aggression: VIX spike + stock at 200 DMA support = ideal assignment entry
    deltaTarget = tier === 'HIGH_VOL' ? 0.20 : 0.35;
    checks.deltaLogic = `vix_spike_near_200dma:${deltaTarget}`;
  } else if (ctx.bearMode || vixElevated) {
    // Conservative bear/elevated mode — STABLE gets slightly more room than others
    deltaTarget = tier === 'STABLE' ? 0.20 : BEAR_DELTA_TARGET;
    checks.deltaLogic = `bear_or_elevated_vix:${deltaTarget}`;
  } else if (leverageFactor > 1) {
    deltaTarget = DELTA_TARGET_LEVERAGED;
    checks.deltaLogic = `leveraged_etf:${deltaTarget}`;
  } else if (tierCfg.deltaTarget !== null) {
    deltaTarget = tierCfg.deltaTarget;
    checks.deltaLogic = `tier_override:${deltaTarget}`;
  } else if (rsiBonus) {
    deltaTarget = DELTA_TARGET_HIGH_CONVICTION;
    checks.deltaLogic = `rsi_high_conviction:${deltaTarget}`;
  } else {
    checks.deltaLogic = `auto_tuned:${deltaTarget}`;
  }

  // IV-rank delta bump: high IV = expensive options = sell higher delta for more premium.
  // Rule: IV rank ≥ 60 → nudge delta +0.05 (cap at 0.35 for non-STABLE, 0.30 for HIGH_VOL).
  // This implements the "high IV → sell ATM/ITM" framework from the Delta+Vega guide.
  // Only applies in normal/bull market (bear mode already handled above).
  if (!ctx.bearMode && !vixElevated && !vixSpike) {
    const ivRankForDelta = await getStoredIvRank(ticker).catch(() => null);
    if (ivRankForDelta !== null && ivRankForDelta >= 60) {
      const maxDelta = tier === 'HIGH_VOL' ? 0.25 : tier === 'STABLE' ? 0.30 : 0.35;
      const bumped = Math.min(deltaTarget + 0.05, maxDelta);
      if (bumped > deltaTarget) {
        const prev = deltaTarget;
        deltaTarget = bumped;
        checks.deltaLogic = `${checks.deltaLogic}_iv_rank_bump_${ivRankForDelta}_${prev.toFixed(2)}→${deltaTarget.toFixed(2)}`;
      }
    }
  }

  // MACD modifier: if MACD is bullish (histogram positive + rising), we get one more confirming
  // signal. If MACD is bearish, cap the delta slightly lower to be conservative.
  // This is a soft modifier — it never blocks a trade, only adjusts delta by ±0.03.
  if (!ctx.bearMode && !vixElevated) {
    if (macdBullish) {
      const maxDelta = tier === 'HIGH_VOL' ? 0.25 : 0.40;
      deltaTarget = Math.min(deltaTarget + 0.03, maxDelta);
      checks.deltaLogic = `${checks.deltaLogic}_macd_bullish_nudge:${deltaTarget.toFixed(2)}`;
    } else if (macdData && !macdBullish) {
      deltaTarget = Math.max(deltaTarget - 0.03, 0.12);
      checks.deltaLogic = `${checks.deltaLogic}_macd_bearish_nudge:${deltaTarget.toFixed(2)}`;
    }
  }

  // Extended DTE when IV rank is very elevated — collect more premium during fear spikes.
  // Bear mode always uses its shorter 21 DTE (fast recovery expected).
  // When IV rank ≥ 70: use 60 DTE for ~1.8× premium at ~1.4× capital tie-up (better ratio).
  let targetDte: number | undefined = ctx.bearMode ? BEAR_DTE_TARGET : undefined;
  if (!ctx.bearMode) {
    const storedIvRank = await getStoredIvRank(ticker).catch(() => null);
    if (storedIvRank !== null && storedIvRank >= HIGH_IV_RANK_DTE_THRESHOLD) {
      targetDte = HIGH_IV_RANK_DTE;
      checks.dteExtended = `iv_rank_${storedIvRank}_→_${HIGH_IV_RANK_DTE}dte`;
    }
  }

  // Build expiry constraints: avoid crowded expiry weeks + don't sell through earnings.
  // Earnings-through-expiry is different from the 7-day blackout above — the blackout
  // prevents entry when earnings are imminent; this prevents picking an expiry that
  // straddles earnings (e.g. earnings in 20d but expiry is 38 DTE = selling through).
  const expiryConstraints: ExpiryConstraints = {};
  const crowdedWeeks = new Set<string>();
  for (const [wk, count] of ctx.openExpiryWeekCount) {
    if (count >= MAX_POSITIONS_SAME_EXPIRY_WEEK) {
      crowdedWeeks.add(wk);
    }
  }
  if (crowdedWeeks.size > 0) expiryConstraints.avoidWeeks = crowdedWeeks;

  if (earningsYmd) {
    const ymd = earningsYmd.replace(/-/g, '');
    expiryConstraints.earningsBefore = ymd;
    checks.earningsThroughExpiry = `earnings_${ymd}_constraining_expiry`;
  }

  const chain = await getOptionsChain(
    ticker,
    price,
    null,
    deltaTarget,
    targetDte,
    (expiryConstraints.avoidWeeks || expiryConstraints.earningsBefore) ? expiryConstraints : undefined,
  );
  if (!chain?.bestPut) return { ticker, skipped: true, reason: 'no_options_chain' };
  const put = chain.bestPut;

  checks.expiryDiversification = crowdedWeeks.size > 0
    ? `avoided_${crowdedWeeks.size}_crowded_weeks→${put.expiry}`
    : `no_crowding→${put.expiry}`;

  // Check 6a: SMA20 strike floor (Henry "Invest with Henry" insight)
  // The put strike must be at or below the 20-day SMA (= Bollinger Band middle).
  // This ensures the stock must break below its own recent average before threatening assignment —
  // anchoring the strike to a real technical support level, not just a raw delta.
  // Dip entries are exempt: if stock is already below SMA20, the strike is priced accordingly.
  if (sma20 !== null && put.strike > sma20 && !dipEntry) {
    checks.sma20Floor = `strike:${put.strike}_above_sma20:${sma20.toFixed(1)}_BLOCKED`;
    return { ticker, skipped: true, reason: `strike_above_sma20:${sma20.toFixed(1)}` };
  }
  checks.sma20Floor = sma20 !== null
    ? `strike:${put.strike}_sma20:${sma20.toFixed(1)}_ok`
    : 'sma20_no_data';

  // Check 6b: Probability of profit floor — per-tier, but relaxed in VIX-spike+200DMA mode.
  // In VIX-spike mode we intentionally target 0.35 delta → ~65% OTM. Applying the normal
  // 70-75% floor would always block these entries, defeating the strategy. Use 60% instead.
  const minProbProfit = (vixSpike && nearSma200) ? VIX_SPIKE_MIN_PROB_PROFIT : tierCfg.minProbProfit;
  checks.probProfit = `${put.probProfit.toFixed(0)}%_need_${minProbProfit}%${vixSpike && nearSma200 ? '_vix_spike_mode' : ''} (${tier})`;
  if (put.probProfit < minProbProfit) {
    return { ticker, skipped: true, reason: `low_prob_profit:${put.probProfit.toFixed(0)}pct` };
  }


  // Check 6.5: Liquidity — bid-ask spread must be < 30% of the raw mid (put.mid has a
  // −$0.05 haircut that inflates the ratio on cheap contracts).
  const spreadPct = liquiditySpreadPct(put.bid, put.ask) ?? 1;
  checks.liquidity = `spread:${(spreadPct * 100).toFixed(0)}%_bid:${put.bid.toFixed(2)}_ask:${put.ask.toFixed(2)}`;
  if (spreadPct > MAX_SPREAD_PCT) {
    return { ticker, skipped: true, reason: `wide_spread:${(spreadPct * 100).toFixed(0)}pct` };
  }
  if (put.bid <= 0) {
    return { ticker, skipped: true, reason: 'no_bid_no_market' };
  }

  // Check 7: Premium yield threshold (use bid price for conservative estimate)
  // Leveraged ETFs: 5% monthly (their whole purpose is premium capture)
  // Index ETFs (VPU/VYM/VIG): 1.2% monthly — assignment is desirable, lower bar justified
  // Regular stocks: 1.5% monthly. Dip entries get a 0.5% grace (IV elevated).
  // monthlyYield normalizes by DTE so a 10-DTE and 45-DTE option at the same premium
  // are evaluated correctly — yield = (premium / strike) * (30 / dte).
  const dte = daysToExpiryFromStr(put.expiry);
  const conservativePremium = put.bid; // worst-case fill at bid
  const effectiveDte = Math.max(1, dte); // guard against 0 DTE edge case
  const monthlyYield = (conservativePremium / put.strike) * (30 / effectiveDte);
  const yieldFloor = leverageFactor > 1
    ? MIN_PREMIUM_YIELD_LEVERAGED / 100
    : isIndexEtf
      ? MIN_PREMIUM_YIELD_INDEX_ETF / 100
      : (MIN_PREMIUM_YIELD_PCT - (dipEntry ? 0.5 : 0)) / 100;
  checks.premiumYield = `${(monthlyYield * 100).toFixed(2)}%_need_${(yieldFloor * 100).toFixed(1)}%${isIndexEtf ? '_index_etf' : ''}`;
  if (monthlyYield < yieldFloor) return { ticker, skipped: true, reason: `low_premium_${(monthlyYield * 100).toFixed(2)}pct` };

  // Check 8: Capital sufficiency — a cash-secured put needs the full strike × 100 per contract
  // in every regime; bear mode halves the contract count below instead.
  const capitalRequired = put.strike * 100;
  checks.capitalSufficient = ctx.freeCapital >= capitalRequired;
  if (ctx.freeCapital < capitalRequired) return { ticker, skipped: true, reason: 'insufficient_capital' };

  // Check 9: IV rank — per-tier override takes precedence over auto-tuned ctx.minIvRank.
  // Range-bound stocks get the lowest bar regardless of tier.
  const currentIvPct = chain.currentIV * 100;
  const ivRank = await getIvRank(ticker, currentIvPct);
  const effectiveCtxIvRank = tierCfg.minIvRankOverride !== null ? tierCfg.minIvRankOverride : ctx.minIvRank;
  const rangeBoundResult = ivRank !== null && ivRank < effectiveCtxIvRank
    ? await isRangeBound(ticker)
    : { rangeBound: false, bandPct: 0 };
  const effectiveMinIvRank = rangeBoundResult.rangeBound ? MIN_IV_RANK_RANGE_BOUND : effectiveCtxIvRank;
  checks.ivRank = ivRank !== null
    ? `${ivRank}${rangeBoundResult.rangeBound ? `_range_bound(${rangeBoundResult.bandPct.toFixed(0)}%band)` : ''}`
    : 'building_history';
  const ivOk = ivRank === null || ivRank >= effectiveMinIvRank;

  // Check 9.5: IV spike detection.
  // Large spike (≥20pt delta) = news event risk → block.
  // Moderate spike (5–19pt delta) = fear premium, not news explosion → conviction booster (+1 contract).
  // Especially meaningful when paired with a red day entry: the IV rise confirms panic selling.
  const ivSpike = await checkIvSpike(ticker, currentIvPct);
  const ivModerateBoost = !ivSpike.spiked && ivSpike.delta >= 5;
  checks.noIvSpike = ivSpike.spiked
    ? `SPIKE+${ivSpike.delta.toFixed(0)}pts`
    : ivModerateBoost
      ? `moderate_boost+${ivSpike.delta.toFixed(0)}pts`
      : `ok(${ivSpike.delta > 0 ? '+' : ''}${ivSpike.delta.toFixed(0)}pts)`;
  if (ivSpike.spiked) {
    return { ticker, skipped: true, reason: `iv_spike:+${ivSpike.delta.toFixed(0)}pts` };
  }

  const checksPassedCount = [
    ctx.spyAboveSma200,
    ctx.openPutCount < maxPositions,
    price >= effectiveMinPrice,
    daysToEarnings > EARNINGS_BLACKOUT_DAYS,
    !newsSentiment.redFlagFound && newsSentiment.score >= MIN_SENTIMENT_SCORE,
    sectorCount < MAX_SECTOR_POSITIONS,
    rsiBonus,
    !!chain.bestPut,
    spreadPct <= MAX_SPREAD_PCT && put.bid > 0,
    monthlyYield >= MIN_PREMIUM_YIELD_PCT / 100,
    ctx.freeCapital >= capitalRequired,
    ivOk,
    !ivSpike.spiked,
    bbSignal !== null,  // BB lower band touch is a positive signal
  ].filter(Boolean).length;

  // Scale contracts 1–N by conviction, capped by tier config.
  // Stacking: base score → +1 for dip entry (cumulative or red day) → +1 for BB lower band touch
  //           → +1 for moderate IV spike (confirms fear premium is real, not just noise)
  const baseContracts = (put.probProfit >= 80 && (ivRank ?? 0) >= 65 && rsiBonus) ? 3
    : (put.probProfit >= 75 && (ivRank ?? 0) >= 55) ? 2 : 1;
  const convictionContracts = Math.min(
    tierCfg.maxContracts,
    baseContracts + (dipEntry ? 1 : 0) + (bbSignal === 'at_lower' ? 1 : 0) + (ivModerateBoost ? 1 : 0),
  );
  const contracts = ctx.bearMode
    ? bearModeContracts(convictionContracts, BEAR_POSITION_SIZE_FACTOR)
    : convictionContracts;
  checks.contracts = ctx.bearMode ? `${convictionContracts}x${BEAR_POSITION_SIZE_FACTOR}=${contracts}` : String(contracts);
  if (contracts < 1) {
    return { ticker, skipped: true, reason: `bear_mode_size_below_1_contract:${convictionContracts}x${BEAR_POSITION_SIZE_FACTOR}` };
  }

  return {
    ticker,
    currentPrice: price,
    signal: 'SELL_PUT' as const,
    strike: put.strike,
    expiry: put.expiry,
    expiryFormatted: formatExpiry(put.expiry),
    daysToExpiry: dte,
    premium: conservativePremium,  // bid price — realistic fill
    premiumTotal: Math.round(conservativePremium * 100),
    netPrice: put.strike - conservativePremium,
    capitalRequired,
    delta: put.delta,
    ivRank,
    probProfit: put.probProfit,
    annualYield: put.annualYield,
    contracts,
    leverageFactor,
    dipEntry,
    bbLower,
    bbUpper,
    bbSignal,
    rsiOversold: rsiBonus,
    checksPassedCount,
    checksDetail: checks,
    bearMode: ctx.bearMode,
  };
}

// ── Main Scanner ─────────────────────────────────────────

export interface OptionsScanResult {
  opportunities: OptionsTradeTicket[];
  skipped: Array<{ ticker: string; reason: string }>;
  scanDate: string;
  spyAboveSma200: boolean;
  vix: number;
  openPutCount: number;
}

let _scanInFlight = false;

/** Scheduler cycle and the UI scan button can both call this; overlapping scans would double-book exposure. */
export async function runOptionsScan(freeCapital = 100_000): Promise<OptionsScanResult> {
  if (_scanInFlight) {
    console.warn('[Options Scanner] Scan already running — skipping this request');
    return { opportunities: [], skipped: [{ ticker: '*', reason: 'scan_already_running' }], scanDate: new Date().toISOString().slice(0, 10), spyAboveSma200: false, vix: 20, openPutCount: 0 };
  }
  _scanInFlight = true;
  try {
    return await runOptionsScanInner(freeCapital);
  } finally {
    _scanInFlight = false;
  }
}

async function runOptionsScanInner(freeCapital: number): Promise<OptionsScanResult> {
  const sb = getSupabase();
  const scanDate = new Date().toISOString().slice(0, 10);

  // Puts are sold only on the wheel universe. options_watchlist still supplies tier/sector/
  // min_price where it has a row (active or not); names without one get conservative defaults.
  const { data: watchlistRows } = await sb
    .from('options_watchlist')
    .select('ticker, min_price, notes, tier, is_index_etf, sector');
  const rowByTicker = new Map(((watchlistRows ?? []) as WatchlistEntry[]).map(r => [r.ticker.toUpperCase(), r]));
  await refreshWheelQualityDemotions();
  const demoted = getDemotedQualityTickers();
  if (demoted.length) console.log(`[Options Scanner] Demoted from the quality list (no new puts): ${demoted.join(', ')}`);
  const watchlist: WatchlistEntry[] = [...WHEEL_PUT_UNIVERSE].filter(t => isWheelQualityTicker(t)).sort().map(ticker => rowByTicker.get(ticker) ?? {
    ticker,
    min_price: null,
    notes: null,
    tier: WHEEL_DEFAULT_TIER[ticker] ?? 'STABLE',
    is_index_etf: WHEEL_ETFS.has(ticker),
    sector: null,
  });

  // Assignment caps: assigned shares (IB cost) + cash backing open puts.
  const accountValue = (await loadConfig()).portfolioValue;
  const maxExposure = accountValue * WHEEL_MAX_EXPOSURE_PCT;
  let exposure: Awaited<ReturnType<typeof getWheelExposure>>;
  try {
    exposure = await getWheelExposure();
  } catch (err) {
    console.warn(`[Options Scanner] Wheel exposure unavailable (${err instanceof Error ? err.message : err}) — no new puts this scan`);
    return { opportunities: [], skipped: [{ ticker: '*', reason: 'wheel_exposure_unavailable' }], scanDate, spyAboveSma200: true, vix: 20, openPutCount: 0 };
  }
  console.log(`[Options Scanner] Wheel exposure $${(exposure.total / 1000).toFixed(0)}k / cap $${(maxExposure / 1000).toFixed(0)}k (${(WHEEL_MAX_EXPOSURE_PCT * 100).toFixed(0)}% of $${(accountValue / 1000).toFixed(0)}k)`);
  if (exposure.total >= maxExposure) {
    return { opportunities: [], skipped: [{ ticker: '*', reason: 'wheel_exposure_cap' }], scanDate, spyAboveSma200: true, vix: 20, openPutCount: 0 };
  }
  const sectorExposure = new Map<string, number>();
  for (const [t, dollars] of exposure.byTicker) {
    const sector = await wheelSector(t);
    if (sector) sectorExposure.set(sector, (sectorExposure.get(sector) ?? 0) + dollars);
  }
  const sectorSummary = [...sectorExposure].sort((a, b) => b[1] - a[1])
    .map(([s, d]) => `${s} $${(d / 1000).toFixed(0)}k`).join(', ') || 'none';
  console.log(`[Options Scanner] Wheel sector exposure (cap $${(accountValue * WHEEL_MAX_PER_SECTOR_PCT / 1000).toFixed(0)}k each): ${sectorSummary}`);

  // Fetch auto-trade config (including auto-tuned wheel params) before building scan context
  const autoConfig = await getOptionsAutoTradeConfig();
  const ctx = await buildScanContext(freeCapital, autoConfig.minIvRank, autoConfig.deltaTarget);
  if (!ctx) {
    console.warn('[Options Scanner] SPY daily bars unavailable — bull/bear regime unknown, aborting scan (no new puts)');
    createAutoTradeEvent({
      ticker: 'SPY',
      event_type: 'warning',
      action: 'skipped',
      source: 'scanner',
      mode: 'OPTIONS_PUT',
      message: 'Options wheel scan aborted — SPY daily bars unavailable (Yahoo), so bull/bear mode could not be determined. No new puts this scan.',
      metadata: { reason: 'spy_data_unavailable' },
    }).catch(() => {});
    return { opportunities: [], skipped: [{ ticker: '*', reason: 'spy_data_unavailable' }], scanDate, spyAboveSma200: false, vix: 20, openPutCount: 0 };
  }
  const opportunities: OptionsTradeTicket[] = [];
  const skipped: Array<{ ticker: string; reason: string }> = [];

  const total = watchlist.length;
  const crowdedWeeksSummary = [...ctx.openExpiryWeekCount.entries()]
    .filter(([, c]) => c >= MAX_POSITIONS_SAME_EXPIRY_WEEK)
    .map(([wk, c]) => `${wk}(${c})`)
    .join(', ') || 'none';
  console.log(`\n[Options Scanner] ━━━ Starting scan — ${total} tickers | VIX ${ctx.vix.toFixed(1)} | ${ctx.spyAboveSma200 ? 'Bull' : 'Bear'} mode | δ target ${ctx.deltaTarget} | free capital $${(freeCapital / 1000).toFixed(0)}k | crowded weeks: ${crowdedWeeksSummary} ━━━`);

  // Scan each ticker (sequential to avoid IB request flooding)
  for (const [i, entry] of (watchlist as WatchlistEntry[]).entries()) {
    const leverageFactor = parseLeverageFactor(entry.notes);
    const tier: WatchlistTier = (entry.tier as WatchlistTier) ?? 'GROWTH';
    const num = `[${String(i + 1).padStart(2, '0')}/${total}]`;

    try {
      const entrySector = await wheelSector(entry.ticker);
      if (sectorRoom(entrySector, sectorExposure, accountValue) <= 0) {
        console.log(`[Options Scanner] ${num} ${entry.ticker.padEnd(5)} ✗  wheel_sector_cap (${entrySector} $${((sectorExposure.get(entrySector!) ?? 0) / 1000).toFixed(0)}k)`);
        skipped.push({ ticker: entry.ticker, reason: `wheel_sector_cap:${entrySector}` });
        continue;
      }
      const result = await checkStock(
        entry.ticker,
        entry.min_price,
        ctx,
        leverageFactor,
        tier,
        entry.is_index_etf ?? false,
        entry.sector,
      );

      if (!('skipped' in result)) {
        const perContract = result.strike * 100;
        const nameRoom = perNameCap(result.ticker, accountValue) - (exposure.byTicker.get(result.ticker.toUpperCase()) ?? 0);
        const secRoom = sectorRoom(entrySector, sectorExposure, accountValue);
        const fit = Math.floor(Math.min(nameRoom, maxExposure - exposure.total, secRoom) / perContract);
        if (fit < 1) {
          const reason = nameRoom < perContract ? 'wheel_per_name_cap'
            : secRoom < perContract ? 'wheel_sector_cap' : 'wheel_exposure_cap';
          console.log(`[Options Scanner] ${num} ${entry.ticker.padEnd(5)} ✗  ${reason} ($${result.strike} put needs $${(perContract / 1000).toFixed(0)}k)`);
          skipped.push({ ticker: result.ticker, reason });
          await new Promise(r => setTimeout(r, 500));
          continue;
        }
        if (result.contracts > fit) result.contracts = fit;
        exposure.total += perContract * result.contracts;
        exposure.byTicker.set(result.ticker.toUpperCase(), (exposure.byTicker.get(result.ticker.toUpperCase()) ?? 0) + perContract * result.contracts);
        if (entrySector) sectorExposure.set(entrySector, (sectorExposure.get(entrySector) ?? 0) + perContract * result.contracts);
      }

      if ('skipped' in result) {
        console.log(`[Options Scanner] ${num} ${entry.ticker.padEnd(5)} ✗  ${result.reason}`);
        skipped.push({ ticker: result.ticker, reason: result.reason });
      } else {
        console.log(`[Options Scanner] ${num} ${entry.ticker.padEnd(5)} ✅ QUALIFIED — $${result.strike} put | δ${result.delta.toFixed(2)} | ${result.annualYield.toFixed(0)}% ann. yield | exp ${result.expiryFormatted}`);
        opportunities.push(result);

        // Update running scan context so subsequent tickers respect limits
        ctx.openPutCount += 1;
        ctx.freeCapital = Math.max(0, ctx.freeCapital - result.capitalRequired);
        const newExpIso = expiryToIso(result.expiry);
        const newWk = expiryWeekKey(newExpIso);
        ctx.openExpiryWeekCount.set(newWk, (ctx.openExpiryWeekCount.get(newWk) ?? 0) + 1);

        // Track last qualification time so stale watchlist entries can be evicted
        void sb.from('options_watchlist')
          .update({ last_qualified_at: new Date().toISOString() } as Record<string, unknown>)
          .eq('ticker', entry.ticker);
      }
    } catch (err) {
      // Don't let one bad ticker crash the entire scan — record the error and continue
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Options Scanner] ${num} ${entry.ticker.padEnd(5)} 💥 ERROR: ${msg}`);
      skipped.push({ ticker: entry.ticker, reason: `scanner_error:${msg.slice(0, 60)}` });
    }

    // Small delay between IB requests to avoid throttling
    await new Promise(r => setTimeout(r, 500));
  }

  console.log(`[Options Scanner] ━━━ Done — ${opportunities.length} qualified, ${skipped.length} skipped ━━━\n`);

  // Stability first, then yield — ranking by yield alone put the most volatile names on top.
  const rank = (t: OptionsTradeTicket) => {
    const entry = watchlist.find(w => w.ticker.toUpperCase() === t.ticker.toUpperCase());
    if (entry?.is_index_etf) return 0;
    return entry?.tier === 'STABLE' ? 1 : entry?.tier === 'GROWTH' ? 2 : 3;
  };
  opportunities.sort((a, b) => rank(a) - rank(b) || b.annualYield - a.annualYield);

  // Persist opportunities
  // options_scan_results has no bear_mode column in prod — it rides in checks_passed (JSONB).
  for (const opp of opportunities) {
    const { error } = await sb.from('options_scan_results').upsert({
      ticker: opp.ticker,
      scan_date: scanDate,
      signal: opp.signal,
      strike: opp.strike,
      expiry: new Date(`${opp.expiry.slice(0, 4)}-${opp.expiry.slice(4, 6)}-${opp.expiry.slice(6, 8)}`).toISOString().slice(0, 10),
      premium: opp.premium,
      net_price: opp.netPrice,
      delta: opp.delta,
      iv_rank: opp.ivRank,
      prob_profit: opp.probProfit,
      capital_req: opp.capitalRequired,
      annual_yield: opp.annualYield,
      checks_passed: { ...opp.checksDetail, bearMode: opp.bearMode },
      bb_lower: opp.bbLower,
      bb_upper: opp.bbUpper,
      bb_signal: opp.bbSignal,
    }, { onConflict: 'ticker,scan_date,signal' });
    if (error) console.warn(`[Options Scanner] options_scan_results upsert failed for ${opp.ticker}: ${error.message}`);
  }

  // Persist skipped tickers so the UI can explain why nothing showed up
  for (const s of skipped) {
    const { error } = await sb.from('options_scan_results').upsert({
      ticker: s.ticker,
      scan_date: scanDate,
      signal: 'NO_SIGNAL',
      skip_reason: s.reason,
    }, { onConflict: 'ticker,scan_date,signal' });
    if (error) console.warn(`[Options Scanner] options_scan_results upsert failed for ${s.ticker} (skip): ${error.message}`);
  }

  return { opportunities, skipped, scanDate, spyAboveSma200: ctx.spyAboveSma200, vix: ctx.vix, openPutCount: ctx.openPutCount };
}

/**
 * Record an options trade in paper_trades.
 * If ibOrderId is provided the trade was auto-executed via IB (status=SUBMITTED).
 * Otherwise it's a pure paper record (status=FILLED).
 */
export async function paperTradeOption(
  ticket: OptionsTradeTicket,
  ibOrderId?: number,
): Promise<string | null> {
  const sb = getSupabase();
  const isLive = ibOrderId !== undefined;

  const { data, error } = await sb.from('paper_trades').insert({
    ticker: ticket.ticker,
    mode: 'OPTIONS_PUT',
    signal: 'SELL',
    entry_price: ticket.currentPrice,
    fill_price: isLive ? null : ticket.currentPrice,  // filled later via IB event
    quantity: 1,
    position_size: ticket.capitalRequired,
    status: isLive ? 'SUBMITTED' : 'FILLED',
    filled_at: isLive ? null : new Date().toISOString(),
    opened_at: new Date().toISOString(),
    option_strike: ticket.strike,
    option_expiry: `${ticket.expiry.slice(0, 4)}-${ticket.expiry.slice(4, 6)}-${ticket.expiry.slice(6, 8)}`,
    option_premium: ticket.premium,
    option_contracts: ticket.contracts ?? 1,
    option_delta: ticket.delta,
    option_iv_rank: ticket.ivRank,
    option_prob_profit: ticket.probProfit,
    option_net_price: ticket.netPrice,
    option_capital_req: ticket.capitalRequired,
    option_annual_yield: ticket.annualYield,
    ib_order_id: ibOrderId ?? null,
    notes: `${isLive ? '[AUTO]' : '[PAPER]'} Sell put: $${ticket.strike} strike, ${ticket.expiryFormatted}, collect $${ticket.premiumTotal}`,
    scanner_reason: `IV Rank: ${ticket.ivRank ?? 'n/a'}, Prob Profit: ${ticket.probProfit.toFixed(0)}%, Annual yield: ${ticket.annualYield.toFixed(1)}%`,
  }).select('id').single();

  if (error) {
    console.error('[Options Scanner] Failed to create trade record:', error.message);
    return null;
  }
  return data?.id ?? null;
}

const _autoTradeInFlight = new Set<string>();

/**
 * Auto-execute a trade ticket via IB Gateway, then record it.
 * Nothing is recorded unless IB accepts the order: a paper-only FILLED row has no IB
 * position behind it, and the manager would buy-to-close a put we never sold.
 */
export async function autoTradeOption(ticket: OptionsTradeTicket): Promise<{ tradeId: string | null; ibOrderId: number | null; isLive: boolean }> {
  const skip = (reason: string, message: string) => {
    console.warn(`[Options Auto-Trade] ${ticket.ticker} $${ticket.strike}P skipped — ${message}`);
    createAutoTradeEvent({
      ticker: ticket.ticker,
      event_type: 'warning',
      action: 'skipped',
      source: 'scanner',
      mode: 'OPTIONS_PUT',
      message: `Skipped ${ticket.contracts ?? 1}x $${ticket.strike}P exp ${ticket.expiry} — ${message}`,
      metadata: { strike: ticket.strike, expiry: ticket.expiry, premium: ticket.premium, contracts: ticket.contracts ?? 1, reason },
    }).catch(() => {});
    return { tradeId: null, ibOrderId: null, isLive: false };
  };

  if (!isConnected()) return skip('ib_offline', 'IB offline, no order placed');
  if (!isRth()) return skip('outside_rth', 'outside regular trading hours (9:30–16:00 ET)');

  const key = ticket.ticker.toUpperCase();
  if (_autoTradeInFlight.has(key)) return skip('order_in_flight', 'another put order for this ticker is already being placed');
  _autoTradeInFlight.add(key);
  try {
    const { data: active } = await getSupabase()
      .from('paper_trades')
      .select('id')
      .eq('ticker', ticket.ticker)
      .eq('mode', 'OPTIONS_PUT')
      .in('status', [...ACTIVE_STATUSES])
      .limit(1);
    if (active?.length) return skip('duplicate_open_position', 'a put on this ticker is already open or pending');
    return await placeAutoTradeOption(ticket);
  } finally {
    _autoTradeInFlight.delete(key);
  }
}

async function placeAutoTradeOption(ticket: OptionsTradeTicket): Promise<{ tradeId: string | null; ibOrderId: number | null; isLive: boolean }> {

  // Validate the contract exists in IB before placing — resolveOptionConId tries the
  // exact expiry plus ±1/±2 day offsets and omits tradingClass for maximum compatibility.
  // It returns both the conId AND the expiry that actually resolved (which may differ by
  // a day from the stored date for settlement-date vs last-trade-date differences).
  // We pass the conId to placeOptionsOrder so IB routes by contract ID, bypassing any
  // remaining symbol/expiry/tradingClass mismatch (e.g. ADI, DOCU, RBRK, VIK).
  const conn = getPaperConnection();
  let resolvedConId: number | undefined;
  let resolvedExpiry: string = ticket.expiry;

  if (conn) {
    // Step 1: try the exact strike from the scanner
    let resolved = await conn.resolveOptionConId(ticket.ticker, 'P', ticket.strike, ticket.expiry);

    // Step 2: if exact strike fails, snap to nearest standard IB strikes (same logic as manual route)
    let snappedStrike: number | undefined;
    if (!resolved) {
      const candidateStrikes = new Set<number>([ticket.strike]);
      for (const inc of [5, 2.5, 1]) {
        candidateStrikes.add(Math.round(Math.floor(ticket.strike / inc) * inc * 100) / 100);
        candidateStrikes.add(Math.round(Math.ceil(ticket.strike / inc) * inc * 100) / 100);
        candidateStrikes.add(Math.round((ticket.strike - inc) * 100) / 100);
        candidateStrikes.add(Math.round((ticket.strike + inc) * 100) / 100);
      }
      const sortedStrikes = [...candidateStrikes].sort(
        (a, b) => Math.abs(a - ticket.strike) - Math.abs(b - ticket.strike)
      );
      for (const candidate of sortedStrikes) {
        resolved = await conn.resolveOptionConId(ticket.ticker, 'P', candidate, ticket.expiry);
        if (resolved) {
          snappedStrike = candidate;
          console.log(`[Options Auto-Trade] Strike snapped: ${ticket.ticker} $${ticket.strike}P → IB-listed $${candidate}P`);
          break;
        }
      }
    }

    if (!resolved) {
      // IB is connected but contract genuinely doesn't exist — skip entirely, no paper fallback.
      console.warn(`[Options Auto-Trade] Skipping ${ticket.ticker} $${ticket.strike}P exp ${ticket.expiry} — IB cannot resolve contract even after strike snapping`);
      createAutoTradeEvent({
        ticker: ticket.ticker,
        event_type: 'warning',
        action: 'skipped',
        source: 'scanner',
        mode: 'OPTIONS_PUT',
        message: `Skipped ${ticket.ticker} $${ticket.strike}P exp ${ticket.expiry} — IB contract not found (IB online, no paper fallback)`,
        metadata: { strike: ticket.strike, expiry: ticket.expiry, reason: 'contract_not_found_ib_online' },
      }).catch(() => {});
      return { tradeId: null, ibOrderId: null, isLive: false };
    }

    resolvedConId = resolved.conId;
    resolvedExpiry = resolved.resolvedExpiry;
    if (snappedStrike) ticket = { ...ticket, strike: snappedStrike };
    if (resolvedExpiry !== ticket.expiry) {
      console.log(`[Options Auto-Trade] Expiry offset: ${ticket.ticker} $${ticket.strike}P stored=${ticket.expiry} → IB resolved=${resolvedExpiry}`);
    }
  }

  try {
    const { orderId, avgFillPrice, filledQty, timedOut } = await placeOptionsOrder({
      symbol: ticket.ticker,
      right: 'P',
      strike: ticket.strike,
      expiry: resolvedExpiry,
      contracts: ticket.contracts ?? 1,
      limitPrice: ticket.premium,
      conId: resolvedConId,
      account: getDefaultAccount() ?? undefined,
    });

    if (timedOut) {
      // Order is live in IB as a pending GTC LMT — awaiting fill.
      console.log(`[Options Auto-Trade] IB order ${orderId} SUBMITTED for ${ticket.ticker} $${ticket.strike}P — awaiting fill`);
      const tradeId = await paperTradeOption({ ...ticket }, orderId);
      createAutoTradeEvent({
        ticker: ticket.ticker,
        event_type: 'success',
        action: 'executed',
        source: 'scanner',
        mode: 'OPTIONS_PUT',
        message: `Order submitted to IB #${orderId} — $${ticket.strike}P exp ${ticket.expiry} @ $${ticket.premium.toFixed(2)} limit — awaiting fill`,
        metadata: { ibOrderId: orderId, strike: ticket.strike, expiry: ticket.expiry, limitPrice: ticket.premium, contracts: ticket.contracts ?? 1 },
      }).catch(() => {});
      return { tradeId, ibOrderId: orderId, isLive: true };
    }

    console.log(`[Options Auto-Trade] IB order ${orderId} FILLED for ${ticket.ticker} $${ticket.strike}P @ $${avgFillPrice.toFixed(2)} (${filledQty} contracts)`);

    const realPremium = avgFillPrice;
    const tradeId = await paperTradeOption({ ...ticket, premium: realPremium }, orderId);

    if (tradeId) {
      const sb = getSupabase();
      await sb.from('paper_trades').update({
        status: 'FILLED',
        fill_price: realPremium,
        filled_at: new Date().toISOString(),
      }).eq('id', tradeId);
    }

    createAutoTradeEvent({
      ticker: ticket.ticker,
      event_type: 'success',
      action: 'executed',
      source: 'scanner',
      mode: 'OPTIONS_PUT',
      message: `IB order filled #${orderId} — Sold ${filledQty}x $${ticket.strike}P exp ${ticket.expiry} @ $${realPremium.toFixed(2)}/contract`,
      metadata: { ibOrderId: orderId, strike: ticket.strike, expiry: ticket.expiry, premium: realPremium, contracts: filledQty },
    }).catch(() => {});
    return { tradeId, ibOrderId: orderId, isLive: true };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[Options Auto-Trade] IB order rejected/timed out:', errMsg);
    createAutoTradeEvent({
      ticker: ticket.ticker,
      event_type: 'error',
      action: 'failed',
      source: 'scanner',
      mode: 'OPTIONS_PUT',
      message: `IB options order rejected — ${ticket.ticker} $${ticket.strike}P exp ${ticket.expiry}. ${errMsg}`,
      metadata: { strike: ticket.strike, expiry: ticket.expiry, premium: ticket.premium, error: errMsg } as Record<string, unknown>,
    }).catch(() => {});
    return { tradeId: null, ibOrderId: null, isLive: false };
  }
}

/**
 * Read options auto-trade settings from DB, including auto-tuned wheel parameters.
 */
export async function getOptionsAutoTradeConfig(): Promise<{
  enabled: boolean;
  maxContracts: number;
  minIvRank: number;
  deltaTarget: number;
  profitClosePct: number;
  stopLossMultiplier: number;
}> {
  const sb = getSupabase();
  const { data } = await sb
    .from('auto_trader_config')
    .select('options_auto_trade_enabled, options_max_contracts_per_scan, options_min_iv_rank, options_delta_target, options_profit_close_pct, options_stop_loss_multiplier')
    .eq('id', 'default')
    .single();
  return {
    enabled: (data as any)?.options_auto_trade_enabled ?? false,
    maxContracts: (data as any)?.options_max_contracts_per_scan ?? 1,
    minIvRank: (data as any)?.options_min_iv_rank ?? 50,
    deltaTarget: (data as any)?.options_delta_target ?? 0.30,
    profitClosePct: (data as any)?.options_profit_close_pct ?? 50,
    stopLossMultiplier: (data as any)?.options_stop_loss_multiplier ?? 3.0,
  };
}
