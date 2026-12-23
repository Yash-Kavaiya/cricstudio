import { parseVote, type AudienceMessage, type AudienceStatus, type PollState } from '@cricstudio/shared';
import { decrypt, encrypt } from '../store/crypto';

const YT = 'https://www.googleapis.com/youtube/v3';
/** Each chat request costs 5 of the 10,000 free daily units: every 10 s lasts about 5.5 hours. */
const YT_POLL_MS = 10_000;
const YT_QUIET_MS = 20_000;
const MAX_VOTERS = 200_000;

const clean = (s: unknown, max: number) =>
  String(s ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ') // control and text-direction characters
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** One Twitch IRC line → chat message (null for anything else). */
export function parseTwitch(line: string): { id: string; author: string; userId: string; text: string } | null {
  const m = /^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #\w+ :(.*)$/s.exec(line);
  if (!m) return null;
  const tags = new Map((m[1] ?? '').split(';').map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)] as const));
  const text = clean(m[3].replace(/^\u0001ACTION |\u0001$/g, ''), 200);
  if (!text) return null;
  return { id: tags.get('id') || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, author: clean(tags.get('display-name')?.replace(/\\s/g, ' ') || m[2], 40), userId: tags.get('user-id') || m[2], text };
}

export const twitchChannel = (v: string) => /^(?:(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/)?@?(\w{3,25})\/?$/i.exec(v.trim())?.[1].toLowerCase() ?? null;
export const youtubeVideo = (v: string) =>
  /^[\w-]{11}$/.exec(v.trim())?.[0] ?? /(?:youtu\.be\/|[?&]v=|\/live\/|\/video\/|\/embed\/|\/shorts\/)([\w-]{11})(?![\w-])/.exec(v)?.[1] ?? null;

export class Poll {
  private voters = new Map<string, number>();
  constructor(public state: PollState | undefined) {}

  start(raw: unknown) {
    const options = (Array.isArray(raw) ? raw : []).map((o) => clean(o, 40)).filter(Boolean).slice(0, 4);
    if (options.length < 2) throw new Error('A poll needs at least two answers');
    if (new Set(options.map((o) => o.toLowerCase())).size < options.length) throw new Error('Each answer must be different');
    this.voters.clear();
    this.state = { options, votes: options.map(() => 0), open: true };
  }

  close() {
    if (this.state) this.state = { ...this.state, open: false };
  }

  clear() {
    this.voters.clear();
    this.state = undefined;
  }

  /** one vote per person; voting again moves it. Returns whether the count changed. */
  vote(voter: string, text: string) {
    if (!this.state?.open) return false;
    const i = parseVote(text, this.state.options);
    const prev = this.voters.get(voter);
    if (i === null || i === prev || (prev === undefined && this.voters.size >= MAX_VOTERS)) return false;
    this.voters.set(voter, i);
    const votes = [...this.state.votes];
    votes[i]++;
    if (prev !== undefined) votes[prev] = Math.max(0, votes[prev] - 1);
    this.state = { ...this.state, votes };
    return true;
  }
}

interface Saved {
  twitch?: string;
  youtube?: string;
  youtubeKey?: string; // encrypted
}

/** Reads public Twitch and YouTube live chat for one studio. */
export class AudienceFeed {
  private saved: Saved;
  readonly status: AudienceStatus;
  private ws: WebSocket | null = null;
  private wsTimer: NodeJS.Timeout | null = null;
  private wsWatch: NodeJS.Timeout | null = null;
  private wsBackoff = 1000;
  private ytTimer: NodeJS.Timeout | null = null;
  private ytRun = 0;
  private closed = false;

  constructor(
    saved: Saved | undefined,
    private readonly onMessage: (m: AudienceMessage, voter: string) => void,
    private readonly onStatus: () => void,
    private readonly http: typeof fetch = (...a) => fetch(...a),
  ) {
    this.saved = saved && typeof saved === 'object' ? saved : {};
    this.status = {
      twitch: { channel: this.saved.twitch ?? '', state: 'off' },
      youtube: { video: this.saved.youtube ?? '', state: 'off', hasKey: !!this.saved.youtubeKey },
    };
    if (this.saved.twitch) this.openTwitch();
    if (this.saved.youtube && this.saved.youtubeKey) this.openYoutube();
  }

  toJSON() {
    return this.saved;
  }

  /** undefined = keep, '' or null = disconnect / forget */
  save(p: { twitch?: string | null; youtube?: string | null; youtubeKey?: string | null }) {
    const next = { ...this.saved };
    if (p.twitch !== undefined) {
      const ch = p.twitch ? twitchChannel(String(p.twitch)) : '';
      if (ch === null) throw new Error('Enter a Twitch channel name or link');
      next.twitch = ch || undefined;
    }
    if (p.youtube !== undefined) {
      const v = p.youtube ? youtubeVideo(String(p.youtube)) : '';
      if (v === null) throw new Error('Paste the link of your YouTube live video');
      next.youtube = v || undefined;
    }
    if (p.youtubeKey !== undefined) next.youtubeKey = p.youtubeKey ? encrypt(String(p.youtubeKey).trim().slice(0, 200)) : undefined;
    const was = this.saved;
    this.saved = next;
    if (next.twitch !== was.twitch) {
      this.closeTwitch();
      this.status.twitch = { channel: next.twitch ?? '', state: 'off' };
      if (next.twitch) this.openTwitch();
    }
    if (next.youtube !== was.youtube || next.youtubeKey !== was.youtubeKey) {
      this.closeYoutube();
      this.status.youtube = { video: next.youtube ?? '', state: 'off', hasKey: !!next.youtubeKey };
      if (next.youtube && next.youtubeKey) this.openYoutube();
    }
    this.onStatus();
  }

  dispose() {
    this.closed = true;
    this.closeTwitch();
    this.closeYoutube();
  }

  private set(platform: 'twitch' | 'youtube', state: AudienceStatus['twitch']['state'], error?: string) {
    const s = this.status[platform];
    if (s.state === state && s.error === error) return;
    Object.assign(s, { state, error });
    this.onStatus();
  }

  /* ---- Twitch: anonymous read-only chat connection ---- */

  private openTwitch() {
    const channel = this.saved.twitch!;
    this.status.twitch.state = 'connecting';
    const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    this.ws = ws;
    // Twitch pings about every 5 minutes; a longer silence means the connection is dead
    const alive = () => {
      if (this.wsWatch) clearTimeout(this.wsWatch);
      this.wsWatch = setTimeout(() => lost('no answer from Twitch'), this.status.twitch.state === 'live' ? 6 * 60_000 : 20_000);
      this.wsWatch.unref?.();
    };
    const lost = (why: string) => {
      if (this.ws !== ws) return;
      this.closeTwitch();
      if (this.closed) return;
      this.set('twitch', 'error', `${why}, reconnecting`);
      this.wsTimer = setTimeout(() => this.openTwitch(), this.wsBackoff);
      this.wsTimer.unref?.();
      this.wsBackoff = Math.min(this.wsBackoff * 2, 60_000);
    };
    alive();
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send(`NICK justinfan${10_000 + Math.floor(Math.random() * 80_000)}`);
      ws.send(`JOIN #${channel}`);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      for (const line of String(ev.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) ws.send(`PONG${line.slice(4)}`);
        else if (/ RECONNECT$/.test(line)) return lost('Twitch asked to reconnect');
        else if (/ (ROOMSTATE|JOIN|366) /.test(line) && !line.includes('PRIVMSG')) {
          this.wsBackoff = 1000;
          this.set('twitch', 'live');
        } else {
          const m = parseTwitch(line);
          if (m) this.onMessage({ id: `t${m.id}`, platform: 'twitch', author: m.author, text: m.text, ts: Date.now() }, `t:${m.userId}`);
        }
      }
      alive();
    };
    ws.onclose = () => lost('connection closed');
    ws.onerror = () => lost('could not connect');
  }

  private closeTwitch() {
    if (this.wsTimer) clearTimeout(this.wsTimer);
    if (this.wsWatch) clearTimeout(this.wsWatch);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  /* ---- YouTube Data API with the host's own key ---- */

  private closeYoutube() {
    this.ytRun++;
    if (this.ytTimer) clearTimeout(this.ytTimer);
    this.ytTimer = null;
  }

  private openYoutube() {
    const run = ++this.ytRun;
    const since = Date.now() - 5000;
    let chat = '';
    let page = '';
    this.status.youtube.state = 'connecting';
    const get = async (path: string, q: Record<string, string>) => {
      const res = await this.http(`${YT}/${path}?${new URLSearchParams(q)}`, { headers: { 'x-goog-api-key': decrypt(this.saved.youtubeKey!) }, signal: AbortSignal.timeout(8000) });
      const j: any = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(clean(String(j?.error?.message ?? `HTTP ${res.status}`).replace(/<[^>]+>/g, ''), 160)), { reason: String(j?.error?.errors?.[0]?.reason ?? '') });
      return j;
    };
    const tick = async () => {
      let wait = YT_QUIET_MS;
      try {
        if (!chat) {
          const v = await get('videos', { part: 'liveStreamingDetails', id: this.saved.youtube! });
          if (run !== this.ytRun) return;
          chat = v.items?.[0]?.liveStreamingDetails?.activeLiveChatId ?? '';
          if (!chat) throw Object.assign(new Error(v.items?.length ? 'This video is not live yet, or its chat is off' : 'Video not found (is it private?)'), { reason: 'notLive' });
        }
        const r = await get('liveChat/messages', { liveChatId: chat, part: 'snippet,authorDetails', maxResults: '2000', ...(page ? { pageToken: page } : {}) });
        if (run !== this.ytRun) return;
        page = r.nextPageToken ?? page;
        this.set('youtube', 'live');
        let fresh = 0;
        for (const it of r.items ?? []) {
          const text = it.snippet?.type === 'textMessageEvent' ? clean(it.snippet.displayMessage, 200) : '';
          const ts = Date.parse(it.snippet?.publishedAt ?? '');
          if (!text || !(ts >= since)) continue; // the first page also returns older chat
          fresh++;
          this.onMessage({ id: `y${it.id}`, platform: 'youtube', author: clean(it.authorDetails?.displayName, 40) || 'Viewer', text, ts }, `y:${it.authorDetails?.channelId ?? it.id}`);
        }
        wait = Math.max(fresh ? YT_POLL_MS : YT_QUIET_MS, Number(r.pollingIntervalMillis) || 0);
      } catch (e) {
        if (run !== this.ytRun) return;
        const reason = (e as { reason?: string }).reason ?? '';
        const quota = /quota/i.test(reason);
        if (/liveChat(Ended|NotFound|Disabled)|pageToken/i.test(reason)) chat = page = '';
        this.set('youtube', 'error', quota ? "Today's free YouTube API limit is used up" : (e as Error).message);
        wait = quota ? 15 * 60_000 : 60_000;
      }
      if (run !== this.ytRun || this.closed) return;
      this.ytTimer = setTimeout(() => void tick(), wait);
      this.ytTimer.unref?.();
    };
    void tick();
  }
}
