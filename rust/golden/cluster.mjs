// Two Rust servers sharing one database and one bus: routing, failover and a bus outage.
// Usage (repo root): node rust/golden/cluster.mjs <server binary> <DATABASE_URL> [REDIS_URL]
// Without REDIS_URL a stand-in bus is used, and the outage steps run as well.
// DATABASE_URL can be `redis`: the servers then keep their data in Redis too. The outage steps are
// skipped, because the database would be down as well.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io } from 'socket.io-client';
import { startFakeRedis } from './fake-redis.mjs';

const [bin, DATABASE_URL, realRedis] = process.argv.slice(2);
const REDIS_PORT = 16380;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? ` (${extra})` : ''}`);
};
/** Polls until fn is truthy; returns how long it took, or null. */
const until = async (fn, ms = 40_000) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await Promise.resolve().then(fn).catch(() => false)) return Date.now() - t;
    await sleep(100);
  }
  return null;
};

let bus = realRedis ? null : await startFakeRedis(REDIS_PORT);
const procs = [];
const start = async (port) => {
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    NODE_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: DATABASE_URL === 'redis' ? '' : DATABASE_URL,
    REDIS_URL: realRedis ?? `redis://127.0.0.1:${REDIS_PORT}`,
    STREAM_KEY_SECRET: 'cluster-test',
    DEMO_BALL_MS: '3600000',
    LOG_LEVEL: 'warn',
    DATA_DIR: mkdtempSync(join(tmpdir(), 'cric-cluster-')),
  };
  const p = spawn(bin, { env, stdio: 'inherit' });
  procs.push(p);
  const base = `http://127.0.0.1:${port}`;
  if ((await until(async () => (await fetch(`${base}/api/ready`)).ok)) === null) throw new Error(`${base} did not start`);
  const stop = () =>
    new Promise((r) => {
      p.once('exit', r);
      p.kill('SIGKILL');
    });
  return { base, stop };
};
const enter = async (base, studioId, token, role, name) => {
  const s = io(base, { transports: ['websocket'], forceNew: true, reconnection: false, query: { studio: studioId } });
  s.on('studio:state', (st) => (s.state = st));
  await new Promise((ok, no) => s.once('connect', ok).once('connect_error', no));
  const r = await s.timeout(6000).emitWithAck('studio:join', { studioId, token, role, name });
  if (!r.ok) {
    s.close();
    throw new Error(r.error);
  }
  s.state = r.state;
  return s;
};
const names = (s) => s.state.participants.map((p) => p.name).sort().join();
const json = { 'content-type': 'application/json' };

