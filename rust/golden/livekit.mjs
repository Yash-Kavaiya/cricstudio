// LiveKit mode: tokens checked by a real LiveKit server, and the stream's life against a stand-in egress API.
// Usage (repo root): node rust/golden/livekit.mjs <server binary> [ws://livekit-host:port] [api key] [api secret]
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io } from 'socket.io-client';

const [bin, realUrl, KEY = 'devkey', SECRET = 'devsecret_change_me_to_32_chars_min'] = process.argv.slice(2);
const STUB_PORT = 18821;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? ` (${extra})` : ''}`);
};
const until = async (fn, ms = 20_000) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await Promise.resolve().then(fn).catch(() => false)) return true;
    await sleep(100);
  }
  return false;
};

/* a stand-in for LiveKit's egress API */
const egresses = [];
const stub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const send = (v, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url.endsWith('/StartWebEgress')) {
      const e = { egress_id: `EG_${egresses.length + 1}`, status: 'EGRESS_ACTIVE', web: { url: body.url }, urls: body.stream_outputs[0].urls };
      egresses.push(e);
      return send(e);
    }
    if (req.url.endsWith('/ListEgress')) {
      return send({ items: egresses.filter((e) => (body.egress_id ? e.egress_id === body.egress_id : e.status === 'EGRESS_ACTIVE')) });
    }
    const e = egresses.find((x) => x.egress_id === body.egress_id);
    if (!e) return send({ msg: 'not found' }, 404);
    e.status = 'EGRESS_COMPLETE';
    send(e);
  });
});
await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));

const procs = [];
const start = async (port, url, dir = mkdtempSync(join(tmpdir(), 'cric-lk-'))) => {
  const env = {
    ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, STREAM_KEY_SECRET: 'lk-test', LOG_LEVEL: 'warn',
    MEDIA_MODE: 'livekit', LIVEKIT_URL: url, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, PUBLIC_URL: 'http://127.0.0.1:9',
  };
  const p = spawn(bin, { env, stdio: 'inherit' });
  procs.push(p);
  const base = `http://127.0.0.1:${port}`;
  if (!(await until(async () => (await fetch(`${base}/api/ready`)).ok))) throw new Error(`${base} did not start`);
  const stop = () =>
    new Promise((r) => {
      p.once('exit', r);
      p.kill('SIGKILL');
    });
  return { base, dir, stop };
};
const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then((r) => r.json());
const host = async (base, st) => {
  const s = io(base, { transports: ['websocket'], forceNew: true, query: { studio: st.id } });
  s.on('studio:state', (x) => (s.state = x));
  await new Promise((ok, no) => s.once('connect', ok).once('connect_error', no));
  s.joined = await s.timeout(6000).emitWithAck('studio:join', { studioId: st.id, token: st.hostToken, role: 'host', name: 'Host' });
  s.state = s.joined.state;
  s.ask = (ev, d = {}) => s.timeout(8000).emitWithAck(ev, d);
  return s;
};

try {
  if (realUrl) {
    const { base } = await start(18823, realUrl);
    const h = await host(base, await post(`${base}/api/studios`, { name: 'Tokens' }));
    check('join says livekit', h.joined.mediaMode === 'livekit', h.joined.mediaMode);
    const t = await h.ask('livekit:token');
    const validate = (tok) => fetch(`${realUrl.replace(/^ws/, 'http')}/rtc/validate?access_token=${tok}`).then((r) => r.status);
    const good = await validate(t.token);
    const bad = await validate(`${t.token.slice(0, -4)}AAAA`);
    check('a real LiveKit server accepts our token', t.ok && good === 200, good);
    check('and rejects a tampered one', bad === 401, bad);
    h.close();
  }

  let srv = await start(18822, `ws://127.0.0.1:${STUB_PORT}`);
  const st = await post(`${srv.base}/api/studios`, { name: 'Egress' });
  let h = await host(srv.base, st);
  const none = await h.ask('stream:start', { programToken: st.programToken });
  check('no destination, no stream', !none.ok, none.error);
  await post(`${srv.base}/api/studios/${st.id}/destinations`, { platform: 'custom', url: 'rtmp://127.0.0.1/live', key: 'k1' }, { 'x-host-token': st.hostToken });
  const go = await h.ask('stream:start', { programToken: st.programToken });
  check('stream starts', go.ok && go.mode === 'livekit' && h.state.live.state === 'live', JSON.stringify(go));
  check('egress gets the program page and the RTMP address', egresses[0]?.web.url.includes(`/program/${st.id}?k=`) && egresses[0].urls[0] === 'rtmp://127.0.0.1/live/k1');
  check('a second start is refused', !(await h.ask('stream:start', { programToken: st.programToken })).ok);

  Object.assign(egresses[0], { status: 'EGRESS_FAILED', error: 'chrome crashed' });
  check('a failed egress is replaced', await until(() => egresses.length === 2 && h.state.live.state === 'live' && h.state.live.reconnects === 1));

  await sleep(2000); // let the settings save
  h.close();
  await srv.stop();
  srv = await start(18822, `ws://127.0.0.1:${STUB_PORT}`, srv.dir);
  h = await host(srv.base, st);
  check('a restarted server finds its stream', (await until(() => h.state.live.state === 'live')) && egresses.length === 2, `${egresses.length} egresses`);
  const stop = await h.ask('stream:stop');
  check('stop ends the egress', stop.ok && egresses[1].status === 'EGRESS_COMPLETE' && (await until(() => h.state.live.state === 'idle', 3000)));
  await sleep(6000);
  check('and it stays stopped', egresses.length === 2 && h.state.live.state === 'idle');
} catch (e) {
  check('run completed', false, e.stack);
}
for (const p of procs) p.kill('SIGKILL');
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
