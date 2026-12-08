//! "Start with Windows": a value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run, the
//! per-user list Windows starts programs from when you sign in (Task Manager → Startup shows it,
//! and can turn it off there too). Only this one value is ever written or removed.

use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ};

const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "Cloudwave";
/// Passed by Windows at sign-in: start minimized instead of in your face.
pub const ARG: &str = "--autostart";

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The command Windows should run: this exe (quoted, so spaces in the path are fine) plus ARG.
fn command() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let s = exe.to_str()?;
    (!s.is_empty() && !s.contains('"')).then(|| format!("\"{s}\" {ARG}"))
}

/// What's registered now, if anything.
fn current() -> Option<String> {
    let (key, name) = (wide(KEY), wide(NAME));
    let mut buf = vec![0u16; 2048];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: valid NUL-terminated strings; `buf` is writable for `size` bytes.
    let r = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size)
    };
    if r != 0 {
        return None;
    }
    let n = (size as usize / 2).min(buf.len());
    let s = &buf[..n];
    let end = s.iter().position(|&c| c == 0).unwrap_or(n);
    String::from_utf16(&s[..end]).ok()
}

/// Turns it on (pointing at this copy of Cloudwave) or off. True if Windows now matches.
pub fn set(on: bool) -> bool {
    let (key, name) = (wide(KEY), wide(NAME));
    if on {
        let Some(cmd) = command() else { return false };
        if current().as_deref() == Some(cmd.as_str()) {
            return true;
        }
        let v = wide(&cmd);
        // SAFETY: valid NUL-terminated strings; the data is `v`, (len × 2) bytes including the NUL.
        unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, v.as_ptr().cast(), (v.len() * 2) as u32) == 0 }
    } else {
        // SAFETY: valid NUL-terminated strings.
        let r = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
        r == 0 || r == ERROR_FILE_NOT_FOUND
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_quotes_the_path() {
        let c = command().expect("test exe path");
        assert!(c.starts_with('"') && c.ends_with(&format!("\" {ARG}")));
        assert_eq!(c.matches('"').count(), 2);
    }
}
