//! Viewer comments and voting: reads the public Twitch and YouTube live chat of one studio.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use cricstudio_engine::js::{self, now_ms};
use cricstudio_engine::manual::parse_vote;
use futures_util::{SinkExt, StreamExt};
use rand::RngExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::Message;

use crate::crypto::{Crypto, new_token};
use crate::speech::slice_units;

/// Each chat request costs 5 of the 10,000 free daily units: every 10 s lasts about 5.5 hours.
const YT_POLL_MS: f64 = 10_000.0;
const YT_QUIET_MS: f64 = 20_000.0;
const MAX_VOTERS: usize = 200_000;

/// One line of plain text: control and text-direction characters become spaces.
fn clean(s: &str, max: usize) -> String {
    let s: String = s
        .chars()
        .map(|c| match c {
            '\0'..='\u{1f}' | '\u{7f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => ' ',
            c => c,
        })
        .collect();
    slice_units(js::trim(&js::collapse_ws(&s)), max)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AudienceMessage {
    pub id: String,
    pub platform: &'static str,
    pub author: String,
    pub text: String,
    pub ts: f64,
}

#[derive(Debug, PartialEq)]
struct TwitchLine {
    id: String,
    author: String,
    user_id: String,
    text: String,
}

static PRIVMSG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^(?:@(\S+) )?:([A-Za-z0-9_]+)!\S+ PRIVMSG #[A-Za-z0-9_]+ :(.*)$").expect("static regex"));
static JOINED: LazyLock<Regex> = LazyLock::new(|| Regex::new(" (ROOMSTATE|JOIN|366) ").expect("static regex"));
static CHANNEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:(?:https?://)?(?:www\.|m\.)?twitch\.tv/)?@?([a-z0-9_]{3,25})/?$").expect("static regex"));
static VIDEO_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").expect("static regex"));
static VIDEO_LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:youtu\.be/|[?&]v=|/live/|/video/|/embed/|/shorts/)([A-Za-z0-9_-]+)").expect("static regex"));
static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[^>]+>").expect("static regex"));

/// One Twitch IRC line to a chat message (None for anything else).
fn parse_twitch(line: &str) -> Option<TwitchLine> {
    let m = PRIVMSG.captures(line)?;
    let tags: HashMap<&str, &str> = m.get(1).map_or("", |t| t.as_str()).split(';').filter_map(|t| t.split_once('=')).collect();
    let tag = |k: &str| tags.get(k).copied().filter(|v| !v.is_empty());
    let body = &m[3];
    let body = body.strip_prefix("\u{1}ACTION ").unwrap_or(body);
    let text = clean(body.strip_suffix('\u{1}').unwrap_or(body), 200);
    if text.is_empty() {
        return None;
    }
    let author = tag("display-name").map_or_else(|| m[2].to_string(), |n| n.replace("\\s", " "));
    Some(TwitchLine {
        id: tag("id").map_or_else(new_token, str::to_string),
        author: clean(&author, 40),
        user_id: tag("user-id").unwrap_or(&m[2]).to_string(),
        text,
    })
}

fn twitch_channel(v: &str) -> Option<String> {
    CHANNEL.captures(js::trim(v)).map(|c| c[1].to_lowercase())
}

fn youtube_video(v: &str) -> Option<String> {
    let t = js::trim(v);
    if VIDEO_ID.is_match(t) {
        return Some(t.to_string());
    }
    VIDEO_LINK.captures_iter(v).map(|c| c[1].to_string()).find(|id| id.len() == 11)
}

/* ---------------- voting ---------------- */

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PollState {
    pub options: Vec<String>,
    pub votes: Vec<u64>,
    pub open: bool,
}

/// Counts one vote per viewer. The tally itself lives in the studio state.
#[derive(Default)]
pub struct Voters(HashMap<String, usize>);

impl Voters {
    pub fn start(&mut self, raw: &Value) -> Result<PollState, String> {
        let options: Vec<String> = raw
            .as_array()
            .map(|a| a.iter().map(|o| clean(&js::str_of(o), 40)).filter(|o| !o.is_empty()).take(4).collect())
            .unwrap_or_default();
        if options.len() < 2 {
            return Err("A poll needs at least two answers".into());
        }
        let mut names: Vec<String> = options.iter().map(|o| o.to_lowercase()).collect();
        names.sort_unstable();
        names.dedup();
        if names.len() < options.len() {
            return Err("Each answer must be different".into());
        }
        self.0.clear();
        Ok(PollState {
            votes: vec![0; options.len()],
            options,
            open: true,
        })
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }

    /// Voting again moves the vote. Returns whether the count changed.
    pub fn vote(&mut self, poll: &mut PollState, voter: &str, text: &str) -> bool {
        if !poll.open {
            return false;
        }
        let Some(i) = parse_vote(text, &poll.options).filter(|i| *i < poll.votes.len()) else {
            return false;
        };
        let prev = self.0.get(voter).copied();
        if prev == Some(i) || (prev.is_none() && self.0.len() >= MAX_VOTERS) {
            return false;
        }
        self.0.insert(voter.to_string(), i);
        poll.votes[i] += 1;
        if let Some(p) = prev {
            poll.votes[p] = poll.votes[p].saturating_sub(1);
        }
        true
    }
}

/* ---------------- the two chat connections ---------------- */

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Platform {
    Twitch,
    Youtube,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TwitchStatus {
    pub channel: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeStatus {
    pub video: String,
    pub state: String,
    pub has_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Default for TwitchStatus {
    fn default() -> Self {
        Self {
            channel: String::new(),
            state: "off".into(),
            error: None,
        }
    }
}

impl Default for YoutubeStatus {
    fn default() -> Self {
        Self {
            video: String::new(),
            state: "off".into(),
            has_key: false,
            error: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AudienceStatus {
    pub twitch: TwitchStatus,
    pub youtube: YoutubeStatus,
}

/// What the readers report. `run` tells a current connection from one that has just been replaced.
pub struct AudienceEvent {
    pub platform: Platform,
    pub run: u64,
    pub what: AudienceWhat,
}

pub enum AudienceWhat {
    Message(AudienceMessage, String),
    Connecting,
    Live,
    Failed(String),
}

type Emit = Arc<dyn Fn(AudienceEvent) + Send + Sync>;

#[derive(Clone)]
pub struct Endpoints {
    pub twitch: String,
    pub youtube: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            twitch: "wss://irc-ws.chat.twitch.tv:443".into(),
            youtube: "https://www.googleapis.com/youtube/v3".into(),
        }
    }
}

/// Saved per studio; the YouTube key is encrypted.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    #[serde(skip_serializing_if = "Option::is_none")]
    twitch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    youtube: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    youtube_key: Option<String>,
}

struct Reader {
    run: u64,
    task: AbortHandle,
}

impl Drop for Reader {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct AudienceFeed {
    saved: Saved,
    pub status: AudienceStatus,
    at: Endpoints,
    http: reqwest::Client,
    emit: Emit,
    runs: u64,
    twitch: Option<Reader>,
    youtube: Option<Reader>,
}

impl AudienceFeed {
    /// Connects only once `start` is called.
    pub fn new(saved: &Value, at: Endpoints, http: reqwest::Client, emit: impl Fn(AudienceEvent) + Send + Sync + 'static) -> Self {
        let saved: Saved = serde_json::from_value(saved.clone()).unwrap_or_default();
        Self {
            status: AudienceStatus {
                twitch: TwitchStatus {
                    channel: saved.twitch.clone().unwrap_or_default(),
                    ..TwitchStatus::default()
                },
                youtube: YoutubeStatus {
                    video: saved.youtube.clone().unwrap_or_default(),
                    has_key: saved.youtube_key.is_some(),
                    ..YoutubeStatus::default()
                },
            },
            saved,
            at,
            http,
            emit: Arc::new(emit),
            runs: 0,
            twitch: None,
            youtube: None,
        }
    }

    pub fn saved(&self) -> Value {
        serde_json::to_value(&self.saved).unwrap_or(Value::Null)
    }

    pub fn start(&mut self, crypto: &Crypto) {
        self.open_twitch();
        self.open_youtube(crypto);
    }

    pub fn stop(&mut self) {
        self.twitch = None;
        self.youtube = None;
    }

    /// A missing field is kept; '' or null disconnects / forgets it.
    pub fn save(&mut self, p: &Value, crypto: &Crypto) -> Result<(), String> {
        let mut next = self.saved.clone();
        let given = |k: &str| p.get(k).map(|v| if js::truthy(v) { js::to_string(v) } else { String::new() });
        if let Some(v) = given("twitch") {
            next.twitch = match v.as_str() {
                "" => None,
                v => Some(twitch_channel(v).ok_or("Enter a Twitch channel name or link")?),
            };
        }
        if let Some(v) = given("youtube") {
            next.youtube = match v.as_str() {
                "" => None,
                v => Some(youtube_video(v).ok_or("Paste the link of your YouTube live video")?),
            };
        }
        if let Some(v) = given("youtubeKey") {
            next.youtube_key = match v.as_str() {
                "" => None,
                v => Some(crypto.encrypt(&slice_units(js::trim(v), 200)).map_err(|e| e.to_string())?),
            };
        }
        let was = std::mem::replace(&mut self.saved, next);
        if self.saved.twitch != was.twitch {
            self.status.twitch = TwitchStatus {
                channel: self.saved.twitch.clone().unwrap_or_default(),
                ..TwitchStatus::default()
            };
            self.open_twitch();
        }
        if self.saved.youtube != was.youtube || self.saved.youtube_key != was.youtube_key {
            self.status.youtube = YoutubeStatus {
                video: self.saved.youtube.clone().unwrap_or_default(),
                has_key: self.saved.youtube_key.is_some(),
                ..YoutubeStatus::default()
            };
            self.open_youtube(crypto);
        }
        Ok(())
    }

    /// False for a reader that has been replaced or stopped.
    pub fn current(&self, e: &AudienceEvent) -> bool {
        let r = match e.platform {
            Platform::Twitch => &self.twitch,
            Platform::Youtube => &self.youtube,
        };
        r.as_ref().is_some_and(|r| r.run == e.run)
    }

    /// Record a connection change; returns whether anything the host sees is different.
    pub fn note(&mut self, platform: Platform, what: AudienceWhat) -> bool {
        let (state, error) = match platform {
            Platform::Twitch => (&mut self.status.twitch.state, &mut self.status.twitch.error),
            Platform::Youtube => (&mut self.status.youtube.state, &mut self.status.youtube.error),
        };
        let (s, e) = match what {
            AudienceWhat::Message(..) => return false,
            AudienceWhat::Connecting => ("connecting", error.clone()), // keep showing why it dropped
            AudienceWhat::Live => ("live", None),
            AudienceWhat::Failed(why) => ("error", Some(why)),
        };
        if state == s && *error == e {
            return false;
        }
        *state = s.into();
        *error = e;
        true
    }

    fn sender(&mut self, platform: Platform) -> (u64, impl Fn(AudienceWhat) + Send + Sync + 'static) {
        self.runs += 1;
        let (run, emit) = (self.runs, self.emit.clone());
        (run, move |what| emit(AudienceEvent { platform, run, what }))
    }

    fn open_twitch(&mut self) {
        self.twitch = None;
        let Some(channel) = self.saved.twitch.clone() else { return };
        self.status.twitch.state = "connecting".into();
        let (run, send) = self.sender(Platform::Twitch);
        let task = tokio::spawn(read_twitch(self.at.twitch.clone(), channel, send)).abort_handle();
        self.twitch = Some(Reader { run, task });
    }

    fn open_youtube(&mut self, crypto: &Crypto) {
        self.youtube = None;
        let (Some(video), Some(enc)) = (self.saved.youtube.clone(), &self.saved.youtube_key) else {
            return;
        };
        let Ok(key) = crypto.decrypt(enc) else {
            self.note(
                Platform::Youtube,
                AudienceWhat::Failed("The saved YouTube key can't be read. Enter it again.".into()),
            );
            return;
        };
        self.status.youtube.state = "connecting".into();
        let (run, send) = self.sender(Platform::Youtube);
        let yt = YoutubeApi {
            http: self.http.clone(),
            base: self.at.youtube.clone(),
            key,
        };
        let task = tokio::spawn(read_youtube(yt, video, send)).abort_handle();
        self.youtube = Some(Reader { run, task });
    }
}

/* ---- Twitch: anonymous read-only chat connection ---- */

async fn read_twitch(url: String, channel: String, send: impl Fn(AudienceWhat) + Send + Sync) {
    let mut backoff = 1000u64;
    loop {
        let why = twitch_session(&url, &channel, &send, &mut backoff).await;
        send(AudienceWhat::Failed(format!("{why}, reconnecting")));
        tokio::time::sleep(Duration::from_millis(backoff)).await;
        backoff = (backoff * 2).min(60_000);
        send(AudienceWhat::Connecting);
    }
}

/// One connection; returns why it ended.
async fn twitch_session(url: &str, channel: &str, send: &(impl Fn(AudienceWhat) + Send + Sync), backoff: &mut u64) -> &'static str {
    const CONNECT: Duration = Duration::from_secs(20);
    /// Twitch pings about every 5 minutes; a longer silence means the connection is dead.
    const SILENCE: Duration = Duration::from_secs(360);
    let mut ws = match tokio::time::timeout(CONNECT, tokio_tungstenite::connect_async(url)).await {
        Err(_) => return "no answer from Twitch",
        Ok(Err(_)) => return "could not connect",
        Ok(Ok((ws, _))) => ws,
    };
    let nick = 10_000 + rand::rng().random_range(0..80_000);
    for line in [
        "CAP REQ :twitch.tv/tags twitch.tv/commands".to_string(),
        format!("NICK justinfan{nick}"),
        format!("JOIN #{channel}"),
    ] {
        if ws.send(Message::text(line)).await.is_err() {
            return "connection closed";
        }
    }
    let mut live = false;
    loop {
        let text = match tokio::time::timeout(if live { SILENCE } else { CONNECT }, ws.next()).await {
            Err(_) => return "no answer from Twitch",
            Ok(None | Some(Err(_) | Ok(Message::Close(_)))) => return "connection closed",
            Ok(Some(Ok(Message::Text(t)))) => t,
            Ok(Some(Ok(_))) => continue,
        };
        for line in text.split("\r\n").filter(|l| !l.is_empty()) {
            if let Some(rest) = line.strip_prefix("PING") {
                if ws.send(Message::text(format!("PONG{rest}"))).await.is_err() {
                    return "connection closed";
                }
            } else if line.ends_with(" RECONNECT") {
                return "Twitch asked to reconnect";
            } else if !line.contains("PRIVMSG") && JOINED.is_match(line) {
                *backoff = 1000;
                live = true;
                send(AudienceWhat::Live);
            } else if let Some(m) = parse_twitch(line) {
                let voter = format!("t:{}", m.user_id);
                let msg = AudienceMessage {
                    id: format!("t{}", m.id),
                    platform: "twitch",
                    author: m.author,
                    text: m.text,
                    ts: now_ms(),
                };
                send(AudienceWhat::Message(msg, voter));
            }
        }
    }
}

/* ---- YouTube Data API with the host's own key ---- */

struct YoutubeApi {
    http: reqwest::Client,
    base: String,
    key: String,
}

struct YoutubeError {
    message: String,
    reason: String,
}

impl YoutubeApi {
    async fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value, YoutubeError> {
        let q: Vec<String> = query.iter().map(|(k, v)| format!("{k}={}", urlencoding::encode(v))).collect();
        let sent = self
            .http
            .get(format!("{}/{path}?{}", self.base, q.join("&")))
            .header("x-goog-api-key", &self.key)
            .timeout(Duration::from_secs(8))
            .send()
            .await;
        let res = sent.map_err(|e| YoutubeError {
            message: if e.is_timeout() {
                "YouTube did not answer in time"
            } else {
                "Could not reach YouTube"
            }
            .into(),
            reason: String::new(),
        })?;
        let status = res.status();
        let j: Value = res.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            return Ok(j);
        }
        let said = j["error"]["message"]
            .as_str()
            .map_or_else(|| format!("HTTP {}", status.as_u16()), str::to_string);
        Err(YoutubeError {
            message: clean(&TAGS.replace_all(&said, ""), 160),
            reason: js::str_of(&j["error"]["errors"][0]["reason"]),
        })
    }
}

async fn read_youtube(yt: YoutubeApi, video: String, send: impl Fn(AudienceWhat) + Send + Sync) {
    let since = now_ms() - 5000.0;
    let (mut chat, mut page) = (String::new(), String::new());
    loop {
        let wait = match youtube_page(&yt, &video, &mut chat, &mut page, since, &send).await {
            Ok(wait) => wait,
            Err(e) => {
                let reason = e.reason.to_lowercase();
                let quota = reason.contains("quota");
                if ["livechatended", "livechatnotfound", "livechatdisabled", "pagetoken"]
                    .iter()
                    .any(|r| reason.contains(r))
                {
                    chat.clear();
                    page.clear();
                }
                send(AudienceWhat::Failed(if quota {
                    "Today's free YouTube API limit is used up".into()
                } else {
                    e.message
                }));
                if quota { 900_000.0 } else { 60_000.0 }
            }
        };
        tokio::time::sleep(Duration::from_millis(wait as u64)).await;
    }
}

/// Reads one page of chat; returns how long to wait for the next.
async fn youtube_page(
    yt: &YoutubeApi,
    video: &str,
    chat: &mut String,
    page: &mut String,
    since: f64,
    send: &(impl Fn(AudienceWhat) + Send + Sync),
) -> Result<f64, YoutubeError> {
    if chat.is_empty() {
        let v = yt.get("videos", &[("part", "liveStreamingDetails"), ("id", video)]).await?;
        *chat = js::str_of(&v["items"][0]["liveStreamingDetails"]["activeLiveChatId"]);
        if chat.is_empty() {
            let found = v["items"].as_array().is_some_and(|a| !a.is_empty());
            let message = if found {
                "This video is not live yet, or its chat is off"
            } else {
                "Video not found (is it private?)"
            };
            return Err(YoutubeError {
                message: message.into(),
                reason: "notLive".into(),
            });
        }
    }
    let mut query = vec![("liveChatId", chat.as_str()), ("part", "snippet,authorDetails"), ("maxResults", "2000")];
    if !page.is_empty() {
        query.push(("pageToken", page.as_str()));
    }
    let r = yt.get("liveChat/messages", &query).await?;
    if let Some(next) = r["nextPageToken"].as_str() {
        *page = next.to_string();
    }
    send(AudienceWhat::Live);
    let mut fresh = false;
    for it in r["items"].as_array().into_iter().flatten() {
        let sn = &it["snippet"];
        let text = if sn["type"] == "textMessageEvent" {
            clean(&js::str_of(&sn["displayMessage"]), 200)
        } else {
            String::new()
        };
        let ts = js::date_parse(sn["publishedAt"].as_str().unwrap_or(""));
        // the first page also returns older chat
        if text.is_empty() || ts.is_nan() || ts < since {
            continue;
        }
        fresh = true;
        let id = js::str_of(&it["id"]);
        let who = &it["authorDetails"];
        let author = clean(&js::str_of(&who["displayName"]), 40);
        let voter = format!("y:{}", who["channelId"].as_str().unwrap_or(&id));
        let msg = AudienceMessage {
            id: format!("y{id}"),
            platform: "youtube",
            author: if author.is_empty() { "Viewer".into() } else { author },
            text,
            ts,
        };
        send(AudienceWhat::Message(msg, voter));
    }
    let asked = r["pollingIntervalMillis"].as_f64().unwrap_or(0.0);
    Ok(asked.max(if fresh { YT_POLL_MS } else { YT_QUIET_MS }))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;

    #[test]
    fn reads_twitch_chat_lines_and_ignores_the_rest() {
        let m = parse_twitch(r"@display-name=Ravi\sK;id=ab-1;user-id=42 :ravi!ravi@ravi.tmi.twitch.tv PRIVMSG #cric :1").unwrap();
        assert_eq!(
            (m.id.as_str(), m.author.as_str(), m.user_id.as_str(), m.text.as_str()),
            ("ab-1", "Ravi K", "42", "1")
        );
        assert_eq!(parse_twitch(":ravi!ravi@x PRIVMSG #cric :\u{202e}hi : there").unwrap().text, "hi : there");
        assert_eq!(parse_twitch(":ravi!ravi@x PRIVMSG #cric :\u{1}ACTION waves\u{1}").unwrap().text, "waves");
        assert_eq!(parse_twitch(":tmi.twitch.tv 001 justinfan1 :Welcome"), None);
    }

    #[test]
    fn accepts_names_and_links() {
        for v in ["Cric_1", "https://www.twitch.tv/Cric_1", "@cric_1"] {
            assert_eq!(twitch_channel(v).as_deref(), Some("cric_1"), "{v}");
        }
        assert_eq!(twitch_channel("a b\r\nJOIN #x"), None);
        let id = "dQw4w9WgXcQ";
        for v in [
            id.to_string(),
            format!("https://youtu.be/{id}?t=1"),
            format!("https://www.youtube.com/watch?x=1&v={id}"),
            format!("https://youtube.com/live/{id}"),
            format!("https://studio.youtube.com/video/{id}/livestreaming"),
        ] {
            assert_eq!(youtube_video(&v).as_deref(), Some(id), "{v}");
        }
        assert_eq!(youtube_video("https://youtube.com/@channel"), None);
    }

    #[test]
    fn one_vote_per_person_which_can_be_changed() {
        let mut v = Voters::default();
        let mut p = v.start(&json!(["India", "Australia"])).unwrap();
        assert!(v.vote(&mut p, "a", "1"));
        assert!(!v.vote(&mut p, "a", "1"));
        v.vote(&mut p, "b", "australia");
        v.vote(&mut p, "a", "2");
        v.vote(&mut p, "c", "nice shot");
        assert_eq!(p.votes, [0, 2]);
        p.open = false;
        assert!(!v.vote(&mut p, "d", "1"));
        assert!(v.start(&json!(["x"])).unwrap_err().contains("two answers"));
        assert!(v.start(&json!(["x", "X"])).unwrap_err().contains("different"));
    }

    /// Runs a feed the way a room does, and keeps what it reports.
    struct Harness {
        feed: Arc<Mutex<AudienceFeed>>,
        got: Arc<Mutex<Vec<AudienceMessage>>>,
        crypto: Crypto,
    }

    impl Harness {
        fn new(at: Endpoints) -> Self {
            let slot: Arc<Mutex<Option<Arc<Mutex<AudienceFeed>>>>> = Arc::default();
            let got: Arc<Mutex<Vec<AudienceMessage>>> = Arc::default();
            let (s, g) = (slot.clone(), got.clone());
            let feed = AudienceFeed::new(&Value::Null, at, crate::speech::test_http(), move |e| {
                let Some(feed) = s.lock().unwrap().clone() else { return };
                let mut feed = feed.lock().unwrap();
                if !feed.current(&e) {
                    return;
                }
                match e.what {
                    AudienceWhat::Message(m, _) => g.lock().unwrap().push(m),
                    w => drop(feed.note(e.platform, w)),
                }
            });
            let feed = Arc::new(Mutex::new(feed));
            *slot.lock().unwrap() = Some(feed.clone());
            Self {
                feed,
                got,
                crypto: Crypto::new("test-secret", &std::env::temp_dir()).unwrap(),
            }
        }

        fn save(&self, p: &Value) {
            self.feed.lock().unwrap().save(p, &self.crypto).unwrap();
        }

        async fn until(&self, what: &str, ok: impl Fn(&AudienceStatus) -> bool) {
            for _ in 0..200 {
                if ok(&self.feed.lock().unwrap().status) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("never {what}: {:?}", self.feed.lock().unwrap().status);
        }
    }

    #[tokio::test]
    async fn polls_youtube_skips_old_chat_and_explains_problems() {
        let asked: Arc<Mutex<Vec<(String, bool)>>> = Arc::default();
        let log = asked.clone();
        let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
            let uri = req.uri().to_string();
            let keyed = req.headers().get("x-goog-api-key").is_some_and(|v| v == "SECRET");
            log.lock().unwrap().push((uri.clone(), keyed));
            let msg = |id: &str, at: &str| json!({ "id": id, "snippet": { "type": "textMessageEvent", "displayMessage": "2", "publishedAt": at }, "authorDetails": { "displayName": "Asha", "channelId": "c1" } });
            let body = if uri.contains("/videos") {
                let live = if uri.contains("dQw4w9WgXcQ") {
                    json!({ "liveStreamingDetails": { "activeLiveChatId": "chat" } })
                } else {
                    json!({})
                };
                json!({ "items": [live] })
            } else {
                json!({ "items": [msg("old", "2020-01-01T00:00:00Z"), msg("new", &js::now_iso())], "nextPageToken": "p", "pollingIntervalMillis": 5000 })
            };
            async move { axum::Json(body) }
        });
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = Endpoints {
            youtube: format!("http://{}", l.local_addr().unwrap()),
            ..Endpoints::default()
        };
        tokio::spawn(async move { axum::serve(l, app).await });
        let h = Harness::new(at);
        h.save(&json!({ "youtube": "https://youtu.be/dQw4w9WgXcQ", "youtubeKey": "SECRET" }));
        h.until("live", |s| s.youtube.state == "live").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let ids: Vec<String> = h.got.lock().unwrap().iter().map(|m| m.id.clone()).collect();
        assert_eq!(ids, ["ynew"]);
        assert!(asked.lock().unwrap().iter().all(|(u, keyed)| *keyed && !u.contains("SECRET")));
        assert!(!h.feed.lock().unwrap().saved().to_string().contains("SECRET"));
        h.save(&json!({ "youtube": "aaaaaaaaaaa" }));
        h.until("explained", |s| s.youtube.error.as_deref().is_some_and(|e| e.contains("not live yet")))
            .await;
    }

    #[tokio::test]
    async fn reads_twitch_and_reconnects_when_it_drops() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = Endpoints {
            twitch: format!("ws://{}", l.local_addr().unwrap()),
            ..Endpoints::default()
        };
        let joins: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = joins.clone();
        tokio::spawn(async move {
            let mut round = 0;
            while let Ok((tcp, _)) = l.accept().await {
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                while let Some(Ok(Message::Text(t))) = ws.next().await {
                    if t.starts_with("JOIN") {
                        seen.lock().unwrap().push(t.to_string());
                        let hello = format!(":x!x@x JOIN #cric\r\nPING :hi\r\n@id=m{round} :ravi!r@r PRIVMSG #cric :hello\r\n");
                        ws.send(Message::text(hello)).await.unwrap();
                    }
                    if t.starts_with("PONG :hi") && round == 0 {
                        break; // drop the first connection
                    }
                }
                round += 1;
            }
        });
        let h = Harness::new(at);
        h.save(&json!({ "twitch": "https://twitch.tv/Cric" }));
        h.until("dropped", |s| s.twitch.error.as_deref() == Some("connection closed, reconnecting"))
            .await;
        h.until("live again", |s| s.twitch.state == "live" && s.twitch.error.is_none()).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let ids: Vec<String> = h.got.lock().unwrap().iter().map(|m| m.id.clone()).collect();
        assert_eq!(ids, ["tm0", "tm1"]);
        assert_eq!(*joins.lock().unwrap(), ["JOIN #cric", "JOIN #cric"]);
        h.save(&json!({ "twitch": null }));
        assert_eq!(h.feed.lock().unwrap().status.twitch, TwitchStatus::default());
    }
}
