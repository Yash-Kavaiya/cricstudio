//! Phone alerts (Telegram, WhatsApp) when the stream or a destination goes down and comes back.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use cricstudio_engine::js;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::crypto::Crypto;
use crate::speech::slice_units;
use crate::state::LiveStatus;

/// Ordinary reconnects take a few seconds; don't wake anyone for those.
const DOWN_MS: f64 = 10_000.0;
const FIRST_CONNECT_MS: f64 = 45_000.0;
/// A connection that keeps flapping is still down.
const STEADY_MS: f64 = 15_000.0;

fn ago(ms: f64) -> String {
    let s = js::round(ms / 1000.0);
    if s < 90.0 {
        format!("{} seconds", js::num_str(s))
    } else {
        format!("{} minutes", js::num_str(js::round(s / 60.0)))
    }
}

struct Track {
    down_since: f64,
    up_since: f64,
    ever_up: bool,
    alerted: bool,
}

/// Turns the stream status (about every 2 s) into at most one "down" and one "back" message per outage.
#[derive(Default)]
pub struct StreamWatch {
    tracks: HashMap<String, Track>,
}

enum Change {
    Down { first: bool },
    Back(f64),
}

impl StreamWatch {
    fn see(&mut self, id: &str, up: bool, now: f64) -> Option<Change> {
        let t = self.tracks.entry(id.to_string()).or_insert(Track {
            down_since: if up { 0.0 } else { now },
            up_since: if up { now } else { 0.0 },
            ever_up: up,
            alerted: false,
        });
        if up {
            if t.up_since == 0.0 {
                t.up_since = now;
            }
            t.ever_up = true;
            if t.down_since != 0.0 && now - t.up_since >= STEADY_MS {
                let back = t.alerted.then_some(Change::Back(t.up_since - t.down_since));
                t.down_since = 0.0;
                t.alerted = false;
                return back;
            }
            return None;
        }
        if t.down_since == 0.0 {
            t.down_since = now;
        }
        t.up_since = 0.0;
        if t.alerted || now - t.down_since < if t.ever_up { DOWN_MS } else { FIRST_CONNECT_MS } {
            return None;
        }
        t.alerted = true;
        Some(Change::Down { first: !t.ever_up })
    }

    pub fn check(&mut self, s: &LiveStatus, now: f64) -> Vec<String> {
        if s.state == "idle" {
            return Vec::new();
        }
        let why = |e: &Option<String>| {
            e.as_deref()
                .filter(|e| !e.is_empty())
                .map_or_else(String::new, |e| format!(" Reason: {}", slice_units(e, 160)))
        };
        let mut out = Vec::new();
        match self.see("", s.state == "live", now) {
            Some(Change::Down { .. }) => out.push(format!(
                "🔴 The show has stopped going out. CricStudio is trying to restart it.{}",
                why(&s.error)
            )),
            Some(Change::Back(ms)) => out.push(format!("✅ The show is going out again after {}.", ago(ms))),
            None => {}
        }
        for d in &s.destinations {
            match self.see(&d.id, d.state == "live", now) {
                Some(Change::Down { first }) => {
                    let what = if first { "has not connected" } else { "disconnected" };
                    out.push(format!("🔴 {} {what}. CricStudio keeps retrying.{}", d.name, why(&d.error)));
                }
                Some(Change::Back(ms)) => out.push(format!("✅ {} is back after {}.", d.name, ago(ms))),
                None => {}
            }
        }
        out
    }
}

/// Saved per studio; the two tokens are encrypted.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlertSender {
    #[serde(skip_serializing_if = "Option::is_none")]
    telegram_chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    telegram_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    whatsapp_phone_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    whatsapp_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    whatsapp_token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AlertResult {
    pub channel: &'static str,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Where the two services live; tests point these at a local server.
#[derive(Clone)]
pub struct Endpoints {
    pub telegram: String,
    pub whatsapp: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            telegram: "https://api.telegram.org".into(),
            whatsapp: "https://graph.facebook.com/v26.0".into(),
        }
    }
}

static TG_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{5,}:[A-Za-z0-9_-]{20,}$").expect("static regex"));
static TG_CHAT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(-?[0-9]{3,20}|@[A-Za-z0-9_]{4,40})$").expect("static regex"));
static WA_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.|-]{20,600}$").expect("static regex"));
static WA_PHONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{5,20}$").expect("static regex"));
static WA_TO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{8,15}$").expect("static regex"));

struct Call {
    channel: &'static str,
    url: String,
    bearer: Option<String>,
    body: Value,
}

