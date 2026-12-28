//! Running many servers as one.
//!
//! A studio lives in the memory of exactly one server, its owner, recorded in Redis with a short
//! lease. A request for a studio may land on any server: if another one owns the studio, the request
//! (including its WebSocket) is forwarded there. Any load balancer works, no sticky sessions needed.
//! When an owner dies its lease runs out, clients reconnect, and the next server takes the studio over.

use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, Uri, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::io::copy_bidirectional;

use crate::bus::Bus;
use crate::clips::clips_dir;
use crate::config::Config;
use crate::room::Studios;

const LEASE: Duration = Duration::from_secs(15);
const RENEW: Duration = Duration::from_secs(5);
/// Keep a claim this long for a client that is still on its way into the room.
const JOIN_GRACE: Duration = Duration::from_secs(40);
const FORWARDED: &str = "x-cricstudio-forwarded";

pub enum Owner {
    Me,
    Other(String),
}

struct Lease {
    claimed: Instant,
    renewed: Instant,
}

pub struct Cluster {
    bus: Bus,
    me: String,
    /// Proves a forwarded request came from another of our servers.
    secret: HeaderValue,
    owned: Mutex<HashMap<String, Lease>>,
    draining: AtomicBool,
    client: Client<HttpConnector, Body>,
}

/// The address other servers can reach us on: the local side of a route towards Redis.
fn detect_url(cfg: &Config) -> String {
    let target = cfg
        .redis_url
        .rsplit('@')
        .next()
        .map(|h| h.trim_start_matches("rediss://").trim_start_matches("redis://"))
        .and_then(|h| h.split(['/', '?']).next())
        .map(|h| if h.contains(':') { h.to_string() } else { format!("{h}:6379") });
    let ip = target.and_then(|t| {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.connect(t).ok()?; // UDP connect only picks a route; nothing is sent
        s.local_addr().ok()
    });
    format!("http://{}:{}", ip.map_or_else(|| "127.0.0.1".to_string(), |a| a.ip().to_string()), cfg.port)
}

/// The studio a request belongs to, for the requests that need its live room.
fn studio_of(uri: &Uri) -> Option<&str> {
    let path = uri.path();
    let id = if path.starts_with("/socket.io") {
        uri.query()?.split('&').find_map(|kv| kv.strip_prefix("studio="))?
    } else {
        let (id, rest) = path.strip_prefix("/api/studios/")?.split_once('/')?;
        // removing someone from the team replaces the keys of the live room
        if !rest.starts_with("stt") && !rest.starts_with("team/") {
            return None;
        }
        id
    };
    let ok = (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    ok.then_some(id)
}

/// A highlight clip is on the disk of the server that made it: usually the owner of its studio.
fn clip_of(uri: &Uri) -> Option<(&str, &str)> {
    let (studio, file) = uri.path().strip_prefix("/clips/")?.split_once('/')?;
    let plain = |s: &str| !s.is_empty() && s.len() <= 80 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && !s.contains("..");
    (plain(studio) && plain(file)).then_some((studio, file))
}

fn key(studio: &str) -> String {
    format!("cs:owner:{studio}")
}

fn unavailable() -> Response {
    let body = r#"{"error":"This studio is moving to another server. Retrying…"}"#;
    let headers = [(header::CONTENT_TYPE, "application/json; charset=utf-8"), (header::RETRY_AFTER, "3")];
    (StatusCode::SERVICE_UNAVAILABLE, headers, body).into_response()
}

impl Cluster {
    pub fn new(cfg: &Config, bus: Bus, secret: &str) -> anyhow::Result<Self> {
        let mut http = HttpConnector::new();
        http.set_connect_timeout(Some(Duration::from_secs(2)));
        http.set_nodelay(true);
        http.set_keepalive(Some(Duration::from_secs(20)));
        let me = if cfg.node_url.is_empty() { detect_url(cfg) } else { cfg.node_url.clone() };
        Ok(Self {
            bus,
            me,
            secret: HeaderValue::from_str(secret)?,
            owned: Mutex::default(),
            draining: AtomicBool::new(false),
            client: Client::builder(TokioExecutor::new()).build(http),
        })
    }

    pub fn url(&self) -> &str {
        &self.me
    }

    pub fn draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst)
    }

    fn owned(&self) -> MutexGuard<'_, HashMap<String, Lease>> {
        self.owned.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Find the owner, becoming it when the studio is free. With Redis down we serve it ourselves:
    /// a studio on air matters more than perfect placement.
    pub async fn claim(&self, studio: &str) -> Owner {
        if !self.bus.shared() {
            return Owner::Me;
        }
        if let Some(l) = self.owned().get_mut(studio)
            && l.renewed.elapsed() < LEASE
        {
            l.claimed = Instant::now();
            return Owner::Me;
        }
        match self.bus.claim(&key(studio), &self.me, LEASE).await {
            Ok(o) if o != self.me => {
                self.owned().remove(studio);
                return Owner::Other(o);
            }
            Ok(_) => {}
            Err(e) => tracing::warn!("[cluster] could not look up the owner of {studio}, serving it here: {e}"),
        }
        let now = Instant::now();
        self.owned().insert(studio.to_string(), Lease { claimed: now, renewed: now });
        Owner::Me
    }

    async fn renew(&self, studios: &Studios, id: &str, claimed: Instant) {
        if studios.get(id).is_none() && claimed.elapsed() > JOIN_GRACE {
            self.owned().remove(id);
            self.bus.release_as(&key(id), &self.me).await;
            return;
        }
        match self.bus.claim(&key(id), &self.me, LEASE).await {
            Ok(o) if o == self.me => {
                if let Some(l) = self.owned().get_mut(id) {
                    l.renewed = Instant::now();
                }
            }
            Ok(o) => {
                tracing::warn!("[cluster] studio {id} now belongs to {o}; handing over");
                self.owned().remove(id);
                studios.evict(id).await;
            }
            // Redis is down: keep serving what we have
            Err(e) => tracing::debug!("[cluster] renewing {id} failed: {e}"),
        }
    }

    /// Shutting down: take no more studios.
    pub fn start_drain(&self) {
        self.draining.store(true, Ordering::SeqCst);
    }

    /// Free our studios, so another server picks them up at once.
    pub async fn release_all(&self) {
        let mine: Vec<String> = self.owned().drain().map(|(k, _)| k).collect();
        futures_util::stream::iter(mine)
            .for_each_concurrent(32, |id| async move { self.bus.release_as(&key(&id), &self.me).await })
            .await;
    }

    async fn forward(&self, mut req: Request, owner: &str) -> Response {
        let path = req.uri().path_and_query().map_or("/", |p| p.as_str());
        let Ok(uri) = format!("{owner}{path}").parse::<Uri>() else {
            return unavailable();
        };
        let client_side = req.headers().contains_key(header::UPGRADE).then(|| hyper::upgrade::on(&mut req));
        *req.uri_mut() = uri;
        *req.version_mut() = axum::http::Version::HTTP_11;
        req.headers_mut().insert(FORWARDED, self.secret.clone());
        let mut res = match self.client.request(req).await {
            Ok(r) => r,
            Err(e) => {
                // most likely the owner just died: clients retry until its lease runs out
                tracing::warn!("[cluster] forwarding to {owner} failed: {e}");
                return unavailable();
            }
        };
        if let Some(client_side) = client_side.filter(|_| res.status() == StatusCode::SWITCHING_PROTOCOLS) {
            let owner_side = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                if let Ok((a, b)) = tokio::try_join!(client_side, owner_side) {
                    let _ = copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
                }
            });
        }
        res.map(Body::new)
    }
}

