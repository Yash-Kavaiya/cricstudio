import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const procs: any[] = [];
let spawnFails = false;
vi.mock('node:child_process', () => ({
  spawn: (_cmd: string, args: string[]) => {
    const p: any = new EventEmitter();
    Object.assign(p, { args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1, killed: false });
    p.stdin.resume();
    p.kill = (sig: string) => {
      if (p.killed) return;
      p.killed = true;
      p.emit('exit', null, sig);
    };
    if (spawnFails) {
      p.pid = undefined;
      queueMicrotask(() => p.emit('error', new Error('spawn EAGAIN')));
    }
    procs.push(p);
    return p;
  },
}));

import { InMemoryBus } from '../src/bus';
import { MatchHub } from '../src/espn/hub';
import { perMinute } from '../src/http';
import { guarded } from '../src/socket';
import { encrypt } from '../src/store/crypto';
import { LivePipeline } from '../src/stream/pipeline';
import { StudioManager } from '../src/studio/manager';

const target = { id: 'd', platform: 'youtube' as const, name: 'YT', url: 'rtmp://x', key: 'k' };
const encoders = () => procs.filter((p) => p.args.includes('mpegts') && p.args.at(-1) === 'pipe:1');
const relays = () => procs.filter((p) => p.args.at(-1) === 'rtmp://x/k');

describe('socket handler guard', () => {
  it('survives missing or hostile payloads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const chat = guarded('chat:send', ({ text }: { text: string }) => text.trim());
    expect(() => chat()).not.toThrow();
    expect(() => chat(null)).not.toThrow();
    const asyncOne = guarded('x', async ({ id }: { id: string }) => id.length);
    expect(() => asyncOne(null)).not.toThrow();
    await new Promise((r) => setTimeout(r, 5)); // a rejection must be handled too
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('passes the ack last, keeps a null payload, and drops a non-function ack', () => {
    const seen: unknown[][] = [];
    const h = guarded('x', (...a) => void seen.push(a));
    const ack = () => undefined;
    h(ack);
    h(null, ack);
    h({ a: 1 }, 'not a function');
    expect(seen).toEqual([[{}, ack], [null, ack], [{ a: 1 }]]);
  });
});

describe('per-minute limiter', () => {
  it('limits per client and resets each minute', () => {
    let t = 0;
    const ok = perMinute(2, () => t);
    expect([ok('a'), ok('a'), ok('a'), ok('b')]).toEqual([true, true, false, true]);
    t = 60_000;
    expect(ok('a')).toBe(true);
  });
});

describe('live pipeline recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    procs.length = 0;
    spawnFails = false;
  });
  afterEach(() => vi.useRealTimers());

  /** feed input every 500 ms, like a producer does */
  const feed = async (p: LivePipeline, ms: number) => {
    for (let i = 0; i < ms; i += 500) {
      p.write(Buffer.from('x'));
      await vi.advanceTimersByTimeAsync(500);
    }
  };

  it('restarts a silent encoder but gives the replacement time to start', async () => {
    const p = new LivePipeline('s', [target]);
    p.on('needRestart', () => p.resetIngest('video/webm'));
    p.start();
    p.resetIngest('video/webm');
    encoders().at(-1).stdout.write('ts');
    await feed(p, 18_000); // no more output → killed once
    const killed = encoders().filter((e) => e.killed).length;
    expect(killed).toBe(1);
    const fresh = encoders().at(-1);
    await feed(p, 6000);
    expect(fresh.killed).toBe(false);
    p.stop();
  });

  it('does not kill a healthy encoder when input resumes after a long gap', async () => {
    const p = new LivePipeline('s', [target]);
    p.start();
    p.resetIngest('video/webm');
    encoders().at(-1).stdout.write('ts');
    await vi.advanceTimersByTimeAsync(30_000);
    await feed(p, 5000);
    expect(encoders().some((e) => e.killed)).toBe(false);
    p.stop();
  });

  it('retries with backoff when ffmpeg cannot be spawned, and stops retrying when stopped', async () => {
    spawnFails = true;
    const p = new LivePipeline('s', [target]);
    p.start();
    await vi.advanceTimersByTimeAsync(20_000);
    const n = encoders().length;
    expect(n).toBeGreaterThan(2);
    expect(n).toBeLessThan(8);
    expect(relays().length).toBeGreaterThan(2);
    spawnFails = false;
    await vi.advanceTimersByTimeAsync(31_000);
    const running = procs.length;
    encoders().at(-1).stderr.write('frame=  30 fps= 30 speed=1.0x\n');
    await vi.advanceTimersByTimeAsync(1);
    expect(p.status.state).toBe('live'); // recovered
    p.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(procs.length).toBe(running);
  });
});

