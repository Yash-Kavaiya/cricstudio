// Shared domain types for CricStudio (server <-> web contract).

export * from './scenes';
export * from './bubbles';
export * from './features';
import type { AudienceMessage, AudienceStatus, PollState, ReplayState } from './features';
import type { CamBubbleCorner, CamBubbleShape, CamBubbleSlot } from './bubbles';
import type { BackgroundId, FontPairId, SceneId, TransitionId } from './scenes';

/* ------------------------------------------------------------------ */
/* Cricket data                                                        */
/* ------------------------------------------------------------------ */

export type MatchStateCode = 'pre' | 'in' | 'post';

export interface MatchListTeam {
  id: string;
  name: string;
  abbr: string;
  logo?: string;
  score: string;
  winner?: boolean;
}

export interface MatchListItem {
  id: string;
  leagueId: string;
  leagueName: string;
  name: string;
  description: string;
  state: MatchStateCode;
  statusText: string;
  startDate: string;
  teams: MatchListTeam[];
  isDemo?: boolean;
}

export type BallType = 'dot' | 'run' | 'four' | 'six' | 'wide' | 'noball' | 'legbye' | 'bye' | 'out';

export interface BallBatter {
  id: string;
  name: string;
  runs: number; // total runs after this ball
  balls: number;
  fours: number;
  sixes: number;
}

export interface BallBowler {
  id: string;
  name: string;
  overs: number;
  conceded: number;
  wickets: number;
  maidens: number;
}

export interface Ball {
  id: string;
  seq: number;
  innings: number;
  /** display over e.g. 4.2 */
  over: number;
  overNumber: number; // 1-based over number
  ballInOver: number;
  type: BallType;
  runs: number; // runs credited to total on this delivery
  batRuns: number; // runs off the bat
  isWicket: boolean;
  label: string; // chip label e.g. "4", "W", "1wd"
  short: string;
  text: string;
  battingTeamId: string;
  battingTeamAbbr: string;
  inningsRuns: number;
  inningsWickets: number;
  runRate: number;
  remainingBalls: number;
  ballLimit: number;
  target: number;
  overRuns: number;
  overComplete: boolean;
  batsman?: BallBatter;
  nonStriker?: BallBatter;
  bowler?: BallBowler;
  dismissalText?: string;
  dismissalType?: string;
  /** who got out, when it wasn't the batter on strike (run out at the other end) */
  outBatter?: { id: string; name: string };
  ts: number;
}

export interface BatterLine {
  id: string;
  name: string;
  headshot?: string;
  position: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  sr: number;
  dismissal: string;
  notOut: boolean;
  batted: boolean;
  /** runs per wagon-wheel zone (8 zones, clockwise from fine leg) */
  wagon?: number[];
  dotPct?: number;
  control?: number;
  preferredShot?: string;
}

export interface BowlerLine {
  id: string;
  name: string;
  headshot?: string;
  overs: number;
  maidens: number;
  conceded: number;
  wickets: number;
  econ: number;
  wides: number;
  noballs: number;
  dots: number;
}

export interface FallOfWicket {
  wicket: number;
  runs: number;
  over: number;
  batter: string;
}

export interface OverSummary {
  innings: number;
  over: number; // 1-based
  runs: number;
  wickets: number;
  cumulative: number;
  balls: string[]; // chip labels
}

export interface Innings {
  number: number;
  teamId: string;
  teamAbbr: string;
  teamName: string;
  runs: number;
  wickets: number;
  overs: number;
  target: number;
  ballLimit: number;
  isCurrent: boolean;
  description: string;
  batting: BatterLine[];
  bowling: BowlerLine[];
  extras: { wides: number; noballs: number; byes: number; legbyes: number; total: number };
  fow: FallOfWicket[];
  overSummaries: OverSummary[];
}

export interface SquadPlayer {
  id: string;
  name: string;
  role: string;
  captain: boolean;
  keeper: boolean;
  headshot?: string;
}

export interface TeamInfo {
  id: string;
  name: string;
  abbr: string;
  logo?: string;
  color: string;
  score: string;
  homeAway: 'home' | 'away';
  winner: boolean;
  squad: SquadPlayer[];
}

