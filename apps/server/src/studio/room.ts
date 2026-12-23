import { existsSync } from 'node:fs';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Server } from 'socket.io';
import { BACKGROUNDS, EDGE_LANG_VOICES, GNANI_VOICES, type LiveStatus, type AiCommentaryStatus, type ChatMessage, type CommentaryLine, type CricketEvent, type MatchDetail, type MatchListItem, type Participant, type StudioState, type SttProvider, type Suggestion } from '@cricstudio/shared';
import { eventFacts, geminiCommentary, gnaniSpeech, matchFacts } from '../commentary/ai';
import { AutomationEngine } from '../automation/rules';
import { Commentator } from '../commentary/commentator';
import { translateLine } from '../commentary/translate';
import { config } from '../config';
import { DEMO_KEY } from '../espn/demo';
import type { MatchHub } from '../espn/hub';
import { decrypt, encrypt } from '../store/crypto';
import { CLOUD_STT, cricketHints, silentWav, transcribeWith, type CloudStt } from '../stt/providers';
import type { Repo, StudioRecord } from '../store/repo';
import { isManualKey, manualKey } from '@cricstudio/cricket-engine';
import type { ScorerView } from '@cricstudio/shared';
import { AlertSender, StreamWatch } from '../features/alerts';
import { AudienceFeed, Poll } from '../features/audience';
import { Clips } from '../features/clips';
import { ManualScoring } from '../features/scoring';
import { SponsorLog } from '../features/sponsors';
import type { AudienceMessage } from '@cricstudio/shared';
import type { Bus } from '../bus';
import { LivePipeline, type StreamTarget } from '../stream/pipeline';
import { CloudProducer, findChrome } from '../worker/cloudProducer';

export const LEASE_TTL_MS = 20_000;
export const liveLeaseKey = (studioId: string) => `cs:live:${studioId}`;
const PERSISTED = ['scene', 'baseScene', 'automation', 'rules', 'music', 'brand', 'countdownTo', 'announcement', 'banner', 'spotlightId', 'autopilot', 'wantLive', 'stt', 'poll', 'autoClips'] as const;

export function defaultState(rec: StudioRecord): StudioState {
  return {
    id: rec.id,
    name: rec.name,
    matchKey: rec.matchKey,
    participants: [],
    scene: 'startingSoon',
    baseScene: 'startingSoon',
    sceneUntil: null,
    overlay: null,
    automation: 'auto',
    rules: {
      wicket: true,
      boundary: true,
      overEnd: true,
      milestones: true,
      inningsBreak: true,
      idleRotation: true,
      idleSeconds: 75,
    },
    pinnedUntil: 0,
    live: { state: 'idle', mode: 'mesh', destinations: [] },
    music: { track: 'stadium-anthem', playing: false, volume: 0.35, duck: true, ambience: { on: false, volume: 0.3, mood: 'buzzing' } },
    brand: {
      title: rec.name,
      ticker: 'Welcome to the live cricket show! Drop your predictions in the chat 🏏',
      accent: '#1a73e8',
      showScorebug: true,
      showTicker: true,
      captions: false,
      sfx: true,
      sfxVolume: 0.8,
      background: 'stadiumNight',
      transition: 'mixed',
      fontPair: 'theme',
      fx3d: true,
      pollQuestion: 'Who wins this match? Vote in the comments!',
      camBubbles: false,
      camBubblesAllScenes: true,
      camBubbleCorner: 'br',
      camBubbleSize: 220,
      camBubbleShape: 'ball',
      camBubbleSlots: {},
    },
    countdownTo: null,
    spotlightId: null,
    autopilot: {
      enabled: false,
      sceneSeconds: 45,
      scoreShare: 0.7,
      includeCameras: false,
      commentator: true,
      voice: config.ttsVoice,
      chatterSeconds: 35,
      autoMusic: true,
      autoMatch: true,
      cloud: false,
      writer: 'templates',
      voiceEngine: 'edge',
      gnaniVoice: 'Shubham',
      commentaryLanguage: 'en-IN',
    },
    stt: { provider: 'browser', language: 'en-IN', geminiModel: 'gemini-2.5-flash', configured: { gnani: false, google: false, gemini: false } },
    transition: 'fadeZoom',
    wantLive: false,
    replay: { armed: false, source: null, playing: null },
    autoClips: true,
  };
}

/** prefer international cricket, then major T20 leagues, then everything else */
function matchRank(m: MatchListItem): number {
  const t = `${m.leagueName} ${m.description}`.toLowerCase();
  let r = m.state === 'in' ? 1000 : m.state === 'pre' ? 0 : -1000;
  if (/world cup|champions trophy|asia cup|tour of|test|odi|t20i/.test(t)) r += 300;
  if (/premier league|ipl|big bash|psl|caribbean|sa20|hundred|major league|ilt20|wpl/.test(t)) r += 200;
  if (/women/.test(t)) r += 20;
  if (m.teams.some((x) => x.score)) r += 10;
  return r;
}