async fn deliver(http: reqwest::Client, c: Call) -> AlertResult {
    let mut error = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        let mut req = http.post(&c.url).timeout(Duration::from_secs(8)).json(&c.body);
        if let Some(t) = &c.bearer {
            req = req.bearer_auth(t);
        }
        match req.send().await {
            Ok(res) if res.status().is_success() => {
                return AlertResult {
                    channel: c.channel,
                    ok: true,
                    error: None,
                };
            }
            Ok(res) => {
                let status = res.status();
                let j: Value = res.json().await.unwrap_or(Value::Null);
                let said = js::first(&[&j["description"], &j["error"]["message"]]);
                let text = if said.is_null() {
                    format!("HTTP {}", status.as_u16())
                } else {
                    js::to_string(said)
                };
                error = slice_units(&text, 200);
                if !status.is_server_error() && status.as_u16() != 429 {
                    break; // wrong token or chat: trying again won't help
                }
            }
            // the error itself would include the address, which has the bot token in it
            Err(e) => error = if e.is_timeout() { "timed out" } else { "could not reach the service" }.into(),
        }
    }
    AlertResult {
        channel: c.channel,
        ok: false,
        error: Some(error),
    }
}

impl AlertSender {
    pub fn new(saved: &Value) -> Self {
        serde_json::from_value(saved.clone()).unwrap_or_default()
    }

    pub fn enabled(&self) -> bool {
        (self.telegram_token.is_some() && self.telegram_chat_id.is_some())
            || (self.whatsapp_token.is_some() && self.whatsapp_phone_id.is_some() && self.whatsapp_to.is_some())
    }

    pub fn settings(&self) -> Value {
        let text = |v: &Option<String>| v.clone().unwrap_or_default();
        json!({
            "telegramChatId": text(&self.telegram_chat_id),
            "hasTelegramToken": self.telegram_token.is_some(),
            "whatsappPhoneId": text(&self.whatsapp_phone_id),
            "whatsappTo": text(&self.whatsapp_to),
            "hasWhatsappToken": self.whatsapp_token.is_some(),
        })
    }

    /// A missing field is kept; null or '' clears it. Nothing changes when any field is wrong.
    pub fn save(&mut self, p: &Value, crypto: &Crypto) -> Result<Value, String> {
        let field = |k: &str, ok: &Regex, msg: &str, cur: &Option<String>| -> Result<Option<String>, String> {
            let Some(raw) = p.get(k) else { return Ok(cur.clone()) };
            let mut v = js::str_of(raw);
            if k == "whatsappTo" && raw.is_string() {
                v.retain(|c| c.is_ascii_digit());
            }
            let v = js::trim(&v);
            if v.is_empty() {
                return Ok(None);
            }
            if !ok.is_match(v) {
                return Err(msg.into());
            }
            if k.ends_with("Token") {
                return crypto.encrypt(v).map(Some).map_err(|e| e.to_string());
            }
            Ok(Some(v.to_string()))
        };
        *self = Self {
            telegram_token: field(
                "telegramToken",
                &TG_TOKEN,
                "That is not a Telegram bot token (it looks like 123456:ABC…)",
                &self.telegram_token,
            )?,
            telegram_chat_id: field(
                "telegramChatId",
                &TG_CHAT,
                "The Telegram chat must be a number or an @channel name",
                &self.telegram_chat_id,
            )?,
            whatsapp_token: field("whatsappToken", &WA_TOKEN, "That is not a WhatsApp access token", &self.whatsapp_token)?,
            whatsapp_phone_id: field(
                "whatsappPhoneId",
                &WA_PHONE,
                "The WhatsApp phone number ID is digits only",
                &self.whatsapp_phone_id,
            )?,
            whatsapp_to: field("whatsappTo", &WA_TO, "Enter the WhatsApp number with its country code", &self.whatsapp_to)?,
        };
        Ok(self.settings())
    }

