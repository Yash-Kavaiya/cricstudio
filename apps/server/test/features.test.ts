import { rmSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AudienceMessage, LiveStatus } from '@cricstudio/shared';

const dir = vi.hoisted(() => {
  const d = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/cs-features-${process.pid}`;
  process.env.DATA_DIR = d;
  return d;
});
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

import { InMemoryBus } from '../src/bus';
import { MatchHub } from '../src/espn/hub';
import { AlertSender, StreamWatch } from '../src/features/alerts';
import { AudienceFeed, Poll, parseTwitch, twitchChannel, youtubeVideo } from '../src/features/audience';
import { checkPassword, hashPassword, inviteValid, registerAccounts, teamInvite } from '../src/features/accounts';
import { SponsorLog } from '../src/features/sponsors';
import { registerHttp } from '../src/http';
import { createSqliteRepo, type Repo } from '../src/store/repo';
import { hashToken, scorerToken, tokenMatches } from '../src/store/crypto';
import { StudioManager } from '../src/studio/manager';

const fakeIo = () => {
  const sent: [string, string, any][] = [];
  const io: any = { sent, sockets: { sockets: new Map() }, to: (room: string) => ({ emit: (ev: string, p: unknown) => sent.push([room, ev, p]) }) };
  return io;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('stream alerts', () => {
  const st = (yt: string, state: LiveStatus['state'] = 'live', error?: string): LiveStatus => ({ state, mode: 'mesh', destinations: [{ id: 'y', platform: 'youtube', name: 'YouTube', state: yt as any, error }] });
  const run = (w: StreamWatch, from: number, to: number, s: LiveStatus) => {
    const out: string[] = [];
    for (let t = from; t < to; t += 2000) out.push(...w.check(s, t));
    return out;
  };
  it('stays quiet for short drops, then sends one down and one back message', () => {
    const w = new StreamWatch();
    expect(run(w, 0, 30_000, st('live'))).toEqual([]);
    expect(run(w, 30_000, 38_000, st('retrying'))).toEqual([]);
    expect(run(w, 38_000, 60_000, st('live'))).toEqual([]);
    const down = run(w, 60_000, 200_000, st('retrying', 'live', 'Connection refused'));
    expect(down).toHaveLength(1);
    expect(down[0]).toMatch(/YouTube disconnected.*Connection refused/);
    const back = run(w, 200_000, 260_000, st('live'));
    expect(back).toEqual(['✅ YouTube is back after 2 minutes.']);
  });
  it('treats a flapping connection as down and gives a first connect more time', () => {
    const w = new StreamWatch();
    const out: string[] = [];
    run(w, 0, 20_000, st('live'));
    for (let t = 20_000; t < 80_000; t += 2000) out.push(...w.check(st(t % 6000 ? 'retrying' : 'live'), t));
    expect(out).toHaveLength(1);
    const first = new StreamWatch();
    expect(run(first, 0, 44_000, st('connecting', 'starting'))).toEqual([]);
    expect(run(first, 44_000, 60_000, st('connecting')).join()).toContain('YouTube has not connected');
  });
  it('keeps tokens encrypted, sends to both services and explains failures', async () => {
    const http = vi.fn(async (url: any, _o?: any) => (String(url).includes('telegram') ? json({ ok: true }) : json({ error: { message: 'Recipient not in window' } }, 400)));
    const a = new AlertSender({}, http as any);
    expect(() => a.save({ telegramToken: 'nope' })).toThrow('Telegram bot token');
    const token = `123456:${'A'.repeat(30)}`;
    const pub = a.save({ telegramToken: token, telegramChatId: '-1001', whatsappToken: 'E'.repeat(40), whatsappPhoneId: '123456', whatsappTo: '+91 98765 43210' });
    expect(pub).toEqual({ telegramChatId: '-1001', hasTelegramToken: true, whatsappPhoneId: '123456', whatsappTo: '919876543210', hasWhatsappToken: true });
    expect(JSON.stringify(a)).not.toContain(token);
    expect(await a.send('hi')).toEqual([{ channel: 'Telegram', ok: true }, { channel: 'WhatsApp', ok: false, error: 'Recipient not in window' }]);
    expect(http).toHaveBeenCalledTimes(2); // a 4xx is not retried
    expect(a.save({ telegramToken: null }).hasTelegramToken).toBe(false);
  });
});

describe('sponsor report', () => {
  it('counts only time that was really on air', () => {
    const log = new SponsorLog();
    const t0 = new Date(2026, 5, 1, 18).getTime();
    const s: any = { banner: { kind: 'sponsor', since: t0 }, brand: { sponsors: ['Acme', 'Bolt'] }, featured: null };
    for (let t = 0; t <= 24_000; t += 1000) log.tick(s, true, t0 + t); // two rounds of both
    for (let t = 25_000; t < 40_000; t += 1000) log.tick(s, false, t0 + t); // not live
    for (let t = 40_000; t < 50_000; t += 1000) log.tick({ ...s, featured: {} }, true, t0 + t); // covered by a comment
    const [day] = log.report();
    expect(day.day).toBe('2026-06-01');
    expect(day.rows.map((r) => [r.name, r.seconds, r.views])).toEqual([['Acme', 13, 3], ['Bolt', 12, 2]]);
    expect(new SponsorLog(JSON.parse(JSON.stringify(log))).report()).toEqual(log.report());
  });
  it('does not bill a stalled process as airtime', () => {
    const log = new SponsorLog();
    const s: any = { banner: { kind: 'sponsor', since: 0 }, brand: { sponsors: ['A'] } };
    log.tick(s, true, 1000);
    log.tick(s, true, 3_601_000);
    expect(log.report().flatMap((d) => d.rows).reduce((n, r) => n + r.seconds, 0)).toBe(3);
  });
});

describe('audience', () => {
  it('reads Twitch chat lines and ignores the rest', () => {
    expect(parseTwitch('@display-name=Ravi\\sK;id=ab-1;user-id=42 :ravi!ravi@ravi.tmi.twitch.tv PRIVMSG #cric :1')).toEqual({ id: 'ab-1', author: 'Ravi K', userId: '42', text: '1' });
    expect(parseTwitch(':ravi!ravi@x PRIVMSG #cric :\u202ehi : there')?.text).toBe('hi : there');
    expect(parseTwitch(':tmi.twitch.tv 001 justinfan1 :Welcome')).toBeNull();
  });
  it('accepts names and links', () => {
    expect(['Cric_1', 'https://www.twitch.tv/Cric_1', '@cric_1'].map(twitchChannel)).toEqual(['cric_1', 'cric_1', 'cric_1']);
    expect(twitchChannel('a b\r\nJOIN #x')).toBeNull();
    const id = 'dQw4w9WgXcQ';
    expect([id, `https://youtu.be/${id}?t=1`, `https://www.youtube.com/watch?x=1&v=${id}`, `https://youtube.com/live/${id}`, `https://studio.youtube.com/video/${id}/livestreaming`].map(youtubeVideo)).toEqual(Array(5).fill(id));
    expect(youtubeVideo('https://youtube.com/@channel')).toBeNull();
  });
  it('counts one vote per person and lets them change it', () => {
    const p = new Poll(undefined);
    p.start(['India', 'Australia']);
    expect(p.vote('a', '1')).toBe(true);
    expect(p.vote('a', '1')).toBe(false);
    p.vote('b', 'australia');
    p.vote('a', '2');
    p.vote('c', 'nice shot');
    expect(p.state!.votes).toEqual([0, 2]);
    p.close();
    expect(p.vote('d', '1')).toBe(false);
    expect(() => p.start(['x'])).toThrow('two answers');
    expect(() => p.start(['x', 'X'])).toThrow('different');
  });
  it('polls YouTube, skips old chat, and says why it is not connected', async () => {
    const got: AudienceMessage[] = [];
    const urls: string[] = [];
    const now = new Date().toISOString();
    const msg = (id: string, publishedAt: string) => ({ id, snippet: { type: 'textMessageEvent', displayMessage: '2', publishedAt }, authorDetails: { displayName: 'Asha', channelId: 'c1' } });
    let live = true;
    const http = async (url: any, o: any) => {
      urls.push(String(url));
      expect(o.headers['x-goog-api-key']).toBe('SECRET');
      if (String(url).includes('/videos')) return json({ items: [live ? { liveStreamingDetails: { activeLiveChatId: 'chat' } } : {}] });
      return json({ items: [msg('old', '2020-01-01T00:00:00Z'), msg('new', now)], nextPageToken: 'p', pollingIntervalMillis: 5000 });
    };
    const f = new AudienceFeed({}, (m) => got.push(m), () => undefined, http as any);
    f.save({ youtube: 'https://youtu.be/dQw4w9WgXcQ', youtubeKey: 'SECRET' });
    await vi.waitFor(() => expect(f.status.youtube.state).toBe('live'));
    expect(got.map((m) => m.id)).toEqual(['ynew']);
    expect(urls.join()).not.toContain('SECRET');
    expect(JSON.stringify(f)).not.toContain('SECRET');
    live = false;
    f.save({ youtube: 'aaaaaaaaaaa' });
    await vi.waitFor(() => expect(f.status.youtube).toMatchObject({ state: 'error', error: expect.stringContaining('not live yet') }));
    f.dispose();
  });
});

