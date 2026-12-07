/**
 * Backtest: initial-balance (IB) failed auction on 5-minute bars.
 *
 * Setup (Fit Mom Trader's "A+" model, adapted to stocks):
 *   IB = 9:30–10:30 high/low. After 10:30 a bar wicks beyond the IB high/low and
 *   closes back inside → fade it. "Double sweep" = the same wick also takes out the
 *   pre-market or prior-day high/low (the stock stand-ins for London/Asia levels).
 *   Entry = next bar open. Stop = beyond the wick. Exit at 15:55 if nothing hits.
 *   A bar touching both stop and target counts as a stop.
 *
 * Usage: npx tsx src/scripts/backtest-ib-failed-auction.ts [TICKER ...]
 */

const DEFAULT_TICKERS = [
  'SPY', 'QQQ', 'NVDA', 'TSLA', 'PLTR', 'AMD', 'IWM', 'SMH', 'META', 'AAPL',
  'NFLX', 'GOOGL', 'RKLB', 'DIA', 'MSFT', 'XOM', 'AMZN', 'MSTR', 'GLD', 'HOOD',
  'CRM', 'MU', 'GDX', 'AVGO', 'ARM', 'CVX', 'NET', 'INTC', 'CRWD', 'QCOM',
];

interface Bar { t: number; min: number; day: string; o: number; h: number; l: number; c: number; v: number }

const etFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

function etParts(sec: number): { day: string; min: number } {
  const p = Object.fromEntries(etFmt.formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

async function fetchBars(ticker: string): Promise<Bar[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=5m&range=60d&includePrePost=true`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`${ticker}: HTTP ${res.status}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0];
  const bars: Bar[] = [];
  r.timestamp.forEach((t: number, i: number) => {
    if (q.open[i] == null || q.high[i] == null || q.low[i] == null || q.close[i] == null) return;
    const { day, min } = etParts(t);
    bars.push({ t, day, min, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] ?? 0 });
  });
  return bars;
}

type Target = 'mid' | 'vwap' | 'far' | 'scale';

interface Variant {
  name: string;
  doubleSweep: boolean;
  volumeSpike: boolean;
  /** Only fade toward the IB candle's direction (IB close vs open). */
  withIbBias: boolean;
  lastEntryMin: number;
  target: Target;
  /** Extra stop room beyond the wick, as a fraction of the IB range. */
  stopPad?: number;
}

interface TradeResult { r: number; day: string; ticker: string; side: 'long' | 'short'; stopPct: number; min: number }

const OPEN = 570, IB_END = 630, FLAT = 955;

function runDay(ticker: string, day: Bar[], prev: Bar[] | null, v: Variant): TradeResult[] {
  const rth = day.filter(b => b.min >= OPEN && b.min < 960);
  const pre = day.filter(b => b.min >= 240 && b.min < OPEN);
  const ib = rth.filter(b => b.min < IB_END);
  if (ib.length < 10 || rth.length < 60) return [];
  const ibH = Math.max(...ib.map(b => b.h)), ibL = Math.min(...ib.map(b => b.l));
  const ibMid = (ibH + ibL) / 2, ibRange = ibH - ibL;
  if (ibRange <= 0) return [];
  const ibUp = ib[ib.length - 1].c > ib[0].o;

  const prevRth = prev?.filter(b => b.min >= OPEN && b.min < 960) ?? [];
  const highs = [pre.length ? Math.max(...pre.map(b => b.h)) : NaN, prevRth.length ? Math.max(...prevRth.map(b => b.h)) : NaN];
  const lows = [pre.length ? Math.min(...pre.map(b => b.l)) : NaN, prevRth.length ? Math.min(...prevRth.map(b => b.l)) : NaN];
  // A level counts only if it sits near the IB edge (within half the IB range).
  const nearHighs = highs.filter(x => Number.isFinite(x) && x > ibH - 0.5 * ibRange);
  const nearLows = lows.filter(x => Number.isFinite(x) && x < ibL + 0.5 * ibRange);

  let pv = 0, vol = 0;
  const vwapAt: number[] = [];
  for (const b of rth) { pv += ((b.h + b.l + b.c) / 3) * b.v; vol += b.v; vwapAt.push(vol > 0 ? pv / vol : b.c); }

  const out: TradeResult[] = [];
  const taken = { long: false, short: false };
  for (let i = 0; i < rth.length - 1; i++) {
    const b = rth[i];
    if (b.min < IB_END || b.min > v.lastEntryMin) continue;
    const avgVol = rth.slice(Math.max(0, i - 6), i).reduce((s, x) => s + x.v, 0) / Math.min(6, i || 1);
    const spike = b.v > 1.5 * avgVol;

    for (const side of ['long', 'short'] as const) {
      if (taken[side]) continue;
      if (v.withIbBias && (side === 'long') !== ibUp) continue;
      const swept = side === 'long' ? b.l < ibL && b.c > ibL : b.h > ibH && b.c < ibH;
      if (!swept) continue;
      if (v.doubleSweep) {
        const ok = side === 'long' ? nearLows.some(x => b.l < x) : nearHighs.some(x => b.h > x);
        if (!ok) continue;
      }
      if (v.volumeSpike && !spike) continue;

      const entry = rth[i + 1].o;
      const pad = 0.0002 * entry + (v.stopPad ?? 0) * ibRange;
      const stop = side === 'long' ? b.l - pad : b.h + pad;
      const risk = side === 'long' ? entry - stop : stop - entry;
      if (risk <= 0 || risk / entry < 0.001) continue;
      const vw = vwapAt[i];
      const t1 = v.target === 'vwap' ? vw : ibMid;
      const t2 = side === 'long' ? ibH : ibL;
      const target = v.target === 'far' ? t2 : t1;
      const dir = side === 'long' ? 1 : -1;
      if ((target - entry) * dir <= 0) continue; // entry already past the target
      taken[side] = true;
      // Slippage: 0.02% of price against us on entry and exit.
      const slipR = (2 * 0.0002 * entry) / risk;
      out.push({ r: simulate(rth, i + 1, side, entry, stop, target, t2, v.target === 'scale', risk) - slipR, day: b.day, ticker, side, stopPct: risk / entry, min: b.min });
    }
  }
  return out;
}

