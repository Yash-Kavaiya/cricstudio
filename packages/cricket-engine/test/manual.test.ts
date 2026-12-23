import { describe, expect, it } from 'vitest';
import type { ManualMatch, ScoreAction } from '@cricstudio/shared';
import { parseVote } from '@cricstudio/shared';
import { EventDetector } from '../src/detect';
import { applyAction, manualDetail, parseSetup, replayManual, scorerView } from '../src/manual';

const setup = (o: object = {}) => parseSetup({ overs: 2, side: 4, teams: [{ name: 'Lions Club' }, { name: 'Tigers', players: ['Asha', 'Bina'] }], battingFirst: 0, ...o });
const match = (o?: object): ManualMatch => ({ setup: setup(o), actions: [], createdAt: 1 });
const play = (m: ManualMatch, ...as: ScoreAction[]) => as.reduce((x, a) => applyAction(x, a, 5), m);
const start: ScoreAction = { t: 'start', striker: 'a1', nonStriker: 'a2', bowler: 'b1' };
const ball = (runs: number, o: object = {}): ScoreAction => ({ t: 'ball', runs, ...o });
const wkt = (kind: string, o: object = {}, runs = 0) => ball(runs, { wicket: { kind, ...o } });
const inn = (m: ManualMatch) => manualDetail('s', m).innings.at(-1)!;

describe('manual setup', () => {
  it('fills short squads and makes abbreviations', () => {
    const s = setup();
    expect(s.teams[0].abbr).toBe('LC');
    expect(s.teams[1].players.map((p) => p.name)).toEqual(['Asha', 'Bina', 'TIG\u00a03', 'TIG\u00a04']);
    expect(() => setup({ overs: 0 })).toThrow('Overs');
    expect(() => setup({ teams: [{ name: '' }, { name: 'x' }] })).toThrow('team 1');
  });
});

