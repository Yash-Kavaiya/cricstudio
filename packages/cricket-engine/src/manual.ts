// Manual scoring. The match is a list of actions; the score is always recomputed by replaying them,
// so undo is exact (drop the last action) and a reload can never disagree with what was scored.
import type { Ball, BallType, BatterLine, BowlerLine, Innings, ManualMatch, ManualSetup, ManualTeam, MatchDetail, ScoreAction, ScorerView, TeamInfo } from '@cricstudio/shared';
import { ballLabel, ballsToOvers, buildOverSummaries } from './normalize';

export const manualKey = (studioId: string) => `manual:${studioId}`;
export const isManualKey = (key: string | null | undefined) => !!key?.startsWith('manual:');

const BPO = 6;
const MAX_ACTIONS = 3000;
const KINDS = ['bowled', 'caught', 'lbw', 'stumped', 'run out', 'hit wicket'];
const EXTRAS = ['wide', 'noball', 'bye', 'legbye'];
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Validate what a scorer typed; short squads are filled up so scoring can start without every name. */
export function parseSetup(raw: any): ManualSetup {
  const int = (v: unknown, lo: number, hi: number, what: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${what} must be between ${lo} and ${hi}`);
    return n;
  };
  const side = int(raw?.side ?? 11, 2, 11, 'Players per side');
  const team = (t: any, i: number): ManualTeam => {
    const name = clean(t?.name, 40);
    if (!name) throw new Error(`Enter a name for team ${i + 1}`);
    const words = name.split(' ');
    const auto = words.length > 1 ? words.map((w) => w[0]).join('') : name;
    const abbr = (clean(t?.abbr, 4) || auto.slice(0, 3)).toUpperCase();
    const names: string[] = (Array.isArray(t?.players) ? t.players : []).map((p: any) => clean(p?.name ?? p, 40)).filter(Boolean).slice(0, 15);
    for (let n = names.length; n < side; n++) names.push(`${abbr}\u00a0${n + 1}`); // non-breaking space: graphics that show only the surname keep it whole
    return {
      name,
      abbr,
      color: /^#[0-9a-f]{6}$/i.test(t?.color) ? t.color : i ? '#d93025' : '#1a73e8',
      players: names.map((name, n) => ({ id: `${i ? 'b' : 'a'}${n + 1}`, name })),
    };
  };
  return {
    title: clean(raw?.title, 60) || 'Local match',
    venue: clean(raw?.venue, 60),
    overs: int(raw?.overs, 1, 50, 'Overs'),
    side,
    teams: [team(raw?.teams?.[0], 0), team(raw?.teams?.[1], 1)],
    battingFirst: raw?.battingFirst === 1 ? 1 : 0,
    tossWinner: raw?.tossWinner === 0 || raw?.tossWinner === 1 ? raw.tossWinner : null,
  };
}

interface Bat extends BatterLine {
  out: boolean;
}
interface Bowl extends BowlerLine {
  legal: number;
  overConceded: number;
}
interface Inn {
  number: number;
  team: 0 | 1;
  runs: number;
  wickets: number;
  legal: number;
  target: number;
  closed: boolean;
  bat: Map<string, Bat>;
  bowl: Map<string, Bowl>;
  extras: Innings['extras'];
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  prevBowler: string | null;
  overRuns: number;
  overBalls: string[];
  stand: { runs: number; balls: number };
}

export interface ManualState {
  innings: Inn[];
  balls: Ball[];
  state: 'pre' | 'in' | 'post';
  result: string;
  winner: 0 | 1 | null;
  last: string;
}

/** Apply every action in order. Throws a message for the scorer when one isn't possible. */
export function replayManual(m: ManualMatch): ManualState {
  const { setup } = m;
  const s: ManualState = { innings: [], balls: [], state: 'pre', result: '', winner: null, last: '' };
  const limit = setup.overs * BPO;
  const names = new Map(setup.teams.flatMap((t) => t.players.map((p) => [p.id, p.name] as const)));
  const nameOf = (id: string | null) => (id && names.get(id)) || '';
  const inTeam = (team: 0 | 1, id: string) => setup.teams[team].players.some((p) => p.id === id);

  const batter = (i: Inn, id: string) => {
    if (!inTeam(i.team, id)) throw new Error('Pick a player from the batting side');
    const ex = i.bat.get(id);
    if (ex?.out) throw new Error(`${ex.name} is already out`);
    if (id === i.striker || id === i.nonStriker) throw new Error('That player is already batting');
    if (ex) ex.dismissal = 'not out'; // back after retiring hurt
    else i.bat.set(id, { id, name: nameOf(id), position: i.bat.size + 1, runs: 0, balls: 0, fours: 0, sixes: 0, sr: 0, dismissal: 'not out', notOut: true, batted: true, out: false });
  };
  const bowler = (i: Inn, id: string) => {
    if (!inTeam(i.team ? 0 : 1, id)) throw new Error('Pick a player from the bowling side');
    if (id === i.prevBowler) throw new Error(`${nameOf(id)} bowled the last over`);
    if (!i.bowl.has(id)) i.bowl.set(id, { id, name: nameOf(id), overs: 0, maidens: 0, conceded: 0, wickets: 0, econ: 0, wides: 0, noballs: 0, dots: 0, legal: 0, overConceded: 0 });
    i.bowler = id;
  };
  const close = (i: Inn) => {
    i.closed = true;
    if (i.number === 1) return;
    s.state = 'post';
    const first = s.innings[0];
    if (i.runs >= i.target) {
      s.winner = i.team;
      s.result = `${setup.teams[i.team].name} won by ${plural(setup.side - 1 - i.wickets, 'wicket')}`;
    } else if (i.runs === first.runs) s.result = 'Match tied';
    else {
      s.winner = first.team;
      s.result = `${setup.teams[first.team].name} won by ${plural(first.runs - i.runs, 'run')}`;
    }
  };

  for (const a of m.actions) {
    if (s.state === 'post') throw new Error('The match is over');
    const cur = s.innings.at(-1);
    const open = cur && !cur.closed ? cur : null;
    const live = () => {
      if (!open) throw new Error('Pick the opening batters and bowler first');
      return open;
    };
    switch (a.t) {
      case 'start': {
        if (open) throw new Error('This innings has already started');
        const number = s.innings.length + 1;
        const team = (number === 1 ? setup.battingFirst : setup.battingFirst ? 0 : 1) as 0 | 1;
        const i: Inn = {
          number, team, runs: 0, wickets: 0, legal: 0, target: number === 2 ? s.innings[0].runs + 1 : 0, closed: false,
          bat: new Map(), bowl: new Map(), extras: { wides: 0, noballs: 0, byes: 0, legbyes: 0, total: 0 },
          striker: null, nonStriker: null, bowler: null, prevBowler: null, overRuns: 0, overBalls: [], stand: { runs: 0, balls: 0 },
        };
        batter(i, a.striker);
        i.striker = a.striker;
        batter(i, a.nonStriker);
        i.nonStriker = a.nonStriker;
        bowler(i, a.bowler);
        s.innings.push(i);
        s.state = 'in';
        s.last = `Innings ${number} started`;
        break;
      }
      case 'batter': {
        const i = live();
        if (i.striker && i.nonStriker) throw new Error('Two batters are already in');
        batter(i, a.id);
        if (!i.striker) i.striker = a.id;
        else i.nonStriker = a.id;
        s.last = `${nameOf(a.id)} comes in`;
        break;
      }
      case 'bowler': {
        const i = live();
        if (i.bowler) throw new Error('This over has a bowler');
        bowler(i, a.id);
        s.last = `${nameOf(a.id)} to bowl`;
        break;
      }
      case 'swap': {
        const i = live();
        [i.striker, i.nonStriker] = [i.nonStriker, i.striker];
        s.last = 'Batters swapped ends';
        break;
      }
      case 'retire': {
        const i = live();
        const id = i[a.who === 'nonStriker' ? 'nonStriker' : 'striker'];
        if (!id) throw new Error('No batter there');
        i.bat.get(id)!.dismissal = 'retired hurt';
        i[a.who === 'nonStriker' ? 'nonStriker' : 'striker'] = null;
        i.stand = { runs: 0, balls: 0 };
        s.last = `${nameOf(id)} retired hurt`;
        if (!available(setup, i).length) close(i);
        break;
      }
      case 'endInnings': {
        const i = live();
        s.last = `Innings ${i.number} ended`;
        close(i);
        break;
      }
      case 'abandon':
        s.state = 'post';
        s.result = 'Match abandoned';
        s.last = s.result;
        break;
      case 'ball':
        deliver(live(), a);
        break;
      default:
        throw new Error('Unknown action');
    }
  }
  return s;

  function deliver(i: Inn, a: Extract<ScoreAction, { t: 'ball' }>) {
    if (!i.striker || !i.nonStriker) throw new Error('Pick the next batter first');
    if (!i.bowler) throw new Error('Pick the bowler first');
    const { extra, wicket } = a;
    const n = a.runs;
    if (!Number.isInteger(n) || n < 0 || n > 7) throw new Error('Runs must be between 0 and 7');
    if (extra && !EXTRAS.includes(extra)) throw new Error('Unknown extra');
    if ((extra === 'bye' || extra === 'legbye') && !n && !wicket) throw new Error('Byes need at least one run');
    if (wicket) {
      if (!KINDS.includes(wicket.kind)) throw new Error('Unknown wicket type');
      if (extra === 'noball' && wicket.kind !== 'run out') throw new Error('Only a run out is possible on a no ball');
      if (extra === 'wide' && !['run out', 'stumped', 'hit wicket'].includes(wicket.kind)) throw new Error(`A batter can't be ${wicket.kind} off a wide`);
      if ((extra === 'bye' || extra === 'legbye') && wicket.kind !== 'run out') throw new Error('Only a run out is possible on byes');
      if (wicket.kind !== 'run out' && n) throw new Error('Runs only count with a run out');
    }
    const striker = i.bat.get(i.striker)!;
    const non = i.bat.get(i.nonStriker)!;
    const bw = i.bowl.get(i.bowler)!;
    const legal = extra !== 'wide' && extra !== 'noball';
    const batRuns = !extra || extra === 'noball' ? n : 0;
    const total = n + (legal ? 0 : 1);

    if (extra !== 'wide') striker.balls++;
    striker.runs += batRuns;
    // runs completed before a run out were run, so they are never a boundary
    if (batRuns === 4 && !wicket) striker.fours++;
    if (batRuns === 6 && !wicket) striker.sixes++;
    striker.sr = striker.balls ? Math.round((striker.runs / striker.balls) * 10000) / 100 : 0;

    if (extra === 'wide') (i.extras.wides += total), (bw.wides += total);
    if (extra === 'noball') i.extras.noballs++, bw.noballs++;
    if (extra === 'bye') i.extras.byes += n;
    if (extra === 'legbye') i.extras.legbyes += n;
    i.extras.total += total - batRuns;
    i.runs += total;
    i.overRuns += total;
    i.stand.runs += total;
    const conceded = extra === 'bye' || extra === 'legbye' ? 0 : total;
    bw.conceded += conceded;
    bw.overConceded += conceded;
    if (legal) {
      i.legal++;
      bw.legal++;
      i.stand.balls++;
      if (!total) bw.dots++;
    }

    let out: Bat | null = null;
    let dismissal = '';
    if (wicket) {
      out = wicket.kind === 'run out' && wicket.out === 'nonStriker' ? non : striker;
      const f = clean(wicket.fielder, 40);
      dismissal = {
        bowled: `b ${bw.name}`,
        caught: f === bw.name ? `c & b ${bw.name}` : `c ${f || 'fielder'} b ${bw.name}`,
        lbw: `lbw b ${bw.name}`,
        stumped: `st ${f || 'keeper'} b ${bw.name}`,
        'run out': f ? `run out (${f})` : 'run out',
        'hit wicket': `hit wicket b ${bw.name}`,
      }[wicket.kind];
      out.out = true;
      out.notOut = false;
      out.dismissal = dismissal;
      i.wickets++;
      if (wicket.kind !== 'run out') bw.wickets++;
    }

    const overDone = legal && i.legal % BPO === 0;
    if (overDone && !bw.overConceded) bw.maidens++;
    bw.overs = ballsToOvers(bw.legal);
    bw.econ = bw.legal ? Math.round((bw.conceded / bw.legal) * 600) / 100 : 0;

    const type: BallType = wicket ? 'out' : extra ?? (n === 0 ? 'dot' : n === 4 ? 'four' : n === 6 ? 'six' : 'run');
    const label = ballLabel(type, extra === 'noball' ? n : total, batRuns);
    i.overBalls.push(label);
    const what = wicket
      ? `OUT, ${dismissal}${n ? `, ${plural(n, 'run')}` : ''}`
      : extra
        ? { wide: total > 1 ? `${total} wides` : 'wide', noball: `no ball${n ? `, ${plural(n, 'run')}` : ''}`, bye: plural(n, 'bye'), legbye: plural(n, 'leg bye') }[extra]
        : n === 0 ? 'no run' : n === 4 ? 'FOUR' : n === 6 ? 'SIX' : plural(n, 'run');
    const short = `${bw.name} to ${striker.name}, ${what}`;
    const snap = (b: Bat) => ({ id: b.id, name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes });
    const seq = s.balls.length + 1;
    s.balls.push({
      id: `m${seq}`, seq, innings: i.number,
      over: ballsToOvers(i.legal),
      overNumber: Math.floor((i.legal - (legal ? 1 : 0)) / BPO) + 1,
      ballInOver: overDone ? BPO : i.legal % BPO,
      type, runs: total, batRuns, isWicket: !!wicket, label, short, text: short,
      battingTeamId: teamId(i.team), battingTeamAbbr: setup.teams[i.team].abbr,
      inningsRuns: i.runs, inningsWickets: i.wickets,
      runRate: i.legal ? Math.round((i.runs / i.legal) * 600) / 100 : 0,
      remainingBalls: limit - i.legal, ballLimit: limit, target: i.target,
      overRuns: i.overRuns, overComplete: overDone,
      batsman: snap(striker), nonStriker: snap(non),
      bowler: { id: bw.id, name: bw.name, overs: bw.overs, conceded: bw.conceded, wickets: bw.wickets, maidens: bw.maidens },
      dismissalText: out ? `${out.name} ${dismissal} ${out.runs} (${out.balls}b ${out.fours}x4 ${out.sixes}x6)` : undefined,
      dismissalType: wicket?.kind,
      outBatter: out && out !== striker ? { id: out.id, name: out.name } : undefined,
      ts: a.ts ?? m.createdAt,
    });
    s.last = short;

    if (n % 2) [i.striker, i.nonStriker] = [i.nonStriker, i.striker];
    if (out) {
      // caught: the new batter always takes strike; no runs are possible, so the out batter's end is the striker's
      if (i.striker === out.id) i.striker = null;
      else i.nonStriker = null;
      i.stand = { runs: 0, balls: 0 };
    }
    if (overDone) {
      [i.striker, i.nonStriker] = [i.nonStriker, i.striker];
      i.prevBowler = i.bowler;
      i.bowler = null;
      i.overRuns = 0;
      bw.overConceded = 0;
    }
    if ((i.target && i.runs >= i.target) || i.wickets >= setup.side - 1 || i.legal >= limit || (out && !available(setup, i).length)) close(i);
    else if (overDone) i.overBalls = [];
  }
}

