//! LiveKit media path (`MEDIA_MODE=livekit`): participants publish to an SFU room, and LiveKit Web
//! Egress renders `/program/:id` and pushes it to every RTMP destination.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use cricstudio_engine::media::rtmp_url;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use crate::config::Config;
use crate::pipeline::StreamTarget;

const TOKEN_TTL: u64 = 8 * 3600;
const API_TTL: u64 = 600;

pub struct LiveKit {
    http: reqwest::Client,
    pub url: String,
    key: String,
    secret: String,
}

/// What LiveKit says about an egress.
#[derive(Debug, PartialEq)]
pub enum EgressState {
    Running,
    Ended(String),
}

fn jwt(key: &str, secret: &str, ttl: u64, extra: Value) -> anyhow::Result<String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let mut claims = json!({ "iss": key, "nbf": now.saturating_sub(10), "exp": now + ttl });
    if let (Some(c), Value::Object(e)) = (claims.as_object_mut(), extra) {
        c.extend(e);
    }
    let body = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#),
        URL_SAFE_NO_PAD.encode(claims.to_string())
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).context("LiveKit secret")?;
    mac.update(body.as_bytes());
    Ok(format!("{body}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())))
}

fn egress_state(info: &Value) -> EgressState {
    let status = info["status"].as_str().unwrap_or("EGRESS_STARTING"); // proto3 JSON omits the zero value
    match status {
        "EGRESS_STARTING" | "EGRESS_ACTIVE" => EgressState::Running,
        other => EgressState::Ended(info["error"].as_str().filter(|e| !e.is_empty()).unwrap_or(other).to_string()),
    }
}

impl LiveKit {
    /// `None` unless LiveKit mode is on and has a URL and API key.
    pub fn new(cfg: &Config, http: reqwest::Client) -> Option<Self> {
        if cfg.media_mode != "livekit" {
            return None;
        }
        if cfg.livekit_url.is_empty() || cfg.livekit_api_key.is_empty() {
            tracing::warn!("MEDIA_MODE=livekit needs LIVEKIT_URL and LIVEKIT_API_KEY; using mesh mode");
            return None;
        }
        Some(Self {
            http,
            url: cfg.livekit_url.clone(),
            key: cfg.livekit_api_key.clone(),
            secret: cfg.livekit_api_secret.clone(),
        })
    }

    pub fn token(&self, studio: &str, identity: &str, name: &str, can_publish: bool) -> anyhow::Result<String> {
        jwt(
            &self.key,
            &self.secret,
            TOKEN_TTL,
            json!({
                "sub": identity,
                "name": name,
                "video": {
                    "roomJoin": true,
                    "room": format!("studio-{studio}"),
                    "canPublish": can_publish,
                    "canSubscribe": true,
                    "canPublishData": true,
                },
            }),
        )
    }

    async fn call(&self, method: &str, body: Value) -> anyhow::Result<Value> {
        let base = self.url.replacen("ws", "http", usize::from(self.url.starts_with("ws")));
        let auth = jwt(&self.key, &self.secret, API_TTL, json!({ "video": { "roomRecord": true } }))?;
        let res = self
            .http
            .post(format!("{}/twirp/livekit.Egress/{method}", base.trim_end_matches('/')))
            .bearer_auth(auth)
            .timeout(Duration::from_secs(15))
            .json(&body)
            .send()
            .await
            .map_err(|e| anyhow::anyhow!("LiveKit is unreachable: {}", e.without_url()))?;
        let status = res.status();
        let v: Value = res.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            bail!("LiveKit {method}: {}", v["msg"].as_str().unwrap_or(status.as_str()));
        }
        Ok(v)
    }

    pub async fn start_egress(&self, program_url: &str, targets: &[StreamTarget]) -> anyhow::Result<String> {
        let urls: Vec<String> = targets.iter().map(|t| rtmp_url(&t.url, &t.key)).collect();
        let info = self
            .call(
                "StartWebEgress",
                json!({ "url": program_url, "stream_outputs": [{ "protocol": "RTMP", "urls": urls }], "preset": "H264_1080P_30" }),
            )
            .await?;
        info["egress_id"].as_str().map(str::to_string).context("LiveKit returned no egress id")
    }

    pub async fn stop_egress(&self, id: &str) -> anyhow::Result<()> {
        self.call("StopEgress", json!({ "egress_id": id })).await.map(drop)
    }

    pub async fn state(&self, id: &str) -> anyhow::Result<EgressState> {
        let v = self.call("ListEgress", json!({ "egress_id": id })).await?;
        Ok(v["items"].get(0).map_or_else(|| EgressState::Ended("egress not found".into()), egress_state))
    }

    /// A studio's running egress, found by its program URL: it outlives a server restart.
    pub async fn find(&self, studio: &str) -> anyhow::Result<Option<String>> {
        let v = self.call("ListEgress", json!({ "active": true })).await?;
        let needle = format!("/program/{studio}?");
        let hit = v["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| egress_state(i) == EgressState::Running && i["web"]["url"].as_str().is_some_and(|u| u.contains(&needle)));
        Ok(hit.and_then(|i| i["egress_id"].as_str()).map(str::to_string))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_hs256_tokens() {
        let t = jwt("key", "secret", 60, json!({ "sub": "me" })).unwrap();
        let parts: Vec<&str> = t.split('.').collect();
        assert_eq!(parts.len(), 3);
        let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!((claims["iss"].as_str(), claims["sub"].as_str()), (Some("key"), Some("me")));
        let mut mac = Hmac::<Sha256>::new_from_slice(b"secret").unwrap();
        mac.update(format!("{}.{}", parts[0], parts[1]).as_bytes());
        assert!(mac.verify_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).is_ok());
    }

    #[test]
    fn reads_egress_states() {
        assert_eq!(egress_state(&json!({})), EgressState::Running);
        assert_eq!(egress_state(&json!({ "status": "EGRESS_ACTIVE" })), EgressState::Running);
        assert_eq!(
            egress_state(&json!({ "status": "EGRESS_FAILED", "error": "no route" })),
            EgressState::Ended("no route".into())
        );
        assert_eq!(
            egress_state(&json!({ "status": "EGRESS_COMPLETE" })),
            EgressState::Ended("EGRESS_COMPLETE".into())
        );
    }
}
