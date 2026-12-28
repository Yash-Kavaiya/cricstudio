// What the black-box sessions share: one server under test, and a normalised transcript of its answers.
import { writeFileSync } from 'node:fs';
import { io } from 'socket.io-client';

export const [base, outFile, rtmpPort = '19350'] = process.argv.slice(2);
export const log = [];
export const sids = new Map();
const VOLATILE = new Set(['id', 'selfId', 'ts', 'joinedAt', 'startedAt', 'until', 'since', 'pinnedUntil', 'lastUpdated', 'hostToken', 'guestToken', 'programToken', 'transition', 'variant', 'seq', 'uptime', 'scorerToken', 'session', 'recoveryCode', 'userId', 'createdAt', 'url_', 'token', 'keyMasked_', 'startDate_', 'bitrateKbps', 'fps', 'speed']);
const KEEP_ID = new Set(['ball', 'batsman', 'nonStriker', 'bowler', 'currentBowler', 'currentBatters', 'batting', 'bowling', 'teams', 'squad', 'recentBalls', 'match', 'innings']);

function norm(v, parent = '') {
  if (typeof v === 'string') return sids.get(v) ?? v.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:PORT');
  if (Array.isArray(v)) return v.map((x) => norm(x, parent));
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const k of Object.keys(v).sort()) {
    if (v[k] === undefined) continue;
    if (VOLATILE.has(k) && !(k === 'id' && KEEP_ID.has(parent))) out[k] = '*';
    else out[sids.get(k) ?? k] = norm(v[k], k);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
export const rec = (name, value) => log.push({ name, value: norm(value) });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function http(name, method, path, { body, headers = {}, raw } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  if (raw) init.body = raw;
  const res = await fetch(base + path, init);
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  rec(`http ${name}`, { status: res.status, json: json ?? (type.startsWith('text/html') ? '<html>' : text.slice(0, 80)) });
  return json;
}

export function client(label) {
  const s = io(base, { transports: ['websocket'], reconnection: false });
  s.events = [];
  for (const ev of ['peer:joined', 'peer:left', 'chat:msg', 'chat:history', 'captions:text', 'studio:kicked', 'studio:replaced', 'rtc:signal', 'participant:muteRequest', 'match:events', 'score:view', 'clips:list', 'audience:msgs']) {
    s.on(ev, (d) => s.events.push({ ev, d }));
  }
  s.on('match:update', (m) => (s.match = m));
  s.on('studio:state', (st) => (s.state = st));
  s.label = label;
  return new Promise((resolve, reject) => {
    s.once('connect', () => {
      sids.set(s.id, `<${label}>`);
      resolve(s);
    });
    s.once('connect_error', reject);
  });
}
export const call = async (s, name, ev, data) => {
  const r = await s.timeout(8000).emitWithAck(ev, data);
  rec(`${s.label} ${name}`, r);
  return r;
};
export const drain = (s, name) => {
  // different clients race each other, so only the set of events is part of the contract
  const seen = s.events.map((e) => norm({ ev: e.ev, d: e.d ?? undefined })) /* no-payload events: Rust sends null, handlers ignore it */.map((e) => JSON.stringify(e)).sort();
  rec(`${s.label} events ${name}`, seen);
  s.events = [];
};
export const stateView = (st) => {
  const { participants, ...rest } = st;
  return { ...rest, participants: participants.map((p) => ({ ...p })) };
};

export const finish = () => {
  writeFileSync(outFile, JSON.stringify(log, null, 1));
  console.log(`${log.length} steps recorded`);
  process.exit(0);
};
