//! Pub/sub, distributed locks and small shared snapshots.
//!
//! Without Redis every call is a local no-op that succeeds, so a single server needs nothing extra.
//! With Redis, many servers share one ESPN poller per match and one encoder per studio. A Redis
//! outage never takes a server down: commands fail fast and the callers keep serving on their own.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use redis::{Client, Cmd, FromRedisValue, cmd};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

type Handler = Arc<dyn Fn(&str) + Send + Sync>;

/// Take a free lock or renew our own; anyone else's lock is left alone. Atomic, unlike GET then PEXPIRE.
const LOCK: &str = "local o = redis.call('get', KEYS[1])
if not o then redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]) return ARGV[1] end
if o == ARGV[1] then redis.call('pexpire', KEYS[1], ARGV[2]) end
return o";
/// Compare-and-delete, so we never drop a lock another node has since taken.
const RELEASE: &str = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

static NODE: LazyLock<String> = LazyLock::new(|| format!("{}-{}", std::process::id(), crate::crypto::new_id()));

/// Identifies this process in locks and messages.
pub fn node_id() -> &'static str {
    &NODE
}

/// Fail fast: a stalled Redis must not stall a live show.
pub fn connect(url: &str) -> anyhow::Result<ConnectionManager> {
    let config = ConnectionManagerConfig::new()
        .set_number_of_retries(2)
        .set_min_delay(Duration::from_millis(100))
        .set_max_delay(Duration::from_secs(2))
        .set_connection_timeout(Some(Duration::from_secs(3)))
        .set_response_timeout(Some(Duration::from_secs(3)));
    Ok(ConnectionManager::new_lazy_with_config(Client::open(url)?, config)?)
}

#[derive(Default)]
struct Subs {
    next: u64,
    channels: HashMap<String, HashMap<u64, Handler>>,
}

/// After a failure, skip Redis for this long instead of making every caller wait on it.
const COOL_OFF: u64 = 3000;
static START: LazyLock<Instant> = LazyLock::new(Instant::now);

fn uptime_ms() -> u64 {
    START.elapsed().as_millis() as u64
}

struct Shared {
    con: ConnectionManager,
    down_until: AtomicU64,
    subs: Mutex<Subs>,
    wake: UnboundedSender<()>,
}

impl Shared {
    async fn run<T: FromRedisValue>(&self, c: &Cmd) -> anyhow::Result<T> {
        anyhow::ensure!(uptime_ms() >= self.down_until.load(Ordering::Relaxed), "Redis is unavailable");
        let mut con = self.con.clone();
        let query = async {
            match c.query_async(&mut con).await {
                // The connection died while idle, e.g. Redis restarted: the manager reconnects, so ask
                // again. Every command here is safe to repeat.
                Err(e) if e.is_io_error() || e.is_connection_dropped() => c.query_async(&mut con).await,
                r => r,
            }
        };
        match tokio::time::timeout(Duration::from_secs(3), query).await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) if e.is_io_error() || e.is_timeout() || e.is_connection_dropped() => {
                self.trip();
                Err(e.into())
            }
            Ok(Err(e)) => Err(e.into()),
            Err(_) => {
                self.trip();
                anyhow::bail!("Redis did not answer in time")
            }
        }
    }

    fn trip(&self) {
        self.down_until.store(uptime_ms() + COOL_OFF, Ordering::Relaxed);
    }

    fn subs(&self) -> MutexGuard<'_, Subs> {
        self.subs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn dispatch(&self, channel: &str, payload: &str) {
        let handlers: Vec<Handler> = self.subs().channels.get(channel).map(|m| m.values().cloned().collect()).unwrap_or_default();
        for h in handlers {
            h(payload);
        }
    }
}

/// Drops the subscription (and the Redis channel with its last listener).
pub struct BusSub {
    shared: Arc<Shared>,
    channel: String,
    id: u64,
}

impl Drop for BusSub {
    fn drop(&mut self) {
        let mut s = self.shared.subs();
        if let Some(m) = s.channels.get_mut(&self.channel) {
            m.remove(&self.id);
            if m.is_empty() {
                s.channels.remove(&self.channel);
            }
        }
        drop(s);
        let _ = self.shared.wake.send(());
    }
}

#[derive(Clone)]
pub struct Bus(Option<Arc<Shared>>);

impl Bus {
    pub fn new(redis_url: &str) -> anyhow::Result<Self> {
        if redis_url.is_empty() {
            return Ok(Self(None));
        }
        let (wake, rx) = unbounded_channel();
        let shared = Arc::new(Shared {
            con: connect(redis_url)?,
            down_until: AtomicU64::new(0),
            subs: Mutex::default(),
            wake,
        });
        tokio::spawn(listen(Client::open(redis_url)?, shared.clone(), rx));
        Ok(Self(Some(shared)))
    }

