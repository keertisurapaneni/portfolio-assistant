/**
 * Does scanner confidence predict swing outcomes, and would the calibrated gate help?
 * Walk-forward: each idea is scored only with ideas labeled before it, so there is no lookahead.
 * Turn on SWING_CALIBRATED_CONF=on only when the gate adds R out-of-sample on a meaningful sample.
 * Run: npx tsx src/scripts/swing-calibration-report.ts
 */
import 'dotenv/config';
import { fetchLabeledSwingIdeas } from '../lib/swing-idea-log.js';
import {
  buildSwingCalibration, requiredWinProb, confBucket, MIN_CALIBRATION_SAMPLES,
} from '../../../shared/swing-calibration.js';

const WINDOW_DAYS = 180;
const ideas = await fetchLabeledSwingIdeas();
if (ideas.length === 0) {
  console.log('No labeled swing ideas yet.');
  process.exit(0);
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : '-');
const sumR = (a: typeof ideas) => a.reduce((s, x) => s + x.outcome_r, 0);
const line = (label: string, a: typeof ideas) =>
  `${label.padEnd(26)} n ${String(a.length).padStart(4)}  WR ${pct(a.filter(x => x.outcome_r > 0).length, a.length).padStart(4)}  avg ${(a.length ? sumR(a) / a.length : 0).toFixed(2).padStart(5)}R  total ${sumR(a).toFixed(1).padStart(6)}R`;

console.log(`Labeled swing ideas: ${ideas.length} (${ideas.filter(i => i.source === 'scanner').length} scanner, ${ideas.filter(i => i.source === 'backfill').length} backfill), ${ideas[0].scan_date} → ${ideas[ideas.length - 1].scan_date}\n`);

console.log('By scanner confidence (does higher mean better?):');
for (const b of ['<=7', '8', '9+']) console.log('  ' + line(`conf ${b}`, ideas.filter(i => confBucket(i.confidence) === b)));

console.log('\nBy confidence, per month:');
const months = [...new Set(ideas.map(i => i.scan_date.slice(0, 7)))];
for (const m of months) {
  const inM = ideas.filter(i => i.scan_date.startsWith(m));
  const cells = ['<=7', '8', '9+'].map(b => {
    const a = inM.filter(i => confBucket(i.confidence) === b);
    return `${b}: ${pct(a.filter(x => x.outcome_r > 0).length, a.length)} (${a.length})`;
  });
  console.log(`  ${m}  ${cells.join('   ')}`);
}

const taken: typeof ideas = [];
const skipped: typeof ideas = [];
let cold = 0;
for (const idea of ideas) {
  const from = new Date(Date.parse(idea.scan_date) - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  const past = ideas.filter(x => x.scan_date < idea.scan_date && x.scan_date >= from);
  if (past.length < MIN_CALIBRATION_SAMPLES || idea.rr1 == null) { cold++; continue; }
  const cal = buildSwingCalibration(past.map(x => ({ confidence: x.confidence, stopPct: x.stop_pct, win: x.outcome_r > 0 })));
  (cal.estimate(idea.confidence, idea.stop_pct).p >= requiredWinProb(idea.rr1) ? taken : skipped).push(idea);
}
const scored = [...taken, ...skipped];
console.log(`\nWalk-forward calibrated gate (${cold} ideas before warm-up excluded):`);
console.log('  ' + line('all scored ideas', scored));
console.log('  ' + line('gate takes', taken));
console.log('  ' + line('gate skips', skipped));
const helps = scored.length >= 100 && sumR(taken) > sumR(scored) && (taken.length ? sumR(taken) / taken.length : 0) > (scored.length ? sumR(scored) / scored.length : 0);
console.log(`\nVerdict: ${helps
  ? 'gate ADDS R out-of-sample — OK to set SWING_CALIBRATED_CONF=on'
  : scored.length < 100 ? `not enough scored ideas yet (${scored.length}/100) — keep shadow mode`
  : 'gate does NOT add R out-of-sample — keep shadow mode'}`);

const cal = buildSwingCalibration(ideas.slice(-1000).map(x => ({ confidence: x.confidence, stopPct: x.stop_pct, win: x.outcome_r > 0 })));
console.log(`\nCurrent calibration table (base ${(cal.baseRate * 100).toFixed(0)}%):`);
for (const c of cal.table()) console.log(`  conf ${c.conf.padEnd(4)} stop ${c.stop.padEnd(6)} wins ${String(c.wins).padStart(3)}/${String(c.n).padEnd(4)} → p ${(c.p * 100).toFixed(0)}%`);
process.exit(0);