export class StudioRoom {
  state: StudioState;
  automation: AutomationEngine;
  commentator: Commentator;
  chat: ChatMessage[] = [];
  pipeline: LivePipeline | null = null;
  cloud: CloudProducer | null = null;
  producerId: string | null = null; // cloud producer socket
  hostLeftTimer: NodeJS.Timeout | null = null;
  readonly loadedAt = Date.now();
  /** set by the manager: called when this room may no longer be needed on this instance */
  onIdle: () => void = () => {};
  private starting = false;
  private unsubMatch: (() => void) | null = null;
  private emitQueued = false;
  private persistTimer: NodeJS.Timeout | null = null;
  private autoMatchTimer: NodeJS.Timeout;
  private postSince = 0;
  latestMatch: MatchDetail | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  /** encrypted speech-to-text API keys (never broadcast) */
  private sttKeys: Partial<Record<CloudStt, string>> = {};
  /** phones on the scoring pad (they are not participants, but they keep the room open) */
  readonly scorers = new Set<string>();
  readonly scoring: ManualScoring;
  readonly sponsors: SponsorLog;
  readonly alerts: AlertSender;
  readonly audience: AudienceFeed;
  readonly poll: Poll;
  readonly clips: Clips;
  readonly audienceLog: AudienceMessage[] = [];
  private audienceOut: AudienceMessage[] = [];
  private featureTimer: NodeJS.Timeout | null = null;
  private replayTimer: NodeJS.Timeout | null = null;
  private replaySeq = 0;
  private second: NodeJS.Timeout;

  constructor(
    readonly record: StudioRecord,
    private readonly io: Server,
    private readonly hub: MatchHub,
    private readonly repo: Repo,
    private readonly bus: Bus,
  ) {
    const base = defaultState(record);
    let saved: Partial<StudioState> = {};
    try {
      saved = JSON.parse(record.settings || '{}');
    } catch {
      /* ignore */
    }
    this.state = {
      ...base,
      ...Object.fromEntries(PERSISTED.filter((k) => saved[k] !== undefined).map((k) => [k, saved[k]])),
      rules: { ...base.rules, ...(saved.rules ?? {}) },
      brand: { ...base.brand, ...(saved.brand ?? {}), ...(BACKGROUNDS.some((x) => x.id === saved.brand?.background) ? {} : { background: base.brand.background }) },
      music: { ...base.music, ...(saved.music ?? {}), playing: false },
      // studios saved with the old 8 s default move to the new 45 s default
      autopilot: { ...base.autopilot, ...(saved.autopilot ?? {}), ...(saved.autopilot?.sceneSeconds === 8 ? { sceneSeconds: 45 } : {}) },
      stt: { ...base.stt, ...(saved.stt ?? {}) },
    };
    // speech-to-text API keys: encrypted at rest, kept out of the broadcast state
    const savedKeys = ((saved as { sttKeys?: Partial<Record<CloudStt, string>> }).sttKeys ?? {}) as Partial<Record<CloudStt, string>>;
    for (const p of CLOUD_STT) if (typeof savedKeys[p] === 'string' && savedKeys[p]) this.sttKeys[p] = savedKeys[p];
    this.state.stt.configured = { gnani: !!this.sttKeys.gnani, google: !!this.sttKeys.google, gemini: !!this.sttKeys.gemini };
    this.state.sceneUntil = null;
    if (this.state.scene !== this.state.baseScene) this.state.scene = this.state.baseScene;
    this.automation = new AutomationEngine({
      state: () => this.state,
      commit: () => this.commit(),
      suggest: (s) => this.suggest(s),
      match: () => this.latestMatch,
    });
    this.commentator = new Commentator({
      enabled: () => this.state.autopilot.commentator && (this.state.autopilot.enabled || this.isLive),
      voice: () => this.state.autopilot.voice,
      chatterSeconds: () => this.state.autopilot.chatterSeconds,
      match: () => this.latestMatch,
      poll: () => this.state.brand.pollQuestion,
      countdownTo: () => this.state.countdownTo,
      emit: (line) => this.speak(line),
      write: (ev, fallback, recent) => this.writeLine(ev, fallback, recent),
    });
    this.autoMatchTimer = setInterval(() => void this.autoMatch(), 60_000);
    this.autoMatchTimer.unref?.();

    const priv = saved as { manual?: any; sponsorLog?: any; alerts?: any; audience?: any };
    this.scoring = new ManualScoring(record.id, priv.manual ?? null, (u) => this.onScore(u));
    this.state.manualMatch = this.scoring.title;
    this.sponsors = new SponsorLog(priv.sponsorLog);
    this.alerts = new AlertSender(priv.alerts);
    this.poll = new Poll(this.state.poll);
    this.clips = new Clips(
      record.id,
      (list) => this.toHost('clips:list', list),
      (line) => this.logToHost(line),
    );
    this.audience = new AudienceFeed(
      priv.audience,
      (m, voter) => this.onAudience(m, voter),
      () => this.commit(),
    );
    this.state.audience = this.audience.status;
    this.second = setInterval(() => this.everySecond(), 1000);
    this.second.unref?.();
    if (record.matchKey) this.setMatch(record.matchKey);
  }

  get roomName() {
    return `studio:${this.state.id}`;
  }

  get host(): Participant | undefined {
    return this.state.participants.find((p) => p.role === 'host');
  }

  get isLive() {
    return !!this.pipeline?.running;
  }

  guests(): Participant[] {
    return this.state.participants.filter((p) => p.role === 'guest');
  }

  /* ---------------- match scored by hand ---------------- */

  private get scoringOnAir() {
    return this.state.matchKey === manualKey(this.state.id);
  }

  scorerView(): ScorerView {
    return this.scoring.view(this.state.name, this.scoringOnAir);
  }

