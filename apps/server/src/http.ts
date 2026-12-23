import { createWriteStream, existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PLATFORM_PRESETS, type DestinationPublic, type Platform, type StudioCreateResponse, type SttProvider } from '@cricstudio/shared';
import { CLOUD_STT, type CloudStt } from './stt/providers';
import { config } from './config';
import { DEMO_KEY } from './espn/demo';
import type { MatchHub } from './espn/hub';
import { decrypt, encrypt, hashToken, maskKey, newId, newToken, scorerToken, tokenMatches } from './store/crypto';
import type { DestinationRecord, Repo } from './store/repo';
import type { TtsService } from './commentary/tts';
import type { StudioManager } from './studio/manager';

const PLATFORMS = Object.keys(PLATFORM_PRESETS) as Platform[];
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.webm', '.flac']);

const toPublic = (d: DestinationRecord): DestinationPublic => {
  let keyMasked = '••••';
  try {
    keyMasked = maskKey(decrypt(d.keyEnc));
  } catch {
    /* secret rotated */
  }
  return { id: d.id, platform: d.platform, name: d.name, url: d.url, keyMasked, enabled: d.enabled };
};

/** Fixed one-minute window per client IP (bounded memory). */
export function perMinute(max: number, now: () => number = Date.now) {
  let hits = new Map<string, number>();
  let windowStart = now();
  return (ip: string) => {
    if (now() - windowStart >= 60_000) {
      hits = new Map();
      windowStart = now();
    }
    const n = (hits.get(ip) ?? 0) + 1;
    hits.set(ip, n);
    return n <= max;
  };
}

