// Pub/sub + distributed lock abstraction.
// InMemoryBus for a single node; RedisBus lets many server instances share one ESPN poller per match.

export type Handler = (msg: any) => void;

export interface Bus {
  publish(channel: string, msg: unknown): Promise<void>;
  subscribe(channel: string, handler: Handler): () => void;
  /** Acquire/renew a lock owned by this node. */
  tryLock(key: string, ttlMs: number): Promise<boolean>;
  /** Drop a lock this node owns (no-op if another node holds it). */
  release(key: string): Promise<void>;
  close(): Promise<void>;
}

export class InMemoryBus implements Bus {
  private handlers = new Map<string, Set<Handler>>();

  async publish(channel: string, msg: unknown) {
    for (const h of this.handlers.get(channel) ?? []) {
      try {
        h(msg);
      } catch (e) {
        console.error('[bus] handler error', e);
      }
    }
  }

  subscribe(channel: string, handler: Handler) {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
    return () => {
      set!.delete(handler);
      if (!set!.size) this.handlers.delete(channel);
    };
  }

  has(channel: string) {
    return this.handlers.has(channel);
  }

  async tryLock() {
    return true;
  }

  async release() {}

  async close() {
    this.handlers.clear();
  }
}

const TRY_LOCK = `
local owner = redis.call('get', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1`;

export async function createRedisBus(url: string): Promise<Bus> {
  const { default: Redis } = await import('ioredis');
  // Fail fast: with ioredis' defaults a command waits ~20 reconnects while Redis is down, which froze
  // score polling and the live lease. Callers handle the rejection and carry on locally.
  const pub = new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 3000 });
  const sub = new Redis(url, { maxRetriesPerRequest: null }); // subscriptions wait for Redis to return
  let lastWarn = 0;
  const warn = (e: Error) => {
    if (Date.now() - lastWarn < 30_000) return;
    lastWarn = Date.now();
    console.warn('[redis]', e.message);
  };
  pub.on('error', warn);
  sub.on('error', warn);
  const nodeId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const local = new InMemoryBus();
  const subscribed = new Set<string>();

  sub.on('message', (channel: string, raw: string) => {
    try {
      void local.publish(channel, JSON.parse(raw));
    } catch {
      /* ignore */
    }
  });

  return {
    async publish(channel, msg) {
      await pub.publish(channel, JSON.stringify(msg));
    },
    subscribe(channel, handler) {
      if (!subscribed.has(channel)) {
        subscribed.add(channel);
        sub.subscribe(channel).catch(warn);
      }
      const off = local.subscribe(channel, handler);
      return () => {
        off();
        // last local listener gone: stop receiving this channel (matches come and go for weeks on a 24/7 node)
        if (local.has(channel) || !subscribed.delete(channel)) return;
        sub.unsubscribe(channel).catch(warn);
      };
    },
    async tryLock(key, ttlMs) {
      // one atomic step: with GET then PEXPIRE the lock could expire and change hands in between,
      // and two nodes would both believe they own the same live stream
      return (await pub.eval(TRY_LOCK, 1, key, nodeId, ttlMs)) === 1;
    },
    async release(key) {
      // compare-and-delete so we never drop a lock another node has since taken
      await pub.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, key, nodeId);
    },
    async close() {
      pub.disconnect();
      sub.disconnect();
    },
  };
}
