//! Previous / Play-Pause / Next buttons in the taskbar thumbnail (the preview you get when you
//! hover Cloudwave's taskbar button), through Windows' ITaskbarList3. A click arrives at the main
//! window as WM_COMMAND and is passed on as one of the mini player's fixed commands.
//!
//! Everything here runs on the UI thread: the COM object and icons live in a thread-local.

use crate::UserEvent;
use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use tao::event_loop::EventLoopProxy;
use windows_sys::core::{GUID, HRESULT};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
use windows_sys::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows_sys::Win32::UI::Shell::{
    DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, THBF_ENABLED, THBN_CLICKED, THB_FLAGS, THB_ICON, THB_TOOLTIP,
    THUMBBUTTON,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    ChangeWindowMessageFilterEx, CreateIconIndirect, DestroyIcon, RegisterWindowMessageW, HICON, ICONINFO, MSGFLT_ALLOW,
    SM_CXSMICON, WM_COMMAND,
};

// CLSID_TaskbarList and IID_ITaskbarList3
const CLSID_TASKBAR_LIST: GUID = GUID::from_u128(0x56fdf344_fd6d_11d0_958a_006097c9a090);
const IID_ITASKBAR_LIST3: GUID = GUID::from_u128(0xea1afb91_9e28_4b86_90e9_9e9f8a5eefaf);

/// ITaskbarList3's vtable, in declaration order (IUnknown, ITaskbarList, ITaskbarList2, then
/// ITaskbarList3). Only the entries we call have real signatures.
#[repr(C)]
struct TaskbarListVtbl {
    _query_interface: usize,
    _add_ref: usize,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    hr_init: unsafe extern "system" fn(*mut c_void) -> HRESULT,
    _add_tab: usize,
    _delete_tab: usize,
    _activate_tab: usize,
    _set_active_alt: usize,
    _mark_fullscreen_window: usize,
    _set_progress_value: usize,
    _set_progress_state: usize,
    _register_tab: usize,
    _unregister_tab: usize,
    _set_tab_order: usize,
    _set_tab_active: usize,
    thumb_bar_add_buttons: unsafe extern "system" fn(*mut c_void, HWND, u32, *const THUMBBUTTON) -> HRESULT,
    thumb_bar_update_buttons: unsafe extern "system" fn(*mut c_void, HWND, u32, *const THUMBBUTTON) -> HRESULT,
    _thumb_bar_set_image_list: usize,
    _set_overlay_icon: usize,
    _set_thumbnail_tooltip: usize,
    _set_thumbnail_clip: usize,
}

const SUBCLASS_ID: usize = 0xC10D;
// button ids; WM_COMMAND carries them in its low word
const ID_PREV: u32 = 0x5701;
const ID_PLAY: u32 = 0x5702;
const ID_NEXT: u32 = 0x5703;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Glyph {
    Prev,
    Play,
    Pause,
    Next,
}

static PROXY: OnceLock<Mutex<EventLoopProxy<UserEvent>>> = OnceLock::new();
/// "TaskbarButtonCreated": Explorer made (or remade) our taskbar button, so buttons can be added.
static BUTTON_CREATED: AtomicU32 = AtomicU32::new(0);

struct Bar {
    hwnd: HWND,
    list: *mut c_void, // ITaskbarList3*
    icons: [HICON; 4], // prev, play, pause, next
    added: bool,
    playing: bool,
}