export interface MatchDetail {
  key: string; // `${leagueId}:${id}`
  id: string;
  leagueId: string;
  title: string; // "India v West Indies"
  series: string;
  description: string; // "4th T20I"
  venue: string;
  toss: string;
  /** scheduled start (ISO) */
  startDate?: string;
  state: MatchStateCode;
  statusText: string;
  summary: string; // "India require 151 runs"
  teams: TeamInfo[];
  innings: Innings[];
  currentInnings: number;
  battingTeamId?: string;
  recentBalls: Ball[];
  currentBatters: BatterLine[];
  currentBowler?: BowlerLine;
  partnership: { runs: number; balls: number };
  crr: number;
  rrr: number | null;
  need: { runs: number; balls: number } | null;
  notes: string[];
  lastUpdated: number;
  isDemo?: boolean;
}

/* ------------------------------------------------------------------ */
/* Events produced by the detector                                    */
/* ------------------------------------------------------------------ */

export type CricketEventType =
  | 'BALL'
  | 'FOUR'
  | 'SIX'
  | 'WICKET'
  | 'WIDE'
  | 'NOBALL'
  | 'OVER_END'
  | 'INNINGS_END'
  | 'MATCH_END'
  | 'MILESTONE_BAT'
  | 'MILESTONE_BOWL'
  | 'PARTNERSHIP'
  | 'HATTRICK_WATCH';

export interface CricketEvent {
  type: CricketEventType;
  matchKey: string;
  ball?: Ball;
  /** e.g. milestone value (50/100), partnership runs, over number */
  value?: number;
  player?: string;
  title: string;
  subtitle?: string;
  ts: number;
}

/* ------------------------------------------------------------------ */
/* Studio                                                              */
/* ------------------------------------------------------------------ */

export type Role = 'host' | 'guest' | 'program';
export const MAX_GUESTS = 4;

export interface Participant {
  id: string; // socket id
  name: string;
  role: Role;
  onStage: boolean;
  muted: boolean;
  camOff: boolean;
  screenSharing: boolean;
  joinedAt: number;
}

export type AutomationMode = 'auto' | 'assist' | 'manual';

export type Platform = 'youtube' | 'facebook' | 'x' | 'twitch' | 'custom';

export interface DestinationPublic {
  id: string;
  platform: Platform;
  name: string;
  url: string;
  keyMasked: string;
  enabled: boolean;
}

export interface DestinationStatus {
  id: string;
  platform: Platform;
  name: string;
  state: 'idle' | 'connecting' | 'live' | 'retrying' | 'error';
  error?: string;
  retries?: number;
}

export interface LiveStatus {
  state: 'idle' | 'starting' | 'live' | 'reconnecting' | 'stopping' | 'error';
  startedAt?: number;
  mode: 'mesh' | 'livekit';
  /** who composites the program: the host's browser or the cloud worker (24/7 autopilot) */
  broadcaster?: 'host' | 'cloud';
  reconnects?: number;
  fps?: number;
  bitrateKbps?: number;
  speed?: number;
  error?: string;
  destinations: DestinationStatus[];
}

export type AmbienceMood = 'calm' | 'buzzing' | 'packed';

export interface AmbienceState {
  on: boolean;
  volume: number; // 0..1
  mood: AmbienceMood;
}

export interface MusicState {
  track: string | null; // generated track id or upload url
  playing: boolean;
  volume: number; // 0..1
  duck: boolean;
  /** synthesised stadium crowd bed under the show */
  ambience?: AmbienceState;
}