const teamId = (t: 0 | 1) => (t ? 'm-b' : 'm-a');

const available = (setup: ManualSetup, i: Inn) =>
  setup.teams[i.team].players.filter((p) => !i.bat.get(p.id)?.out && p.id !== i.striker && p.id !== i.nonStriker).map((p) => p.id);

/** Check and append one action (returns a new match; the old one is untouched when it throws). */
export function applyAction(m: ManualMatch, a: ScoreAction, now = Date.now()): ManualMatch {
  if (m.actions.length >= MAX_ACTIONS) throw new Error('This match log is full');
  // keep only known fields: this list is stored and replayed for the whole match
  let act: ScoreAction;
  switch (a?.t) {
    case 'ball':
      act = {
        t: 'ball',
        runs: a.runs,
        ...(a.extra ? { extra: a.extra } : {}),
        ...(a.wicket ? { wicket: { kind: a.wicket.kind, ...(a.wicket.out === 'nonStriker' ? { out: 'nonStriker' as const } : {}), ...(a.wicket.fielder ? { fielder: clean(a.wicket.fielder, 40) } : {}) } } : {}),
        ts: now,
      };
      break;
    case 'start':
      act = { t: 'start', striker: String(a.striker), nonStriker: String(a.nonStriker), bowler: String(a.bowler) };
      break;
    case 'batter':
    case 'bowler':
      act = { t: a.t, id: String(a.id) };
      break;
    case 'retire':
      act = { t: 'retire', who: a.who === 'nonStriker' ? 'nonStriker' : 'striker' };
      break;
    case 'swap':
    case 'endInnings':
    case 'abandon':
      act = { t: a.t };
      break;
    default:
      throw new Error('Unknown action');
  }
  const next = { ...m, actions: [...m.actions, act] };
  replayManual(next);
  return next;
}