    pub fn shared(&self) -> bool {
        self.0.is_some()
    }

    /// True when there is no Redis, or it answers.
    pub async fn healthy(&self) -> bool {
        let Some(s) = &self.0 else { return true };
        s.run::<String>(&cmd("PING")).await.is_ok()
    }

    pub fn subscribe(&self, channel: &str, handler: impl Fn(&str) + Send + Sync + 'static) -> Option<BusSub> {
        let shared = self.0.clone()?;
        let id = {
            let mut s = shared.subs();
            s.next += 1;
            let id = s.next;
            s.channels.entry(channel.to_string()).or_default().insert(id, Arc::new(handler));
            id
        };
        let _ = shared.wake.send(());
        Some(BusSub {
            shared,
            channel: channel.to_string(),
            id,
        })
    }

    pub async fn publish(&self, channel: &str, payload: &str) -> anyhow::Result<()> {
        if let Some(s) = &self.0 {
            s.run::<()>(cmd("PUBLISH").arg(channel).arg(payload)).await?;
        }
        Ok(())
    }

    /// Take or renew `key` for `owner`; returns whoever holds it now.
    pub async fn claim(&self, key: &str, owner: &str, ttl: Duration) -> anyhow::Result<String> {
        let Some(s) = &self.0 else { return Ok(owner.to_string()) };
        s.run(cmd("EVAL").arg(LOCK).arg(1).arg(key).arg(owner).arg(ttl.as_millis() as u64)).await
    }

    pub async fn try_lock(&self, key: &str, ttl: Duration) -> anyhow::Result<bool> {
        Ok(self.claim(key, node_id(), ttl).await? == node_id())
    }

    pub async fn release_as(&self, key: &str, owner: &str) {
        if let Some(s) = &self.0
            && let Err(e) = s.run::<()>(cmd("EVAL").arg(RELEASE).arg(1).arg(key).arg(owner)).await
        {
            tracing::debug!("[bus] releasing {key} failed (it will expire): {e}");
        }
    }

    pub async fn release(&self, key: &str) {
        self.release_as(key, node_id()).await;
    }

    pub async fn put(&self, key: &str, value: &str, ttl: Duration) -> anyhow::Result<()> {
        if let Some(s) = &self.0 {
            s.run::<()>(cmd("SET").arg(key).arg(value).arg("PX").arg(ttl.as_millis() as u64)).await?;
        }
        Ok(())
    }

    pub async fn get(&self, key: &str) -> anyhow::Result<Option<String>> {
        let Some(s) = &self.0 else { return Ok(None) };
        s.run(cmd("GET").arg(key)).await
    }
}

/// Keeps one pub/sub connection alive, reconnecting with backoff and restoring every subscription.
async fn listen(client: Client, shared: Arc<Shared>, mut wake: UnboundedReceiver<()>) {
    let mut backoff = 250u64;
    loop {
        match session(&client, &shared, &mut wake, &mut backoff).await {
            Ok(()) => return,
            Err(e) => tracing::warn!("[bus] subscriber connection lost, retrying: {e}"),
        }
        tokio::time::sleep(Duration::from_millis(backoff)).await;
        backoff = (backoff * 2).min(10_000);
    }
}

async fn session(client: &Client, shared: &Shared, wake: &mut UnboundedReceiver<()>, backoff: &mut u64) -> anyhow::Result<()> {
    const LIMIT: Duration = Duration::from_secs(5);
    let (mut sink, mut stream) = tokio::time::timeout(LIMIT, client.get_async_pubsub()).await??.split();
    *backoff = 250;
    let mut active: HashSet<String> = HashSet::new();
    let mut ping = tokio::time::interval(Duration::from_secs(15));
    loop {
        // converge on the wanted set; also restores everything after a reconnect
        let wanted: HashSet<String> = shared.subs().channels.keys().cloned().collect();
        for c in wanted.difference(&active) {
            tokio::time::timeout(LIMIT, sink.subscribe(c)).await??;
        }
        for c in active.difference(&wanted) {
            tokio::time::timeout(LIMIT, sink.unsubscribe(c)).await??;
        }
        active = wanted;
        loop {
            tokio::select! {
                w = wake.recv() => {
                    if w.is_none() {
                        return Ok(());
                    }
                    break;
                }
                m = stream.next() => {
                    let m = m.ok_or_else(|| anyhow::anyhow!("connection closed"))?;
                    if let Ok(payload) = m.get_payload::<String>() {
                        shared.dispatch(m.get_channel_name(), &payload);
                    }
                }
                // a half-open connection looks idle forever: ping it
                _ = ping.tick() => {
                    tokio::time::timeout(LIMIT, sink.ping::<redis::Value>()).await??;
                }
            }
        }
    }
}