  private onScore({ detail, events, undone }: { detail: MatchDetail; events: CricketEvent[]; undone?: boolean }) {
    this.state.manualMatch = this.scoring.title;
    if (this.scoringOnAir) {
      if (undone) {
        this.automation.dropOverlays();
        this.clips.cancel();
      }
      this.onMatch(detail, events, false);
    } else if (!this.state.matchKey) this.setMatch(manualKey(this.state.id)); // nothing else is on: show it
    this.commit();
    this.io.to(this.scoreRoom).emit('score:view', this.scorerView());
  }

  get scoreRoom() {
    return `score:${this.state.id}`;
  }

  private onMatch(detail: MatchDetail, events: CricketEvent[], first: boolean) {
    this.latestMatch = detail;
    this.io.to(this.roomName).emit('match:update', detail);
    if (first && this.state.autopilot.enabled) {
      this.commentator.intro(detail, this.state.brand.title);
      // open the show on the new match with the 3D fly-in; the rotation carries on after it
      this.automation.cut('intro3d', { base: true });
      this.commit();
    }
    if (events.length) {
      this.io.to(this.roomName).emit('match:events', events);
      this.automation.onEvents(events);
      this.commentator.onEvents(events);
      if (this.isLive && this.state.autoClips !== false) this.clips.onEvents(events);
    }
  }

  setMatch(key: string | null) {
    // a hand-scored match only exists inside its own studio
    if (isManualKey(key) && (key !== manualKey(this.state.id) || !this.scoring.match)) key = null;
    const wasScoring = this.scoringOnAir;
    this.unsubMatch?.();
    this.unsubMatch = null;
    this.latestMatch = null;
    this.postSince = 0;
    this.state.matchKey = key;
    this.automation.refreshPlaylist();
    if (isManualKey(key)) this.onMatch(this.scoring.detail()!, [], true);
    else if (key) {
      let first = true;
      this.unsubMatch = this.hub.subscribe(key, ({ detail, events }) => {
        this.onMatch(detail, events, first);
        first = false;
      });
    }
    if (wasScoring !== this.scoringOnAir) this.io.to(this.scoreRoom).emit('score:view', this.scorerView());
    // a database hiccup here must not become an unhandled rejection (that ends the process)
    this.repo.updateStudio(this.state.id, { matchKey: key }).catch((e) => console.warn(`[studio] save match ${this.state.id} failed:`, (e as Error).message));
    this.commit();
  }

  /** 24/7: keep a live match on air; fall back to the demo replay when nothing is live. */
  async autoMatch(force = false) {
    const ap = this.state.autopilot;
    // someone is scoring this match by hand: only the host switches away from it
    if (!ap.enabled || !ap.autoMatch || this.scoringOnAir) return;
    const cur = this.latestMatch;
    if (cur?.state === 'post') this.postSince ||= Date.now();
    const curDone = !!cur && cur.state === 'post' && Date.now() - this.postSince > 10 * 60_000;
    // a match the host picked stays on air (and in the commentary) until it is over, even before the first ball
    const curIdle = !this.state.matchKey || this.state.matchKey === DEMO_KEY;
    if (!force && !curDone && !curIdle) return;
    const list = (await this.hub.listMatches()).filter((m) => !m.isDemo);
    const best = list.filter((m) => m.state === 'in').sort((a, b) => matchRank(b) - matchRank(a))[0];
    const key = best ? `${best.leagueId}:${best.id}` : DEMO_KEY;
    if (key !== this.state.matchKey) {
      this.setMatch(key);
      const text = best ? `We're heading over to ${best.name}. ${best.statusText}.` : 'No live matches right now, so here is a classic replay.';
      void this.localize(text).then((l) => this.speakText(l.text, 2, l.lang));
    }
  }

  /* ---------------- commentary ---------------- */

  /**
   * Language the commentary is actually spoken in. Edge has no Punjabi voice, so Punjabi is
   * commentated in Hindi unless Gnani (which speaks Punjabi) is doing the voice.
   */
  private spokenLang(): string {
    const ap = this.state.autopilot;
    const lang = ap.commentaryLanguage ?? 'en-IN';
    if (lang.startsWith('en') || EDGE_LANG_VOICES[lang]) return lang;
    const gnani = ap.voiceEngine === 'gnani' && !!this.sttKey('gnani') && Date.now() >= this.gnaniDownUntil;
    return gnani ? lang : 'hi-IN';
  }

  /** An English template/system line in the commentary language (free translation; English if it fails). */
  private async localize(text: string): Promise<{ text: string; lang: string }> {
    const lang = this.spokenLang();
    if (lang.startsWith('en')) return { text, lang };
    const out = await translateLine(text, lang);
    return out ? { text: out, lang } : { text, lang: 'en-IN' };
  }

  /** Gemini rewrite of a commentary moment, or the template line translated into the commentary language. */
  private async writeLine(ev: CricketEvent | null, fallback: string, recent: string[]): Promise<{ text: string; ai: boolean; lang: string }> {
    const r = await this.writeAi(ev, fallback, recent);
    if (r.ai) return { ...r, lang: this.spokenLang() };
    return { ...(await this.localize(fallback)), ai: false };
  }

