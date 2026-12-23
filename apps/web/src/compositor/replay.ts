// Instant replay: the last few seconds of one camera, kept as JPEG frames inside a worker so neither
// the memory nor the encoding work touches the thread that draws the program.
import type { StudioState } from '@cricstudio/shared';
import { H, W, clamp, easeInOut, isVideoReady, rr, text, type VideoSource } from './draw';

const KEEP_MS = 17_000; // the longest replay is 15 s
const MAX_W = 1280;

const WORKER = `
const ring = []; let snap = []; let cv, cx, busy = 0;
onmessage = async ({ data: m }) => {
  if (m.t === 'frame') {
    if (busy > 2) return m.bmp.close(); // this PC can't keep up: skip frames, never queue them
    busy++;
    try {
      if (!cv || cv.width !== m.bmp.width || cv.height !== m.bmp.height) { cv = new OffscreenCanvas(m.bmp.width, m.bmp.height); cx = cv.getContext('2d', { alpha: false }); }
      cx.drawImage(m.bmp, 0, 0); m.bmp.close();
      const gen = m.gen, blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
      if (!ring.length || ring[ring.length - 1].gen === gen) ring.push({ at: m.at, gen, blob });
      else if (ring[ring.length - 1].gen < gen) { ring.length = 0; ring.push({ at: m.at, gen, blob }); }
      while (ring.length && ring[0].at < m.at - ${KEEP_MS}) ring.shift();
    } catch {} finally { busy--; }
  } else if (m.t === 'freeze') {
    snap = ring.filter((f) => f.at >= m.from).sort((a, b) => a.at - b.at);
    postMessage({ t: 'ready', seq: m.seq, times: snap.map((f) => f.at - m.from) });
  } else if (m.t === 'get' && snap[m.i]) {
    const bmp = await createImageBitmap(snap[m.i].blob).catch(() => null);
    if (bmp) postMessage({ t: 'img', seq: m.seq, i: m.i, bmp }, [bmp]);
  } else if (m.t === 'end') snap = [];
};`;

/** index of the frame to show `t` ms into the recording (times are ascending) */
export function frameAt(times: number[], t: number) {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Which picture is being kept: the chosen person, else spotlight, first guest on stage, host. A shared screen beats a camera. */
export function replayVideo(state: StudioState, videos: Map<string, VideoSource>): HTMLVideoElement | null {
  const people = state.participants.filter((p) => p.role !== 'program');
  const onStage = people.filter((p) => p.onStage).sort((a, b) => Number(a.role === 'host') - Number(b.role === 'host') || a.joinedAt - b.joinedAt);
  const auto = [state.spotlightId, ...onStage.map((p) => p.id)];
  for (const id of state.replay?.source ? [state.replay.source] : auto) {
    const p = people.find((x) => x.id === id);
    const v = p && videos.get(p.id);
    if (!v) continue;
    if (p.screenSharing && isVideoReady(v.screen)) return v.screen!;
    if (!p.camOff && isVideoReady(v.cam)) return v.cam!;
  }
  return null;
}

export class ReplayBuffer {
  private worker: Worker;
  private inflight = 0;
  private gen = 0;
  private source: HTMLVideoElement | null = null;
  private play: { seq: number; at: number; speed: number; length: number; times: number[] } | null = null;
  private frames = new Map<number, ImageBitmap>();
  private asked = -1;

  static supported() {
    return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function';
  }

  constructor() {
    const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
    this.worker = new Worker(url);
    URL.revokeObjectURL(url);
    this.worker.onmessage = ({ data: m }) => {
      const p = this.play;
      if (m.t === 'ready' && p?.seq === m.seq) p!.times = m.times;
      else if (m.t === 'img') {
        if (p?.seq === m.seq) this.frames.set(m.i, m.bmp);
        else m.bmp.close();
      }
    };
  }

  capture(video: HTMLVideoElement | null, now: number) {
    if (!video || this.inflight > 1) return;
    if (video !== this.source) {
      this.source = video;
      this.gen++; // another camera: the worker drops what it had
    }
    const gen = this.gen;
    const w = Math.min(MAX_W, video.videoWidth);
    this.inflight++;
    createImageBitmap(video, { resizeWidth: w, resizeHeight: Math.max(1, Math.round((video.videoHeight * w) / video.videoWidth)) })
      .then((bmp) => this.worker.postMessage({ t: 'frame', at: now, gen, bmp }, [bmp]))
      .catch(() => undefined)
      .finally(() => this.inflight--);
  }

  start(seq: number, seconds: number, speed: number, now: number) {
    this.stop();
    this.play = { seq, at: now, speed, length: seconds * 1000, times: [] };
    this.worker.postMessage({ t: 'freeze', seq, from: now - seconds * 1000 });
  }

  stop() {
    if (this.play) this.worker.postMessage({ t: 'end' });
    this.play = null;
    this.asked = -1;
    this.frames.forEach((b) => b.close());
    this.frames.clear();
  }

  /** draws the replay over the scene; false when there is nothing to show */
  draw(ctx: CanvasRenderingContext2D, now: number, accent: string): boolean {
    const p = this.play;
    if (!p?.times.length) return false;
    const { times } = p;
    const span = times[times.length - 1] - times[0];
    const t = (now - p.at) * p.speed;
    if (t > span + 200) return false;
    const i = frameAt(times, times[0] + t);
    for (let k = Math.max(this.asked + 1, i); k <= Math.min(i + 4, times.length - 1); k++) {
      this.worker.postMessage({ t: 'get', seq: p.seq, i: k });
      this.asked = k;
    }
    // newest decoded frame that is due; keep it until the next one arrives
    let best = -1;
    for (const k of this.frames.keys()) if (k <= i && k > best) best = k;
    if (best < 0) return false;
    for (const [k, b] of this.frames)
      if (k < best) {
        b.close();
        this.frames.delete(k);
      }
    const img = this.frames.get(best)!;
    const real = (now - p.at) / 1000;
    const left = (span - t) / p.speed / 1000;
    ctx.save();
    ctx.globalAlpha *= easeInOut(clamp(Math.min(real / 0.3, left / 0.3 + 0.1)));
    const s = Math.max(W / img.width, H / img.height);
    ctx.drawImage(img, (W - img.width * s) / 2, (H - img.height * s) / 2, img.width * s, img.height * s);
    const label = p.speed < 1 ? 'REPLAY · SLOW MOTION' : 'REPLAY';
    const lw = p.speed < 1 ? 440 : 210;
    rr(ctx, 48, 40, lw, 60, 12);
    ctx.fillStyle = accent;
    ctx.fill();
    text(ctx, label, 48 + lw / 2, 80, { size: 28, weight: 800, align: 'center', color: '#ffffff', spacing: 2 });
    ctx.restore();
    return true;
  }

  dispose() {
    this.stop();
    this.worker.terminate();
  }
}
