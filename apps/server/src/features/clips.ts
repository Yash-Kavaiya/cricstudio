import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { resolve } from 'node:path';
import type { Clip, CricketEvent } from '@cricstudio/shared';
import { config } from '../config';
import { newToken } from '../store/crypto';

const PACKET = 188;
const PID_PMT = 0x1000; // where FFmpeg's MPEG-TS muxer puts the program table and the first (video) stream
const PID_VIDEO = 0x100;
const KEEP_MS = 60_000;
const KEEP_BYTES = 80 * 1024 * 1024;
const MAX_CLIPS = 30;
const BEFORE_MS = 7000;
const AFTER_MS = 9000; // the celebration graphics run 5-7 s after the event
const RANK: Partial<Record<CricketEvent['type'], number>> = { SIX: 1, WICKET: 2, MILESTONE_BAT: 3, MILESTONE_BOWL: 3 };

/** The last minute of the encoded program, in memory, split at keyframes so any piece plays on its own. */
export class TsRing {
  private gops: { at: number; parts: Buffer[]; bytes: number }[] = [];
  private bytes = 0;
  private carry: Buffer = Buffer.alloc(0);
  private pat: Buffer | null = null;
  private pmt: Buffer | null = null;

  reset() {
    this.gops = [];
    this.bytes = 0;
    this.carry = Buffer.alloc(0);
    this.pat = this.pmt = null;
  }

  push(chunk: Buffer, now = Date.now()) {
    const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    const end = data.length - (data.length % PACKET);
    let from = 0;
    const add = (to: number) => {
      const g = this.gops.at(-1);
      if (g && to > from) {
        g.parts.push(data.subarray(from, to));
        g.bytes += to - from;
        this.bytes += to - from;
      }
      from = to;
    };
    for (let i = 0; i < end; i += PACKET) {
      if (data[i] !== 0x47) return this.reset(); // lost packet alignment: start clean at the next chunk
      const pid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
      if (pid === 0) this.pat = Buffer.from(data.subarray(i, i + PACKET));
      else if (pid === PID_PMT) this.pmt = Buffer.from(data.subarray(i, i + PACKET));
      // payload start + adaptation field + random access flag = a keyframe begins here
      else if (pid === PID_VIDEO && data[i + 1] & 0x40 && data[i + 3] & 0x20 && data[i + 4] > 0 && data[i + 5] & 0x40) {
        add(i);
        this.gops.push({ at: now, parts: [], bytes: 0 });
      }
    }
    add(end);
    this.carry = Buffer.from(data.subarray(end));
    while (this.gops.length > 1 && (this.gops[1].at < now - KEEP_MS || this.bytes > KEEP_BYTES)) this.bytes -= this.gops.shift()!.bytes;
  }

  /** everything from the keyframe at or before `since`; null when there is nothing playable */
  cut(since: number): { data: Buffer[]; from: number } | null {
    if (!this.pat || !this.pmt || !this.gops.length) return null;
    let i = this.gops.findIndex((g) => g.at > since);
    i = i < 0 ? this.gops.length - 1 : Math.max(0, i - 1);
    return { data: [this.pat, this.pmt, ...this.gops.slice(i).flatMap((g) => g.parts)], from: this.gops[i].at };
  }
}

function ffmpeg(args: string[], input?: Buffer[], background = false): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    if (background && p.pid) {
      try {
        setPriority(p.pid, constants.priority.PRIORITY_LOW); // never compete with the live encoder
      } catch {
        /* not permitted here */
      }
    }
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), 3 * 60_000);
    p.stderr!.on('data', (d) => (err = (err + d).slice(-400)));
    p.stdin!.on('error', () => undefined);
    p.on('error', (e) => (clearTimeout(timer), fail(e)));
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) ok();
      else fail(new Error(err.trim() || `ffmpeg exited (${code})`));
    });
    for (const b of input ?? []) p.stdin!.write(b);
    p.stdin!.end();
  });
}

/** 1080x1920 for Shorts and Reels: the whole picture stays visible over a blurred copy of itself */
export const verticalArgs = (input: string, output: string) => [
  '-i', input,
  '-filter_complex',
  '[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=1080:1920,setsar=1[bg];[b]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]',
  '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-threads', '2', '-c:a', 'copy', '-movflags', '+faststart', output,
];

/** vertical versions are encoded one at a time across all studios */
let renderQueue: Promise<void> = Promise.resolve();

const root = () => resolve(config.dataDir, 'clips');

/** Delete clips older than CLIP_KEEP_DAYS, for every studio. */
export async function sweepClips(now = Date.now()) {
  for (const f of await readdir(root(), { recursive: true }).catch(() => [] as string[])) {
    if (!f.endsWith('.mp4')) continue;
    const path = resolve(root(), f);
    const s = await stat(path).catch(() => null);
    if (s && now - s.mtimeMs > config.clipKeepDays * 86_400_000) await rm(path, { force: true }).catch(() => undefined);
  }
}