  /** Gemini rewrite of a commentary moment; resolves to the template line whenever AI is off or failing. */
  private async writeAi(ev: CricketEvent | null, fallback: string, recent: string[]): Promise<{ text: string; ai: boolean }> {
    const ap = this.state.autopilot;
    if (ap.writer !== 'gemini') return { text: fallback, ai: false };
    if (Date.now() < this.geminiDownUntil) return { text: fallback, ai: false }; // cooling off after a failure
    const key = this.sttKey('gemini');
    if (!key) {
      this.setAiStatus({ writer: 'fallback', error: 'Gemini selected but no Google AI Studio key is saved' });
      return { text: fallback, ai: false };
    }
    try {
      const text = await geminiCommentary({
        key,
        model: this.state.stt.geminiModel,
        language: this.spokenLang(),
        facts: matchFacts(this.latestMatch, this.state.countdownTo),
        event: eventFacts(ev, this.latestMatch),
        fallback,
        recent,
      });
      this.setAiStatus({ writer: 'gemini', error: undefined });
      return { text, ai: true };
    } catch (e) {
      this.geminiDownUntil = Date.now() + 30_000; // don't make every line wait on a failing API
      this.setAiStatus({ writer: 'fallback', error: (e as Error).message });
      return { text: fallback, ai: false };
    }
  }

  private geminiDownUntil = 0;
  private gnaniDownUntil = 0;

  private setAiStatus(p: Partial<AiCommentaryStatus>) {
    const ap = this.state.autopilot;
    const base: AiCommentaryStatus = this.state.aiStatus ?? { writer: ap.writer === 'gemini' ? 'gemini' : 'templates', voice: ap.voiceEngine === 'gnani' ? 'gnani' : 'edge' };
    const next = { ...base, ...p };
    if (JSON.stringify(next) === JSON.stringify(this.state.aiStatus)) return;
    this.state.aiStatus = next;
    this.commit();
  }

  /** recent lines (id -> line + Gnani audio) so 'commentary:tts' can only voice what the commentator said */
  private lines = new Map<string, { line: CommentaryLine; audio?: Promise<Buffer> }>();

  private speak(lineIn: CommentaryLine) {
    const ap = this.state.autopilot;
    // commentator lines carry the language they were written/translated in; anything else is English
    const lang = lineIn.lang ?? (lineIn.ai ? this.spokenLang() : 'en-IN');
    const edgeVoice = lang.startsWith('en') ? ap.voice : (EDGE_LANG_VOICES[lang] ?? ap.voice);
    const gnani = ap.voiceEngine === 'gnani' && !!this.sttKey('gnani') && Date.now() >= this.gnaniDownUntil;
    if (ap.voiceEngine === 'gnani' && !gnani) this.setAiStatus({ voice: 'fallback', error: 'Gnani voice selected but no Gnani key is saved' });
    const line: CommentaryLine = { ...lineIn, lang, voice: edgeVoice, engine: gnani ? 'gnani' : 'edge' };
    const entry: { line: CommentaryLine; audio?: Promise<Buffer> } = { line };
    if (gnani) {
      // start synthesis now so the audio is ready (or nearly) when the program page asks for it
      entry.audio = gnaniSpeech({
        key: this.sttKey('gnani')!,
        text: line.text,
        voice: GNANI_VOICES.some((v) => v.id === ap.gnaniVoice) ? ap.gnaniVoice! : 'Shubham',
        language: lang,
        excited: line.priority >= 2,
      });
      entry.audio.then(
        () => this.setAiStatus({ voice: 'gnani' }),
        (e: Error) => {
          this.gnaniDownUntil = Date.now() + 30_000;
          this.setAiStatus({ voice: 'fallback', error: e.message });
        },
      );
    }
    this.lines.set(line.id, entry);
    while (this.lines.size > 20) this.lines.delete(this.lines.keys().next().value!);
    this.io.to(this.roomName).emit('commentary:say', line);
    this.io.to(this.roomName).emit('captions:text', { from: 'AI Commentator', text: line.text, final: true, ts: Date.now() });
  }

  /** Host-typed announcement read out by the commentary voice, in the commentary language — even when the AI commentator is off. */
  announce(text: string) {
    void this.localize(text).then((l) => this.speak({ id: `a${Date.now()}`, text: l.text, voice: this.state.autopilot.voice, priority: 4, ts: Date.now(), lang: l.lang }));
  }

  speakText(text: string, priority = 2, lang?: string) {
    if (!this.state.autopilot.commentator) return;
    this.speak({ id: `m${Date.now()}`, text, voice: this.state.autopilot.voice, priority, ts: Date.now(), lang });
  }

  /** Gnani audio for a line this room spoke (WAV), or null -> client uses the Edge fallback voice. */
  async ttsLine(id: string): Promise<Buffer | null> {
    const e = this.lines.get(id);
    if (!e?.audio) return null;
    try {
      return await e.audio;
    } catch {
      return null;
    }
  }

  /** Check the AI commentary setup end-to-end with a sample line. */
  async testCommentary(): Promise<{ text: string; ai: boolean; lang?: string; writerError?: string; voiceOk?: boolean; voiceError?: string; audio?: Buffer }> {
    const ap = this.state.autopilot;
    const fallback = 'What a shot! That races away to the boundary for four.';
    const out: { text: string; ai: boolean; lang?: string; writerError?: string; voiceOk?: boolean; voiceError?: string; audio?: Buffer } = { text: fallback, ai: false };
    if (ap.writer === 'gemini') {
      const key = this.sttKey('gemini');
      if (!key) out.writerError = 'No Google AI Studio key saved';
      else
        try {
          out.text = await geminiCommentary({ key, model: this.state.stt.geminiModel, language: this.spokenLang(), facts: matchFacts(this.latestMatch), event: 'A cracking boundary just now.', fallback, recent: [] });
          out.ai = true;
        } catch (e) {
          out.writerError = (e as Error).message;
        }
    }
    let lang = out.ai ? this.spokenLang() : 'en-IN';
    if (!out.ai) ({ text: out.text, lang } = await this.localize(out.text));
    out.lang = lang;
    if (ap.voiceEngine === 'gnani') {
      const key = this.sttKey('gnani');
      if (!key) out.voiceError = 'No Gnani key saved';
      else
        try {
          out.audio = await gnaniSpeech({ key, text: out.text, voice: ap.gnaniVoice ?? 'Shubham', language: lang, excited: true });
          out.voiceOk = true;
        } catch (e) {
          out.voiceError = (e as Error).message;
        }
    }
    return out;
  }