describe('manual scoring', () => {
  it('scores runs, boundaries and strike changes', () => {
    const m = play(match(), start, ball(1), ball(4), ball(6), ball(0));
    const v = scorerView('s', 'S', m, true);
    expect(v.striker).toBe('a2'); // single brought a2 on strike
    const i = inn(m);
    expect([i.runs, i.wickets, i.overs]).toEqual([11, 0, 0.4]);
    expect(i.batting.map((b) => [b.runs, b.balls, b.fours, b.sixes])).toEqual([[1, 1, 0, 0], [10, 3, 1, 1]]);
    expect(i.bowling[0]).toMatchObject({ conceded: 11, dots: 1, overs: 0.4 });
    expect(v.thisOver).toEqual(['1', '4', '6', '•']);
  });

  it('credits extras correctly', () => {
    const m = play(match(), start, ball(0, { extra: 'wide' }), ball(2, { extra: 'wide' }), ball(4, { extra: 'noball' }), ball(1, { extra: 'legbye' }), ball(2, { extra: 'bye' }));
    const i = inn(m);
    expect(i.runs).toBe(1 + 3 + 5 + 1 + 2);
    expect(i.overs).toBe(0.2); // wides and no balls don't count
    expect(i.extras).toEqual({ wides: 4, noballs: 1, byes: 2, legbyes: 1, total: 8 });
    expect(i.bowling[0]).toMatchObject({ conceded: 9, wides: 4, noballs: 1 }); // byes aren't the bowler's
    expect(i.batting[0]).toMatchObject({ runs: 4, balls: 2, fours: 1 }); // no ball is faced, wide isn't
    expect(i.batting.reduce((n, b) => n + b.runs, 0) + i.extras.total).toBe(i.runs);
  });

  it('ends the over: strike rotates, a new bowler is needed, maidens count', () => {
    let m = play(match(), start, ...Array.from({ length: 6 }, () => ball(0)));
    const v = scorerView('s', 'S', m, true);
    expect([v.striker, v.needs, v.thisOver]).toEqual(['a2', 'bowler', []]);
    expect(v.canBowl).not.toContain('b1');
    expect(inn(m).bowling[0].maidens).toBe(1);
    expect(() => play(m, { t: 'bowler', id: 'b1' })).toThrow('last over');
    expect(() => play(m, ball(1))).toThrow('bowler');
    m = play(m, { t: 'bowler', id: 'b2' }, ball(1));
    expect(replayManual(m).balls.at(-1)).toMatchObject({ overNumber: 2, over: 1.1, overRuns: 1 });
  });

  it('handles wickets, run outs at either end and who gets credit', () => {
    let m = play(match(), start, wkt('caught', { fielder: 'Bina' }));
    expect(scorerView('s', 'S', m, true)).toMatchObject({ needs: 'batter', striker: null, nonStriker: 'a2', canBat: ['a3', 'a4'] });
    expect(() => play(m, ball(1))).toThrow('next batter');
    expect(() => play(m, { t: 'batter', id: 'a1' })).toThrow('already out');
    m = play(m, { t: 'batter', id: 'a3' }, wkt('run out', { out: 'nonStriker' }, 1));
    const i = inn(m);
    expect([i.runs, i.wickets, i.bowling[0].wickets]).toEqual([1, 2, 1]);
    expect(i.batting.map((b) => b.dismissal)).toEqual(['c Bina b Asha', 'run out', 'not out']);
    expect(i.fow.map((f) => f.batter)).toEqual(['LC\u00a01', 'LC\u00a02']);
    expect(scorerView('s', 'S', m, true)).toMatchObject({ striker: null, nonStriker: 'a3' }); // they crossed
  });

  it('rejects impossible dismissals', () => {
    const m = play(match(), start);
    expect(() => play(m, ball(0, { extra: 'noball', wicket: { kind: 'bowled' } }))).toThrow('no ball');
    expect(() => play(m, ball(0, { extra: 'wide', wicket: { kind: 'lbw' } }))).toThrow('wide');
    expect(() => play(m, wkt('bowled', {}, 1))).toThrow('run out');
    expect(() => play(m, ball(1.5))).toThrow('Runs');
    expect(() => play(m, { t: 'nope' } as any)).toThrow('Unknown');
  });

  it('lets a batter retire hurt and come back', () => {
    const m = play(match(), start, ball(2), { t: 'retire', who: 'striker' }, { t: 'batter', id: 'a3' }, wkt('bowled'), { t: 'batter', id: 'a1' }, ball(3));
    expect(inn(m).wickets).toBe(1);
    expect(inn(m).batting[0]).toMatchObject({ runs: 5, dismissal: 'not out' });
  });

  const chase = (first: number[], ...rest: ScoreAction[]) => play(match({ overs: 1 }), start, ...first.map((r) => ball(r)), { t: 'start', striker: 'b1', nonStriker: 'b2', bowler: 'a1' }, ...rest);
  it('runs the chase and works out every result', () => {
    const m = chase([4, 0, 0, 0, 0, 0], ball(2));
    expect(manualDetail('s', m)).toMatchObject({ state: 'in', need: { runs: 3, balls: 5 }, rrr: 3.6, summary: 'Tigers need 3 runs from 5 balls' });
    expect(manualDetail('s', play(m, ball(3)))).toMatchObject({ state: 'post', summary: 'Tigers won by 3 wickets' });
    expect(manualDetail('s', play(m, { t: 'endInnings' })).summary).toBe('Lions Club won by 2 runs');
    expect(manualDetail('s', play(m, ball(2), { t: 'endInnings' })).summary).toBe('Match tied');
    expect(() => play(m, ball(3), ball(1))).toThrow('over');
    expect(manualDetail('s', play(m, { t: 'abandon' })).teams.some((t) => t.winner)).toBe(false);
  });

  it('is all out at side minus one', () => {
    const m = play(match(), start, wkt('bowled'), { t: 'batter', id: 'a3' }, wkt('bowled'), { t: 'batter', id: 'a4' }, wkt('bowled'));
    expect(scorerView('s', 'S', m, true)).toMatchObject({ needs: 'start', battingTeam: 1 });
    expect(manualDetail('s', m)).toMatchObject({ state: 'in', statusText: 'Innings break' });
  });

  it('undo (dropping the last action) restores the exact score', () => {
    const before = play(match(), start, ball(1), ball(4));
    const after = play(before, wkt('bowled'));
    expect(replayManual({ ...after, actions: after.actions.slice(0, -1) })).toEqual(replayManual(before));
  });

  it('drives the same broadcast events as a live match', () => {
    const d = new EventDetector('manual:s');
    let m = play(match(), start);
    d.prime(replayManual(m).balls, 'in');
    const types = (a: ScoreAction) => {
      m = play(m, a);
      const s = replayManual(m);
      return d.process(s.balls, s.state).map((e) => e.type);
    };
    expect(types(ball(6))).toEqual(['BALL', 'SIX']);
    expect(types(wkt('bowled'))).toEqual(['BALL', 'WICKET']);
    types({ t: 'batter', id: 'a3' });
    expect(types(wkt('bowled'))).toContain('HATTRICK_WATCH');
  });
});

describe('chat votes', () => {
  it('counts clear votes only', () => {
    const o = ['India', 'West Indies'];
    expect(['1', '#2', '!vote 2', ' west indies ', '2!'].map((t) => parseVote(t, o))).toEqual([0, 1, 1, 1, 1]);
    expect(['3', '0', '2 wickets needed', 'india will win', ''].map((t) => parseVote(t, o))).toEqual([null, null, null, null, null]);
  });
});
