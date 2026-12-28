//! Optional accounts: a studio's keys follow its owner between browsers and can be shared with a team.

use std::sync::{Arc, LazyLock};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use cricstudio_engine::js::{self, now_ms};
use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::SocketAddr;
use subtle::ConstantTimeEq;
use tokio::sync::{OnceCell, Semaphore};
use unicode_normalization::UnicodeNormalization;

use crate::crypto::{Crypto, hash_token, hex, new_id, new_token, token_matches};
use crate::http::{App, internal, json_body, ok, send};
use crate::net::PerMinute;
use crate::speech::slice_units;
use crate::store::{MemberRecord, StudioKeys, StudioRecord, UserRecord};

const SESSION_MS: f64 = 90.0 * 86_400_000.0;
const INVITE_MS: f64 = 7.0 * 86_400_000.0;

/* ---------------- passwords ---------------- */

/// Each hash takes 32 MB and a core for a moment; the live streams need both.
static HASHING: Semaphore = Semaphore::const_new(4);

async fn derive(password: &str, salt: Vec<u8>) -> anyhow::Result<[u8; 32]> {
    let password: String = password.nfkc().collect();
    let _turn = HASHING.acquire().await?;
    tokio::task::spawn_blocking(move || {
        let params = scrypt::Params::new(15, 8, 1).map_err(|e| anyhow::anyhow!("scrypt: {e}"))?;
        let mut key = [0u8; 32];
        scrypt::scrypt(password.as_bytes(), &salt, &params, &mut key).map_err(|e| anyhow::anyhow!("scrypt: {e}"))?;
        Ok(key)
    })
    .await?
}

async fn hash_password(password: &str) -> anyhow::Result<String> {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let key = derive(password, salt.to_vec()).await?;
    Ok(format!("s1${}${}", STANDARD.encode(salt), STANDARD.encode(key)))
}

async fn check_password(password: &str, stored: &str) -> anyhow::Result<bool> {
    let mut parts = stored.split('$').skip(1);
    let mut next = || STANDARD.decode(parts.next().unwrap_or("")).unwrap_or_default();
    let (salt, want) = (next(), next());
    Ok(bool::from(derive(password, salt).await?.as_slice().ct_eq(&want)))
}

fn recovery_code() -> String {
    let mut b = [0u8; 10];
    rand::rng().fill_bytes(&mut b);
    let s = hex(&b).to_uppercase();
    [&s[..5], &s[5..10], &s[10..15], &s[15..]].join("-")
}

fn normal_code(c: &Value) -> String {
    js::str_of(c).to_uppercase().chars().filter(char::is_ascii_hexdigit).collect()
}

/* ---------------- team invitations ---------------- */

/// Tied to the current host key, so replacing the keys also cancels it.
fn invite_sig(c: &Crypto, studio: &str, host_hash: &str, exp: f64) -> String {
    c.sign(&format!("team|{studio}|{}|{host_hash}", js::num_str(exp)))
}

fn team_invite(c: &Crypto, s: &StudioRecord, now: f64) -> String {
    let exp = now + INVITE_MS;
    format!("{}.{}", js::num_str(exp), invite_sig(c, &s.id, &s.host_token_hash, exp))
}

fn invite_valid(c: &Crypto, s: &StudioRecord, token: &str, now: f64) -> bool {
    let mut parts = token.split('.');
    let exp = parts.next().and_then(|e| e.parse::<f64>().ok()).unwrap_or(0.0);
    let sig = parts.next().unwrap_or("");
    exp > now && bool::from(sig.as_bytes().ct_eq(invite_sig(c, &s.id, &s.host_token_hash, exp).as_bytes()))
}

/* ---------------- requests ---------------- */

pub struct Accounts {
    by_ip: PerMinute,
    by_email: PerMinute,
    /// Checked when the email is unknown, so response time doesn't reveal who has an account.
    decoy: OnceCell<String>,
}

impl Accounts {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            by_ip: PerMinute::new(15),
            by_email: PerMinute::new(8),
            decoy: OnceCell::new(),
        })
    }
}

/// What goes wrong in a request: an answer for the visitor, or a fault of ours.
struct Oops(Response);

impl From<anyhow::Error> for Oops {
    fn from(e: anyhow::Error) -> Self {
        tracing::warn!("[accounts] {e:#}");
        Self(internal(&e))
    }
}

fn oops(status: StatusCode, message: &str) -> Oops {
    Oops(send(
        status,
        &json!({ "statusCode": status.as_u16(), "error": status.canonical_reason(), "message": message }),
    ))
}