  /* ---------------- live pipeline ---------------- */

  private internalWebUrl() {
    if (config.internalWebUrl) return config.internalWebUrl;
    // production serves the built UI itself; in development the Vite dev server has the latest code
    return process.env.NODE_ENV === 'production' && existsSync(config.webDist) ? `http://127.0.0.1:${config.port}` : config.publicUrl;
  }

  /** socket that must produce the WebM feed right now */
  producerSocket(): string | undefined {
    if (!this.pipeline) return undefined;
    return this.state.live.broadcaster === 'cloud' ? this.producerId ?? undefined : this.host?.id;
  }

  async loadTargets(): Promise<StreamTarget[]> {
    const dests = (await this.repo.listDestinations(this.state.id)).filter((d) => d.enabled);
    return dests.flatMap((d) => {
      try {
        return [{ id: d.id, platform: d.platform, name: d.name, url: d.url, key: decrypt(d.keyEnc) }];
      } catch {
        // STREAM_KEY_SECRET changed since this key was saved: the other platforms can still go live
        this.logToHost(`[${d.name}] skipped: its saved stream key can't be read. Enter the key again.`);
        return [];
      }
    });
  }

  async startLive(broadcaster: 'host' | 'cloud'): Promise<{ ok: boolean; error?: string }> {
    // `starting` covers the awaits below: a double click would otherwise start two encoders and
    // orphan the first, which keeps pushing to the same stream key
    if (this.pipeline?.running || this.starting) return { ok: false, error: 'Already live' };
    this.starting = true;
    try {
      return await this.goLive(broadcaster);
    } finally {
      this.starting = false;
    }
  }

  private async goLive(broadcaster: 'host' | 'cloud'): Promise<{ ok: boolean; error?: string }> {
    if (config.streamingDisabled) {
      return {
        ok: false,
        error:
          'Live streaming is off on this hosted site: Vercel cuts every connection after ~5 minutes, which ends YouTube streams. ' +
          'Run CricStudio on your PC (npm run dev) and go live from http://localhost:5180.',
      };
    }
    const targets = await this.loadTargets();
    if (!targets.length) return { ok: false, error: 'Add and enable at least one destination (YouTube, Facebook, X, Twitch…).' };
    if (broadcaster === 'cloud' && !findChrome()) return { ok: false, error: 'Cloud producer needs Chrome/Chromium on the server (set CHROME_PATH).' };
    // one encoder per studio across all server instances — two would fight over the same stream keys
    if (!(await this.bus.tryLock(this.leaseKey, LEASE_TTL_MS))) {
      return { ok: false, error: 'This studio is already streaming from another server instance. Try again in ~20 seconds.' };
    }
    this.startLease();
    const p = new LivePipeline(this.state.id, targets, broadcaster);
    this.pipeline = p;
    const watch = new StreamWatch();
    p.on('programReset', () => this.clips.ring.reset());
    p.on('program', (buf: Buffer) => this.clips.ring.push(buf));
    let lastLogged = '';
    p.on('status', (s: LiveStatus) => {
      if (this.pipeline !== p) return;
      const sig = `${s.state}|${s.error ?? ''}|${s.destinations.map((d) => `${d.name}:${d.state}:${d.error ?? ''}`).join(',')}`;
      if (sig !== lastLogged) {
        lastLogged = sig;
        this.streamLog(`status ${s.state}${s.error ? ` · ${s.error}` : ''} · fps=${s.fps ?? '-'} speed=${s.speed ?? '-'} · ${s.destinations.map((d) => `${d.name}=${d.state}${d.error ? ` (${d.error})` : ''}`).join(', ')}`);
      }
      if (this.alerts.enabled) for (const text of watch.check(s)) void this.alert(text);
      this.state.live = { ...s, mode: 'mesh', broadcaster: this.state.live.broadcaster ?? broadcaster };
      this.commit({ persist: false }); // ~every 2 s while live; live status is never persisted
    });
    p.on('needRestart', () => {
      const id = this.producerSocket();
      if (id) this.io.to(id).emit('stream:restart');
    });
    p.on('log', (line: string) => this.logToHost(line));
    this.state.live = { ...this.state.live, broadcaster };
    p.start();
    this.state.wantLive = true;
    if (broadcaster === 'cloud') {
      this.state.autopilot = { ...this.state.autopilot, enabled: true, cloud: true };
      await this.ensureCloud();
    }
    this.commit();
    void this.persist();
    return { ok: true };
  }

  async ensureCloud() {
    if (this.cloud?.running) return;
    const web = this.internalWebUrl();
    // connect the producer's socket straight to this server (never through a dev proxy) — it carries ~6 Mbps
    const api = `http://127.0.0.1:${config.port}`;
    const url = `${web}/program/${this.state.id}?k=${encodeURIComponent(config.workerSecret)}&producer=1${web.startsWith(api) ? '' : `&api=${encodeURIComponent(api)}`}`;
    const c = new CloudProducer(this.state.id, url);
    this.cloud = c;
    c.on('log', (l: string) => this.logToHost(l));
    c.on('error', (e: Error) => {
      this.state.live = { ...this.state.live, state: 'error', error: e.message };
      this.commit();
    });
    await c.start();
  }