function simulate(rth: Bar[], start: number, side: 'long' | 'short', entry: number, stop: number,
  t1: number, t2: number, scale: boolean, risk: number): number {
  const dir = side === 'long' ? 1 : -1;
  let curStop = stop, half = 0, open = 1;
  for (let j = start; j < rth.length; j++) {
    const b = rth[j];
    const hitStop = side === 'long' ? b.l <= curStop : b.h >= curStop;
    if (hitStop) return half + open * ((curStop - entry) * dir) / risk;
    if (scale && open === 1) {
      if ((side === 'long' ? b.h >= t1 : b.l <= t1)) {
        half = 0.5 * ((t1 - entry) * dir) / risk; open = 0.5; curStop = entry;
        if ((side === 'long' ? b.h >= t2 : b.l <= t2)) return half + 0.5 * ((t2 - entry) * dir) / risk;
        continue;
      }
    } else {
      const tgt = scale ? t2 : t1;
      if ((side === 'long' ? b.h >= tgt : b.l <= tgt)) return half + open * ((tgt - entry) * dir) / risk;
    }
    if (b.min >= FLAT) return half + open * ((b.c - entry) * dir) / risk;
  }
  const last = rth[rth.length - 1];
  return half + open * ((last.c - entry) * dir) / risk;
}

function summarize(name: string, trades: TradeResult[]): string {
  const n = trades.length;
  if (!n) return `${name.padEnd(44)} n=0`;
  const wins = trades.filter(t => t.r > 0).length;
  const total = trades.reduce((s, t) => s + t.r, 0);
  const days = [...new Set(trades.map(t => t.day))].sort();
  const mid = days[Math.floor(days.length / 2)];
  const h1 = trades.filter(t => t.day < mid).reduce((s, t) => s + t.r, 0);
  const h2 = total - h1;
  return `${name.padEnd(44)} n=${String(n).padStart(4)}  win=${(100 * wins / n).toFixed(0).padStart(3)}%  avgR=${(total / n).toFixed(3).padStart(7)}  totalR=${total.toFixed(1).padStart(7)}  1stHalfR=${h1.toFixed(1).padStart(6)}  2ndHalfR=${h2.toFixed(1).padStart(6)}`;
}