thread_local! {
    static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn succeeded(hr: HRESULT) -> bool {
    hr >= 0
}

/// Whether point (x, y) of a unit square is inside glyph `g`.
fn inside(g: Glyph, x: f32, y: f32) -> bool {
    // point-in-triangle by edge signs
    let tri = |a: (f32, f32), b: (f32, f32), c: (f32, f32)| {
        let s = |p: (f32, f32), q: (f32, f32)| (q.0 - p.0) * (y - p.1) - (q.1 - p.1) * (x - p.0);
        let (d1, d2, d3) = (s(a, b), s(b, c), s(c, a));
        !((d1 < 0.0 || d2 < 0.0 || d3 < 0.0) && (d1 > 0.0 || d2 > 0.0 || d3 > 0.0))
    };
    let rect = |x0: f32, x1: f32| x >= x0 && x <= x1 && (0.2..=0.8).contains(&y);
    match g {
        Glyph::Play => tri((0.28, 0.18), (0.28, 0.82), (0.82, 0.5)),
        Glyph::Pause => rect(0.27, 0.43) || rect(0.57, 0.73),
        Glyph::Next => tri((0.2, 0.2), (0.2, 0.8), (0.64, 0.5)) || rect(0.66, 0.8),
        Glyph::Prev => tri((0.8, 0.2), (0.8, 0.8), (0.36, 0.5)) || rect(0.2, 0.34),
    }
}

/// White glyph on transparent, `size`×`size`, top-down BGRA, 4×4 supersampled for smooth edges.
fn glyph_pixels(g: Glyph, size: usize) -> Vec<u8> {
    const SS: usize = 4;
    let mut px = vec![0u8; size * size * 4];
    for py in 0..size {
        for pxi in 0..size {
            let mut hit = 0;
            for sy in 0..SS {
                for sx in 0..SS {
                    let x = (pxi as f32 + (sx as f32 + 0.5) / SS as f32) / size as f32;
                    let y = (py as f32 + (sy as f32 + 0.5) / SS as f32) / size as f32;
                    hit += inside(g, x, y) as usize;
                }
            }
            let a = (hit * 255 / (SS * SS)) as u8;
            let i = (py * size + pxi) * 4;
            px[i..i + 4].copy_from_slice(&[255, 255, 255, a]);
        }
    }
    px
}

fn make_icon(g: Glyph, size: i32) -> HICON {
    let size = size.clamp(12, 64);
    let px = glyph_pixels(g, size as usize);
    // SAFETY: the DIB is created with exactly size*size 32-bit pixels, and `px` holds that many
    // bytes; both bitmaps are deleted after CreateIconIndirect has copied them.
    unsafe {
        let mut bi: BITMAPINFO = std::mem::zeroed();
        bi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size,
            biHeight: -size, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let color = CreateDIBSection(std::ptr::null_mut(), &bi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        if color.is_null() || bits.is_null() {
            return std::ptr::null_mut();
        }
        std::ptr::copy_nonoverlapping(px.as_ptr(), bits as *mut u8, px.len());
        let mask_bits = vec![0u8; ((size as usize + 15) / 16 * 2) * size as usize];
        let mask = CreateBitmap(size, size, 1, 1, mask_bits.as_ptr() as *const c_void);
        let info = ICONINFO { fIcon: 1, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
        let icon = CreateIconIndirect(&info);
        DeleteObject(color);
        if !mask.is_null() {
            DeleteObject(mask);
        }
        icon
    }
}

fn button(id: u32, icon: HICON, tip: &str) -> THUMBBUTTON {
    // SAFETY: THUMBBUTTON is plain data; all-zero is a valid empty value.
    let mut b: THUMBBUTTON = unsafe { std::mem::zeroed() };
    b.dwMask = THB_ICON | THB_TOOLTIP | THB_FLAGS;
    b.iId = id;
    b.hIcon = icon;
    b.dwFlags = THBF_ENABLED;
    for (d, s) in b.szTip.iter_mut().zip(tip.encode_utf16().take(259)) {
        *d = s;
    }
    b
}

impl Bar {
    fn vtbl(&self) -> &TaskbarListVtbl {
        // SAFETY: `list` is a live ITaskbarList3 for as long as the Bar exists; a COM object's
        // first field is its vtable pointer.
        unsafe { &**(self.list as *const *const TaskbarListVtbl) }
    }

    fn play_button(&self) -> THUMBBUTTON {
        if self.playing {
            button(ID_PLAY, self.icons[2], "Pause")
        } else {
            button(ID_PLAY, self.icons[1], "Play")
        }
    }

    /// Adds the three buttons. Fails harmlessly while the taskbar button doesn't exist yet (the
    /// window is hidden in the tray), and is retried when Explorer says it was created.
    fn add(&mut self) {
        let btns = [button(ID_PREV, self.icons[0], "Previous"), self.play_button(), button(ID_NEXT, self.icons[3], "Next")];
        // SAFETY: valid COM pointer, our own window, and an array of exactly 3 initialised buttons.
        let hr = unsafe { (self.vtbl().thumb_bar_add_buttons)(self.list, self.hwnd, 3, btns.as_ptr()) };
        self.added = succeeded(hr);
    }

    fn set_playing(&mut self, playing: bool) {
        let changed = playing != self.playing;
        self.playing = playing;
        if !self.added {
            self.add();
        } else if changed {
            let b = self.play_button();
            // SAFETY: as in `add`, one initialised button.
            let hr = unsafe { (self.vtbl().thumb_bar_update_buttons)(self.list, self.hwnd, 1, &b) };
            if !succeeded(hr) {
                // the taskbar button went away (hidden to the tray); add again once it's back
                self.added = false;
            }
        }
    }
}

impl Drop for Bar {
    fn drop(&mut self) {
        // SAFETY: each resource was created in `init` and is released exactly once, here.
        unsafe {
            RemoveWindowSubclass(self.hwnd, Some(subclass), SUBCLASS_ID);
            (self.vtbl().release)(self.list);
            for i in self.icons {
                if !i.is_null() {
                    DestroyIcon(i);
                }
            }
        }
    }
}

fn send_cmd(cmd: &str) {
    if let Some(p) = PROXY.get() {
        if let Ok(p) = p.lock() {
            let _ = p.send_event(UserEvent::TrayIpc(cmd.into()));
        }
    }
}

unsafe extern "system" fn subclass(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
    if msg == WM_COMMAND && ((wp >> 16) & 0xFFFF) as u32 == THBN_CLICKED {
        let cmd = match (wp & 0xFFFF) as u32 {
            ID_PREV => Some("prev"),
            ID_PLAY => Some("play"),
            ID_NEXT => Some("next"),
            _ => None,
        };
        if let Some(c) = cmd {
            send_cmd(c);
            return 0;
        }
    }
    let created = BUTTON_CREATED.load(Ordering::Relaxed);
    if created != 0 && msg == created {
        // Explorer (re)made our taskbar button, e.g. after showing the window from the tray
        BAR.with(|b| {
            if let Ok(mut b) = b.try_borrow_mut() {
                if let Some(bar) = b.as_mut() {
                    bar.add();
                }
            }
        });
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

/// Sets up the taskbar buttons for the main window. Call on the UI thread right after creating
/// the window, before anything can pump its messages. Does nothing if Windows won't provide the
/// taskbar interface.
pub fn init(hwnd: isize, proxy: EventLoopProxy<UserEvent>) {
    let hwnd = hwnd as HWND;
    let _ = PROXY.set(Mutex::new(proxy));
    // SAFETY: plain Win32/COM calls on our own window; the COM pointer is checked before use and
    // owned by the Bar, which releases it.
    unsafe {
        // normally already done by the window library (then this is a no-op that returns S_FALSE);
        // never undone, as this thread lives as long as the app
        let _ =CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let mut list: *mut c_void = std::ptr::null_mut();
        if !succeeded(CoCreateInstance(&CLSID_TASKBAR_LIST, std::ptr::null_mut(), CLSCTX_INPROC_SERVER, &IID_ITASKBAR_LIST3, &mut list))
            || list.is_null()
        {
            return;
        }
        let vt = &**(list as *const *const TaskbarListVtbl);
        if !succeeded((vt.hr_init)(list)) {
            (vt.release)(list);
            return;
        }
        let created = RegisterWindowMessageW(wide("TaskbarButtonCreated").as_ptr());
        BUTTON_CREATED.store(created, Ordering::Relaxed);
        // if Cloudwave runs as administrator, Explorer's messages would otherwise be filtered out
        ChangeWindowMessageFilterEx(hwnd, created, MSGFLT_ALLOW, std::ptr::null_mut());
        ChangeWindowMessageFilterEx(hwnd, WM_COMMAND, MSGFLT_ALLOW, std::ptr::null_mut());
        let size = GetSystemMetricsForDpi(SM_CXSMICON, GetDpiForWindow(hwnd).max(96));
        let icons = [make_icon(Glyph::Prev, size), make_icon(Glyph::Play, size), make_icon(Glyph::Pause, size), make_icon(Glyph::Next, size)];
        BAR.with(|b| *b.borrow_mut() = Some(Bar { hwnd, list, icons, added: false, playing: false }));
        SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0);
    }
}

/// Shows Play or Pause on the middle button.
pub fn set_playing(playing: bool) {
    BAR.with(|b| {
        if let Ok(mut b) = b.try_borrow_mut() {
            if let Some(bar) = b.as_mut() {
                bar.set_playing(playing);
            }
        }
    });
}

/// Releases the taskbar interface and icons (when the app closes).
pub fn shutdown() {
    BAR.with(|b| {
        if let Ok(mut b) = b.try_borrow_mut() {
            b.take();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alpha(g: Glyph, size: usize, x: usize, y: usize) -> u8 {
        glyph_pixels(g, size)[(y * size + x) * 4 + 3]
    }

    #[test]
    fn glyphs_are_drawn_where_expected() {
        // centres are filled (except pause, whose centre is the gap), corners are clear
        for g in [Glyph::Prev, Glyph::Play, Glyph::Next] {
            assert_eq!(alpha(g, 16, 8, 8), 255, "{g:?} centre");
        }
        assert_eq!(alpha(Glyph::Pause, 16, 8, 8), 0, "pause gap");
        assert_eq!(alpha(Glyph::Pause, 16, 5, 8), 255, "pause bar");
        for g in [Glyph::Prev, Glyph::Play, Glyph::Pause, Glyph::Next] {
            assert_eq!(alpha(g, 16, 0, 0), 0, "{g:?} corner");
            assert_eq!(alpha(g, 16, 15, 15), 0, "{g:?} corner");
        }
        // next has its bar on the right, prev on the left
        assert_eq!(alpha(Glyph::Next, 20, 14, 10), 255);
        assert_eq!(alpha(Glyph::Prev, 20, 5, 10), 255);
    }

    #[test]
    fn button_tip_is_terminated() {
        let b = button(ID_PLAY, std::ptr::null_mut(), &"x".repeat(400));
        assert_eq!(b.szTip[259], 0);
        assert_eq!(b.szTip[258], 'x' as u16);
    }
}