  /** producer (cloud page) connected → tell it to start recording if we're live */
  onProducerJoined(socketId: string) {
    this.producerId = socketId;
    if (this.pipeline?.running && this.state.live.broadcaster === 'cloud') this.io.to(socketId).emit('producer:start');
  }

  /** host browser dropped while it was the producer → hand the show to the cloud */
  scheduleFailover() {
    if (!this.pipeline?.running || this.state.live.broadcaster !== 'host') return;
    if (this.hostLeftTimer) clearTimeout(this.hostLeftTimer);
    this.hostLeftTimer = setTimeout(async () => {
      this.hostLeftTimer = null;
      if (this.host || !this.pipeline?.running) return;
      if (!findChrome()) {
        this.logToHost('Host disconnected and no cloud producer is available — stream paused.');
        return;
      }
      this.state.live = { ...this.state.live, broadcaster: 'cloud' };
      this.state.autopilot = { ...this.state.autopilot, enabled: true };
      this.commit();
      await this.ensureCloud();
    }, config.hostFailoverMs);
  }

  private get leaseKey() {
    return liveLeaseKey(this.state.id);
  }

  /** Renew the live lease; if another instance took it, stop our copy of the stream. */
  private startLease() {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = setInterval(async () => {
      if (!this.pipeline?.running) return;
      const ok = await this.bus.tryLock(this.leaseKey, LEASE_TTL_MS).catch(() => true);
      if (ok) return;
      this.logToHost('Another server instance took over this live stream — stopping the duplicate here.');
      this.stopLease();
      this.pipeline?.stop();
      this.pipeline = null;
      await this.cloud?.stop();
      this.cloud = null;
      this.onIdle(); // don't keep commentating from here alongside the new owner
    }, 5000);
    this.leaseTimer.unref?.();
  }

  private stopLease() {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = null;
    void this.bus.release(this.leaseKey).catch(() => undefined);
  }

  /** Server instance shutting down: stop cleanly but keep `wantLive` so the next instance resumes. */
  async suspendLive() {
    // settings changed in the last seconds are still waiting on the save debounce
    if (!this.pipeline?.running) return this.persistTimer ? this.persist() : undefined;
    this.pipeline.stop();
    this.pipeline = null;
    await this.cloud?.stop();
    this.cloud = null;
    this.stopLease();
    await this.persist();
  }

  async stopLive() {
    this.streamLog('stop requested (End broadcast)');
    this.state.wantLive = false;
    this.clips.flush(); // a clip still waiting for its last seconds gets what there is
    this.stopLease();
    this.pipeline?.stop();
    this.pipeline = null;
    await this.cloud?.stop();
    this.cloud = null;
    const id = this.producerId;
    if (id) this.io.to(id).emit('producer:stop');
    this.state.live = {
      ...this.state.live,
      state: 'idle',
      startedAt: undefined,
      error: undefined,
      destinations: this.state.live.destinations.map((d) => ({ ...d, state: 'idle' })),
    };
    this.commit();
    void this.persist();
  }

  /* ---------------- viewers, replay, alerts ---------------- */

  private toHost(event: string, payload: unknown) {
    const h = this.host;
    if (h) this.io.to(h.id).emit(event, payload);
  }

  private onAudience(m: AudienceMessage, voter: string) {
    this.audienceLog.push(m);
    if (this.audienceLog.length > 100) this.audienceLog.shift();
    this.audienceOut.push(m); // sent to the host once a second, however busy the chat is
    if (this.audienceOut.length > 60) this.audienceOut.shift();
    if (this.poll.vote(voter, m.text)) this.pollDirty = true;
  }
  private pollDirty = false;
  private sponsorSavedAt = 0;

  private everySecond() {
    this.sponsors.tick(this.state, this.state.live.state === 'live');
    if (this.sponsors.dirty && Date.now() - this.sponsorSavedAt > 15_000) {
      this.sponsors.dirty = false;
      this.sponsorSavedAt = Date.now();
      void this.persist();
    }
    if (this.audienceOut.length) this.toHost('audience:msgs', this.audienceOut.splice(0));
    if (this.pollDirty) this.pollChanged();
  }

  pollChanged() {
    this.pollDirty = false;
    this.state.poll = this.poll.state;
    this.commit();
  }

  /** put one viewer comment on screen for a while (null takes it off) */
  feature(id: unknown) {
    if (this.featureTimer) clearTimeout(this.featureTimer);
    this.featureTimer = null;
    const m = id === null ? null : this.audienceLog.find((x) => x.id === id);
    if (m === undefined) throw new Error('That comment is no longer available');
    this.state.featured = m;
    if (m) this.featureTimer = setTimeout(() => this.feature(null), 12_000);
    this.commit();
  }

  armReplay(armed: boolean, source: unknown) {
    const id = typeof source === 'string' && this.state.participants.some((p) => p.id === source) ? source : null;
    this.stopReplay();
    this.state.replay = { armed, source: id, playing: null };
    this.commit();
  }

