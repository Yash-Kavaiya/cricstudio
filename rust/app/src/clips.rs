//! Highlight clips: the last minute of the encoded program is kept in memory, and big moments (or the
//! host) cut an MP4 out of it. A vertical version for Shorts and Reels is rendered afterwards.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use bytes::{Bytes, BytesMut};
use cricstudio_engine::CricketEvent;
use cricstudio_engine::js::{now_ms, round};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::task::AbortHandle;

use crate::config::Config;
use crate::crypto::new_token;
use crate::speech::{slice_last_units, slice_units};

const PACKET: usize = 188;
/// Where FFmpeg's MPEG-TS muxer puts the program table and the first (video) stream.
const PID_PMT: u16 = 0x1000;
const PID_VIDEO: u16 = 0x100;
const KEEP_MS: f64 = 60_000.0;
const KEEP_BYTES: usize = 80 * 1024 * 1024;
const MAX_CLIPS: usize = 30;
const BEFORE_MS: f64 = 7000.0;
/// The celebration graphics run 5-7 s after the event.
const AFTER: Duration = Duration::from_secs(9);

fn rank(kind: &str) -> u8 {
    match kind {
        "SIX" => 1,
        "WICKET" => 2,
        "MILESTONE_BAT" | "MILESTONE_BOWL" => 3,
        _ => 0,
    }
}

struct Gop {
    at: f64,
    parts: Vec<Bytes>,
    bytes: usize,
}

/// The last minute of the program, split at keyframes so any piece plays on its own.
#[derive(Default)]
pub struct TsRing {
    gops: VecDeque<Gop>,
    bytes: usize,
    carry: Bytes,
    pat: Option<Bytes>,
    pmt: Option<Bytes>,
}

pub struct Piece {
    pub data: Vec<Bytes>,
    pub from: f64,
}

impl TsRing {
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn push(&mut self, chunk: Bytes, now: f64) {
        let data = if self.carry.is_empty() {
            chunk
        } else {
            let mut b = BytesMut::with_capacity(self.carry.len() + chunk.len());
            b.extend_from_slice(&self.carry);
            b.extend_from_slice(&chunk);
            b.freeze()
        };
        let end = data.len() - data.len() % PACKET;
        let mut from = 0;
        for i in (0..end).step_by(PACKET) {
            let p = &data[i..i + PACKET];
            if p[0] != 0x47 {
                return self.reset(); // lost packet alignment: start clean at the next chunk
            }
            let pid = u16::from(p[1] & 0x1f) << 8 | u16::from(p[2]);
            if pid == 0 {
                self.pat = Some(Bytes::copy_from_slice(p));
            } else if pid == PID_PMT {
                self.pmt = Some(Bytes::copy_from_slice(p));
            } else if pid == PID_VIDEO && p[1] & 0x40 != 0 && p[3] & 0x20 != 0 && p[4] > 0 && p[5] & 0x40 != 0 {
                // payload start + adaptation field + random access flag = a keyframe begins here
                self.add(&data, from, i);
                from = i;
                self.gops.push_back(Gop {
                    at: now,
                    parts: Vec::new(),
                    bytes: 0,
                });
            }
        }
        self.add(&data, from, end);
        self.carry = Bytes::copy_from_slice(&data[end..]);
        while self.gops.len() > 1 && (self.gops[1].at < now - KEEP_MS || self.bytes > KEEP_BYTES) {
            self.bytes -= self.gops.pop_front().map_or(0, |g| g.bytes);
        }
    }

    fn add(&mut self, data: &Bytes, from: usize, to: usize) {
        if to > from
            && let Some(g) = self.gops.back_mut()
        {
            g.parts.push(data.slice(from..to));
            g.bytes += to - from;
            self.bytes += to - from;
        }
    }

