//! Adds up how long and how often each sponsor line was really on screen while the show was live.

use chrono::{Local, TimeZone};
use cricstudio_engine::js;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state::StudioState;

const KEEP_DAYS: usize = 90;
/// Each sponsor line is on screen this long before the next one.
const SPONSOR_MS: f64 = 6000.0;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SponsorRow {
    pub name: String,
    pub seconds: f64,
    pub views: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SponsorDay {
    pub day: String,
    pub rows: Vec<SponsorRow>,
}

#[derive(Default)]
pub struct SponsorLog {
    days: Vec<SponsorDay>,
    showing: Option<String>,
    last: f64,
    pub dirty: bool,
}

fn local_day(t: f64) -> String {
    Local
        .timestamp_millis_opt(t as i64)
        .single()
        .map_or_else(String::new, |d| d.format("%Y-%m-%d").to_string())
}

impl SponsorLog {
    pub fn new(saved: &Value) -> Self {
        Self {
            days: serde_json::from_value(saved.clone()).unwrap_or_default(),
            ..Self::default()
        }
    }

    pub fn tick(&mut self, st: &StudioState, live: bool, now: f64) {
        let lines: Vec<&str> = st.brand["sponsors"]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        let banner = st.banner.as_ref().filter(|b| b["kind"] == "sponsor");
        // a viewer comment takes the banner's place while it is up
        let covered = st.featured.as_ref().is_some_and(js::truthy);
        let name = banner.filter(|_| live && !covered && !lines.is_empty()).map(|b| {
            let shown = (now - js::num(&b["since"])).max(0.0) / SPONSOR_MS;
            lines[shown as usize % lines.len()].to_string()
        });
        // a sleeping laptop or a stalled process must not be billed as airtime
        let elapsed = if self.last == 0.0 { 0.0 } else { (now - self.last).clamp(0.0, 3000.0) };
        self.last = now;
        if let Some(s) = self.showing.take() {
            self.row(now, &s).seconds += elapsed / 1000.0;
            self.dirty = true;
            if name.as_ref() != Some(&s)
                && let Some(n) = &name
            {
                self.row(now, n).views += 1.0;
            }
        } else if let Some(n) = &name {
            self.row(now, n).views += 1.0;
            self.dirty = true;
        }
        self.showing = name;
    }

    fn row(&mut self, now: f64, name: &str) -> &mut SponsorRow {
        let day = local_day(now);
        let d = match self.days.iter().position(|x| x.day == day) {
            Some(i) => i,
            None => {
                self.days.push(SponsorDay { day, rows: Vec::new() });
                let extra = self.days.len().saturating_sub(KEEP_DAYS);
                self.days.drain(..extra);
                self.days.len() - 1
            }
        };
        let rows = &mut self.days[d].rows;
        let r = rows.iter().position(|x| x.name == name).unwrap_or_else(|| {
            rows.push(SponsorRow {
                name: name.into(),
                seconds: 0.0,
                views: 0.0,
            });
            rows.len() - 1
        });
        &mut rows[r]
    }

    /// Also the saved form.
    pub fn report(&self) -> Vec<SponsorDay> {
        let mut days = self.days.clone();
        for r in days.iter_mut().flat_map(|d| &mut d.rows) {
            r.seconds = js::round(r.seconds);
        }
        days
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state(sponsors: &[&str], since: f64) -> StudioState {
        StudioState {
            banner: Some(json!({ "kind": "sponsor", "since": since })),
            brand: json!({ "sponsors": sponsors }),
            ..StudioState::default()
        }
    }

    #[test]
    fn counts_only_time_that_was_really_on_air() {
        let t0 = Local.with_ymd_and_hms(2026, 6, 1, 18, 0, 0).unwrap().timestamp_millis() as f64;
        let mut log = SponsorLog::default();
        let mut s = state(&["Acme", "Bolt"], t0);
        for t in 0..=24 {
            log.tick(&s, true, t0 + f64::from(t) * 1000.0); // two rounds of both
        }
        for t in 25..40 {
            log.tick(&s, false, t0 + f64::from(t) * 1000.0); // not live
        }
        s.featured = Some(json!({}));
        for t in 40..50 {
            log.tick(&s, true, t0 + f64::from(t) * 1000.0); // covered by a comment
        }
        let rep = log.report();
        assert_eq!(rep[0].day, "2026-06-01");
        let rows: Vec<_> = rep[0].rows.iter().map(|r| (r.name.as_str(), r.seconds, r.views)).collect();
        assert_eq!(rows, [("Acme", 13.0, 3.0), ("Bolt", 12.0, 2.0)]);
        assert_eq!(SponsorLog::new(&serde_json::to_value(&rep).unwrap()).report(), rep);
    }

    #[test]
    fn a_stalled_process_is_not_airtime() {
        let mut log = SponsorLog::default();
        let s = state(&["A"], 0.0);
        log.tick(&s, true, 1000.0);
        log.tick(&s, true, 3_601_000.0);
        let total: f64 = log.report().iter().flat_map(|d| &d.rows).map(|r| r.seconds).sum();
        assert_eq!(total, 3.0);
    }
}
