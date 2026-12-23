import type { Server } from 'socket.io';
import type { Bus } from '../bus';
import type { MatchHub } from '../espn/hub';
import type { Repo } from '../store/repo';
import { LEASE_TTL_MS, StudioRoom, liveLeaseKey } from './room';

const SWEEP_MS = 60_000;

/** Lazily loads studios into memory while anyone is connected; unloads idle ones. */
export class StudioManager {
  private rooms = new Map<string, StudioRoom>();
  private loading = new Map<string, Promise<StudioRoom | null>>();

  constructor(
    private readonly io: Server,
    private readonly hub: MatchHub,
    readonly repo: Repo,
    private readonly bus: Bus,
  ) {
    // rooms opened without a socket (HTTP calls, failed resumes) have no disconnect to clean them up
    this.sweeper = setInterval(() => {
      for (const [id, r] of this.rooms) if (Date.now() - r.loadedAt > SWEEP_MS) this.maybeUnload(id);
    }, SWEEP_MS);
    this.sweeper.unref?.();
  }

  private readonly sweeper: NodeJS.Timeout;

  /** Instance shutting down (scale-down / redeploy): stop streams cleanly and hand live studios to another instance. */
  async suspendAll() {
    clearInterval(this.sweeper);
    await Promise.all([...this.rooms.values()].map((r) => r.suspendLive().catch(() => undefined)));
  }

  /**
   * Bring a 24/7 studio back on air, or return null when another instance is streaming it.
   * The lease is taken before the room is loaded: a loaded room polls, commentates and broadcasts
   * state, so instances that aren't streaming must not hold a second copy of it.
   */
  async resumeCloud(id: string): Promise<{ ok: boolean; error?: string } | null> {
    if (this.rooms.get(id)?.isLive) return null;
    if (!(await this.bus.tryLock(liveLeaseKey(id), LEASE_TTL_MS))) return null;
    let res: { ok: boolean; error?: string } | null = null;
    try {
      const room = await this.load(id);
      // without cloud mode a human producer must come back and press Go live
      if (room?.state.wantLive && room.state.autopilot.cloud) res = await room.startLive('cloud');
    } catch (e) {
      res = { ok: false, error: (e as Error).message };
    }
    if (!this.rooms.get(id)?.keepAlive) {
      await this.bus.release(liveLeaseKey(id)).catch(() => undefined);
      this.maybeUnload(id);
    }
    return res;
  }

  get(id: string): StudioRoom | undefined {
    return this.rooms.get(id);
  }

  async load(id: string): Promise<StudioRoom | null> {
    const existing = this.rooms.get(id);
    if (existing) return existing;
    let p = this.loading.get(id);
    if (!p) {
      p = this.repo.getStudio(id).then((rec) => {
        if (!rec) return null;
        const room = new StudioRoom(rec, this.io, this.hub, this.repo, this.bus);
        room.onIdle = () => this.maybeUnload(id);
        this.rooms.set(id, room);
        return room;
      });
      this.loading.set(id, p);
      const done = () => this.loading.delete(id);
      p.then(done, done); // not finally(): its extra promise would reject unhandled when the database is down
    }
    return p;
  }

  maybeUnload(id: string) {
    const room = this.rooms.get(id);
    if (!room) return;
    if (room.state.participants.length === 0 && !room.scorers.size && !room.keepAlive) {
      room.dispose();
      this.rooms.delete(id);
    }
  }

  stats() {
    return [...this.rooms.values()].map((r) => ({
      id: r.state.id,
      participants: r.state.participants.length,
      live: r.state.live.state,
      broadcaster: r.state.live.broadcaster,
      producer: r.cloud?.health ?? null,
      producerRestarts: r.cloud?.restarts ?? 0,
      reconnects: r.state.live.reconnects ?? 0,
      destinations: r.state.live.destinations.map((d) => ({ name: d.name, state: d.state, retries: d.retries ?? 0, error: d.error })),
      match: r.state.matchKey,
    }));
  }
}