export interface Branding {
  title: string;
  ticker: string;
  accent: string;
  showScorebug: boolean;
  showTicker: boolean;
  captions: boolean;
  sfx: boolean;
  sfxVolume: number;
  background: BackgroundId;
  /** transition used for manual cuts ('mixed' = vary automatically) */
  transition: TransitionId | 'mixed';
  /** font pair override for the broadcast canvas; 'theme' = use the background theme's default */
  fontPair?: FontPairId;
  /** use WebGL 3D celebrations (falls back to 2D automatically) */
  fx3d: boolean;
  pollQuestion: string;
  /** camera frames for the host and guests */
  camBubbles?: boolean;
  /** also draw frames on scenes that already show the cameras full size */
  camBubblesAllScenes?: boolean;
  camBubbleCorner?: CamBubbleCorner;
  /** frame diameter in program pixels (1920×1080); wide and stump frames scale from this */
  camBubbleSize?: number;
  /** shape used when a person has not picked their own */
  camBubbleShape?: CamBubbleShape;
  /** per participant id: position anywhere on the program, and an optional shape */
  camBubbleSlots?: Record<string, CamBubbleSlot>;
  /** lines for the sponsor banner, shown one after another */
  sponsors?: string[];
}

/** Lower banner on air: rotating sponsor lines, or the selected match's full quick score. */
export interface Banner {
  kind: 'sponsor' | 'quickScore';
  /** when it went on air (ms) */
  since: number;
}

export interface AutopilotSettings {
  /** run the show without a host: rotate scenes, music, AI commentary */
  enabled: boolean;
  sceneSeconds: number; // 5..600, default 45
  /** share of airtime for the Score scenes (live score, ball-by-ball, batting, bowling); 0..1, default 0.7 */
  scoreShare?: number;
  includeCameras: boolean;
  commentator: boolean;
  voice: string;
  /** seconds between unprompted commentary ("chatter") lines */
  chatterSeconds: number;
  autoMusic: boolean;
  /** pick a live match automatically and move on when it ends (24/7) */
  autoMatch: boolean;
  /** headless cloud worker renders + streams (no browser needed) */
  cloud: boolean;
  /** who writes the commentary: built-in templates (free) or Gemini via Google AI Studio */
  writer?: CommentaryWriter;
  /** who speaks it: free Edge neural voices or Gnani Timbre */
  voiceEngine?: CommentaryVoiceEngine;
  /** Gnani Timbre v3.0 voice id */
  gnaniVoice?: string;
  /** language the commentary is written and spoken in (BCP-47) */
  commentaryLanguage?: string;
}

export type CommentaryWriter = 'templates' | 'gemini';
export type CommentaryVoiceEngine = 'edge' | 'gnani';

/** Gnani Timbre v3.0 voices — every voice speaks all 10 Indian languages. */
export const GNANI_VOICES: { id: string; label: string }[] = [
  { id: 'Shubham', label: 'Shubham · male, energetic' },
  { id: 'Devansh', label: 'Devansh · male, young & lively' },
  { id: 'Yashraj', label: 'Yashraj · male, warm narrator' },
  { id: 'Avinash', label: 'Avinash · male, firm' },
  { id: 'Prakash', label: 'Prakash · male, steady' },
  { id: 'Harshad', label: 'Harshad · male, professional' },
  { id: 'Lakshmi', label: 'Lakshmi · female, expressive' },
  { id: 'Vasudha', label: 'Vasudha · female, expressive' },
  { id: 'Riyaa', label: 'Riyaa · female, confident' },
  { id: 'Shivani', label: 'Shivani · female, warm' },
  { id: 'Kalpana', label: 'Kalpana · female, composed' },
  { id: 'Chetana', label: 'Chetana · female, gentle' },
  { id: 'Tarika', label: 'Tarika · female, reassuring' },
];

/** Free Edge neural voices used when commentary is in an Indian language (fallback for Gnani). */
export const EDGE_LANG_VOICES: Record<string, string> = {
  'hi-IN': 'hi-IN-MadhurNeural',
  'bn-IN': 'bn-IN-BashkarNeural',
  'gu-IN': 'gu-IN-NiranjanNeural',
  'kn-IN': 'kn-IN-GaganNeural',
  'ml-IN': 'ml-IN-MidhunNeural',
  'mr-IN': 'mr-IN-ManoharNeural',
  'ta-IN': 'ta-IN-ValluvarNeural',
  'te-IN': 'te-IN-MohanNeural',
};

/** Live-caption speech-to-text engine. `browser` = free Web Speech API (Chrome/Edge), used as fallback. */
export type SttProvider = 'browser' | 'gnani' | 'google' | 'gemini';