export function registerHttp(app: FastifyInstance, hub: MatchHub, repo: Repo, studios: StudioManager, tts: TtsService, isDraining: () => boolean = () => false) {
  const hostGuard = async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const studio = await repo.getStudio(req.params.id);
    const token = (req.headers['x-host-token'] as string | undefined) ?? '';
    if (!studio || !tokenMatches(token, studio.hostTokenHash)) {
      const err = new Error('Unauthorized') as Error & { statusCode: number };
      err.statusCode = 401;
      throw err;
    }
    return studio;
  };

  app.get('/api/health', async () => ({
    ok: true,
    mediaMode: config.mediaMode,
    pollers: hub.stats(),
    studios: studios.stats(),
    uptime: process.uptime(),
  }));

  /** for load balancers: should this instance get new visitors? (/api/health only says the process is up) */
  app.get('/api/ready', async (_req, reply) => {
    if (isDraining()) return reply.code(503).send({ ready: false, reason: 'shutting down' });
    try {
      await repo.ping();
      return { ready: true };
    } catch {
      return reply.code(503).send({ ready: false, reason: 'database unavailable' });
    }
  });

  /* ---------------- AI commentator voice (free neural TTS) ---------------- */

  const ttsAllowed = perMinute(60);
  app.get<{ Querystring: { text?: string; voice?: string; rate?: string } }>('/api/tts', async (req, reply) => {
    const text = (req.query.text ?? '').trim();
    if (!text) return reply.code(400).send({ error: 'text required' });
    // ~60 lines/minute per client is plenty for a commentator
    if (!ttsAllowed(req.ip)) return reply.code(429).send({ error: 'slow down' });
    const rate = /^[+-]\d{1,2}%$/.test(req.query.rate ?? '') ? req.query.rate! : '+4%';
    try {
      const buf = await tts.synth(text, req.query.voice, rate);
      return reply.header('cache-control', 'public, max-age=86400').type('audio/mpeg').send(buf);
    } catch (e) {
      return reply.code(503).send({ error: `TTS unavailable: ${(e as Error).message}` });
    }
  });

  /* ---------------- matches ---------------- */

  app.get('/api/matches', async () => ({ matches: await hub.listMatches() }));

  app.get<{ Params: { league: string; event: string } }>('/api/matches/:league/:event', async (req, reply) => {
    const key = req.params.league === 'demo' ? DEMO_KEY : `${req.params.league}:${req.params.event}`;
    try {
      return { match: await hub.fetchDetail(key) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  /* ---------------- studios ---------------- */

  const createAllowed = perMinute(30);
  app.post<{ Body: { name?: string; matchKey?: string | null } }>('/api/studios', async (req, reply) => {
    if (!createAllowed(req.ip)) return reply.code(429).send({ error: 'Too many new studios. Wait a minute and try again.' });
    const name = (req.body?.name ?? '').trim().slice(0, 80) || 'Cricket Live Show';
    const hostToken = newToken();
    const guestToken = newToken();
    const programToken = newToken();
    const id = newId();
    const hostTokenHash = hashToken(hostToken);
    await repo.createStudio({
      id,
      name,
      matchKey: req.body?.matchKey ?? null,
      hostTokenHash,
      guestTokenHash: hashToken(guestToken),
      programTokenHash: hashToken(programToken),
      guestTokenEnc: encrypt(guestToken),
      settings: '{}',
      createdAt: Date.now(),
    });
    const res: StudioCreateResponse = { id, name, hostToken, guestToken: `${id}.${guestToken}`, programToken, scorerToken: `${id}.${scorerToken(id, hostTokenHash)}` };
    return res;
  });

  app.get<{ Params: { id: string } }>('/api/studios/:id', async (req, reply) => {
    const s = await repo.getStudio(req.params.id);
    if (!s) return reply.code(404).send({ error: 'Not found' });
    return { id: s.id, name: s.name, matchKey: s.matchKey };
  });

  app.get<{ Params: { id: string } }>('/api/studios/:id/invite', async (req) => {
    const s = await hostGuard(req);
    return { guestToken: `${s.id}.${decrypt(s.guestTokenEnc)}`, scorerToken: `${s.id}.${scorerToken(s.id, s.hostTokenHash)}` };
  });

  /* ---------------- destinations ---------------- */

  app.get<{ Params: { id: string } }>('/api/studios/:id/destinations', async (req) => {
    await hostGuard(req);
    return { destinations: (await repo.listDestinations(req.params.id)).map(toPublic) };
  });

  app.post<{ Params: { id: string }; Body: { platform: Platform; name?: string; url?: string; key: string; enabled?: boolean } }>(
    '/api/studios/:id/destinations',
    async (req, reply) => {
      await hostGuard(req);
      const b = req.body ?? ({} as any);
      if (!PLATFORMS.includes(b.platform)) return reply.code(400).send({ error: 'Unknown platform' });
      const url = (b.url || PLATFORM_PRESETS[b.platform].url).trim();
      if (!/^rtmps?:\/\//i.test(url)) return reply.code(400).send({ error: 'URL must start with rtmp:// or rtmps://' });
      if (!b.key?.trim() && b.platform !== 'custom') return reply.code(400).send({ error: 'Stream key is required' });
      const d: DestinationRecord = {
        id: newId(),
        studioId: req.params.id,
        platform: b.platform,
        name: (b.name || PLATFORM_PRESETS[b.platform].label).slice(0, 60),
        url,
        keyEnc: encrypt((b.key ?? '').trim()),
        enabled: b.enabled !== false,
        createdAt: Date.now(),
      };
      await repo.addDestination(d);
      return { destination: toPublic(d) };
    },
  );

  app.patch<{ Params: { id: string; did: string }; Body: { name?: string; url?: string; key?: string; enabled?: boolean } }>(
    '/api/studios/:id/destinations/:did',
    async (req, reply) => {
      await hostGuard(req);
      const b = req.body ?? {};
      if (b.url && !/^rtmps?:\/\//i.test(b.url)) return reply.code(400).send({ error: 'URL must start with rtmp:// or rtmps://' });
      await repo.updateDestination(req.params.did, req.params.id, {
        ...(b.name !== undefined ? { name: b.name.slice(0, 60) } : {}),
        ...(b.url !== undefined ? { url: b.url.trim() } : {}),
        ...(b.key ? { keyEnc: encrypt(b.key.trim()) } : {}),
        ...(b.enabled !== undefined ? { enabled: !!b.enabled } : {}),
      });
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string; did: string } }>('/api/studios/:id/destinations/:did', async (req) => {
    await hostGuard(req);
    await repo.deleteDestination(req.params.did, req.params.id);
    return { ok: true };
  });

  /* ---------------- speech-to-text settings (live captions) ---------------- */

  // Keys are write-only: saved encrypted on the server, the browser only learns whether one is set.
  app.put<{ Params: { id: string }; Body: { provider?: SttProvider; language?: string; geminiModel?: string; keys?: Partial<Record<CloudStt, string | null>> } }>(
    '/api/studios/:id/stt',
    async (req, reply) => {
      await hostGuard(req);
      const room = await studios.load(req.params.id);
      if (!room) return reply.code(404).send({ error: 'Studio not found' });
      return { stt: room.setStt(req.body ?? {}) };
    },
  );

  app.post<{ Params: { id: string }; Body: { provider: CloudStt; key?: string } }>('/api/studios/:id/stt/test', async (req, reply) => {
    await hostGuard(req);
    const room = await studios.load(req.params.id);
    if (!room) return reply.code(404).send({ error: 'Studio not found' });
    if (!CLOUD_STT.includes(req.body?.provider)) return reply.code(400).send({ error: 'Unknown provider' });
    return room.testStt(req.body.provider, req.body.key);
  });

  /* ---------------- music uploads ---------------- */

  app.post<{ Params: { id: string } }>('/api/studios/:id/music', async (req, reply) => {
    await hostGuard(req);
    const file = await req.file();
    if (!file) return reply.code(400).send({ error: 'No file' });
    const ext = extname(file.filename).toLowerCase();
    if (!AUDIO_EXT.has(ext)) return reply.code(400).send({ error: 'Audio files only (mp3, wav, ogg, m4a, aac, flac)' });
    const name = `${req.params.id}-${newId()}${ext}`;
    const path = resolve(config.dataDir, 'uploads', name);
    try {
      await pipeline(file.file, createWriteStream(path));
    } catch (e) {
      await unlink(path).catch(() => undefined); // upload aborted: don't leave the partial file behind
      throw e;
    }
    if (file.file.truncated) await unlink(path).catch(() => undefined);
    if (file.file.truncated) return reply.code(413).send({ error: 'File too large (max 40 MB)' });
    return { url: `/uploads/${name}`, title: file.filename.replace(/\.[^.]+$/, '') };
  });

  /* ---------------- highlight clips (anyone with the file's link can watch it) ---------------- */

  app.get<{ Params: { studio: string; file: string }; Querystring: { download?: string } }>('/clips/:studio/:file', async (req, reply) => {
    const { studio, file } = req.params;
    if (!/^\w+$/.test(studio) || !/^[\w-]+\.mp4$/.test(file)) return reply.code(404).send({ error: 'Not found' });
    const dir = resolve(config.dataDir, 'clips', studio);
    if (!existsSync(resolve(dir, file))) return reply.code(404).send({ error: 'This clip was deleted' });
    if (req.query.download) reply.header('content-disposition', `attachment; filename="highlight-${file.slice(0, 6)}${file.endsWith('-v.mp4') ? '-vertical' : ''}.mp4"`);
    return reply.sendFile(file, dir);
  });

  app.get<{ Params: { file: string } }>('/uploads/:file', async (req, reply) => {
    const f = req.params.file;
    if (!/^[\w.-]+$/.test(f)) return reply.code(400).send();
    const p = resolve(config.dataDir, 'uploads', f);
    if (!existsSync(p)) return reply.code(404).send();
    return reply.sendFile(f, resolve(config.dataDir, 'uploads'));
  });
}
