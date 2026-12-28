// Black-box session for accounts, teams, hand scoring, clips, replay, polls, alerts and sponsors.
// Usage: node rust/golden/e2e-features.mjs <baseUrl> <transcript.json> [rtmpPort]
import { spawn } from 'node:child_process';
import { base, call, client, drain, finish, http, rec, rtmpPort, sids, sleep, stateView } from './session.mjs';

/* ---------------- accounts and team ---------------- */

const as = (u) => ({ headers: { 'x-session': u.session } });
const account = (name, path, body) => http(name, 'POST', `/api/account/${path}`, { body });
const owner = await account('register', 'register', { email: ' Owner@Example.com', password: 'longenough', name: '  The   Owner ' });
sids.set(owner.user.id, '<owner>');
await account('register again', 'register', { email: 'owner@example.com', password: 'longenough' });
await account('register bad email', 'register', { email: 'nope', password: 'longenough' });
await account('register weak', 'register', { email: 'x@example.com', password: 'short' });
await account('login wrong', 'login', { email: 'owner@example.com', password: 'wrongwrong' });
await account('login unknown', 'login', { email: 'nobody@example.com', password: 'wrongwrong' });
await account('reset wrong code', 'reset', { email: 'owner@example.com', code: 'AAAAA', password: 'newpassword' });
const again = await account('reset', 'reset', { email: 'owner@example.com', code: owner.recoveryCode.toLowerCase(), password: 'newpassword' });
rec('new recovery code', again.recoveryCode !== owner.recoveryCode && /^([0-9A-F]{5}-){3}[0-9A-F]{5}$/.test(again.recoveryCode));
await http('old session is gone', 'GET', '/api/account', as(owner));
const a = await account('login', 'login', { email: 'OWNER@example.com', password: 'newpassword' });
const b = await account('register producer', 'register', { email: 'prod@example.com', password: 'longenough' });
sids.set(b.user.id, '<producer>');
await http('no session', 'GET', '/api/account');

const s = await http('create', 'POST', '/api/studios', { body: { name: 'Club' } });
const id = s.id;
sids.set(id, '<studio>');
sids.set(`manual:${id}`, 'manual:<studio>');
const link = { id, hostToken: s.hostToken, programToken: s.programToken };
const keep = (name, u, body) => http(name, 'POST', '/api/account/studios', { ...as(u), body });
await keep('keep with bad key', a, { ...link, hostToken: 'bad' });
await keep('keep', a, link);
await keep('keep twice', a, link);
await keep('keep someone else\'s', b, link);
const mine = await http('my studios', 'GET', '/api/account', as(a));
rec('links come back', ['hostToken', 'guestToken', 'programToken'].every((k) => mine.studios[0][k] === s[k]));
await http('team as stranger', 'GET', `/api/studios/${id}/team`, as(b));
const { token } = await http('invite', 'POST', `/api/studios/${id}/team/invite`, as(a));
const join = (name, u, t) => http(name, 'POST', `/api/studios/${id}/team/join`, { ...as(u), body: { token: t } });
await join('join with a bad invite', b, `${token}x`);
await join('join', b, token);
await join('join twice', b, token);
await http('team', 'GET', `/api/studios/${id}/team`, as(a));
await http('producer invites', 'POST', `/api/studios/${id}/team/invite`, as(b));
await http('producer removes', 'DELETE', `/api/studios/${id}/team/${a.user.id}`, as(b));
await http('owner leaves too early', 'DELETE', `/api/account/studios/${id}`, as(a));
await http('owner removes self', 'DELETE', `/api/studios/${id}/team/${a.user.id}`, as(a));
await http('remove a stranger', 'DELETE', `/api/studios/${id}/team/nobody`, as(a));

const oldHost = await client('old host');
await oldHost.timeout(8000).emitWithAck('studio:join', { studioId: id, token: s.hostToken, name: 'H', role: 'host' });
const removed = await http('remove producer', 'DELETE', `/api/studios/${id}/team/${b.user.id}`, as(a));
await sleep(300);
rec('everyone was disconnected', !oldHost.connected);
const keys = removed.studio;
rec('all links are new', ['hostToken', 'guestToken', 'programToken'].every((k) => keys[k] !== s[k]));
await http('producer sees nothing', 'GET', '/api/account', as(b));
await join('old invite', b, token);
await http('old host key', 'GET', `/api/studios/${id}/invite`, { headers: { 'x-host-token': s.hostToken } });
const auth = { 'x-host-token': keys.hostToken };
const fresh = await http('new host key', 'GET', `/api/studios/${id}/invite`, { headers: auth });
await http('logout', 'POST', '/api/account/logout', as(b));
await http('after logout', 'GET', '/api/account', as(b));