  playReplay(seconds: number, speed: number) {
    if (!this.state.replay?.armed) throw new Error('Turn on instant replay first');
    this.stopReplay();
    this.state.replay = { ...this.state.replay, playing: { seq: ++this.replaySeq + this.loadedAt, startedAt: Date.now(), seconds, speed } };
    this.replayTimer = setTimeout(() => this.stopReplay(), (seconds / speed) * 1000 + 700);
    this.commit();
  }

  stopReplay() {
    if (this.replayTimer) clearTimeout(this.replayTimer);
    this.replayTimer = null;
    if (!this.state.replay?.playing) return;
    this.state.replay = { ...this.state.replay, playing: null };
    this.commit();
  }

  private async alert(text: string) {
    for (const r of await this.alerts.send(`${text}\nStudio: ${this.state.name}`)) if (!r.ok) this.logToHost(`${r.channel} alert not sent: ${r.error}`);
  }

  /** Someone was removed from the team: old links stop working and whoever used them is disconnected. */
  replaceKeys(patch: Pick<StudioRecord, 'hostTokenHash' | 'guestTokenHash' | 'programTokenHash' | 'guestTokenEnc'>) {
    Object.assign(this.record, patch);
    for (const id of [...this.state.participants.map((p) => p.id), ...this.scorers]) this.io.sockets.sockets.get(id)?.disconnect(true);
  }

  private logToHost(line: string) {
    this.streamLog(line);
    const h = this.host;
    if (h) this.io.to(h.id).emit('stream:log', line);
  }

  /** Append to data/logs/stream-<id>.log (kept small) so a stopped stream can always be diagnosed later. */
  streamLog(line: string) {
    // buffered + async: this event loop also carries the live video chunks, so it must never block on disk
    this.logBuf.push(`${new Date().toISOString()} ${line}\n`);
    if (this.logBuf.length > 500) this.logBuf.splice(0, this.logBuf.length - 500); // disk stalled: keep the newest
    if (!this.logFlushing) void this.flushLog();
  }

  private logBuf: string[] = [];
  private logFlushing = false;
  private logWrites = 0;

  private async flushLog() {
    this.logFlushing = true;
    const dir = resolve(config.dataDir, 'logs');
    const file = resolve(dir, `stream-${this.state.id}.log`);
    try {
      while (this.logBuf.length) {
        const chunk = this.logBuf.join('');
        this.logBuf = [];
        try {
          // directory + rotation check every ~50 writes, not on every line
          if (this.logWrites++ % 50 === 0) {
            await mkdir(dir, { recursive: true });
            const size = await stat(file).then(
              (st) => st.size,
              () => 0,
            );
            if (size > 2_000_000) await rename(file, `${file}.1`);
          }
          await appendFile(file, chunk);
        } catch {
          /* logging must never break streaming */
        }
      }
    } finally {
      this.logFlushing = false;
    }
  }

  /** Host browser (re)joined: if the show should be live from this browser, restart the encoder and ask it to send again. */
  async resumeHostStream(socketId: string) {
    if (!this.state.wantLive || this.pipeline?.running) return;
    if ((this.state.live.broadcaster ?? 'host') !== 'host') return;
    const res = await this.startLive('host');
    this.streamLog(`host rejoined → resume live: ${res.ok ? 'ok' : res.error}`);
    if (res.ok) this.io.to(socketId).emit('producer:start');
  }

  /* ---------------- state sync ---------------- */

