#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod discord;
mod dpapi;
mod net;
mod stats;
mod thumbbar;
mod tray;
mod update;
mod usage;

use std::sync::Arc;
use std::time::{Duration, Instant};
use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Fullscreen, Icon, ResizeDirection, Window, WindowBuilder};
use url::Url;
use wry::{MemoryUsageLevel, NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

const APP_URL: &str = "https://app.localhost/";
const TRAY_URL: &str = "https://app.localhost/tray.html";

pub enum UserEvent {
    Ipc(String),
    LoginIpc(String),
    LoginResult(Result<(), String>),
    /// The saved sign-in expired: sign in again silently, then answer whether that worked.
    Renew(std::sync::mpsc::Sender<bool>),
    BridgeCall(BridgeCall),
    BridgeIpc(String),
    Discord(String),
    Tray(tray::TrayEvent),
    TrayIpc(String),
}

type BridgeReply = std::sync::mpsc::Sender<Result<(u16, Vec<u8>), String>>;

/// A write request (POST/PUT/DELETE to api-v2) to be sent from a real SoundCloud page.
pub struct BridgeCall {
    id: u64,
    method: String,
    url: String,
    auth: String,
    body: Option<String>,
    reply: BridgeReply,
}

/// Runs in the hidden "bridge" window (a soundcloud.com page in the signed-in browser profile).
/// SoundCloud's bot protection (DataDome) rejects account changes that don't come from a
/// browser, so the app sends them from here, exactly as soundcloud.com itself does. If SoundCloud
/// answers with a security check, the window is shown with DataDome's own captcha for the *user*
/// to solve; the app never solves or skips it. Only DataDome captcha frames are accepted.
const BRIDGE_JS: &str = r#"
(function () {
  var h = location.hostname;
  if (location.protocol !== 'https:' || (h !== 'soundcloud.com' && !h.endsWith('.soundcloud.com'))) return;
  function post(o) { try { window.ipc.postMessage(JSON.stringify(o)); } catch (e) {} }
  var CAPTCHA = /^https:\/\/([a-z0-9-]+\.)*captcha-delivery\.com$/;
  var API = /^https:\/\/api-v2\.soundcloud\.com\//;
  var overlay = null, waiting = [];
  function ddCookie() { var m = document.cookie.match(/(?:^|;\s*)datadome=([^;]+)/); return m ? m[1] : ''; }
  function send(c, creds, cb) {
    var x = new XMLHttpRequest();
    x.open(c.m, c.u, true);
    x.withCredentials = creds;
    x.setRequestHeader('Authorization', c.a);
    x.setRequestHeader('Accept', 'application/json, text/javascript, */*; q=0.01');
    // JSON bodies start with { or [; anything else is a form, as soundcloud.com sends comments
    if (c.b != null) x.setRequestHeader('Content-Type', /^[{\[]/.test(c.b) ? 'application/json' : 'application/x-www-form-urlencoded; charset=UTF-8');
    if (!creds) { var dd = ddCookie(); if (dd) x.setRequestHeader('X-DataDome-ClientId', dd); }
    x.onload = function () { cb(x.status, x.responseText || ''); };
    x.onerror = function () { cb(0, ''); };
    x.send(c.b == null ? null : c.b);
  }
  function captchaUrl(status, text) {
    if (status !== 403) return null;
    try { var u = JSON.parse(text).url; var p = new URL(u); return p.protocol === 'https:' && CAPTCHA.test(p.origin) ? p.href : null; } catch (e) { return null; }
  }
  function showCaptcha(url) {
    if (overlay) return;
    post({ t: 'captcha' });
    document.documentElement.style.cssText = 'background:#101018';
    overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#101018;display:flex;flex-direction:column;font:14px Segoe UI,system-ui,sans-serif;color:#f4f4f7';
    var bar = document.createElement('div');
    bar.style.cssText = 'padding:14px 18px;line-height:1.45;background:#16161f;border-bottom:1px solid #2a2a36';
    var b = document.createElement('b'); b.textContent = 'SoundCloud security check';
    var s = document.createElement('div'); s.style.cssText = 'color:#a9a9b8;font-size:13px';
    s.textContent = 'SoundCloud wants to make sure you’re human before changing your account. Complete the check below — Cloudwave continues automatically.';
    bar.appendChild(b); bar.appendChild(s);
    var f = document.createElement('iframe');
    f.src = url; f.style.cssText = 'flex:1;border:0;width:100%;background:#fff';
    overlay.appendChild(bar); overlay.appendChild(f);
    (document.body || document.documentElement).appendChild(overlay);
  }
  // DataDome's captcha frame reports success with the new session cookie (what SoundCloud's own
  // page does with it too). Only accept it from DataDome's origin and only a datadome cookie.
  window.addEventListener('message', function (e) {
    if (!CAPTCHA.test(e.origin)) return;
    var d = e.data;
    try { if (typeof d === 'string') d = JSON.parse(d); } catch (x) { return; }
    if (!d || typeof d.cookie !== 'string' || !/^datadome=[^;\s]+/.test(d.cookie)) return;
    document.cookie = d.cookie;
    if (overlay) { overlay.remove(); overlay = null; }
    post({ t: 'solved' });
    var w = waiting; waiting = [];
    w.forEach(function (c) { run(c, true); });
  });
  function run(c, retried) {
    send(c, true, function (st, txt) {
      if (st === 0) {
        // credentialed CORS refused: send the DataDome id as a header instead (as DataDome's own tag can)
        return send(c, false, function (st2, txt2) { finish(c, st2, txt2, retried); });
      }
      finish(c, st, txt, retried);
    });
  }
  function finish(c, st, txt, retried) {
    var cu = captchaUrl(st, txt);
    if (cu && !retried) { waiting.push(c); showCaptcha(cu); return; }
    post({ t: 'res', id: c.id, s: st, b: txt.length > 4000000 ? '' : txt });
  }
  window.__cw = {
    call: function (id, m, u, a, b) {
      if (!API.test(u) || !/^(POST|PUT|DELETE)$/.test(m)) { post({ t: 'res', id: id, s: 400, b: '' }); return; }
      run({ id: id, m: m, u: u, a: a, b: b }, false);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { post({ t: 'ready' }); });
  else post({ t: 'ready' });
})();
"#;

/// Script injected into the SoundCloud sign-in window. It only reports the session credential
/// and the public web client id back to the app; nothing else. The credential is taken from the
/// Authorization header SoundCloud's own web app attaches to its API calls (works for every
/// sign-in method: email code, password, Google, Apple), with the legacy cookie as a fallback.
const LOGIN_JS: &str = r#"
(function () {
  var h = location.hostname;
  if (location.protocol !== 'https:' || (h !== 'soundcloud.com' && !h.endsWith('.soundcloud.com'))) return;
  var sentCid = false, lastAuth = '';
  function isApi(u) {
    try { var x = new URL(u, location.href); return x.protocol === 'https:' && /(^|\.)soundcloud\.com$/.test(x.hostname) && /^api/.test(x.hostname); } catch (e) { return false; }
  }
  function report(v) {
    v = String(v || '').trim();
    if (!/^(OAuth|Bearer) \S{8,}$/i.test(v) || v === lastAuth) return;
    lastAuth = v;
    try { window.ipc.postMessage(JSON.stringify({ t: 'token', v: v })); } catch (e) {}
  }
  try {
    var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (m, u) { this.__cwApi = isApi(u); return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (this.__cwApi && /^authorization$/i.test(k)) report(v); return XS.apply(this, arguments); };
    var F = window.fetch;
    if (F) window.fetch = function (input, init) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url) || String(input);
        if (isApi(u)) {
          var hs = (init && init.headers) || (input && input.headers);
          if (hs) {
            if (typeof hs.get === 'function') report(hs.get('authorization'));
            else if (Array.isArray(hs)) hs.forEach(function (p) { if (/^authorization$/i.test(p[0])) report(p[1]); });
            else for (var k in hs) if (/^authorization$/i.test(k)) report(hs[k]);
          }
        }
      } catch (e) {}
      return F.apply(this, arguments);
    };
  } catch (e) {}
  function scan() {
    try {
      var m = document.cookie.match(/(?:^|;\s*)oauth_token=([^;]+)/);
      if (m) report('OAuth ' + decodeURIComponent(m[1]));
      if (!sentCid) {
        var es = performance.getEntriesByType('resource');
        for (var i = es.length - 1; i >= 0; i--) {
          var mm = /[?&]client_id=([A-Za-z0-9]{32})(?:&|$)/.exec(es[i].name);
          if (mm) { window.ipc.postMessage(JSON.stringify({ t: 'cid', v: mm[1] })); sentCid = true; break; }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 1000);
})();
"#;

/// Runs before page scripts in the main window: reports load/parse errors over IPC to ui.log.
const DIAG_JS: &str = r#"
(function () {
  if (location.origin !== 'https://app.localhost') return;
  function send(m) { try { window.ipc.postMessage('log:' + String(m).slice(0, 1500)); } catch (e) {} }
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) send('load failed: ' + (t.src || t.href));
    else send('error: ' + e.message + ' @' + e.filename + ':' + e.lineno + ':' + e.colno);
  }, true);
  document.addEventListener('securitypolicyviolation', function (e) { send('csp: ' + e.violatedDirective + ' ' + e.blockedURI); });
  window.addEventListener('DOMContentLoaded', function () { send('dom ready, scripts=' + document.scripts.length + ', cw=' + typeof window.cw); });
  window.addEventListener('load', function () { setTimeout(function () { send('loaded, cw=' + typeof window.cw + ', gated=' + document.body.classList.contains('gated')); }, 1500); });
})();
"#;

fn host_matches(u: &Url, allowed: &[&str]) -> bool {
    let h = u.host_str().unwrap_or("").to_ascii_lowercase();
    allowed.iter().any(|a| h == *a || h.ends_with(&format!(".{a}")))
}

/// Pages the sign-in window may show (SoundCloud + the identity providers it offers + its bot check).
fn login_nav_allowed(s: &str) -> bool {
    if s == "about:blank" {
        return true;
    }
    let Ok(u) = Url::parse(s) else { return false };
    u.scheme() == "https"
        && host_matches(
            &u,
            &[
                "soundcloud.com",
                "sndcdn.com",
                "google.com",
                "gstatic.com",
                "googleusercontent.com",
                "apple.com",
                "facebook.com",
                "captcha-delivery.com",
                "datadome.co",
            ],
        )
}

/// Pages the hidden bridge window may show: soundcloud.com only (no other site, not even the
/// sign-in providers), because account changes are run with the session credential in that page.
fn bridge_nav_allowed(s: &str) -> bool {
    let Ok(u) = Url::parse(s) else { return false };
    u.scheme() == "https" && u.port().is_none() && host_matches(&u, &["soundcloud.com"])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_stays_on_soundcloud() {
        assert!(bridge_nav_allowed(BRIDGE_URL));
        assert!(bridge_nav_allowed("https://soundcloud.com/discover"));
        assert!(bridge_nav_allowed("https://m.soundcloud.com/x"));
        for bad in [
            "http://soundcloud.com/robots.txt",
            "https://soundcloud.com:8443/robots.txt",
            "https://evilsoundcloud.com/",
            "https://soundcloud.com.evil.net/",
            "https://sites.googleusercontent.com/x",
            "https://accounts.google.com/",
            "https://geo.captcha-delivery.com/captcha/",
            "about:blank",
            "javascript:alert(1)",
        ] {
            assert!(!bridge_nav_allowed(bad), "{bad}");
        }
    }
}

/// Run in the bridge page before every call: if that page isn't soundcloud.com (whatever it is,
/// it can't fake `location`), the call isn't made, so the credential never reaches another site.
const BRIDGE_GUARD: &str = r"/^https:\/\/([a-z0-9-]+\.)*soundcloud\.com$/.test(location.origin)&&window.__cw&&";

/// Opens a link in the user's browser, but only well-known https sites.
fn open_external(s: &str) {
    let Ok(u) = Url::parse(s) else { return };
    if u.scheme() != "https" || !host_matches(&u, &["soundcloud.com", "squig.link", "github.com", "catppuccin.com", "discord.com"]) {
        return;
    }
    let _ = std::process::Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", u.as_str()])
        .spawn();
}

/// Window/taskbar icon: the multi-size Cloudwave .ico embedded by build.rs (resource id 1), so
/// Windows picks the crisp 16/24/32/48 px frame for each DPI. Falls back to a drawn disc.
fn make_icon(px: u32) -> Icon {
    Icon::from_resource(1, Some(tao::dpi::PhysicalSize::new(px, px))).unwrap_or_else(|_| make_icon_fallback())
}

/// (title-bar icon, taskbar/Alt+Tab icon) sized for the display scale so they stay sharp.
fn window_icons(t: &tao::event_loop::EventLoopWindowTarget<UserEvent>) -> (Icon, Icon) {
    let s = t.primary_monitor().map(|m| m.scale_factor()).unwrap_or(1.0).clamp(1.0, 4.0);
    (make_icon((16.0 * s).round() as u32), make_icon((32.0 * s).round() as u32))
}

fn make_icon_fallback() -> Icon {
    const N: u32 = 64;
    let mut px = vec![0u8; (N * N * 4) as usize];
    let c = (N as f32 - 1.0) / 2.0;
    for y in 0..N {
        for x in 0..N {
            let dx = x as f32 - c;
            let dy = y as f32 - c;
            let d = (dx * dx + dy * dy).sqrt();
            let i = ((y * N + x) * 4) as usize;
            if d <= c {
                let t = (x + y) as f32 / (2.0 * N as f32);
                let (mut r, mut g, mut b) = (255.0, 90.0 - 40.0 * t, 31.0 + 130.0 * t);
                // concentric grooves + label
                if d < c * 0.34 {
                    r = 20.0;
                    g = 20.0;
                    b = 28.0;
                } else if (d as i32) % 5 == 0 {
                    r *= 0.85;
                    g *= 0.85;
                    b *= 0.85;
                }
                if d < c * 0.1 {
                    r = 255.0;
                    g = 255.0;
                    b = 255.0;
                }
                let a = ((c - d).clamp(0.0, 1.0) * 255.0) as u8;
                px[i..i + 4].copy_from_slice(&[r as u8, g as u8, b as u8, a]);
            }
        }
    }
    Icon::from_rgba(px, N, N).expect("icon")
}

fn resize_dir(s: &str) -> Option<ResizeDirection> {
    Some(match s {
        "n" => ResizeDirection::North,
        "s" => ResizeDirection::South,
        "e" => ResizeDirection::East,
        "w" => ResizeDirection::West,
        "ne" => ResizeDirection::NorthEast,
        "nw" => ResizeDirection::NorthWest,
        "se" => ResizeDirection::SouthEast,
        "sw" => ResizeDirection::SouthWest,
        _ => return None,
    })
}

struct Login {
    window: Window,
    webview: WebView,
    _ctx: WebContext,
    /// Hidden: renewing an expired sign-in by itself (see UserEvent::Renew). Shown if the user
    /// clicks "Sign in" meanwhile.
    silent: Option<Instant>,
    shown: Arc<std::sync::atomic::AtomicBool>,
}

impl Login {
    fn show(&mut self) {
        if self.silent.take().is_some() {
            let _ = self.webview.load_url("https://soundcloud.com/signin");
        }
        self.shown.store(true, std::sync::atomic::Ordering::Relaxed);
        self.window.set_visible(true);
        self.window.set_focus();
    }
}

/// How long a silent sign-in may take: SoundCloud's site, when it's still signed in, hands over a
/// fresh credential within seconds of loading.
const SILENT_LOGIN: Duration = Duration::from_secs(25);

fn open_login(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    proxy: &EventLoopProxy<UserEvent>,
    data_dir: &std::path::Path,
    silent: bool,
) -> Option<Login> {
    let (small, big) = window_icons(target);
    let window = WindowBuilder::new()
        .with_title("Sign in to SoundCloud — Cloudwave")
        .with_inner_size(LogicalSize::new(520.0, 780.0))
        .with_visible(!silent)
        .with_window_icon(Some(small))
        .with_taskbar_icon(Some(big))
        .build(target)
        .ok()?;
    let mut ctx = WebContext::new(Some(data_dir.join("webview-login")));
    let p = proxy.clone();
    // A hidden page never opens anything: no browser tabs, no pop-up windows.
    let shown = Arc::new(std::sync::atomic::AtomicBool::new(!silent));
    let (s1, s2) = (shown.clone(), shown.clone());
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        // signed in on SoundCloud's site already: its home page uses (and so hands over) a fresh credential
        .with_url(if silent { "https://soundcloud.com/" } else { "https://soundcloud.com/signin" })
        .with_initialization_script(LOGIN_JS)
        .with_devtools(false)
        .with_ipc_handler(move |req| {
            let ok = Url::parse(&req.uri().to_string())
                .map(|u| u.scheme() == "https" && host_matches(&u, &["soundcloud.com"]))
                .unwrap_or(false);
            if ok {
                let _ = p.send_event(UserEvent::LoginIpc(req.into_body()));
            }
        })
        .with_navigation_handler(move |u| {
            if login_nav_allowed(&u) {
                true
            } else {
                if s1.load(std::sync::atomic::Ordering::Relaxed) {
                    open_external(&u);
                }
                false
            }
        })
        .with_new_window_req_handler(move |u, _| {
            if s2.load(std::sync::atomic::Ordering::Relaxed) && login_nav_allowed(&u) {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        })
        .build(&window)
        .ok()?;
    Some(Login { window, webview, _ctx: ctx, silent: silent.then(Instant::now), shown })
}

/// Hidden soundcloud.com page used to send account changes (see BRIDGE_JS). Created on demand,
/// closed after a short idle period. Shown only when SoundCloud asks for a security check.
struct Bridge {
    window: Window,
    webview: WebView,
    _ctx: WebContext,
    ready: bool,
    visible: bool,
    queue: Vec<String>,
    pending: std::collections::HashMap<u64, BridgeReply>,
    last_used: Instant,
}

const BRIDGE_IDLE: Duration = Duration::from_secs(12);
const BRIDGE_CONNECT: Duration = Duration::from_secs(25);
// A tiny soundcloud.com document: gives the bridge SoundCloud's origin and cookies without
// running the whole SoundCloud web app in the background.
const BRIDGE_URL: &str = "https://soundcloud.com/robots.txt";

fn open_bridge(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    proxy: &EventLoopProxy<UserEvent>,
    data_dir: &std::path::Path,
) -> Option<Bridge> {
    let (small, big) = window_icons(target);
    let window = WindowBuilder::new()
        .with_title("SoundCloud security check — Cloudwave")
        .with_inner_size(LogicalSize::new(520.0, 720.0))
        .with_visible(false)
        .with_window_icon(Some(small))
        .with_taskbar_icon(Some(big))
        .build(target)
        .ok()?;
    // Same isolated profile as the sign-in window: it holds SoundCloud's own cookies.
    let mut ctx = WebContext::new(Some(data_dir.join("webview-login")));
    let p = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_url(BRIDGE_URL)
        .with_initialization_script(BRIDGE_JS)
        .with_devtools(false)
        .with_ipc_handler(move |req| {
            let ok = Url::parse(&req.uri().to_string())
                .map(|u| u.scheme() == "https" && host_matches(&u, &["soundcloud.com"]))
                .unwrap_or(false);
            if ok {
                let _ = p.send_event(UserEvent::BridgeIpc(req.into_body()));
            }
        })
        // The session credential is handed to whatever page this window shows, so it may only
        // ever show soundcloud.com itself (the security check runs in a frame inside it).
        .with_navigation_handler(|u| bridge_nav_allowed(&u))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .build(&window)
        .ok()?;
    Some(Bridge {
        window,
        webview,
        _ctx: ctx,
        ready: false,
        visible: false,
        queue: Vec::new(),
        pending: Default::default(),
        last_used: Instant::now(),
    })
}

fn close_bridge(bridge: &mut Option<Bridge>, why: &str) {
    if let Some(b) = bridge.take() {
        for (_, tx) in b.pending {
            let _ = tx.send(Err(why.to_string()));
        }
    }
}

/// The mini player that opens from the tray icon: a small borderless window showing ui/tray.html.
/// Created on the first right-click, closed again after a while unused.
struct TrayPopup {
    window: Window,
    webview: WebView,
    shown: bool,
    shown_at: Instant,
    hidden_at: Instant,
}

impl TrayPopup {
    fn show(&mut self) {
        let _ = self.webview.set_visible(true);
        self.window.set_visible(true);
        self.window.set_focus();
        self.shown = true;
        self.shown_at = Instant::now();
        tray::watch_popup(Some(self.window.hwnd()));
    }

    fn hide(&mut self) {
        if self.shown {
            tray::watch_popup(None);
            self.window.set_visible(false);
            let _ = self.webview.set_visible(false); // its page stops ticking while hidden
            self.shown = false;
            self.hidden_at = Instant::now();
        }
    }
}

impl Drop for TrayPopup {
    fn drop(&mut self) {
        if self.shown {
            tray::watch_popup(None);
        }
    }
}

/// Mini player size in logical pixels (scaled for the monitor it opens on).
const POP_W: f64 = 340.0;
const POP_H: f64 = 150.0;
const POP_IDLE: Duration = Duration::from_secs(15);
/// How long "Exit" waits for the page to save the last song and stats before quitting anyway.
const EXIT_GRACE: Duration = Duration::from_millis(2500);

fn open_tray_popup(
    target: &tao::event_loop::EventLoopWindowTarget<UserEvent>,
    ctx: &mut WebContext,
    state: &Arc<net::State>,
    proxy: &EventLoopProxy<UserEvent>,
) -> Option<TrayPopup> {
    let window = WindowBuilder::new()
        .with_title("Cloudwave")
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_skip_taskbar(true)
        .with_visible(false)
        .with_inner_size(LogicalSize::new(POP_W, POP_H))
        .build(target)
        .ok()?;
    round_corners(&window);
    let st = state.clone();
    let p = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(ctx)
        .with_url(TRAY_URL)
        .with_https_scheme(true)
        .with_background_color((16, 16, 24, 255))
        // same engine options as the main window: both share one browser process
        .with_autoplay(true)
        .with_devtools(false)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        // the mini player only gets its own page and cover pictures from the backend
        .with_asynchronous_custom_protocol("app".into(), move |_id, req, responder| {
            let allowed = req.method().as_str() == "GET" && matches!(req.uri().path(), "/tray.html" | "/tray.js" | "/img");
            if !allowed {
                let mut r = wry::http::Response::new(Vec::new());
                *r.status_mut() = wry::http::StatusCode::NOT_FOUND;
                responder.respond(r);
                return;
            }
            let st = st.clone();
            std::thread::spawn(move || responder.respond(st.handle(req)));
        })
        .with_ipc_handler(move |req| {
            if req.uri().to_string().starts_with(TRAY_URL) {
                let _ = p.send_event(UserEvent::TrayIpc(req.into_body()));
            }
        })
        .with_navigation_handler(|u| u == TRAY_URL)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .build(&window)
        .ok()?;
    Some(TrayPopup { window, webview, shown: false, shown_at: Instant::now(), hidden_at: Instant::now() })
}

/// Rounded corners on Windows 11 (ignored by Windows 10).
fn round_corners(w: &Window) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    let pref = DWMWCP_ROUND;
    // SAFETY: a live window handle and a 4-byte value, as this attribute expects.
    unsafe {
        DwmSetWindowAttribute(w.hwnd() as _, DWMWA_WINDOW_CORNER_PREFERENCE as u32, &pref as *const i32 as *const _, 4);
    }
}

/// Puts the mini player just above (or beside) the tray icon at screen point x, y, inside the
/// monitor's work area so the taskbar never covers it, wherever the taskbar is.
fn place_popup(w: &Window, x: i32, y: i32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    // SAFETY: the out-parameters are valid, correctly sized locals.
    let (work, dpi) = unsafe {
        let mon = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST);
        let mut mi: MONITORINFO = std::mem::zeroed();
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let work = (GetMonitorInfoW(mon, &mut mi) != 0).then_some(mi.rcWork);
        let (mut dx, mut dy) = (96u32, 96u32);
        if GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) != 0 {
            dx = 96;
        }
        (work, dx)
    };
    let s = dpi.clamp(96, 96 * 5) as f64 / 96.0;
    let (pw, ph) = ((POP_W * s).round() as i32, (POP_H * s).round() as i32);
    let gap = (10.0 * s).round() as i32;
    let (mut px, mut py) = (x - pw / 2, y - ph - gap);
    if let Some(r) = work {
        px = px.clamp(r.left + gap, (r.right - pw - gap).max(r.left + gap));
        py = py.clamp(r.top + gap, (r.bottom - ph - gap).max(r.top + gap));
    }
    // moving to another monitor can rescale the window, so size it after the move and settle again
    w.set_outer_position(PhysicalPosition::new(px, py));
    w.set_inner_size(PhysicalSize::new(pw as u32, ph as u32));
    w.set_outer_position(PhysicalPosition::new(px, py));
}

