//! Manual scoring (port of `cricket-engine/src/manual.ts`). The match is a list of actions; the score
//! is always recomputed by replaying them, so undo is exact and a reload can never disagree.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::js::{self, num_str, round, slice_units, to_number};
use crate::normalize::{ball_label, balls_to_overs, build_over_summaries};
use crate::types::*;

const BPO: f64 = 6.0;
const MAX_ACTIONS: usize = 3000;
const KINDS: [&str; 6] = ["bowled", "caught", "lbw", "stumped", "run out", "hit wicket"];
const EXTRAS: [&str; 4] = ["wide", "noball", "bye", "legbye"];

pub fn manual_key(studio: &str) -> String {
    format!("manual:{studio}")
}

pub fn is_manual_key(key: &str) -> bool {
    key.starts_with("manual:")
}

/// Text typed by a person: no angle brackets, single spaces, bounded.
pub fn clean_name(v: &Value, max: usize) -> String {
    let s = js::str_of(v).replace(['<', '>'], "");
    slice_units(js::trim(&js::collapse_ws(&s)), max)
}

fn plural(n: f64, w: &str) -> String {
    format!("{} {w}{}", num_str(n), if n == 1.0 { "" } else { "s" })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Player {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ManualTeam {
    pub name: String,
    pub abbr: String,
    pub color: String,
    pub players: Vec<Player>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualSetup {
    pub title: String,
    pub venue: String,
    pub overs: u32,
    /// players per side; all out at one fewer wicket
    pub side: u32,
    pub teams: [ManualTeam; 2],
    pub batting_first: usize,
    pub toss_winner: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Wicket {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub out: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fielder: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ScoreAction {
    Start {
        striker: String,
        non_striker: String,
        bowler: String,
    },
    Ball {
        /// off the bat, or the byes/leg-byes, or the runs taken on top of a wide's own run
        runs: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extra: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wicket: Option<Wicket>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<f64>,
    },
    Batter {
        id: String,
    },
    Bowler {
        id: String,
    },
    Swap,
    Retire {
        who: String,
    },
    EndInnings,
    Abandon,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualMatch {
    pub setup: ManualSetup,
    pub actions: Vec<ScoreAction>,
    pub created_at: f64,
}

/// What the scoring pad shows. `n` is the log length: actions carry it so a retry can't count twice.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScorerView {
    pub studio_name: String,
    pub n: usize,
    pub on_air: bool,
    pub setup: Option<ManualSetup>,
    pub detail: Option<MatchDetail>,
    pub needs: Option<&'static str>,
    pub striker: Option<String>,
    pub non_striker: Option<String>,
    pub bowler: Option<String>,
    pub batting_team: usize,
    pub can_bat: Vec<String>,
    pub can_bowl: Vec<String>,
    pub this_over: Vec<String>,
    pub last: String,
}

fn int(v: Option<&Value>, lo: u32, hi: u32, what: &str) -> Result<u32, String> {
    let n = to_number(v);
    if n.fract() != 0.0 || !(f64::from(lo)..=f64::from(hi)).contains(&n) {
        return Err(format!("{what} must be between {lo} and {hi}"));
    }
    Ok(n as u32)
}

fn is_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
}

fn parse_team(t: &Value, i: usize, side: u32) -> Result<ManualTeam, String> {
    let name = clean_name(&t["name"], 40);
    if name.is_empty() {
        return Err(format!("Enter a name for team {}", i + 1));
    }
    let words: Vec<&str> = name.split(' ').collect();
    let auto: String = if words.len() > 1 {
        words.iter().filter_map(|w| w.chars().next()).collect()
    } else {
        name.clone()
    };
    let typed = clean_name(&t["abbr"], 4);
    let abbr = if typed.is_empty() { slice_units(&auto, 3) } else { typed }.to_uppercase();
    let mut names: Vec<String> = t["players"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|p| clean_name(js::first(&[&p["name"], p]), 40))
                .filter(|n| !n.is_empty())
                .take(15)
                .collect()
        })
        .unwrap_or_default();
    for n in names.len()..side as usize {
        // non-breaking space: graphics that show only the surname keep it whole
        names.push(format!("{abbr}\u{a0}{}", n + 1));
    }
    let side_letter = if i == 1 { 'b' } else { 'a' };
    Ok(ManualTeam {
        name,
        abbr,
        color: t["color"]
            .as_str()
            .filter(|c| is_color(c))
            .unwrap_or(if i == 1 { "#d93025" } else { "#1a73e8" })
            .to_string(),
        players: names
            .into_iter()
            .enumerate()
            .map(|(n, name)| Player {
                id: format!("{side_letter}{}", n + 1),
                name,
            })
            .collect(),
    })
}

/// Validate what a scorer typed; short squads are filled up so scoring can start without every name.
pub fn parse_setup(raw: &Value) -> Result<ManualSetup, String> {
    let side = match raw.get("side").filter(|v| !v.is_null()) {
        Some(v) => int(Some(v), 2, 11, "Players per side")?,
        None => 11,
    };
    let title = clean_name(&raw["title"], 60);
    let overs = int(raw.get("overs"), 1, 50, "Overs")?;
    let which = |v: &Value| match v.as_f64() {
        Some(0.0) => Some(0),
        Some(1.0) => Some(1),
        _ => None,
    };
    Ok(ManualSetup {
        title: if title.is_empty() { "Local match".into() } else { title },
        venue: clean_name(&raw["venue"], 60),
        overs,
        side,
        teams: [parse_team(&raw["teams"][0], 0, side)?, parse_team(&raw["teams"][1], 1, side)?],
        batting_first: which(&raw["battingFirst"]).unwrap_or(0),
        toss_winner: which(&raw["tossWinner"]),
    })
}

struct Bat {
    line: BatterLine,
    out: bool,
}

struct Bowl {
    line: BowlerLine,
    legal: f64,
    over_conceded: f64,
}

struct Inn {
    number: f64,
    team: usize,
    runs: f64,
    wickets: f64,
    legal: f64,
    target: f64,
    closed: bool,
    bat: Vec<Bat>,
    bowl: Vec<Bowl>,
    extras: Extras,
    striker: Option<String>,
    non_striker: Option<String>,
    bowler: Option<String>,
    prev_bowler: Option<String>,
    over_runs: f64,
    over_balls: Vec<String>,
    stand: RunsBalls,
}

#[derive(Default)]
pub struct ManualState {
    innings: Vec<Inn>,
    pub balls: Vec<Ball>,
    pub state: &'static str,
    pub result: String,
    winner: Option<usize>,
    pub last: String,
}

impl ManualState {
    pub fn innings_closed(&self) -> bool {
        self.innings.last().is_some_and(|i| i.closed)
    }

    pub fn first_innings_runs(&self) -> f64 {
        self.innings.first().map_or(0.0, |i| i.runs)
    }
}

fn team_id(t: usize) -> &'static str {
    if t == 1 { "m-b" } else { "m-a" }
}

fn available(setup: &ManualSetup, i: &Inn) -> Vec<String> {
    setup.teams[i.team]
        .players
        .iter()
        .filter(|p| {
            let id = Some(&p.id);
            !i.bat.iter().any(|b| b.line.id == p.id && b.out) && id != i.striker.as_ref() && id != i.non_striker.as_ref()
        })
        .map(|p| p.id.clone())
        .collect()
}

impl ManualSetup {
    fn name_of(&self, id: &str) -> &str {
        self.teams.iter().flat_map(|t| &t.players).find(|p| p.id == id).map_or("", |p| p.name.as_str())
    }

    fn in_team(&self, team: usize, id: &str) -> bool {
        self.teams[team].players.iter().any(|p| p.id == id)
    }

    fn limit(&self) -> f64 {
        f64::from(self.overs) * BPO
    }
}

impl Inn {
    fn add_batter(&mut self, setup: &ManualSetup, id: &str) -> Result<(), String> {
        if !setup.in_team(self.team, id) {
            return Err("Pick a player from the batting side".into());
        }
        let at = self.bat.iter().position(|b| b.line.id == id);
        if let Some(b) = at.map(|n| &self.bat[n]).filter(|b| b.out) {
            return Err(format!("{} is already out", b.line.name));
        }
        if self.striker.as_deref() == Some(id) || self.non_striker.as_deref() == Some(id) {
            return Err("That player is already batting".into());
        }
        match at {
            Some(n) => self.bat[n].line.dismissal = "not out".into(), // back after retiring hurt
            None => self.bat.push(Bat {
                line: BatterLine {
                    id: id.into(),
                    name: setup.name_of(id).into(),
                    position: self.bat.len() as f64 + 1.0,
                    dismissal: "not out".into(),
                    not_out: true,
                    batted: true,
                    ..BatterLine::default()
                },
                out: false,
            }),
        }
        Ok(())
    }

    fn set_bowler(&mut self, setup: &ManualSetup, id: &str) -> Result<(), String> {
        if !setup.in_team(1 - self.team, id) {
            return Err("Pick a player from the bowling side".into());
        }
        if self.prev_bowler.as_deref() == Some(id) {
            return Err(format!("{} bowled the last over", setup.name_of(id)));
        }
        if !self.bowl.iter().any(|b| b.line.id == id) {
            self.bowl.push(Bowl {
                line: BowlerLine {
                    id: id.into(),
                    name: setup.name_of(id).into(),
                    ..BowlerLine::default()
                },
                legal: 0.0,
                over_conceded: 0.0,
            });
        }
        self.bowler = Some(id.into());
        Ok(())
    }

    fn end(&mut self, who: &str) -> &mut Option<String> {
        if who == "nonStriker" { &mut self.non_striker } else { &mut self.striker }
    }
}

fn close(s: &mut ManualState, setup: &ManualSetup) {
    let first = s.innings[0].runs;
    let Some(i) = s.innings.last_mut() else { return };
    i.closed = true;
    if i.number == 1.0 {
        return;
    }
    s.state = "post";
    if i.runs >= i.target {
        s.winner = Some(i.team);
        s.result = format!(
            "{} won by {}",
            setup.teams[i.team].name,
            plural(f64::from(setup.side) - 1.0 - i.wickets, "wicket")
        );
    } else if i.runs == first {
        s.result = "Match tied".into();
    } else {
        s.winner = Some(1 - i.team);
        s.result = format!("{} won by {}", setup.teams[1 - i.team].name, plural(first - i.runs, "run"));
    }
}

fn check_ball(n: f64, extra: Option<&str>, wicket: Option<&Wicket>) -> Result<(), String> {
    let err = |m: &str| Err(m.to_string());
    if n.fract() != 0.0 || !(0.0..=7.0).contains(&n) {
        return err("Runs must be between 0 and 7");
    }
    if extra.is_some_and(|e| !EXTRAS.contains(&e)) {
        return err("Unknown extra");
    }
    let byes = matches!(extra, Some("bye" | "legbye"));
    if byes && n == 0.0 && wicket.is_none() {
        return err("Byes need at least one run");
    }
    let Some(w) = wicket else { return Ok(()) };
    if !KINDS.contains(&w.kind.as_str()) {
        return err("Unknown wicket type");
    }
    let run_out = w.kind == "run out";
    if extra == Some("noball") && !run_out {
        return err("Only a run out is possible on a no ball");
    }
    if extra == Some("wide") && !["run out", "stumped", "hit wicket"].contains(&w.kind.as_str()) {
        return Err(format!("A batter can't be {} off a wide", w.kind));
    }
    if byes && !run_out {
        return err("Only a run out is possible on byes");
    }
    if !run_out && n != 0.0 {
        return err("Runs only count with a run out");
    }
    Ok(())
}

fn dismissal_text(w: &Wicket, bowler: &str) -> String {
    let f = clean_name(&w.fielder.as_deref().map_or(Value::Null, Value::from), 40);
    let or = |d: &str| if f.is_empty() { d.to_string() } else { f.clone() };
    match w.kind.as_str() {
        "bowled" => format!("b {bowler}"),
        "caught" if f == bowler => format!("c & b {bowler}"),
        "caught" => format!("c {} b {bowler}", or("fielder")),
        "lbw" => format!("lbw b {bowler}"),
        "stumped" => format!("st {} b {bowler}", or("keeper")),
        "run out" if f.is_empty() => "run out".into(),
        "run out" => format!("run out ({f})"),
        _ => format!("hit wicket b {bowler}"),
    }
}

fn snap(b: &BatterLine) -> BallBatter {
    BallBatter {
        id: b.id.clone(),
        name: b.name.clone(),
        runs: b.runs,
        balls: b.balls,
        fours: b.fours,
        sixes: b.sixes,
    }
}

fn deliver(s: &mut ManualState, setup: &ManualSetup, n: f64, extra: Option<&str>, wicket: Option<&Wicket>, ts: f64) -> Result<(), String> {
    let limit = setup.limit();
    let seq = s.balls.len() as f64 + 1.0;
    let Some(i) = s.innings.last_mut() else { return Ok(()) };
    let (Some(on_strike), Some(other)) = (i.striker.clone(), i.non_striker.clone()) else {
        return Err("Pick the next batter first".into());
    };
    let Some(bowling) = i.bowler.clone() else {
        return Err("Pick the bowler first".into());
    };
    check_ball(n, extra, wicket)?;
    let at = |id: &str| i.bat.iter().position(|b| b.line.id == id);
    let (Some(st), Some(non), Some(bw_at)) = (at(&on_strike), at(&other), i.bowl.iter().position(|b| b.line.id == bowling)) else {
        return Err("Pick the next batter first".into());
    };
    let legal = !matches!(extra, Some("wide" | "noball"));
    let bat_runs = if matches!(extra, None | Some("noball")) { n } else { 0.0 };
    let total = n + if legal { 0.0 } else { 1.0 };

    let b = &mut i.bat[st].line;
    if extra != Some("wide") {
        b.balls += 1.0;
    }
    b.runs += bat_runs;
    // runs completed before a run out were run, so they are never a boundary
    if wicket.is_none() && bat_runs == 4.0 {
        b.fours += 1.0;
    }
    if wicket.is_none() && bat_runs == 6.0 {
        b.sixes += 1.0;
    }
    b.sr = if b.balls == 0.0 { 0.0 } else { round(b.runs / b.balls * 10000.0) / 100.0 };

    let bw = &mut i.bowl[bw_at];
    match extra {
        Some("wide") => {
            i.extras.wides += total;
            bw.line.wides += total;
        }
        Some("noball") => {
            i.extras.noballs += 1.0;
            bw.line.noballs += 1.0;
        }
        Some("bye") => i.extras.byes += n,
        Some("legbye") => i.extras.legbyes += n,
        _ => {}
    }
    i.extras.total += total - bat_runs;
    i.runs += total;
    i.over_runs += total;
    i.stand.runs += total;
    let conceded = if matches!(extra, Some("bye" | "legbye")) { 0.0 } else { total };
    bw.line.conceded += conceded;
    bw.over_conceded += conceded;
    if legal {
        i.legal += 1.0;
        bw.legal += 1.0;
        i.stand.balls += 1.0;
        if total == 0.0 {
            bw.line.dots += 1.0;
        }
    }

    let mut out = None;
    let mut dismissal = String::new();
    if let Some(w) = wicket {
        let who = if w.kind == "run out" && w.out.as_deref() == Some("nonStriker") {
            non
        } else {
            st
        };
        dismissal = dismissal_text(w, &bw.line.name);
        let b = &mut i.bat[who];
        b.out = true;
        b.line.not_out = false;
        b.line.dismissal.clone_from(&dismissal);
        i.wickets += 1.0;
        if w.kind != "run out" {
            bw.line.wickets += 1.0;
        }
        out = Some(who);
    }

    let over_done = legal && i.legal % BPO == 0.0;
    if over_done && bw.over_conceded == 0.0 {
        bw.line.maidens += 1.0;
    }
    bw.line.overs = balls_to_overs(bw.legal, BPO);
    bw.line.econ = if bw.legal == 0.0 {
        0.0
    } else {
        round(bw.line.conceded / bw.legal * 600.0) / 100.0
    };

    let kind = match (wicket, extra) {
        (Some(_), _) => "out",
        (None, Some(e)) => e,
        _ if n == 0.0 => "dot",
        _ if n == 4.0 => "four",
        _ if n == 6.0 => "six",
        _ => "run",
    };
    let label = ball_label(kind, if extra == Some("noball") { n } else { total }, bat_runs);
    i.over_balls.push(label.clone());
    let what = match (wicket, extra) {
        (Some(_), _) if n != 0.0 => format!("OUT, {dismissal}, {}", plural(n, "run")),
        (Some(_), _) => format!("OUT, {dismissal}"),
        (None, Some("wide")) if total > 1.0 => format!("{} wides", num_str(total)),
        (None, Some("wide")) => "wide".into(),
        (None, Some("noball")) if n != 0.0 => format!("no ball, {}", plural(n, "run")),
        (None, Some("noball")) => "no ball".into(),
        (None, Some("bye")) => plural(n, "bye"),
        (None, Some(_)) => plural(n, "leg bye"),
        _ if n == 0.0 => "no run".into(),
        _ if n == 4.0 => "FOUR".into(),
        _ if n == 6.0 => "SIX".into(),
        _ => plural(n, "run"),
    };
    let bowler = BallBowler {
        id: bw.line.id.clone(),
        name: bw.line.name.clone(),
        overs: bw.line.overs,
        conceded: bw.line.conceded,
        wickets: bw.line.wickets,
        maidens: bw.line.maidens,
    };
    let short = format!("{} to {}, {what}", bowler.name, i.bat[st].line.name);
    let gone = out.map(|o| &i.bat[o].line);
    s.balls.push(Ball {
        id: format!("m{}", num_str(seq)),
        seq,
        innings: i.number,
        over: balls_to_overs(i.legal, BPO),
        over_number: ((i.legal - if legal { 1.0 } else { 0.0 }) / BPO).floor() + 1.0,
        ball_in_over: if over_done { BPO } else { i.legal % BPO },
        kind: kind.into(),
        runs: total,
        bat_runs,
        is_wicket: wicket.is_some(),
        label,
        short: short.clone(),
        text: short.clone(),
        batting_team_id: team_id(i.team).into(),
        batting_team_abbr: setup.teams[i.team].abbr.clone(),
        innings_runs: i.runs,
        innings_wickets: i.wickets,
        run_rate: if i.legal == 0.0 { 0.0 } else { round(i.runs / i.legal * 600.0) / 100.0 },
        remaining_balls: limit - i.legal,
        ball_limit: limit,
        target: i.target,
        over_runs: i.over_runs,
        over_complete: over_done,
        batsman: Some(snap(&i.bat[st].line)),
        non_striker: Some(snap(&i.bat[non].line)),
        bowler: Some(bowler),
        dismissal_text: gone.map(|o| {
            format!(
                "{} {dismissal} {} ({}b {}x4 {}x6)",
                o.name,
                num_str(o.runs),
                num_str(o.balls),
                num_str(o.fours),
                num_str(o.sixes)
            )
        }),
        dismissal_type: wicket.map(|w| w.kind.clone()),
        out_batter: gone.filter(|o| o.id != on_strike).map(|o| OutBatter {
            id: o.id.clone(),
            name: o.name.clone(),
        }),
        ts,
    });
    s.last = short;

    if n % 2.0 == 1.0 {
        std::mem::swap(&mut i.striker, &mut i.non_striker);
    }
    if let Some(o) = out {
        if i.striker.as_deref() == Some(i.bat[o].line.id.as_str()) {
            i.striker = None;
        } else {
            i.non_striker = None;
        }
        i.stand = RunsBalls::default();
    }
    if over_done {
        std::mem::swap(&mut i.striker, &mut i.non_striker);
        i.prev_bowler = i.bowler.take();
        i.over_runs = 0.0;
        i.bowl[bw_at].over_conceded = 0.0;
    }
    let chased = i.target != 0.0 && i.runs >= i.target;
    if chased || i.wickets >= f64::from(setup.side) - 1.0 || i.legal >= limit || (out.is_some() && available(setup, i).is_empty()) {
        close(s, setup);
    } else if over_done {
        i.over_balls.clear();
    }
    Ok(())
}

fn apply(s: &mut ManualState, m: &ManualMatch, a: &ScoreAction) -> Result<(), String> {
    let setup = &m.setup;
    if s.state == "post" {
        return Err("The match is over".into());
    }
    let is_open = s.innings.last().is_some_and(|i| !i.closed);
    if let ScoreAction::Start { striker, non_striker, bowler } = a {
        if is_open {
            return Err("This innings has already started".into());
        }
        let number = s.innings.len() + 1;
        let mut i = Inn {
            number: number as f64,
            team: if number == 1 { setup.batting_first } else { 1 - setup.batting_first },
            runs: 0.0,
            wickets: 0.0,
            legal: 0.0,
            target: if number == 2 { s.innings[0].runs + 1.0 } else { 0.0 },
            closed: false,
            bat: Vec::new(),
            bowl: Vec::new(),
            extras: Extras::default(),
            striker: None,
            non_striker: None,
            bowler: None,
            prev_bowler: None,
            over_runs: 0.0,
            over_balls: Vec::new(),
            stand: RunsBalls::default(),
        };
        i.add_batter(setup, striker)?;
        i.striker = Some(striker.clone());
        i.add_batter(setup, non_striker)?;
        i.non_striker = Some(non_striker.clone());
        i.set_bowler(setup, bowler)?;
        s.innings.push(i);
        s.state = "in";
        s.last = format!("Innings {number} started");
        return Ok(());
    }
    if *a == ScoreAction::Abandon {
        s.state = "post";
        s.result = "Match abandoned".into();
        s.last.clone_from(&s.result);
        return Ok(());
    }
    let Some(i) = s.innings.last_mut().filter(|_| is_open) else {
        return Err("Pick the opening batters and bowler first".into());
    };
    match a {
        ScoreAction::Batter { id } => {
            if i.striker.is_some() && i.non_striker.is_some() {
                return Err("Two batters are already in".into());
            }
            i.add_batter(setup, id)?;
            if i.striker.is_none() {
                i.striker = Some(id.clone());
            } else {
                i.non_striker = Some(id.clone());
            }
            s.last = format!("{} comes in", setup.name_of(id));
        }
        ScoreAction::Bowler { id } => {
            if i.bowler.is_some() {
                return Err("This over has a bowler".into());
            }
            i.set_bowler(setup, id)?;
            s.last = format!("{} to bowl", setup.name_of(id));
        }
        ScoreAction::Swap => {
            std::mem::swap(&mut i.striker, &mut i.non_striker);
            s.last = "Batters swapped ends".into();
        }
        ScoreAction::Retire { who } => {
            let Some(id) = i.end(who).take() else {
                return Err("No batter there".into());
            };
            if let Some(b) = i.bat.iter_mut().find(|b| b.line.id == id) {
                b.line.dismissal = "retired hurt".into();
            }
            i.stand = RunsBalls::default();
            let done = available(setup, i).is_empty();
            s.last = format!("{} retired hurt", setup.name_of(&id));
            if done {
                close(s, setup);
            }
        }
        ScoreAction::EndInnings => {
            s.last = format!("Innings {} ended", num_str(i.number));
            close(s, setup);
        }
        ScoreAction::Ball { runs, extra, wicket, ts } => {
            deliver(s, setup, *runs, extra.as_deref(), wicket.as_ref(), ts.unwrap_or(m.created_at))?;
        }
        ScoreAction::Start { .. } | ScoreAction::Abandon => {}
    }
    Ok(())
}

/// Apply every action in order. Fails with a message for the scorer when one isn't possible.
pub fn replay_manual(m: &ManualMatch) -> Result<ManualState, String> {
    let mut s = ManualState {
        state: "pre",
        ..ManualState::default()
    };
    for a in &m.actions {
        apply(&mut s, m, a)?;
    }
    Ok(s)
}

/// Keep only known fields: the list is stored and replayed for the whole match.
fn parse_action(a: &Value, now: f64) -> Result<ScoreAction, String> {
    let text = |k: &str| a.get(k).map_or_else(|| "undefined".to_string(), js::to_string);
    let some = |v: &Value| js::truthy(v).then(|| js::to_string(v));
    Ok(match a["t"].as_str() {
        Some("ball") => ScoreAction::Ball {
            // a number typed as text is refused, as in the original
            runs: a["runs"].as_f64().unwrap_or(f64::NAN),
            extra: some(&a["extra"]),
            wicket: js::truthy(&a["wicket"]).then(|| {
                let w = &a["wicket"];
                Wicket {
                    kind: js::str_of(&w["kind"]),
                    out: (w["out"].as_str() == Some("nonStriker")).then(|| "nonStriker".into()),
                    fielder: js::truthy(&w["fielder"]).then(|| clean_name(&w["fielder"], 40)),
                }
            }),
            ts: Some(now),
        },
        Some("start") => ScoreAction::Start {
            striker: text("striker"),
            non_striker: text("nonStriker"),
            bowler: text("bowler"),
        },
        Some("batter") => ScoreAction::Batter { id: text("id") },
        Some("bowler") => ScoreAction::Bowler { id: text("id") },
        Some("retire") => ScoreAction::Retire {
            who: if a["who"].as_str() == Some("nonStriker") { "nonStriker" } else { "striker" }.into(),
        },
        Some("swap") => ScoreAction::Swap,
        Some("endInnings") => ScoreAction::EndInnings,
        Some("abandon") => ScoreAction::Abandon,
        _ => return Err("Unknown action".into()),
    })
}

/// Check and append one action. The match is unchanged when it fails.
pub fn apply_action(m: &mut ManualMatch, a: &Value, now: f64) -> Result<ManualState, String> {
    if m.actions.len() >= MAX_ACTIONS {
        return Err("This match log is full".into());
    }
    m.actions.push(parse_action(a, now)?);
    let result = replay_manual(m);
    if result.is_err() {
        m.actions.pop();
    }
    result
}

pub fn manual_detail(studio: &str, m: &ManualMatch, s: &ManualState, now: f64) -> MatchDetail {
    let setup = &m.setup;
    let limit = setup.limit();
    let cur = s.innings.last();
    let count = s.innings.len();
    let innings: Vec<Innings> = s
        .innings
        .iter()
        .enumerate()
        .map(|(n, i)| {
            let (over_summaries, fow) = build_over_summaries(&s.balls, i.number);
            Innings {
                number: i.number,
                team_id: team_id(i.team).into(),
                team_abbr: setup.teams[i.team].abbr.clone(),
                team_name: setup.teams[i.team].name.clone(),
                runs: i.runs,
                wickets: i.wickets,
                overs: balls_to_overs(i.legal, BPO),
                target: i.target,
                ball_limit: limit,
                is_current: n + 1 == count,
                description: if i.closed { "complete" } else { "" }.into(),
                batting: i.bat.iter().map(|b| b.line.clone()).collect(),
                bowling: i.bowl.iter().map(|b| b.line.clone()).collect(),
                extras: i.extras.clone(),
                fow,
                over_summaries,
            }
        })
        .collect();
    let teams: Vec<TeamInfo> = setup
        .teams
        .iter()
        .enumerate()
        .map(|(n, t)| TeamInfo {
            id: team_id(n).into(),
            name: t.name.clone(),
            abbr: t.abbr.clone(),
            logo: None,
            color: t.color.clone(),
            score: s
                .innings
                .iter()
                .filter(|i| i.team == n)
                .map(|i| {
                    format!(
                        "{}/{} ({}/{} ov)",
                        num_str(i.runs),
                        num_str(i.wickets),
                        num_str(balls_to_overs(i.legal, BPO)),
                        setup.overs
                    )
                })
                .collect(),
            home_away: if n == 1 { "away" } else { "home" }.into(),
            winner: s.winner == Some(n),
            squad: t
                .players
                .iter()
                .map(|p| SquadPlayer {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    role: "Player".into(),
                    ..SquadPlayer::default()
                })
                .collect(),
        })
        .collect();
    let need = cur.filter(|i| s.state == "in" && i.number == 2.0 && !i.closed).map(|i| RunsBalls {
        runs: (i.target - i.runs).max(0.0),
        balls: limit - i.legal,
    });
    let name = |t: usize| setup.teams[t].name.as_str();
    let summary = match (cur, need) {
        _ if !s.result.is_empty() => s.result.clone(),
        (Some(i), Some(n)) => format!("{} need {} from {}", name(i.team), plural(n.runs, "run"), plural(n.balls, "ball")),
        (Some(i), None) if i.closed => format!("Innings break: {} need {} to win", name(1 - i.team), num_str(i.runs + 1.0)),
        (Some(i), None) => format!("{} batting", name(i.team)),
        _ => "Match starting soon".into(),
    };
    let last = innings.last();
    let bowling = cur.and_then(|i| i.bowler.as_ref().or(i.prev_bowler.as_ref()));
    MatchDetail {
        key: manual_key(studio),
        id: studio.into(),
        league_id: "manual".into(),
        title: format!("{} v {}", name(0), name(1)),
        series: setup.title.clone(),
        description: format!("{}-over match", setup.overs),
        venue: setup.venue.clone(),
        toss: setup.toss_winner.map_or_else(String::new, |t| {
            format!(
                "{} won the toss and chose to {}",
                name(t),
                if t == setup.batting_first { "bat" } else { "bowl" }
            )
        }),
        start_date: None,
        state: s.state.into(),
        status_text: match s.state {
            "pre" => "Starting soon",
            "post" => "Result",
            _ if s.innings_closed() => "Innings break",
            _ => "Live",
        }
        .into(),
        summary,
        teams,
        current_innings: cur.map_or(0.0, |i| i.number),
        batting_team_id: cur.map(|i| team_id(i.team).into()),
        recent_balls: s.balls[s.balls.len().saturating_sub(60)..].to_vec(),
        current_batters: cur
            .into_iter()
            .flat_map(|i| [&i.striker, &i.non_striker])
            .flatten()
            .filter_map(|id| last?.batting.iter().find(|b| b.id == *id).cloned())
            .collect(),
        current_bowler: bowling.and_then(|id| last?.bowling.iter().find(|b| b.id == *id).cloned()),
        partnership: cur.map_or_else(RunsBalls::default, |i| i.stand),
        crr: cur.filter(|i| i.legal != 0.0).map_or(0.0, |i| round(i.runs / i.legal * 600.0) / 100.0),
        rrr: need.map(|n| if n.balls == 0.0 { 0.0 } else { round(n.runs / n.balls * 600.0) / 100.0 }),
        need,
        notes: Vec::new(),
        last_updated: now,
        is_demo: None,
        innings,
    }
}

pub fn scorer_view(studio: &str, studio_name: &str, m: Option<&ManualMatch>, on_air: bool, now: f64) -> ScorerView {
    let base = ScorerView {
        studio_name: studio_name.into(),
        on_air,
        ..ScorerView::default()
    };
    let Some((m, s)) = m.and_then(|m| Some((m, replay_manual(m).ok()?))) else {
        return base;
    };
    let cur = s.innings.last();
    let open = cur.filter(|i| !i.closed);
    // between innings the "batting team" is the one about to bat
    let batting_team = match (open, cur) {
        (Some(i), _) => i.team,
        (None, Some(i)) => 1 - i.team,
        _ => m.setup.batting_first,
    };
    let over = s.state == "post";
    let ids = |t: usize| m.setup.teams[t].players.iter().map(|p| p.id.clone());
    ScorerView {
        n: m.actions.len(),
        setup: Some(m.setup.clone()),
        detail: Some(manual_detail(studio, m, &s, now)),
        needs: match open {
            _ if over => None,
            None => Some("start"),
            Some(i) if i.striker.is_none() || i.non_striker.is_none() => Some("batter"),
            Some(i) if i.bowler.is_none() => Some("bowler"),
            _ => None,
        },
        striker: open.and_then(|i| i.striker.clone()),
        non_striker: open.and_then(|i| i.non_striker.clone()),
        bowler: open.and_then(|i| i.bowler.clone()),
        batting_team,
        can_bat: match open {
            _ if over => Vec::new(),
            Some(i) => available(&m.setup, i),
            None => ids(batting_team).collect(),
        },
        can_bowl: if over {
            Vec::new()
        } else {
            let prev = open.and_then(|i| i.prev_bowler.clone());
            ids(1 - batting_team).filter(|id| Some(id) != prev.as_ref()).collect()
        },
        this_over: open.map_or_else(Vec::new, |i| i.over_balls.clone()),
        last: s.last,
        ..base
    }
}

/// Which option a chat message votes for: "2", "#2", "!vote 2", or the option's own name.
/// Anything else is ordinary chat, so "2 wickets needed" is not a vote.
pub fn parse_vote(text: &str, options: &[String]) -> Option<usize> {
    let lower = js::trim(text).to_lowercase();
    let t = lower
        .strip_prefix('!')
        .unwrap_or(&lower)
        .strip_prefix("vote")
        .filter(|r| r.starts_with(js::is_js_ws))
        .map_or(lower.as_str(), |r| r.trim_start_matches(js::is_js_ws));
    let digit = t.strip_prefix('#').unwrap_or(t).trim_end_matches(['.', '!']);
    if let [d @ b'0'..=b'9'] = digit.as_bytes() {
        return usize::from(d - b'0').checked_sub(1).filter(|i| *i < options.len());
    }
    options.iter().position(|o| js::trim(o).to_lowercase() == t)
}
