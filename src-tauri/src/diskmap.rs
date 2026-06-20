// Disk map ("Space Lens") — Finder-fast navigation. disk_list() returns the
// folder's entries INSTANTLY (readdir + file sizes). Folder sizes are computed
// by a SINGLE persistent worker pool: each path is sized at most once (in-flight
// guard), the result is always cached, and whoever is viewing that folder when
// it finishes gets a `dir-size` event. So navigating away never wastes work and
// coming back never recalculates. Plus real app-icon extraction.

use crate::cleaner::{disk_info, DiskInfo};
use crate::util::{base64, exists, home};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub type DirCache = Arc<Mutex<HashMap<String, (u64, u64)>>>; // path -> (bytes, epoch_ms)
pub type SizeQueue = Arc<Mutex<Vec<(String, String)>>>; // stack of (path, parent)
pub type SizeCv = Arc<Condvar>;
pub type InFlight = Arc<Mutex<HashSet<String>>>;

const CACHE_TTL_MS: u64 = 5 * 60 * 1000;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn cache_get(cache: &DirCache, key: &str) -> Option<u64> {
    let g = cache.lock().unwrap();
    if let Some((b, t)) = g.get(key) {
        if now_ms().saturating_sub(*t) < CACHE_TTL_MS {
            return Some(*b);
        }
    }
    None
}

fn cache_put(cache: &DirCache, key: String, bytes: u64) {
    cache.lock().unwrap().insert(key, (bytes, now_ms()));
}

/// Size a directory with `du -d1` (same cost as `du -sk` — one walk) but ALSO
/// cache the sizes of its immediate subdirectories, so drilling into this folder
/// next is instant (its children are pre-warmed).
fn du_size_prewarm(dir: &Path, cache: &DirCache) -> u64 {
    let out = crate::util::sh("du", &["-d1", "-k", &dir.to_string_lossy()]);
    let mut total = 0u64;
    for line in out.lines() {
        let mut it = line.splitn(2, '\t');
        let kb: u64 = match it.next().and_then(|s| s.trim().parse().ok()) {
            Some(v) => v,
            None => continue,
        };
        let p = match it.next() {
            Some(s) => s.trim().to_string(),
            None => continue,
        };
        let bytes = kb * 1024;
        if Path::new(&p) == dir {
            total = bytes;
        } else {
            cache_put(cache, p, bytes);
        }
    }
    total
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub bytes: Option<u64>, // None = folder size still computing
    pub is_dir: bool,
    pub is_app: bool,
    pub removable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListResult {
    pub path: String,
    pub name: String,
    pub parent: Option<String>,
    pub is_root: bool,
    pub children: Vec<Entry>,
    pub volume: DiskInfo,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DirSize {
    parent: String,
    path: String,
    bytes: u64,
}

pub fn is_removable(p: &Path) -> bool {
    let h = home();
    if p == h || p == Path::new("/") {
        return false;
    }
    let s = p.to_string_lossy();
    let in_scope = p.starts_with(&h) || s.starts_with("/Applications/") || s.starts_with("/Volumes/");
    if !in_scope {
        return false;
    }
    for bad in ["Library/Keychains", "Library/Group Containers"] {
        if p == h.join(bad) {
            return false;
        }
    }
    true
}

fn basename(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.to_string_lossy().into_owned())
}

// ---- persistent background sizing pool ----

/// Start N worker threads once at app launch. They pull (path,parent) jobs off a
/// LIFO stack (so the folder you're looking at NOW is prioritized), size each
/// once, cache it, and emit `dir-size`.
pub fn start_workers(app: AppHandle, queue: SizeQueue, cv: SizeCv, in_flight: InFlight, cache: DirCache) {
    let n = std::thread::available_parallelism().map(|p| p.get()).unwrap_or(4).clamp(2, 8);
    for _ in 0..n {
        let app = app.clone();
        let queue = queue.clone();
        let cv = cv.clone();
        let in_flight = in_flight.clone();
        let cache = cache.clone();
        std::thread::spawn(move || loop {
            let (path, parent) = {
                let mut q = queue.lock().unwrap();
                while q.is_empty() {
                    q = cv.wait(q).unwrap();
                }
                q.pop().unwrap() // LIFO: most-recent navigation first
            };
            let bytes = match cache_get(&cache, &path) {
                Some(b) => b,
                None => du_size_prewarm(Path::new(&path), &cache),
            };
            cache_put(&cache, path.clone(), bytes);
            in_flight.lock().unwrap().remove(&path);
            let _ = app.emit("dir-size", DirSize { parent, path, bytes });
        });
    }
}

/// Enqueue size jobs, skipping any path already being computed (in-flight guard).
fn enqueue(jobs: Vec<(String, String)>, queue: &SizeQueue, cv: &SizeCv, in_flight: &InFlight) {
    if jobs.is_empty() {
        return;
    }
    {
        let mut q = queue.lock().unwrap();
        let mut infl = in_flight.lock().unwrap();
        for (path, parent) in jobs {
            if infl.insert(path.clone()) {
                q.push((path, parent));
            }
        }
    }
    cv.notify_all();
}

fn list_root(helper: &Path, cache: &DirCache, queue: &SizeQueue, cv: &SizeCv, in_flight: &InFlight) -> ListResult {
    let vol = disk_info(helper);
    let h = home();
    let apps = PathBuf::from("/Applications");
    let mut children = Vec::new();
    let mut jobs = Vec::new();
    for (name, p) in [("Home", h), ("Applications", apps)] {
        let key = p.to_string_lossy().into_owned();
        let cached = cache_get(cache, &key);
        if cached.is_none() {
            jobs.push((key.clone(), "ROOT".to_string()));
        }
        children.push(Entry { name: name.into(), path: key, bytes: cached, is_dir: true, is_app: false, removable: false });
    }
    enqueue(jobs, queue, cv, in_flight);
    ListResult {
        path: "ROOT".into(),
        name: "Macintosh HD".into(),
        parent: None,
        is_root: true,
        children,
        volume: vol,
    }
}

fn list_dir(dir: &Path, helper: &Path, cache: &DirCache, queue: &SizeQueue, cv: &SizeCv, in_flight: &InFlight) -> ListResult {
    let dir_str = dir.to_string_lossy().into_owned();
    let mut dirs: Vec<Entry> = Vec::new();
    let mut files: Vec<Entry> = Vec::new();
    let mut jobs: Vec<(String, String)> = Vec::new();

    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            let ft = match e.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            let name = basename(&p);
            if ft.is_dir() {
                let key = p.to_string_lossy().into_owned();
                let cached = cache_get(cache, &key);
                if cached.is_none() {
                    jobs.push((key.clone(), dir_str.clone()));
                }
                dirs.push(Entry {
                    name: name.clone(),
                    path: key,
                    bytes: cached,
                    is_dir: true,
                    is_app: name.ends_with(".app"),
                    removable: is_removable(&p),
                });
            } else {
                let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                files.push(Entry {
                    name,
                    path: p.to_string_lossy().into_owned(),
                    bytes: Some(size),
                    is_dir: false,
                    is_app: false,
                    removable: is_removable(&p),
                });
            }
        }
    }

    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| b.bytes.unwrap_or(0).cmp(&a.bytes.unwrap_or(0)));
    let mut children = dirs;
    children.extend(files);

    enqueue(jobs, queue, cv, in_flight);

    ListResult {
        path: dir_str,
        name: if dir == Path::new("/") { "Macintosh HD".into() } else { basename(dir) },
        parent: dir.parent().map(|p| p.to_string_lossy().into_owned()),
        is_root: false,
        children,
        volume: disk_info(helper),
    }
}

