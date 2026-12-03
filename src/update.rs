//! Update check and in-place update from this project's GitHub releases.
//!
//! Security
//! - Only `api.github.com/repos/Knuckleheaded/Cloudwave/releases` is asked; the UI can't choose
//!   any URL. The download URL must be this repository's own release asset, and redirects are
//!   followed only to github.com / *.githubusercontent.com.
//! - An exe is installed only if its release is newer than this build, it has exactly the size
//!   GitHub reports, its SHA-256 matches the digest GitHub computed when the release was
//!   published, and it is a Windows program.
//! - The running exe is renamed (Windows allows that) and kept until the new one is in place, so
//!   a failure at any point leaves the current version working.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use url::Url;

const REPO: &str = "Knuckleheaded/Cloudwave";
const ASSET: &str = "Cloudwave.exe";
const MIN_EXE: u64 = 256 << 10;
const MAX_EXE: u64 = 64 << 20;
const MAX_NOTES: usize = 10;
const MAX_BODY: usize = 30_000;
const UA: &str = concat!("Cloudwave/", env!("CARGO_PKG_VERSION"), " (+https://github.com/Knuckleheaded/Cloudwave)");

pub type Version = (u64, u64, u64);

/// This build's version. A local test build can pretend to be older by setting
/// CLOUDWAVE_PRETEND_VERSION at compile time; release builds never set it.
pub fn current_version() -> &'static str {
    option_env!("CLOUDWAVE_PRETEND_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

/// "v1.2.3" or "1.2.3" → (1, 2, 3). Anything else (pre-release suffixes included) → None.
pub fn parse_version(s: &str) -> Option<Version> {
    let s = s.strip_prefix('v').unwrap_or(s);
    let p: Vec<&str> = s.split('.').collect();
    if p.len() != 3 {
        return None;
    }
    let n = |x: &str| -> Option<u64> {
        if x.is_empty() || x.len() > 9 || !x.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        x.parse().ok()
    };
    Some((n(p[0])?, n(p[1])?, n(p[2])?))
}

/// GitHub's asset digest ("sha256:<64 hex>") → bytes.
fn parse_digest(s: &str) -> Option<[u8; 32]> {
    let h = s.strip_prefix("sha256:")?;
    if h.len() != 64 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, c) in h.as_bytes().chunks(2).enumerate() {
        out[i] = u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok()?;
    }
    Some(out)
}

/// SHA-256 with Windows' own CNG implementation.
pub fn sha256(data: &[u8]) -> Option<[u8; 32]> {
    use windows_sys::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};
    let len = u32::try_from(data.len()).ok()?;
    let mut out = [0u8; 32];
    // SAFETY: valid input/output buffers of the stated lengths; the algorithm handle is a
    // documented pseudo-handle that needs no opening or closing.
    let st = unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, std::ptr::null(), 0, data.as_ptr(), len, out.as_mut_ptr(), 32) };
    (st == 0).then_some(out)
}

fn download_host_ok(u: &Url) -> bool {
    let h = u.host_str().unwrap_or("").to_ascii_lowercase();
    u.scheme() == "https" && u.port().is_none() && (h == "github.com" || h.ends_with(".githubusercontent.com"))
}

