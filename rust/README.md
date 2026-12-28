# CricStudio in Rust

The CricStudio server as one native binary. The browser studio is the original app, unchanged.

## Run it

You need Rust, Node (to build the UI once) and FFmpeg on PATH. From the repo root:

```sh
npm ci
npm run build -w @cricstudio/web
cargo build --release --manifest-path rust/Cargo.toml
NODE_ENV=production ./rust/target/release/cricstudio
```

Open http://localhost:8787. Configuration is the same `.env` as the original (see `.env.example`).

## Run several servers

Set the same `REDIS_URL`, `DATABASE_URL` and `STREAM_KEY_SECRET` on each, and share `DATA_DIR/uploads` between them (a shared volume). Put any load balancer that supports WebSockets in front; no sticky sessions are needed.

```sh
docker compose --env-file .env -f deploy/docker-compose.rust.yml up -d --build --scale app=3
```

Each studio runs on one server at a time. The others pass its traffic along, so servers must be able to reach each other at `NODE_URL` (default: this machine's address and `PORT`).

Highlight clips stay on the server that made them. Other servers fetch them from whichever server runs the studio now, so share `DATA_DIR/clips` as well if clips must stay reachable after a studio moves.

| When this fails | What happens |
|---|---|
| A server crashes | Another one takes its studios over once the 15 s lease expires; browsers reconnect, and cloud streams resume |
| A server is stopped | It saves, frees its studios and drops its clients, so the takeover is quicker |
| Redis | Servers keep running what they have. A studio opened on two servers meanwhile is split until Redis returns |
| Postgres | Running studios carry on; unsaved settings are retried until they are stored |

- `/api/health`: the process is alive.
- `/api/ready`: it can take traffic (database reachable, not shutting down). Point load balancers here.
- `PG_POOL_MAX`: the most database connections per server.

LiveKit works as in the original: `MEDIA_MODE=livekit` with `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`.

## Layout

- `engine/`: cricket data, event detection, demo replay and other pure logic.
- `app/`: HTTP API, Socket.IO rooms, automation, commentary, stream pipeline, cloud producer.
- `golden/`: recorders, the side-by-side comparison against the Node server, and the two-server failover test.
