//! Studio storage: SQLite by default, Postgres (`DATABASE_URL`) or Redis (`REDIS_URL`) for many servers.
//! Schemas and keys match the original, so existing data opens as-is.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::Context;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod, Runtime};
use redis::aio::ConnectionManager;
use redis::cmd;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio_postgres::types::{ToSql, Type};

use crate::config::Config;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioRecord {
    pub id: String,
    pub name: String,
    pub match_key: Option<String>,
    pub host_token_hash: String,
    pub guest_token_hash: String,
    pub program_token_hash: String,
    pub guest_token_enc: String,
    pub settings: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DestinationRecord {
    pub id: String,
    pub studio_id: String,
    pub platform: String,
    pub name: String,
    pub url: String,
    pub key_enc: String,
    pub enabled: bool,
    pub created_at: i64,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DestinationPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_enc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS studios (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  match_key TEXT,
  host_token_hash TEXT NOT NULL,
  guest_token_hash TEXT NOT NULL,
  program_token_hash TEXT NOT NULL,
  guest_token_enc TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS destinations (
  id TEXT PRIMARY KEY,
  studio_id TEXT NOT NULL REFERENCES studios(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS destinations_studio ON destinations(studio_id);
";

const LIVE_SQL: &str = "SELECT id FROM studios WHERE want_live = 1";
const LIVE_INDEX: &str = "CREATE INDEX IF NOT EXISTS studios_want_live ON studios(want_live) WHERE want_live = 1";
const BACKFILL_LIVE: &str = "UPDATE studios SET want_live = 1 WHERE settings LIKE '%\"wantLive\":true%'";

fn wants_live(settings: &str) -> i32 {
    i32::from(settings.contains("\"wantLive\":true"))
}

fn studio_from_row(r: &Row<'_>) -> rusqlite::Result<StudioRecord> {
    Ok(StudioRecord {
        id: r.get("id")?,
        name: r.get("name")?,
        match_key: r.get("match_key")?,
        host_token_hash: r.get("host_token_hash")?,
        guest_token_hash: r.get("guest_token_hash")?,
        program_token_hash: r.get("program_token_hash")?,
        guest_token_enc: r.get("guest_token_enc")?,
        settings: r.get::<_, Option<String>>("settings")?.unwrap_or_else(|| "{}".into()),
        created_at: r.get("created_at")?,
    })
}

fn dest_from_row(r: &Row<'_>) -> rusqlite::Result<DestinationRecord> {
    Ok(DestinationRecord {
        id: r.get("id")?,
        studio_id: r.get("studio_id")?,
        platform: r.get("platform")?,
        name: r.get("name")?,
        url: r.get("url")?,
        key_enc: r.get("key_enc")?,
        enabled: r.get::<_, i64>("enabled")? != 0,
        created_at: r.get("created_at")?,
    })
}

/// Which store to use, in the original's order of preference.
pub enum Repo {
    Sqlite(Sqlite),
    Postgres(Postgres),
    Redis(RedisStore),
}

/// Runs the same call on whichever backend is configured.
macro_rules! on {
    ($self:expr, $r:ident => $e:expr) => {
        match $self {
            Repo::Sqlite($r) => $e.await,
            Repo::Postgres($r) => $e.await,
            Repo::Redis($r) => $e.await,
        }
    };
}

impl Repo {
    pub async fn open(cfg: &Config) -> anyhow::Result<Self> {
        if !cfg.database_url.is_empty() {
            return Ok(Self::Postgres(Postgres::open(&cfg.database_url, cfg.pg_pool_max).await?));
        }
        if !cfg.redis_url.is_empty() {
            return Ok(Self::Redis(RedisStore {
                con: crate::bus::connect(&cfg.redis_url)?,
            }));
        }
        Ok(Self::Sqlite(Sqlite::open(&cfg.data_dir.join("cricstudio.db"))?))
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Sqlite(_) => "sqlite",
            Self::Postgres(_) => "postgres",
            Self::Redis(_) => "redis",
        }
    }

    pub async fn healthy(&self) -> bool {
        self.get_studio("-").await.is_ok()
    }

    pub async fn create_studio(&self, s: &StudioRecord) -> anyhow::Result<()> {
        on!(self, r => r.create_studio(s))
    }

    pub async fn get_studio(&self, id: &str) -> anyhow::Result<Option<StudioRecord>> {
        on!(self, r => r.get_studio(id))
    }

    /// Studios that asked to stay live (24/7 resume after restarts).
    pub async fn list_live_studios(&self) -> anyhow::Result<Vec<String>> {
        on!(self, r => r.list_live_studios())
    }

    pub async fn set_match_key(&self, id: &str, key: Option<&str>) -> anyhow::Result<()> {
        on!(self, r => r.set_match_key(id, key))
    }

    pub async fn save_settings(&self, id: &str, settings: &str, name: &str) -> anyhow::Result<()> {
        on!(self, r => r.save_settings(id, settings, name))
    }

    pub async fn list_destinations(&self, studio_id: &str) -> anyhow::Result<Vec<DestinationRecord>> {
        on!(self, r => r.list_destinations(studio_id))
    }

    pub async fn add_destination(&self, d: &DestinationRecord) -> anyhow::Result<()> {
        on!(self, r => r.add_destination(d))
    }

    pub async fn update_destination(&self, id: &str, studio_id: &str, p: DestinationPatch) -> anyhow::Result<()> {
        on!(self, r => r.update_destination(id, studio_id, p))
    }

    pub async fn delete_destination(&self, id: &str, studio_id: &str) -> anyhow::Result<()> {
        on!(self, r => r.delete_destination(id, studio_id))
    }
}

/* ---------------- SQLite ---------------- */

#[derive(Clone)]
pub struct Sqlite {
    db: Arc<Mutex<Connection>>,
}

impl Sqlite {
    pub fn open(file: &Path) -> anyhow::Result<Self> {
        let db = Connection::open(file)?;
        db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;")?;
        db.execute_batch(SCHEMA)?;
        let has_flag = {
            let mut st = db.prepare("PRAGMA table_info(studios)")?;
            let names = st.query_map([], |r| r.get::<_, String>("name"))?.collect::<Result<Vec<_>, _>>()?;
            names.iter().any(|n| n == "want_live")
        };
        if !has_flag {
            db.execute_batch("ALTER TABLE studios ADD COLUMN want_live INTEGER NOT NULL DEFAULT 0;")?;
            db.execute_batch(BACKFILL_LIVE)?;
        }
        db.execute_batch(LIVE_INDEX)?;
        Ok(Self { db: Arc::new(Mutex::new(db)) })
    }

    /// Disk work runs off the async threads, which also carry live video.
    async fn run<T: Send + 'static>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> anyhow::Result<T> {
        let db = self.db.clone();
        Ok(tokio::task::spawn_blocking(move || f(&db.lock().unwrap_or_else(PoisonError::into_inner))).await??)
    }

    async fn create_studio(&self, s: &StudioRecord) -> anyhow::Result<()> {
        let s = s.clone();
        self.run(move |db| {
            db.prepare_cached(
                "INSERT INTO studios (id,name,match_key,host_token_hash,guest_token_hash,program_token_hash,guest_token_enc,settings,created_at,want_live) VALUES (?,?,?,?,?,?,?,?,?,?)",
            )?
            .execute(params![s.id, s.name, s.match_key, s.host_token_hash, s.guest_token_hash, s.program_token_hash, s.guest_token_enc, s.settings, s.created_at, wants_live(&s.settings)])
            .map(drop)
        })
        .await
    }

    async fn get_studio(&self, id: &str) -> anyhow::Result<Option<StudioRecord>> {
        let id = id.to_string();
        self.run(move |db| {
            db.prepare_cached("SELECT * FROM studios WHERE id = ?")?
                .query_row([id], studio_from_row)
                .optional()
        })
        .await
    }

    async fn list_live_studios(&self) -> anyhow::Result<Vec<String>> {
        self.run(|db| db.prepare_cached(LIVE_SQL)?.query_map([], |r| r.get(0))?.collect()).await
    }

    async fn set_match_key(&self, id: &str, key: Option<&str>) -> anyhow::Result<()> {
        let (id, key) = (id.to_string(), key.map(str::to_string));
        self.run(move |db| {
            db.prepare_cached("UPDATE studios SET match_key=? WHERE id=?")?
                .execute(params![key, id])
                .map(drop)
        })
        .await
    }

    async fn save_settings(&self, id: &str, settings: &str, name: &str) -> anyhow::Result<()> {
        let (id, settings, name) = (id.to_string(), settings.to_string(), name.to_string());
        self.run(move |db| {
            db.prepare_cached("UPDATE studios SET name=?, settings=?, want_live=? WHERE id=?")?
                .execute(params![name, settings, wants_live(&settings), id])
                .map(drop)
        })
        .await
    }

    async fn list_destinations(&self, studio_id: &str) -> anyhow::Result<Vec<DestinationRecord>> {
        let id = studio_id.to_string();
        self.run(move |db| {
            db.prepare_cached("SELECT * FROM destinations WHERE studio_id = ? ORDER BY created_at")?
                .query_map([id], dest_from_row)?
                .collect()
        })
        .await
    }

    async fn add_destination(&self, d: &DestinationRecord) -> anyhow::Result<()> {
        let d = d.clone();
        self.run(move |db| {
            db.prepare_cached("INSERT INTO destinations (id,studio_id,platform,name,url,key_enc,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)")?
                .execute(params![
                    d.id,
                    d.studio_id,
                    d.platform,
                    d.name,
                    d.url,
                    d.key_enc,
                    i32::from(d.enabled),
                    d.created_at
                ])
                .map(drop)
        })
        .await
    }

    async fn update_destination(&self, id: &str, studio_id: &str, p: DestinationPatch) -> anyhow::Result<()> {
        let (id, studio) = (id.to_string(), studio_id.to_string());
        self.run(move |db| {
            db.prepare_cached(
                "UPDATE destinations SET name=COALESCE(?,name), url=COALESCE(?,url), key_enc=COALESCE(?,key_enc), enabled=COALESCE(?,enabled) WHERE id=? AND studio_id=?",
            )?
            .execute(params![p.name, p.url, p.key_enc, p.enabled.map(i32::from), id, studio])
            .map(drop)
        })
        .await
    }

    async fn delete_destination(&self, id: &str, studio_id: &str) -> anyhow::Result<()> {
        let (id, studio) = (id.to_string(), studio_id.to_string());
        self.run(move |db| {
            db.prepare_cached("DELETE FROM destinations WHERE id = ? AND studio_id = ?")?
                .execute(params![id, studio])
                .map(drop)
        })
        .await
    }
}

/* ---------------- Postgres ---------------- */

pub struct Postgres {
    pool: Pool,
}

type Param<'a> = (&'a (dyn ToSql + Sync), Type);

fn pg_studio(r: &tokio_postgres::Row) -> Result<StudioRecord, tokio_postgres::Error> {
    Ok(StudioRecord {
        id: r.try_get("id")?,
        name: r.try_get("name")?,
        match_key: r.try_get("match_key")?,
        host_token_hash: r.try_get("host_token_hash")?,
        guest_token_hash: r.try_get("guest_token_hash")?,
        program_token_hash: r.try_get("program_token_hash")?,
        guest_token_enc: r.try_get("guest_token_enc")?,
        settings: r.try_get("settings")?,
        created_at: r.try_get("created_at")?,
    })
}

fn pg_dest(r: &tokio_postgres::Row) -> Result<DestinationRecord, tokio_postgres::Error> {
    Ok(DestinationRecord {
        id: r.try_get("id")?,
        studio_id: r.try_get("studio_id")?,
        platform: r.try_get("platform")?,
        name: r.try_get("name")?,
        url: r.try_get("url")?,
        key_enc: r.try_get("key_enc")?,
        enabled: r.try_get::<_, i32>("enabled")? != 0,
        created_at: r.try_get("created_at")?,
    })
}

/// SQLSTATEs that mean "try again on another connection": shutdown, failover, connection loss.
fn transient(e: &tokio_postgres::Error) -> bool {
    e.is_closed() || e.code().is_none_or(|c| c.code().starts_with("08") || c.code().starts_with("57P"))
}

impl Postgres {
    pub async fn open(url: &str, pool_max: usize) -> anyhow::Result<Self> {
        // certificates are always verified, so the stricter libpq modes mean the same as `require`
        let url = url
            .replace("sslmode=verify-full", "sslmode=require")
            .replace("sslmode=verify-ca", "sslmode=require");
        let mut pg: tokio_postgres::Config = url.parse().context("DATABASE_URL")?;
        pg.connect_timeout(Duration::from_secs(5)).keepalives_idle(Duration::from_secs(30));
        let manager = Manager::from_config(
            pg,
            tokio_postgres_rustls::MakeRustlsConnect::with_webpki_roots(),
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let limit = Some(Duration::from_secs(8));
        let pool = Pool::builder(manager)
            .max_size(pool_max)
            .runtime(Runtime::Tokio1)
            .wait_timeout(limit)
            .create_timeout(limit)
            .recycle_timeout(limit)
            .build()?;
        let me = Self { pool };
        // the database often starts alongside us (docker compose): wait for it rather than crash-loop
        let mut wait = 1;
        loop {
            match me.migrate().await {
                Ok(()) => return Ok(me),
                Err(e) if wait > 16 => return Err(e.context("connecting to Postgres")),
                Err(e) => tracing::warn!("[pg] not ready, retrying in {wait} s: {e:#}"),
            }
            tokio::time::sleep(Duration::from_secs(wait)).await;
            wait *= 2;
        }
    }

    async fn migrate(&self) -> anyhow::Result<()> {
        let mut c = self.pool.get().await?;
        let tx = c.transaction().await?;
        // servers booting together must not race each other through the DDL
        tx.batch_execute("SELECT pg_advisory_xact_lock(7234017283807667300)").await?;
        tx.batch_execute(SCHEMA).await?;
        let flag = tx
            .query(
                "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'studios' AND column_name = 'want_live'",
                &[],
            )
            .await?;
        if flag.is_empty() {
            tx.batch_execute("ALTER TABLE studios ADD COLUMN IF NOT EXISTS want_live INTEGER NOT NULL DEFAULT 0")
                .await?;
            tx.batch_execute(BACKFILL_LIVE).await?;
        }
        tx.batch_execute(LIVE_INDEX).await?;
        Ok(tx.commit().await?)
    }

    /// Every statement here is safe to repeat, so a dropped connection is retried once.
    /// Unnamed statements keep this working behind transaction-mode poolers such as PgBouncer.
    async fn query(&self, sql: &str, args: &[Param<'_>]) -> anyhow::Result<Vec<tokio_postgres::Row>> {
        let mut retried = false;
        loop {
            let c = self.pool.get().await?;
            match tokio::time::timeout(Duration::from_secs(10), c.query_typed(sql, args)).await {
                Ok(Ok(rows)) => return Ok(rows),
                Ok(Err(e)) if !retried && transient(&e) => {
                    let _ = deadpool_postgres::Object::take(c);
                    retried = true;
                }
                Ok(Err(e)) => return Err(e.into()),
                Err(_) => {
                    let _ = deadpool_postgres::Object::take(c); // state unknown: do not reuse it
                    anyhow::bail!("the database did not answer in time");
                }
            }
        }
    }

    async fn create_studio(&self, s: &StudioRecord) -> anyhow::Result<()> {
        self.query(
            "INSERT INTO studios (id,name,match_key,host_token_hash,guest_token_hash,program_token_hash,guest_token_enc,settings,created_at,want_live)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING",
            &[
                (&s.id, Type::TEXT),
                (&s.name, Type::TEXT),
                (&s.match_key, Type::TEXT),
                (&s.host_token_hash, Type::TEXT),
                (&s.guest_token_hash, Type::TEXT),
                (&s.program_token_hash, Type::TEXT),
                (&s.guest_token_enc, Type::TEXT),
                (&s.settings, Type::TEXT),
                (&s.created_at, Type::INT8),
                (&wants_live(&s.settings), Type::INT4),
            ],
        )
        .await
        .map(drop)
    }

    async fn get_studio(&self, id: &str) -> anyhow::Result<Option<StudioRecord>> {
        let rows = self.query("SELECT * FROM studios WHERE id = $1", &[(&id, Type::TEXT)]).await?;
        Ok(rows.first().map(pg_studio).transpose()?)
    }

    async fn list_live_studios(&self) -> anyhow::Result<Vec<String>> {
        let rows = self.query(LIVE_SQL, &[]).await?;
        Ok(rows.iter().map(|r| r.try_get(0)).collect::<Result<_, _>>()?)
    }

    async fn set_match_key(&self, id: &str, key: Option<&str>) -> anyhow::Result<()> {
        self.query("UPDATE studios SET match_key=$1 WHERE id=$2", &[(&key, Type::TEXT), (&id, Type::TEXT)])
            .await
            .map(drop)
    }

    async fn save_settings(&self, id: &str, settings: &str, name: &str) -> anyhow::Result<()> {
        self.query(
            "UPDATE studios SET name=$1, settings=$2, want_live=$3 WHERE id=$4",
            &[
                (&name, Type::TEXT),
                (&settings, Type::TEXT),
                (&wants_live(settings), Type::INT4),
                (&id, Type::TEXT),
            ],
        )
        .await
        .map(drop)
    }

    async fn list_destinations(&self, studio_id: &str) -> anyhow::Result<Vec<DestinationRecord>> {
        let rows = self
            .query(
                "SELECT * FROM destinations WHERE studio_id = $1 ORDER BY created_at",
                &[(&studio_id, Type::TEXT)],
            )
            .await?;
        Ok(rows.iter().map(pg_dest).collect::<Result<_, _>>()?)
    }

    async fn add_destination(&self, d: &DestinationRecord) -> anyhow::Result<()> {
        self.query(
            "INSERT INTO destinations (id,studio_id,platform,name,url,key_enc,enabled,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
            &[
                (&d.id, Type::TEXT),
                (&d.studio_id, Type::TEXT),
                (&d.platform, Type::TEXT),
                (&d.name, Type::TEXT),
                (&d.url, Type::TEXT),
                (&d.key_enc, Type::TEXT),
                (&i32::from(d.enabled), Type::INT4),
                (&d.created_at, Type::INT8),
            ],
        )
        .await
        .map(drop)
    }

    async fn update_destination(&self, id: &str, studio_id: &str, p: DestinationPatch) -> anyhow::Result<()> {
        self.query(
            "UPDATE destinations SET name=COALESCE($1,name), url=COALESCE($2,url), key_enc=COALESCE($3,key_enc), enabled=COALESCE($4,enabled) WHERE id=$5 AND studio_id=$6",
            &[
                (&p.name, Type::TEXT),
                (&p.url, Type::TEXT),
                (&p.key_enc, Type::TEXT),
                (&p.enabled.map(i32::from), Type::INT4),
                (&id, Type::TEXT),
                (&studio_id, Type::TEXT),
            ],
        )
        .await
        .map(drop)
    }

    async fn delete_destination(&self, id: &str, studio_id: &str) -> anyhow::Result<()> {
        self.query(
            "DELETE FROM destinations WHERE id = $1 AND studio_id = $2",
            &[(&id, Type::TEXT), (&studio_id, Type::TEXT)],
        )
        .await
        .map(drop)
    }
}

/* ---------------- Redis ---------------- */

/// JSON records under the original's keys, for hosts with Redis but no SQL database.
pub struct RedisStore {
    con: ConnectionManager,
}

const LIVE_SET: &str = "cs:studios:live";
/// Merge fields into a stored record atomically; a missing record stays missing.
const MERGE_STUDIO: &str = "local c = redis.call('get', KEYS[1]) if not c then return 0 end
local s = cjson.decode(c) for k, v in pairs(cjson.decode(ARGV[1])) do s[k] = v end
redis.call('set', KEYS[1], cjson.encode(s))
if ARGV[2] == '1' then redis.call('sadd', KEYS[2], ARGV[3]) elseif ARGV[2] == '0' then redis.call('srem', KEYS[2], ARGV[3]) end return 1";
const MERGE_DEST: &str = "local c = redis.call('hget', KEYS[1], ARGV[1]) if not c then return 0 end
local s = cjson.decode(c) for k, v in pairs(cjson.decode(ARGV[2])) do s[k] = v end
redis.call('hset', KEYS[1], ARGV[1], cjson.encode(s)) return 1";

fn studio_key(id: &str) -> String {
    format!("cs:studio:{id}")
}

fn dests_key(studio: &str) -> String {
    format!("cs:dests:{studio}")
}

impl RedisStore {
    async fn merge(&self, id: &str, patch: serde_json::Value, live: &str) -> anyhow::Result<()> {
        cmd("EVAL")
            .arg(MERGE_STUDIO)
            .arg(2)
            .arg(studio_key(id))
            .arg(LIVE_SET)
            .arg(patch.to_string())
            .arg(live)
            .arg(id)
            .query_async::<()>(&mut self.con.clone())
            .await?;
        Ok(())
    }

    async fn create_studio(&self, s: &StudioRecord) -> anyhow::Result<()> {
        let mut p = redis::pipe();
        p.atomic().cmd("SET").arg(studio_key(&s.id)).arg(serde_json::to_string(s)?).ignore();
        if wants_live(&s.settings) == 1 {
            p.cmd("SADD").arg(LIVE_SET).arg(&s.id).ignore();
        }
        p.query_async::<()>(&mut self.con.clone()).await?;
        Ok(())
    }

    async fn get_studio(&self, id: &str) -> anyhow::Result<Option<StudioRecord>> {
        let raw: Option<String> = cmd("GET").arg(studio_key(id)).query_async(&mut self.con.clone()).await?;
        Ok(raw.map(|r| serde_json::from_str(&r)).transpose()?)
    }

    async fn list_live_studios(&self) -> anyhow::Result<Vec<String>> {
        Ok(cmd("SMEMBERS").arg(LIVE_SET).query_async(&mut self.con.clone()).await?)
    }

    async fn set_match_key(&self, id: &str, key: Option<&str>) -> anyhow::Result<()> {
        self.merge(id, json!({ "matchKey": key }), "").await
    }

    async fn save_settings(&self, id: &str, settings: &str, name: &str) -> anyhow::Result<()> {
        self.merge(id, json!({ "settings": settings, "name": name }), &wants_live(settings).to_string())
            .await
    }

    async fn list_destinations(&self, studio_id: &str) -> anyhow::Result<Vec<DestinationRecord>> {
        let raw: Vec<String> = cmd("HVALS").arg(dests_key(studio_id)).query_async(&mut self.con.clone()).await?;
        let mut all: Vec<DestinationRecord> = raw.iter().map(|r| serde_json::from_str(r)).collect::<Result<_, _>>()?;
        all.sort_by_key(|d| d.created_at);
        Ok(all)
    }

    async fn add_destination(&self, d: &DestinationRecord) -> anyhow::Result<()> {
        cmd("HSET")
            .arg(dests_key(&d.studio_id))
            .arg(&d.id)
            .arg(serde_json::to_string(d)?)
            .query_async::<()>(&mut self.con.clone())
            .await?;
        Ok(())
    }

    async fn update_destination(&self, id: &str, studio_id: &str, p: DestinationPatch) -> anyhow::Result<()> {
        cmd("EVAL")
            .arg(MERGE_DEST)
            .arg(1)
            .arg(dests_key(studio_id))
            .arg(id)
            .arg(serde_json::to_string(&p)?)
            .query_async::<()>(&mut self.con.clone())
            .await?;
        Ok(())
    }

    async fn delete_destination(&self, id: &str, studio_id: &str) -> anyhow::Result<()> {
        cmd("HDEL").arg(dests_key(studio_id)).arg(id).query_async::<()>(&mut self.con.clone()).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn studio(id: &str, settings: &str) -> StudioRecord {
        StudioRecord {
            id: id.into(),
            name: format!("Show {id}"),
            match_key: None,
            host_token_hash: "h".into(),
            guest_token_hash: "g".into(),
            program_token_hash: "p".into(),
            guest_token_enc: "e".into(),
            settings: settings.into(),
            created_at: 1_766_400_000_123,
        }
    }

    /// The same behaviour is required of every backend.
    async fn contract(repo: Repo) {
        let tag = crate::crypto::new_id();
        let (a, b) = (format!("a{tag}"), format!("b{tag}"));
        let live = async || {
            let all = repo.list_live_studios().await.unwrap();
            (all.contains(&a), all.contains(&b))
        };
        let rec = studio(&a, r#"{"title":"a/b \"q\" 🏏"}"#);
        repo.create_studio(&rec).await.unwrap();
        repo.create_studio(&studio(&b, r#"{"wantLive":true}"#)).await.unwrap();
        assert_eq!(repo.get_studio(&a).await.unwrap(), Some(rec.clone()));
        assert_eq!(live().await, (false, true));

        repo.set_match_key(&a, Some("1:2")).await.unwrap();
        let got = repo.get_studio(&a).await.unwrap().unwrap();
        assert_eq!(
            (got.match_key.as_deref(), &got.settings, got.created_at),
            (Some("1:2"), &rec.settings, rec.created_at)
        );
        repo.set_match_key(&a, None).await.unwrap();
        assert_eq!(repo.get_studio(&a).await.unwrap().unwrap().match_key, None);

        repo.save_settings(&a, r#"{"wantLive":true,"scene":"panel"}"#, "New").await.unwrap();
        repo.save_settings(&b, r#"{"wantLive":false}"#, "B").await.unwrap();
        assert_eq!(live().await, (true, false));
        assert_eq!(repo.get_studio(&a).await.unwrap().unwrap().name, "New");
        repo.save_settings(&a, "{}", "New").await.unwrap();
        repo.save_settings("missing", "{}", "x").await.unwrap();
        assert_eq!(repo.get_studio("missing").await.unwrap(), None);

        let d = |id: &str, at: i64| DestinationRecord {
            id: format!("{id}{tag}"),
            studio_id: a.clone(),
            platform: "youtube".into(),
            name: id.into(),
            url: "rtmp://x".into(),
            key_enc: "k".into(),
            enabled: true,
            created_at: at,
        };
        repo.add_destination(&d("late", 2)).await.unwrap();
        repo.add_destination(&d("early", 1)).await.unwrap();
        let hijack = DestinationPatch {
            name: Some("hijack".into()),
            ..DestinationPatch::default()
        };
        repo.update_destination(&d("early", 1).id, &b, hijack).await.unwrap();
        let off = DestinationPatch {
            enabled: Some(false),
            ..DestinationPatch::default()
        };
        repo.update_destination(&d("early", 1).id, &a, off).await.unwrap();
        let list = repo.list_destinations(&a).await.unwrap();
        assert_eq!(
            list,
            vec![
                DestinationRecord {
                    enabled: false,
                    ..d("early", 1)
                },
                d("late", 2)
            ]
        );
        repo.delete_destination(&list[0].id, &b).await.unwrap();
        repo.delete_destination(&list[1].id, &a).await.unwrap();
        assert_eq!(repo.list_destinations(&a).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn sqlite_contract_and_migration() {
        let dir = std::env::temp_dir().join(format!("cs-repo-{}", crate::crypto::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        contract(Repo::Sqlite(Sqlite::open(&dir.join("a.db")).unwrap())).await;

        let old = dir.join("old.db");
        let db = Connection::open(&old).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(r#"INSERT INTO studios VALUES ('old','Old',NULL,'h','g','p','e','{"wantLive":true}',0), ('idle','Idle',NULL,'h','g','p','e','{}',0)"#)
            .unwrap();
        drop(db);
        assert_eq!(Sqlite::open(&old).unwrap().list_live_studios().await.unwrap(), vec!["old"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `TEST_DATABASE_URL=postgres://... cargo test -- --ignored`
    #[tokio::test]
    #[ignore = "needs TEST_DATABASE_URL"]
    async fn postgres_contract() {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        // servers starting together must all get through the migration
        let (x, y, z) = tokio::join!(Postgres::open(&url, 2), Postgres::open(&url, 2), Postgres::open(&url, 2));
        x.unwrap();
        y.unwrap();
        contract(Repo::Postgres(z.unwrap())).await;
    }

    /// `TEST_REDIS_URL=redis://... cargo test -- --ignored`
    #[tokio::test]
    #[ignore = "needs TEST_REDIS_URL"]
    async fn redis_contract() {
        let url = std::env::var("TEST_REDIS_URL").expect("TEST_REDIS_URL");
        let con = crate::bus::connect(&url).unwrap();
        contract(Repo::Redis(RedisStore { con })).await;
    }
}
