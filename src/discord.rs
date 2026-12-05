//! Discord "Listening to Cloudwave" status, via the local Discord client's IPC pipe
//! (\\.\pipe\discord-ipc-N). Nothing goes over the network from here: the Discord app running on
//! this PC shows the status to your friends.
//!
//! The UI only sends a small description of the current track; every field is validated here and
//! the activity JSON is built here, so the page can't make Discord do anything else.

use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// What Discord should show. `track: None` = connected but nothing playing (status cleared).
#[derive(Clone, PartialEq, Debug)]
pub struct Wanted {
    client_id: String,
    track: Option<Track>,
}

#[derive(Clone, Debug)]
struct Track {
    title: String,
    artist: String,
    url: Option<String>,
    art: Option<String>,
    start_ms: u64,
    end_ms: Option<u64>,
}

// Same song at (nearly) the same position = nothing to update; small timing jitter is ignored.
impl PartialEq for Track {
    fn eq(&self, o: &Self) -> bool {
        let near = |a: u64, b: u64| a.abs_diff(b) < 2000;
        self.title == o.title
            && self.artist == o.artist
            && self.url == o.url
            && self.art == o.art
            && near(self.start_ms, o.start_ms)
            && match (self.end_ms, o.end_ms) {
                (Some(a), Some(b)) => near(a, b),
                (a, b) => a == b,
            }
    }
}

/// Parses a `presence:` message from the UI. `Some(None)` = turn the status off entirely.
pub fn parse(msg: &str) -> Option<Option<Wanted>> {
    let v: Value = serde_json::from_str(msg).ok()?;
    if v.get("on").and_then(Value::as_bool) != Some(true) {
        return Some(None);
    }
    let client_id = v.get("id").and_then(Value::as_str)?.trim();
    if !(15..=21).contains(&client_id.len()) || !client_id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let track = if v.get("playing").and_then(Value::as_bool) == Some(true) {
        let title = text(v.get("title"))?;
        let artist = text(v.get("artist")).unwrap_or_else(|| "SoundCloud".into());
        let url = v.get("url").and_then(Value::as_str).filter(|u| url_ok(u, false)).map(String::from);
        let art = v.get("art").and_then(Value::as_str).filter(|u| url_ok(u, true)).map(String::from);
        let pos = v.get("pos").and_then(Value::as_f64).filter(|p| p.is_finite() && *p >= 0.0).unwrap_or(0.0);
        let dur = v.get("dur").and_then(Value::as_f64).filter(|d| d.is_finite() && *d > 0.0 && *d < 86_400.0);
        let now = now_ms();
        let start_ms = now.saturating_sub((pos * 1000.0) as u64);
        let end_ms = dur.filter(|d| *d >= pos).map(|d| start_ms + (d * 1000.0) as u64);
        Some(Track { title, artist, url, art, start_ms, end_ms })
    } else {
        None
    };
    Some(Some(Wanted { client_id: client_id.to_string(), track }))
}

/// Discord wants 2–128 characters; strip control characters.
fn text(v: Option<&Value>) -> Option<String> {
    let s: String = v?.as_str()?.chars().filter(|c| !c.is_control()).collect();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        return None;
    }
    let mut s: String = s.chars().take(128).collect();
    if s.chars().count() < 2 {
        s.push_str(" ♪");
    }
    Some(s)
}

/// Button links must be soundcloud.com pages; cover art must be on SoundCloud's image CDN.
fn url_ok(u: &str, image: bool) -> bool {
    if u.len() > 256 {
        return false;
    }
    let Ok(p) = url::Url::parse(u) else { return false };
    let host = p.host_str().unwrap_or("");
    p.scheme() == "https"
        && p.port().is_none()
        && p.username().is_empty()
        && if image {
            host.ends_with(".sndcdn.com")
        } else {
            host == "soundcloud.com" || host.ends_with(".soundcloud.com")
        }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Connection state reported to the settings page.
pub type Notify = Box<dyn Fn(String) + Send>;

/// Starts the background thread; send `None` to turn the status off.
pub fn spawn(dir: PathBuf, notify: Notify) -> Sender<Option<Wanted>> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("discord".into())
        .spawn(move || run(rx, dir, notify))
        .expect("discord thread");
    tx
}

// Discord allows about 5 activity updates per 20 s; stay well under it.
const MIN_GAP: Duration = Duration::from_secs(4);
const RETRY: Duration = Duration::from_secs(15);

