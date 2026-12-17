//! Backend for the UI: serves embedded assets and proxies SoundCloud traffic.
//!
//! Security model
//! - The OAuth token lives only in Rust memory and in a DPAPI-encrypted file; UI JavaScript never sees it.
//! - The UI can only reach `api-v2.soundcloud.com` through `/api`; write methods are limited to an allowlist
//!   (likes / follows). Playlist writes happen only inside the rating logic here.
//! - Media / image proxying only accepts https URLs on SoundCloud CDN hosts.
//! - Every response carries `nosniff`; the page gets a strict CSP (no remote or inline scripts).
//! - Updates: see `update.rs` (fixed GitHub repository, size + SHA-256 verified before install).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use url::Url;
use wry::http::{Request, Response};

type Resp = Response<Cow<'static, [u8]>>;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0";
const API: &str = "https://api-v2.soundcloud.com";
const APP_ORIGIN: &str = "https://app.localhost";

const INDEX_HTML: &str = include_str!("../ui/index.html");
const APP_CSS: &str = include_str!("../ui/app.css");
const APP_JS: &str = include_str!("../ui/app.js");
const TRAY_HTML: &str = include_str!("../ui/tray.html");
const TRAY_JS: &str = include_str!("../ui/tray.js");

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; \
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

pub fn data_dir() -> PathBuf {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir())
        .join("Cloudwave")
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct UserRatings {
    #[serde(default)]
    ratings: BTreeMap<String, u8>,
    #[serde(default)]
    playlists: BTreeMap<String, u64>,
    /// Track ids whose playlist sync failed; retried on the next rating action.
    #[serde(default)]
    unsynced: BTreeSet<u64>,
    /// Duplicate rating playlists whose songs were merged into the real one; ignored from then on.
    #[serde(default)]
    retired: BTreeSet<u64>,
    /// The smart "4★ and up" playlist missed an update; it's rebuilt on the next rating or sync.
    #[serde(default)]
    top_dirty: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct RatingsFile {
    users: BTreeMap<String, UserRatings>,
}

fn read_ratings(path: &Path) -> Result<RatingsFile, &'static str> {
    match std::fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| "Invalid ratings.json. Sync paused to protect your ratings."),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RatingsFile::default()),
        Err(_) => Err("Cannot read ratings.json. Sync paused until the file is accessible."),
    }
}

struct ImgCache {
    map: HashMap<String, (String, Arc<Vec<u8>>)>,
    order: VecDeque<String>,
    bytes: usize,
}

pub struct State {
    agent: ureq::Agent,
    token: RwLock<Option<String>>,
    client_id: RwLock<Option<String>>,
    me: RwLock<Option<Value>>,
    dir: PathBuf,
    init: Mutex<bool>,
    /// Held while fetching a client id; when the last fetch succeeded.
    cid_lock: Mutex<Option<Instant>>,
    rate_lock: Mutex<()>,
    /// One reader or writer at a time for the stats and last-song files.
    file_lock: Mutex<()>,
    img: Mutex<ImgCache>,
    bridge: std::sync::OnceLock<Bridge>,
    renew: std::sync::OnceLock<Renew>,
    /// One silent sign-in at a time.
    renew_lock: Mutex<()>,
    pub update: crate::update::Updater,
}

/// Sends one account-changing request (method, full api-v2 URL, Authorization value, JSON body)
/// from a real soundcloud.com page and returns (status, body). Installed by main.rs.
pub type Bridge = Box<dyn Fn(&str, &str, &str, Option<String>) -> Result<(u16, Vec<u8>), String> + Send + Sync>;

/// Signs in again without asking: opens SoundCloud's own site, hidden, in the sign-in profile, and
/// waits until it has handed over a fresh credential (true) or gave up (false). Installed by main.rs.
pub type Renew = Box<dyn Fn() -> bool + Send + Sync>;

/// A client id fetched this recently is current: a refusal then isn't about it, so don't fetch
/// soundcloud.com and its scripts again (an endpoint that keeps refusing would do that every time).
const CID_FRESH: Duration = Duration::from_secs(5 * 60);

// ---------------------------------------------------------------------------------------------
// helpers

fn resp(status: u16, ctype: &str, body: impl Into<Cow<'static, [u8]>>) -> Resp {
    Response::builder()
        .status(status)
        .header("Content-Type", ctype)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .body(body.into())
        .unwrap()
}

fn json_resp(status: u16, v: &Value) -> Resp {
    resp(status, "application/json; charset=utf-8", serde_json::to_vec(v).unwrap_or_default())
}

fn err(status: u16, msg: &str) -> Resp {
    json_resp(status, &json!({ "error": msg }))
}

