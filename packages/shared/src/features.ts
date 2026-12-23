// Contracts for manual scoring, clips, audience chat + voting, alerts, accounts and sponsor reports.
import type { MatchDetail, Platform } from './index';

/* ---------------- manual scoring ---------------- */

export interface ManualTeam {
  name: string;
  abbr: string;
  color: string;
  players: { id: string; name: string }[];
}

export interface ManualSetup {
  title: string; // "Sunday League"
  venue: string;
  overs: number;
  /** players per side; all out at one fewer wicket */
  side: number;
  teams: [ManualTeam, ManualTeam];
  battingFirst: 0 | 1;
  tossWinner: 0 | 1 | null;
}

export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'run out' | 'hit wicket';
export type ExtraKind = 'wide' | 'noball' | 'bye' | 'legbye';

export type ScoreAction =
  | { t: 'start'; striker: string; nonStriker: string; bowler: string }
  /** `runs`: off the bat, or the byes/leg-byes, or the runs taken on top of a wide's own run */
  | { t: 'ball'; runs: number; extra?: ExtraKind; wicket?: { kind: WicketKind; out?: 'striker' | 'nonStriker'; fielder?: string }; ts?: number }
  | { t: 'batter'; id: string }
  | { t: 'bowler'; id: string }
  | { t: 'swap' }
  | { t: 'retire'; who: 'striker' | 'nonStriker' }
  | { t: 'endInnings' }
  | { t: 'abandon' };

export interface ManualMatch {
  setup: ManualSetup;
  actions: ScoreAction[];
  createdAt: number;
}

/** What the scoring pad shows. `n` is the log length: actions carry it so a retry can't count twice. */
export interface ScorerView {
  studioName: string;
  n: number;
  onAir: boolean;
  setup: ManualSetup | null;
  detail: MatchDetail | null;
  needs: 'start' | 'batter' | 'bowler' | null;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  battingTeam: 0 | 1;
  /** players who can come in / bowl next */
  canBat: string[];
  canBowl: string[];
  thisOver: string[];
  last: string;
}

/* ---------------- clips ---------------- */

export interface Clip {
  id: string;
  title: string;
  kind: 'event' | 'manual';
  createdAt: number;
  seconds: number;
  /** public file paths; vertical is null while it is still rendering, or when it failed */
  url: string;
  vertical: string | null;
}

/* ---------------- audience chat + voting ---------------- */

export interface AudienceMessage {
  id: string;
  platform: 'youtube' | 'twitch';
  author: string;
  text: string;
  ts: number;
}

export interface AudienceStatus {
  twitch: { channel: string; state: 'off' | 'connecting' | 'live' | 'error'; error?: string };
  youtube: { video: string; state: 'off' | 'connecting' | 'live' | 'error'; error?: string; hasKey: boolean };
}

export interface PollState {
  options: string[];
  votes: number[];
  open: boolean;
}

/**
 * Which option a chat message votes for: "2", "#2", "!vote 2", or the option's own name.
 * Anything else is ordinary chat, so "2 wickets needed" is not a vote.
 */
export function parseVote(text: string, options: string[]): number | null {
  const t = text.trim().toLowerCase().replace(/^!?vote\s+/, '');
  const m = /^#?(\d)[.!]*$/.exec(t);
  if (m) {
    const i = Number(m[1]) - 1;
    return i >= 0 && i < options.length ? i : null;
  }
  const i = options.findIndex((o) => o.trim().toLowerCase() === t);
  return i >= 0 ? i : null;
}

/* ---------------- alerts ---------------- */

export interface AlertSettings {
  telegramChatId: string;
  hasTelegramToken: boolean;
  whatsappPhoneId: string;
  whatsappTo: string;
  hasWhatsappToken: boolean;
}

/* ---------------- sponsors ---------------- */

export interface SponsorRow {
  name: string;
  seconds: number;
  /** separate times it appeared */
  views: number;
}
export interface SponsorDay {
  day: string; // YYYY-MM-DD
  rows: SponsorRow[];
}

/** The sponsor line on screen at `now`: lines rotate from the moment the banner went on air. */
export const SPONSOR_MS = 6000;
export const sponsorIndex = (since: number, now: number, count: number) => (count ? Math.floor(Math.max(0, now - since) / SPONSOR_MS) % count : 0);

/* ---------------- replay ---------------- */

export interface ReplayState {
  /** cameras are being kept in a short buffer */
  armed: boolean;
  /** whose camera (participant id); null = spotlight, then the first guest on stage, then the host */
  source: string | null;
  /** on air now (null = not playing) */
  playing: { seq: number; startedAt: number; seconds: number; speed: number } | null;
}

/* ---------------- accounts ---------------- */

export interface AccountUser {
  id: string;
  email: string;
  name: string;
}
export interface AccountStudio {
  id: string;
  name: string;
  matchKey: string | null;
  createdAt: number;
  hostToken: string;
  guestToken: string;
  programToken: string;
  role: 'owner' | 'producer';
}
export interface TeamMember {
  userId: string;
  email: string;
  name: string;
  role: 'owner' | 'producer';
}

export type { Platform };