type Answer = Result<Value, Oops>;

fn answer(r: Answer) -> Response {
    r.map_or_else(|e| e.0, |v| ok(&v))
}

static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$").expect("static regex"));

struct Creds {
    email: String,
    password: String,
    body: Value,
}

fn creds(app: &App, peer: SocketAddr, headers: &HeaderMap, body: &Bytes) -> Result<Creds, Oops> {
    let body = json_body(body).map_err(Oops)?;
    let email = js::trim(&js::str_of(&body["email"])).to_lowercase();
    if !EMAIL.is_match(&email) || email.len() > 200 {
        return Err(oops(StatusCode::BAD_REQUEST, "Enter a valid email address"));
    }
    let ip = app.svc.cfg.trust_proxy.client(peer, headers);
    if !app.accounts.by_ip.allow(ip) || !app.accounts.by_email.allow(&email) {
        return Err(oops(StatusCode::TOO_MANY_REQUESTS, "Too many attempts. Wait a minute and try again."));
    }
    Ok(Creds {
        email,
        password: js::str_of(&body["password"]),
        body,
    })
}

fn strong(p: &str) -> Result<(), Oops> {
    if (8..=200).contains(&p.encode_utf16().count()) {
        Ok(())
    } else {
        Err(oops(StatusCode::BAD_REQUEST, "Use a password with at least 8 characters"))
    }
}

fn public_user(u: &UserRecord) -> Value {
    json!({ "id": u.id, "email": u.email, "name": u.name })
}

async fn open(app: &App, u: &UserRecord) -> Answer {
    let session = new_token();
    app.svc
        .repo
        .create_session(&hash_token(&session), &u.id, (now_ms() + SESSION_MS) as i64)
        .await?;
    Ok(json!({ "session": session, "user": public_user(u) }))
}

fn session_of(headers: &HeaderMap) -> &str {
    headers.get("x-session").and_then(|v| v.to_str().ok()).unwrap_or("")
}

async fn me(app: &App, headers: &HeaderMap) -> Result<UserRecord, Oops> {
    let s = session_of(headers);
    let repo = &app.svc.repo;
    let id = if s.is_empty() {
        None
    } else {
        repo.get_session(&hash_token(s), now_ms() as i64).await?
    };
    let user = match id {
        Some(id) => repo.get_user(&id).await?,
        None => None,
    };
    user.ok_or_else(|| oops(StatusCode::UNAUTHORIZED, "Sign in again"))
}

/// The studio links kept (encrypted) for each member.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Keys {
    host_token: String,
    program_token: String,
}

fn seal(c: &Crypto, k: &Keys) -> anyhow::Result<String> {
    c.encrypt(&serde_json::to_string(k)?)
}

fn to_studio(c: &Crypto, s: &StudioRecord, m: &MemberRecord) -> anyhow::Result<Value> {
    let k: Keys = serde_json::from_str(&c.decrypt(&m.keys_enc)?)?;
    Ok(json!({
        "id": s.id,
        "name": s.name,
        "matchKey": s.match_key,
        "createdAt": s.created_at,
        "hostToken": k.host_token,
        "programToken": k.program_token,
        "guestToken": format!("{}.{}", s.id, c.decrypt(&s.guest_token_enc)?),
        "role": m.role,
    }))
}

async fn membership(app: &App, studio: &str, user: &str, owner: bool) -> Result<(StudioRecord, MemberRecord), Oops> {
    let repo = &app.svc.repo;
    let (s, m) = tokio::try_join!(repo.get_studio(studio), repo.get_member(studio, user))?;
    let (Some(s), Some(m)) = (s, m) else {
        return Err(oops(StatusCode::NOT_FOUND, "This studio is not in your account"));
    };
    if owner && m.role != "owner" {
        return Err(oops(StatusCode::FORBIDDEN, "Only the owner can change the team"));
    }
    Ok((s, m))
}

/* ---------------- accounts ---------------- */

async fn register(app: &App, c: Creds) -> Answer {
    strong(&c.password)?;
    let code = recovery_code();
    let name = slice_units(js::trim(&js::collapse_ws(&js::str_of(&c.body["name"]))), 40);
    let u = UserRecord {
        id: new_id() + &new_id(),
        name: if name.is_empty() {
            c.email.split('@').next().unwrap_or("").to_string()
        } else {
            name
        },
        email: c.email,
        pass_hash: hash_password(&c.password).await?,
        recovery_hash: hash_token(&normal_code(&json!(code))),
        created_at: now_ms() as i64,
    };
    if !app.svc.repo.create_user(&u).await? {
        return Err(oops(StatusCode::CONFLICT, "This email already has an account. Sign in instead."));
    }
    let mut out = open(app, &u).await?;
    out["recoveryCode"] = json!(code);
    Ok(out)
}