    /// Everything from the keyframe at or before `since`; None when there is nothing playable.
    pub fn cut(&self, since: f64) -> Option<Piece> {
        let (pat, pmt) = (self.pat.clone()?, self.pmt.clone()?);
        let last = self.gops.len().checked_sub(1)?;
        let i = self.gops.iter().position(|g| g.at > since).map_or(last, |i| i.saturating_sub(1));
        let mut data = vec![pat, pmt];
        data.extend(self.gops.iter().skip(i).flat_map(|g| g.parts.iter().cloned()));
        Some(Piece { data, from: self.gops[i].at })
    }
}

pub type SharedRing = Arc<Mutex<TsRing>>;

pub fn lock_ring(r: &SharedRing) -> MutexGuard<'_, TsRing> {
    r.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `background` work must never compete with the live encoder.
fn command(ffmpeg: &str, background: bool) -> Command {
    let nice = Path::new("/usr/bin/nice");
    let mut cmd = if background && cfg!(unix) && nice.exists() {
        let mut c = Command::new(nice);
        c.args(["-n", "19", ffmpeg]);
        c
    } else {
        Command::new(ffmpeg)
    };
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000 | if background { 0x40 } else { 0 }); // no window; idle priority
    cmd.kill_on_drop(true);
    cmd
}

async fn run_ffmpeg(ffmpeg: &str, args: &[String], input: Vec<Bytes>, background: bool) -> Result<(), String> {
    let mut child = command(ffmpeg, background)
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(args)
        .stdin(if input.is_empty() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ffmpeg failed to start: {e}"))?;
    let (stdin, stderr) = (child.stdin.take(), child.stderr.take());
    let feed = async {
        if let Some(mut w) = stdin {
            for b in &input {
                if w.write_all(b).await.is_err() {
                    break;
                }
            }
            let _ = w.shutdown().await;
        }
    };
    let errors = async {
        let mut out = Vec::new();
        if let Some(mut r) = stderr {
            let _ = r.read_to_end(&mut out).await;
        }
        out
    };
    let work = async { tokio::join!(feed, errors, child.wait()) };
    let Ok(((), err, status)) = tokio::time::timeout(Duration::from_secs(180), work).await else {
        return Err("ffmpeg took too long".into()); // dropping the child kills it
    };
    let status = status.map_err(|e| e.to_string())?;
    if status.success() {
        return Ok(());
    }
    let text = slice_last_units(&String::from_utf8_lossy(&err), 400);
    let text = text.trim();
    Err(if text.is_empty() {
        format!("ffmpeg exited ({})", status.code().map_or_else(|| "null".into(), |c| c.to_string()))
    } else {
        text.to_string()
    })
}

fn strings(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| (*s).to_string()).collect()
}

/// 1080x1920 for Shorts and Reels: the whole picture stays visible over a blurred copy of itself.
fn vertical_args(input: &Path, output: &Path) -> Vec<String> {
    let (input, output) = (input.display().to_string(), output.display().to_string());
    strings(&[
        "-i",
        &input,
        "-filter_complex",
        "[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=1080:1920,setsar=1[bg];[b]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]",
        "-map",
        "[v]",
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "21",
        "-threads",
        "2",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        &output,
    ])
}

/// Vertical versions are encoded one at a time across all studios, in order.
static RENDER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub created_at: f64,
    pub seconds: f64,
    /// Public file paths; vertical is null while it is still rendering, or when it failed.
    pub url: String,
    pub vertical: Option<String>,
}

pub enum ClipEvent {
    Changed(Vec<Clip>),
    Log(String),
}

struct Pending {
    title: String,
    rank: u8,
    since: f64,
    timer: AbortHandle,
}

pub struct Clips {
    studio: String,
    dir: PathBuf,
    ffmpeg: String,
    pub ring: SharedRing,
    list: tokio::sync::Mutex<Option<Vec<Clip>>>,
    pending: Mutex<Option<Pending>>,
    /// clips being cut or rendered: the room stays loaded so that only one copy writes the index
    working: AtomicUsize,
    notify: Box<dyn Fn(ClipEvent) + Send + Sync>,
}