export function manualDetail(studioId: string, m: ManualMatch, s = replayManual(m)): MatchDetail {
  const { setup } = m;
  const cur = s.innings.at(-1);
  const limit = setup.overs * BPO;
  const innings: Innings[] = s.innings.map((i) => {
    const { overs: overSummaries, fow } = buildOverSummaries(s.balls, i.number);
    return {
      number: i.number,
      teamId: teamId(i.team),
      teamAbbr: setup.teams[i.team].abbr,
      teamName: setup.teams[i.team].name,
      runs: i.runs,
      wickets: i.wickets,
      overs: ballsToOvers(i.legal),
      target: i.target,
      ballLimit: limit,
      isCurrent: i === cur,
      description: i.closed ? 'complete' : '',
      batting: [...i.bat.values()].map(({ out: _o, ...b }) => b),
      bowling: [...i.bowl.values()].map(({ legal: _l, overConceded: _c, ...b }) => b),
      extras: i.extras,
      fow,
      overSummaries,
    };
  });

  const teams = setup.teams.map((t, n): TeamInfo => ({
    id: teamId(n as 0 | 1),
    name: t.name,
    abbr: t.abbr,
    color: t.color,
    score: s.innings.filter((i) => i.team === n).map((i) => `${i.runs}/${i.wickets} (${ballsToOvers(i.legal)}/${setup.overs} ov)`).join(''),
    homeAway: n ? 'away' : 'home',
    winner: s.winner === n,
    squad: t.players.map((p) => ({ id: p.id, name: p.name, role: 'Player', captain: false, keeper: false })),
  }));

  const chasing = s.state === 'in' && cur?.number === 2 && !cur.closed;
  const need = chasing ? { runs: Math.max(0, cur.target - cur.runs), balls: limit - cur.legal } : null;
  const summary = s.result
    || (need ? `${setup.teams[cur!.team].name} need ${plural(need.runs, 'run')} from ${plural(need.balls, 'ball')}`
      : cur?.closed ? `Innings break: ${setup.teams[cur.team ? 0 : 1].name} need ${cur.runs + 1} to win`
      : cur ? `${setup.teams[cur.team].name} batting` : 'Match starting soon');
  const tossed = setup.tossWinner;
  const id = studioId;
  return {
    key: manualKey(studioId),
    id,
    leagueId: 'manual',
    title: `${teams[0].name} v ${teams[1].name}`,
    series: setup.title,
    description: `${setup.overs}-over match`,
    venue: setup.venue,
    toss: tossed === null ? '' : `${setup.teams[tossed].name} won the toss and chose to ${tossed === setup.battingFirst ? 'bat' : 'bowl'}`,
    state: s.state,
    statusText: s.state === 'pre' ? 'Starting soon' : s.state === 'post' ? 'Result' : cur?.closed ? 'Innings break' : 'Live',
    summary,
    teams,
    innings,
    currentInnings: cur?.number ?? 0,
    battingTeamId: cur && teamId(cur.team),
    recentBalls: s.balls.slice(-60),
    currentBatters: [cur?.striker, cur?.nonStriker].flatMap((b) => innings.at(-1)?.batting.find((x) => x.id === b) ?? []),
    currentBowler: innings.at(-1)?.bowling.find((b) => b.id === (cur?.bowler ?? cur?.prevBowler)),
    partnership: { ...(cur?.stand ?? { runs: 0, balls: 0 }) },
    crr: cur?.legal ? Math.round((cur.runs / cur.legal) * 600) / 100 : 0,
    rrr: need ? (need.balls ? Math.round((need.runs / need.balls) * 600) / 100 : 0) : null,
    need,
    notes: [],
    lastUpdated: Date.now(),
  };
}