/// Leaves the pinned mode (remembering where the mini player was) and tells its page.
fn unpin(p: &TrayPopup, mini: &mut bool, mini_at: &mut Option<(i32, i32)>) {
    if *mini {
        *mini = false;
        if let Some(a) = popup_anchor(&p.window) {
            *mini_at = Some(a);
        }
        let _ = p.webview.evaluate_script("window.tray&&window.tray.pin(false)");
    }
}

/// The point place_popup would need to put the mini player back exactly where it is now.
fn popup_anchor(w: &Window) -> Option<(i32, i32)> {
    let p = w.outer_position().ok()?;
    let s = w.inner_size();
    let gap = (10.0 * w.scale_factor()).round() as i32;
    Some((p.x + s.width as i32 / 2, p.y + s.height as i32 + gap))
}

/// Shows or hides the main page. Hidden (minimized, in the tray, or behind the pinned mini player)
/// Chromium stops drawing it and is asked to give back the memory it can spare (caches, freed
/// heap); its scripts and the audio keep running. Shown again, it goes back to normal.
fn show_page(webview: &WebView, on: bool) {
    if on {
        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = webview.set_visible(true);
    } else {
        let _ = webview.set_visible(false);
        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Low);
    }
}

/// Shows the main window again (from the tray, or when Cloudwave is started a second time).
fn show_main(window: &Window, webview: &WebView) {
    window.set_visible(true);
    if window.is_minimized() {
        window.set_minimized(false);
    }
    show_page(webview, true);
    window.set_focus();
}