struct Working<'a>(&'a AtomicUsize);

impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn clips_dir(cfg: &Config) -> PathBuf {
    cfg.data_dir.join("clips")
}

impl Clips {
    pub fn new(cfg: &Config, studio: &str, notify: impl Fn(ClipEvent) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            studio: studio.into(),
            dir: clips_dir(cfg).join(studio),
            ffmpeg: cfg.ffmpeg_path.clone(),
            ring: SharedRing::default(),
            list: tokio::sync::Mutex::default(),
            pending: Mutex::default(),
            working: AtomicUsize::new(0),
            notify: Box::new(notify),
        })
    }

    pub fn busy(&self) -> bool {
        self.working.load(Ordering::SeqCst) > 0 || self.pending().is_some()
    }

    fn work(&self) -> Working<'_> {
        self.working.fetch_add(1, Ordering::SeqCst);
        Working(&self.working)
    }

    fn pending(&self) -> MutexGuard<'_, Option<Pending>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn file(&self, id: &str, vertical: bool) -> PathBuf {
        self.dir.join(format!("{id}{}.mp4", if vertical { "-v" } else { "" }))
    }

    /// The saved list, without clips whose files are gone.
    async fn read(&self) -> Vec<Clip> {
        let saved: Vec<Clip> = tokio::fs::read(self.dir.join("index.json"))
            .await
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        saved
            .into_iter()
            .filter(|c| self.file(&c.id, false).is_file())
            .map(|mut c| {
                c.vertical = c.vertical.filter(|_| self.file(&c.id, true).is_file());
                c
            })
            .collect()
    }

    pub async fn all(&self) -> Vec<Clip> {
        let mut list = self.list.lock().await;
        if list.is_none() {
            *list = Some(self.read().await);
        }
        list.clone().unwrap_or_default()
    }

    /// Change the list and save it; the list lock is held throughout, so saves never cross.
    async fn update(&self, change: impl FnOnce(&mut Vec<Clip>) -> bool) -> Result<bool, String> {
        let mut guard = self.list.lock().await;
        if guard.is_none() {
            *guard = Some(self.read().await);
        }
        let list = guard.get_or_insert_default();
        if !change(list) {
            return Ok(false);
        }
        let tmp = self.dir.join(format!("index.{}.tmp", new_token()));
        let json = serde_json::to_vec(list).map_err(|e| e.to_string())?;
        tokio::fs::write(&tmp, json).await.map_err(|e| e.to_string())?;
        tokio::fs::rename(&tmp, self.dir.join("index.json")).await.map_err(|e| e.to_string())?;
        (self.notify)(ClipEvent::Changed(list.clone()));
        Ok(true)
    }

    pub fn on_events(self: &Arc<Self>, events: &[CricketEvent]) {
        for e in events {
            let rank = rank(&e.kind);
            if rank == 0 {
                continue;
            }
            let who = || {
                let ball = e.ball.as_ref().map(|b| b.short.clone());
                e.player.clone().or(ball).unwrap_or_default()
            };
            let title = match e.kind.as_str() {
                "SIX" => format!("Six: {}", who()),
                "WICKET" => format!("Wicket: {}", who()),
                _ => e.title.clone(),
            };
            let title = slice_units(&title, 80);
            let mut pending = self.pending();
            // a six that brings up a hundred is one clip, named after the bigger moment
            if let Some(p) = pending.as_mut() {
                if rank > p.rank {
                    p.title = title;
                    p.rank = rank;
                }
                continue;
            }
            let me = self.clone();
            let timer = tokio::spawn(async move {
                tokio::time::sleep(AFTER).await;
                me.flush();
            })
            .abort_handle();
            *pending = Some(Pending {
                title,
                rank,
                since: now_ms() - BEFORE_MS,
                timer,
            });
        }
    }

    /// Write the clip that is waiting for its last seconds.
    pub fn flush(self: &Arc<Self>) {
        let Some(p) = self.pending().take() else { return };
        let me = self.clone();
        // cut now: when the show is ending, the recording is about to be cleared
        let piece = lock_ring(&self.ring).cut(p.since);
        self.working.fetch_add(1, Ordering::SeqCst); // released by the task below
        let job = tokio::spawn(async move {
            let _working = Working(&me.working);
            if let Err(e) = me.make(p.title.clone(), "event", piece).await {
                (me.notify)(ClipEvent::Log(format!("clip \"{}\" failed: {e}", p.title)));
            }
        });
        drop(job);
        p.timer.abort();
    }

    /// The ball was undone.
    pub fn cancel(&self) {
        if let Some(p) = self.pending().take() {
            p.timer.abort();
        }
    }

    pub async fn take(self: &Arc<Self>, seconds: f64) -> Result<Clip, String> {
        let piece = lock_ring(&self.ring).cut(now_ms() - seconds * 1000.0);
        self.make(format!("Clip {}", chrono::Local::now().format("%H:%M")), "manual", piece).await
    }

    async fn make(self: &Arc<Self>, title: String, kind: &str, piece: Option<Piece>) -> Result<Clip, String> {
        let _working = self.work();
        let piece = piece.ok_or("Nothing recorded yet. Clips work while you are live.")?;
        let id = new_token(); // unguessable: the file link works for anyone who has it
        let file = self.file(&id, false);
        let now = now_ms();
        tokio::fs::create_dir_all(&self.dir).await.map_err(|e| e.to_string())?;
        let mut args = strings(&["-fflags", "+genpts+discardcorrupt", "-f", "mpegts", "-i", "pipe:0", "-c", "copy"]);
        args.extend(strings(&["-bsf:a", "aac_adtstoasc", "-avoid_negative_ts", "make_zero"]));
        args.extend(strings(&["-movflags", "+faststart"]));
        args.push(file.display().to_string());
        if let Err(e) = run_ffmpeg(&self.ffmpeg, &args, piece.data, false).await {
            let _ = tokio::fs::remove_file(&file).await;
            return Err(e);
        }
        let clip = Clip {
            url: format!("/clips/{}/{id}.mp4", self.studio),
            id,
            title,
            kind: kind.into(),
            created_at: now,
            seconds: round((now - piece.from) / 1000.0).max(1.0),
            vertical: None,
        };
        let mut old = Vec::new();
        self.update(|list| {
            list.retain(|c| c.id != clip.id);
            list.insert(0, clip.clone());
            old = list.split_off(list.len().min(MAX_CLIPS));
            true
        })
        .await?;
        for c in old {
            self.erase(&c.id).await;
        }
        let (me, c) = (self.clone(), clip.clone());
        self.working.fetch_add(1, Ordering::SeqCst); // released by the task below
        tokio::spawn(async move {
            let _working = Working(&me.working);
            me.render_vertical(&c).await;
        });
        Ok(clip)
    }

    async fn render_vertical(&self, clip: &Clip) {
        let _turn = RENDER.lock().await;
        if !self.all().await.iter().any(|c| c.id == clip.id) {
            return; // deleted while waiting
        }
        let out = self.file(&clip.id, true);
        let done = run_ffmpeg(&self.ffmpeg, &vertical_args(&self.file(&clip.id, false), &out), Vec::new(), true).await;
        let saved = match done {
            Ok(()) => {
                self.update(|list| match list.iter_mut().find(|c| c.id == clip.id) {
                    Some(c) => {
                        c.vertical = Some(format!("/clips/{}/{}-v.mp4", self.studio, clip.id));
                        true
                    }
                    None => false,
                })
                .await
            }
            Err(e) => Err(e),
        };
        if let Err(e) = &saved {
            (self.notify)(ClipEvent::Log(format!("vertical clip \"{}\" failed: {e}", clip.title)));
        }
        if saved != Ok(true) {
            let _ = tokio::fs::remove_file(&out).await;
        }
    }

    async fn erase(&self, id: &str) {
        for vertical in [false, true] {
            let _ = tokio::fs::remove_file(self.file(id, vertical)).await;
        }
    }

    pub async fn remove(&self, id: &str) -> Result<(), String> {
        // only ids on the list are touched, so a made-up id can't reach other files
        let had = self
            .update(|list| {
                let n = list.len();
                list.retain(|c| c.id != id);
                list.len() < n
            })
            .await?;
        if had {
            self.erase(id).await;
        }
        Ok(())
    }
}

