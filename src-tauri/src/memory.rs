// RAM monitor + freeing. Shells to the bundled `macmem` native helper (same
// binary the Electron build used) and falls back to vm_stat/sysctl parsing.

use crate::util::sh;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemStats {
    pub total: u64,
    pub used: u64,
    pub available: u64,
    pub wired: u64,
    pub compressed: u64,
    pub app_memory: u64,
    pub cached: u64,
    pub free: u64,
    pub pressure: i64,
    pub level: String,
    pub swap_used: u64,
}

#[derive(Serialize, Clone)]
pub struct FreeResult {
    pub freed: u64,
    pub stats: MemStats,
}

#[derive(Serialize, Clone)]
pub struct Consumer {
    pub name: String,
    pub bytes: u64,
    pub pids: Vec<i32>,
    pub system: bool,
    pub quittable: bool,
}

fn u(v: &Value, k: &str) -> u64 {
    v.get(k).and_then(|x| x.as_u64()).unwrap_or(0)
}

fn from_helper_obj(s: &Value) -> MemStats {
    MemStats {
        total: u(s, "total"),
        used: u(s, "used"),
        available: u(s, "available"),
        wired: u(s, "wired"),
        compressed: u(s, "compressed"),
        app_memory: u(s, "app"),
        cached: u(s, "cached"),
        free: u(s, "free"),
        pressure: s.get("pressure").and_then(|x| x.as_i64()).unwrap_or(0),
        level: s.get("level").and_then(|x| x.as_str()).unwrap_or("low").to_string(),
        swap_used: u(s, "swapUsed"),
    }
}

fn run_helper(helper: &Path, arg: &str) -> Option<Value> {
    let out = Command::new(helper).arg(arg).output().ok()?;
    if out.stdout.is_empty() {
        return None;
    }
    serde_json::from_slice(&out.stdout).ok()
}

pub fn stats(helper: &Path) -> MemStats {
    if let Some(v) = run_helper(helper, "stats") {
        return from_helper_obj(&v);
    }
    stats_fallback()
}

pub fn free(helper: &Path) -> FreeResult {
    if let Some(v) = run_helper(helper, "free") {
        let freed = v.get("freed").and_then(|x| x.as_u64()).unwrap_or(0);
        if let Some(s) = v.get("stats") {
            return FreeResult { freed, stats: from_helper_obj(s) };
        }
    }
    FreeResult { freed: 0, stats: stats(helper) }
}

// ---- vm_stat fallback (used only if the helper is missing) ----
fn stats_fallback() -> MemStats {
    let vm = sh("vm_stat", &[]);
    let page_size: u64 = vm
        .lines()
        .next()
        .and_then(|l| l.split("page size of ").nth(1))
        .and_then(|s| s.split(" bytes").next())
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(16384);
    let get = |label: &str| -> u64 {
        vm.lines()
            .find(|l| l.starts_with(label))
            .and_then(|l| l.split(':').nth(1))
            .map(|s| {
                s.chars().filter(|c| c.is_ascii_digit()).collect::<String>()
            })
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    };
    let wired = get("Pages wired down") * page_size;
    let compressed = get("Pages occupied by compressor") * page_size;
    let app_memory = get("Anonymous pages") * page_size;
    let cached = get("File-backed pages") * page_size;
    let free_b = get("Pages free") * page_size;
    let total: u64 = sh("sysctl", &["-n", "hw.memsize"]).trim().parse().unwrap_or(0);
    let used = (wired + compressed + app_memory).min(total);
    let available = total.saturating_sub(used);
    let pressure = if total > 0 { ((used as f64 / total as f64) * 100.0).round() as i64 } else { 0 };
    let level = if pressure >= 80 { "high" } else if pressure >= 60 { "mid" } else { "low" };
    let swap_used = parse_swap(&sh("sysctl", &["-n", "vm.swapusage"]));
    MemStats {
        total, used, available, wired, compressed,
        app_memory, cached, free: free_b, pressure,
        level: level.to_string(), swap_used,
    }
}