async fn login(app: &App, c: Creds) -> Answer {
    let u = app.svc.repo.get_user_by_email(&c.email).await?;
    let stored = match &u {
        Some(u) => u.pass_hash.clone(),
        None => app
            .accounts
            .decoy
            .get_or_try_init(|| async { hash_password(&new_token()).await })
            .await?
            .clone(),
    };
    let right = check_password(&slice_units(&c.password, 200), &stored).await?;
    match u {
        Some(u) if right => open(app, &u).await,
        _ => Err(oops(StatusCode::UNAUTHORIZED, "Wrong email or password")),
    }
}

/// No email is sent by this server, so a forgotten password is reset with the code shown at sign-up.
async fn reset(app: &App, c: Creds) -> Answer {
    strong(&c.password)?;
    let repo = &app.svc.repo;
    let u = repo
        .get_user_by_email(&c.email)
        .await?
        .filter(|u| token_matches(&normal_code(&c.body["code"]), &u.recovery_hash))
        .ok_or_else(|| oops(StatusCode::UNAUTHORIZED, "That email and recovery code do not match"))?;
    let code = recovery_code();
    let pass = hash_password(&c.password).await?;
    repo.set_password(&u.id, &pass, &hash_token(&normal_code(&json!(code)))).await?;
    repo.delete_user_sessions(&u.id).await?;
    let mut out = open(app, &u).await?;
    out["recoveryCode"] = json!(code);
    Ok(out)
}

async fn logout(app: &App, headers: &HeaderMap) -> Answer {
    let s = session_of(headers);
    if !s.is_empty() {
        app.svc.repo.delete_session(&hash_token(s)).await?;
    }
    Ok(json!({ "ok": true }))
}

async fn overview(app: &App, headers: &HeaderMap) -> Answer {
    let u = me(app, headers).await?;
    let repo = &app.svc.repo;
    let mut studios = Vec::new();
    for m in repo.list_memberships(&u.id).await? {
        // skipped when the server secret changed since it was saved
        if let Some(s) = repo.get_studio(&m.studio_id).await?
            && let Ok(v) = to_studio(&app.svc.crypto, &s, &m)
        {
            studios.push((s.created_at, v));
        }
    }
    studios.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    let studios: Vec<Value> = studios.into_iter().map(|(_, v)| v).collect();
    Ok(json!({ "user": public_user(&u), "studios": studios }))
}

/// Keep a studio this browser already controls in the account.
async fn keep_studio(app: &App, headers: &HeaderMap, body: &Bytes) -> Answer {
    let u = me(app, headers).await?;
    let b = json_body(body).map_err(Oops)?;
    let keys = Keys {
        host_token: js::str_of(&b["hostToken"]),
        program_token: js::str_of(&b["programToken"]),
    };
    let repo = &app.svc.repo;
    let s = repo
        .get_studio(&js::str_of(&b["id"]))
        .await?
        .filter(|s| token_matches(&keys.host_token, &s.host_token_hash) && token_matches(&keys.program_token, &s.program_token_hash))
        .ok_or_else(|| oops(StatusCode::FORBIDDEN, "This browser no longer has access to that studio"))?;
    if repo.get_member(&s.id, &u.id).await?.is_some() {
        return Ok(json!({ "ok": true }));
    }
    if repo.list_members(&s.id).await?.iter().any(|m| m.role == "owner") {
        return Err(oops(StatusCode::CONFLICT, "Another account owns this studio. Ask its owner for a team invite."));
    }
    repo.put_member(&MemberRecord {
        studio_id: s.id,
        user_id: u.id,
        role: "owner".into(),
        keys_enc: seal(&app.svc.crypto, &keys)?,
        created_at: now_ms() as i64,
    })
    .await?;
    Ok(json!({ "ok": true }))
}

async fn drop_studio(app: &App, headers: &HeaderMap, id: &str) -> Answer {
    let u = me(app, headers).await?;
    let (_, m) = membership(app, id, &u.id, false).await?;
    if m.role == "owner" && app.svc.repo.list_members(id).await?.len() > 1 {
        return Err(oops(StatusCode::CONFLICT, "Remove the other people from the team first"));
    }
    app.svc.repo.delete_member(id, &u.id).await?;
    Ok(json!({ "ok": true }))
}