fn query_param(req: &Request<Vec<u8>>, key: &str) -> Option<String> {
    let q = req.uri().query()?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn host_of(u: &Url) -> String {
    u.host_str().unwrap_or("").to_ascii_lowercase()
}

/// SoundCloud audio CDN hosts.
fn media_host_ok(u: &Url) -> bool {
    let h = host_of(u);
    u.scheme() == "https"
        && u.port().is_none()
        && (h.ends_with(".sndcdn.com") || h.ends_with(".soundcloud.cloud"))
}

/// SoundCloud image CDN hosts.
/// Playlist title: trimmed, 1–100 chars, no control characters.
fn spotify_embed_playlist(html: &str, id: &str) -> Option<Value> {
    let json = html.split("<script").skip(1).find_map(|script| {
        let (tag, content) = script.split_once('>')?;
        tag.split_ascii_whitespace()
            .any(|attr| matches!(attr, "id=\"__NEXT_DATA__\"" | "id='__NEXT_DATA__'"))
            .then(|| content.split_once("</script>").map(|(data, _)| data))
            .flatten()
    })?;
    let data: Value = serde_json::from_str(json).ok()?;
    let entity = data.pointer("/props/pageProps/state/data/entity")?;
    if entity["uri"].as_str()? != format!("spotify:playlist:{id}") {
        return None;
    }
    let entries = entity["trackList"].as_array()?;
    let items: Vec<_> = entries.iter().map(|item| {
        let title = item["title"].as_str().unwrap_or("");
        if item["uri"].as_str().is_some_and(|uri| uri.starts_with("spotify:track:")) {
            let artist = item["subtitle"].as_str().unwrap_or("");
            let artist = artist.split(",\u{a0}").next().unwrap_or(artist);
            json!({ "track": { "trackName": title, "artistName": artist, "durationMs": item["duration"].as_u64().unwrap_or(0) } })
        } else {
            json!({ "episode": { "episodeName": title } })
        }
    }).collect();
    let name = entity["name"].as_str().or_else(|| entity["title"].as_str()).unwrap_or("Spotify playlist");
    Some(json!({ "playlists": [{ "name": name, "items": items }] }))
}

fn clean_title(s: &str) -> Option<String> {
    let t: String = s.chars().filter(|c| !c.is_control()).collect::<String>().trim().to_string();
    (!t.is_empty() && t.chars().count() <= 100).then_some(t)
}

/// Image type from magic bytes (never from the server's header), limited to formats WebView2 decodes.
fn sniff_image(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.len() > 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.len() > 12 && &b[4..8] == b"ftyp" && (&b[8..12] == b"avif" || &b[8..12] == b"avis") {
        Some("image/avif")
    } else {
        None
    }
}

fn image_host_ok(u: &Url) -> bool {
    u.scheme() == "https" && u.port().is_none() && host_of(u).ends_with(".sndcdn.com")
}

fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The saved stats; Ok(None) if there are none yet. A file that can't be read right now (another
/// program has it open, say) is an error to retry later, never "no stats": answering that with
/// empty stats is how a whole history gets overwritten. A file that isn't stats is kept aside.
fn read_stats(path: &Path) -> Result<Option<crate::stats::Stats>, ()> {
    match std::fs::read(path) {
        Ok(b) => match serde_json::from_slice::<Value>(&b).ok().as_ref().and_then(crate::stats::Stats::parse) {
            Some(s) => Ok(Some(s)),
            None => {
                let aside = path.with_extension(format!("unreadable-{}.json", now_ms() / 1000));
                std::fs::rename(path, aside).map(|_| None).map_err(|_| ())
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

/// The last song as the UI saves it: an object with the track (`t`) and its numeric id.
fn last_ok(v: &Value) -> bool {
    v.get("t").and_then(|t| t.get("id")).map(|id| id.as_u64().is_some() || id.as_str().is_some_and(|s| (1..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))).unwrap_or(false)
}

fn token_chars_ok(t: &str) -> bool {
    (8..=4096).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

/// Normalises a credential to a complete `Authorization` header value. Accepts what SoundCloud's
/// own web app sends (`OAuth <token>` or `Bearer <jwt>`) or a bare legacy token (→ `OAuth`).
/// Anything else (spaces, control chars, other schemes) is rejected so it can't inject headers.
pub fn normalize_auth(s: &str) -> Option<String> {
    let s = s.trim();
    let (scheme, tok) = match s.split_once(' ') {
        Some((a, b)) if a.eq_ignore_ascii_case("oauth") => ("OAuth", b.trim()),
        Some((a, b)) if a.eq_ignore_ascii_case("bearer") => ("Bearer", b.trim()),
        Some(_) => return None,
        None => ("OAuth", s),
    };
    token_chars_ok(tok).then(|| format!("{scheme} {tok}"))
}

pub fn client_id_looks_valid(c: &str) -> bool {
    c.len() == 32 && c.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn find_client_id(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut from = 0;
    while let Some(i) = s[from..].find("client_id") {
        let mut j = from + i + 9;
        while j < b.len() && matches!(b[j], b':' | b'=' | b'"' | b'\'' | b' ') {
            j += 1;
        }
        let k = j + b[j..].iter().take_while(|c| c.is_ascii_alphanumeric()).count();
        if k - j == 32 {
            return Some(s[j..k].to_string());
        }
        from = from + i + 9;
    }
    None
}

/// The UI may only perform these write operations (everything else is read-only).
fn ui_write_allowed(method: &str, path: &str, my_id: Option<u64>) -> bool {
    let p = path.split('?').next().unwrap_or("");
    let seg: Vec<&str> = p.trim_matches('/').split('/').collect();
    let num = |s: &str| !s.is_empty() && s.len() < 24 && s.bytes().all(|b| b.is_ascii_digit());
    let mine = |s: &str| my_id.map(|id| id.to_string() == s).unwrap_or(false);
    match (method, seg.as_slice()) {
        ("PUT" | "DELETE", ["users", u, "track_likes", t]) => mine(u) && num(t),
        ("PUT" | "DELETE", ["users", u, "playlist_likes", t]) => mine(u) && num(t),
        ("POST" | "DELETE", ["me", "followings", u]) => num(u),
        ("PUT" | "DELETE", ["me", "track_reposts", t]) => num(t),
        ("PUT" | "DELETE", ["me", "playlist_reposts", p]) => num(p),
        _ => false,
    }
}

/// Playlist photos are re-encoded by the UI (at most 1200 × 1200 JPEG), so this is generous.
const MAX_ARTWORK: usize = 4 << 20;

/// A whole JPEG: starts with SOI + a marker and ends with EOI.
fn looks_like_jpeg(b: &[u8]) -> bool {
    b.len() > 128 && b.starts_with(&[0xFF, 0xD8, 0xFF]) && b.ends_with(&[0xFF, 0xD9])
}

/// Standard base64 with padding (RFC 4648), for SoundCloud's `image_data`.
fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn path_ok(p: &str) -> bool {
    p.starts_with('/')
        && !p.starts_with("//")
        && p.len() < 4096
        && !p.contains('\\')
        && !p.contains('#')
        && !p.split('?').next().unwrap_or("").contains("..")
        && p.bytes().all(|b| (0x21..0x7f).contains(&b))
}

// ---------------------------------------------------------------------------------------------

impl State {
    pub fn new(dir: PathBuf) -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(45)))
            .timeout_connect(Some(Duration::from_secs(12)))
            .http_status_as_error(false)
            .user_agent(UA)
            .max_redirects(4)
            .build()
            .into();
        State {
            agent,
            token: RwLock::new(None),
            client_id: RwLock::new(None),
            me: RwLock::new(None),
            dir,
            init: Mutex::new(false),
            cid_lock: Mutex::new(None),
            rate_lock: Mutex::new(()),
            file_lock: Mutex::new(()),
            img: Mutex::new(ImgCache { map: HashMap::new(), order: VecDeque::new(), bytes: 0 }),
            bridge: std::sync::OnceLock::new(),
            renew: std::sync::OnceLock::new(),
            renew_lock: Mutex::new(()),
            update: crate::update::Updater::new(),
        }
    }

    pub fn set_bridge(&self, b: Bridge) {
        let _ = self.bridge.set(b);
    }

    pub fn set_renew(&self, r: Renew) {
        let _ = self.renew.set(r);
    }

    fn my_id(&self) -> Option<u64> {
        self.me.read().unwrap().as_ref().and_then(|m| m.get("id")).and_then(|v| v.as_u64())
    }

    // ---- plain fetches ------------------------------------------------------------------------

    fn get_bytes(&self, url: &str, limit: u64) -> Result<(u16, String, Vec<u8>), String> {
        let mut r = self
            .agent
            .get(url)
            .header("Accept", "*/*")
            .call()
            .map_err(|e| format!("network error: {e}"))?;
        let status = r.status().as_u16();
        let ct = r
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = r
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|e| format!("read error: {e}"))?;
        Ok((status, ct, body))
    }

    fn get_text(&self, url: &str, limit: u64) -> Result<String, String> {
        let (s, _, b) = self.get_bytes(url, limit)?;
        if s != 200 {
            return Err(format!("HTTP {s}"));
        }
        String::from_utf8(b).map_err(|_| "invalid utf-8".to_string())
    }

    // ---- client id ----------------------------------------------------------------------------

    pub fn set_client_id(&self, cid: &str) {
        if client_id_looks_valid(cid) {
            *self.client_id.write().unwrap() = Some(cid.to_string());
            let _ = write_atomic(&self.dir.join("client_id"), cid.as_bytes());
        }
    }

    fn client_id(&self, force: bool) -> Result<String, String> {
        if !force {
            if let Some(c) = self.client_id.read().unwrap().clone() {
                return Ok(c);
            }
        }
        let mut fetched = self.cid_lock.lock().unwrap();
        // forced, but another request just fetched one (or it's still fresh): use that
        if !force || fetched.is_some_and(|t| t.elapsed() < CID_FRESH) {
            if let Some(c) = self.client_id.read().unwrap().clone() {
                return Ok(c);
            }
        }
        if !force {
            if let Ok(s) = std::fs::read_to_string(self.dir.join("client_id")) {
                let s = s.trim();
                if client_id_looks_valid(s) {
                    *self.client_id.write().unwrap() = Some(s.to_string());
                    return Ok(s.to_string());
                }
            }
        }
        let html = self.get_text("https://soundcloud.com/", 4 << 20)?;
        let mut scripts: Vec<String> = Vec::new();
        let mut rest = html.as_str();
        while let Some(i) = rest.find("https://a-v2.sndcdn.com/assets/") {
            let s = &rest[i..];
            let end = s.find(|c| c == '"' || c == '\'' || c == ' ' || c == '>').unwrap_or(s.len());
            let u = &s[..end];
            if u.ends_with(".js") && !scripts.iter().any(|x| x == u) {
                scripts.push(u.to_string());
            }
            rest = &s[end..];
        }
        for u in scripts.iter().rev().take(16) {
            if let Ok(js) = self.get_text(u, 24 << 20) {
                if let Some(id) = find_client_id(&js) {
                    *fetched = Some(Instant::now());
                    drop(fetched);
                    self.set_client_id(&id);
                    return Ok(id);
                }
            }
        }
        Err("Could not obtain a SoundCloud client id (try signing in again).".into())
    }

    // ---- authenticated API --------------------------------------------------------------------

    /// Calls api-v2 with the user's token. `pq` is a path + optional query (validated by callers).
    fn api_call(&self, method: &str, pq: &str, body: Option<&Value>) -> Result<(u16, Vec<u8>), String> {
        self.api_send(method, pq, body.map(|b| serde_json::to_vec(b).unwrap_or_default()), "application/json")
    }

    /// `api_call` with a ready-made body: JSON, or a form (`a=1&b=2`) where SoundCloud's own web
    /// app sends one. The bridge page picks the matching Content-Type from the first character.
    fn api_send(&self, method: &str, pq: &str, payload: Option<Vec<u8>>, ctype: &str) -> Result<(u16, Vec<u8>), String> {
        self.api_send_with(method, pq, payload, ctype, true, true)
    }

    /// On a refusal, `new_cid` refetches the client id once (they rotate) and retries; `renew` then,
    /// if SoundCloud still says 401, signs in again silently (the credentials SoundCloud's site hands
    /// out now expire) and retries once more. Both off: exactly one request.
    fn api_send_with(
        &self,
        method: &str,
        pq: &str,
        payload: Option<Vec<u8>>,
        ctype: &str,
        new_cid: bool,
        renew: bool,
    ) -> Result<(u16, Vec<u8>), String> {
        if !path_ok(pq) {
            return Err("bad path".into());
        }
        // stored already normalised as a full header value, e.g. "OAuth 2-…" or "Bearer eyJ…"
        let mut auth = self.token.read().unwrap().clone().ok_or("not_logged_in")?;
        let mut force_cid = false;
        let mut cid_done = !new_cid;
        let mut renew_done = !renew;
        loop {
            let cid = self.client_id(force_cid)?;
            force_cid = false;
            let mut u = Url::parse(API).unwrap().join(pq).map_err(|_| "bad path")?;
            if host_of(&u) != "api-v2.soundcloud.com" || u.scheme() != "https" {
                return Err("bad host".into());
            }
            let pairs: Vec<(String, String)> = u
                .query_pairs()
                .filter(|(k, _)| k != "client_id")
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            u.query_pairs_mut().clear().extend_pairs(pairs).append_pair("client_id", &cid);

            // Changes go through the soundcloud.com bridge page: SoundCloud's bot protection
            // rejects them from anything that isn't a real browser, and may ask the user to solve
            // a security check there.
            let bridge = if method != "GET" { self.bridge.get() } else { None };
            let (status, bytes) = if let Some(bridge) = bridge {
                let body = payload.as_ref().map(|p| String::from_utf8_lossy(p).into_owned());
                bridge(method, u.as_str(), &auth, body)?
            } else {
                macro_rules! hdrs {
                    ($b:expr) => {
                        $b.header("Authorization", &auth)
                            .header("Accept", "application/json, text/javascript, */*; q=0.01")
                            .header("Origin", "https://soundcloud.com")
                            .header("Referer", "https://soundcloud.com/")
                    };
                }
                let data = payload.clone().unwrap_or_default();
                let res = match method {
                    "GET" => hdrs!(self.agent.get(u.as_str())).call(),
                    "DELETE" => hdrs!(self.agent.delete(u.as_str())).call(),
                    "POST" => hdrs!(self.agent.post(u.as_str())).header("Content-Type", ctype).send(data.as_slice()),
                    "PUT" => hdrs!(self.agent.put(u.as_str())).header("Content-Type", ctype).send(data.as_slice()),
                    _ => return Err("method not allowed".into()),
                };
                let mut r = res.map_err(|e| format!("network error: {e}"))?;
                let status = r.status().as_u16();
                let bytes = r
                    .body_mut()
                    .with_config()
                    .limit(32 << 20)
                    .read_to_vec()
                    .map_err(|e| format!("read error: {e}"))?;
                (status, bytes)
            };
            // client ids rotate: refetch once and retry (through the bridge a 403 is a security check)
            if !cid_done && (status == 401 || (status == 403 && bridge.is_none())) {
                cid_done = true;
                force_cid = true;
                continue;
            }
            if status == 401 && !renew_done {
                renew_done = true;
                if let Some(a) = self.renew_auth(&auth) {
                    auth = a;
                    continue;
                }
            }
            return Ok((status, bytes));
        }
    }

    /// SoundCloud refused the credential `stale`. If it has really expired, signs in again without
    /// asking (see `Renew`) and returns the new credential. If that isn't possible, the saved
    /// sign-in is over: it's dropped, so the app asks to sign in again instead of failing quietly.
    fn renew_auth(&self, stale: &str) -> Option<String> {
        let renew = self.renew.get()?;
        let _one = self.renew_lock.lock().unwrap();
        // another request already signed in again meanwhile
        let cur = self.token.read().unwrap().clone()?;
        if cur != stale {
            return Some(cur);
        }
        // Some endpoints refuse a working credential for their own reasons: only an expired one
        // fails /me as well. One plain request; the client id was just refetched.
        if !matches!(self.api_send_with("GET", "/me", None, "application/json", false, false), Ok((401, _))) {
            return None;
        }
        append_log(&self.dir, "session: expired, signing in again in the background");
        let ok = renew();
        match self.token.read().unwrap().clone() {
            Some(new) if ok && new != stale => {
                append_log(&self.dir, "session: renewed");
                return Some(new);
            }
            _ => {}
        }
        append_log(&self.dir, "session: couldn't renew, sign-in needed");
        self.drop_token(stale);
        None
    }

    /// Forgets the saved sign-in, but only if it's still `stale` (not one that replaced it meanwhile).
    fn drop_token(&self, stale: &str) {
        let dropped = {
            let mut t = self.token.write().unwrap();
            let same = t.as_deref() == Some(stale);
            if same {
                *t = None;
            }
            same
        };
        if dropped {
            *self.me.write().unwrap() = None;
            let _ = std::fs::remove_file(self.session_file());
        }
    }

    /// Turns a failed API response into a readable reason, and records it in ui.log
    /// (path without query string, status and a short body excerpt; never the credential).
    fn api_failure(&self, method: &str, pq: &str, status: u16, body: &[u8]) -> String {
        let text = String::from_utf8_lossy(&body[..body.len().min(4096)]);
        let reason = if text.contains("captcha-delivery") || text.to_ascii_lowercase().contains("datadome") {
            "SoundCloud's bot protection blocked the request".to_string()
        } else {
            serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| {
                    v.pointer("/errors/0/error_message")
                        .or_else(|| v.pointer("/errors/0/message"))
                        .or_else(|| v.get("error_message"))
                        .or_else(|| v.get("message"))
                        .or_else(|| v.get("error"))
                        .and_then(|m| m.as_str())
                        .map(|m| m.chars().take(160).collect::<String>())
                })
                .unwrap_or_default()
        };
        let path = pq.split('?').next().unwrap_or("");
        let excerpt: String = text.chars().take(300).collect();
        append_log(&self.dir, &format!("api {method} {path} -> HTTP {status}: {excerpt}"));
        if reason.is_empty() {
            format!("SoundCloud returned HTTP {status}")
        } else {
            format!("SoundCloud returned HTTP {status} ({reason})")
        }
    }

    fn api_json(&self, method: &str, pq: &str, body: Option<&Value>) -> Result<Value, String> {
        let (s, b) = self.api_call(method, pq, body)?;
        if !(200..300).contains(&s) {
            return Err(self.api_failure(method, pq, s, &b));
        }
        if b.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&b).map_err(|_| "invalid JSON from SoundCloud".to_string())
    }

    // ---- session ------------------------------------------------------------------------------

    fn session_file(&self) -> PathBuf {
        self.dir.join("session.bin")
    }

    fn load_token(&self) {
        if let Ok(enc) = std::fs::read(self.session_file()) {
            if let Some(raw) = crate::dpapi::unprotect(&enc) {
                if let Ok(t) = String::from_utf8(raw) {
                    if let Some(a) = normalize_auth(&t) {
                        *self.token.write().unwrap() = Some(a);
                    }
                }
            }
        }
    }

    fn ensure_ready(&self) {
        // not held during the request below: a silent sign-in it may start sets `init` too
        {
            let mut done = self.init.lock().unwrap();
            if !*done {
                self.load_token();
                *done = true;
            }
        }
        let Some(tok) = self.token.read().unwrap().clone() else { return };
        if self.me.read().unwrap().is_some() {
            return;
        }
        // an expired sign-in is renewed in here (api_send); a network failure keeps it for a retry
        match self.api_call("GET", "/me", None) {
            Ok((200, b)) => {
                if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                    if v.get("id").is_some() {
                        *self.me.write().unwrap() = Some(v);
                    }
                }
            }
            Ok((401, _)) => self.drop_token(&tok),
            _ => {}
        }
    }

    pub fn complete_login(&self, token: &str) -> Result<(), String> {
        let Some(token) = normalize_auth(token) else {
            return Err("invalid token".into());
        };
        let token = token.as_str();
        let prev = self.token.write().unwrap().replace(token.to_string());
        // checks the new credential as it is: never by signing in again (that's what's going on)
        let me = self
            .api_send_with("GET", "/me", None, "application/json", true, false)
            .and_then(|(s, b)| {
                if !(200..300).contains(&s) {
                    return Err(self.api_failure("GET", "/me", s, &b));
                }
                serde_json::from_slice::<Value>(&b).map_err(|_| "invalid JSON from SoundCloud".to_string())
            });
        match me {
            Ok(me) if me.get("id").is_some() => {
                *self.me.write().unwrap() = Some(me);
                if let Some(enc) = crate::dpapi::protect(token.as_bytes()) {
                    let _ = write_atomic(&self.session_file(), &enc);
                }
                *self.init.lock().unwrap() = true;
                Ok(())
            }
            Ok(_) => {
                *self.token.write().unwrap() = prev;
                Err("unexpected /me response".into())
            }
            Err(e) => {
                *self.token.write().unwrap() = prev;
                Err(e)
            }
        }
    }

    pub fn logout(&self) {
        *self.token.write().unwrap() = None;
        *self.me.write().unwrap() = None;
        let _ = std::fs::remove_file(self.session_file());
        let _ = std::fs::write(self.dir.join("purge_login"), b"1");
    }

    // ---- ratings ------------------------------------------------------------------------------

    fn ratings_path(&self) -> PathBuf {
        self.dir.join("ratings.json")
    }

    fn load_ratings(&self) -> Result<RatingsFile, &'static str> {
        read_ratings(&self.ratings_path())
    }

    fn save_ratings(&self, f: &RatingsFile) -> Result<(), &'static str> {
        let data = serde_json::to_vec(f).map_err(|_| "Could not encode ratings")?;
        write_atomic(&self.ratings_path(), &data).map_err(|_| "Could not save ratings. Check disk space and permissions.")
    }

    /// A playlist as SoundCloud returns it, or None if it doesn't exist (any more).
    fn playlist_get(&self, pid: u64) -> Result<Option<Value>, String> {
        let (s, b) = self.api_call("GET", &format!("/playlists/{pid}"), None)?;
        if s == 404 {
            return Ok(None);
        }
        if s != 200 {
            return Err(self.api_failure("GET", &format!("/playlists/{pid}"), s, &b));
        }
        serde_json::from_slice(&b).map(Some).map_err(|_| "invalid JSON".into())
    }

    fn playlist_track_ids(&self, pid: u64) -> Result<Option<Vec<u64>>, String> {
        Ok(self.playlist_get(pid)?.map(|v| track_ids_of(&v)))
    }

    /// Keeps the smart "4★ and up" playlist equal to the songs rated 4 or 5. It follows the
    /// ratings (it's never a source of them): new songs go first, the existing order is kept, and
    /// its title and sharing stay as the user set them on SoundCloud (it's created private).
    /// `found` is the account's rating playlists if the caller already read them.
    fn sync_top(&self, ur: &mut UserRatings, found: Option<&[(u8, u64)]>) -> Result<(), String> {
        let want: BTreeSet<u64> = ur.ratings.iter().filter(|&(_, &s)| s >= 4).filter_map(|(k, _)| k.parse().ok()).collect();
        let remembered = ur.playlists.get(TOP_KEY).copied();
        let mut cur = match remembered {
            Some(p) => self.playlist_get(p)?.map(|v| (p, v)),
            None => None,
        };
        if cur.is_none() {
            // the remembered one is gone (or there's none yet): reuse one on the account, so a
            // hiccup or a reinstall never creates a duplicate
            let uid = self.my_id().ok_or("not_logged_in")?;
            let read;
            let list = match found {
                Some(f) => f,
                None => {
                    read = self.my_rating_playlists(uid)?;
                    &read[..]
                }
            };
            if let Some(&(_, p)) = list.iter().find(|&&(s, id)| s == TOP && Some(id) != remembered) {
                cur = self.playlist_get(p)?.map(|v| (p, v));
            }
        }
        match cur {
            Some((pid, v)) => {
                let current = track_ids_of(&v);
                let mut list: Vec<u64> = want.iter().filter(|id| !current.contains(id)).copied().collect();
                list.extend(current.iter().filter(|id| want.contains(id)).copied());
                list.truncate(MAX_PL_TRACKS);
                if list != current {
                    let sharing = match v.get("sharing").and_then(|s| s.as_str()) {
                        Some("public") => "public",
                        _ => "private",
                    };
                    let body = json!({ "playlist": { "tracks": list, "sharing": sharing } });
                    self.api_json("PUT", &format!("/playlists/{pid}"), Some(&body))?;
                }
                ur.playlists.insert(TOP_KEY.into(), pid);
            }
            None if !want.is_empty() => {
                let tracks: Vec<u64> = want.into_iter().rev().take(MAX_PL_TRACKS).collect();
                let body = json!({ "playlist": {
                    "title": TOP_TITLE,
                    "sharing": "private",
                    "tracks": tracks,
                    "description": "Every song you rated 4 or 5 stars. Kept up to date automatically by Cloudwave.",
                    "_resource_type": "playlist"
                }});
                let v = self.api_json("POST", "/playlists", Some(&body))?;
                let pid = v.get("id").and_then(|i| i.as_u64()).ok_or("playlist create failed")?;
                ur.playlists.insert(TOP_KEY.into(), pid);
            }
            None => {
                ur.playlists.remove(TOP_KEY);
            }
        }
        Ok(())
    }

    /// `sync_top`, remembering a failure so the next rating or sync tries again.
    fn sync_top_logged(&self, ur: &mut UserRatings, found: Option<&[(u8, u64)]>, warnings: &mut Vec<String>) {
        match self.sync_top(ur, found) {
            Ok(()) => ur.top_dirty = false,
            Err(e) => {
                ur.top_dirty = true;
                warnings.push(format!("Couldn't update the 4★ and up playlist: {e}"));
            }
        }
    }

    fn playlist_set(&self, pid: u64, ids: &[u64]) -> Result<(), String> {
        let body = json!({ "playlist": { "tracks": ids, "sharing": "private" } });
        self.api_json("PUT", &format!("/playlists/{pid}"), Some(&body)).map(|_| ())
    }

    fn playlist_create(&self, stars: u8, tracks: &[u64]) -> Result<u64, String> {
        let body = json!({ "playlist": {
            "title": rating_title(stars),
            "sharing": "private",
            "tracks": tracks,
            "description": "Managed automatically by Cloudwave's star ratings.",
            "_resource_type": "playlist"
        }});
        let v = self.api_json("POST", "/playlists", Some(&body))?;
        v.get("id").and_then(|i| i.as_u64()).ok_or_else(|| "playlist create failed".into())
    }

    /// The signed-in user's own playlists that carry a rating title, as (stars, playlist id),
    /// oldest first; the smart "4★ and up" one has stars = `TOP`. Errors if the list can't be
    /// read completely, so callers never act on a partial view.
    fn my_rating_playlists(&self, uid: u64) -> Result<Vec<(u8, u64)>, String> {
        let mut out = Vec::new();
        let mut next = Some(format!("/users/{uid}/playlists_without_albums?limit=200&linked_partitioning=1"));
        let kind = |t: &str| if t.trim() == TOP_TITLE { Some(TOP) } else { rating_title_stars(t) };
        for _ in 0..10 {
            let Some(path) = next.take() else { break };
            let v = self.api_json("GET", &path, None)?;
            for p in v.get("collection").and_then(|c| c.as_array()).into_iter().flatten() {
                let owner = p.get("user_id").and_then(|u| u.as_u64()).or_else(|| p.get("user").and_then(|u| u.get("id")).and_then(|i| i.as_u64()));
                let (Some(id), Some(stars)) = (p.get("id").and_then(|i| i.as_u64()), p.get("title").and_then(|t| t.as_str()).and_then(kind)) else { continue };
                if owner == Some(uid) {
                    out.push((stars, id));
                }
            }
            next = v
                .get("next_href")
                .and_then(|n| n.as_str())
                .and_then(|n| Url::parse(n).ok())
                .filter(|u| host_of(u) == "api-v2.soundcloud.com")
                .map(|u| format!("{}?{}", u.path(), u.query().unwrap_or("")));
        }
        if next.is_some() {
            return Err("too many playlists to check".into());
        }
        out.sort_by_key(|&(_, id)| id);
        Ok(out)
    }

    /// The playlist to use for `stars` when the remembered one is gone: an existing rating
    /// playlist on the account (so a hiccup never creates a duplicate), else None.
    fn find_rating_playlist(&self, ur: &UserRatings, stars: u8) -> Result<Option<u64>, String> {
        let Some(uid) = self.my_id() else { return Ok(None) };
        Ok(self.my_rating_playlists(uid)?.into_iter().find(|&(s, id)| s == stars && !ur.retired.contains(&id)).map(|(_, id)| id))
    }

    fn add_to_rating_playlist(&self, ur: &mut UserRatings, stars: u8, tid: u64) -> Result<(), String> {
        let key = stars.to_string();
        let mut pid = ur.playlists.get(&key).copied();
        for _ in 0..2 {
            let Some(p) = pid else { break };
            match self.playlist_track_ids(p)? {
                Some(mut ids) => {
                    if !ids.contains(&tid) {
                        ids.insert(0, tid);
                        self.playlist_set(p, &ids)?;
                    }
                    ur.playlists.insert(key, p);
                    return Ok(());
                }
                // gone (or SoundCloud briefly says so): reuse a rating playlist that exists
                None => pid = self.find_rating_playlist(ur, stars)?.filter(|&x| x != p),
            }
        }
        ur.playlists.remove(&key);
        let pid = self.playlist_create(stars, &[tid])?;
        ur.playlists.insert(key, pid);
        Ok(())
    }

    /// Two-way sync between local ratings and the ★ playlists on SoundCloud, which are the
    /// source of truth for songs added or removed there:
    ///  - a song in a rating playlist gets that rating here (if it's in several, the highest
    ///    wins and it's taken out of the others);
    ///  - a rated song missing from SoundCloud was removed there, so its rating is cleared,
    ///    unless the last upload of it failed (then it's sent again);
    ///  - duplicate rating playlists are merged into one and ignored from then on.
    /// Nothing is changed unless every rating playlist could be read.
    fn sync_ratings(&self) -> Value {
        let _g = self.rate_lock.lock().unwrap();
        let Some(uid) = self.my_id() else { return json!({ "error": "not_logged_in" }) };
        let mut file = match self.load_ratings() { Ok(f) => f, Err(e) => return json!({ "error": e }) };
        let mut ur = file.users.get(&uid.to_string()).cloned().unwrap_or_default();

        // 1. read every rating playlist on the account (all or nothing)
        let found = match self.my_rating_playlists(uid) {
            Ok(f) => f,
            Err(e) => return json!({ "error": e }),
        };
        let mut main: BTreeMap<u8, (u64, Vec<u64>)> = BTreeMap::new();
        let mut extra: BTreeMap<u8, Vec<u64>> = BTreeMap::new();
        let mut merged: Vec<(u8, u64)> = Vec::new();
        for stars in 1..=5u8 {
            let remembered = ur.playlists.get(&stars.to_string()).copied();
            let mut ids: Vec<u64> = found.iter().filter(|&&(s, id)| s == stars && !ur.retired.contains(&id)).map(|&(_, id)| id).collect();
            // the remembered playlist first (even if SoundCloud's list hasn't caught up with it
            // yet, so a fresh playlist is never mistaken for missing), then the oldest
            if let Some(r) = remembered.filter(|r| !ur.retired.contains(r)) {
                ids.retain(|&x| x != r);
                ids.insert(0, r);
            }
            for (i, pid) in ids.into_iter().enumerate() {
                let tracks = match self.playlist_track_ids(pid) {
                    Ok(Some(t)) => t,
                    // listed on the account but unreadable right now: a hiccup, try again later
                    Ok(None) if found.iter().any(|&(_, id)| id == pid) => return json!({ "error": "SoundCloud didn't return a rating playlist; try again" }),
                    Ok(None) => {
                        // the remembered playlist was deleted on SoundCloud: keep those ratings
                        // and put them into a fresh playlist rather than wiping them
                        if Some(pid) == remembered {
                            let lost: Vec<u64> = ur.ratings.iter().filter(|&(_, &v)| v == stars).filter_map(|(k, _)| k.parse().ok()).collect();
                            ur.unsynced.extend(lost);
                        }
                        continue;
                    }
                    Err(e) => return json!({ "error": e }),
                };
                if i == 0 || !main.contains_key(&stars) {
                    main.insert(stars, (pid, tracks));
                } else {
                    let ex = extra.entry(stars).or_default();
                    for t in tracks {
                        if !ex.contains(&t) {
                            ex.push(t);
                        }
                    }
                    merged.push((stars, pid));
                }
            }
        }

        // 2. where is each song on SoundCloud?
        let mut on_sc: BTreeMap<u64, BTreeSet<u8>> = BTreeMap::new();
        for (&s, (_, t)) in &main {
            for &id in t {
                on_sc.entry(id).or_default().insert(s);
            }
        }
        for (&s, t) in &extra {
            for &id in t {
                on_sc.entry(id).or_default().insert(s);
            }
        }

        // 3. decide each song's rating
        let local: BTreeMap<u64, u8> = ur.ratings.iter().filter_map(|(k, &v)| k.parse().ok().map(|k| (k, v))).collect();
        let target = decide_ratings(&local, &on_sc, &ur.unsynced);
        let (mut added, mut removed, mut changed) = (0, 0, 0);
        for id in local.keys().chain(target.keys()).collect::<BTreeSet<_>>() {
            match (local.get(id), target.get(id)) {
                (None, Some(_)) => added += 1,
                (Some(_), None) => removed += 1,
                (Some(a), Some(b)) if a != b => changed += 1,
                _ => {}
            }
        }

        // 4. write each rating playlist that differs (new songs first, existing order kept)
        let mut warnings: Vec<String> = Vec::new();
        let mut failed: BTreeSet<u64> = BTreeSet::new();
        let mut failed_stars: BTreeSet<u8> = BTreeSet::new();
        for stars in 1..=5u8 {
            let want: BTreeSet<u64> = target.iter().filter(|&(_, &s)| s == stars).map(|(&id, _)| id).collect();
            let current = main.get(&stars).map(|(_, t)| t.clone()).unwrap_or_default();
            let mut list: Vec<u64> = want.iter().filter(|id| !current.contains(id)).copied().collect();
            list.extend(current.iter().filter(|id| want.contains(id)).copied());
            let res = match main.get(&stars) {
                Some(&(pid, _)) if list != current => self.playlist_set(pid, &list).map(|_| Some(pid)),
                Some(&(pid, _)) => Ok(Some(pid)),
                None if !list.is_empty() => self.playlist_create(stars, &list).map(Some),
                None => Ok(None),
            };
            match res {
                Ok(Some(pid)) => {
                    ur.playlists.insert(stars.to_string(), pid);
                }
                Ok(None) => {
                    ur.playlists.remove(&stars.to_string());
                }
                Err(e) => {
                    warnings.push(format!("Couldn't sync {stars}-star playlist: {e}"));
                    failed_stars.insert(stars);
                    failed.extend(want.iter().copied());
                    failed.extend(current.iter().copied());
                    failed.extend(extra.get(&stars).into_iter().flatten().copied());
                }
            }
        }

        // 5. save: ratings now match SoundCloud. Songs touched by a failed write keep exactly
        // their old local state (and stay queued only if they already were), so a failure never
        // loses a rating or wrongly marks a song for removal; the next sync tries again.
        ur.ratings = target.iter().map(|(id, s)| (id.to_string(), *s)).collect();
        for id in &failed {
            match local.get(id) {
                Some(&s) => ur.ratings.insert(id.to_string(), s),
                None => ur.ratings.remove(&id.to_string()),
            };
        }
        ur.unsynced = ur.unsynced.intersection(&failed).copied().collect();
        let merged_ok: Vec<u64> = merged.iter().filter(|(s, _)| !failed_stars.contains(s)).map(|&(_, id)| id).collect();
        ur.retired.extend(merged_ok.iter().copied());
        // 6. the smart "4★ and up" playlist follows the ratings just decided
        self.sync_top_logged(&mut ur, Some(&found), &mut warnings);
        file.users.insert(uid.to_string(), ur.clone());
        if let Err(e) = self.save_ratings(&file) { return json!({ "error": e }); }
        json!({
            "ok": true, "warnings": warnings, "ratings": ur.ratings, "playlists": ur.playlists,
            "retired": ur.retired, "merged": merged_ok.len(), "added": added, "removed": removed, "changed": changed
        })
    }

    /// Deletes an old duplicate rating playlist on SoundCloud. Only playlists that sync has
    /// already merged and retired qualify, and only once every song in them is rated here
    /// (so nothing in it can be lost).
    fn delete_retired(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            id: u64,
        }
        if body.len() > 1024 {
            return err(413, "too large");
        }
        let Ok(R { id: pid }) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        let _g = self.rate_lock.lock().unwrap();
        let mut file = match self.load_ratings() { Ok(f) => f, Err(e) => return err(503, e) };
        let mut ur = file.users.get(&uid.to_string()).cloned().unwrap_or_default();
        if !ur.retired.contains(&pid) || ur.playlists.values().any(|&p| p == pid) {
            return err(403, "Only old duplicate rating playlists can be deleted");
        }
        let path = format!("/playlists/{pid}");
        let (s, b) = match self.api_call("GET", &path, None) {
            Ok(r) => r,
            Err(e) => return err(502, &e),
        };
        if s == 404 {
            // already gone on SoundCloud
            ur.retired.remove(&pid);
            file.users.insert(uid.to_string(), ur.clone());
            if let Err(e) = self.save_ratings(&file) { return err(503, e); }
            return json_resp(200, &json!({ "ok": true, "retired": ur.retired }));
        }
        if s != 200 {
            return err(502, &self.api_failure("GET", &path, s, &b));
        }
        let Ok(v) = serde_json::from_slice::<Value>(&b) else { return err(502, "invalid JSON") };
        let owner = v.get("user_id").and_then(|x| x.as_u64()).or_else(|| v.pointer("/user/id").and_then(|x| x.as_u64()));
        let is_rating = v.get("title").and_then(|t| t.as_str()).and_then(rating_title_stars).is_some();
        if owner != Some(uid) || !is_rating {
            return err(403, "Only old duplicate rating playlists can be deleted");
        }
        let Some(tracks) = v.get("tracks").and_then(|t| t.as_array()) else { return err(502, "SoundCloud didn't return the playlist's songs") };
        let ids: Option<Vec<u64>> = tracks.iter().map(|t| t.get("id").and_then(|i| i.as_u64())).collect();
        let Some(ids) = ids else { return err(502, "SoundCloud didn't return the playlist's songs") };
        if ids.iter().any(|id| !ur.ratings.contains_key(&id.to_string())) {
            return err(409, "Some songs in it aren't rated here yet; sync ratings first");
        }
        match self.api_call("DELETE", &path, None) {
            Ok((s, _)) if (200..300).contains(&s) || s == 404 => {
                ur.retired.remove(&pid);
                file.users.insert(uid.to_string(), ur.clone());
                if let Err(e) = self.save_ratings(&file) { return err(503, e); }
                json_resp(200, &json!({ "ok": true, "retired": ur.retired }))
            }
            Ok((s, b)) => err(502, &self.api_failure("DELETE", &path, s, &b)),
            Err(e) => err(502, &e),
        }
    }

    fn remove_from_rating_playlist(&self, ur: &mut UserRatings, stars: u8, tid: u64) -> Result<(), String> {
        let key = stars.to_string();
        if let Some(&pid) = ur.playlists.get(&key) {
            match self.playlist_track_ids(pid)? {
                Some(ids) => {
                    if ids.contains(&tid) {
                        let ids: Vec<u64> = ids.into_iter().filter(|&x| x != tid).collect();
                        self.playlist_set(pid, &ids)?;
                    }
                }
                None => {
                    ur.playlists.remove(&key);
                }
            }
        }
        Ok(())
    }

    fn rate(&self, tid: u64, stars: u8) -> Value {
        let _g = self.rate_lock.lock().unwrap();
        let Some(uid) = self.my_id() else { return json!({ "error": "not_logged_in" }) };
        let mut file = match self.load_ratings() { Ok(f) => f, Err(e) => return json!({ "error": e }) };
        let mut ur = file.users.get(&uid.to_string()).cloned().unwrap_or_default();
        let key = tid.to_string();
        let old = ur.ratings.get(&key).copied().unwrap_or(0);
        let pending = ur.unsynced.contains(&tid);
        if stars == 0 {
            ur.ratings.remove(&key);
        } else {
            ur.ratings.insert(key, stars);
        }
        let mut warnings: Vec<String> = Vec::new();
        // Same rating again = "retry sync" (add is idempotent); a change moves it between playlists.
        if old != stars || ur.unsynced.contains(&tid) {
            let mut ok = true;
            if old != stars && (1..=5).contains(&old) {
                if let Err(e) = self.remove_from_rating_playlist(&mut ur, old, tid) {
                    ok = false;
                    warnings.push(format!("Couldn't remove from {old}-star playlist: {e}"));
                }
            }
            if (1..=5).contains(&stars) {
                if let Err(e) = self.add_to_rating_playlist(&mut ur, stars, tid) {
                    ok = false;
                    warnings.push(format!("Couldn't sync {stars}-star playlist: {e}"));
                }
            }
            // Only a full reconciliation can confirm earlier removals across all playlists.
            if !ok || pending {
                ur.unsynced.insert(tid);
            }
        }
        // only a move across the 4-star line changes the smart playlist (or retrying a failure)
        if (old >= 4) != (stars >= 4) || ur.top_dirty {
            self.sync_top_logged(&mut ur, None, &mut warnings);
        }
        file.users.insert(uid.to_string(), ur.clone());
        if let Err(e) = self.save_ratings(&file) { return json!({ "error": e }); }
        json!({ "ok": true, "pending": !ur.unsynced.is_empty(), "stars": stars, "warnings": warnings, "ratings": ur.ratings, "playlists": ur.playlists })
    }

    // ---- request router -----------------------------------------------------------------------

    pub fn handle(&self, req: Request<Vec<u8>>) -> Resp {
        let method = req.method().as_str().to_string();
        let path = req.uri().path().to_string();

        // Only our own page may issue state-changing requests (the protocol is only registered on
        // our own webviews, so a missing Origin can only come from them; the tray mini player's
        // webview is further limited to GETs of its page and pictures in main.rs).
        if method != "GET" {
            if let Some(origin) = req.headers().get("origin").and_then(|v| v.to_str().ok()) {
                if origin != APP_ORIGIN {
                    return err(403, "forbidden origin");
                }
            }
        }

        match (method.as_str(), path.as_str()) {
            ("GET", "/") | ("GET", "/index.html") => Response::builder()
                .status(200)
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(Cow::Borrowed(INDEX_HTML.as_bytes()))
                .unwrap(),
            ("GET", "/app.css") => resp(200, "text/css; charset=utf-8", APP_CSS.as_bytes()),
            ("GET", "/app.js") => resp(200, "text/javascript; charset=utf-8", APP_JS.as_bytes()),
            ("GET", "/tray.html") => Response::builder()
                .status(200)
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(Cow::Borrowed(TRAY_HTML.as_bytes()))
                .unwrap(),
            ("GET", "/tray.js") => resp(200, "text/javascript; charset=utf-8", TRAY_JS.as_bytes()),
            ("GET", "/session") => self.r_session(),
            ("POST", "/api") => self.r_api(req.body()),
            ("POST", "/resolve") => self.r_resolve(req.body()),
            ("GET", "/media") => self.r_media(&req),
            ("GET", "/img") => self.r_img(&req),
            ("GET", "/ratings") => self.r_ratings(),
            ("POST", "/ratings/sync") => {
                let v = self.sync_ratings();
                json_resp(if v.get("error").is_some() { 502 } else { 200 }, &v)
            }
            ("POST", "/ratings/retired/delete") => self.delete_retired(req.body()),
            ("GET", "/update/check") => {
                let v = self.update.check();
                json_resp(if v.get("error").is_some() { 502 } else { 200 }, &v)
            }
            ("GET", "/update/progress") => json_resp(200, &self.update.progress()),
            ("POST", "/update/install") => match self.update.install() {
                Ok(tag) => {
                    append_log(&self.dir, &format!("update: installed {tag}"));
                    json_resp(200, &json!({ "ok": true, "tag": tag }))
                }
                Err(e) => {
                    append_log(&self.dir, &format!("update: failed: {e}"));
                    err(500, &e)
                }
            },
            ("POST", "/rate") => self.r_rate(req.body()),
            ("POST", "/ratings/top/sharing") => self.r_top_sharing(req.body()),
            ("POST", "/comment") => self.r_comment(req.body()),
            ("POST", "/comment/delete") => self.r_comment_delete(req.body()),
            ("GET", "/stats") => self.r_stats_get(),
            ("POST", "/stats") => self.r_stats_put(req.body()),
            ("POST", "/stats/add") => self.r_stats_add(req.body()),
            ("GET", "/last") => self.r_last_get(),
            ("POST", "/last") => self.r_last_put(req.body()),
            ("GET", "/import/spotify") => self.r_spotify_playlist(&req),
            ("POST", "/pl/copy") => self.r_pl("copy", req.body()),
            ("GET", "/ratings/artwork") => self.r_rating_artwork(&req),
            ("POST", "/pl/create") => self.r_pl("create", req.body()),
            ("POST", "/pl/add") => self.r_pl("add", req.body()),
            ("POST", "/pl/remove") => self.r_pl("remove", req.body()),
            ("POST", "/pl/update") => self.r_pl("update", req.body()),
            ("POST", "/pl/delete") => self.r_pl("delete", req.body()),
            ("POST", "/pl/artwork") => self.r_pl_artwork(&req),
            ("POST", "/logout") => {
                self.logout();
                json_resp(200, &json!({ "ok": true }))
            }
            ("POST", "/log") => {
                append_log(&self.dir, &String::from_utf8_lossy(&req.body()[..req.body().len().min(2000)]));
                json_resp(200, &json!({ "ok": true }))
            }
            ("GET", "/themeimg") => self.r_themeimg_get(&req),
            ("POST", "/themeimg") => self.r_themeimg_put(&req),
            ("DELETE", "/themeimg") => self.r_themeimg_delete(&req),
            ("POST", "/themeimg/prune") => self.r_themeimg_prune(req.body()),
            ("POST", "/theme-export") => self.r_theme_export(&req),
            ("POST", "/wrapped-export") => self.r_wrapped_export(&req),
            ("POST", "/art-export") => self.r_art_export(&req),
            ("GET", "/usage") => json_resp(200, &crate::usage::sample()),
            ("GET", "/userfont") => self.r_font_get(),
            ("POST", "/font") => self.r_font_put(req.body()),
            ("DELETE", "/font") => {
                let _ = std::fs::remove_file(self.dir.join("userfont.bin"));
                json_resp(200, &json!({ "ok": true }))
            }
            _ => err(404, "not found"),
        }
    }

    fn r_session(&self) -> Resp {
        self.ensure_ready();
        let me = self.me.read().unwrap().clone();
        let logged = self.token.read().unwrap().is_some();
        json_resp(200, &json!({ "logged_in": logged && me.is_some(), "has_token": logged, "me": me, "version": crate::update::current_version() }))
    }

    fn r_api(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct ApiReq {
            m: String,
            p: String,
            b: Option<Value>,
        }
        if body.len() > 1 << 20 {
            return err(413, "too large");
        }
        let Ok(r) = serde_json::from_slice::<ApiReq>(body) else { return err(400, "bad request") };
        let m = r.m.to_ascii_uppercase();
        if !path_ok(&r.p) {
            return err(400, "bad path");
        }
        if m != "GET" && !ui_write_allowed(&m, &r.p, self.my_id()) {
            return err(403, "operation not permitted");
        }
        if self.token.read().unwrap().is_none() {
            return err(401, "not_logged_in");
        }
        match self.api_call(&m, &r.p, r.b.as_ref()) {
            Ok((s, b)) => {
                let s = if (100..600).contains(&s) { s } else { 502 };
                // Upstream is expected to be JSON; never let it be sniffed as anything else.
                resp(s, "application/json; charset=utf-8", b)
            }
            Err(e) => err(502, &e),
        }
    }

    fn r_resolve(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            u: String,
            a: Option<String>,
            p: String,
        }
        let Ok(r) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        let Ok(mut tu) = Url::parse(&r.u) else { return err(400, "bad url") };
        if tu.scheme() != "https" || host_of(&tu) != "api-v2.soundcloud.com" || !tu.path().starts_with("/media/") {
            return err(400, "unexpected transcoding url");
        }
        if let Some(a) = r.a.as_deref().filter(|a| !a.is_empty() && a.len() < 4096) {
            tu.query_pairs_mut().append_pair("track_authorization", a);
        }
        let pq = match tu.query() {
            Some(q) => format!("{}?{}", tu.path(), q),
            None => tu.path().to_string(),
        };
        let v = match self.api_json("GET", &pq, None) {
            Ok(v) => v,
            Err(e) => return err(502, &e),
        };
        let Some(media) = v.get("url").and_then(|u| u.as_str()).and_then(|u| Url::parse(u).ok()) else {
            return err(502, "no stream url");
        };
        if !media_host_ok(&media) {
            return err(502, "stream host not allowed");
        }
        if r.p != "hls" {
            return json_resp(200, &json!({ "kind": "progressive", "url": media.as_str() }));
        }
        match self.parse_hls(&media, 0) {
            Ok(v) => json_resp(200, &v),
            Err(e) => err(502, &e),
        }
    }

    fn parse_hls(&self, url: &Url, depth: u8) -> Result<Value, String> {
        let text = self.get_text(url.as_str(), 4 << 20)?;
        let mut init: Option<String> = None;
        let mut segs: Vec<Value> = Vec::new();
        let mut dur = 0.0f64;
        let mut variant_next = false;
        for line in text.lines() {
            let l = line.trim();
            if l.is_empty() {
                continue;
            }
            if let Some(rest) = l.strip_prefix("#EXT-X-STREAM-INF") {
                let _ = rest;
                variant_next = true;
                continue;
            }
            if l.starts_with("#EXT-X-KEY") && !l.contains("METHOD=NONE") {
                return Err("encrypted stream".into());
            }
            if let Some(rest) = l.strip_prefix("#EXT-X-MAP:") {
                if let Some(i) = rest.find("URI=\"") {
                    let s = &rest[i + 5..];
                    if let Some(e) = s.find('"') {
                        let u = url.join(&s[..e]).map_err(|_| "bad init url")?;
                        if !media_host_ok(&u) {
                            return Err("segment host not allowed".into());
                        }
                        init = Some(u.to_string());
                    }
                }
                continue;
            }
            if let Some(rest) = l.strip_prefix("#EXTINF:") {
                dur = rest.split(',').next().and_then(|d| d.trim().parse().ok()).unwrap_or(0.0);
                continue;
            }
            if l.starts_with('#') {
                continue;
            }
            let u = url.join(l).map_err(|_| "bad segment url")?;
            if !media_host_ok(&u) {
                return Err("segment host not allowed".into());
            }
            if variant_next {
                if depth > 1 {
                    return Err("playlist nesting too deep".into());
                }
                return self.parse_hls(&u, depth + 1);
            }
            segs.push(json!({ "u": u.as_str(), "d": dur }));
            dur = 0.0;
        }
        if segs.is_empty() {
            return Err("empty playlist".into());
        }
        Ok(json!({ "kind": "hls", "init": init, "segs": segs }))
    }

    fn r_media(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(u) = query_param(req, "u").and_then(|u| Url::parse(&u).ok()) else {
            return err(400, "bad url");
        };
        if !media_host_ok(&u) {
            return err(403, "host not allowed");
        }
        let range = req
            .headers()
            .get("range")
            .and_then(|v| v.to_str().ok())
            .filter(|r| {
                r.len() < 64
                    && r.starts_with("bytes=")
                    && r[6..].bytes().all(|b| b.is_ascii_digit() || b == b'-' || b == b',')
            })
            .map(|s| s.to_string());
        let mut b = self.agent.get(u.as_str()).header("Accept", "*/*");
        if let Some(r) = &range {
            b = b.header("Range", r.as_str());
        }
        let mut r = match b.call() {
            Ok(r) => r,
            Err(e) => return err(502, &format!("network error: {e}")),
        };
        let status = r.status().as_u16();
        if status != 200 && status != 206 {
            return err(502, &format!("CDN returned HTTP {status}"));
        }
        let h = |k: &str| r.headers().get(k).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
        let ct = h("content-type").unwrap_or_default();
        let ct = if ct.starts_with("audio/") || ct.starts_with("video/mp4") || ct == "application/octet-stream" {
            ct
        } else {
            "application/octet-stream".to_string()
        };
        let content_range = h("content-range");
        let body = match r.body_mut().with_config().limit(1 << 30).read_to_vec() {
            Ok(b) => b,
            Err(e) => return err(502, &format!("read error: {e}")),
        };
        let mut rb = Response::builder()
            .status(status)
            .header("Content-Type", ct)
            .header("Accept-Ranges", "bytes")
            .header("Content-Length", body.len().to_string())
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store");
        if let Some(cr) = content_range.filter(|c| c.len() < 128 && c.is_ascii()) {
            rb = rb.header("Content-Range", cr);
        }
        rb.body(Cow::Owned(body)).unwrap()
    }

    fn r_img(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(u) = query_param(req, "u").and_then(|u| Url::parse(&u).ok()) else {
            return err(400, "bad url");
        };
        if !image_host_ok(&u) {
            return err(403, "host not allowed");
        }
        let key = u.to_string();
        let cached = self.img.lock().unwrap().map.get(&key).cloned();
        let (ct, data) = match cached {
            Some(c) => c,
            None => {
                let (s, ct, b) = match self.get_bytes(u.as_str(), 8 << 20) {
                    Ok(x) => x,
                    Err(e) => return err(502, &e),
                };
                // Some CDN art (e.g. generated mix covers) comes back with a parameterised or generic
                // content type, so trust the file's magic bytes and serve it with a fixed image type.
                let Some(ct) = (if s == 200 { sniff_image(&b) } else { None }) else {
                    append_log(&self.dir, &format!("img {} -> HTTP {s}, type {ct:?}", u.host_str().unwrap_or("")));
                    return err(502, "not an image");
                };
                let ct = ct.to_string();
                let data = Arc::new(b);
                // A concurrent request may already have cached this URL. Count it once.
                // Full-resolution cover exports should not evict the thumbnail cache.
                if data.len() <= 512 << 10 {
                    let mut c = self.img.lock().unwrap();
                    if !c.map.contains_key(&key) {
                        c.bytes += data.len();
                        c.map.insert(key.clone(), (ct.clone(), data.clone()));
                        c.order.push_back(key);
                        while c.bytes > 8 << 20 || c.order.len() > 256 {
                            let Some(k) = c.order.pop_front() else { break };
                            if let Some((_, d)) = c.map.remove(&k) { c.bytes -= d.len(); }
                        }
                    }
                }
                (ct, data)
            }
        };
        Response::builder()
            .status(200)
            .header("Content-Type", ct)
            .header("Cache-Control", "private, max-age=86400")
            .header("X-Content-Type-Options", "nosniff")
            .body(Cow::Owned(data.as_ref().clone()))
            .unwrap()
    }

    fn r_ratings(&self) -> Resp {
        let Some(uid) = self.my_id() else { return json_resp(200, &json!({ "ratings": {}, "playlists": {} })) };
        let f = match self.load_ratings() { Ok(f) => f, Err(e) => return err(503, e) };
        let ur = f.users.get(&uid.to_string()).cloned().unwrap_or_default();
        json_resp(200, &json!({ "ratings": ur.ratings, "playlists": ur.playlists, "retired": ur.retired }))
    }

    // ---- user playlists -----------------------------------------------------------------------
    // The UI can't send arbitrary writes to SoundCloud; these endpoints are the only way it can
    // change playlists, and they only act on playlists the signed-in user owns, never on the
    // star-rating playlists (those are managed exclusively by `rate`).

    fn rating_playlist_ids(&self, uid: u64) -> Result<BTreeSet<u64>, &'static str> {
        Ok(self.load_ratings()?
            .users
            .get(&uid.to_string())
            .map(|u| u.playlists.values().copied().chain(u.retired.iter().copied()).collect())
            .unwrap_or_default())
    }

    /// Fetches a playlist and checks it may be edited: owned by the user and not a rating playlist.
    /// Returns (track ids, title, sharing).
    fn editable_playlist(&self, uid: u64, pid: u64) -> Result<(Vec<u64>, String, String), (u16, String)> {
        if self.rating_playlist_ids(uid).map_err(|e| (503, e.to_string()))?.contains(&pid) {
            return Err((403, "Star-rating playlists are managed automatically".into()));
        }
        let (s, b) = self.api_call("GET", &format!("/playlists/{pid}"), None).map_err(|e| (502, e))?;
        if s != 200 {
            return Err((502, self.api_failure("GET", &format!("/playlists/{pid}"), s, &b)));
        }
        let v: Value = serde_json::from_slice(&b).map_err(|_| (502, "invalid JSON".to_string()))?;
        let owner = v
            .get("user_id")
            .and_then(|x| x.as_u64())
            .or_else(|| v.pointer("/user/id").and_then(|x| x.as_u64()));
        if owner != Some(uid) {
            return Err((403, "You can only edit your own playlists".into()));
        }
        let ids = v
            .get("tracks")
            .and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|t| t.get("id").and_then(|i| i.as_u64())).collect())
            .unwrap_or_default();
        let title = v.get("title").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let sharing = v.get("sharing").and_then(|x| x.as_str()).unwrap_or("private").to_string();
        Ok((ids, title, sharing))
    }

    /// New cover photo for one of your playlists. The UI sends a JPEG it re-encoded itself (never
    /// the picked file); it goes to SoundCloud the way soundcloud.com does it: base64 `image_data`.
    fn rating_artwork_path(&self, uid: u64, pid: u64) -> PathBuf {
        self.dir.join(format!("rating-cover-{uid}-{pid}.jpg"))
    }

    fn r_rating_artwork(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        let Some(pid) = query_param(req, "id").and_then(|id| id.parse::<u64>().ok()) else {
            return err(400, "missing playlist id");
        };
        match std::fs::read(self.rating_artwork_path(uid, pid)) {
            Ok(jpeg) if jpeg.len() <= MAX_ARTWORK && looks_like_jpeg(&jpeg) => {
                Response::builder()
                    .status(200)
                    .header("Content-Type", "image/jpeg")
                    .header("Cache-Control", "no-store")
                    .header("X-Content-Type-Options", "nosniff")
                    .body(Cow::Owned(jpeg))
                    .unwrap()
            }
            _ => err(404, "no saved artwork"),
        }
    }

    fn r_pl_artwork(&self, req: &Request<Vec<u8>>) -> Resp {
        let body = req.body();
        if body.len() > MAX_ARTWORK {
            return err(413, "That photo is too large");
        }
        if !looks_like_jpeg(body) {
            return err(400, "not a JPEG image");
        }
        let Some(pid) = query_param(req, "id").and_then(|s| s.parse::<u64>().ok()).filter(|&p| p > 0) else {
            return err(400, "missing playlist id");
        };
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        // Your ★ playlists may get a photo too (only the photo: their songs, title and sharing
        // stay managed by the ratings). Any other playlist must be one you can edit.
        let file = match self.load_ratings() { Ok(f) => f, Err(e) => return err(503, e) };
        let managed = file.users.get(&uid.to_string()).map(|u| u.playlists.values().any(|&p| p == pid)).unwrap_or(false);
        if managed {
            let owner = match self.playlist_get(pid) {
                Ok(Some(v)) => v.get("user_id").and_then(|x| x.as_u64()).or_else(|| v.pointer("/user/id").and_then(|x| x.as_u64())),
                Ok(None) => return err(404, "That playlist isn't on SoundCloud right now"),
                Err(e) => return err(502, &e),
            };
            if owner != Some(uid) {
                return err(403, "You can only edit your own playlists");
            }
        } else if let Err((s, m)) = self.editable_playlist(uid, pid) {
            return err(s, &m);
        }
        let artwork = body;
        let body = json!({ "image_data": base64(artwork) });
        match self.api_json("PUT", &format!("/playlists/soundcloud:playlists:{pid}/artwork"), Some(&body)) {
            Ok(v) => {
                let art = v.get("artwork_url").and_then(|a| a.as_str()).unwrap_or("");
                let saved_locally = if managed {
                    let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
                    write_atomic(&self.rating_artwork_path(uid, pid), artwork).is_ok()
                } else {
                    false
                };
                json_resp(200, &json!({ "ok": true, "artwork_url": art, "saved_locally": saved_locally }))
            }
            Err(e) => err(502, &e),
        }
    }

    fn r_spotify_playlist(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(id) = query_param(req, "id").filter(|id| id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric())) else {
            return err(400, "Invalid Spotify playlist ID");
        };
        let url = format!("https://open.spotify.com/embed/playlist/{id}");
        let html = match self.get_text(&url, 6 << 20) {
            Ok(html) => html,
            Err(e) if e == "HTTP 404" || e == "HTTP 403" => {
                return err(404, "Spotify did not share this playlist. Use a public playlist link or a Spotify export.");
            }
            Err(_) => return err(502, "Could not reach Spotify. Try again or use a Spotify export."),
        };
        match spotify_embed_playlist(&html, &id) {
            Some(data) => json_resp(200, &data),
            None => err(422, "Spotify did not provide the track list. Try the Spotify export option."),
        }
    }

    fn r_pl(&self, op: &str, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            id: Option<u64>,
            title: Option<String>,
            sharing: Option<String>,
            tracks: Option<Vec<u64>>,
        }
        const MAX_TRACKS: usize = MAX_PL_TRACKS;
        if body.len() > 64 * 1024 {
            return err(413, "too large");
        }
        let Ok(r) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        let _g = self.rate_lock.lock().unwrap(); // serialise with rating edits (same read-modify-write pattern)
        let title = match r.title.as_deref().map(clean_title) {
            Some(Some(t)) => Some(t),
            Some(None) => return err(400, "Playlist names must be 1–100 characters"),
            None => None,
        };
        let sharing = match r.sharing.as_deref() {
            None => None,
            Some("private") => Some("private"),
            Some("public") => Some("public"),
            Some(_) => return err(400, "bad sharing value"),
        };
        let tracks: Vec<u64> = r.tracks.unwrap_or_default().into_iter().filter(|&t| t > 0).collect();
        if tracks.len() > MAX_TRACKS {
            return err(400, "too many tracks");
        }
        let fail = |(s, m): (u16, String)| err(s, &m);

        if op == "create" || op == "copy" {
            let Some(title) = title else { return err(400, "missing title") };
            let mut seen = BTreeSet::new();
            let ids = if op == "copy" { tracks } else { tracks.into_iter().filter(|t| seen.insert(*t)).collect() };
            let body = json!({ "playlist": {
                "title": title,
                "sharing": if op == "copy" { "private" } else { sharing.unwrap_or("private") },
                "tracks": ids,
                "_resource_type": "playlist"
            }});
            return match self.api_json("POST", "/playlists", Some(&body)) {
                Ok(v) if v.get("id").and_then(|i| i.as_u64()).is_some() => json_resp(200, &v),
                Ok(_) => err(502, "playlist create failed"),
                Err(e) => err(502, &e),
            };
        }

        let Some(pid) = r.id.filter(|&p| p > 0) else { return err(400, "missing playlist id") };
        let (mut ids, cur_title, cur_sharing) = match self.editable_playlist(uid, pid) {
            Ok(x) => x,
            Err(e) => return fail(e),
        };
        let put = |ids: &[u64], title: &str, sharing: &str| {
            let body = json!({ "playlist": { "title": title, "sharing": sharing, "tracks": ids } });
            self.api_json("PUT", &format!("/playlists/{pid}"), Some(&body))
        };
        match op {
            "add" => {
                let before = ids.len();
                for t in tracks {
                    if !ids.contains(&t) {
                        ids.push(t);
                    }
                }
                let added = ids.len() - before;
                if ids.len() > MAX_TRACKS {
                    return err(400, "SoundCloud playlists hold at most 500 tracks");
                }
                if added == 0 {
                    return json_resp(200, &json!({ "ok": true, "added": 0, "count": ids.len() }));
                }
                match put(&ids, &cur_title, &cur_sharing) {
                    Ok(_) => json_resp(200, &json!({ "ok": true, "added": added, "count": ids.len() })),
                    Err(e) => err(502, &e),
                }
            }
            "remove" => {
                let before = ids.len();
                ids.retain(|t| !tracks.contains(t));
                if ids.len() == before {
                    return json_resp(200, &json!({ "ok": true, "removed": 0, "count": ids.len() }));
                }
                match put(&ids, &cur_title, &cur_sharing) {
                    Ok(_) => json_resp(200, &json!({ "ok": true, "removed": before - ids.len(), "count": ids.len() })),
                    Err(e) => err(502, &e),
                }
            }
            "update" => {
                let t = title.unwrap_or(cur_title);
                let s = sharing.map(str::to_string).unwrap_or(cur_sharing);
                match put(&ids, &t, &s) {
                    Ok(_) => json_resp(200, &json!({ "ok": true, "title": t, "sharing": s })),
                    Err(e) => err(502, &e),
                }
            }
            "delete" => match self.api_call("DELETE", &format!("/playlists/{pid}"), None) {
                Ok((s, _)) if (200..300).contains(&s) => json_resp(200, &json!({ "ok": true })),
                Ok((s, b)) => err(502, &self.api_failure("DELETE", &format!("/playlists/{pid}"), s, &b)),
                Err(e) => err(502, &e),
            },
            _ => err(404, "not found"),
        }
    }

    fn r_rate(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            id: u64,
            stars: u8,
        }
        let Ok(r) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        if r.stars > 5 || r.id == 0 {
            return err(400, "bad rating");
        }
        let v = self.rate(r.id, r.stars);
        if v.get("error").is_some() {
            return json_resp(if v["error"] == "not_logged_in" { 401 } else { 503 }, &v);
        }
        json_resp(200, &v)
    }

    /// Public or private for the smart "4★ and up" playlist (the only setting the UI may change on
    /// a managed playlist; its songs always follow the ratings).
    fn r_top_sharing(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            sharing: String,
        }
        if body.len() > 1024 {
            return err(413, "too large");
        }
        let Ok(r) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        let sharing = match r.sharing.as_str() {
            "public" => "public",
            "private" => "private",
            _ => return err(400, "bad sharing value"),
        };
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        let _g = self.rate_lock.lock().unwrap();
        let file = match self.load_ratings() { Ok(f) => f, Err(e) => return err(503, e) };
        let Some(pid) = file.users.get(&uid.to_string()).and_then(|u| u.playlists.get(TOP_KEY)).copied() else {
            return err(404, "The 4★ and up playlist is created with your first 4 or 5-star rating");
        };
        let v = match self.playlist_get(pid) {
            Ok(Some(v)) => v,
            Ok(None) => return err(404, "The 4★ and up playlist isn't on SoundCloud right now; it comes back with the next sync"),
            Err(e) => return err(502, &e),
        };
        let owner = v.get("user_id").and_then(|x| x.as_u64()).or_else(|| v.pointer("/user/id").and_then(|x| x.as_u64()));
        if owner != Some(uid) {
            return err(403, "not your playlist");
        }
        let body = json!({ "playlist": { "tracks": track_ids_of(&v), "sharing": sharing } });
        match self.api_json("PUT", &format!("/playlists/{pid}"), Some(&body)) {
            Ok(_) => json_resp(200, &json!({ "ok": true, "sharing": sharing })),
            Err(e) => err(502, &e),
        }
    }

    /// Posts a timed comment on a song, sent the way soundcloud.com does it (a form with `body`
    /// and `timestamp` in ms). Text only, 1–1000 characters.
    fn r_comment(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            track: u64,
            body: String,
            timestamp: u64,
        }
        if body.len() > 16 * 1024 {
            return err(413, "too large");
        }
        let Ok(r) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        if r.track == 0 || r.timestamp > 86_400_000 {
            return err(400, "bad comment");
        }
        let Some(text) = clean_comment(&r.body) else { return err(400, "Comments must be 1–1000 characters") };
        if self.my_id().is_none() {
            return err(401, "not_logged_in");
        }
        let form = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("body", &text)
            .append_pair("timestamp", &r.timestamp.to_string())
            .finish();
        let path = format!("/tracks/{}/comments", r.track);
        match self.api_send("POST", &path, Some(form.into_bytes()), "application/x-www-form-urlencoded; charset=UTF-8") {
            Ok((s, b)) if (200..300).contains(&s) => match serde_json::from_slice::<Value>(&b) {
                Ok(v) if v.get("id").and_then(|i| i.as_u64()).is_some() => json_resp(200, &v),
                _ => err(502, "SoundCloud didn't return the new comment"),
            },
            Ok((s, b)) => err(502, &self.api_failure("POST", &path, s, &b)),
            Err(e) => err(502, &e),
        }
    }

    /// Deletes one of your own comments (the Undo after posting).
    fn r_comment_delete(&self, body: &[u8]) -> Resp {
        #[derive(Deserialize)]
        struct R {
            id: u64,
        }
        if body.len() > 1024 {
            return err(413, "too large");
        }
        let Ok(R { id }) = serde_json::from_slice::<R>(body) else { return err(400, "bad request") };
        let Some(uid) = self.my_id() else { return err(401, "not_logged_in") };
        let path = format!("/comments/{id}");
        let v = match self.api_json("GET", &path, None) {
            Ok(v) => v,
            Err(e) => return err(502, &e),
        };
        let author = v.get("user_id").and_then(|x| x.as_u64()).or_else(|| v.pointer("/user/id").and_then(|x| x.as_u64()));
        if author != Some(uid) {
            return err(403, "You can only delete your own comments");
        }
        match self.api_call("DELETE", &path, None) {
            Ok((s, _)) if (200..300).contains(&s) || s == 404 => json_resp(200, &json!({ "ok": true })),
            Ok((s, b)) => err(502, &self.api_failure("DELETE", &path, s, &b)),
            Err(e) => err(502, &e),
        }
    }

    // ---- Local listening stats --------------------------------------------------------------
    // Counted by the UI and kept only on this PC (per account), in a file rather than the
    // webview's storage so they survive anything that resets it. Never sent anywhere.
    // The UI sends only what it counted since its last save (see stats.rs).

    fn stats_path(&self) -> Option<PathBuf> {
        self.my_id().map(|uid| self.dir.join(format!("stats-{uid}.json")))
    }

    fn r_stats_get(&self) -> Resp {
        let Some(path) = self.stats_path() else { return err(401, "not_logged_in") };
        let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        match read_stats(&path) {
            Ok(Some(s)) => resp(200, "application/json; charset=utf-8", s.to_json()),
            Ok(None) => json_resp(200, &json!({})),
            Err(()) => err(503, "stats_busy"),
        }
    }

    /// Adds what the UI counted since its last save to the file.
    fn r_stats_add(&self, body: &[u8]) -> Resp {
        if body.len() > 2 << 20 {
            return err(413, "too large");
        }
        let Some(d) = serde_json::from_slice::<Value>(body).ok().as_ref().and_then(crate::stats::Stats::parse) else {
            return err(400, "bad stats");
        };
        let Some(path) = self.stats_path() else { return err(401, "not_logged_in") };
        let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut s = match read_stats(&path) {
            Ok(Some(s)) => s,
            Ok(None) => crate::stats::Stats::blank(now_ms()),
            Err(()) => return err(503, "stats_busy"), // the UI keeps the counts and tries again
        };
        if !s.add_once(&d) { return json_resp(200, &json!({ "ok": true })); }
        match write_atomic(&path, &s.to_json()) {
            Ok(_) => json_resp(200, &json!({ "ok": true })),
            Err(_) => err(503, "stats_busy"),
        }
    }

    /// Replaces the stats outright: only "Reset stats" does this.
    fn r_stats_put(&self, body: &[u8]) -> Resp {
        if body.len() > 2 << 20 {
            return err(413, "too large");
        }
        let Some(s) = serde_json::from_slice::<Value>(body).ok().as_ref().and_then(crate::stats::Stats::parse) else {
            return err(400, "bad stats");
        };
        let Some(path) = self.stats_path() else { return err(401, "not_logged_in") };
        let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        match write_atomic(&path, &s.to_json()) {
            Ok(_) => json_resp(200, &json!({ "ok": true })),
            Err(_) => err(500, "could not save stats"),
        }
    }

    // ---- The song you were on ---------------------------------------------------------------
    // So it comes back next time. A small file per account, like the stats.

    fn last_path(&self) -> Option<PathBuf> {
        self.my_id().map(|uid| self.dir.join(format!("last-{uid}.json")))
    }

    fn r_last_get(&self) -> Resp {
        let Some(path) = self.last_path() else { return err(401, "not_logged_in") };
        let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        match std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(last_ok) {
            Some(v) => json_resp(200, &v),
            None => json_resp(200, &json!({})),
        }
    }

    fn r_last_put(&self, body: &[u8]) -> Resp {
        if body.len() > 16 << 10 {
            return err(413, "too large");
        }
        let Some(v) = serde_json::from_slice::<Value>(body).ok().filter(last_ok) else { return err(400, "bad song") };
        let Some(path) = self.last_path() else { return err(401, "not_logged_in") };
        let _g = self.file_lock.lock().unwrap_or_else(|e| e.into_inner());
        match write_atomic(&path, &serde_json::to_vec(&v).unwrap_or_default()) {
            Ok(_) => json_resp(200, &json!({ "ok": true })),
            Err(_) => err(500, "could not save"),
        }
    }

    fn r_font_get(&self) -> Resp {
        let Ok(b) = std::fs::read(self.dir.join("userfont.bin")) else { return err(404, "no font") };
        let ct = font_type(&b).unwrap_or("application/octet-stream");
        Response::builder()
            .status(200)
            .header("Content-Type", ct)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(Cow::Owned(b))
            .unwrap()
    }

    fn r_font_put(&self, body: &[u8]) -> Resp {
        if body.len() > 16 << 20 {
            return err(413, "font too large (16 MB max)");
        }
        if font_type(body).is_none() {
            return err(415, "not a TTF/OTF/WOFF/WOFF2 font");
        }
        match write_atomic(&self.dir.join("userfont.bin"), body) {
            Ok(_) => json_resp(200, &json!({ "ok": true })),
            Err(_) => err(500, "could not save font"),
        }
    }

    // ---- Custom theme background images ---------------------------------------------------
    // The UI decodes the user's picture and re-encodes it to WebP/JPEG before upload, which
    // strips metadata and anything that isn't pixels. Here we only accept those two formats,
    // under a strictly validated theme id, inside our own data folder.

    /// `themes/<id>.full` or `themes/<id>.thumb`; None for anything that isn't a valid id/kind.
    fn themeimg_path(&self, req: &Request<Vec<u8>>) -> Option<PathBuf> {
        let id = query_param(req, "id")?;
        let kind = query_param(req, "k").unwrap_or_else(|| "full".into());
        if !theme_id_ok(&id) || !(kind == "full" || kind == "thumb") {
            return None;
        }
        Some(self.dir.join("themes").join(format!("{id}.{kind}")))
    }

    fn r_themeimg_get(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(path) = self.themeimg_path(req) else { return err(400, "bad id") };
        let Ok(b) = std::fs::read(path) else { return err(404, "no image") };
        let Some(ct) = theme_img_type(&b) else { return err(404, "no image") };
        resp(200, ct, b)
    }

    fn r_themeimg_put(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(path) = self.themeimg_path(req) else { return err(400, "bad id") };
        let body = req.body();
        if body.len() > 12 << 20 {
            return err(413, "image too large");
        }
        if theme_img_type(body).is_none() {
            return err(415, "not a WebP/JPEG image");
        }
        let _ = std::fs::create_dir_all(self.dir.join("themes"));
        // own temp name: write_atomic's `<id>.tmp` would be shared by the full image and the thumb
        let tmp = path.with_extension(format!("{}.tmp", path.extension().and_then(|e| e.to_str()).unwrap_or("img")));
        match std::fs::write(&tmp, body).and_then(|_| std::fs::rename(&tmp, &path)) {
            Ok(_) => json_resp(200, &json!({ "ok": true })),
            Err(_) => err(500, "could not save image"),
        }
    }

    fn r_themeimg_delete(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(id) = query_param(req, "id").filter(|id| theme_id_ok(id)) else { return err(400, "bad id") };
        for kind in ["full", "thumb"] {
            let _ = std::fs::remove_file(self.dir.join("themes").join(format!("{id}.{kind}")));
        }
        json_resp(200, &json!({ "ok": true }))
    }

    /// Deletes images of themes that no longer exist. Body: JSON array of theme ids to keep.
    fn r_themeimg_prune(&self, body: &[u8]) -> Resp {
        if body.len() > 64 << 10 {
            return err(413, "too large");
        }
        let Ok(keep) = serde_json::from_slice::<Vec<String>>(body) else { return err(400, "bad body") };
        let Ok(rd) = std::fs::read_dir(self.dir.join("themes")) else { return json_resp(200, &json!({ "removed": 0 })) };
        let mut removed = 0;
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let id = name.split('.').next().unwrap_or("");
            // skip anything written in the last 10 minutes: it may belong to a theme being saved now
            let fresh = e.metadata().and_then(|m| m.modified()).map(|t| t.elapsed().map(|d| d.as_secs() < 600).unwrap_or(true)).unwrap_or(true);
            if !fresh && !keep.iter().any(|k| k == id) && e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                if std::fs::remove_file(e.path()).is_ok() {
                    removed += 1;
                }
            }
        }
        json_resp(200, &json!({ "removed": removed }))
    }

    /// Saves a `.cwtheme` file to the user's Downloads folder and shows it in Explorer.
    /// The name is reduced to safe characters and the body must be a Cloudwave theme JSON.
    fn r_theme_export(&self, req: &Request<Vec<u8>>) -> Resp {
        let body = req.body();
        if body.len() > 16 << 20 {
            return err(413, "theme file too large");
        }
        let ok = serde_json::from_slice::<Value>(body).ok().map(|v| v.get("cloudwaveTheme").map(|t| t.is_object()).unwrap_or(false)).unwrap_or(false);
        if !ok {
            return err(400, "not a theme");
        }
        save_to_downloads(&safe_file_stem(&query_param(req, "name").unwrap_or_default(), "Cloudwave theme"), "cwtheme", body)
    }

    /// Saves a cover picture to Downloads and shows it in Explorer. The picture is fetched here,
    /// only from SoundCloud's image CDN (the hosts /img allows), and it must really be an image:
    /// its file type comes from its first bytes, never from the request.
    fn r_art_export(&self, req: &Request<Vec<u8>>) -> Resp {
        let Some(u) = query_param(req, "u").and_then(|u| Url::parse(&u).ok()) else {
            return err(400, "bad url");
        };
        if !image_host_ok(&u) {
            return err(403, "host not allowed");
        }
        let (s, _, b) = match self.get_bytes(u.as_str(), 16 << 20) {
            Ok(x) => x,
            Err(e) => return err(502, &e),
        };
        let Some(ct) = (if s == 200 { sniff_image(&b) } else { None }) else {
            return err(502, "not an image");
        };
        let ext = match ct {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            "image/avif" => "avif",
            _ => "jpg",
        };
        save_to_downloads(&safe_file_stem(&query_param(req, "name").unwrap_or_default(), "Cover"), ext, &b)
    }

    /// Saves a Wrapped share picture (a PNG drawn by the UI) to Downloads and shows it in Explorer.
    /// Only the year (four digits) comes from the request; the rest of the name is fixed.
    fn r_wrapped_export(&self, req: &Request<Vec<u8>>) -> Resp {
        let body = req.body();
        if body.len() > 8 << 20 {
            return err(413, "picture too large");
        }
        if !body.starts_with(b"\x89PNG\r\n\x1a\n") {
            return err(400, "not a PNG picture");
        }
        let year = query_param(req, "year").filter(|y| y.len() == 4 && y.bytes().all(|b| b.is_ascii_digit()));
        let name = match year {
            Some(y) => format!("Cloudwave Wrapped {y}"),
            None => "Cloudwave Wrapped".to_string(),
        };
        save_to_downloads(&name, "png", body)
    }
}