/// Short hover text for the tray icon from the page's now-playing state.
fn tray_tip(v: &serde_json::Value) -> String {
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let (title, artist) = (s("title"), s("artist"));
    match (title.is_empty(), artist.is_empty()) {
        (true, _) => "Cloudwave".into(),
        (false, true) => format!("{title} – Cloudwave"),
        (false, false) => format!("{title} · {artist}"),
    }
}

/// Window (taskbar) title from the tray text: no control characters, at most 200 characters.
fn window_title(tip: &str) -> String {
    let t: String = tip.chars().map(|c| if c.is_control() { ' ' } else { c }).take(200).collect();
    let t = t.trim();
    if t.is_empty() { "Cloudwave".into() } else { t.into() }
}

/// True if another Cloudwave (1.4.2 or later) is running right now. The named mutex lives as long
/// as this process does.
fn another_instance_running() -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let name: Vec<u16> = "Local\\Cloudwave.App\0".encode_utf16().collect();
    // SAFETY: `name` is NUL-terminated and outlives the call; the handle is deliberately kept
    // open until the process exits.
    unsafe {
        let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS
    }
}

/// If a WebView2 profile is still in use when the new browser engine starts (a Cloudwave that's
/// still closing, e.g. right after an update restart), Chromium can't open its storage, deletes it
/// and starts empty: settings, themes and folders gone. So wait until the old engine has really
/// exited. Chromium keeps `EBWebView\lockfile` open (no write sharing) for as long as it runs.
fn wait_for_profile(profile: &std::path::Path) {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARING_VIOLATION: i32 = 32;
    let lock = profile.join("EBWebView").join("lockfile");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match std::fs::OpenOptions::new().read(true).share_mode(0).open(&lock) {
            Err(e) if e.raw_os_error() == Some(SHARING_VIOLATION) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(100))
            }
            _ => return, // free, never created, or still busy after 20 s (then it's a live engine we can share)
        }
    }
}