/* ---------------- team ---------------- */

async fn team(app: &App, headers: &HeaderMap, id: &str) -> Answer {
    let u = me(app, headers).await?;
    let (_, m) = membership(app, id, &u.id, false).await?;
    let mut members = Vec::new();
    for x in app.svc.repo.list_members(id).await? {
        if let Some(p) = app.svc.repo.get_user(&x.user_id).await? {
            members.push(json!({ "userId": p.id, "email": p.email, "name": p.name, "role": x.role }));
        }
    }
    Ok(json!({ "role": m.role, "members": members }))
}

async fn invite(app: &App, headers: &HeaderMap, id: &str) -> Answer {
    let u = me(app, headers).await?;
    let (s, _) = membership(app, id, &u.id, true).await?;
    Ok(json!({ "token": team_invite(&app.svc.crypto, &s, now_ms()) }))
}

async fn join(app: &App, headers: &HeaderMap, id: &str, body: &Bytes) -> Answer {
    let u = me(app, headers).await?;
    let b = json_body(body).map_err(Oops)?;
    let (repo, crypto) = (&app.svc.repo, &app.svc.crypto);
    let s = repo
        .get_studio(id)
        .await?
        .filter(|s| invite_valid(crypto, s, &js::str_of(&b["token"]), now_ms()))
        .ok_or_else(|| oops(StatusCode::FORBIDDEN, "This invitation has expired. Ask for a new one."))?;
    if let Some(mine) = repo.get_member(&s.id, &u.id).await? {
        return Ok(json!({ "studio": to_studio(crypto, &s, &mine)? }));
    }
    let owner = repo
        .list_members(&s.id)
        .await?
        .into_iter()
        .find(|m| m.role == "owner")
        .ok_or_else(|| oops(StatusCode::CONFLICT, "This studio has no owner any more"))?;
    let m = MemberRecord {
        studio_id: s.id.clone(),
        user_id: u.id,
        role: "producer".into(),
        keys_enc: crypto.encrypt(&crypto.decrypt(&owner.keys_enc)?)?,
        created_at: now_ms() as i64,
    };
    repo.put_member(&m).await?;
    Ok(json!({ "studio": to_studio(crypto, &s, &m)? }))
}

/// The removed person has seen the studio's keys, so removing them replaces every key and link.
async fn remove(app: &App, headers: &HeaderMap, id: &str, user: &str) -> Answer {
    let u = me(app, headers).await?;
    let (mut s, mut m) = membership(app, id, &u.id, true).await?;
    let (repo, crypto) = (&app.svc.repo, &app.svc.crypto);
    if user == u.id {
        return Err(oops(StatusCode::BAD_REQUEST, "You are the owner"));
    }
    if repo.get_member(&s.id, user).await?.is_none() {
        return Err(oops(StatusCode::NOT_FOUND, "That person is not on the team"));
    }
    let room = app.studios.load(&s.id).await?;
    if room.as_ref().is_some_and(|r| r.lock().on_air()) {
        return Err(oops(
            StatusCode::CONFLICT,
            "End the broadcast first: removing someone replaces the studio links",
        ));
    }
    let keys = Keys {
        host_token: new_token(),
        program_token: new_token(),
    };
    let guest = new_token();
    let fresh = StudioKeys {
        host_token_hash: hash_token(&keys.host_token),
        program_token_hash: hash_token(&keys.program_token),
        guest_token_hash: hash_token(&guest),
        guest_token_enc: crypto.encrypt(&guest)?,
    };
    repo.set_studio_keys(&s.id, &fresh).await?;
    if let Some(r) = room {
        r.replace_keys(fresh.clone());
    }
    for mut x in repo.list_members(&s.id).await?.into_iter().filter(|x| x.user_id != user) {
        x.keys_enc = seal(crypto, &keys)?;
        repo.put_member(&x).await?;
    }
    // last, so that a failure above leaves them listed and the owner can try again
    repo.delete_member(&s.id, user).await?;
    s.set_keys(fresh);
    m.keys_enc = seal(crypto, &keys)?;
    Ok(json!({ "studio": to_studio(crypto, &s, &m)? }))
}

