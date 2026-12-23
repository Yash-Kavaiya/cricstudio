import type { AlertSettings, LiveStatus } from '@cricstudio/shared';
import { decrypt, encrypt } from '../store/crypto';

const DOWN_MS = 10_000; // ordinary reconnects take a few seconds; don't wake anyone for those
const FIRST_CONNECT_MS = 45_000;
const STEADY_MS = 15_000; // a connection that keeps flapping is still down

const ago = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`;
};

interface Track {
  downSince: number;
  upSince: number;
  everUp: boolean;
  alerted: boolean;
}

/** Turns the stream status (about every 2 s) into at most one "down" and one "back" message per outage. */
export class StreamWatch {
  private tracks = new Map<string, Track>();

  check(s: LiveStatus, now = Date.now()): string[] {
    if (s.state === 'idle') return [];
    const out: string[] = [];
    const see = (id: string, up: boolean, down: (firstTime: boolean) => string, back: (ms: number) => string) => {
      let t = this.tracks.get(id);
      if (!t) this.tracks.set(id, (t = { downSince: up ? 0 : now, upSince: up ? now : 0, everUp: up, alerted: false }));
      if (up) {
        t.upSince ||= now;
        t.everUp = true;
        if (t.downSince && now - t.upSince >= STEADY_MS) {
          if (t.alerted) out.push(back(t.upSince - t.downSince));
          t.downSince = 0;
          t.alerted = false;
        }
      } else {
        t.downSince ||= now;
        t.upSince = 0;
        if (!t.alerted && now - t.downSince >= (t.everUp ? DOWN_MS : FIRST_CONNECT_MS)) {
          t.alerted = true;
          out.push(down(!t.everUp));
        }
      }
    };
    const why = (e?: string) => (e ? ` Reason: ${e.slice(0, 160)}` : '');
    see('', s.state === 'live', () => `🔴 The show has stopped going out. CricStudio is trying to restart it.${why(s.error)}`, (ms) => `✅ The show is going out again after ${ago(ms)}.`);
    for (const d of s.destinations) {
      see(d.id, d.state === 'live', (first) => `🔴 ${d.name} ${first ? 'has not connected' : 'disconnected'}. CricStudio keeps retrying.${why(d.error)}`, (ms) => `✅ ${d.name} is back after ${ago(ms)}.`);
    }
    return out;
  }
}

interface Saved {
  telegramChatId?: string;
  telegramToken?: string; // encrypted
  whatsappPhoneId?: string;
  whatsappTo?: string;
  whatsappToken?: string; // encrypted
}

export type AlertPatch = Partial<Record<keyof Saved, string | null>>;
export interface AlertResult {
  channel: 'Telegram' | 'WhatsApp';
  ok: boolean;
  error?: string;
}

/** Sends alert messages to the host's own Telegram bot and/or WhatsApp Business number. */
export class AlertSender {
  constructor(
    private saved: Saved = {},
    private readonly http: typeof fetch = (...a) => fetch(...a),
  ) {
    this.saved = saved && typeof saved === 'object' ? saved : {};
  }

  get enabled() {
    const s = this.saved;
    return !!(s.telegramToken && s.telegramChatId) || !!(s.whatsappToken && s.whatsappPhoneId && s.whatsappTo);
  }

  settings(): AlertSettings {
    const s = this.saved;
    return { telegramChatId: s.telegramChatId ?? '', hasTelegramToken: !!s.telegramToken, whatsappPhoneId: s.whatsappPhoneId ?? '', whatsappTo: s.whatsappTo ?? '', hasWhatsappToken: !!s.whatsappToken };
  }

  toJSON() {
    return this.saved;
  }

  /** undefined = keep, null or '' = clear */
  save(p: AlertPatch) {
    const next = { ...this.saved };
    const set = (k: keyof Saved, ok: RegExp, msg: string, secret = false) => {
      const raw = p[k];
      if (raw === undefined) return;
      const v = String(raw ?? '').trim();
      if (!v) return void delete next[k];
      if (!ok.test(v)) throw new Error(msg);
      next[k] = secret ? encrypt(v) : v;
    };
    set('telegramToken', /^\d{5,}:[\w-]{20,}$/, 'That is not a Telegram bot token (it looks like 123456:ABC…)', true);
    set('telegramChatId', /^(-?\d{3,20}|@\w{4,40})$/, 'The Telegram chat must be a number or an @channel name');
    set('whatsappToken', /^[\w.|-]{20,600}$/, 'That is not a WhatsApp access token', true);
    set('whatsappPhoneId', /^\d{5,20}$/, 'The WhatsApp phone number ID is digits only');
    if (typeof p.whatsappTo === 'string') p = { ...p, whatsappTo: p.whatsappTo.replace(/[^\d]/g, '') };
    set('whatsappTo', /^\d{8,15}$/, 'Enter the WhatsApp number with its country code');
    this.saved = next;
    return this.settings();
  }

  async send(text: string): Promise<AlertResult[]> {
    const s = this.saved;
    const jobs: Promise<AlertResult>[] = [];
    const run = async (channel: AlertResult['channel'], enc: string, call: (token: string) => Promise<Response>): Promise<AlertResult> => {
      let error = '';
      for (let i = 0; i < 2; i++) {
        try {
          const res = await call(decrypt(enc));
          if (res.ok) return { channel, ok: true };
          const j: any = await res.json().catch(() => null);
          error = String(j?.description ?? j?.error?.message ?? `HTTP ${res.status}`).slice(0, 200);
          if (res.status < 500 && res.status !== 429) break; // wrong token or chat: trying again won't help
        } catch (e) {
          error = (e as Error).name === 'TimeoutError' ? 'timed out' : 'could not reach the service';
        }
        if (!i) await new Promise((r) => setTimeout(r, 1500));
      }
      return { channel, ok: false, error };
    };
    const post = (url: string, body: object, auth?: string) =>
      this.http(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (s.telegramToken && s.telegramChatId) jobs.push(run('Telegram', s.telegramToken, (t) => post(`https://api.telegram.org/bot${t}/sendMessage`, { chat_id: s.telegramChatId, text })));
    if (s.whatsappToken && s.whatsappPhoneId && s.whatsappTo)
      jobs.push(
        run('WhatsApp', s.whatsappToken, (t) =>
          post(`https://graph.facebook.com/v26.0/${s.whatsappPhoneId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to: s.whatsappTo, type: 'text', text: { preview_url: false, body: text } }, t),
        ),
      );
    return Promise.all(jobs);
  }
}