// Separate artwork from playback and control traffic so a large library cannot stall audio.
type ProtocolJob = Box<dyn FnOnce() + Send>;
fn protocol_workers(count: usize) -> std::sync::mpsc::Sender<ProtocolJob> {
    let (tx, rx) = std::sync::mpsc::channel::<ProtocolJob>();
    let rx = Arc::new(std::sync::Mutex::new(rx));
    for _ in 0..count {
        let rx = rx.clone();
        std::thread::spawn(move || loop {
            let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
            let Ok(run) = job else { break };
            run();
        });
    }
    tx
}

fn main() {
    // Started by the previous version right after an update: let it close first.
    if let Some(pid) = std::env::args().find_map(|a| a.strip_prefix("--updated-from=").and_then(|p| p.parse::<u32>().ok())) {
        update::wait_for_process(pid);
    }
    let data_dir = net::data_dir();
    let _ = std::fs::create_dir_all(&data_dir);
    // Started by Windows at sign-in ("Start with Windows"): open minimized, without taking focus.
    let at_signin = std::env::args().any(|a| a == autostart::ARG);
    // Already running (perhaps hidden in the tray): bring that one forward instead of opening a
    // second window. An older version that can't be woken gets a second window sharing its engine,
    // as before. Otherwise make sure no closing engine still holds the profiles before ours opens them.
    if another_instance_running() {
        if at_signin || tray::wake_running() {
            return;
        }
    } else {
        wait_for_profile(&data_dir.join("webview"));
        wait_for_profile(&data_dir.join("webview-login"));
    }
    // Finish a sign-out from the previous run: wipe the isolated sign-in browser profile.
    if data_dir.join("purge_login").exists() {
        let _ = std::fs::remove_dir_all(data_dir.join("webview-login"));
        let _ = std::fs::remove_file(data_dir.join("purge_login"));
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let state = Arc::new(net::State::new(data_dir.clone()));
    update::clean_up(state.update.exe());
    {
        // Account changes are handed to the bridge window on the UI thread; the calling worker
        // thread waits (up to 5 min, so there's time to solve a security check).
        let p = std::sync::Mutex::new(proxy.clone());
        let next_id = std::sync::atomic::AtomicU64::new(1);
        state.set_bridge(Box::new(move |method, url, auth, body| {
            let (tx, rx) = std::sync::mpsc::channel();
            let id = next_id.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let call = BridgeCall { id, method: method.into(), url: url.into(), auth: auth.into(), body, reply: tx };
            p.lock()
                .map_err(|_| "internal error".to_string())?
                .send_event(UserEvent::BridgeCall(call))
                .map_err(|_| "Cloudwave is closing".to_string())?;
            rx.recv_timeout(Duration::from_secs(300))
                .unwrap_or_else(|_| Err("SoundCloud's security check wasn't completed".into()))
        }));
        // Expired sign-ins are renewed on the UI thread too; the calling worker thread waits.
        let p = std::sync::Mutex::new(proxy.clone());
        state.set_renew(Box::new(move || {
            let (tx, rx) = std::sync::mpsc::channel();
            let sent = p.lock().map(|p| p.send_event(UserEvent::Renew(tx)).is_ok()).unwrap_or(false);
            // a little longer than SILENT_LOGIN: the event loop answers first
            sent && rx.recv_timeout(SILENT_LOGIN + Duration::from_secs(10)).unwrap_or(false)
        }));
    }

    let (small, big) = window_icons(&event_loop);
    let window = WindowBuilder::new()
        .with_title("Cloudwave")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(980.0, 620.0))
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_window_icon(Some(small))
        .with_taskbar_icon(Some(big))
        .with_visible(!at_signin)
        .build(&event_loop)
        .expect("failed to create window");
    if at_signin {
        window.set_minimized(true);
        window.set_visible(true);
    }
    // before the WebView is built: creating it pumps messages, and Explorer's "taskbar button
    // created" message may already arrive then
    thumbbar::init(window.hwnd(), proxy.clone());

    let mut main_ctx = WebContext::new(Some(data_dir.join("webview")));
    let st = state.clone();
    let ipc_proxy = proxy.clone();
    let images = protocol_workers(4);
    let streams = protocol_workers(3);
    let requests = protocol_workers(6);
    let webview = WebViewBuilder::new_with_web_context(&mut main_ctx)
        .with_url(APP_URL)
        .with_https_scheme(true)
        .with_background_color((10, 10, 14, 255))
        .with_autoplay(true)
        .with_devtools(cfg!(debug_assertions))
        .with_browser_accelerator_keys(cfg!(debug_assertions))
        .with_default_context_menus(cfg!(debug_assertions))
        .with_asynchronous_custom_protocol("app".into(), move |_id, req, responder| {
            let st = st.clone();
            let pool = match req.uri().path() {
                "/img" => &images,
                "/media" | "/resolve" => &streams,
                _ => &requests,
            };
            let _ = pool.send(Box::new(move || responder.respond(st.handle(req))));
        })
        .with_initialization_script(if std::env::args().any(|a| a == "--preview") {
            "window.cloudwavePreview = true;"
        } else { "" })
        .with_initialization_script(DIAG_JS)
        .with_ipc_handler(move |req| {
            if req.uri().to_string().starts_with(APP_URL) {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(req.into_body()));
            }
        })
        .with_navigation_handler(|u| {
            if u.starts_with(APP_URL) {
                true
            } else {
                open_external(&u);
                false
            }
        })
        .with_new_window_req_handler(|u, _| {
            open_external(&u);
            NewWindowResponse::Deny
        })
        .build(&window)
        .expect("failed to create WebView2 (is the WebView2 runtime installed?)");

    let mut login: Option<Login> = None;
    let mut bridge: Option<Bridge> = None;
    let discord = {
        let p = proxy.clone();
        discord::spawn(data_dir.clone(), Box::new(move |s| { let _ = p.send_event(UserEvent::Discord(s)); }))
    };
    let mut login_busy = false;
    // waiting for the sign-in window to deliver (see UserEvent::Renew)
    let mut renew_waiters: Vec<std::sync::mpsc::Sender<bool>> = Vec::new();
    let mut tried_token: Option<String> = None;
    let mut seen_cookie_names = String::new();
    let mut next_poll = Instant::now();
    let mut was_max = false;
    let mut was_min = false;
    // Tray: the icon is on while the page's "Keep running in the tray" setting is (it says so at
    // start-up); closing the window then only hides it.
    let mut tray = tray::Tray::new(proxy.clone());
    let mut popup: Option<TrayPopup> = None;
    // The same mini player, pinned: always on top, stays when you click elsewhere, can be dragged,
    // and the main window is hidden meanwhile. `mini_at` is where it was last (see popup_anchor).
    let mut mini = false;
    let mut mini_at: Option<(i32, i32)> = None;
    let mut np_state = String::from("{}"); // last now-playing state from the page, for the mini player
    let mut exit_at: Option<Instant> = None;
    // Shortly after the window loses focus (you're in another app, it's still on screen) the
    // page is asked to use less memory, which drops Chromium's image and GPU caches like
    // minimizing does; it's back to normal as soon as the window has focus again.
    const AWAY_TRIM: Duration = Duration::from_secs(8);
    let mut trim_at: Option<Instant> = None;
    let mut trimmed = false;

    event_loop.run(move |event, target, control_flow| {
        let mut candidate: Option<String> = None;
        let tray_on = tray.as_ref().map(|t| t.enabled()).unwrap_or(false);
        // Close button / Alt+F4: hide to the tray when it's on, otherwise quit.
        let close_main = |control_flow: &mut ControlFlow| {
            if tray_on {
                window.set_visible(false);
                show_page(&webview, false); // stop rendering; audio keeps playing
                let _ = webview.evaluate_script("window.cw&&window.cw.onTrayHidden&&window.cw.onTrayHidden()");
            } else {
                *control_flow = ControlFlow::Exit;
            }
        };

        match event {
            Event::WindowEvent { window_id, event, .. } => {
                if popup.as_ref().map(|p| p.window.id() == window_id).unwrap_or(false) {
                    // Alt+F4 on the mini player; clicking elsewhere arrives as TrayEvent::Away
                    if let WindowEvent::CloseRequested = event {
                        if let Some(p) = popup.as_mut() {
                            p.hide();
                        }
                    }
                } else if window_id == window.id() {
                    match event {
                        WindowEvent::CloseRequested => close_main(control_flow),
                        WindowEvent::Resized(_) => {
                            // Minimized: hide the WebView so Chromium stops rendering entirely and
                            // frees what it can (audio keeps playing), as Microsoft recommends.
                            let min = window.is_minimized();
                            if min != was_min {
                                was_min = min;
                                show_page(&webview, !min);
                            }
                            let m = window.is_maximized();
                            if !min && m != was_max {
                                was_max = m;
                                let _ = webview.evaluate_script(&format!("window.cw&&window.cw.onMax({m})"));
                            }
                        }
                        WindowEvent::Focused(f) => {
                            let _ = webview.evaluate_script(&format!("window.cw&&window.cw.onFocus({f})"));
                            if f {
                                trim_at = None;
                                if trimmed {
                                    trimmed = false;
                                    let _ = webview.set_memory_usage_level(MemoryUsageLevel::Normal);
                                }
                            } else {
                                trim_at = Some(Instant::now() + AWAY_TRIM);
                            }
                        }
                        _ => {}
                    }
                } else if login.as_ref().map(|l| l.window.id() == window_id).unwrap_or(false) {
                    if let WindowEvent::CloseRequested = event {
                        login = None;
                        login_busy = false;
                        for w in renew_waiters.drain(..) {
                            let _ = w.send(false);
                        }
                        let _ = webview.evaluate_script("window.cw&&window.cw.onLoginCancel()");
                    }
                } else if bridge.as_ref().map(|b| b.window.id() == window_id).unwrap_or(false) {
                    if let WindowEvent::CloseRequested = event {
                        close_bridge(&mut bridge, "Security check closed — the change wasn't saved");
                        let _ = webview.evaluate_script("window.cw&&window.cw.onCaptcha&&window.cw.onCaptcha(false)");
                    }
                }
            }
            Event::UserEvent(UserEvent::BridgeCall(c)) => {
                if login.is_some() {
                    let _ = c.reply.send(Err("Finish signing in first".into()));
                } else {
                    if bridge.is_none() {
                        bridge = open_bridge(target, &proxy, &data_dir);
                    }
                    match bridge.as_mut() {
                        None => {
                            let _ = c.reply.send(Err("Couldn't open the SoundCloud connection window".into()));
                        }
                        Some(b) => {
                            let js = |v: &str| serde_json::to_string(v).unwrap_or_else(|_| "\"\"".into());
                            let body = c.body.as_deref().map(js).unwrap_or_else(|| "null".into());
                            let script = format!(
                                "{BRIDGE_GUARD}window.__cw.call({},{},{},{},{})",
                                c.id,
                                js(&c.method),
                                js(&c.url),
                                js(&c.auth),
                                body
                            );
                            b.last_used = Instant::now();
                            b.pending.insert(c.id, c.reply);
                            if b.ready {
                                let _ = b.webview.evaluate_script(&script);
                            } else {
                                b.queue.push(script);
                            }
                        }
                    }
                }
            }
            Event::UserEvent(UserEvent::Discord(s)) => {
                let js = format!(
                    "window.cw&&window.cw.onDiscord&&window.cw.onDiscord({})",
                    serde_json::to_string(&s).unwrap_or_else(|_| "\"\"".into())
                );
                let _ = webview.evaluate_script(&js);
            }
            Event::UserEvent(UserEvent::BridgeIpc(msg)) => {
                if let (Some(b), Ok(v)) = (bridge.as_mut(), serde_json::from_str::<serde_json::Value>(&msg)) {
                    b.last_used = Instant::now();
                    match v.get("t").and_then(|x| x.as_str()) {
                        Some("ready") => {
                            if b.ready {
                                // page reloaded: requests already sent from the old page won't answer
                                for (_, tx) in b.pending.drain() {
                                    let _ = tx.send(Err("SoundCloud connection reset — please try again".into()));
                                }
                            }
                            b.ready = true;
                            for s in std::mem::take(&mut b.queue) {
                                let _ = b.webview.evaluate_script(&s);
                            }
                        }
                        Some("res") => {
                            let id = v.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
                            let status = v.get("s").and_then(|x| x.as_u64()).unwrap_or(0) as u16;
                            let text = v.get("b").and_then(|x| x.as_str()).unwrap_or("").as_bytes().to_vec();
                            if let Some(tx) = b.pending.remove(&id) {
                                let r = if status == 0 {
                                    Err("Couldn't reach SoundCloud".to_string())
                                } else {
                                    Ok((status, text))
                                };
                                let _ = tx.send(r);
                            }
                        }
                        Some("captcha") => {
                            net::append_log(&data_dir, "bridge: SoundCloud asked for a security check");
                            b.visible = true;
                            b.window.set_visible(true);
                            b.window.set_focus();
                            let _ = webview.evaluate_script("window.cw&&window.cw.onCaptcha&&window.cw.onCaptcha(true)");
                        }
                        Some("solved") => {
                            net::append_log(&data_dir, "bridge: security check solved");
                            b.visible = false;
                            b.window.set_visible(false);
                            let _ = webview.evaluate_script("window.cw&&window.cw.onCaptcha&&window.cw.onCaptcha(false)");
                        }
                        _ => {}
                    }
                }
            }
            Event::UserEvent(UserEvent::Ipc(msg)) => match msg.as_str() {
                "page-idle" => {
                    if !trimmed && window.is_visible() && !window.is_minimized() {
                        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Low);
                        trimmed = true;
                    }
                }
                "page-active" => {
                    if trimmed && window.is_visible() && !window.is_minimized() {
                        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Normal);
                        trimmed = false;
                    }
                }
                "min" => window.set_minimized(true),
                "max" => window.set_maximized(!window.is_maximized()),
                "close" => close_main(control_flow),
                // the page has saved everything after "Exit" in the tray (or the tray is off)
                "quit" => *control_flow = ControlFlow::Exit,
                "tray:1" | "tray:0" => {
                    if let Some(t) = tray.as_mut() {
                        t.set_enabled(msg == "tray:1");
                    }
                    if msg == "tray:0" && !mini {
                        popup = None;
                    }
                }
                // the "Start with Windows" setting (sent at start-up too, so a moved exe re-registers)
                "autostart:1" | "autostart:0" => {
                    if !autostart::set(msg == "autostart:1") {
                        net::append_log(&data_dir, &format!("autostart: couldn't update Windows ({msg})"));
                        let _ = webview.evaluate_script("window.cw&&window.cw.onAutostartFailed&&window.cw.onAutostartFailed()");
                    }
                }
                // the player bar's mini player button: pin the mini player and hide this window
                "mini" => {
                    if popup.is_none() {
                        popup = open_tray_popup(target, &mut main_ctx, &state, &proxy);
                    }
                    if let Some(p) = popup.as_mut() {
                        mini = true;
                        // where it was last time, else the bottom-right corner of this window's screen
                        let at = mini_at.or_else(|| {
                            window.current_monitor().map(|m| {
                                let (mp, ms) = (m.position(), m.size());
                                (mp.x + ms.width as i32 - 1, mp.y + ms.height as i32 - 1)
                            })
                        });
                        if let Some((x, y)) = at {
                            place_popup(&p.window, x, y);
                        }
                        let _ = p.webview.evaluate_script(&format!("window.tray&&(window.tray.pin(true),window.tray.set({np_state}))"));
                        p.show();
                        window.set_visible(false);
                        show_page(&webview, false); // stop rendering; audio keeps playing
                    }
                }
                // first time the window went to the tray: say where it is
                "tray-tip" => {
                    if let Some(t) = &tray {
                        t.notify("Cloudwave is still playing", "It's here by the clock. Right-click the icon for controls, or choose Exit to quit.");
                    }
                }
                m if m.starts_with("tray-state:") => {
                    // re-serialised from the parsed value, so only plain JSON data reaches the mini player
                    let raw = &m[11..];
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) {
                        if v.is_object() && raw.len() <= 8192 {
                            let tip = tray_tip(&v);
                            // the taskbar shows the song, like SoundCloud does in a browser tab
                            let title = window_title(&tip);
                            if window.title() != title {
                                window.set_title(&title);
                            }
                            thumbbar::set_playing(v.get("playing").and_then(|x| x.as_bool()).unwrap_or(false));
                            if let Some(t) = tray.as_mut() {
                                t.set_tip(&tip);
                            }
                            np_state = v.to_string();
                            if let Some(p) = &popup {
                                let _ = p.webview.evaluate_script(&format!("window.tray&&window.tray.set({np_state})"));
                            }
                        }
                    }
                }
                // only after a new version was installed: start it and close this one
                "update-restart" if state.update.installed() => {
                    let started = state.update.exe().map(|exe| {
                        let mut c = std::process::Command::new(exe);
                        c.arg(format!("--updated-from={}", std::process::id()));
                        if let Some(dir) = exe.parent() {
                            c.current_dir(dir);
                        }
                        c.spawn()
                    });
                    match started {
                        Some(Ok(_)) => *control_flow = ControlFlow::Exit,
                        other => {
                            let e = match other {
                                Some(Err(e)) => e.to_string(),
                                _ => "Cloudwave.exe not found".into(),
                            };
                            net::append_log(&data_dir, &format!("update: restart failed: {e}"));
                            let _ = webview.evaluate_script("window.cw&&window.cw.onUpdateRestartFailed&&window.cw.onUpdateRestartFailed()");
                        }
                    }
                }
                "drag" => {
                    let _ = window.drag_window();
                }
                "fs" => {
                    if window.fullscreen().is_some() {
                        window.set_fullscreen(None)
                    } else {
                        window.set_fullscreen(Some(Fullscreen::Borderless(None)))
                    }
                }
                "login" => {
                    if let Some(l) = &mut login {
                        l.show(); // also takes over a silent sign-in that's under way
                    } else {
                        tried_token = None;
                        close_bridge(&mut bridge, "Signing in again — please retry");
                        login = open_login(target, &proxy, &data_dir, false);
                        if login.is_none() {
                            let _ = webview.evaluate_script("window.cw&&window.cw.onLoginError('Could not open the sign-in window')");
                        }
                    }
                }
                "purge-login" => {
                    close_bridge(&mut bridge, "Signed out");
                    if login.is_none() && std::fs::remove_dir_all(data_dir.join("webview-login")).is_ok() {
                        let _ = std::fs::remove_file(data_dir.join("purge_login"));
                    }
                }
                m if m.starts_with("resize:") => {
                    if let Some(d) = resize_dir(&m[7..]) {
                        let _ = window.drag_resize_window(d);
                    }
                }
                m if m.starts_with("open:") => open_external(&m[5..]),
                m if m.starts_with("log:") => net::append_log(&data_dir, &m[4..]),
                m if m.starts_with("presence:") => {
                    if let Some(w) = discord::parse(&m[9..]) {
                        let _ = discord.send(w);
                    }
                }
                _ => {}
            },
            Event::UserEvent(UserEvent::Tray(e)) => match e {
                tray::TrayEvent::Open => {
                    if let Some(p) = popup.as_mut() {
                        unpin(p, &mut mini, &mut mini_at);
                        p.hide();
                    }
                    show_main(&window, &webview);
                }
                // something else came to the front. Right after opening, that can still be the
                // taskbar you just clicked, so give the mini player a moment first. The pinned
                // mini player stays.
                tray::TrayEvent::Away => {
                    if let Some(p) = popup.as_mut().filter(|p| !mini && p.shown && p.shown_at.elapsed() > Duration::from_millis(400)) {
                        p.hide();
                    }
                }
                tray::TrayEvent::Recreate => {
                    if let Some(t) = tray.as_mut() {
                        t.recreate();
                    }
                }
                tray::TrayEvent::Menu(x, y) if tray_on => {
                    if popup.is_none() {
                        popup = open_tray_popup(target, &mut main_ctx, &state, &proxy);
                    }
                    if let Some(p) = popup.as_mut() {
                        // right-clicking the tray icon turns a pinned mini player back into the tray one
                        unpin(p, &mut mini, &mut mini_at);
                        place_popup(&p.window, x, y);
                        let _ = p.webview.evaluate_script(&format!("window.tray&&window.tray.set({np_state})"));
                        p.show();
                        // and ask the page for a fresh position
                        let _ = webview.evaluate_script("window.cw&&window.cw.onTray&&window.cw.onTray(\"state\")");
                    }
                }
                tray::TrayEvent::Menu(..) => {}
            },
            Event::UserEvent(UserEvent::TrayIpc(msg)) => {
                // Mini player buttons. Only these fixed commands are passed on to the page.
                let cmd = match msg.as_str() {
                    "ready" => {
                        if let Some(p) = &popup {
                            let _ = p.webview.evaluate_script(&format!("window.tray&&(window.tray.pin({mini}),window.tray.set({np_state}))"));
                        }
                        None
                    }
                    "play" | "next" | "prev" => Some(msg.clone()),
                    // moving the pinned mini player by its empty space
                    "drag" => {
                        if let Some(p) = popup.as_ref().filter(|_| mini) {
                            let _ = p.window.drag_window();
                        }
                        None
                    }
                    // Escape or the mouse leaving: only the tray pop-up goes away by itself
                    "hide" if mini => None,
                    "open" | "hide" => {
                        if let Some(p) = popup.as_mut() {
                            unpin(p, &mut mini, &mut mini_at);
                            p.hide();
                        }
                        if msg == "open" {
                            show_main(&window, &webview);
                        }
                        None
                    }
                    "exit" => {
                        // let the page save the last song and stats first, but never wait long
                        exit_at = Some(Instant::now() + EXIT_GRACE);
                        if let Some(t) = tray.as_mut() {
                            t.set_enabled(false);
                        }
                        popup = None;
                        Some("exit".into())
                    }
                    m => m
                        .strip_prefix("seek:")
                        .and_then(|r| r.parse::<f64>().ok())
                        .filter(|r| r.is_finite())
                        .map(|r| format!("seek:{:.5}", r.clamp(0.0, 1.0))),
                };
                if let Some(c) = cmd.and_then(|c| serde_json::to_string(&c).ok()) {
                    let _ = webview.evaluate_script(&format!("window.cw&&window.cw.onTray&&window.cw.onTray({c})"));
                }
            }
            Event::LoopDestroyed => {
                // take the icon away now rather than leaving a dead one by the clock
                popup = None;
                tray = None;
                thumbbar::shutdown();
            }
            Event::UserEvent(UserEvent::LoginIpc(msg)) => {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&msg) {
                    let val = v.get("v").and_then(|x| x.as_str()).unwrap_or("");
                    match v.get("t").and_then(|x| x.as_str()) {
                        Some("cid") => state.set_client_id(val),
                        Some("token") => candidate = Some(val.to_string()),
                        _ => {}
                    }
                }
            }
            Event::UserEvent(UserEvent::Renew(tx)) => {
                if login.is_some() {
                    renew_waiters.push(tx); // one is open already (silent or not): wait for it
                } else if let Some(l) = open_login(target, &proxy, &data_dir, true) {
                    net::append_log(&data_dir, "login: silent sign-in started");
                    tried_token = None;
                    login = Some(l);
                    renew_waiters.push(tx);
                } else {
                    let _ = tx.send(false);
                }
            }
            Event::UserEvent(UserEvent::LoginResult(r)) => {
                login_busy = false;
                net::append_log(&data_dir, &match &r { Ok(()) => "login: ok".to_string(), Err(e) => format!("login: failed: {e}") });
                let silent = login.as_ref().is_some_and(|l| l.silent.is_some());
                match r {
                    Ok(()) => {
                        login = None;
                        for w in renew_waiters.drain(..) {
                            let _ = w.send(true);
                        }
                        // a silent one renews quietly; the request that needed it carries on
                        if !silent {
                            let _ = webview.evaluate_script("window.cw&&window.cw.onLogin()");
                        }
                    }
                    // a silent one keeps listening until SILENT_LOGIN
                    Err(_) if silent => {}
                    Err(e) => {
                        let js = format!(
                            "window.cw&&window.cw.onLoginError({})",
                            serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())
                        );
                        let _ = webview.evaluate_script(&js);
                    }
                }
            }
            _ => {}
        }

        // A silent sign-in that didn't get a credential in time: SoundCloud's site isn't signed in
        // any more (or wants a security check), so the user has to sign in themselves.
        if login.as_ref().and_then(|l| l.silent).is_some_and(|t| t.elapsed() >= SILENT_LOGIN) && !login_busy {
            net::append_log(&data_dir, "login: silent sign-in timed out");
            login = None;
            for w in renew_waiters.drain(..) {
                let _ = w.send(false);
            }
        }
        // While the sign-in window is open, poll its cookie jar (also catches HttpOnly cookies).
        if let Some(l) = &login {
            if Instant::now() >= next_poll {
                next_poll = Instant::now() + Duration::from_millis(900);
                if candidate.is_none() {
                    if let Ok(cookies) = l.webview.cookies_for_url("https://soundcloud.com/") {
                        candidate = cookies
                            .iter()
                            .find(|c| c.name() == "oauth_token" && !c.value().is_empty())
                            .map(|c| format!("OAuth {}", c.value()));
                        // Diagnostics only: cookie *names* (never values), logged when they change.
                        let mut names: Vec<&str> = cookies.iter().map(|c| c.name()).collect();
                        names.sort_unstable();
                        names.dedup();
                        let joined = names.join(",");
                        if joined != seen_cookie_names {
                            net::append_log(&data_dir, &format!("login cookies: {joined}"));
                            seen_cookie_names = joined;
                        }
                    }
                }
            }
            if *control_flow != ControlFlow::Exit {
                *control_flow = ControlFlow::WaitUntil(next_poll);
            }
        } else if *control_flow != ControlFlow::Exit {
            *control_flow = ControlFlow::Wait;
        }

        // Bridge housekeeping: give up if the page never loads; close it when idle.
        let mut bridge_deadline = None;
        if let Some(b) = &bridge {
            let now = Instant::now();
            if !b.ready && now >= b.last_used + BRIDGE_CONNECT {
                net::append_log(&data_dir, "bridge: soundcloud.com page didn't load");
                close_bridge(&mut bridge, "Couldn't connect to SoundCloud — please try again");
            } else if b.ready && b.pending.is_empty() && !b.visible && now >= b.last_used + BRIDGE_IDLE {
                bridge = None;
            } else if !b.ready || (b.pending.is_empty() && !b.visible) {
                bridge_deadline = Some(b.last_used + if b.ready { BRIDGE_IDLE } else { BRIDGE_CONNECT });
            }
        }
        // Tray: close the mini player after a while unused; quit if the page didn't confirm "Exit"
        // in time.
        let now = Instant::now();
        if popup.as_ref().map(|p| !p.shown && now >= p.hidden_at + POP_IDLE).unwrap_or(false) {
            popup = None;
        }
        if exit_at.map(|t| now >= t).unwrap_or(false) {
            *control_flow = ControlFlow::Exit;
        }
        if trim_at.map(|t| now >= t).unwrap_or(false) {
            trim_at = None;
            // hidden or minimized pages are already on Low (show_page)
            if window.is_visible() && !window.is_minimized() {
                let _ = webview.set_memory_usage_level(MemoryUsageLevel::Low);
                trimmed = true;
            }
        }
        let popup_deadline = popup.as_ref().filter(|p| !p.shown).map(|p| p.hidden_at + POP_IDLE);
        for d in [bridge_deadline, popup_deadline, exit_at, trim_at].into_iter().flatten() {
            match *control_flow {
                ControlFlow::Exit => {}
                ControlFlow::WaitUntil(t) if t <= d => {}
                _ => *control_flow = ControlFlow::WaitUntil(d.max(now + Duration::from_millis(250))),
            }
        }

        if let Some(tok) = candidate {
            if login.is_some()
                && !login_busy
                && net::normalize_auth(&tok).is_some()
                && tried_token.as_deref() != Some(tok.as_str())
            {
                login_busy = true;
                tried_token = Some(tok.clone());
                let scheme = tok.split(' ').next().unwrap_or("?");
                net::append_log(&data_dir, &format!("login: verifying {scheme} credential"));
                let st = state.clone();
                let p = proxy.clone();
                std::thread::spawn(move || {
                    let r = st.complete_login(&tok);
                    let _ = p.send_event(UserEvent::LoginResult(r));
                });
            }
        }
    });
}
