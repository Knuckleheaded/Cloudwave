//! CPU and memory of Cloudwave for the Usage Overlay (Settings → Appearance, off by default):
//! this process plus everything it started (the WebView2 browser, renderer, GPU and utility
//! processes), the same set Task Manager groups under Cloudwave.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2};
use windows_sys::Win32::System::Threading::{GetCurrentProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ};

/// Per-process CPU time (100 ns units) from the previous sample, keyed by pid and creation time
/// (so a reused pid isn't mistaken for the old process), and when it was taken.
type Seen = HashMap<(u32, u64), u64>;
static LAST: Mutex<Option<(Seen, Instant)>> = Mutex::new(None);

struct Proc {
    created: u64,
    cpu: u64,
    ram: u64,
}

fn ft(t: &FILETIME) -> u64 {
    (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
}

/// Creation time, CPU time and private working set of one process; None if it can't be opened
/// (gone, or protected).
fn query(pid: u32) -> Option<Proc> {
    // SAFETY: plain Win32 calls on a handle we own and close; out-structs are zeroed and sized.
    unsafe {
        let mut h: HANDLE = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
        if h.is_null() {
            h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        }
        if h.is_null() {
            return None;
        }
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut c, mut e, mut k, mut u) = (zero, zero, zero, zero);
        let times = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) != 0;
        // Private working set: memory only this process uses, as Task Manager's Memory column
        // shows it. The plain working set also counts shared DLLs and WebView2's shared buffers
        // once per process, which adds up to several times the real figure.
        let mut x: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        x.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ram = if GetProcessMemoryInfo(h, (&mut x as *mut PROCESS_MEMORY_COUNTERS_EX2).cast::<PROCESS_MEMORY_COUNTERS>(), x.cb) != 0 && x.PrivateWorkingSetSize > 0 {
            x.PrivateWorkingSetSize as u64
        } else {
            // Windows 10 before 1709 has no private working set: fall back to the plain one
            let mut m: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
            m.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            if GetProcessMemoryInfo(h, &mut m, m.cb) != 0 { m.WorkingSetSize as u64 } else { 0 }
        };
        CloseHandle(h);
        times.then(|| Proc { created: ft(&c), cpu: ft(&k) + ft(&u), ram })
    }
}

/// (pid, parent pid) of every running process.
fn snapshot() -> Vec<(u32, u32)> {
    let mut out = Vec::with_capacity(256);
    // SAFETY: the snapshot handle is checked and closed; the entry struct is zeroed and sized.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e) != 0;
        while ok {
            out.push((e.th32ProcessID, e.th32ParentProcessID));
            ok = Process32NextW(snap, &mut e) != 0;
        }
        CloseHandle(snap);
    }
    out
}

/// `{ cpu: percent of the whole PC, ram: bytes, procs: count }`. CPU is measured since the
/// previous call, so the first call (or one more than 5 s after the last) reports 0.
pub fn sample() -> Value {
    // SAFETY: no preconditions.
    sample_of(unsafe { GetCurrentProcessId() })
}

/// The same for the process tree rooted at `me`.
fn sample_of(me: u32) -> Value {
    let list = snapshot();
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    for &(pid, parent) in &list {
        if pid != parent {
            kids.entry(parent).or_default().push(pid);
        }
    }
    let mut seen: Seen = HashMap::new();
    let mut ram = 0u64;
    let mut todo = Vec::new();
    if let Some(p) = query(me) {
        seen.insert((me, p.created), p.cpu);
        ram += p.ram;
        todo.push((me, p.created));
    }
    // A parent id can outlive its process and be reused, so a "child" only counts if it was
    // started after its parent.
    while let Some((pid, born)) = todo.pop() {
        for &k in kids.get(&pid).map(|v| v.as_slice()).unwrap_or(&[]) {
            if seen.len() >= 512 {
                break;
            }
            if let Some(p) = query(k).filter(|p| p.created >= born) {
                if seen.insert((k, p.created), p.cpu).is_none() {
                    ram += p.ram;
                    todo.push((k, p.created));
                }
            }
        }
    }
    let now = Instant::now();
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let pct = match &*last {
        Some((before, t0)) => {
            let wall = now.duration_since(*t0).as_secs_f64();
            // CPU used since the last sample: for a process that's new since then, all of it
            let used: u64 = seen.iter().map(|(k, &c)| c.saturating_sub(before.get(k).copied().unwrap_or(0))).sum();
            // a sample from long ago (overlay just turned back on) would only show an old average
            if wall > 0.0 && wall < 5.0 { (used as f64 / 1e7 / wall / cores * 100.0).clamp(0.0, 100.0) } else { 0.0 }
        }
        None => 0.0,
    };
    let procs = seen.len();
    *last = Some((seen, now));
    json!({ "cpu": (pct * 10.0).round() / 10.0, "ram": ram, "procs": procs })
}

#[cfg(test)]
mod tests {
    #[test]
    fn sample_sees_this_process() {
        let v = super::sample();
        assert!(v["procs"].as_u64().unwrap() >= 1);
        assert!(v["ram"].as_u64().unwrap() > 0);
        let again = super::sample();
        let cpu = again["cpu"].as_f64().unwrap();
        assert!((0.0..=100.0).contains(&cpu));
        // ~600 ms of one core busy in a ~1 s window: about 60% of one core, divided by the cores
        let t = std::time::Instant::now();
        super::sample();
        let mut x = 0u64;
        while t.elapsed().as_millis() < 600 {
            x = std::hint::black_box(x.wrapping_mul(6364136223846793005).wrapping_add(1));
        }
        std::thread::sleep(std::time::Duration::from_millis(400));
        let busy = super::sample()["cpu"].as_f64().unwrap();
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
        let expect = 60.0 / cores;
        assert!(busy > expect * 0.5 && busy < expect * 1.6 + 1.0, "cpu {busy}%, expected about {expect:.1}%");
    }

    /// Manual check against a running Cloudwave: CW_PID=<pid> cargo test -- --ignored --nocapture
    #[test]
    #[ignore]
    fn sample_of_running_app() {
        let pid: u32 = std::env::var("CW_PID").expect("set CW_PID").parse().unwrap();
        let first = super::sample_of(pid);
        std::thread::sleep(std::time::Duration::from_secs(2));
        let v = super::sample_of(pid);
        println!("first {first}\nafter 2 s {v}");
    }
}