export function scorerView(studioId: string, studioName: string, m: ManualMatch | null, onAir: boolean): ScorerView {
  const base: ScorerView = { studioName, n: 0, onAir, setup: null, detail: null, needs: null, striker: null, nonStriker: null, bowler: null, battingTeam: 0, canBat: [], canBowl: [], thisOver: [], last: '' };
  if (!m) return base;
  const s = replayManual(m);
  const cur = s.innings.at(-1);
  const open = cur && !cur.closed ? cur : null;
  // between innings the "batting team" is the one about to bat
  const battingTeam = open ? open.team : cur ? (cur.team ? 0 : 1) : m.setup.battingFirst;
  const over = s.state === 'post';
  return {
    ...base,
    n: m.actions.length,
    setup: m.setup,
    detail: manualDetail(studioId, m, s),
    needs: over ? null : !open ? 'start' : !open.striker || !open.nonStriker ? 'batter' : !open.bowler ? 'bowler' : null,
    striker: open?.striker ?? null,
    nonStriker: open?.nonStriker ?? null,
    bowler: open?.bowler ?? null,
    battingTeam,
    canBat: over ? [] : open ? available(m.setup, open) : m.setup.teams[battingTeam].players.map((p) => p.id),
    canBowl: over ? [] : m.setup.teams[battingTeam ? 0 : 1].players.map((p) => p.id).filter((id) => id !== open?.prevBowler),
    thisOver: open?.overBalls ?? [],
    last: s.last,
  };
}