    pub async fn send(&self, http: &reqwest::Client, crypto: &Crypto, at: &Endpoints, text: &str) -> Vec<AlertResult> {
        let mut jobs = Vec::new();
        let mut unreadable = Vec::new();
        let mut token = |channel, enc: &str| match crypto.decrypt(enc) {
            Ok(t) => Some(t),
            Err(_) => {
                unreadable.push(AlertResult {
                    channel,
                    ok: false,
                    error: Some("the saved token can't be read. Enter it again.".into()),
                });
                None
            }
        };
        if let (Some(enc), Some(chat)) = (&self.telegram_token, &self.telegram_chat_id)
            && let Some(t) = token("Telegram", enc)
        {
            jobs.push(Call {
                channel: "Telegram",
                url: format!("{}/bot{t}/sendMessage", at.telegram),
                bearer: None,
                body: json!({ "chat_id": chat, "text": text }),
            });
        }
        if let (Some(enc), Some(phone), Some(to)) = (&self.whatsapp_token, &self.whatsapp_phone_id, &self.whatsapp_to)
            && let Some(t) = token("WhatsApp", enc)
        {
            jobs.push(Call {
                channel: "WhatsApp",
                url: format!("{}/{phone}/messages", at.whatsapp),
                bearer: Some(t),
                body: json!({ "messaging_product": "whatsapp", "recipient_type": "individual", "to": to, "type": "text", "text": { "preview_url": false, "body": text } }),
            });
        }
        let mut out = futures_util::future::join_all(jobs.into_iter().map(|c| deliver(http.clone(), c))).await;
        out.extend(unreadable);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::DestinationStatus;

    fn st(yt: &str, state: &str, error: Option<&str>) -> LiveStatus {
        LiveStatus {
            state: state.into(),
            destinations: vec![DestinationStatus {
                id: "y".into(),
                name: "YouTube".into(),
                state: yt.into(),
                error: error.map(str::to_string),
                ..DestinationStatus::default()
            }],
            ..LiveStatus::default()
        }
    }

    fn run(w: &mut StreamWatch, from: u32, to: u32, s: &LiveStatus) -> Vec<String> {
        (from..to).step_by(2000).flat_map(|t| w.check(s, f64::from(t) + 1.0)).collect()
    }

    #[test]
    fn short_drops_are_quiet_and_an_outage_sends_two_messages() {
        let mut w = StreamWatch::default();
        assert!(run(&mut w, 0, 30_000, &st("live", "live", None)).is_empty());
        assert!(run(&mut w, 30_000, 38_000, &st("retrying", "live", None)).is_empty());
        assert!(run(&mut w, 38_000, 60_000, &st("live", "live", None)).is_empty());
        let down = run(&mut w, 60_000, 200_000, &st("retrying", "live", Some("Connection refused")));
        assert_eq!(down, ["🔴 YouTube disconnected. CricStudio keeps retrying. Reason: Connection refused"]);
        let back = run(&mut w, 200_000, 260_000, &st("live", "live", None));
        assert_eq!(back, ["✅ YouTube is back after 2 minutes."]);
    }

    #[test]
    fn flapping_counts_as_down_and_a_first_connect_gets_more_time() {
        let mut w = StreamWatch::default();
        run(&mut w, 0, 20_000, &st("live", "live", None));
        let mut out = Vec::new();
        for t in (20_000..80_000).step_by(2000) {
            let s = if t % 6000 == 0 { "live" } else { "retrying" };
            out.extend(w.check(&st(s, "live", None), f64::from(t)));
        }
        assert_eq!(out.len(), 1);
        let mut first = StreamWatch::default();
        assert!(run(&mut first, 0, 44_000, &st("connecting", "starting", None)).is_empty());
        assert!(run(&mut first, 44_000, 60_000, &st("connecting", "live", None))[0].contains("YouTube has not connected"));
    }

    #[tokio::test]
    async fn tokens_stay_secret_and_failures_are_explained() {
        use axum::http::StatusCode;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicU32, Ordering};
        let hits = Arc::new(AtomicU32::new(0));
        let n = hits.clone();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            n.fetch_add(1, Ordering::SeqCst);
            async move {
                if req.uri().path().contains("/bot") {
                    (StatusCode::OK, r#"{"ok":true}"#)
                } else {
                    (StatusCode::BAD_REQUEST, r#"{"error":{"message":"Recipient not in window"}}"#)
                }
            }
        });
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await });

        let crypto = Crypto::new("test-secret", &std::env::temp_dir()).unwrap();
        let mut a = AlertSender::default();
        let e = a.save(&json!({ "telegramToken": "nope" }), &crypto).unwrap_err();
        assert!(e.contains("Telegram bot token"));
        let token = format!("123456:{}", "A".repeat(30));
        let settings = a
            .save(
                &json!({ "telegramToken": token, "telegramChatId": "-1001", "whatsappToken": "E".repeat(40), "whatsappPhoneId": "123456", "whatsappTo": "+91 98765 43210" }),
                &crypto,
            )
            .unwrap();
        assert_eq!(
            settings,
            json!({ "telegramChatId": "-1001", "hasTelegramToken": true, "whatsappPhoneId": "123456", "whatsappTo": "919876543210", "hasWhatsappToken": true })
        );
        assert!(!serde_json::to_string(&a).unwrap().contains(&token));
        let http = crate::speech::test_http();
        let at = Endpoints {
            telegram: base.clone(),
            whatsapp: base,
        };
        let got = a.send(&http, &crypto, &at, "hi").await;
        assert_eq!((got[0].channel, got[0].ok), ("Telegram", true));
        assert_eq!(got[1].error.as_deref(), Some("Recipient not in window"));
        assert_eq!(hits.load(Ordering::SeqCst), 2, "a 4xx is not retried");
        let s = a.save(&json!({ "telegramToken": null }), &crypto).unwrap();
        assert_eq!(s["hasTelegramToken"], false);
    }
}