describe('accounts and teams', () => {
  let repo: Repo;
  let app: ReturnType<typeof Fastify>;
  let studios: StudioManager;
  const call = async (method: any, url: string, body?: unknown, session?: string) => {
    const r = await app.inject({ method, url, payload: body as any, headers: session ? { 'x-session': session } : {} });
    return { status: r.statusCode, ...r.json() };
  };
  beforeAll(async () => {
    repo = await createSqliteRepo(join(dir, 'acc.db'));
    const hub = new MatchHub(new InMemoryBus());
    studios = new StudioManager(fakeIo(), hub, repo, new InMemoryBus());
    app = Fastify({ trustProxy: true });
    registerHttp(app, hub, repo, studios, {} as any);
    registerAccounts(app, repo, studios);
    await app.ready();
  });
  afterAll(async () => {
    await studios.suspendAll();
    await app.close();
    await repo.close();
  });

  it('hashes passwords with a salt', async () => {
    const [a, b] = await Promise.all([hashPassword('correct horse'), hashPassword('correct horse')]);
    expect(a).not.toBe(b);
    expect(await checkPassword('correct horse', a)).toBe(true);
    expect(await checkPassword('Correct horse', a)).toBe(false);
  });

  it('signs up, recovers a lost password and drops the old sessions', async () => {
    const r = await call('POST', '/api/account/register', { email: 'Owner@Example.com', password: 'longenough', name: 'Owner' });
    expect(r).toMatchObject({ status: 200, user: { email: 'owner@example.com' } });
    expect((await call('POST', '/api/account/register', { email: 'owner@example.com', password: 'longenough' })).status).toBe(409);
    expect((await call('POST', '/api/account/login', { email: 'owner@example.com', password: 'wrongwrong' })).status).toBe(401);
    expect((await call('POST', '/api/account/reset', { email: 'owner@example.com', code: 'AAAAA', password: 'newpassword' })).status).toBe(401);
    const again = await call('POST', '/api/account/reset', { email: 'owner@example.com', code: r.recoveryCode.toLowerCase(), password: 'newpassword' });
    expect(again.status).toBe(200);
    expect(again.recoveryCode).not.toBe(r.recoveryCode);
    expect((await call('GET', '/api/account', undefined, r.session)).status).toBe(401);
    expect((await call('POST', '/api/account/reset', { email: 'owner@example.com', code: r.recoveryCode, password: 'newpassword' })).status).toBe(401); // one use
    expect((await call('POST', '/api/account/login', { email: 'owner@example.com', password: 'newpassword' })).status).toBe(200);
  });

  it('limits password guessing', async () => {
    const codes = [];
    for (let i = 0; i < 10; i++) codes.push((await call('POST', '/api/account/login', { email: 'victim@example.com', password: `guess${i}xx` })).status);
    expect(codes.at(-1)).toBe(429);
  }, 15_000);

  it('shares a studio with a team and locks out whoever is removed', async () => {
    const ip = (n: number) => ({ 'x-forwarded-for': `10.0.0.${n}` });
    const reg = async (email: string, n: number) => (await app.inject({ method: 'POST', url: '/api/account/register', payload: { email, password: 'longenough' }, headers: ip(n) })).json();
    const [a, b, c] = [await reg('a@x.io', 1), await reg('b@x.io', 2), await reg('c@x.io', 3)];
    const s = await call('POST', '/api/studios', { name: 'Club' });
    const link = { id: s.id, hostToken: s.hostToken, programToken: s.programToken };
    expect((await call('POST', '/api/account/studios', { ...link, hostToken: 'bad' }, a.session)).status).toBe(403);
    expect((await call('POST', '/api/account/studios', link, a.session)).status).toBe(200);
    expect((await call('POST', '/api/account/studios', link, b.session)).status).toBe(409);
    expect((await call('GET', '/api/account', undefined, a.session)).studios[0]).toMatchObject({ hostToken: s.hostToken, guestToken: s.guestToken, role: 'owner' });
    expect((await call('GET', `/api/studios/${s.id}/team`, undefined, c.session)).status).toBe(404);

    const { token } = await call('POST', `/api/studios/${s.id}/team/invite`, undefined, a.session);
    expect((await call('POST', `/api/studios/${s.id}/team/join`, { token: `${token}x` }, b.session)).status).toBe(403);
    expect((await call('POST', `/api/studios/${s.id}/team/join`, { token }, b.session)).studio).toMatchObject({ hostToken: s.hostToken, role: 'producer' });
    expect((await call('POST', `/api/studios/${s.id}/team/invite`, undefined, b.session)).status).toBe(403);
    expect((await call('DELETE', `/api/studios/${s.id}/team/${a.user.id}`, undefined, b.session)).status).toBe(403);

    const gone = await call('DELETE', `/api/studios/${s.id}/team/${b.user.id}`, undefined, a.session);
    expect(gone.studio.hostToken).not.toBe(s.hostToken);
    const rec = (await repo.getStudio(s.id))!;
    for (const [t, h] of [[s.hostToken, rec.hostTokenHash], [s.programToken, rec.programTokenHash], [s.guestToken.split('.')[1], rec.guestTokenHash]]) expect(tokenMatches(t, h)).toBe(false);
    expect((await call('GET', '/api/account', undefined, b.session)).studios).toEqual([]);
    const mine = (await call('GET', '/api/account', undefined, a.session)).studios[0];
    expect(tokenMatches(mine.hostToken, rec.hostTokenHash)).toBe(true);
    expect(tokenMatches(mine.hostToken, studios.get(s.id)!.record.hostTokenHash)).toBe(true); // the open room too
    expect((await call('POST', `/api/studios/${s.id}/team/join`, { token }, c.session)).status).toBe(403); // old invite died with the keys
    expect(s.scorerToken).not.toContain(scorerToken(s.id, rec.hostTokenHash));
  }, 15_000);

  it('expires invitations', () => {
    const s: any = { id: 'x', hostTokenHash: hashToken('h') };
    const t = teamInvite(s, 0);
    expect([inviteValid(s, t, 1000), inviteValid(s, t, 8 * 86_400_000), inviteValid(s, undefined, 0)]).toEqual([true, false, false]);
  });
});