pub fn disk_list(path: &str, helper: &Path, cache: &DirCache, queue: &SizeQueue, cv: &SizeCv, in_flight: &InFlight) -> ListResult {
    if path.is_empty() || path == "ROOT" {
        return list_root(helper, cache, queue, cv, in_flight);
    }
    let dir = PathBuf::from(path);
    if dir.is_dir() {
        list_dir(&dir, helper, cache, queue, cv, in_flight)
    } else {
        list_root(helper, cache, queue, cv, in_flight)
    }
}

#[derive(Serialize)]
pub struct TrashResult {
    pub ok: bool,
    pub trashed: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn osa_path(p: &str) -> String {
    format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn trash_items(paths: &[String], cache: &DirCache) -> TrashResult {
    let valid: Vec<&String> = paths
        .iter()
        .filter(|p| {
            let path = Path::new(p.as_str());
            exists(path) && is_removable(path)
        })
        .collect();
    if valid.is_empty() {
        return TrashResult { ok: false, trashed: 0, error: Some("Nothing removable selected.".into()) };
    }
    let list = valid
        .iter()
        .map(|p| format!("POSIX file {}", osa_path(p)))
        .collect::<Vec<_>>()
        .join(", ");
    let script = format!("tell application \"Finder\" to delete {{ {} }}", list);
    let res = match Command::new("osascript").args(["-e", &script]).output() {
        Ok(o) if o.status.success() => TrashResult { ok: true, trashed: valid.len(), error: None },
        Ok(o) => TrashResult { ok: false, trashed: 0, error: Some(String::from_utf8_lossy(&o.stderr).trim().to_string()) },
        Err(e) => TrashResult { ok: false, trashed: 0, error: Some(e.to_string()) },
    };
    if res.ok {
        // Invalidate cached sizes for the trashed paths and their parents.
        let mut g = cache.lock().unwrap();
        for p in &valid {
            g.remove(*p);
            if let Some(parent) = Path::new(p.as_str()).parent() {
                g.remove(&parent.to_string_lossy().into_owned());
            }
        }
    }
    res
}

// ---- App icon extraction (real .icns → PNG data URL, cached on disk) ----

fn icon_cache_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("remac-icons");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub fn app_icon(app_path: &str) -> String {
    let app = Path::new(app_path);
    if !app.to_string_lossy().ends_with(".app") || !app.exists() {
        return String::new();
    }
    let cache = icon_cache_dir().join(format!("{:x}.png", fnv1a(app_path)));
    if !cache.exists() {
        let info = app.join("Contents/Info");
        let mut icon = Command::new("defaults")
            .args(["read", &info.to_string_lossy(), "CFBundleIconFile"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        if icon.is_empty() {
            icon = "AppIcon".into();
        }
        if !icon.to_lowercase().ends_with(".icns") {
            icon.push_str(".icns");
        }
        let icns = app.join("Contents/Resources").join(&icon);
        if !icns.exists() {
            return String::new();
        }
        let ok = Command::new("sips")
            .args([
                "-s", "format", "png", "-Z", "128",
                &icns.to_string_lossy(),
                "--out", &cache.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !ok || !cache.exists() {
            return String::new();
        }
    }
    match std::fs::read(&cache) {
        Ok(bytes) => format!("data:image/png;base64,{}", base64(&bytes)),
        Err(_) => String::new(),
    }
}