export interface SttSettings {
  provider: SttProvider;
  /** BCP-47 language, e.g. en-IN, hi-IN */
  language: string;
  /** Google AI Studio model id for the gemini provider */
  geminiModel: string;
  /** which API keys are saved on the server (keys themselves are never sent to browsers) */
  configured: Record<Exclude<SttProvider, 'browser'>, boolean>;
}

export const STT_LANGUAGES: { code: string; label: string }[] = [
  { code: 'en-IN', label: 'English (India) · Hinglish' },
  { code: 'hi-IN', label: 'Hindi' },
  { code: 'bn-IN', label: 'Bengali' },
  { code: 'gu-IN', label: 'Gujarati' },
  { code: 'kn-IN', label: 'Kannada' },
  { code: 'ml-IN', label: 'Malayalam' },
  { code: 'mr-IN', label: 'Marathi' },
  { code: 'pa-IN', label: 'Punjabi' },
  { code: 'ta-IN', label: 'Tamil' },
  { code: 'te-IN', label: 'Telugu' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-AU', label: 'English (Australia)' },
];

export interface CommentaryLine {
  id: string;
  text: string;
  /** Edge voice (always set — it's the fallback) */
  voice: string;
  priority: number;
  ts: number;
  /** speak with Gnani via the studio socket ('commentary:tts'); falls back to `voice` */
  engine?: CommentaryVoiceEngine;
  lang?: string;
  /** written by Gemini (true) or a template */
  ai?: boolean;
}

/** live health of the AI commentary engines (not persisted) */
export interface AiCommentaryStatus {
  writer: 'templates' | 'gemini' | 'fallback';
  voice: 'edge' | 'gnani' | 'fallback';
  error?: string;
}

export const VOICES: { id: string; label: string }[] = [
  { id: 'en-IN-PrabhatNeural', label: 'Prabhat (India, male)' },
  { id: 'en-IN-NeerjaExpressiveNeural', label: 'Neerja (India, female, expressive)' },
  { id: 'en-GB-RyanNeural', label: 'Ryan (UK, male)' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia (UK, female)' },
  { id: 'en-AU-WilliamNeural', label: 'William (Australia, male)' },
  { id: 'en-AU-NatashaNeural', label: 'Natasha (Australia, female)' },
  { id: 'en-US-AndrewNeural', label: 'Andrew (US, male)' },
  { id: 'en-ZA-LukeNeural', label: 'Luke (South Africa, male)' },
];

export interface AutomationRules {
  wicket: boolean;
  boundary: boolean;
  overEnd: boolean;
  milestones: boolean;
  inningsBreak: boolean;
  idleRotation: boolean;
  idleSeconds: number;
}

export interface StudioState {
  id: string;
  name: string;
  matchKey: string | null; // `${leagueId}:${eventId}`, 'demo:replay' or `manual:${studioId}`
  /** title of the match scored by hand in this studio, if there is one */
  manualMatch?: string | null;
  /** viewer votes on the fan poll */
  poll?: PollState;
  /** viewer comment shown on screen */
  featured?: AudienceMessage | null;
  replay?: ReplayState;
  audience?: AudienceStatus;
  /** save clips of wickets, sixes and milestones while live */
  autoClips?: boolean;
  participants: Participant[];
  scene: SceneId;
  /** scene to return to after a temporary automated scene */
  baseScene: SceneId;
  sceneUntil: number | null;
  overlay: ActiveOverlay | null;
  automation: AutomationMode;
  rules: AutomationRules;
  pinnedUntil: number;
  live: LiveStatus;
  music: MusicState;
  brand: Branding;
  countdownTo: number | null;
  /** typed full-screen message for the Announcement scene (rain delay, bad light, ...) */
  announcement?: Announcement;
  banner?: Banner | null;
  spotlightId: string | null;
  autopilot: AutopilotSettings;
  /** live-caption speech-to-text engine */
  stt: SttSettings;
  /** live status of Gemini / Gnani commentary (runtime only) */
  aiStatus?: AiCommentaryStatus;
  /** transition for the current cut, chosen by the server so every renderer matches */
  transition: TransitionId;
  /** non-null when live is desired (survives restarts for 24/7 resume) */
  wantLive: boolean;
}

export interface Announcement {
  title: string;
  text: string;
  /** when the message was put on air (ms) */
  ts: number;
}

/** Countdown target for the Starting Soon scene: the manual timer, else the selected match's scheduled start. */
export function countdownTarget(state: Pick<StudioState, 'countdownTo'>, match: { state: MatchStateCode; startDate?: string } | null | undefined): { at: number; matchStart: boolean } | null {
  if (state.countdownTo) return { at: state.countdownTo, matchStart: false };
  const at = match?.state === 'pre' && match.startDate ? Date.parse(match.startDate) : NaN;
  return Number.isFinite(at) && at > Date.now() - 60 * 60_000 ? { at, matchStart: true } : null;
}

export interface ActiveOverlay {
  id: OverlayId;
  title: string;
  subtitle?: string;
  value?: number;
  sfx?: SfxId;
  startedAt: number;
  until: number;
  seq: number;
  priority?: number;
  /** which celebration animation plays (rotates per overlay type so fans never see the same one twice running) */
  variant?: number;
}

export interface Suggestion {
  id: string;
  scene?: SceneId;
  overlay?: OverlayId;
  reason: string;
  event: CricketEvent;
}

export interface ChatMessage {
  id: string;
  from: string;
  role: Role;
  text: string;
  ts: number;
}

export interface CaptionLine {
  from: string;
  text: string;
  final: boolean;
  ts: number;
}

export type SfxId =
  | 'batCrack'
  | 'crowdRoar'
  | 'boundaryHorn'
  | 'sixFanfare'
  | 'stumps'
  | 'wicketSting'
  | 'whoosh'
  | 'overChime'
  | 'applause'
  | 'milestone'
  | 'drumroll';

export type OverlayId =
  | 'four'
  | 'six'
  | 'wicket'
  | 'milestone'
  | 'fiveWickets'
  | 'partnership'
  | 'overSummary'
  | 'hattrick'
  | 'inningsEnd'
  | 'matchEnd'
  | 'custom';

/* Socket payloads ---------------------------------------------------- */

export interface JoinRequest {
  studioId: string;
  token: string;
  name: string;
  role: Role;
}

export interface JoinResponse {
  ok: boolean;
  error?: string;
  selfId?: string;
  state?: StudioState;
  iceServers?: RTCIceServerLike[];
  mediaMode?: 'mesh' | 'livekit';
}

export interface RTCIceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RtcSignal {
  from?: string;
  to: string;
  data: unknown;
}

export interface StudioCreateResponse {
  id: string;
  name: string;
  hostToken: string;
  guestToken: string;
  programToken: string;
  /** link part for the phone scoring pad */
  scorerToken: string;
}

export const PLATFORM_PRESETS: Record<Platform, { label: string; url: string; color: string; help: string }> = {
  youtube: {
    label: 'YouTube',
    url: 'rtmp://a.rtmp.youtube.com/live2',
    color: '#FF0000',
    help: 'YouTube Studio → Go live → Stream → copy "Stream key".',
  },
  facebook: {
    label: 'Facebook',
    url: 'rtmps://live-api-s.facebook.com:443/rtmp/',
    color: '#1877F2',
    help: 'Facebook → Live Producer → Streaming software → copy "Stream key".',
  },
  x: {
    label: 'X (Twitter)',
    url: 'rtmps://va.pscp.tv:443/x',
    color: '#000000',
    help: 'X Media Studio → Producer → Sources → create source → copy RTMP URL + key.',
  },
  twitch: {
    label: 'Twitch',
    url: 'rtmp://live.twitch.tv/app',
    color: '#9146FF',
    help: 'Twitch Creator Dashboard → Settings → Stream → copy "Primary Stream key".',
  },
  custom: {
    label: 'Custom RTMP',
    url: 'rtmp://',
    color: '#5f6368',
    help: 'Any RTMP/RTMPS ingest (Kick, LinkedIn, Restream, your own server…).',
  },
};