/// Writes `body` to Downloads as "<stem>.<ext>" (or "<stem> (2).<ext>", … if taken) and selects
/// it in Explorer. `stem` and `ext` must already be safe file-name text.
fn save_to_downloads(stem: &str, ext: &str, body: &[u8]) -> Resp {
    let Some(dir) = downloads_dir() else { return err(500, "Downloads folder not found") };
    let mut path = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while path.exists() && n < 1000 {
        path = dir.join(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    if std::fs::write(&path, body).is_err() {
        return err(500, "could not save the file");
    }
    reveal_in_explorer(&path);
    json_resp(200, &json!({ "ok": true, "file": path.file_name().map(|f| f.to_string_lossy().into_owned()) }))
}

/// Each song's rating after a sync. `on_sc` says which ★ playlists a song is in on SoundCloud.
///  - not yet uploaded (`unsynced`): the local rating stands (it gets sent again);
///  - in exactly the playlist of its local rating: unchanged;
///  - in other or several playlists: the highest one (it was added there on SoundCloud);
///  - in none: removed on SoundCloud, so no rating.
fn decide_ratings(local: &BTreeMap<u64, u8>, on_sc: &BTreeMap<u64, BTreeSet<u8>>, unsynced: &BTreeSet<u64>) -> BTreeMap<u64, u8> {
    let mut out = BTreeMap::new();
    for &id in local.keys().chain(on_sc.keys()).collect::<BTreeSet<_>>() {
        let here = local.get(&id).copied().unwrap_or(0);
        let t = match on_sc.get(&id) {
            _ if unsynced.contains(&id) => here,
            Some(s) if s.len() == 1 && s.contains(&here) => here,
            Some(s) => s.iter().next_back().copied().unwrap_or(0),
            None => 0,
        };
        if (1..=5).contains(&t) {
            out.insert(id, t);
        }
    }
    out
}

/// The smart playlist of every song rated 4 or 5: its key in `UserRatings::playlists`, its
/// stand-in star count in `my_rating_playlists`, and its title on SoundCloud.
const TOP_KEY: &str = "top";
const TOP: u8 = 0;
const TOP_TITLE: &str = "★★★★+ Rated 4/5 and up";

/// SoundCloud playlists hold at most 500 tracks.
const MAX_PL_TRACKS: usize = 500;

fn track_ids_of(v: &Value) -> Vec<u64> {
    v.get("tracks")
        .and_then(|t| t.as_array())
        .map(|a| a.iter().filter_map(|t| t.get("id").and_then(|i| i.as_u64())).collect())
        .unwrap_or_default()
}

/// A comment as SoundCloud takes it: control characters (line breaks too) become spaces, runs of
/// spaces collapse, and it must be 1–1000 characters.
fn clean_comment(s: &str) -> Option<String> {
    let t = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect::<String>();
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    (!t.is_empty() && t.chars().count() <= MAX_COMMENT).then_some(t)
}
const MAX_COMMENT: usize = 1000;

/// "★★★★☆ Rated 4/5" for 4 stars.
fn rating_title(stars: u8) -> String {
    let s = stars.clamp(1, 5) as usize;
    format!("{}{} Rated {}/5", "★".repeat(s), "☆".repeat(5 - s), s)
}

/// The star count if `title` is exactly a rating-playlist title (stars and number must agree).
fn rating_title_stars(title: &str) -> Option<u8> {
    (1..=5u8).find(|&s| title.trim() == rating_title(s))
}

/// Same rule as the UI's theme ids: 4–16 lowercase letters/digits.
fn theme_id_ok(id: &str) -> bool {
    (4..=16).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn theme_img_type(b: &[u8]) -> Option<&'static str> {
    if b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.len() >= 3 && b[..3] == [0xFF, 0xD8, 0xFF] {
        Some("image/jpeg")
    } else {
        None
    }
}

/// Letters, digits, space, dash and underscore only; never empty, never a reserved device name.
/// A file name (without extension) made of letters, digits, spaces, '-' and '_' only, at most 60
/// characters; `fallback` when nothing is left or it's a name Windows reserves for a device.
fn safe_file_stem(s: &str, fallback: &str) -> String {
    let cleaned: String = s.chars().filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_')).take(60).collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let device = |n: &str| {
        let u = n.to_uppercase();
        matches!(u.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || ((u.starts_with("COM") || u.starts_with("LPT")) && {
                let rest: Vec<char> = u.chars().skip(3).collect();
                // COM1-9, LPT1-9 and their superscript forms (COM¹, COM², COM³) are all reserved
                rest.len() == 1 && matches!(rest[0], '0'..='9' | '¹' | '²' | '³')
            })
    };
    if cleaned.is_empty() || device(&cleaned) {
        fallback.to_string()
    } else {
        cleaned
    }
}

fn downloads_dir() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("USERPROFILE")?);
    [home.join("Downloads"), home.join("Desktop"), home].into_iter().find(|p| p.is_dir())
}

