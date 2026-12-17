//! Local listening stats (counted by the page, see "Local stats" in app.js), kept in
//! %APPDATA%\Cloudwave\stats-<account>.json.
//!
//! The page only ever sends what it counted since its last save, and this adds that to the file.
//! So nothing can wind the totals back: not a second Cloudwave page that loaded an older copy, not
//! a save that raced another one, and not a file that couldn't be read for a moment (that is an
//! error to retry, never "no stats yet").

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_TRACKS: usize = 3000;
const MAX_ARTISTS: usize = 1500;
const MAX_DAYS: usize = 400;
const YEARS: usize = 2;
const YEAR_TRACKS: usize = 1500;
const YEAR_ARTISTS: usize = 800;
/// Larger than any real count or millisecond total, and still exact in JavaScript.
const MAX_NUM: f64 = 9.0e15;

#[derive(Serialize, Default, Clone, Debug, PartialEq)]
pub struct Track {
    n: u64,
    ms: u64,
    t: String,
    a: String,
    u: String,
    art: String,
}

#[derive(Serialize, Default, Clone, Debug, PartialEq)]
pub struct Artist {
    n: u64,
    ms: u64,
    name: String,
    av: String,
}

#[derive(Serialize, Default, Clone, Debug, PartialEq)]
pub struct Year {
    from: u64,
    ms: u64,
    plays: u64,
    tracks: BTreeMap<String, [u64; 2]>,
    artists: BTreeMap<String, [u64; 2]>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Stats {
    v: u8,
    #[serde(skip)]
    batch: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    receipts: Vec<String>,
    since: u64,
    #[serde(rename = "appMs")]
    app_ms: u64,
    #[serde(rename = "listenMs")]
    listen_ms: u64,
    plays: u64,
    days: BTreeMap<String, u64>,
    tracks: BTreeMap<String, Track>,
    artists: BTreeMap<String, Artist>,
    years: BTreeMap<String, Year>,
}

fn num(v: Option<&Value>) -> u64 {
    match v.and_then(Value::as_f64) {
        Some(x) if x.is_finite() && x >= 0.0 => x.min(MAX_NUM).round() as u64,
        _ => 0,
    }
}

fn text(v: Option<&Value>, max: usize) -> String {
    v.and_then(Value::as_str).map(|s| s.chars().take(max).collect()).unwrap_or_default()
}

fn is_id(k: &str) -> bool {
    (1..=20).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_digit())
}