fn run(rx: Receiver<Option<Wanted>>, dir: PathBuf, notify: Notify) {
    let mut status = String::new();
    let mut report = |s: String| {
        if s != status {
            notify(s.clone());
            status = s;
        }
    };
    let mut wanted: Option<Wanted> = None;
    let mut conn: Option<(File, String)> = None; // pipe + the client id it was opened for
    let mut shown: Option<Option<Track>> = None; // what Discord currently shows (None = unknown)
    let mut last_send = Instant::now() - MIN_GAP;
    let mut next_connect = Instant::now();
    let mut extended_ok = true; // newer activity fields accepted by this Discord build
    let mut logged_missing = false;
    loop {
        // Sleep until there's work: a new message, a rate-limit window ending, or a reconnect try.
        let pending = wanted.as_ref().map(|w| shown.as_ref() != Some(&w.track)).unwrap_or(false);
        let wait = if !pending {
            None
        } else if conn.is_none() {
            Some(next_connect.saturating_duration_since(Instant::now()))
        } else {
            Some((last_send + MIN_GAP).saturating_duration_since(Instant::now()))
        };
        let msg = match wait {
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some(d) if d.is_zero() => Err(RecvTimeoutError::Timeout),
            Some(d) => rx.recv_timeout(d),
        };
        match msg {
            Ok(m) => {
                wanted = m;
                while let Ok(m) = rx.try_recv() {
                    wanted = m; // only the latest state matters
                }
            }
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }

        let Some(w) = wanted.clone() else {
            if conn.take().is_some() {
                shown = None; // closing the pipe makes Discord drop the status
            }
            report("off".into());
            continue;
        };
        if conn.as_ref().map(|(_, id)| id != &w.client_id).unwrap_or(false) {
            conn = None;
            shown = None;
        }
        if conn.is_none() {
            if Instant::now() < next_connect {
                continue;
            }
            match connect(&w.client_id) {
                Ok(f) => {
                    crate::net::append_log(&dir, "discord: connected");
                    logged_missing = false;
                    conn = Some((f, w.client_id.clone()));
                    shown = None;
                    report("connected".into());
                }
                Err(e) => {
                    if !logged_missing {
                        crate::net::append_log(&dir, &format!("discord: not connected ({e})"));
                        logged_missing = true;
                    }
                    report(if e.kind() == std::io::ErrorKind::NotFound { "no_discord".into() } else { format!("error:{e}") });
                    next_connect = Instant::now() + RETRY;
                    continue;
                }
            }
        }
        if shown.as_ref() == Some(&w.track) || Instant::now() < last_send + MIN_GAP {
            continue;
        }
        let (f, _) = conn.as_mut().unwrap();
        last_send = Instant::now();
        let mut res = set_activity(f, w.track.as_ref(), extended_ok);
        if let Ok(false) = res {
            if extended_ok {
                // older Discord builds reject the newer optional fields: retry without them
                extended_ok = false;
                res = set_activity(f, w.track.as_ref(), false);
            }
        }
        match res {
            Ok(true) => {
                shown = Some(w.track.clone());
                report("connected".into());
            }
            Ok(false) => {
                crate::net::append_log(&dir, "discord: status rejected");
                shown = Some(w.track.clone()); // don't retry the same thing in a loop
                report("rejected".into());
            }
            Err(e) => {
                crate::net::append_log(&dir, &format!("discord: connection lost ({e})"));
                conn = None;
                shown = None;
                next_connect = Instant::now() + Duration::from_secs(2);
                report("no_discord".into());
            }
        }
    }
}

fn connect(client_id: &str) -> std::io::Result<File> {
    let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, "Discord isn't running");
    use std::os::windows::fs::OpenOptionsExt;
    // Whatever answers on this pipe may only *identify* Cloudwave, never act as the Windows user
    // (by default a pipe server can impersonate its client). SECURITY_IDENTIFICATION.
    const SECURITY_IDENTIFICATION: u32 = 1 << 16;
    for i in 0..10 {
        let f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(format!(r"\\.\pipe\discord-ipc-{i}"));
        let mut f = match f {
            Ok(f) => f,
            Err(e) => {
                if e.kind() != std::io::ErrorKind::NotFound {
                    last = e;
                }
                continue;
            }
        };
        write_frame(&mut f, 0, &json!({ "v": 1, "client_id": client_id }))?;
        let (op, v) = read_frame(&mut f)?;
        if op == 1 && v.get("evt").and_then(Value::as_str) == Some("READY") {
            return Ok(f);
        }
        let why = v.get("message").and_then(Value::as_str).unwrap_or("handshake refused").chars().take(120).collect::<String>();
        last = std::io::Error::new(std::io::ErrorKind::Other, why);
    }
    Err(last)
}

