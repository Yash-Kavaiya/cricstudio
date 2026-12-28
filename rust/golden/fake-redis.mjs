// The handful of Redis commands the server uses, for testing without a Redis install.
// Not a Redis replacement: scripts are recognised by their text, not interpreted.
import net from 'node:net';

export function startFakeRedis(port) {
  const data = new Map();
  const subs = new Map();
  const socks = new Set();
  const live = (k) => {
    const e = data.get(k);
    if (e && e.until <= Date.now()) data.delete(k);
    return data.get(k);
  };
  const set = (k, v, ms) => data.set(k, { v, until: ms ? Date.now() + Number(ms) : Infinity });
  const bulk = (s) => (s == null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`);
  const list = (all) => `*${all.length}\r\n${all.map(bulk).join('')}`;
  const open = (k, make) => (live(k) ?? (set(k, make()), live(k))).v;
  const merge = (raw, patch) => JSON.stringify({ ...JSON.parse(raw), ...JSON.parse(patch) });
  const run = (sock, a) => {
    const op = a[0].toUpperCase();
    if (op === 'MULTI') return (sock.queue = []) && '+OK\r\n';
    if (op === 'EXEC') {
      const queue = sock.queue;
      sock.queue = null;
      return `*${queue.length}\r\n${queue.map((q) => run(sock, q)).join('')}`;
    }
    if (sock.queue) return sock.queue.push(a) && '+QUEUED\r\n';
    if (op === 'DEL') return `:${a.slice(1).filter((k) => live(k) && data.delete(k)).length}\r\n`;
    if (op === 'SADD') return open(a[1], () => new Set()).add(a[2]) && ':1\r\n';
    if (op === 'SREM') return live(a[1])?.v.delete(a[2]) ? ':1\r\n' : ':0\r\n';
    if (op === 'SMEMBERS') return list([...(live(a[1])?.v ?? [])]);
    if (op === 'HSET') return open(a[1], () => new Map()).set(a[2], a[3]) && ':1\r\n';
    if (op === 'HGET') return bulk(live(a[1])?.v.get(a[2]));
    if (op === 'HVALS') return list([...(live(a[1])?.v.values() ?? [])]);
    if (op === 'HDEL') return live(a[1])?.v.delete(a[2]) ? ':1\r\n' : ':0\r\n';
    if (op === 'PING') return sock.subscriber ? `*2\r\n${bulk('pong')}${bulk(a[1] ?? '')}` : '+PONG\r\n';
    if (op === 'GET') return bulk(live(a[1])?.v);
    if (op === 'SET') {
      const how = a[3]?.toUpperCase();
      if (how === 'NX' && live(a[1])) return bulk(null);
      set(a[1], a[2], how === 'PX' ? a[4] : 0);
      if (how === 'PXAT') live(a[1]).until = Number(a[4]);
      return '+OK\r\n';
    }
    if (op === 'PUBLISH') {
      const to = subs.get(a[1]) ?? new Set();
      for (const s of to) s.write(`*3\r\n${bulk('message')}${bulk(a[1])}${bulk(a[2])}`);
      return `:${to.size}\r\n`;
    }
    if (op === 'SUBSCRIBE' || op === 'UNSUBSCRIBE') {
      sock.subscriber = true;
      if (!subs.has(a[1])) subs.set(a[1], new Set());
      subs.get(a[1])[op === 'SUBSCRIBE' ? 'add' : 'delete'](sock);
      return `*3\r\n${bulk(op.toLowerCase())}${bulk(a[1])}:1\r\n`;
    }
    if (op === 'EVAL') {
      if (a[1].includes("'hget'")) {
        const h = live(a[3])?.v;
        return h?.has(a[4]) ? h.set(a[4], merge(h.get(a[4]), a[5])) && ':1\r\n' : ':0\r\n';
      }
      if (a[1].includes('cjson')) {
        const [, , , key, liveSet, patch, isLive, id] = a;
        if (!live(key)) return ':0\r\n';
        set(key, merge(live(key).v, patch));
        if (isLive) run(sock, [isLive === '1' ? 'SADD' : 'SREM', liveSet, id]);
        return ':1\r\n';
      }
      const [, script, , key, owner, ttl] = a;
      const held = live(key);
      if (script.includes("'del'")) return held?.v === owner && data.delete(key) ? ':1\r\n' : ':0\r\n';
      if (!script.includes("'pexpire'")) return '-ERR unknown script\r\n';
      if (!held || held.v === owner) set(key, owner, ttl);
      return bulk(live(key).v);
    }
    return op === 'CLIENT' ? '+OK\r\n' : `-ERR unknown command '${op}'\r\n`;
  };
  const server = net.createServer((sock) => {
    socks.add(sock);
    let buf = Buffer.alloc(0);
    const close = () => {
      socks.delete(sock);
      for (const s of subs.values()) s.delete(sock);
    };
    sock.on('error', close).on('close', close);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        let at = 0;
        const line = () => {
          const end = buf.indexOf('\r\n', at);
          if (end < 0) return null;
          const s = buf.toString('utf8', at + 1, end);
          at = end + 2;
          return Number(s);
        };
        const n = line();
        if (n === null) return;
        const args = [];
        for (let i = 0; i < n; i++) {
          const len = line();
          if (len === null || buf.length < at + len + 2) return;
          args.push(buf.toString('utf8', at, at + len));
          at += len + 2;
        }
        buf = buf.subarray(at);
        sock.write(run(sock, args));
      }
    });
  });
  return new Promise((ok, fail) => {
    server.once('error', fail).listen(port, '127.0.0.1', () =>
      ok({
        get: (k) => live(k)?.v,
        set,
        stop: () =>
          new Promise((r) => {
            server.close(r);
            for (const s of socks) s.destroy();
          }),
      }),
    );
  });
}
