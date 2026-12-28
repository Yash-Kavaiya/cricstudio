//! The hand-scored match of one studio: applies actions and produces the updates a live feed would.

use std::sync::Arc;

use cricstudio_engine::js::{now_ms, num_str};
use cricstudio_engine::manual::{
    ManualMatch, ManualState, ScorerView, apply_action, clean_name, manual_detail, manual_key, parse_setup, replay_manual, scorer_view,
};
use cricstudio_engine::{CricketEvent, EventDetector, MatchDetail};
use serde_json::Value;

const STALE: &str = "The score changed on another phone. Check it and tap again.";

pub struct ScoreUpdate {
    pub detail: Arc<MatchDetail>,
    pub events: Vec<CricketEvent>,
    pub undone: bool,
}

#[derive(Debug)]
pub struct ScoreError {
    pub message: String,
    pub stale: bool,
}

impl From<String> for ScoreError {
    fn from(message: String) -> Self {
        Self { message, stale: false }
    }
}

impl From<&str> for ScoreError {
    fn from(m: &str) -> Self {
        m.to_string().into()
    }
}

pub struct ManualScoring {
    studio: String,
    pub game: Option<ManualMatch>,
    detector: EventDetector,
}

type Scored = Result<ScoreUpdate, ScoreError>;

impl ManualScoring {
    pub fn new(studio: &str, saved: &Value) -> Self {
        let game = if saved.is_null() {
            None
        } else {
            serde_json::from_value::<ManualMatch>(saved.clone())
                .map_err(|e| e.to_string())
                .and_then(|m| replay_manual(&m).map(|_| m))
                .map_err(|e| tracing::warn!("[scoring] {studio}: saved match can't be read: {e}"))
                .ok()
        };
        let mut me = Self {
            studio: studio.into(),
            game,
            detector: EventDetector::new(manual_key(studio)),
        };
        me.prime();
        me
    }

    fn state(&self) -> Option<ManualState> {
        self.game.as_ref().and_then(|m| replay_manual(m).ok())
    }

    fn prime(&mut self) {
        self.detector = EventDetector::new(manual_key(&self.studio));
        let s = self.state();
        self.detector.prime(s.as_ref().map_or(&[], |s| &s.balls), s.as_ref().map_or("pre", |s| s.state));
    }

    pub fn title(&self) -> Option<String> {
        let t = &self.game.as_ref()?.setup.teams;
        Some(format!("{} v {}", t[0].name, t[1].name))
    }

    pub fn detail(&self) -> Option<Arc<MatchDetail>> {
        let s = self.state()?;
        Some(Arc::new(manual_detail(&self.studio, self.game.as_ref()?, &s, now_ms())))
    }

    pub fn view(&self, studio_name: &str, on_air: bool) -> ScorerView {
        scorer_view(&self.studio, studio_name, self.game.as_ref(), on_air, now_ms())
    }

    fn update(&self, events: Vec<CricketEvent>, undone: bool) -> Scored {
        let detail = self.detail().ok_or("Set up the match first")?;
        Ok(ScoreUpdate { detail, events, undone })
    }

    /// `replace` must be explicit: a new match wipes the one being scored.
    pub fn create(&mut self, setup: &Value, replace: bool) -> Scored {
        if self.game.is_some() && !replace {
            return Err("A match is already being scored here".into());
        }
        self.game = Some(ManualMatch {
            setup: parse_setup(setup)?,
            actions: Vec::new(),
            created_at: now_ms(),
        });
        self.prime();
        self.update(Vec::new(), false)
    }

    /// `n` = how many actions the scorer had seen; a repeat of a tap that already counted is refused.
    fn at(&mut self, n: &Value) -> Result<&mut ManualMatch, ScoreError> {
        let m = self.game.as_mut().ok_or("Set up the match first")?;
        if n.as_f64() != Some(m.actions.len() as f64) {
            return Err(ScoreError {
                message: STALE.into(),
                stale: true,
            });
        }
        Ok(m)
    }

    pub fn act(&mut self, n: &Value, action: &Value) -> Scored {
        let was_closed = self.state().is_some_and(|s| s.innings_closed());
        let now = now_ms();
        let s = apply_action(self.at(n)?, action, now)?;
        // the feed-based detector only notices an innings break at the next ball; here we know right away
        let mut events = self.detector.process(&s.balls, s.state, now);
        events.retain(|e| e.kind != "INNINGS_END");
        if s.state != "post" && s.innings_closed() && !was_closed {
            events.push(CricketEvent {
                kind: "INNINGS_END".into(),
                match_key: manual_key(&self.studio),
                ball: None,
                title: "Innings Break".into(),
                subtitle: Some(format!("Target {}", num_str(s.first_innings_runs() + 1.0))),
                value: Some(1.0),
                player: None,
                ts: now,
            });
        }
        for e in events.iter_mut().filter(|e| e.kind == "MATCH_END") {
            e.subtitle = Some(s.result.clone());
        }
        self.update(events, false)
    }

    pub fn undo(&mut self, n: &Value) -> Scored {
        if self.at(n)?.actions.pop().is_none() {
            return Err("Nothing to undo".into());
        }
        self.prime();
        self.update(Vec::new(), true)
    }

    pub fn rename(&mut self, id: &Value, name: &Value) -> Scored {
        let m = self.game.as_mut().ok_or("Set up the match first")?;
        let name = clean_name(name, 40);
        if name.is_empty() {
            return Err("Enter a name".into());
        }
        let p = m
            .setup
            .teams
            .iter_mut()
            .flat_map(|t| &mut t.players)
            .find(|p| Some(p.id.as_str()) == id.as_str())
            .ok_or("Unknown player")?;
        p.name = name;
        self.update(Vec::new(), false)
    }
}