/* ---------------- hand scoring ---------------- */

const host = await client('host');
await call(host, 'join with the old key', 'studio:join', { studioId: id, token: s.hostToken, name: 'H', role: 'host' });
const hj = await host.timeout(8000).emitWithAck('studio:join', { studioId: id, token: keys.hostToken, name: 'Host', role: 'host' });
rec('host join', { ok: hj.ok, state: stateView(hj.state) });
await call(host, 'join twice', 'studio:join', { studioId: id, token: keys.hostToken, name: 'Host', role: 'host' });
await call(host, 'manual match before setup', 'studio:patch', { matchKey: `manual:${id}`, autopilot: { commentator: false } });
await sleep(150);
rec('no match yet', host.state.matchKey);

const secret = (t) => t.split('.')[1];
const phone = await client('phone');
await call(phone, 'tap before joining', 'score:act', { n: 0, action: { t: 'ball', runs: 1 } });
await call(phone, 'old scoring link', 'score:join', { studioId: id, token: secret(s.scorerToken) });
await call(phone, 'join', 'score:join', { studioId: id, token: secret(fresh.scorerToken) });
await call(phone, 'join twice', 'score:join', { studioId: id, token: secret(fresh.scorerToken) });
await call(phone, 'has no host powers', 'studio:scene', { scene: 'panel' });
const setup = { overs: 1, side: 3, teams: [{ name: 'Lions' }, { name: 'Tigers', players: ['Asha', { name: 'Ravi <b>' }] }] };
await call(phone, 'bad setup', 'score:setup', { setup: { ...setup, overs: 0 } });
await call(phone, 'setup', 'score:setup', { setup });
await sleep(150);
rec('goes on air by itself', { key: host.state.matchKey, name: host.state.manualMatch, match: host.match });
await call(host, 'show the score', 'studio:scene', { scene: 'scoreHero' });
await call(phone, 'setup again', 'score:setup', { setup });
const act = (name, n, action) => call(phone, name, 'score:act', { n, action });
await act('start', 0, { t: 'start', striker: 'a1', nonStriker: 'a2', bowler: 'b1' });
await act('six', 1, { t: 'ball', runs: 6 });
await act('same tap again', 1, { t: 'ball', runs: 6 });
await sleep(150);
rec('six on screen', { overlay: host.state.overlay?.id, runs: host.match.innings[0].runs });
await call(phone, 'undo', 'score:undo', { n: 2 });
await sleep(150);
rec('six is gone', { overlay: host.state.overlay, runs: host.match.innings[0].runs });
await act('four', 1, { t: 'ball', runs: 4 });
await act('nonsense', 2, { t: 'dance' });
await call(phone, 'rename', 'score:rename', { id: 'a1', name: ' Virat  K ' });
await call(phone, 'rename nobody', 'score:rename', { id: 'zz', name: 'X' });
await call(host, 'leave the match', 'studio:patch', { matchKey: null });
await act('scored off air', 2, { t: 'endInnings' });
await sleep(150);
rec('comes back on air', host.state.matchKey);
await act('start the chase', 3, { t: 'start', striker: 'b1', nonStriker: 'b2', bowler: 'a1' });
await act('winning six', 4, { t: 'ball', runs: 6 });
await sleep(150);
rec('final', { match: host.match, leaks: JSON.stringify(host.state).includes('"actions"') });
drain(host, 'scoring');
drain(phone, 'scoring');

/* ---------------- viewers, replay, alerts, sponsors ---------------- */

