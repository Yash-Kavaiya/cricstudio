import { existsSync } from 'node:fs';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { Server } from 'socket.io';
import { createRedisBus, InMemoryBus, type Bus } from './bus';
import { config } from './config';
import { MatchHub } from './espn/hub';
import { registerAccounts } from './features/accounts';
import { sweepClips } from './features/clips';
import { registerHttp } from './http';
import { registerSocket } from './socket';
import { TtsService } from './commentary/tts';
import { createRepo } from './store/repo';
import { StudioManager } from './studio/manager';
import { LiveKitService } from './stream/livekit';

async function main() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 1_000_000, trustProxy: config.trustProxy || false });
  let draining = false;
  await app.register(cors, { origin: true });
  await app.register(multipart, { limits: { fileSize: 40 * 1024 * 1024, files: 1 } });

  const hasWeb = existsSync(config.webDist);
  await app.register(fastifyStatic, {
    root: hasWeb ? config.webDist : config.dataDir,
    prefix: '/',
    wildcard: false,
    decorateReply: true,
    serve: hasWeb,
    // the web build ships .br/.gz next to each file, so compression costs no CPU at request time
    preCompressed: hasWeb,
    // names under /assets contain a content hash; everything else is revalidated.
    // cacheControl is off because the plugin would overwrite what setHeaders sets.
    cacheControl: false,
    setHeaders: (res, path) => {
      const hashed = /[\\/]dist[\\/]assets[\\/]/.test(path);
      res.setHeader('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=0');
    },
  });

  const bus: Bus = config.redisUrl ? await createRedisBus(config.redisUrl) : new InMemoryBus();
  const repo = await createRepo();
  const hub = new MatchHub(bus);
  const livekit = new LiveKitService();

  const io = new Server(app.server, {
    cors: { origin: true },
    maxHttpBufferSize: 16 * 1024 * 1024, // media chunks from the compositor
    pingTimeout: 30_000,
  });
  if (config.redisUrl) {
    const [{ createAdapter }, { default: Redis }] = await Promise.all([import('@socket.io/redis-adapter'), import('ioredis')]);
    const pub = new Redis(config.redisUrl);
    const sub = pub.duplicate();
    for (const c of [pub, sub]) c.on('error', (e) => app.log.warn(`[redis adapter] ${e.message}`));
    io.adapter(createAdapter(pub, sub));
  }

  const studios = new StudioManager(io, hub, repo, bus);
  registerHttp(app, hub, repo, studios, new TtsService(), () => draining);
  registerAccounts(app, repo, studios);
  registerSocket(io, studios, hub, livekit);

  // SPA fallback for client-side routes in production builds
  app.setNotFoundHandler((req, reply) => {
    // a missing /assets chunk (old tab after a deploy) must be a 404, not the HTML page
    if (hasWeb && req.method === 'GET' && !req.url.startsWith('/assets/') && !req.url.startsWith('/api') && !req.url.startsWith('/socket.io')) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`CricStudio server on :${config.port} · media=${config.mediaMode} · bus=${config.redisUrl ? 'redis' : 'memory'} · db=${config.databaseUrl ? 'postgres' : config.redisUrl ? 'redis' : 'sqlite'}`);

  // 24/7: resume every studio that should be live (deploys, crashes, reboots, instance scale-down).
  // Runs at boot and then every 30 s; the Redis live lease makes sure exactly one instance wins,
  // so when the streaming instance dies another one takes over once its lease expires.
  const resumed = new Map<string, string>();
  let resuming = false;
  const resumeLive = async () => {
    // a cold Chrome start takes longer than the interval; this host may also not be allowed to stream
    if (resuming || draining || config.streamingDisabled) return;
    resuming = true;
    try {
      for (const id of await repo.listLiveStudios()) {
        if (draining) return;
        const res = await studios.resumeCloud(id).catch((e) => ({ ok: false, error: (e as Error).message }));
        if (!res) continue;
        const msg = res.ok ? 'live (cloud producer)' : (res.error ?? 'failed');
        if (resumed.get(id) !== msg) app.log.info(`[resume] studio ${id} → ${msg}`); // log changes only
        resumed.set(id, msg);
      }
    } catch (e) {
      app.log.warn(`[resume] ${(e as Error).message}`);
    } finally {
      resuming = false;
    }
  };
  void sweepClips();
  setInterval(() => void sweepClips(), 6 * 3600_000).unref();
  setTimeout(() => void resumeLive(), 3000);
  setInterval(() => void resumeLive(), 30_000).unref();

  const shutdown = async (code = 0) => {
    if (draining) return;
    draining = true; // /api/ready now answers 503
    // Docker sends SIGKILL after 10 s; leave on our own terms before that
    setTimeout(() => process.exit(code || 1), 8000).unref();
    try {
      // release live studios first so another instance can resume them within seconds
      await studios.suspendAll();
      await io.close();
      await app.close();
      await repo.close();
      await bus.close();
    } catch (e) {
      app.log.error(e);
    }
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // A forgotten catch (an API timeout, a database blip) must not end everyone's broadcast.
  process.on('unhandledRejection', (e) => app.log.error({ err: e }, 'unhandled rejection'));
  // After an uncaught exception the state can't be trusted: save, release the live leases and exit
  // so the supervisor restarts us and the shows resume.
  process.on('uncaughtException', (e) => {
    app.log.fatal({ err: e }, 'uncaught exception, restarting');
    void shutdown(1);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
