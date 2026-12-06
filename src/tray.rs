//! Notification-area ("tray") icon, plus the hidden window that receives its clicks. The same
//! window lets a second launch of Cloudwave bring the running one forward instead of opening
//! another window.

use crate::UserEvent;
use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use tao::event_loop::EventLoopProxy;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_SHOWTIP, NIF_TIP, NIIF_NONE, NIIF_RESPECT_QUIET_TIME, NIM_ADD,
    NIM_DELETE, NIM_MODIFY, NIM_SETVERSION, NOTIFYICONDATAW, NOTIFYICON_VERSION_4,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, FindWindowW, GetSystemMetrics,
    LoadImageW, PostMessageW, RegisterClassW, RegisterWindowMessageW, ASFW_ANY, EVENT_SYSTEM_FOREGROUND, HICON, IMAGE_ICON,
    LR_DEFAULTCOLOR, SM_CXSMICON, SM_CYSMICON, WINEVENT_OUTOFCONTEXT, WM_APP, WM_CONTEXTMENU, WNDCLASSW, WS_EX_TOOLWINDOW,
    WS_POPUP,
};

/// What happened on the tray icon (or a second launch asked us to show ourselves).
pub enum TrayEvent {
    /// Left click / Enter on the icon, or Cloudwave was started again: show the main window.
    Open,
    /// Right click / menu key: open the mini player at this screen point (physical pixels).
    Menu(i32, i32),
    /// Explorer restarted, so the icon has to be added again.
    Recreate,
    /// Another window came to the front while the mini player was open (you clicked elsewhere).
    Away,
}

const CLASS: &str = "Cloudwave.TrayWindow";
const WM_TRAY: u32 = WM_APP + 1;
const WM_SHOW_APP: u32 = WM_APP + 2;
const ICON_ID: u32 = 1;
// NIN_SELECT / NIN_KEYSELECT (version 4 callbacks for a click and for Enter/Space)
const NIN_SELECT: u32 = 0x400;
const NIN_KEYSELECT: u32 = 0x401;

static PROXY: OnceLock<Mutex<EventLoopProxy<UserEvent>>> = OnceLock::new();
static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
/// The mini player's window handle while it's on screen, else 0.
static POPUP: AtomicIsize = AtomicIsize::new(0);

/// Tells the foreground watcher which window is the open mini player (None: it's closed).
pub fn watch_popup(hwnd: Option<isize>) {
    POPUP.store(hwnd.unwrap_or(0), Ordering::Relaxed);
}