describe('match hub', () => {
  const espn = () => {
    const calls = { summary: 0 };
    return { calls, client: { summary: async () => (calls.summary++, {}), playByPlay: async () => ({}), scorepanel: async () => ({}) } as any };
  };

  it('shares one ESPN fetch between simultaneous previews and never caches a failure', async () => {
    const { calls, client } = espn();
    const hub = new MatchHub(new InMemoryBus(), client);
    await Promise.all([hub.fetchDetail('1:2'), hub.fetchDetail('1:2'), hub.fetchDetail('1:2')]);
    expect(calls.summary).toBe(1);
    client.summary = async () => {
      calls.summary++;
      throw new Error('down');
    };
    await expect(hub.fetchDetail('3:4')).rejects.toThrow('down');
    await expect(hub.fetchDetail('3:4')).rejects.toThrow('down');
    expect(calls.summary).toBe(3);
  });

  it('keeps scores flowing when Redis is down, and isolates a failing listener', async () => {
    const bus = new InMemoryBus();
    bus.tryLock = bus.publish = async () => {
      throw new Error('redis down');
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hub = new MatchHub(bus, espn().client);
    const got = vi.fn();
    const offs = [hub.subscribe('1:2', () => { throw new Error('bad studio'); }), hub.subscribe('1:2', got)];
    await vi.waitFor(() => expect(got).toHaveBeenCalled());
    offs.forEach((f) => f());
    err.mockRestore();
  });

  it('shows a match at once on a node that is not the poller, and releases the lock when done', async () => {
    const bus = new InMemoryBus();
    const release = vi.spyOn(bus, 'release');
    let mine = false;
    bus.tryLock = async () => mine;
    const hub = new MatchHub(bus, espn().client);
    const got = vi.fn();
    let off = hub.subscribe('1:2', got);
    await vi.waitFor(() => expect(got).toHaveBeenCalled());
    off();
    expect(release).not.toHaveBeenCalled();
    mine = true;
    off = hub.subscribe('1:2', got);
    await vi.waitFor(() => expect(got).toHaveBeenCalledTimes(2));
    off();
    expect(release).toHaveBeenCalledWith('lock:match:1:2');
  });
});

describe('studio manager', () => {
  const rec = (settings: object) => ({ id: 's', name: 'S', matchKey: null, hostTokenHash: '', guestTokenHash: '', programTokenHash: '', guestTokenEnc: '', settings: JSON.stringify(settings), createdAt: 0 });
  const make = (repo: object, bus = new InMemoryBus()) =>
    new StudioManager({ to: () => ({ emit: () => undefined }) } as any, { subscribe: () => () => undefined } as any, { updateStudio: async () => undefined, listDestinations: async () => [], ...repo } as any, bus);
  const live = { wantLive: true, autopilot: { cloud: true } };

  it('never loads a studio that another instance is streaming', async () => {
    const getStudio = vi.fn(async () => rec(live));
    const bus = new InMemoryBus();
    bus.tryLock = async () => false;
    const m = make({ getStudio }, bus);
    expect(await m.resumeCloud('s')).toBeNull();
    expect(getStudio).not.toHaveBeenCalled();
  });

  it('unloads and releases the lease when a resume fails', async () => {
    const bus = new InMemoryBus();
    const release = vi.spyOn(bus, 'release');
    const m = make({ getStudio: async () => rec(live) }, bus);
    expect((await m.resumeCloud('s'))?.ok).toBe(false); // no destinations
    expect(m.get('s')).toBeUndefined();
    expect(release).toHaveBeenCalledWith('cs:live:s');
  });

  it('a failed database read rejects the caller only, and the next load retries', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    let fail = true;
    const m = make({
      getStudio: async () => {
        if (fail) throw new Error('db down');
        return rec({});
      },
    });
    await expect(m.load('s')).rejects.toThrow('db down');
    await new Promise((r) => setTimeout(r, 10));
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    fail = false;
    expect(await m.load('s')).toBeTruthy();
    m.maybeUnload('s');
  });

  it('a double click on Go live starts one pipeline; an unreadable key skips only that platform', async () => {
    procs.length = 0;
    const dest = (id: string, keyEnc: string) => ({ id, studioId: 's', platform: 'youtube', name: id, url: 'rtmp://x', keyEnc, enabled: true, createdAt: 0 });
    const m = make({ getStudio: async () => rec({}), listDestinations: async () => [dest('good', encrypt('k')), dest('bad', 'garbage')] });
    const room = (await m.load('s'))!;
    const res = await Promise.all([room.startLive('host'), room.startLive('host')]);
    expect(res.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(encoders().length).toBe(1);
    expect(relays().length).toBe(1);
    await room.stopLive();
    m.maybeUnload('s');
  });

  it('saves settings still waiting on the debounce when the server shuts down', async () => {
    const updateStudio = vi.fn(async () => undefined);
    const m = make({ getStudio: async () => rec({}), updateStudio });
    const room = (await m.load('s'))!;
    room.state.name = 'Renamed';
    room.commit();
    await m.suspendAll();
    expect(updateStudio).toHaveBeenCalledWith('s', expect.objectContaining({ name: 'Renamed' }));
    room.dispose();
  });
});