fn reveal_in_explorer(path: &Path) {
    use std::os::windows::process::CommandExt;
    // The path is built by us from a sanitized name (no quotes), so it is safe to quote raw.
    let _ = std::process::Command::new("explorer.exe").raw_arg(format!("/select,\"{}\"", path.display())).spawn();
}

/// Appends one sanitized line to ui.log (capped at 256 KB).
pub fn append_log(dir: &Path, msg: &str) {
    use std::io::Write;
    let path = dir.join("ui.log");
    if std::fs::metadata(&path).map(|m| m.len() > 256 * 1024).unwrap_or(false) {
        return;
    }
    let line: String = msg.chars().take(2000).map(|c| if c.is_control() { ' ' } else { c }).collect();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

fn font_type(b: &[u8]) -> Option<&'static str> {
    match b.get(..4)? {
        [0x00, 0x01, 0x00, 0x00] | b"true" => Some("font/ttf"),
        b"OTTO" => Some("font/otf"),
        b"wOFF" => Some("font/woff"),
        b"wOF2" => Some("font/woff2"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spotify_embed_uses_playlist_metadata_only() {
        let id = "37i9dQZF1DXcBWIGoYBM5M";
        let data = json!({ "props": { "pageProps": { "state": { "data": { "entity": {
            "uri": format!("spotify:playlist:{id}"),
            "name": "Sample playlist",
            "trackList": [
                { "uri": "spotify:track:abc", "title": "Song", "subtitle": "Artist,\u{a0}Guest", "audioPreview": {"url":"ignored"} },
                { "uri": "spotify:episode:def", "title": "Podcast" }
            ]
        } } } } } });
        let html = format!(r#"<script src="unused"></script><script id="__NEXT_DATA__" type="application/json">{data}</script>"#);
        let got = spotify_embed_playlist(&html, id).unwrap();
        assert_eq!(got["playlists"][0]["name"], "Sample playlist");
        assert_eq!(got["playlists"][0]["items"][0], json!({"track": {"trackName": "Song", "artistName": "Artist", "durationMs": 0}}));
        assert_eq!(got["playlists"][0]["items"][1]["episode"]["episodeName"], "Podcast");
        assert!(spotify_embed_playlist(&html, "wrong-id").is_none());
        assert!(spotify_embed_playlist("<script>bad</script>", id).is_none());
        if let Some(path) = std::env::var_os("CW_SPOTIFY_TEST_FIXTURE") {
            let html = std::fs::read_to_string(path).unwrap();
            let live = spotify_embed_playlist(&html, id).unwrap();
            assert!(!live["playlists"][0]["items"].as_array().unwrap().is_empty());
        }
    }

    #[test]
    fn unreadable_ratings_are_not_empty() {
        let path = std::env::temp_dir().join(format!("cw-ratings-{}-{}.json", std::process::id(), now_ms()));
        assert!(read_ratings(&path).unwrap().users.is_empty());
        for body in ["{", "{}", "null"] {
            std::fs::write(&path, body).unwrap();
            assert!(read_ratings(&path).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), body);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn pending_removal_beats_stale_remote_rating() {
        let remote = BTreeMap::from([(42, BTreeSet::from([5]))]);
        let pending = BTreeSet::from([42]);
        assert!(decide_ratings(&BTreeMap::new(), &remote, &pending).is_empty());
    }

    #[test]
    fn stats_file_is_never_mistaken_for_empty() {
        let dir = std::env::temp_dir().join(format!("cw-stats-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("stats-1.json");
        // none yet
        assert!(matches!(read_stats(&path), Ok(None)));
        // a real file
        write_atomic(&path, br#"{"v":1,"since":5,"appMs":10,"listenMs":20,"plays":1,"days":{},"tracks":{},"artists":{},"years":{}}"#).unwrap();
        assert!(matches!(read_stats(&path), Ok(Some(_))));
        // open by another program that doesn't share it: an error to retry, not "none"
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
            assert!(read_stats(&path).is_err());
        }
        assert!(matches!(read_stats(&path), Ok(Some(_))));
        // not stats any more: set aside (kept), then counted from scratch
        std::fs::write(&path, b"{ broken").unwrap();
        assert!(matches!(read_stats(&path), Ok(None)));
        assert!(!path.exists());
        let aside = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().contains("unreadable")).count();
        assert_eq!(aside, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn last_song_shape() {
        assert!(last_ok(&json!({ "t": { "id": 123 }, "pos": 4 })));
        assert!(last_ok(&json!({ "t": { "id": "123" } })));
        assert!(!last_ok(&json!({ "t": { "id": "12a" } })));
        assert!(!last_ok(&json!({ "t": {} })));
        assert!(!last_ok(&json!([1])));
    }

    #[test]
    fn ui_writes_are_allowlisted() {
        let me = Some(42);
        for (m, p) in [
            ("PUT", "/users/42/track_likes/7"),
            ("DELETE", "/users/42/playlist_likes/7"),
            ("POST", "/me/followings/9"),
            ("PUT", "/me/track_reposts/123"),
            ("DELETE", "/me/track_reposts/123"),
            ("PUT", "/me/playlist_reposts/456"),
            ("DELETE", "/me/playlist_reposts/456"),
        ] {
            assert!(ui_write_allowed(m, p, me), "{m} {p}");
        }
        for (m, p) in [
            ("PUT", "/users/43/track_likes/7"),           // someone else's likes
            ("POST", "/me/track_reposts/123"),            // wrong method
            ("PUT", "/me/track_reposts/abc"),             // not an id
            ("PUT", "/me/track_reposts/123/extra"),       // extra path
            ("PUT", "/me/track_reposts/"),                // missing id
            ("DELETE", "/playlists/456"),                 // deleting goes through /pl/delete only
            ("PUT", "/playlists/456"),                    // edits go through /pl/* only
            ("PUT", "/me/system_playlist_reposts/1"),     // not supported
            ("PUT", "/playlists/soundcloud:playlists:456/artwork"), // photos go through /pl/artwork only
        ] {
            assert!(!ui_write_allowed(m, p, me), "{m} {p}");
        }
    }

    #[test]
    fn artwork_encoding() {
        // RFC 4648 test vectors
        for (i, o) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foob", "Zm9vYg=="), ("fooba", "Zm9vYmE="), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(i.as_bytes()), o);
        }
        assert_eq!(base64(&[0xFB, 0xFF, 0xBF]), "+/+/");
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        jpeg.resize(200, 0);
        jpeg.extend([0xFF, 0xD9]);
        assert!(looks_like_jpeg(&jpeg));
        assert!(!looks_like_jpeg(&jpeg[..jpeg.len() - 1])); // cut short
        let mut png = jpeg.clone();
        png[..4].copy_from_slice(&[0x89, b'P', b'N', b'G']);
        assert!(!looks_like_jpeg(&png));
        assert!(!looks_like_jpeg(&[0xFF, 0xD8, 0xFF, 0xD9])); // too small to be a picture
    }

    #[test]
    fn rating_titles() {
        assert_eq!(rating_title(5), "★★★★★ Rated 5/5");
        assert_eq!(rating_title(2), "★★☆☆☆ Rated 2/5");
        for s in 1..=5 {
            assert_eq!(rating_title_stars(&rating_title(s)), Some(s));
        }
        for bad in ["★★★★★ Rated 4/5", "My ★★★★★ Rated 5/5", "Rated 5/5", "★★★★★ rated 5/5", "☆☆☆☆☆ Rated 0/5", "", TOP_TITLE] {
            assert_eq!(rating_title_stars(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn comments_are_cleaned() {
        assert_eq!(clean_comment("  fire \n\n drop\t!! ").as_deref(), Some("fire drop !!"));
        assert_eq!(clean_comment("<b>hi</b>").as_deref(), Some("<b>hi</b>")); // shown as text, never HTML
        assert_eq!(clean_comment("a\u{0}b\u{7f}c").as_deref(), Some("a b c"));
        assert_eq!(clean_comment(&"é".repeat(1000)).map(|s| s.chars().count()), Some(1000));
        for bad in ["", "   ", "\n\t", &"x".repeat(1001)] {
            assert_eq!(clean_comment(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn sync_decisions() {
        let local: BTreeMap<u64, u8> = [(1, 5), (2, 5), (3, 4), (4, 3), (5, 2), (6, 1)].into_iter().collect();
        let sc = |v: &[(u64, &[u8])]| -> BTreeMap<u64, BTreeSet<u8>> { v.iter().map(|(id, s)| (*id, s.iter().copied().collect())).collect() };
        let on_sc = sc(&[
            (1, &[5]),    // in sync
            (3, &[5]),    // moved to ★5 on SoundCloud
            (4, &[3, 4]), // also added to ★4 there: highest wins
            (7, &[5]),    // added on SoundCloud only
            (8, &[2]),    // added there, but unsynced locally as "cleared"
        ]);
        // 2: removed on SoundCloud; 5: never uploaded (unsynced) so it stays; 6: removed there
        let unsynced: BTreeSet<u64> = [5, 8].into_iter().collect();
        let got = decide_ratings(&local, &on_sc, &unsynced);
        let want: BTreeMap<u64, u8> = [(1, 5), (3, 5), (4, 4), (5, 2), (7, 5)].into_iter().collect();
        assert_eq!(got, want);
        // nothing on SoundCloud and nothing pending: every rating is cleared, nothing invented
        assert!(decide_ratings(&local, &BTreeMap::new(), &BTreeSet::new()).is_empty());
        // everything pending: local wins completely
        let all: BTreeSet<u64> = (1..=8).collect();
        assert_eq!(decide_ratings(&local, &on_sc, &all), local);
    }

    #[test]
    fn theme_image_inputs_are_validated() {
        assert!(theme_id_ok("ab12cd"));
        for bad in ["", "abc", "AB12", "ab/12", "..\\x1", "a b c d", "abcdefghijklmnopq", "ab12\u{0}"] {
            assert!(!theme_id_ok(bad), "{bad:?}");
        }
        assert_eq!(theme_img_type(b"RIFF\x10\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(theme_img_type(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(theme_img_type(b"<svg onload=x>"), None);
        assert_eq!(theme_img_type(b"\x89PNG\r\n\x1a\n"), None);
        let th = |s: &str| safe_file_stem(s, "Cloudwave theme");
        assert_eq!(th("Toxic Lime"), "Toxic Lime");
        assert_eq!(th("..\\..\\Windows\\evil\".exe"), "Windowsevilexe");
        assert_eq!(th("con"), "Cloudwave theme");
        assert_eq!(th(" Com7 "), "Cloudwave theme");
        assert_eq!(th("COM¹"), "Cloudwave theme");
        assert_eq!(th("lpt"), "lpt");
        assert_eq!(th("COM10"), "COM10");
        assert_eq!(th("  "), "Cloudwave theme");
        assert_eq!(th(&"x".repeat(100)).len(), 60);
        assert_eq!(safe_file_stem("Artist - Song: Remix / Edit?", "Cover"), "Artist - Song Remix Edit");
        assert_eq!(safe_file_stem("???", "Cover"), "Cover");
    }
}