fn clip(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Asset {
    url: String,
    size: u64,
    sha256: [u8; 32],
}

#[derive(Clone, Debug, PartialEq)]
struct Found {
    version: Version,
    tag: String,
    asset: Option<Asset>,
}

/// The published releases newer than `cur`, newest first: the newest one (with its exe, if it
/// has a valid one) and the notes of each for the UI. None if there is nothing newer.
fn newer_releases(list: &[Value], cur: Version) -> Option<(Found, Vec<Value>)> {
    let mut rel: Vec<(Version, &str, &Value)> = list
        .iter()
        .filter(|r| r.get("draft") != Some(&Value::Bool(true)) && r.get("prerelease") != Some(&Value::Bool(true)))
        .filter_map(|r| {
            let tag = r.get("tag_name")?.as_str()?;
            let v = parse_version(tag)?;
            (v > cur).then_some((v, tag, r))
        })
        .collect();
    rel.sort_by(|a, b| b.0.cmp(&a.0));
    rel.dedup_by(|a, b| a.0 == b.0);
    let &(version, tag, newest) = rel.first()?;
    let asset = newest
        .get("assets")
        .and_then(|a| a.as_array())
        .and_then(|a| a.iter().find(|x| x.get("name").and_then(|n| n.as_str()) == Some(ASSET)))
        .and_then(|a| {
            let url = a.get("browser_download_url")?.as_str()?;
            let size = a.get("size")?.as_u64()?;
            let sha256 = parse_digest(a.get("digest")?.as_str()?)?;
            let ok = url == format!("https://github.com/{REPO}/releases/download/{tag}/{ASSET}")
                && (MIN_EXE..=MAX_EXE).contains(&size)
                && a.get("state").and_then(|s| s.as_str()).unwrap_or("uploaded") == "uploaded";
            ok.then(|| Asset { url: url.to_string(), size, sha256 })
        });
    let notes = rel
        .iter()
        .take(MAX_NOTES)
        .map(|&(_, tag, r)| {
            let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("");
            json!({
                "tag": tag,
                "name": clip(s("name"), 120),
                "date": clip(s("published_at"), 40),
                "body": clip(s("body"), MAX_BODY),
            })
        })
        .collect();
    Some((Found { version, tag: tag.to_string(), asset }, notes))
}

pub struct Updater {
    agent: ureq::Agent,
    /// Path this process was started from (read before any rename).
    exe: Option<PathBuf>,
    found: Mutex<Option<Found>>,
    busy: Mutex<()>,
    done: AtomicU64,
    total: AtomicU64,
    installed: AtomicBool,
}

impl Updater {
    pub fn new() -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(12)))
            .timeout_global(Some(Duration::from_secs(300)))
            .http_status_as_error(false)
            .user_agent(UA)
            .max_redirects(0) // followed by hand, so every hop's host is checked
            .build()
            .into();
        Updater {
            agent,
            exe: std::env::current_exe().ok(),
            found: Mutex::new(None),
            busy: Mutex::new(()),
            done: AtomicU64::new(0),
            total: AtomicU64::new(0),
            installed: AtomicBool::new(false),
        }
    }

    pub fn exe(&self) -> Option<&Path> {
        self.exe.as_deref()
    }

    /// True once a new exe is in place (the app may then restart into it).
    pub fn installed(&self) -> bool {
        self.installed.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Value {
        let cur = current_version();
        let Some(curv) = parse_version(cur) else { return json!({ "error": "unknown app version" }) };
        let url = format!("https://api.github.com/repos/{REPO}/releases?per_page=20");
        let mut r = match self
            .agent
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .call()
        {
            Ok(r) => r,
            Err(e) => return json!({ "error": format!("network error: {e}") }),
        };
        let status = r.status().as_u16();
        if status != 200 {
            return json!({ "error": format!("GitHub answered HTTP {status}") });
        }
        let list = match r.body_mut().with_config().limit(4 << 20).read_to_vec() {
            Ok(b) => match serde_json::from_slice::<Vec<Value>>(&b) {
                Ok(l) => l,
                Err(_) => return json!({ "error": "GitHub sent an unexpected answer" }),
            },
            Err(e) => return json!({ "error": format!("read error: {e}") }),
        };
        let res = newer_releases(&list, curv);
        *self.found.lock().unwrap() = res.as_ref().map(|(f, _)| f.clone());
        match res {
            None => json!({ "current": cur, "newer": false }),
            Some((f, notes)) => json!({
                "current": cur,
                "newer": true,
                "latest": f.tag,
                "page": format!("https://github.com/{REPO}/releases/tag/{}", f.tag),
                "can_install": f.asset.is_some() && self.exe.is_some(),
                "size": f.asset.as_ref().map(|a| a.size),
                "releases": notes,
            }),
        }
    }

    pub fn progress(&self) -> Value {
        json!({ "done": self.done.load(Ordering::Relaxed), "total": self.total.load(Ordering::Relaxed) })
    }

    /// Downloads, verifies and swaps in the newest release found by the last `check`.
    pub fn install(&self) -> Result<String, String> {
        let _g = self.busy.try_lock().map_err(|_| "The update is already being installed".to_string())?;
        let f = self.found.lock().unwrap().clone().ok_or("Check for updates first")?;
        if self.installed() {
            return Ok(f.tag);
        }
        let cur = parse_version(current_version()).ok_or("unknown app version")?;
        if f.version <= cur {
            return Err("You already have the newest version".into());
        }
        let a = f.asset.as_ref().ok_or("This release has no Cloudwave.exe to install; get it from the release page")?;
        let exe = self.exe.clone().ok_or("Couldn't tell where Cloudwave.exe is")?;
        let dir = exe.parent().ok_or("Couldn't tell where Cloudwave.exe is")?;
        let name = exe.file_name().ok_or("Couldn't tell where Cloudwave.exe is")?.to_string_lossy().into_owned();
        let tmp = dir.join(format!("{name}.download"));
        let old = dir.join(format!("{name}.old"));

        self.done.store(0, Ordering::Relaxed);
        self.total.store(a.size, Ordering::Relaxed);
        let data = self.download(a)?;
        if data.len() as u64 != a.size {
            return Err("The download was incomplete; please try again".into());
        }
        if sha256(&data) != Some(a.sha256) {
            return Err("The download didn't match GitHub's checksum, so it wasn't installed".into());
        }
        if !data.starts_with(b"MZ") {
            return Err("The download isn't a Windows program, so it wasn't installed".into());
        }

        let folder_err = |e: std::io::Error| format!("Couldn't write to Cloudwave's folder ({e}); get the update from the release page");
        let _ = std::fs::remove_file(&tmp);
        {
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).map_err(folder_err)?;
            let w = file.write_all(&data).and_then(|_| file.sync_all());
            if let Err(e) = w {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err(folder_err(e));
            }
        }
        let _ = std::fs::remove_file(&old);
        if let Err(e) = retry(|| std::fs::rename(&exe, &old)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(folder_err(e));
        }
        if let Err(e) = retry(|| std::fs::rename(&tmp, &exe)) {
            // put the current version back so Cloudwave keeps working
            let _ = retry(|| std::fs::rename(&old, &exe));
            let _ = std::fs::remove_file(&tmp);
            return Err(folder_err(e));
        }
        self.installed.store(true, Ordering::SeqCst);
        Ok(f.tag)
    }

    fn download(&self, a: &Asset) -> Result<Vec<u8>, String> {
        let mut url = Url::parse(&a.url).map_err(|_| "bad download address".to_string())?;
        for _ in 0..6 {
            if !download_host_ok(&url) {
                return Err("The download was redirected somewhere unexpected, so it was stopped".into());
            }
            let mut r = self
                .agent
                .get(url.as_str())
                .header("Accept", "application/octet-stream")
                .call()
                .map_err(|e| format!("network error: {e}"))?;
            let s = r.status().as_u16();
            if (300..400).contains(&s) {
                let loc = r.headers().get("location").and_then(|v| v.to_str().ok()).ok_or("GitHub sent a bad redirect")?;
                url = url.join(loc).map_err(|_| "GitHub sent a bad redirect".to_string())?;
                continue;
            }
            if s != 200 {
                return Err(format!("GitHub answered HTTP {s}"));
            }
            let mut reader = r.body_mut().with_config().limit(a.size + 1).reader();
            let mut buf = Vec::with_capacity(a.size as usize);
            let mut chunk = vec![0u8; 64 * 1024];
            loop {
                let n = reader.read(&mut chunk).map_err(|e| format!("download failed: {e}"))?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() as u64 > a.size {
                    return Err("The download was bigger than expected, so it was stopped".into());
                }
                self.done.store(buf.len() as u64, Ordering::Relaxed);
            }
            return Ok(buf);
        }
        Err("Too many redirects".into())
    }
}