const ask = (name, ev, data) => call(host, name, ev, data);
await ask('poll one answer', 'poll:set', { do: 'start', options: ['a'] });
await ask('poll same answers', 'poll:set', { do: 'start', options: ['a', 'A '] });
await ask('poll', 'poll:set', { do: 'start', options: [' Lions ', 'Tigers', '', 'Draw', 'Rain', 'More'] });
await sleep(100);
rec('poll state', host.state.poll);
await ask('poll close', 'poll:set', { do: 'close' });
await sleep(100);
rec('poll closed', host.state.poll);
await ask('poll clear', 'poll:set', { do: 'clear' });
await ask('audience bad channel', 'audience:save', { twitch: 'a b' });
await ask('audience bad video', 'audience:save', { youtube: 'https://youtube.com/@x' });
await ask('audience video without key', 'audience:save', { youtube: 'https://youtu.be/dQw4w9WgXcQ' });
await ask('feature unknown', 'audience:feature', { id: 'zz' });
await ask('feature nothing', 'audience:feature', { id: null });
await ask('replay before arming', 'replay:play', {});
await ask('replay arm', 'replay:arm', { armed: true, source: 'ghost' });
await ask('replay play', 'replay:play', { seconds: 99, speed: 9 });
await sleep(100);
rec('replay on air', host.state.replay);
await ask('replay stop', 'replay:stop');
await ask('clips off', 'studio:patch', { autoClips: false });
await sleep(100);
rec('viewer state', stateView(host.state));
await ask('alerts get', 'alerts:get');
await ask('alerts bad chat', 'alerts:save', { telegramChatId: 'not a chat!' });
await ask('alerts save', 'alerts:save', { telegramChatId: '12345', whatsappPhoneId: '111222333', whatsappTo: '+91 98765 43210' });
await ask('alerts clear', 'alerts:save', { telegramChatId: '', whatsappPhoneId: null });
await ask('alerts test with nothing set', 'alerts:test');
await ask('sponsors empty', 'sponsors:report');
rec('event without a payload', await host.timeout(5000).emitWithAck('sponsors:report').catch((e) => e.message));
await ask('clip while off air', 'clips:take', { seconds: 10 });
await ask('delete unknown clip', 'clips:delete', { id: '../../x' });
const guest = await client('guest');
await guest.timeout(8000).emitWithAck('studio:join', { studioId: id, token: secret(keys.guestToken), name: 'G', role: 'guest' });
for (const ev of ['poll:set', 'audience:save', 'clips:take', 'replay:arm', 'alerts:get', 'sponsors:report']) await call(guest, `no ${ev}`, ev, {});

/* ---------------- a clip from a real stream ---------------- */

const sink = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-listen', '1', '-timeout', '30', '-f', 'flv', '-i', `rtmp://127.0.0.1:${rtmpPort}/live/k`, '-c', 'copy', '-f', 'null', '-'], { stdio: 'ignore' });
await sleep(700);
await http('stream dest', 'POST', `/api/studios/${id}/destinations`, { headers: auth, body: { platform: 'custom', name: 'Local', url: `rtmp://127.0.0.1:${rtmpPort}/live`, key: 'k' } }).then((r) => sids.set(r.destination.id, '<dest>'));
await ask('stream start', 'stream:start', { broadcaster: 'host' });
host.emit('ingest:reset', { mime: 'video/webm;codecs=vp8,opus' });
const src = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '14', '-c:v', 'libvpx', '-b:v', '800k', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
src.stdout.on('data', (x) => host.emit('ingest:chunk', x));
await sleep(12_000);
await http('team change while live', 'DELETE', `/api/studios/${id}/team/${b.user.id}`, as(a));
const { clip, ok } = await host.timeout(20_000).emitWithAck('clips:take', { seconds: 6 });
rec('clip', { ok, title: /^Clip \d\d:\d\d$/.test(clip?.title), kind: clip?.kind, seconds: clip?.seconds >= 5 && clip?.seconds <= 12, url: new RegExp(`^/clips/${id}/[\\w-]+\\.mp4$`).test(clip?.url) });
const get = (path, headers) => fetch(base + path, { headers }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), range: !!r.headers.get('content-range'), encoding: r.headers.get('content-encoding'), name: r.headers.get('content-disposition')?.replace(clip.id.slice(0, 6), 'ID') ?? null, body: Buffer.from(await r.arrayBuffer()) }));
const brief = ({ body, ...r }) => r;
const file = await get(clip.url, { 'accept-encoding': 'gzip, br' });
rec('clip file', { ...brief(file), mp4: file.body.subarray(4, 8).toString() });
const part = await get(clip.url, { range: 'bytes=0-99' });
rec('clip part', { ...brief(part), size: part.body.length });
rec('clip download', brief(await get(`${clip.url}?download=1`)));
await http('clip traversal', 'GET', `/clips/${id}/index.json`);
await http('clip missing', 'GET', `/clips/${id}/nothing.mp4`);
await ask('stream stop', 'stream:stop', {});
sink.kill();
src.kill();
const lists = () => host.events.filter((e) => e.ev === 'clips:list').map((e) => e.d);
for (let i = 0; i < 100 && !lists().at(-1)?.[0]?.vertical; i++) await sleep(250);
const vertical = lists().at(-1)?.[0]?.vertical;
rec('vertical version', vertical ? brief(await get(vertical)) : null);
await ask('clip delete', 'clips:delete', { id: clip.id });
await http('clip deleted', 'GET', clip.url);

for (const x of [host, phone, guest]) x.close();
finish();