fn parse_swap(s: &str) -> u64 {
    // e.g. "... used = 1024.00M ..."
    if let Some(idx) = s.find("used = ") {
        let rest = &s[idx + 7..];
        let num: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let unit = rest[num.len()..].chars().next().unwrap_or('M');
        let mult = match unit.to_ascii_uppercase() {
            'K' => 1024.0,
            'M' => 1024.0 * 1024.0,
            'G' => 1024.0 * 1024.0 * 1024.0,
            _ => 1.0,
        };
        return (num.parse::<f64>().unwrap_or(0.0) * mult).round() as u64;
    }
    0
}

fn app_name(comm: &str) -> String {
    // "/Applications/Foo.app/Contents/MacOS/Foo" -> "Foo"
    if let Some(pos) = comm.find(".app/") {
        let prefix = &comm[..pos];
        if let Some(slash) = prefix.rfind('/') {
            return prefix[slash + 1..].to_string();
        }
    }
    comm.rsplit('/').next().unwrap_or(comm).to_string()
}

fn is_system(comm: &str) -> bool {
    comm.starts_with("/System/")
        || comm.starts_with("/usr/")
        || comm.starts_with("/sbin/")
        || comm == "kernel_task"
}

pub fn top_consumers(limit: usize) -> Vec<Consumer> {
    let self_pid = std::process::id() as i32;
    let out = sh("ps", &["-axo", "pid=,rss=,comm="]);
    use std::collections::HashMap;
    let mut groups: HashMap<String, Consumer> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for line in out.lines() {
        // Format: "  <pid>  <rss_kb>  <comm with spaces>"
        let trimmed = line.trim_start();
        let after_pid = match trimmed.split_once(char::is_whitespace) {
            Some((p, rest)) => {
                let pid: i32 = match p.parse() { Ok(v) => v, Err(_) => continue };
                if pid == self_pid { continue; }
                (pid, rest.trim_start())
            }
            None => continue,
        };
        let (pid, after_pid) = after_pid;
        let (rss_kb, comm) = match after_pid.split_once(char::is_whitespace) {
            Some((r, rest)) => {
                let kb: u64 = match r.parse() { Ok(v) => v, Err(_) => continue };
                (kb, rest.trim())
            }
            None => continue,
        };
        if comm.is_empty() { continue; }
        let name = app_name(comm);
        if name == "ReMac" || name == "remac" { continue; }
        let bytes = rss_kb * 1024;
        let sys = is_system(comm);
        let entry = groups.entry(name.clone()).or_insert_with(|| {
            order.push(name.clone());
            Consumer { name: name.clone(), bytes: 0, pids: Vec::new(), system: sys, quittable: !sys }
        });
        entry.bytes += bytes;
        entry.pids.push(pid);
    }
    let mut list: Vec<Consumer> = groups.into_values().collect();
    list.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    list.truncate(limit);
    list
}

#[derive(Serialize)]
pub struct QuitResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn quit(name: &str, pids: &[i32], system: bool) -> QuitResult {
    if system || pids.is_empty() {
        return QuitResult { ok: false, error: Some("Cannot quit this process.".into()) };
    }
    let clean = name.replace('"', "");
    let script = format!("tell application \"{}\" to quit", clean);
    let ok = Command::new("osascript").args(["-e", &script]).output().map(|o| o.status.success()).unwrap_or(false);
    if ok {
        return QuitResult { ok: true, error: None };
    }
    let mut any = false;
    for &pid in pids {
        // SAFETY: kill on a pid we discovered; SIGTERM only.
        if unsafe { libc_kill(pid, 15) } == 0 {
            any = true;
        }
    }
    if any {
        QuitResult { ok: true, error: None }
    } else {
        QuitResult { ok: false, error: Some(format!("Could not quit {}", name)) }
    }
}

extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

/// Resolve the macmem helper for both dev and packaged layouts.
pub fn helper_path(resource_dir: Option<PathBuf>) -> PathBuf {
    if let Ok(p) = std::env::var("MACMEM") {
        let pb = PathBuf::from(p);
        if pb.exists() { return pb; }
    }
    if let Some(rd) = resource_dir {
        let p = rd.join("macmem");
        if p.exists() { return p; }
    }
    // dev fallbacks
    for c in ["macmem", "build/macmem", "../build/macmem"] {
        let pb = PathBuf::from(c);
        if pb.exists() { return pb; }
    }
    PathBuf::from("macmem")
}