/// Renew the leases we hold; give up studios that are idle or that another server has taken.
pub async fn run(studios: Arc<Studios>) {
    let me = &studios.svc.cluster;
    let mut t = tokio::time::interval(RENEW);
    t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        t.tick().await;
        if me.draining() {
            return;
        }
        let mine: Vec<(String, Instant)> = me.owned().iter().map(|(k, l)| (k.clone(), l.claimed)).collect();
        futures_util::stream::iter(mine)
            .for_each_concurrent(32, |(id, claimed)| {
                let studios = &studios;
                async move { me.renew(studios, &id, claimed).await }
            })
            .await;
    }
}

/// Sends each studio request to the server that owns the studio.
pub async fn route(State(studios): State<Arc<Studios>>, req: Request, next: Next) -> Response {
    let cluster = &studios.svc.cluster;
    if !cluster.bus.shared() {
        return next.run(req).await;
    }
    let forwarded = req.headers().get(FORWARDED) == Some(&cluster.secret);
    if let Some((id, file)) = clip_of(req.uri()) {
        let here = clips_dir(&studios.svc.cfg).join(id).join(file).is_file();
        if !here
            && !forwarded
            && let Ok(Some(owner)) = cluster.bus.get(&key(id)).await
            && owner != cluster.me
        {
            return cluster.forward(req, &owner).await;
        }
        return next.run(req).await;
    }
    let Some(id) = studio_of(req.uri()).map(str::to_string) else {
        return next.run(req).await;
    };
    if cluster.draining() {
        return unavailable();
    }
    // unknown ids must not create leases
    if studios.get(&id).is_none() && matches!(studios.svc.repo.get_studio(&id).await, Ok(None)) {
        return next.run(req).await;
    }
    match cluster.claim(&id).await {
        Owner::Me => next.run(req).await,
        // ownership moved while the request was in flight: let the client retry instead of looping
        Owner::Other(_) if forwarded => unavailable(),
        Owner::Other(o) => cluster.forward(req, &o).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(u: &str) -> Option<String> {
        studio_of(&u.parse().unwrap()).map(str::to_string)
    }

    #[test]
    fn finds_the_studio_of_a_request() {
        assert_eq!(id("/socket.io/?EIO=4&studio=ab12&transport=websocket").as_deref(), Some("ab12"));
        assert_eq!(id("/api/studios/ab12/stt/test").as_deref(), Some("ab12"));
        assert_eq!(id("/api/studios/ab12/team/u1").as_deref(), Some("ab12"));
        assert_eq!(id("/api/studios/ab12/team"), None);
        assert_eq!(id("/api/studios/ab12/destinations"), None);
        assert_eq!(id("/socket.io/?EIO=4"), None);
        assert_eq!(id("/socket.io/?studio=../x"), None);
        assert_eq!(id("/socket.io/?studio="), None);
        assert_eq!(clip_of(&"/clips/ab12/x-v.mp4".parse().unwrap()), Some(("ab12", "x-v.mp4")));
        assert_eq!(clip_of(&"/clips/../x.mp4".parse().unwrap()), None);
    }
}