pub fn routes() -> Router<App> {
    type Peer = ConnectInfo<SocketAddr>;
    /// The three routes that take an email and password.
    macro_rules! with_creds {
        ($f:ident) => {
            post(|State(app): State<App>, ConnectInfo(peer): Peer, h: HeaderMap, b: Bytes| async move {
                answer(match creds(&app, peer, &h, &b) {
                    Ok(c) => $f(&app, c).await,
                    Err(e) => Err(e),
                })
            })
        };
    }
    Router::new()
        .route("/api/account/register", with_creds!(register))
        .route("/api/account/login", with_creds!(login))
        .route("/api/account/reset", with_creds!(reset))
        .route(
            "/api/account/logout",
            post(|State(app): State<App>, h: HeaderMap| async move { answer(logout(&app, &h).await) }),
        )
        .route(
            "/api/account",
            get(|State(app): State<App>, h: HeaderMap| async move { answer(overview(&app, &h).await) }),
        )
        .route(
            "/api/account/studios",
            post(|State(app): State<App>, h: HeaderMap, b: Bytes| async move { answer(keep_studio(&app, &h, &b).await) }),
        )
        .route(
            "/api/account/studios/{id}",
            delete(|State(app): State<App>, Path(id): Path<String>, h: HeaderMap| async move { answer(drop_studio(&app, &h, &id).await) }),
        )
        .route(
            "/api/studios/{id}/team",
            get(|State(app): State<App>, Path(id): Path<String>, h: HeaderMap| async move { answer(team(&app, &h, &id).await) }),
        )
        .route(
            "/api/studios/{id}/team/invite",
            post(|State(app): State<App>, Path(id): Path<String>, h: HeaderMap| async move { answer(invite(&app, &h, &id).await) }),
        )
        .route(
            "/api/studios/{id}/team/join",
            post(|State(app): State<App>, Path(id): Path<String>, h: HeaderMap, b: Bytes| async move { answer(join(&app, &h, &id, &b).await) }),
        )
        .route(
            "/api/studios/{id}/team/{user}",
            delete(|State(app): State<App>, Path((id, user)): Path<(String, String)>, h: HeaderMap| async move { answer(remove(&app, &h, &id, &user).await) }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hashed by the original Node code from full-width and ligature characters, which must sign in
    /// however the keyboard produces them.
    #[tokio::test]
    async fn passwords_from_the_node_server_still_work() {
        let node = "s1$FBrFR0shmqGidt6ze7EklA==$Q+0z7kA1BjvptL0Bah9tqlvRx5/hvbm4wyK6NfZb1ZY=";
        assert!(check_password("\u{ff43}orrect \u{fb01}ne", node).await.unwrap());
        assert!(check_password("correct fine", node).await.unwrap());
        assert!(!check_password("Correct fine", node).await.unwrap());
        assert!(!check_password("", "").await.unwrap());
        let ours = hash_password("correct fine").await.unwrap();
        assert!(ours != node && check_password("correct fine", &ours).await.unwrap());
    }

    #[test]
    fn invitations_match_the_node_server_and_expire() {
        let c = Crypto::new("test-secret", &std::env::temp_dir()).unwrap();
        let s = StudioRecord {
            id: "ab12".into(),
            name: "Club".into(),
            match_key: None,
            host_token_hash: "hosthash".into(),
            guest_token_hash: String::new(),
            program_token_hash: String::new(),
            guest_token_enc: String::new(),
            settings: "{}".into(),
            created_at: 0,
        };
        let t = team_invite(&c, &s, 0.0);
        assert_eq!(t, "604800000.wH1wndn1jBeU-wVaiu802hfLQUhBrAFIohhaeDMf75s");
        assert!(invite_valid(&c, &s, &t, 1000.0));
        assert!(!invite_valid(&c, &s, &t, 8.0 * 86_400_000.0));
        assert!(!invite_valid(&c, &s, &format!("{t}x"), 1000.0));
        assert!(!invite_valid(&c, &s, "", 0.0));
        let other = StudioRecord {
            host_token_hash: "replaced".into(),
            ..s
        };
        assert!(!invite_valid(&c, &other, &t, 1000.0));
        assert_eq!(c.scorer_token("ab12", "hosthash"), "34GvU0JkGF6Q2Rz47_VUiZ5R");
    }

    #[test]
    fn recovery_codes_can_be_typed_loosely() {
        let code = recovery_code();
        assert_eq!(code.len(), 23);
        assert_eq!(normal_code(&json!(code.to_lowercase().replace('-', " "))), code.replace('-', ""));
    }
}