async function main() {
  const tickers = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_TICKERS;
  const data = new Map<string, Map<string, Bar[]>>();
  for (const t of tickers) {
    try {
      const bars = await fetchBars(t);
      const byDay = new Map<string, Bar[]>();
      for (const b of bars) { if (!byDay.has(b.day)) byDay.set(b.day, []); byDay.get(b.day)!.push(b); }
      data.set(t, byDay);
    } catch (e) { console.warn(String(e)); }
  }
  const allDays = [...new Set([...data.values()].flatMap(m => [...m.keys()]))].sort();
  console.log(`${data.size} tickers, ${allDays[0]} → ${allDays[allDays.length - 1]}\n`);

  const base: Variant = { name: '', doubleSweep: false, volumeSpike: false, withIbBias: false, lastEntryMin: 720, target: 'mid' };
  const variants: Variant[] = [
    { ...base, name: 'failed auction → IB mid' },
    { ...base, name: 'failed auction → VWAP', target: 'vwap' },
    { ...base, name: 'failed auction → far IB edge', target: 'far' },
    { ...base, name: 'failed auction → half mid / half far, BE', target: 'scale' },
    { ...base, name: '+ double sweep → IB mid', doubleSweep: true },
    { ...base, name: '+ double sweep → scale', doubleSweep: true, target: 'scale' },
    { ...base, name: '+ double sweep + volume spike → IB mid', doubleSweep: true, volumeSpike: true },
    { ...base, name: '+ double sweep + volume spike → scale', doubleSweep: true, volumeSpike: true, target: 'scale' },
    { ...base, name: '+ IB-candle bias → IB mid', withIbBias: true },
    { ...base, name: '+ double sweep + IB bias → scale', doubleSweep: true, withIbBias: true, target: 'scale' },
    { ...base, name: 'failed auction → IB mid, entries to 14:00', lastEntryMin: 840 },
    { ...base, name: 'failed auction, stop +10% IB → IB mid', stopPad: 0.1 },
    { ...base, name: 'failed auction, stop +25% IB → IB mid', stopPad: 0.25 },
    { ...base, name: 'dbl sweep + vol, stop +10% IB → IB mid', doubleSweep: true, volumeSpike: true, stopPad: 0.1 },
    { ...base, name: 'dbl sweep + vol, stop +5% IB → IB mid', doubleSweep: true, volumeSpike: true, stopPad: 0.05 },
    { ...base, name: 'dbl sweep + vol, stop +15% IB → IB mid', doubleSweep: true, volumeSpike: true, stopPad: 0.15 },
    { ...base, name: 'dbl sweep + vol, stop +10% IB → scale', doubleSweep: true, volumeSpike: true, stopPad: 0.1, target: 'scale' },
    { ...base, name: 'dbl sweep + vol, stop +10% IB → VWAP', doubleSweep: true, volumeSpike: true, stopPad: 0.1, target: 'vwap' },
    { ...base, name: 'dbl sweep + vol, stop +25% IB → IB mid', doubleSweep: true, volumeSpike: true, stopPad: 0.25 },
    { ...base, name: 'dbl sweep + vol, stop +25% IB → scale', doubleSweep: true, volumeSpike: true, stopPad: 0.25, target: 'scale' },
    { ...base, name: 'dbl sweep + vol, entries to 14:00 → scale', doubleSweep: true, volumeSpike: true, lastEntryMin: 840, target: 'scale' },
  ];

  for (const v of variants) {
    const trades: TradeResult[] = [];
    for (const [t, byDay] of data) {
      const days = [...byDay.keys()].sort();
      days.forEach((d, i) => trades.push(...runDay(t, byDay.get(d)!, i > 0 ? byDay.get(days[i - 1])! : null, v)));
    }
    console.log(summarize(v.name, trades));
    if (v.name.startsWith('dbl sweep + vol, stop +10%')) {
      const etfs = new Set(['SPY', 'QQQ', 'IWM', 'SMH', 'DIA', 'GLD', 'GDX']);
      console.log(summarize('   ETFs only', trades.filter(x => etfs.has(x.ticker))));
      console.log(summarize('   stocks only', trades.filter(x => !etfs.has(x.ticker))));
      console.log(summarize('   longs', trades.filter(x => x.side === 'long')));
      console.log(summarize('   shorts', trades.filter(x => x.side === 'short')));
      console.log(summarize('   10:30–11:00', trades.filter(x => x.min < 660)));
      console.log(summarize('   11:00–12:00', trades.filter(x => x.min >= 660)));
      const sp = trades.map(x => x.stopPct).sort((a, b) => a - b);
      console.log(`   stop % p25/median/p75: ${[0.25, 0.5, 0.75].map(q => (100 * sp[Math.floor(q * sp.length)]).toFixed(2)).join(' / ')}`);
      const byT: Record<string, number> = {};
      for (const x of trades) byT[x.ticker] = (byT[x.ticker] ?? 0) + x.r;
      const sorted = Object.entries(byT).sort((a, b) => b[1] - a[1]);
      console.log(`   top tickers: ${sorted.slice(0, 5).map(([t, r]) => `${t} ${r.toFixed(1)}`).join(', ')}`);
      console.log(`   worst tickers: ${sorted.slice(-5).map(([t, r]) => `${t} ${r.toFixed(1)}`).join(', ')}`);
      const ex = trades.filter(x => !sorted.slice(0, 3).some(([t]) => t === x.ticker));
      console.log(summarize('   excluding top 3 tickers', ex));
      console.log(`   days traded: ${new Set(trades.map(x => x.day)).size}, max trades in a day: ${Math.max(...Object.values(trades.reduce((m, x) => { m[x.day] = (m[x.day] ?? 0) + 1; return m; }, {} as Record<string, number>)))}`);
    }
    if (v === variants[0]) {
      const etfs = new Set(['SPY', 'QQQ', 'IWM', 'SMH', 'DIA', 'GLD', 'GDX']);
      console.log(summarize('   ETFs only', trades.filter(x => etfs.has(x.ticker))));
      console.log(summarize('   stocks only', trades.filter(x => !etfs.has(x.ticker))));
      console.log(summarize('   longs', trades.filter(x => x.side === 'long')));
      console.log(summarize('   shorts', trades.filter(x => x.side === 'short')));
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
