import { createReadStream, readFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const target = process.env.API_URL ?? 'http://localhost:8787';

/** Self-host the MediaPipe wasm runtime (background blur) at /mediapipe/* — no CDN at runtime. */
function mediapipeWasm(): Plugin {
  const dir = join(dirname(createRequire(import.meta.url).resolve('@mediapipe/tasks-vision')), 'wasm');
  const files = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm', 'vision_wasm_nosimd_internal.js', 'vision_wasm_nosimd_internal.wasm'];
  return {
    name: 'mediapipe-wasm',
    configureServer(server) {
      server.middlewares.use('/mediapipe', (req, res, next) => {
        const f = files.find((n) => req.url === `/${n}`);
        if (!f) return next();
        res.setHeader('Content-Type', f.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
        createReadStream(join(dir, f)).pipe(res);
      });
    },
    generateBundle() {
      for (const f of files) this.emitFile({ type: 'asset', fileName: `mediapipe/${f}`, source: readFileSync(join(dir, f)) });
    },
  };
}

/** Write .br and .gz next to every compressible file; the server picks one per request at no CPU cost. */
function precompress(): Plugin {
  let out = 'dist';
  return {
    name: 'precompress',
    apply: 'build',
    configResolved(c) {
      out = resolve(c.root, c.build.outDir);
    },
    async closeBundle() {
      const files = (await readdir(out, { recursive: true })).filter((f) => /\.(js|css|html|svg|wasm|ttf|tflite|json)$/.test(f));
      await Promise.all(
        files.map(async (f) => {
          const path = join(out, f);
          const raw = await readFile(path);
          if (raw.length < 1024) return;
          // top quality takes ~20 s on the 11 MB wasm files for a few percent
          const quality = raw.length > 2_000_000 ? 9 : 11;
          const [br, gz] = await Promise.all([
            promisify(brotliCompress)(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
            promisify(gzip)(raw, { level: 9 }),
          ]);
          await Promise.all([writeFile(`${path}.br`, br), writeFile(`${path}.gz`, gz)]);
        }),
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), mediapipeWasm(), precompress()],
  server: {
    port: Number(process.env.WEB_PORT ?? 5180),
    strictPort: true,
    host: true,
    proxy: {
      '/api': target,
      '/uploads': target,
      '/socket.io': { target, ws: true },
    },
  },
  build: { outDir: 'dist', sourcemap: true, chunkSizeWarningLimit: 1500 },
});
