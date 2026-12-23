import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const d = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/cs-clips-${process.pid}`;
  process.env.DATA_DIR = d;
  return d;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

import { Clips, TsRing } from '../src/features/clips';
import { encoderArgs } from '../src/stream/pipeline';
import { config } from '../src/config';

const hasFfmpeg = spawnSync(config.ffmpegPath, ['-version']).status === 0;
const probe = (f: string) => JSON.parse(spawnSync(config.ffmpegPath.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1'), ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).stdout.toString());

describe('clip buffer', () => {
  it('drops everything when the stream loses alignment', () => {
    const r = new TsRing();
    r.push(Buffer.alloc(376, 1));
    expect(r.cut(0)).toBeNull();
  });
});

describe.skipIf(!hasFfmpeg)('clips (real FFmpeg)', () => {
  it('cuts a playable clip and a vertical version from the live encoder output', async () => {
    const src = spawnSync(config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=7', '-f', 'lavfi', '-i', 'sine=d=7', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'], { maxBuffer: 1e8 }).stdout;
    // the exact arguments the live encoder uses, with a timestamp offset as after a restart
    const ts = spawnSync(config.ffmpegPath, encoderArgs(5000, { ...config, x264Preset: 'ultrafast' }), { input: src, maxBuffer: 1e8 }).stdout;
    const log: string[] = [];
    const seen: number[] = [];
    const c = new Clips('st', (l) => seen.push(l.length), (l) => log.push(l));
    const now = Date.now();
    const size = 50_001; // chunks that do not line up with packets
    for (let i = 0; i < ts.length; i += size) c.ring.push(ts.subarray(i, i + size), now - 7000 + Math.round((i / ts.length) * 7000));
    const clip = await c.take(2);
    const file = `${dir}/clips/st/${clip.id}.mp4`;
    const p = probe(file);
    expect(p.streams.map((s: any) => s.codec_name).sort()).toEqual(['aac', 'h264']);
    expect(Number(p.format.duration)).toBeGreaterThan(1.8);
    expect(Number(p.format.duration)).toBeLessThan(5);
    for (const s of p.streams) expect(Number(s.start_time)).toBeLessThan(0.5);
    await vi.waitFor(async () => expect((await c.all())[0].vertical).toBeTruthy(), { timeout: 40_000, interval: 200 });
    expect(log).toEqual([]);
    const v = probe(`${dir}/clips/st/${clip.id}-v.mp4`).streams.find((s: any) => s.codec_type === 'video');
    expect([v.width, v.height]).toEqual([1080, 1920]);
    expect(await new Clips('st', () => undefined, () => undefined).all()).toHaveLength(1); // read back after a restart
    await c.remove(clip.id);
    expect(existsSync(file)).toBe(false);
    expect(await c.all()).toEqual([]);
  }, 60_000);

  it('merges moments that belong together', () => {
    vi.useFakeTimers();
    const c = new Clips('st', () => undefined, () => undefined);
    const ev = (type: any, title: string) => ({ type, title, player: 'Asha', matchKey: 'm', ts: 0 });
    const make = vi.spyOn(c as any, 'make').mockResolvedValue(undefined);
    c.onEvents([ev('BALL', 'x'), ev('SIX', 'SIX!'), ev('MILESTONE_BAT', 'CENTURY! Asha')]);
    vi.advanceTimersByTime(20_000);
    expect(make.mock.calls.map((x) => x[0])).toEqual(['CENTURY! Asha']);
    c.onEvents([ev('WICKET', 'WICKET!')]);
    c.cancel(); // undone
    vi.advanceTimersByTime(20_000);
    expect(make).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
