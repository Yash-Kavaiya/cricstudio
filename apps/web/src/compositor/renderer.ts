import type { CaptionLine, MatchDetail, MatchListItem, SceneId, StudioState, TransitionId } from '@cricstudio/shared';
import { onStagePeople } from '@cricstudio/shared';
import { H, W, clamp, type RenderCtx, type VideoSource } from './draw';
import { Celebration3D } from './fx3d';
import { Stage3D } from './stage3d';
import { brandBug, captions, eventOverlay, scorebug, ticker } from './overlays';
import { INSET_SCALE, NO_SCOREBUG_SCENES, NO_TICKER_SCENES, SCENE_DRAW, SCOREBUG_SCENES } from './scenes';
import { bubblesVisible, camBubbles } from './camBubbles';
import { bannerActive, commentBanner, quickScoreBanner, sponsorBanner } from './banners';
import { ReplayBuffer, replayVideo } from './replay';
import { applyTheme, withChrome } from './theme';
import { TRANSITION_MS, drawTransition } from './transitions';

const MAX_IMAGES = 160;

/** Timer that keeps ticking in background tabs (workers aren't throttled like rAF). */
export function workerTicker(fps: number, cb: () => void) {
  const interval = 1000 / fps;
  // drift-corrected timeout, not setInterval(33): 33 ms is 30.3 Hz and Windows' 15.6 ms timer
  // quantises it further, which is how the program settled around 25 fps
  const src = `const interval=${interval};let next=Date.now()+interval;let stopped=false;function tick(){if(stopped)return;postMessage(0);const now=Date.now();next+=interval;if(now-next>interval)next=now+interval;setTimeout(tick,Math.max(0,next-Date.now()))}setTimeout(tick,interval);onmessage=e=>{if(e.data==='stop'){stopped=true;close()}}`;
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = new Worker(url);
  // after a main-thread stall the queued ticks arrive in a burst; drawing them all only produces
  // frames nobody sees and steals CPU from the video encoder. Keep one tick per slot.
  let last = -Infinity;
  w.onmessage = () => {
    const now = performance.now();
    if (now - last < interval * 0.5) return;
    last = now;
    cb();
  };
  return () => {
    w.postMessage('stop');
    URL.revokeObjectURL(url);
  };
}

const paintHooks = new WeakMap<HTMLCanvasElement, Set<() => void>>();

/** Deliver a frame to this track on every paint of `canvas`. Clones need their own requestFrame. */
export function watchCapture(track: MediaStreamTrack, canvas?: HTMLCanvasElement) {
  const cap = track as CanvasCaptureMediaStreamTrack;
  const host = canvas ?? cap.canvas;
  if (!host || typeof cap.requestFrame !== 'function') return;
  let hooks = paintHooks.get(host);
  if (!hooks) {
    hooks = new Set();
    paintHooks.set(host, hooks);
  }
  const pull = () => {
    if (cap.readyState === 'live') cap.requestFrame();
  };
  hooks.add(pull);
  cap.addEventListener('ended', () => hooks!.delete(pull));
}

/**
 * One captured frame per paint. captureStream(30) drops a frame painted slightly early,
 * which silently cost ~15% of frames against a 30 Hz ticker.
 */
export function bindProgramCapture(canvas: HTMLCanvasElement): MediaStreamTrack {
  const track = canvas.captureStream(0).getVideoTracks()[0];
  watchCapture(track, canvas);
  return track;
}

function notifyPaint(canvas: HTMLCanvasElement) {
  const hooks = paintHooks.get(canvas);
  if (!hooks) return;
  for (const fn of hooks) {
    try {
      fn();
    } catch {
      /* track already ended */
    }
  }
}

function offscreen() {
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  return c;
}

/**
 * Renders the program (studio state + match data + cameras) onto a 1920x1080 canvas at 30fps.
 * The same renderer powers the host preview, guest preview, the streamed output and /program.
 */