export class Clips {
  readonly ring = new TsRing();
  private list: Clip[] | null = null;
  private pending: { title: string; rank: number; since: number; timer: NodeJS.Timeout } | null = null;

  constructor(
    private readonly studioId: string,
    private readonly changed: (list: Clip[]) => void,
    private readonly log: (line: string) => void,
  ) {}

  private get dir() {
    return resolve(root(), this.studioId);
  }

  async all(): Promise<Clip[]> {
    if (!this.list) {
      const saved: Clip[] = await readFile(resolve(this.dir, 'index.json'), 'utf8').then(JSON.parse).catch(() => []);
      const files = new Set(await readdir(this.dir).catch(() => [] as string[]));
      this.list ??= saved.filter((c) => files.has(`${c.id}.mp4`)).map((c) => (c.vertical && !files.has(`${c.id}-v.mp4`) ? { ...c, vertical: null } : c));
    }
    return this.list;
  }

  private async save() {
    const tmp = resolve(this.dir, `index.${newToken()}.tmp`);
    await writeFile(tmp, JSON.stringify(this.list));
    await rename(tmp, resolve(this.dir, 'index.json'));
    this.changed(this.list!);
  }

  onEvents(events: CricketEvent[]) {
    for (const e of events) {
      const rank = RANK[e.type];
      if (!rank) continue;
      const title = (e.type === 'WICKET' || e.type === 'SIX' ? `${e.type === 'SIX' ? 'Six' : 'Wicket'}: ${e.player ?? e.ball?.short ?? ''}` : e.title).slice(0, 80);
      // a six that brings up a hundred is one clip, named after the bigger moment
      if (this.pending) {
        if (rank > this.pending.rank) Object.assign(this.pending, { title, rank });
        continue;
      }
      this.pending = { title, rank, since: Date.now() - BEFORE_MS, timer: setTimeout(() => this.flush(), AFTER_MS) };
    }
  }

  /** write the clip that is waiting for its last seconds */
  flush() {
    const p = this.pending;
    if (!p) return;
    this.cancel();
    this.make(p.title, 'event', p.since).catch((e) => this.log(`clip "${p.title}" failed: ${(e as Error).message}`));
  }

  /** the ball was undone */
  cancel() {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  async take(seconds: number) {
    return this.make(`Clip ${new Date().toTimeString().slice(0, 5)}`, 'manual', Date.now() - seconds * 1000);
  }

  private async make(title: string, kind: Clip['kind'], since: number): Promise<Clip> {
    const piece = this.ring.cut(since);
    if (!piece) throw new Error('Nothing recorded yet. Clips work while you are live.');
    const id = newToken(); // unguessable: the file link works for anyone who has it
    const file = resolve(this.dir, `${id}.mp4`);
    const now = Date.now();
    await mkdir(this.dir, { recursive: true });
    try {
      await ffmpeg(['-fflags', '+genpts+discardcorrupt', '-f', 'mpegts', '-i', 'pipe:0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', file], piece.data);
    } catch (e) {
      await rm(file, { force: true }).catch(() => undefined);
      throw e;
    }
    const clip: Clip = { id, title, kind, createdAt: now, seconds: Math.max(1, Math.round((now - piece.from) / 1000)), url: `/clips/${this.studioId}/${id}.mp4`, vertical: null };
    const list = [clip, ...(await this.all())];
    for (const old of list.splice(MAX_CLIPS)) await this.erase(old.id);
    this.list = list;
    await this.save();
    renderQueue = renderQueue.then(async () => {
      if (!this.list?.some((c) => c.id === id)) return; // deleted while waiting
      const out = resolve(this.dir, `${id}-v.mp4`);
      try {
        await ffmpeg(verticalArgs(file, out), undefined, true);
        const c = this.list.find((x) => x.id === id);
        if (!c) return void (await rm(out, { force: true }));
        c.vertical = `/clips/${this.studioId}/${id}-v.mp4`;
        await this.save();
      } catch (e) {
        this.log(`vertical clip "${title}" failed: ${(e as Error).message}`);
        await rm(out, { force: true }).catch(() => undefined);
      }
    });
    return clip;
  }

  private async erase(id: string) {
    for (const f of [`${id}.mp4`, `${id}-v.mp4`]) await rm(resolve(this.dir, f), { force: true }).catch(() => undefined);
  }

  async remove(id: unknown) {
    const list = await this.all();
    if (!list.some((c) => c.id === id)) return;
    this.list = list.filter((c) => c.id !== id);
    await this.erase(String(id));
    await this.save();
  }
}