/// Ok(true) = shown, Ok(false) = Discord rejected the payload, Err = pipe problem.
fn set_activity(f: &mut File, t: Option<&Track>, extended: bool) -> std::io::Result<bool> {
    let activity = t.map(|t| {
        let mut a = json!({
            "type": 2, // "Listening to"
            "details": t.title,
            "state": format!("by {}", t.artist).chars().take(128).collect::<String>(),
            "timestamps": match t.end_ms { Some(e) => json!({ "start": t.start_ms, "end": e }), None => json!({ "start": t.start_ms }) },
            "instance": false,
        });
        if let Some(art) = &t.art {
            a["assets"] = json!({ "large_image": art, "large_text": t.title });
        }
        if let Some(url) = &t.url {
            a["buttons"] = json!([{ "label": "Listen on SoundCloud", "url": url }]);
        }
        if extended {
            // Member list shows "Listening to <song>" instead of "Listening to Cloudwave".
            a["status_display_type"] = json!(2);
            if let Some(url) = &t.url {
                a["details_url"] = json!(url);
            }
        }
        a
    });
    let nonce = format!("{:x}", now_ms() ^ ((std::process::id() as u64) << 20));
    write_frame(f, 1, &json!({ "cmd": "SET_ACTIVITY", "args": { "pid": std::process::id(), "activity": activity }, "nonce": nonce }))?;
    // Replies arrive in order; skip anything that isn't the answer to this command.
    for _ in 0..8 {
        let (op, v) = read_frame(f)?;
        match op {
            2 => return Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "Discord closed the connection")),
            3 => {
                write_frame(f, 4, &v)?; // ping → pong
                continue;
            }
            _ => {}
        }
        if v.get("nonce").and_then(Value::as_str) == Some(nonce.as_str()) {
            return Ok(v.get("evt").and_then(Value::as_str) != Some("ERROR"));
        }
    }
    Ok(false)
}

fn write_frame(f: &mut File, op: u32, v: &Value) -> std::io::Result<()> {
    let body = serde_json::to_vec(v)?;
    let mut buf = Vec::with_capacity(8 + body.len());
    buf.extend_from_slice(&op.to_le_bytes());
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(&body);
    f.write_all(&buf)
}

/// Reads one frame, giving up after 5 s so a stuck Discord can't hang this thread.
fn read_frame(f: &mut File) -> std::io::Result<(u32, Value)> {
    wait_readable(f, Duration::from_secs(5))?;
    let mut hdr = [0u8; 8];
    f.read_exact(&mut hdr)?;
    let op = u32::from_le_bytes(hdr[..4].try_into().unwrap());
    let len = u32::from_le_bytes(hdr[4..].try_into().unwrap()) as usize;
    if len > 64 * 1024 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "oversized frame"));
    }
    let mut body = vec![0u8; len];
    f.read_exact(&mut body)?;
    let v = serde_json::from_slice(&body).unwrap_or(Value::Null);
    Ok((op, v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_validates_input() {
        assert_eq!(parse(r#"{"on":false}"#), Some(None));
        assert_eq!(parse(r#"{"on":true,"id":"abc"}"#), None);
        let w = parse(r#"{"on":true,"id":"123456789012345678","playing":true,"title":"x","artist":"a\u0007b","url":"https://evil.com/","art":"javascript:alert(1)","pos":5,"dur":60}"#).unwrap().unwrap();
        let t = w.track.unwrap();
        assert_eq!(t.title, "x ♪");
        assert_eq!(t.artist, "ab");
        assert!(t.url.is_none() && t.art.is_none());
        assert_eq!(t.end_ms.unwrap() - t.start_ms, 60_000);
        let w = parse(r#"{"on":true,"id":"123456789012345678","playing":true,"title":"Song","url":"https://soundcloud.com/a/b","art":"https://i1.sndcdn.com/artworks-x-t500x500.jpg","pos":0,"dur":0}"#).unwrap().unwrap();
        let t = w.track.unwrap();
        assert!(t.url.is_some() && t.art.is_some() && t.end_ms.is_none());
    }

    /// Needs the Discord app running: a made-up client id must be refused by name.
    #[test]
    #[ignore]
    fn handshake_reaches_discord() {
        let e = connect("100000000000000001").unwrap_err();
        println!("discord said: {e}");
        assert_ne!(e.kind(), std::io::ErrorKind::NotFound, "Discord isn't running");
    }
}

fn wait_readable(f: &File, timeout: Duration) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;
    let end = Instant::now() + timeout;
    loop {
        let mut avail: u32 = 0;
        // SAFETY: valid pipe handle owned by `f`; no buffer is read, only the byte count.
        let ok = unsafe { PeekNamedPipe(f.as_raw_handle() as _, std::ptr::null_mut(), 0, std::ptr::null_mut(), &mut avail, std::ptr::null_mut()) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if avail > 0 {
            return Ok(());
        }
        if Instant::now() >= end {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Discord didn't answer"));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}