export class ProgramRenderer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private frameA = offscreen();
  private frameB = offscreen();
  private state: StudioState | null = null;
  private match: MatchDetail | null = null;
  private matches: MatchListItem[] = [];
  private caption: CaptionLine | null = null;
  readonly videos = new Map<string, VideoSource>();
  private bubblesSince: number | null = null;
  private images = new Map<string, HTMLImageElement | 'loading' | 'error'>();
  private scene: SceneId | null = null;
  private sceneStart = 0;
  private prevScene: SceneId | null = null;
  private prevStart = 0;
  private transition: TransitionId = 'fadeZoom';
  private stop: (() => void) | null = null;
  private lastOverlaySeq = -1;
  private fx3d: Celebration3D | null = null;
  private stage: Stage3D | null | undefined;
  private frames = 0;
  private fpsWindow = performance.now();
  fps = 0;
  /** average CPU time to draw one frame (ms); above ~25 ms the encoder starts dropping frames */
  frameMs = 0;
  onSceneChange?: (scene: SceneId) => void;
  onOverlay?: (o: NonNullable<StudioState['overlay']>) => void;

  constructor(canvas?: HTMLCanvasElement) {
    this.canvas = canvas ?? document.createElement('canvas');
    this.canvas.width = W;
    this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    try {
      if (Celebration3D.supported()) this.fx3d = new Celebration3D();
    } catch (e) {
      console.warn('[renderer] 3D celebrations unavailable', e);
    }
  }

  start(fps = 30) {
    if (this.stop) return;
    this.stop = workerTicker(fps, () => this.frame());
  }

  dispose() {
    this.stop?.();
    this.stop = null;
    this.replay?.dispose();
    this.replay = null;
    this.fx3d?.dispose();
    this.fx3d = null;
    this.stage?.dispose();
    this.stage = null;
    this.images.clear();
    this.videos.clear();
  }

  setState(s: StudioState) {
    this.state = s;
    if (s.scene !== this.scene) {
      const now = performance.now();
      if (this.scene) {
        this.prevScene = this.scene;
        this.prevStart = this.sceneStart;
      }
      this.scene = s.scene;
      this.sceneStart = now;
      this.transition = s.transition ?? 'fadeZoom';
      this.onSceneChange?.(s.scene);
    }
    if (s.overlay && s.overlay.seq !== this.lastOverlaySeq) {
      this.lastOverlaySeq = s.overlay.seq;
      // only react to overlays that are actually fresh (not on initial join)
      if (Date.now() - s.overlay.startedAt < 1500) this.onOverlay?.(s.overlay);
    }
  }

  setMatch(m: MatchDetail | null) {
    this.match = m;
  }

  setMatches(list: MatchListItem[]) {
    this.matches = list;
  }

  setCaption(c: CaptionLine | null) {
    this.caption = c;
  }

  private img = (url?: string): HTMLImageElement | null => {
    if (!url) return null;
    const c = this.images.get(url);
    if (c instanceof HTMLImageElement) {
      // LRU: images drawn every frame (team logos) stay; only ones that went off air get evicted.
      // Map keeps insertion order, so re-inserting moves this one to the newest end.
      this.images.delete(url);
      this.images.set(url, c);
      return c;
    }
    if (c) return null;
    if (this.images.size >= MAX_IMAGES) {
      // bounded cache for 24/7 runs: drop the least recently drawn entry
      const first = this.images.keys().next().value;
      if (first) this.images.delete(first);
    }
    this.images.set(url, 'loading');
    const im = new Image();
    im.crossOrigin = 'anonymous'; // ESPN CDN sends ACAO:* — keeps canvas untainted for captureStream
    // only fill a slot that still exists: an evicted in-flight load must not grow the cache past its cap
    im.onload = () => {
      if (this.images.has(url)) this.images.set(url, im);
    };
    im.onerror = () => {
      if (this.images.has(url)) this.images.set(url, 'error');
    };
    im.src = url;
    return null;
  };

  /** the scorebug (or a lower banner in its place) is on air over this scene */
  private barOn(scene: SceneId, rc: RenderCtx) {
    if (NO_SCOREBUG_SCENES.includes(scene)) return false;
    if (bannerActive(rc)) return true;
    const m = this.match;
    return !!this.state?.brand.showScorebug && !!m?.innings.some((i) => i.number === m.currentInnings);
  }

  /** data scenes shrink above the bar; full-frame camera shots keep the bar over the picture */
  private insetOn(scene: SceneId, rc: RenderCtx) {
    return !SCOREBUG_SCENES.includes(scene) && this.barOn(scene, rc);
  }

  /** the 3D stadium costs a WebGL context, so it only exists once a 3D scene goes on air */
  private stage3d = (): Stage3D | null => {
    if (this.stage === undefined) {
      try {
        this.stage = Stage3D.supported() ? new Stage3D() : null;
      } catch (e) {
        console.warn('[renderer] 3D ground unavailable', e);
        this.stage = null;
      }
    }
    return this.stage;
  };

  private rc(ctx: CanvasRenderingContext2D, scene: SceneId, age: number): RenderCtx {
    const s = this.state!;
    const stage = onStagePeople(s.participants);
    return {
      ctx,
      now: performance.now(),
      age,
      state: { ...s, scene },
      match: this.match,
      matches: this.matches,
      stage,
      videos: this.videos,
      caption: this.caption,
      img: this.img,
      accent: s.brand.accent || '#1a73e8',
      fx3d: this.fx3d,
      stage3d: this.stage3d,
    };
  }

  private drawScene(ctx: CanvasRenderingContext2D, scene: SceneId, age: number) {
    ctx.save();
    const rc = this.rc(ctx, scene, age);
    if (this.insetOn(scene, rc)) {
      rc.inset = true;
      ctx.translate((W * (1 - INSET_SCALE)) / 2, 12);
      ctx.scale(INSET_SCALE, INSET_SCALE);
    }
    (SCENE_DRAW[scene] ?? SCENE_DRAW.scoreHero)(rc);
    ctx.restore();
  }

  /** Only pages that make the program keep a replay (host and program); a guest's preview just goes on. */
  recordReplay = false;
  private replay: ReplayBuffer | null = null;
  private replaySeq = 0;

  private drawReplay(ctx: CanvasRenderingContext2D, s: StudioState, now: number) {
    if (!this.recordReplay || !s.replay?.armed) {
      this.replay?.dispose();
      this.replay = null;
      return;
    }
    if (!this.replay) {
      if (!ReplayBuffer.supported()) return;
      this.replay = new ReplayBuffer();
    }
    const p = s.replay.playing;
    if (p && p.seq !== this.replaySeq) {
      this.replaySeq = p.seq;
      this.replay.start(p.seq, p.seconds, p.speed, now);
    } else if (!p) this.replay.stop();
    this.replay.capture(replayVideo(s, this.videos), now);
    if (p) this.replay.draw(ctx, now, s.brand.accent || '#1a73e8');
  }

  frame() {
    const ctx = this.ctx;
    const s = this.state;
    this.frames++;
    const t0 = performance.now();
    if (t0 - this.fpsWindow > 2000) {
      this.fps = Math.round((this.frames * 1000) / (t0 - this.fpsWindow));
      this.frames = 0;
      this.fpsWindow = t0;
    }
    try {
      if (!s || !this.scene) {
        ctx.fillStyle = '#0b1020';
        ctx.fillRect(0, 0, W, H);
        return;
      }
      const now = performance.now();
      const age = now - this.sceneStart;
      const dur = TRANSITION_MS[this.transition] ?? 750;
      const t = clamp(age / dur);
      applyTheme(s.brand.background, s.brand.accent || '#1a73e8', s.brand.fontPair ?? 'theme');
      if (this.prevScene && t < 1) {
        const a = this.frameA.getContext('2d')!;
        const b = this.frameB.getContext('2d')!;
        this.drawScene(a, this.prevScene, now - this.prevStart);
        this.drawScene(b, this.scene, age);
        drawTransition(ctx, this.transition, this.frameA, this.frameB, t, s.brand.accent || '#1a73e8');
      } else {
        this.prevScene = null;
        this.drawScene(ctx, this.scene, age);
      }
      this.drawReplay(ctx, s, now);
      const rc = this.rc(ctx, this.scene, age);
      const scene = this.scene;
      withChrome(() => {
        // a lower banner takes the scorebug's place
        const barOn = this.barOn(scene, rc);
        if (barOn && s.brand.showScorebug && !bannerActive(rc)) scorebug(rc, clamp((age - 300) / 500));
        const tickerOn = s.brand.showTicker && !NO_TICKER_SCENES.includes(scene);
        if (tickerOn) ticker(rc, clamp((age - 200) / 500));
        // bubbles persist across data scenes; they only roll in when they first appear
        const bubblesOn = bubblesVisible(s);
        if (!bubblesOn) this.bubblesSince = null;
        else if (this.bubblesSince === null) this.bubblesSince = now;
        if (this.bubblesSince !== null) camBubbles(rc, clamp((now - this.bubblesSince - 250) / 700));
        brandBug(rc);
        captions(rc);
        eventOverlay(rc);
      });
      // banners follow the design theme (light cards on light themes)
      if (s.featured) commentBanner(rc);
      else {
        sponsorBanner(rc);
        quickScoreBanner(rc);
      }
    } catch (e) {
      // never let a bad data shape kill the stream
      console.error('[renderer]', e);
    } finally {
      const spent = performance.now() - t0;
      this.frameMs = this.frameMs ? this.frameMs * 0.95 + spent * 0.05 : spent;
      notifyPaint(this.canvas);
    }
  }
}
