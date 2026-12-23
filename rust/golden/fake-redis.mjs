// The handful of Redis commands the server's bus uses, for testing without a Redis install.
// Not a Redis replacement: the two lock scripts are recognised by their text, not interpreted.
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
  const run = (sock, a) => {
    const op = a[0].toUpperCase();
    if (op === 'PING') return sock.subscriber ? `*2\r\n${bulk('pong')}${bulk(a[1] ?? '')}` : '+PONG\r\n';
    if (op === 'GET') return bulk(live(a[1])?.v);
    if (op === 'SET') {
      set(a[1], a[2], a[3]?.toUpperCase() === 'PX' ? a[4] : 0);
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