/// Delete clips older than CLIP_KEEP_DAYS, for every studio.
pub async fn sweep(cfg: &Config) {
    let keep = Duration::from_secs_f64(cfg.clip_keep_days.max(0.0) * 86_400.0);
    let root = clips_dir(cfg);
    let _ = tokio::task::spawn_blocking(move || {
        let Ok(studios) = std::fs::read_dir(root) else { return };
        for f in studios.flatten().filter_map(|d| std::fs::read_dir(d.path()).ok()).flatten().flatten() {
            let path = f.path();
            let old = f
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| SystemTime::now().duration_since(t).is_ok_and(|age| age > keep));
            if old && path.extension().is_some_and(|e| e == "mp4") {
                let _ = std::fs::remove_file(path);
            }
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use cricstudio_engine::media::encoder_args;

    fn event(kind: &str, title: &str) -> CricketEvent {
        CricketEvent {
            kind: kind.into(),
            match_key: "m".into(),
            ball: None,
            title: title.into(),
            subtitle: None,
            value: None,
            player: Some("Asha".into()),
            ts: 0.0,
        }
    }

    fn temp_config() -> (Config, PathBuf) {
        let dir = std::env::temp_dir().join(format!("cs-rust-clips-{}", crate::crypto::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config::load().unwrap();
        cfg.data_dir.clone_from(&dir);
        (cfg, dir)
    }

    #[test]
    fn a_misaligned_stream_is_dropped() {
        let mut r = TsRing::default();
        r.push(Bytes::from(vec![1u8; 376]), 0.0);
        assert!(r.cut(0.0).is_none());
    }

    #[test]
    fn the_buffer_stays_bounded_and_cuts_at_keyframes() {
        let packet = |pid: u16, key: bool| {
            let mut p = vec![0u8; PACKET];
            p[0] = 0x47;
            p[1] = (pid >> 8) as u8 | if key { 0x40 } else { 0 };
            p[2] = pid as u8;
            if key {
                p[3] = 0x20;
                p[4] = 1;
                p[5] = 0x40;
            }
            p
        };
        let mut r = TsRing::default();
        r.push([packet(0, false), packet(PID_PMT, false)].concat().into(), 0.0);
        for s in 0..200 {
            let gop = [packet(PID_VIDEO, true), packet(PID_VIDEO, false)].concat();
            // split in the middle of a packet
            r.push(Bytes::copy_from_slice(&gop[..100]), f64::from(s) * 1000.0);
            r.push(Bytes::copy_from_slice(&gop[100..]), f64::from(s) * 1000.0);
        }
        assert!(r.gops.len() <= 62, "{} seconds kept", r.gops.len());
        assert_eq!(r.bytes, r.gops.iter().map(|g| g.bytes).sum::<usize>());
        let cut = r.cut(190_500.0).unwrap();
        assert_eq!(cut.from, 190_000.0);
        assert_eq!(cut.data.iter().map(Bytes::len).sum::<usize>(), 2 * PACKET + 10 * 2 * PACKET);
    }

    #[tokio::test]
    async fn moments_that_belong_together_are_one_clip() {
        let (cfg, dir) = temp_config();
        let c = Clips::new(&cfg, "st", |_| {});
        c.on_events(&[event("BALL", "x"), event("SIX", "SIX!"), event("MILESTONE_BAT", "CENTURY! Asha")]);
        assert_eq!(c.pending().as_ref().unwrap().title, "CENTURY! Asha");
        c.cancel(); // undone
        assert!(!c.busy());
        c.on_events(&[event("WICKET", "WICKET!")]);
        assert_eq!(c.pending().as_ref().unwrap().title, "Wicket: Asha");
        c.cancel();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Uses the exact arguments of the live encoder, with a timestamp offset as after a restart.
    #[tokio::test]
    async fn cuts_a_playable_clip_and_a_vertical_version() {
        use std::process::Command as Sync;
        let (cfg, dir) = temp_config();
        if Sync::new(&cfg.ffmpeg_path).arg("-version").output().is_err() {
            eprintln!("skipped: no ffmpeg");
            return;
        }
        let src = dir.join("src.webm");
        let ok = Sync::new(&cfg.ffmpeg_path)
            .args("-v error -f lavfi -i testsrc=s=640x360:r=30:d=6 -f lavfi -i sine=d=6 -c:v libvpx -deadline realtime -cpu-used 8 -c:a libopus".split(' '))
            .arg(&src)
            .status()
            .unwrap();
        assert!(ok.success());
        let mut args = encoder_args(5000.0, 4500.0, 160.0, "ultrafast", false);
        for a in &mut args {
            if a == "pipe:0" {
                *a = src.display().to_string();
            }
        }
        let ts = Sync::new(&cfg.ffmpeg_path).args(&args).output().unwrap().stdout;
        assert!(ts.len() > 100_000);

        let log = Arc::new(Mutex::new(Vec::new()));
        let l = log.clone();
        let c = Clips::new(&cfg, "st", move |e| {
            if let ClipEvent::Log(s) = e {
                l.lock().unwrap().push(s);
            }
        });
        let now = now_ms();
        for (i, part) in ts.chunks(50_001).enumerate() {
            let at = now - 6000.0 + (i * 50_001) as f64 / ts.len() as f64 * 6000.0;
            lock_ring(&c.ring).push(Bytes::copy_from_slice(part), at);
        }
        let clip = c.take(2.0).await.unwrap();
        let probe = |id: &str, vertical: bool| {
            let tool = cfg.ffmpeg_path.replace("ffmpeg", "ffprobe");
            let out = Sync::new(tool)
                .args("-v error -show_streams -show_format -of json".split(' '))
                .arg(c.file(id, vertical))
                .output()
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap()
        };
        let p = probe(&clip.id, false);
        let secs: f64 = p["format"]["duration"].as_str().unwrap().parse().unwrap();
        assert!((1.8..5.0).contains(&secs), "{secs}");
        let mut codecs: Vec<_> = p["streams"].as_array().unwrap().iter().map(|s| s["codec_name"].as_str().unwrap()).collect();
        codecs.sort_unstable();
        assert_eq!(codecs, ["aac", "h264"]);
        while c.busy() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(*log.lock().unwrap(), Vec::<String>::new());
        let v = probe(&clip.id, true);
        let v = v["streams"].as_array().unwrap().iter().find(|s| s["codec_type"] == "video").unwrap().clone();
        assert_eq!((v["width"].as_u64(), v["height"].as_u64()), (Some(1080), Some(1920)));
        let reopened = Clips::new(&cfg, "st", |_| {}).all().await;
        assert!(reopened.len() == 1 && reopened[0].vertical.is_some(), "read back after a restart");
        c.remove("../../secret").await.unwrap();
        c.remove(&clip.id).await.unwrap();
        assert!(!c.file(&clip.id, false).exists() && !c.file(&clip.id, true).exists());
        assert!(c.all().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
