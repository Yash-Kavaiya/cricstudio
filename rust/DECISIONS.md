# CricStudio Rust port: decisions

These were made without an interview because the goal asked for no pauses. Each is open to review.

## ADR-001: Port the server, keep the browser app
Status: accepted (2026-11-24)
Context: rust-anything's analysis marks the React UI as code to keep. Cameras, WebRTC, MediaRecorder, canvas and WebGL are browser APIs.
Decision: Everything in `apps/server`, `packages/cricket-engine` and the server's use of `packages/shared` is Rust. `apps/web` stays TypeScript, unchanged apart from ADR-007, and the Rust binary serves its build.
Consequences: Node is needed to build the UI, but not to run the server.

## ADR-002: Stack
Status: accepted (2026-11-24)
Decision: axum and tokio for HTTP, socketioxide for Socket.IO, rusqlite for storage, tokio-tungstenite for Edge TTS, FFmpeg as a child process.
Consequences: The browser's `socket.io-client` works without changes.

## ADR-003: Equivalence bar
Status: accepted (2026-11-24)
Decision: Engine output must match the original byte for byte, except event key order, which varies by event type in the original and is compared sorted. Server behaviour must match in a scripted HTTP and Socket.IO session against both servers.
Consequences: See "Known differences".

## ADR-004: Compatibility
Status: accepted (2026-11-24)
Decision: Keep the environment variables, routes, status codes, socket events, SQLite schema and stream-key encryption.
Consequences: An existing `data/` directory should open as-is. Decryption of Node-written ciphertext is covered by a test.

## ADR-005: Single-instance deployments only
Status: superseded by ADR-007 (2026-12-22)
Context: Redis, Postgres and LiveKit are optional and could not be exercised here.
Decision: Not ported. The server exits with a clear message if `REDIS_URL`, `KV_URL`, `DATABASE_URL` or `MEDIA_MODE=livekit` is set, rather than ignoring them.
Consequences: Multi-instance and LiveKit deployments stay on the Node server.

## ADR-006: Cloud producer launches Chrome directly
Status: accepted (2026-11-24)
Decision: Replace Puppeteer with a supervised `chrome --headless=new <url>`. The watchdog uses the page's socket heartbeats.
Consequences: The producer page's console errors no longer reach the stream log.

## ADR-007: One server owns each studio
Status: accepted (2026-12-22)
Context: The Node server keeps a separate copy of a studio on every instance, so a host and a guest on different instances do not see the same room.
Decision: A Redis lease names the server that runs a studio. Other servers forward its sockets and studio requests there. Redis, Postgres and LiveKit are supported with the same settings, tables and keys as Node. The Socket.IO Redis adapter is not needed.
The browser client changed in two small ways: it sends the studio id when connecting, so servers can route it, and it reconnects when its studio moves.
If Redis is down, servers keep serving rather than stop shows. The cost is that a studio opened on two servers during the outage is split until Redis returns.
Consequences: Do not run Node and Rust servers against the same Redis: Node ignores ownership.

## ADR-008: Toolchain
Status: accepted (2026-12-22)
Decision: Rust 1.100.1, pinned in `rust-toolchain.toml`, with the 2024 edition. TLS uses rustls with ring, which builds without CMake or NASM.

## ADR-009: Local scoring, clips, replay, viewer chat, accounts, alerts and sponsor reports
Status: accepted (2026-12-23)
Decision: Ported with the same routes, events, messages, saved settings and tables as Node, so accounts, invitations, scoring links and matches made on one server work on the other.
Where one server owning each studio (ADR-007) matters: removing a team member is handled by the server running the studio, so its open room gets the new keys at once. Clips are served from local disk, or passed on by the owner.
Not ported: Node's restart after a crashed producer page. Here the missing heartbeats restart the producer.

## Known differences
- Events without a payload arrive with `null` instead of no argument. The browser's handlers ignore it.
- An HTML entity for a lone surrogate code point stays as literal text.
- Google's free translation endpoint (unofficial, no key) returned HTTP 429 to the Rust client in later test runs while still answering Node. Template commentary in non-English languages then falls back to English. The client was deliberately not disguised to avoid this.
- ESPN date parsing covers the ISO-8601 forms ESPN sends, not everything `Date.parse` accepts.

## Verifying
From the repo root:

```sh
npx tsx rust/golden/record.ts            # re-record the original engine (set DATA_DIR to a temp folder)
cargo test --manifest-path rust/Cargo.toml --workspace
cargo build --release --manifest-path rust/Cargo.toml
npx tsx rust/golden/record-manual.ts     # re-record the original scoring engine
bash rust/golden/run-e2e.sh release               # same session against Node and Rust, then compare
bash rust/golden/run-e2e.sh release e2e-features  # accounts, scoring, clips, replay, polls, alerts
node rust/golden/cluster.mjs rust/target/release/cricstudio "$TEST_DATABASE_URL"   # two servers, failover
node rust/golden/cluster.mjs rust/target/release/cricstudio redis   # the same without Postgres, on a stand-in Redis
# storage tests against real servers (they write test rows):
TEST_DATABASE_URL=postgres://... TEST_REDIS_URL=redis://... cargo test --manifest-path rust/Cargo.toml -- --ignored
```
