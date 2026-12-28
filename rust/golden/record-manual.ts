// Records what the original scoring engine does with typed setups, chat votes and random matches
// (valid and invalid taps alike), so the Rust port can be held to it.
// Run from the repo root:  npx tsx rust/golden/record-manual.ts
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ManualMatch, ScoreAction } from '../../packages/shared/src/index';
import { parseVote } from '../../packages/shared/src/index';
import { EventDetector, applyAction, parseSetup, replayManual, scorerView } from '../../packages/cricket-engine/src/index';

const lines: string[] = [];
const put = (v: unknown) => lines.push(JSON.stringify(v));
const attempt = <T>(f: () => T) => {
  try {
    return { ok: f() };
  } catch (e) {
    return { error: (e as Error).message };
  }
};
const canon = (v: any): any =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, k === 'lastUpdated' ? 0 : canon(x)])) : v;
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(canon(v))).digest('hex').slice(0, 20);

let seed = 20261223;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];

const base = { overs: 2, side: 4, teams: [{ name: 'Lions Club' }, { name: 'Tigers', players: ['Asha', 'Bina'] }], battingFirst: 0 };
const setups: any[] = [
  base, null, {}, [], 'x', { ...base, overs: 0 }, { ...base, overs: '3' }, { ...base, overs: 2.5 }, { ...base, overs: 51 }, { ...base, overs: null }, { ...base, side: 1 }, { ...base, side: '5' }, { ...base, side: null },
  { ...base, side: 12 }, { ...base, teams: [{ name: '' }, { name: 'x' }] }, { ...base, teams: [{ name: 'x' }] }, { ...base, battingFirst: 1, tossWinner: 1 }, { ...base, battingFirst: '1', tossWinner: 0 },
  { ...base, title: '  <b>Sunday</b>   cup ', venue: 'x'.repeat(90) }, { ...base, teams: [{ name: 'भारत एकादश', color: '#ABCDEF', abbr: 'ind' }, { name: 'straße', color: 'red', players: [{ name: ' A  B ' }, '', null, 7, 'C<D>'] }] },
  { ...base, teams: [{ name: 'One', abbr: 'toolong', players: Array.from({ length: 20 }, (_, i) => `P ${i}`) }, { name: 'The Very Long Named Club', color: '#12345' }] },
];
for (const s of setups) put({ kind: 'setup', input: s, out: attempt(() => parseSetup(s)) });

const options = ['India', 'West Indies', ' Draw '];
for (const t of ['1', '#2', '!vote 2', 'vote  3', '!vote', 'vote', ' west indies ', '2!', '2..!', '4', '0', '2 wickets needed', 'india will win', '', '#', '#India', '!VOTE India', 'draw', '12', 'voter 1']) put({ kind: 'vote', text: t, options, out: parseVote(t, options) });

for (let g = 0; g < 24; g++) {
  const raw = { overs: pick([1, 2, 3]), side: pick([2, 3, 5, 11]), teams: [{ name: 'Lions Club', players: ['Virat Rao'] }, { name: 'Tigers', players: ['Asha', 'Bina'] }], battingFirst: pick([0, 1]), tossWinner: pick([0, 1, null]) };
  let m: ManualMatch = { setup: parseSetup(raw), actions: [], createdAt: 1 };
  const det = new EventDetector('manual:s');
  det.prime([], 'pre');
  const steps: unknown[] = [];
  const messy = g % 3 === 0;
  for (let n = 0; n < 90; n++) {
    const v = scorerView('s', 'Studio', m, true);
    if (v.detail?.state === 'post' && rnd() < 0.7) break;
    const anyone = () => `${pick(['a', 'b', 'c'])}${1 + Math.floor(rnd() * 12)}`;
    const good = (): ScoreAction => {
      if (v.needs === 'start') return { t: 'start', striker: v.canBat[0], nonStriker: v.canBat[1], bowler: pick(v.canBowl) };
      if (v.needs === 'batter') return { t: 'batter', id: pick(v.canBat) };
      if (v.needs === 'bowler') return { t: 'bowler', id: pick(v.canBowl) };
      const r = rnd();
      if (r < 0.03) return { t: 'swap' };
      if (r < 0.05) return { t: 'retire', who: pick(['striker', 'nonStriker'] as const) };
      if (r < 0.06) return { t: 'endInnings' };
      if (r < 0.2) return { t: 'ball', runs: pick([0, 0, 1, 2, 4]), extra: pick(['wide', 'noball'] as const) };
      if (r < 0.28) return { t: 'ball', runs: pick([1, 2, 4]), extra: pick(['bye', 'legbye'] as const) };
      if (r < 0.36) return { t: 'ball', runs: 0, wicket: { kind: pick(['bowled', 'caught', 'lbw', 'stumped', 'hit wicket'] as const), fielder: pick(['Asha', 'Virat Rao', '', ' <i>Sub</i> ']) } };
      if (r < 0.42) return { t: 'ball', runs: pick([0, 1, 2]), extra: pick([undefined, 'noball', 'wide', 'bye'] as const), wicket: { kind: 'run out', out: pick(['striker', 'nonStriker'] as const), fielder: pick(['', 'Bina']) } };
      return { t: 'ball', runs: pick([0, 0, 1, 1, 2, 3, 4, 6, 5]) };
    };
    const odd = (): any =>
      pick<any>([
        null, {}, { t: 'nope' }, { t: 'ball' }, { t: 'ball', runs: '4' }, { t: 'ball', runs: 8 }, { t: 'ball', runs: 1.5 }, { t: 'ball', runs: 0, extra: 'zzz' }, { t: 'ball', runs: 0, extra: 'bye' }, { t: 'ball', runs: 0, wicket: { kind: 'nope' } },
        { t: 'ball', runs: 1, wicket: { kind: 'bowled' } }, { t: 'ball', runs: 0, extra: pick(['noball', 'wide', 'bye']), wicket: { kind: pick(['lbw', 'stumped', 'caught']) } }, { t: 'batter', id: anyone() }, { t: 'bowler', id: anyone() },
        { t: 'start', striker: anyone(), nonStriker: anyone(), bowler: anyone() }, { t: 'start' }, { t: 'retire', who: 'x' }, { t: 'batter' }, ...(rnd() < 0.05 ? [{ t: 'abandon' }] : []),
      ]);
    const a = messy && rnd() < 0.35 ? odd() : good();
    const r = attempt(() => applyAction(m, a, 1000 + n));
    if (r.ok) m = r.ok;
    const s = replayManual(m);
    steps.push({ a, error: r.error, view: sha(scorerView('s', 'Studio', m, true)), events: sha(det.process(s.balls, s.state, 5)) });
  }
  put({ kind: 'match', input: raw, steps, saved: m });
}
const out = join(resolve(import.meta.dirname, '..', '..'), 'rust', 'engine', 'tests', 'golden', 'manual.jsonl');
writeFileSync(out, `${lines.join('\n')}\n`);
console.log(`${lines.length} cases`);