  /**
   * Coalesce state broadcasts to one per tick. Saving is debounced (1.5 s) but never waits more
   * than 10 s, so a steady stream of changes can't postpone it forever.
   */
  commit(opts: { persist?: boolean } = {}) {
    if (!this.emitQueued) {
      this.emitQueued = true;
      queueMicrotask(() => {
        this.emitQueued = false;
        this.io.to(this.roomName).emit('studio:state', this.state);
      });
    }
    if (opts.persist === false) return;
    const now = Date.now();
    this.persistDueBy ||= now + 10_000;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => void this.persist(), Math.max(0, Math.min(1500, this.persistDueBy - now)));
  }

  private persistDueBy = 0;
  /** last values written, so an unchanged studio never costs a database write */
  private savedSettings: string | null = null;
  private savedName: string | null = null;

  /* ---------------- speech-to-text (live captions) ---------------- */

  /** Update provider/language/model and save or clear API keys (null/'' clears). */
  setStt(p: { provider?: SttProvider; language?: string; geminiModel?: string; keys?: Partial<Record<CloudStt, string | null>> }) {
    const stt = { ...this.state.stt };
    if (p.provider && (p.provider === 'browser' || CLOUD_STT.includes(p.provider))) stt.provider = p.provider;
    if (typeof p.language === 'string' && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(p.language)) stt.language = p.language;
    if (typeof p.geminiModel === 'string' && /^[\w.\-/]{3,80}$/.test(p.geminiModel.trim())) stt.geminiModel = p.geminiModel.trim();
    for (const k of CLOUD_STT) {
      const v = p.keys?.[k];
      if (v === undefined) continue;
      if (v === null || !String(v).trim()) delete this.sttKeys[k];
      else this.sttKeys[k] = encrypt(String(v).trim().slice(0, 400));
    }
    stt.configured = { gnani: !!this.sttKeys.gnani, google: !!this.sttKeys.google, gemini: !!this.sttKeys.gemini };
    this.state.stt = stt;
    this.state.aiStatus = undefined; // keys changed: let the AI commentary status re-evaluate
    this.geminiDownUntil = this.gnaniDownUntil = 0;
    this.commit();
    void this.persist();
    return stt;
  }

  private sttKey(p: CloudStt): string | null {
    try {
      return this.sttKeys[p] ? decrypt(this.sttKeys[p]!) : null;
    } catch {
      return null; // secret rotated
    }
  }

  /** Chosen provider first, then any other provider with a key. Throws when every cloud engine fails. */
  async transcribe(wav: Buffer): Promise<{ text: string; provider: CloudStt }> {
    const stt = this.state.stt;
    const order = [stt.provider, ...CLOUD_STT].filter((p, i, a): p is CloudStt => p !== 'browser' && a.indexOf(p) === i);
    const hints = cricketHints(this.latestMatch);
    let lastErr: Error | null = null;
    for (const p of order) {
      const key = this.sttKey(p);
      if (!key) continue;
      try {
        return { text: await transcribeWith(p, { wav, language: stt.language, key, geminiModel: stt.geminiModel, hints }), provider: p };
      } catch (e) {
        lastErr = e as Error;
        console.warn(`[stt] ${p} failed: ${lastErr.message}`);
      }
    }
    throw lastErr ?? new Error('No speech-to-text API key saved');
  }

  /** Check a key (the saved one when `key` is omitted) with half a second of silence. */
  async testStt(p: CloudStt, key?: string): Promise<{ ok: boolean; error?: string; ms: number }> {
    const k = key?.trim() || this.sttKey(p);
    const t0 = Date.now();
    if (!k) return { ok: false, error: 'No API key saved', ms: 0 };
    try {
      await transcribeWith(p, { wav: silentWav(), language: this.state.stt.language, key: k, geminiModel: this.state.stt.geminiModel, hints: [] });
      return { ok: true, ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, error: (e as Error).message, ms: Date.now() - t0 };
    }
  }

  async persist() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.persistDueBy = 0;
    const settings = JSON.stringify({ ...Object.fromEntries(PERSISTED.map((k) => [k, this.state[k]])), sttKeys: this.sttKeys, manual: this.scoring.match ?? undefined, sponsorLog: this.sponsors, alerts: this.alerts, audience: this.audience });
    const name = this.state.name;
    if (settings === this.savedSettings && name === this.savedName) return;
    this.savedSettings = settings;
    this.savedName = name;
    try {
      await this.repo.updateStudio(this.state.id, { settings, name });
    } catch (e) {
      this.savedSettings = this.savedName = null; // force a retry on the next save
      console.warn(`[studio] persist ${this.state.id} failed:`, (e as Error).message);
    }
  }

  suggest(s: Suggestion) {
    const host = this.host;
    if (host) this.io.to(host.id).emit('automation:suggestion', s);
  }

  simulate(type: CricketEvent['type']): CricketEvent {
    const last = this.latestMatch?.recentBalls.at(-1);
    const titles: Record<string, [string, string?, number?]> = {
      FOUR: ['FOUR!', last ? `${last.batsman?.name ?? 'Batter'} finds the rope` : 'Cracking shot to the fence'],
      SIX: ['SIX!', last ? `${last.batsman?.name ?? 'Batter'} goes downtown` : 'Into the stands!'],
      WICKET: ['WICKET!', last?.batsman ? `${last.batsman.name} has to go` : 'Big breakthrough', (last?.inningsWickets ?? 0) + 1],
      MILESTONE_BAT: [`FIFTY! ${last?.batsman?.name ?? ''}`.trim(), 'Raises the bat to the dressing room', 50],
      MILESTONE_BOWL: [`FIVE-WICKET HAUL! ${last?.bowler?.name ?? ''}`.trim(), 'A spell to remember', 5],
      PARTNERSHIP: ['50 PARTNERSHIP', [last?.batsman?.name, last?.nonStriker?.name].filter(Boolean).join(' & '), 50],
      HATTRICK_WATCH: ['ON A HAT-TRICK!', `${last?.bowler?.name ?? 'Bowler'} — two in two`],
      OVER_END: [`End of over ${last?.overNumber ?? 1}`, `${last?.overRuns ?? 0} runs`, last?.overNumber ?? 1],
      INNINGS_END: ['Innings Break', 'Time for the experts'],
      MATCH_END: ['Match Over', this.latestMatch?.summary ?? ''],
    };
    const [title, subtitle, value] = titles[type] ?? [type];
    const ev: CricketEvent = {
      type,
      matchKey: this.state.matchKey ?? 'sim',
      ball: last,
      title,
      subtitle,
      value,
      player: last?.batsman?.name,
      ts: Date.now(),
    };
    this.io.to(this.roomName).emit('match:events', [ev]);
    this.automation.applyEvent(ev);
    this.commentator.onEvents([ev]);
    return ev;
  }

  get keepAlive() {
    // `wantLive` alone is not enough: the database remembers it, and the resume loop (or the host
    // rejoining) loads the room again. LiveKit streams have no local pipeline, only this state.
    return this.isLive || this.starting || (this.state.live.mode === 'livekit' && this.state.live.state === 'live');
  }

  dispose() {
    this.stopLease();
    this.unsubMatch?.();
    this.automation.dispose();
    this.commentator.dispose();
    clearInterval(this.autoMatchTimer);
    clearInterval(this.second);
    this.stopReplay();
    if (this.featureTimer) clearTimeout(this.featureTimer);
    this.audience.dispose();
    this.pipeline?.stop();
    void this.cloud?.stop();
    if (this.persistTimer) clearTimeout(this.persistTimer);
    void this.persist();
  }
}
