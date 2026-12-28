//! CricStudio server: live cricket broadcast studio backend, in Rust.

mod accounts;
mod alerts;
mod audience;
mod automation;
mod bus;
mod catalog;
mod clips;
mod cluster;
mod commentator;
mod config;
mod crypto;
mod espn;
mod http;
mod hub;
mod livekit;
mod net;
mod pipeline;
mod producer;
mod room;
mod scoring;
mod socket;
mod speech;
mod sponsors;
mod state;
mod store;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::serve::ListenerExt;
use serde_json::Value;
use socketioxide::SocketIo;
use socketioxide::extract::SocketRef;
use tracing_subscriber::EnvFilter;

use crate::cluster::{Cluster, Owner};
use crate::config::Config;
use crate::room::{Outbox, Services, Studios};

async fn resume_live(studios: &Studios, seen: &tokio::sync::Mutex<HashMap<String, String>>) {
    if studios.svc.cfg.streaming_disabled && studios.svc.livekit.is_none() {
        return;
    }
    let ids = studios.svc.repo.list_live_studios().await.unwrap_or_default();
    for id in ids {
        if studios.svc.cluster.draining() {
            return;
        }
        let eligible = match studios.get(&id) {
            Some(room) => {
                let g = room.lock();
                !g.is_live() && g.state.want_live && g.state.ap_bool("cloud")
            }
            // checked before loading: a loaded room polls and commentates
            None => {
                let rec = studios.svc.repo.get_studio(&id).await.ok().flatten();
                let saved: Option<Value> = rec.and_then(|r| serde_json::from_str(&r.settings).ok());
                saved.is_some_and(|s| s["autopilot"]["cloud"] == true)
            }
        };
        // without cloud mode a human producer must come back and press Go live
        if !eligible && studios.svc.livekit.is_none() {
            continue;
        }
        // another server has this studio, and resumes it
        if matches!(studios.svc.cluster.claim(&id).await, Owner::Other(_)) {
            continue;
        }
        let Ok(Some(room)) = studios.load(&id).await else { continue };
        if studios.svc.livekit.is_some() {
            continue; // the room looks up its LiveKit egress as it loads
        }
        let msg = match room.start_live("cloud").await {
            Ok(()) => "live (cloud producer)".to_string(),
            Err(e) => e,
        };
        studios.maybe_unload(&id).await; // only does something if it could not go live
        let mut log = seen.lock().await;
        if log.get(&id) != Some(&msg) {
            tracing::info!("[resume] studio {id} → {msg}");
        }
        log.insert(id, msg);
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = term => {}
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cfg = Arc::new(Config::load()?);
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_env("LOG_LEVEL").unwrap_or_else(|_| EnvFilter::new("info")))
        .init();
    // reqwest, Redis, Postgres and Edge TTS all use rustls with this provider
    #[expect(deprecated, reason = "ring builds everywhere without extra tools; we need no post-quantum key exchange")]
    let _ = rustls::crypto::ring::default_provider().install_default();
    if !cfg.redis_url.is_empty() && cfg.stream_key_secret.is_empty() {
        tracing::warn!("STREAM_KEY_SECRET is not set: servers sharing this Redis need the same one, or they cannot read each other's stream keys");
    }

    let repo = Arc::new(store::Repo::open(&cfg).await.context("opening the database")?);
    let crypto = crypto::Crypto::new(&cfg.stream_key_secret, &cfg.data_dir)?;
    let bus = bus::Bus::new(&cfg.redis_url).context("REDIS_URL")?;
    let cluster = Cluster::new(&cfg, bus.clone(), &crypto.cluster_token)?;
    let hub = hub::MatchHub::new(cfg.clone(), bus.clone())?;
    let http = reqwest::Client::builder().user_agent("CricStudio/1.0").build()?;

    let (layer, io) = SocketIo::builder()
        .max_payload(16 * 1024 * 1024)
        .max_buffer_size(4096)
        .ws_max_message_size(16 * 1024 * 1024)
        .ws_max_frame_size(16 * 1024 * 1024)
        .ping_timeout(Duration::from_secs(30))
        .build_layer();

    let svc = Arc::new(Services {
        tts: speech::TtsService::new(cfg.tts_voice.clone()),
        livekit: livekit::LiveKit::new(&cfg, http.clone()),
        out: Outbox::start(&io),
        cfg: cfg.clone(),
        io: io.clone(),
        bus,
        cluster,
        hub,
        repo,
        crypto,
        http,
    });
    let studios = Studios::new(svc.clone());
    {
        let studios = studios.clone();
        io.ns("/", move |s: SocketRef| {
            let studios = studios.clone();
            async move { socket::on_connect(s, studios) }
        });
    }

    let app = http::router(svc.clone(), studios.clone())
        .layer(layer)
        .layer(axum::middleware::from_fn_with_state(studios.clone(), cluster::route));
    let addr = tokio::net::lookup_host((cfg.host.as_str(), cfg.port))
        .await
        .context("bad HOST/PORT")?
        .next()
        .context("bad HOST/PORT")?;
    let listener = tokio::net::TcpListener::bind(addr).await.with_context(|| format!("binding {addr}"))?;
    tracing::info!(
        "CricStudio server on :{} · media={} · bus={} · db={}",
        cfg.port,
        if svc.livekit.is_some() { "livekit" } else { "mesh" },
        if svc.bus.shared() { "redis" } else { "memory" },
        svc.repo.kind()
    );
    if svc.bus.shared() {
        tracing::info!("[cluster] other servers reach this one at {} (set NODE_URL to change)", svc.cluster.url());
        let studios = studios.clone();
        tokio::spawn(cluster::run(studios));
    }

    // 24/7: resume every studio that should be live, at boot and then every 30 s
    {
        let studios = studios.clone();
        tokio::spawn(async move {
            let seen = tokio::sync::Mutex::new(HashMap::new());
            tokio::time::sleep(Duration::from_secs(3)).await;
            loop {
                resume_live(&studios, &seen).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
    }

    {
        let studios = studios.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(60));
            loop {
                t.tick().await;
                studios.sweep().await;
            }
        });
        let cfg = cfg.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_hours(6));
            loop {
                t.tick().await;
                clips::sweep(&cfg).await;
            }
        });
    }

    // live video and score updates are latency-sensitive: never batch small packets
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>());
    tokio::select! {
        r = async { server.await } => r?,
        () = shutdown_signal() => {}
    }
    // End streams and save first, free our studios for other servers, then drop the clients, which
    // reconnect elsewhere. `wantLive` is kept, so the next server resumes. Docker kills after 10 s.
    let drain = async {
        svc.cluster.start_drain();
        studios.suspend_all().await;
        svc.cluster.release_all().await;
        io.close().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
    };
    if tokio::time::timeout(Duration::from_secs(8), drain).await.is_err() {
        tracing::warn!("shutdown took too long, exiting anyway");
    }
    Ok(())
}