// Called (through our message loop) whenever any window comes to the front. Watching this
// rather than keyboard focus: focus moves into the mini player's web page, which isn't "away".
unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, hwnd: HWND, _: i32, _: i32, _: u32, _: u32) {
    let p = POPUP.load(Ordering::Relaxed);
    if p != 0 && hwnd as isize != p {
        send(TrayEvent::Away);
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Copies `s` into a fixed, NUL-terminated UTF-16 field, cut short without splitting a character.
fn fill(dst: &mut [u16], s: &str) {
    let mut n = 0;
    for ch in s.chars() {
        let mut buf = [0u16; 2];
        let enc = ch.encode_utf16(&mut buf);
        if n + enc.len() >= dst.len() {
            break;
        }
        dst[n..n + enc.len()].copy_from_slice(enc);
        n += enc.len();
    }
    dst[n] = 0;
}

fn send(e: TrayEvent) {
    if let Some(p) = PROXY.get() {
        if let Ok(p) = p.lock() {
            let _ = p.send_event(UserEvent::Tray(e));
        }
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TRAY => {
            match (lp as u32) & 0xFFFF {
                NIN_SELECT | NIN_KEYSELECT => send(TrayEvent::Open),
                WM_CONTEXTMENU => {
                    // version 4: the anchor point (signed 16-bit screen coordinates) is in wParam
                    let x = (wp & 0xFFFF) as u16 as i16 as i32;
                    let y = ((wp >> 16) & 0xFFFF) as u16 as i16 as i32;
                    send(TrayEvent::Menu(x, y));
                }
                _ => {}
            }
            0
        }
        WM_SHOW_APP => {
            send(TrayEvent::Open);
            0
        }
        m if m != 0 && m == TASKBAR_CREATED.load(Ordering::Relaxed) => {
            send(TrayEvent::Recreate);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

/// Asks an already running Cloudwave (1.5.5 or later) to show its window. True if one answered.
pub fn wake_running() -> bool {
    let class = wide(CLASS);
    // SAFETY: `class` is NUL-terminated and outlives the calls.
    unsafe {
        let hwnd = FindWindowW(class.as_ptr(), std::ptr::null());
        if hwnd.is_null() {
            return false;
        }
        // we were just started by the user, so we may hand the foreground to the running copy
        AllowSetForegroundWindow(ASFW_ANY);
        PostMessageW(hwnd, WM_SHOW_APP, 0, 0) != 0
    }
}

pub struct Tray {
    hwnd: HWND,
    icon: HICON,
    hook: HWINEVENTHOOK,
    shown: bool,
    tip: String,
}

impl Tray {
    /// Creates the hidden window that receives tray clicks. The icon itself appears with
    /// `set_enabled(true)`.
    pub fn new(proxy: EventLoopProxy<UserEvent>) -> Option<Tray> {
        let _ = PROXY.set(Mutex::new(proxy));
        let class = wide(CLASS);
        // SAFETY: plain Win32 calls with NUL-terminated strings that outlive them. The window is
        // never shown (a hidden top-level window, so it still gets the "TaskbarCreated" broadcast)
        // and is destroyed in Drop.
        unsafe {
            TASKBAR_CREATED.store(RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()), Ordering::Relaxed);
            let hinst = GetModuleHandleW(std::ptr::null());
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class.as_ptr(),
            };
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                class.as_ptr(),
                wide("Cloudwave").as_ptr(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                return None;
            }
            // the app's own multi-size icon (resource 1), at the small-icon size for this display
            let icon = LoadImageW(hinst, 1 as _, IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR);
            // out-of-context: delivered through this thread's message loop, no code injected anywhere
            let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, std::ptr::null_mut(), Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT);
            Some(Tray { hwnd, icon, hook, shown: false, tip: "Cloudwave".into() })
        }
    }

    fn data(&self) -> NOTIFYICONDATAW {
        // SAFETY: NOTIFYICONDATAW is plain data; all-zero is its documented empty state.
        let mut n: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        n.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        n.hWnd = self.hwnd;
        n.uID = ICON_ID;
        n
    }

    fn add(&mut self) {
        let mut n = self.data();
        n.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        n.uCallbackMessage = WM_TRAY;
        n.hIcon = self.icon;
        fill(&mut n.szTip, &self.tip);
        // SAFETY: `n` is fully initialised and outlives the calls.
        unsafe {
            self.shown = Shell_NotifyIconW(NIM_ADD, &n) != 0;
            if self.shown {
                n.Anonymous.uVersion = NOTIFYICON_VERSION_4;
                Shell_NotifyIconW(NIM_SETVERSION, &n);
            }
        }
    }

    fn remove(&mut self) {
        if self.shown {
            let n = self.data();
            // SAFETY: as above.
            unsafe { Shell_NotifyIconW(NIM_DELETE, &n) };
            self.shown = false;
        }
    }

    pub fn enabled(&self) -> bool {
        self.shown
    }

    pub fn set_enabled(&mut self, on: bool) {
        if on && !self.shown {
            self.add();
        } else if !on {
            self.remove();
        }
    }

    /// Explorer restarted and forgot our icon.
    pub fn recreate(&mut self) {
        if self.shown {
            self.shown = false;
            self.add();
        }
    }

    /// Hover text, e.g. the song that's playing.
    pub fn set_tip(&mut self, tip: &str) {
        if tip == self.tip {
            return;
        }
        self.tip = tip.to_string();
        if self.shown {
            let mut n = self.data();
            n.uFlags = NIF_TIP | NIF_SHOWTIP;
            fill(&mut n.szTip, &self.tip);
            // SAFETY: as above.
            unsafe { Shell_NotifyIconW(NIM_MODIFY, &n) };
        }
    }

    /// A one-off Windows notification from the icon.
    pub fn notify(&self, title: &str, text: &str) {
        if !self.shown {
            return;
        }
        let mut n = self.data();
        n.uFlags = NIF_INFO;
        n.dwInfoFlags = NIIF_NONE | NIIF_RESPECT_QUIET_TIME;
        fill(&mut n.szInfoTitle, title);
        fill(&mut n.szInfo, text);
        // SAFETY: as above.
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &n) };
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        self.remove();
        POPUP.store(0, Ordering::Relaxed);
        // SAFETY: all three were created in `new` and are released exactly once, here.
        unsafe {
            if !self.hook.is_null() {
                UnhookWinEvent(self.hook);
            }
            if !self.icon.is_null() {
                DestroyIcon(self.icon);
            }
            DestroyWindow(self.hwnd);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fill;

    #[test]
    fn tip_text_is_cut_safely() {
        let mut b = [0xFFFFu16; 5];
        fill(&mut b, "ab😀cd");
        // room for 4 units + NUL: "ab" + the 2-unit emoji, then NUL
        assert_eq!(&b, &['a' as u16, 'b' as u16, 0xD83D, 0xDE00, 0]);
        let mut b = [0xFFFFu16; 4];
        fill(&mut b, "ab😀");
        // the emoji doesn't fit whole, so it's left out rather than split
        assert_eq!(&b[..3], &['a' as u16, 'b' as u16, 0]);
    }
}