try {
  let [a, b] = await Promise.all([start(18811), start(18812)]);
  const created = await fetch(`${a.base}/api/studios`, { method: 'POST', headers: json, body: JSON.stringify({ name: 'Cluster', matchKey: 'demo:replay' }) });
  const st = await created.json();
  const guestToken = st.guestToken.split('.')[1];

  const host = await enter(a.base, st.id, st.hostToken, 'host', 'Host');
  let guest = await enter(b.base, st.id, guestToken, 'guest', 'Guest');
  await until(() => names(host) === 'Guest,Host', 3000);
  check('host on A and guest on B share one room', names(host) === 'Guest,Host' && names(guest) === 'Guest,Host', names(host));
  await host.timeout(5000).emitWithAck('studio:patch', { name: 'Renamed' });
  check('a change on A reaches the guest on B', (await until(() => guest.state.name === 'Renamed', 3000)) !== null);
  const stt = await fetch(`${b.base}/api/studios/${st.id}/stt`, { method: 'PUT', headers: { ...json, 'x-host-token': st.hostToken }, body: JSON.stringify({ language: 'en-GB' }) });
  check('a studio request to B is answered', stt.ok, stt.status);

  const phone = io(b.base, { transports: ['websocket'], forceNew: true, reconnection: false, query: { studio: st.id } });
  const tap = (ev, p) => phone.timeout(6000).emitWithAck(ev, p);
  const pad = await tap('score:join', { studioId: st.id, token: st.scorerToken.split('.')[1] });
  const made = await tap('score:setup', { setup: { overs: 1, side: 3, teams: [{ name: 'Lions' }, { name: 'Tigers' }] } });
  check('a scoring phone on B works', pad.ok && made.ok, pad.error ?? made.error ?? '');
  check('its match reaches the host on A', (await until(() => host.state.manualMatch, 3000)) !== null, host.state.manualMatch);
  phone.close();

  // a second studio: removing someone through B must lock the open room on A
  const post = async (base, path, session, body, method = 'POST') => (await fetch(base + path, { method, headers: { ...json, 'x-session': session ?? '' }, body: JSON.stringify(body ?? {}) })).json();
  const [owner, helper] = await Promise.all(['owner', 'helper'].map((n) => post(a.base, '/api/account/register', null, { email: `${n}-${Date.now()}@example.com`, password: 'longenough' })));
  const club = await post(a.base, '/api/studios', null, { name: 'Club' });
  await post(a.base, '/api/account/studios', owner.session, { id: club.id, hostToken: club.hostToken, programToken: club.programToken });
  const { token } = await post(b.base, `/api/studios/${club.id}/team/invite`, owner.session);
  const joined = await post(b.base, `/api/studios/${club.id}/team/join`, helper.session, { token });
  check('a team invitation made on one server works', joined.studio?.role === 'producer', joined.error ?? '');
  const clubHost = await enter(a.base, club.id, club.hostToken, 'host', 'Club host');
  const removed = await post(b.base, `/api/studios/${club.id}/team/${helper.user.id}`, owner.session, undefined, 'DELETE');
  check('removing them through B disconnects the room on A', (await until(() => !clubHost.connected, 3000)) !== null);
  const oldKey = await enter(b.base, club.id, club.hostToken, 'host', 'Old').then(() => 'let in', (e) => e.message);
  const newKey = await enter(b.base, club.id, removed.studio.hostToken, 'host', 'New').then((x) => (x.close(), 'let in'), (e) => e.message);
  check('the old link is dead and the new one works', oldKey !== 'let in' && newKey === 'let in', `${oldKey} / ${newKey}`);
  await sleep(2500); // let the settings save

  let dropped = false;
  guest.once('disconnect', () => (dropped = true));
  await a.stop();
  check('guest notices the dead server', (await until(() => dropped, 5000)) !== null);
  let host2;
  const took = await until(async () => (host2 = await enter(b.base, st.id, st.hostToken, 'host', 'Host 2')));
  check('B takes the studio over after A is killed', took !== null, `${took} ms`);
  check('settings survived the crash', host2?.state.name === 'Renamed', host2?.state.name);
  check('the hand-scored match survived the crash', !!host2?.state.manualMatch, host2?.state.manualMatch);

  a = await start(18811);
  guest = await enter(a.base, st.id, guestToken, 'guest', 'Guest 2');
  await until(() => names(host2) === 'Guest 2,Host 2', 3000);
  check('restarted A routes to B', names(host2) === 'Guest 2,Host 2', names(host2));

  if (bus && DATABASE_URL !== 'redis') {
    await bus.stop();
    await sleep(6000); // past a lease renewal
    const t = Date.now();
    const r = await host2.timeout(5000).emitWithAck('studio:scene', { scene: 'panel' });
    check('bus down: the show goes on', r.ok && host2.connected && guest.connected, `${Date.now() - t} ms`);
    const ready = await fetch(`${b.base}/api/ready`).then(async (x) => ({ status: x.status, ...(await x.json()) }));
    check('bus down: reported, still ready', ready.status === 200 && ready.redis === false, JSON.stringify(ready));
    const c = Date.now();
    const made = await fetch(`${b.base}/api/studios`, { method: 'POST', headers: json, body: '{}' });
    check('bus down: new studios work', made.ok, `${Date.now() - c} ms`);
    bus = await startFakeRedis(REDIS_PORT); // empty, like a Redis that lost its memory
    const owner = await until(() => bus.get(`cs:owner:${st.id}`), 20_000);
    check('bus back: ownership is claimed again', owner !== null, bus.get(`cs:owner:${st.id}`));
    check('bus back: clients were never dropped', host2.connected && guest.connected);
    // A's connection to the bus went stale in the outage: its first lookup must still find B
    const guest3 = await enter(a.base, st.id, guestToken, 'guest', 'Guest 3');
    await until(() => names(host2).includes('Guest 3'), 3000);
    check('bus back: A still routes to B', names(host2).includes('Guest 3') && names(guest3).includes('Host 2'), names(host2));

    let moved = false;
    host2.once('studio:moved', () => (moved = true));
    bus.set(`cs:owner:${st.id}`, a.base, 15_000); // as if A had taken it while B was cut off
    check('B hands over a studio it lost', (await until(() => moved && !host2.connected, 12_000)) !== null);
    const host3 = await enter(b.base, st.id, st.hostToken, 'host', 'Host 3');
    check('its clients land on the new owner', bus.get(`cs:owner:${st.id}`) === a.base && host3.state.name === 'Renamed', names(host3));
  }
} catch (e) {
  check('run completed', false, e.stack);
}
for (const p of procs) p.kill('SIGKILL');
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
