import { EventDetector, applyAction, manualDetail, manualKey, parseSetup, replayManual, scorerView } from '@cricstudio/cricket-engine';
import type { CricketEvent, ManualMatch, MatchDetail, ScoreAction, ScorerView } from '@cricstudio/shared';

export class StaleScore extends Error {
  constructor() {
    super('The score changed on another phone. Check it and tap again.');
  }
}

/** The hand-scored match of one studio: applies actions and produces the same updates a live feed would. */
export class ManualScoring {
  private detector: EventDetector;

  constructor(
    private readonly studioId: string,
    public match: ManualMatch | null,
    private readonly publish: (u: { detail: MatchDetail; events: CricketEvent[]; undone?: boolean }) => void,
  ) {
    if (match) {
      try {
        replayManual(match);
      } catch (e) {
        console.warn(`[scoring] ${studioId}: saved match can't be read:`, (e as Error).message);
        this.match = null;
      }
    }
    this.detector = this.prime();
  }

  private prime() {
    const d = new EventDetector(manualKey(this.studioId));
    const s = this.match && replayManual(this.match);
    d.prime(s?.balls ?? [], s?.state ?? 'pre');
    return d;
  }

  get title() {
    return this.match ? this.match.setup.teams.map((t) => t.name).join(' v ') : null;
  }

  detail(): MatchDetail | null {
    return this.match && manualDetail(this.studioId, this.match);
  }

  view(studioName: string, onAir: boolean): ScorerView {
    return scorerView(this.studioId, studioName, this.match, onAir);
  }

  /** `replace` must be explicit: a new match wipes the one being scored */
  create(setup: unknown, replace: boolean) {
    if (this.match && !replace) throw new Error('A match is already being scored here');
    this.match = { setup: parseSetup(setup), actions: [], createdAt: Date.now() };
    this.detector = this.prime();
    this.publish({ detail: this.detail()!, events: [] });
  }

  /** `n` = how many actions the scorer had seen; a repeat of a tap that already counted is refused */
  private at(n: unknown): ManualMatch {
    if (!this.match) throw new Error('Set up the match first');
    if (n !== this.match.actions.length) throw new StaleScore();
    return this.match;
  }

  act(n: unknown, action: ScoreAction) {
    const before = replayManual(this.at(n));
    this.match = applyAction(this.match!, action);
    const s = replayManual(this.match);
    // the feed-based detector only notices an innings break at the next ball; here we know right away
    const events = this.detector.process(s.balls, s.state).filter((e) => e.type !== 'INNINGS_END');
    if (s.state !== 'post' && s.innings.at(-1)?.closed && !before.innings.at(-1)?.closed) {
      events.push({ type: 'INNINGS_END', matchKey: manualKey(this.studioId), title: 'Innings Break', subtitle: `Target ${s.innings[0].runs + 1}`, value: 1, ts: Date.now() });
    }
    for (const e of events) if (e.type === 'MATCH_END') e.subtitle = s.result;
    this.publish({ detail: this.detail()!, events });
  }

  undo(n: unknown) {
    const m = this.at(n);
    if (!m.actions.length) throw new Error('Nothing to undo');
    this.match = { ...m, actions: m.actions.slice(0, -1) };
    this.detector = this.prime();
    this.publish({ detail: this.detail()!, events: [], undone: true });
  }

  rename(id: unknown, name: unknown) {
    if (!this.match) throw new Error('Set up the match first');
    const clean = String(name ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!clean) throw new Error('Enter a name');
    const setup = structuredClone(this.match.setup);
    const p = setup.teams.flatMap((t) => t.players).find((x) => x.id === id);
    if (!p) throw new Error('Unknown player');
    p.name = clean;
    this.match = { ...this.match, setup };
    this.publish({ detail: this.detail()!, events: [] });
  }
}
