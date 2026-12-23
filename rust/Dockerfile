# The Rust server with the web app. Build from the repo root:
#   docker build -f rust/Dockerfile -t cricstudio-rust .
FROM node:24-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN npm ci --no-audit --no-fund && npm run build -w @cricstudio/web

FROM rust:1.100.1-bookworm AS server
WORKDIR /src
COPY rust ./rust
RUN cargo build --release --locked --manifest-path rust/Cargo.toml -p cricstudio

FROM debian:bookworm-slim
# ffmpeg for encoding/relays · chromium + fonts for the 24/7 cloud producer · tini reaps their processes
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg chromium fonts-noto-color-emoji fonts-roboto ca-certificates curl tini
WORKDIR /app
ENV NODE_ENV=production PORT=8787 DATA_DIR=/data WEB_DIST=/app/web CHROME_PATH=/usr/bin/chromium
COPY --from=web /app/apps/web/dist ./web
COPY --from=server /src/rust/target/release/cricstudio /usr/local/bin/cricstudio
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=8s --start-period=20s CMD curl -fsS http://127.0.0.1:8787/api/ready || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["cricstudio"]