/// File operations right after a download can briefly fail while antivirus scans the file.
fn retry(mut f: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut last = Ok(());
    for i in 0..5 {
        last = f();
        if last.is_ok() {
            return last;
        }
        std::thread::sleep(Duration::from_millis(200 * (i + 1)));
    }
    last
}

/// Waits (up to 15 s) for the previous Cloudwave process to exit after it started this one, so
/// the two never use the WebView2 profile at the same time.
pub fn wait_for_process(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    if pid == 0 || pid == std::process::id() {
        return;
    }
    // SAFETY: plain Win32 calls; the handle is closed exactly once.
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !h.is_null() {
            WaitForSingleObject(h, 15_000);
            CloseHandle(h);
        }
    }
}

/// Removes what an update leaves next to the exe (the previous version, an unfinished download),
/// retrying in the background while the old process may still be closing.
pub fn clean_up(exe: Option<&Path>) {
    let Some(exe) = exe else { return };
    let (Some(dir), Some(name)) = (exe.parent(), exe.file_name()) else { return };
    let name = name.to_string_lossy();
    let leftovers = [dir.join(format!("{name}.old")), dir.join(format!("{name}.download"))];
    if !leftovers.iter().any(|p| p.exists()) {
        return;
    }
    std::thread::spawn(move || {
        for _ in 0..20 {
            for p in &leftovers {
                let _ = std::fs::remove_file(p);
            }
            if !leftovers.iter().any(|p| p.exists()) {
                return;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("10.0.12"), Some((10, 0, 12)));
        for bad in ["", "v1.2", "1.2.3.4", "v1.2.3-beta", "1..3", "v+1.2.3", "1.2.x", "v01234567890.0.0"] {
            assert_eq!(parse_version(bad), None, "{bad}");
        }
        assert!(parse_version("v1.10.0") > parse_version("v1.9.9"));
        assert!(parse_version(current_version()).is_some());
    }

    #[test]
    fn digests_and_hashing() {
        let abc = parse_digest("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad").unwrap();
        assert_eq!(sha256(b"abc"), Some(abc));
        assert_eq!(parse_digest("sha256:+a7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), None);
        assert_eq!(parse_digest("sha1:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), None);
        assert_eq!(parse_digest("sha256:ba78"), None);
    }

    #[test]
    fn download_hosts() {
        let ok = |s: &str| download_host_ok(&Url::parse(s).unwrap());
        assert!(ok("https://github.com/Knuckleheaded/Cloudwave/releases/download/v1.2.1/Cloudwave.exe"));
        assert!(ok("https://release-assets.githubusercontent.com/x"));
        assert!(ok("https://objects.githubusercontent.com/x"));
        assert!(!ok("http://github.com/x"));
        assert!(!ok("https://github.com:444/x"));
        assert!(!ok("https://evilgithub.com/x"));
        assert!(!ok("https://githubusercontent.com.evil.net/x"));
    }

    fn release(tag: &str, draft: bool, pre: bool, asset: Value) -> Value {
        json!({ "tag_name": tag, "name": format!("Cloudwave {tag}"), "draft": draft, "prerelease": pre,
                "published_at": "2026-12-03T10:00:00Z", "body": format!("notes for {tag}"), "assets": [asset] })
    }
    fn asset(tag: &str) -> Value {
        json!({ "name": "Cloudwave.exe", "state": "uploaded", "size": 4_498_432u64,
                "digest": "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                "browser_download_url": format!("https://github.com/Knuckleheaded/Cloudwave/releases/download/{tag}/Cloudwave.exe") })
    }

    #[test]
    fn picks_newer_releases() {
        let list = vec![
            release("v1.3.0", true, false, asset("v1.3.0")),  // draft: ignored
            release("v1.2.3", false, true, asset("v1.2.3")),  // pre-release: ignored
            release("v1.2.2", false, false, asset("v1.2.2")),
            release("v1.2.10", false, false, asset("v1.2.10")),
            release("v1.2.1", false, false, asset("v1.2.1")), // current
            release("v1.0.0", false, false, asset("v1.0.0")),
            release("nightly", false, false, asset("nightly")),
        ];
        let (f, notes) = newer_releases(&list, (1, 2, 1)).unwrap();
        assert_eq!(f.tag, "v1.2.10");
        assert_eq!(f.version, (1, 2, 10));
        assert!(f.asset.is_some());
        let tags: Vec<&str> = notes.iter().map(|n| n["tag"].as_str().unwrap()).collect();
        assert_eq!(tags, ["v1.2.10", "v1.2.2"]);
        assert!(newer_releases(&list, (1, 2, 10)).is_none());
        assert!(newer_releases(&list, (9, 0, 0)).is_none());
    }

    #[test]
    fn rejects_bad_assets() {
        let check = |a: Value| newer_releases(&[release("v2.0.0", false, false, a)], (1, 0, 0)).unwrap().0.asset;
        assert!(check(asset("v2.0.0")).is_some());
        let mut a = asset("v2.0.0");
        a["browser_download_url"] = json!("https://evil.example/Cloudwave.exe");
        assert!(check(a).is_none());
        let mut a = asset("v2.0.0");
        a["browser_download_url"] = json!("https://github.com/someone/else/releases/download/v2.0.0/Cloudwave.exe");
        assert!(check(a).is_none());
        let mut a = asset("v2.0.0");
        a["digest"] = Value::Null;
        assert!(check(a).is_none());
        let mut a = asset("v2.0.0");
        a["size"] = json!(10);
        assert!(check(a).is_none());
        let mut a = asset("v2.0.0");
        a["state"] = json!("starter");
        assert!(check(a).is_none());
        let mut a = asset("v2.0.0");
        a["name"] = json!("Other.exe");
        assert!(check(a).is_none());
    }
}