fn is_day(k: &str) -> bool {
    let b = k.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn is_year(k: &str) -> bool {
    k.len() == 4 && k.bytes().all(|b| b.is_ascii_digit())
}

fn entries(v: Option<&Value>) -> impl Iterator<Item = (&String, &Value)> {
    v.and_then(Value::as_object).into_iter().flatten()
}

fn pairs(v: Option<&Value>) -> BTreeMap<String, [u64; 2]> {
    entries(v)
        .filter(|(k, _)| is_id(k))
        .filter_map(|(k, p)| p.as_array().map(|a| (k.clone(), [num(a.first()), num(a.get(1))])))
        .collect()
}

impl Stats {
    pub fn blank(now_ms: u64) -> Stats {
        Stats {
            v: 1,
            batch: String::new(),
            receipts: Vec::new(),
            since: now_ms,
            app_ms: 0,
            listen_ms: 0,
            plays: 0,
            days: BTreeMap::new(),
            tracks: BTreeMap::new(),
            artists: BTreeMap::new(),
            years: BTreeMap::new(),
        }
    }

    /// Reads stats (a saved file or what the page sent) field by field, the way the page does:
    /// anything odd is dropped. None if it isn't stats at all.
    pub fn parse(x: &Value) -> Option<Stats> {
        if x.get("v").and_then(Value::as_u64) != Some(1) {
            return None;
        }
        let mut s = Stats::blank(num(x.get("since")));
        s.batch = text(x.get("batch"), 64);
        if let Some(ids) = x["receipts"].as_array() {
            s.receipts = ids.iter().take(128).map(|id| text(Some(id), 64)).collect();
        }
        s.app_ms = num(x.get("appMs"));
        s.listen_ms = num(x.get("listenMs"));
        s.plays = num(x.get("plays"));
        s.days = entries(x.get("days")).filter(|(k, _)| is_day(k)).map(|(k, v)| (k.clone(), num(Some(v)))).collect();
        s.tracks = entries(x.get("tracks"))
            .filter(|(k, v)| is_id(k) && v.is_object())
            .map(|(k, v)| {
                let u = text(v.get("u"), 20);
                let t = Track { n: num(v.get("n")), ms: num(v.get("ms")), t: text(v.get("t"), 200), a: text(v.get("a"), 100), u: if is_id(&u) { u } else { String::new() }, art: text(v.get("art"), 400) };
                (k.clone(), t)
            })
            .collect();
        s.artists = entries(x.get("artists"))
            .filter(|(k, v)| is_id(k) && v.is_object())
            .map(|(k, v)| (k.clone(), Artist { n: num(v.get("n")), ms: num(v.get("ms")), name: text(v.get("name"), 100), av: text(v.get("av"), 400) }))
            .collect();
        s.years = entries(x.get("years"))
            .filter(|(k, v)| is_year(k) && v.is_object())
            .map(|(k, v)| (k.clone(), Year { from: num(v.get("from")), ms: num(v.get("ms")), plays: num(v.get("plays")), tracks: pairs(v.get("tracks")), artists: pairs(v.get("artists")) }))
            .collect();
        Some(s)
    }

    // Persist the receipt and totals in the same atomic file replacement.
    pub fn add_once(&mut self, d: &Stats) -> bool {
        if !d.batch.is_empty() {
            if self.receipts.contains(&d.batch) { return false; }
            self.receipts.insert(0, d.batch.clone());
            self.receipts.truncate(128);
        }
        self.add(d);
        true
    }

    /// Adds what the page counted since its last save. Names and pictures come from the newer one.
    pub fn add(&mut self, d: &Stats) {
        if self.since == 0 || (d.since > 0 && d.since < self.since && self.app_ms == 0 && self.listen_ms == 0) {
            self.since = d.since;
        }
        self.app_ms = self.app_ms.saturating_add(d.app_ms);
        self.listen_ms = self.listen_ms.saturating_add(d.listen_ms);
        self.plays = self.plays.saturating_add(d.plays);
        for (k, v) in &d.days {
            let e = self.days.entry(k.clone()).or_default();
            *e = e.saturating_add(*v);
        }
        for (k, v) in &d.tracks {
            let e = self.tracks.entry(k.clone()).or_default();
            e.n = e.n.saturating_add(v.n);
            e.ms = e.ms.saturating_add(v.ms);
            if !v.t.is_empty() {
                (e.t, e.a, e.u, e.art) = (v.t.clone(), v.a.clone(), v.u.clone(), v.art.clone());
            }
        }
        for (k, v) in &d.artists {
            let e = self.artists.entry(k.clone()).or_default();
            e.n = e.n.saturating_add(v.n);
            e.ms = e.ms.saturating_add(v.ms);
            if !v.name.is_empty() {
                (e.name, e.av) = (v.name.clone(), v.av.clone());
            }
        }
        for (y, v) in &d.years {
            let e = self.years.entry(y.clone()).or_default();
            e.from = match (e.from, v.from) {
                (0, f) | (f, 0) => f,
                (a, b) => a.min(b),
            };
            e.ms = e.ms.saturating_add(v.ms);
            e.plays = e.plays.saturating_add(v.plays);
            for (dst, src) in [(&mut e.tracks, &v.tracks), (&mut e.artists, &v.artists)] {
                for (k, p) in src {
                    let q = dst.entry(k.clone()).or_default();
                    q[0] = q[0].saturating_add(p[0]);
                    q[1] = q[1].saturating_add(p[1]);
                }
            }
        }
        self.prune();
    }

    /// Keeps the file small: the most-listened songs and artists, the last 400 days, two years.
    fn prune(&mut self) {
        fn keep_top<V>(m: &mut BTreeMap<String, V>, max: usize, ms: impl Fn(&V) -> u64) {
            if m.len() <= max {
                return;
            }
            let mut by: Vec<(u64, String)> = m.iter().map(|(k, v)| (ms(v), k.clone())).collect();
            by.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            for (_, k) in by.into_iter().skip(max) {
                m.remove(&k);
            }
        }
        keep_top(&mut self.tracks, MAX_TRACKS, |t| t.ms);
        keep_top(&mut self.artists, MAX_ARTISTS, |a| a.ms);
        while self.days.len() > MAX_DAYS {
            self.days.pop_first();
        }
        while self.years.len() > YEARS {
            self.years.pop_first();
        }
        for y in self.years.values_mut() {
            keep_top(&mut y.tracks, YEAR_TRACKS, |p| p[1]);
            keep_top(&mut y.artists, YEAR_ARTISTS, |p| p[1]);
        }
    }

    pub fn to_json(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retry_after_restart_counts_once() {
        let mut s = Stats::blank(1);
        let mut d = delta(100, "42", 80, 1);
        d.batch = "first".into();
        assert!(s.add_once(&d));
        let mut s = Stats::parse(&serde_json::from_slice(&s.to_json()).unwrap()).unwrap();
        assert!(!s.add_once(&d));
        assert_eq!(s.plays, 1);
        d.batch = "second".into();
        assert!(s.add_once(&d));
        assert_eq!(s.plays, 2);
    }

    fn delta(app: u64, track: &str, ms: u64, plays: u64) -> Stats {
        Stats::parse(&json!({
            "v": 1, "since": 500, "appMs": app, "listenMs": ms, "plays": plays,
            "days": { "2026-12-08": ms },
            "tracks": { track: { "n": plays, "ms": ms, "t": "Song", "a": "Artist", "u": "42", "art": "" } },
            "artists": { "42": { "n": plays, "ms": ms, "name": "Artist", "av": "" } },
            "years": { "2026": { "from": 900, "ms": ms, "plays": plays, "tracks": { track: [plays, ms] }, "artists": { "42": [plays, ms] } } }
        }))
        .unwrap()
    }

    #[test]
    fn adds_instead_of_replacing() {
        let mut s = Stats::blank(100);
        s.add(&delta(1000, "7", 60_000, 1));
        // a second page (or a retried save) adds its own counts on top; nothing is lost
        s.add(&delta(500, "7", 30_000, 1));
        s.add(&delta(0, "8", 10_000, 0));
        assert_eq!(s.since, 100);
        assert_eq!((s.app_ms, s.listen_ms, s.plays), (1500, 100_000, 2));
        assert_eq!(s.days["2026-12-08"], 100_000);
        assert_eq!((s.tracks["7"].n, s.tracks["7"].ms), (2, 90_000));
        assert_eq!(s.tracks["8"].ms, 10_000);
        assert_eq!((s.artists["42"].n, s.artists["42"].ms), (2, 100_000));
        let y = &s.years["2026"];
        assert_eq!((y.from, y.ms, y.plays, y.tracks["7"], y.artists["42"]), (900, 100_000, 2, [2, 90_000], [2, 100_000]));
    }

    #[test]
    fn year_keeps_its_earliest_start() {
        let mut s = Stats::blank(100);
        s.add(&delta(0, "7", 1, 0));
        let mut later = delta(0, "7", 1, 0);
        later.years.get_mut("2026").unwrap().from = 5000;
        s.add(&later);
        assert_eq!(s.years["2026"].from, 900);
    }

    #[test]
    fn drops_what_is_not_stats() {
        assert!(Stats::parse(&json!({})).is_none());
        assert!(Stats::parse(&json!({ "v": 2 })).is_none());
        assert!(Stats::parse(&json!([1, 2])).is_none());
        let s = Stats::parse(&json!({
            "v": 1, "appMs": -5, "listenMs": "x", "plays": 1e300,
            "days": { "nope": 1, "2026-12-08": 3 },
            "tracks": { "abc": { "ms": 1 }, "9": "x", "10": { "ms": 2, "u": "not-an-id", "t": "ok" } },
            "years": { "26": {}, "2026": { "tracks": { "1": [1, 2], "x": [1, 1], "2": "no" } } }
        }))
        .unwrap();
        assert_eq!((s.app_ms, s.listen_ms, s.plays), (0, 0, MAX_NUM as u64));
        assert_eq!(s.days.len(), 1);
        assert_eq!(s.tracks.len(), 1);
        assert_eq!((s.tracks["10"].ms, s.tracks["10"].u.as_str(), s.tracks["10"].t.as_str()), (2, "", "ok"));
        assert_eq!(s.years.len(), 1);
        assert_eq!(s.years["2026"].tracks.len(), 1);
    }

    #[test]
    fn prunes_to_limits() {
        let mut s = Stats::blank(1);
        let mut d = Stats::blank(1);
        for i in 0..(MAX_TRACKS + 50) {
            d.tracks.insert(i.to_string(), Track { ms: i as u64, ..Default::default() });
        }
        for day in 1..=28 {
            for m in 1..=12 {
                for y in [2024, 2025, 2026] {
                    d.days.insert(format!("{y}-{m:02}-{day:02}"), 1);
                }
            }
        }
        for y in ["2023", "2024", "2025", "2026"] {
            d.years.insert(y.into(), Year::default());
        }
        s.add(&d);
        assert_eq!(s.tracks.len(), MAX_TRACKS);
        assert!(!s.tracks.contains_key("0") && s.tracks.contains_key(&(MAX_TRACKS + 49).to_string()));
        assert_eq!(s.days.len(), MAX_DAYS);
        assert!(s.days.contains_key("2026-12-28") && !s.days.contains_key("2024-01-01"));
        assert_eq!(s.years.keys().collect::<Vec<_>>(), ["2025", "2026"]);
    }

    #[test]
    fn round_trips_through_json() {
        let mut s = Stats::blank(100);
        s.add(&delta(1000, "7", 60_000, 1));
        let back = Stats::parse(&serde_json::from_slice(&s.to_json()).unwrap()).unwrap();
        assert_eq!(back, s);
    }
}