describe('scoring pad in a studio', () => {
  it('goes on air, refuses repeated taps, undoes celebrations and survives a restart', async () => {
    const repo = await createSqliteRepo(join(dir, 'score.db'));
    const hub = new MatchHub(new InMemoryBus());
    const io = fakeIo();
    const m = new StudioManager(io, hub, repo, new InMemoryBus());
    await repo.createStudio({ id: 's1', name: 'Club', matchKey: null, hostTokenHash: 'h', guestTokenHash: 'g', programTokenHash: 'p', guestTokenEnc: 'e', settings: '{}', createdAt: 1 });
    const r = (await m.load('s1'))!;
    r.setMatch('manual:other');
    expect(r.state.matchKey).toBeNull();
    r.scoring.create({ overs: 1, side: 3, teams: [{ name: 'Lions' }, { name: 'Tigers' }] }, false);
    expect(r.state.matchKey).toBe('manual:s1');
    r.state.scene = r.state.baseScene = 'scoreHero';
    expect(() => r.scoring.create({}, false)).toThrow('already');
    r.scoring.act(0, { t: 'start', striker: 'a1', nonStriker: 'a2', bowler: 'b1' });
    r.scoring.act(1, { t: 'ball', runs: 6 });
    expect(() => r.scoring.act(1, { t: 'ball', runs: 6 })).toThrow('another phone');
    expect(r.latestMatch!.innings[0].runs).toBe(6);
    expect(r.state.overlay?.id).toBe('six');
    r.scoring.undo(2);
    expect(r.state.overlay).toBeNull();
    expect(r.latestMatch!.innings[0].runs).toBe(0);
    r.scoring.act(1, { t: 'ball', runs: 4 });
    io.sent.length = 0;
    r.scoring.act(2, { t: 'endInnings' });
    expect(io.sent.find((x: any) => x[1] === 'match:events')?.[2].map((e: any) => e.type)).toEqual(['INNINGS_END']);
    r.state.autopilot = { ...r.state.autopilot, enabled: true, autoMatch: true };
    await r.autoMatch(true);
    expect(r.state.matchKey).toBe('manual:s1'); // Auto Live never leaves a match being scored
    expect(JSON.stringify(r.state)).not.toContain('actions');

    r.scorers.add('phone');
    m.maybeUnload('s1');
    expect(m.get('s1')).toBe(r);
    r.scorers.clear();
    await r.persist();
    m.maybeUnload('s1');
    expect(m.get('s1')).toBeUndefined();
    const back = (await m.load('s1'))!;
    expect(back.latestMatch!.innings[0].runs).toBe(4);
    expect(back.scorerView()).toMatchObject({ n: 3, onAir: true, needs: 'start', battingTeam: 1 });
    await m.suspendAll();
    back.dispose();
    await new Promise((ok) => setTimeout(ok, 20));
    await repo.close();
  });
});
