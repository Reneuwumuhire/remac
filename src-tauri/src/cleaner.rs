// Cleanup engine — port of cleaner.js. Same safety model: only ever delete the
// *contents* of allow-listed cache/temp dirs; never apps, docs, source, or DBs.

use crate::util::{du_multi, exists, home, sh, uid};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

fn app_support() -> PathBuf {
    home().join("Library").join("Application Support")
}
fn user_caches() -> PathBuf {
    home().join("Library").join("Caches")
}

fn allowed_roots() -> Vec<PathBuf> {
    let h = home();
    vec![
        user_caches(),
        h.join(".npm"),
        h.join(".yarn"),
        h.join(".cache"),
        h.join(".bun"),
        h.join("Library/Developer/Xcode/DerivedData"),
        h.join("Library/Developer/CoreSimulator/Caches"),
        h.join("Library/Logs"),
        h.join(".Trash"),
        PathBuf::from("/private/var/folders"),
    ]
}

fn forbidden(rp: &Path) -> bool {
    let h = home();
    rp == h
        || rp == Path::new("/")
        || rp == h.join("Library")
        || rp == user_caches()
        || rp == app_support()
}

const CACHE_LEAF: &[&str] = &[
    "Cache", "Code Cache", "GPUCache", "CachedData", "DawnGraphiteCache",
    "DawnWebGPUCache", "CacheStorage", "GrShaderCache", "ShaderCache", "logs",
];

const EXPLICIT_CACHE_DIRS: &[&str] = &[
    "Homebrew", "Yarn", "pnpm", "pip", "typescript", "node-gyp",
    "electron", "electron-builder", "ms-playwright", "ms-playwright-go",
    "next-swc", "Google", "Arc", "com.apple.Safari",
];

fn is_app_cache_path(rp: &Path) -> bool {
    let asup = app_support();
    if rp == asup {
        return false;
    }
    let rel = match rp.strip_prefix(&asup) {
        Ok(r) => r,
        Err(_) => return false,
    };
    let comps: Vec<&str> = rel.iter().filter_map(|c| c.to_str()).collect();
    if comps.len() < 2 {
        return false;
    }
    CACHE_LEAF.contains(comps.last().unwrap())
}

fn is_trash_path(rp: &Path) -> bool {
    let s = rp.to_string_lossy();
    s.starts_with("/Volumes/") && rp.iter().any(|c| c == ".Trashes")
}

fn is_safe_path(p: &Path) -> bool {
    let rp = p.to_path_buf();
    if forbidden(&rp) {
        return false;
    }
    if rp.to_string_lossy().len() < 8 {
        return false;
    }
    for root in allowed_roots() {
        if rp == root || rp.starts_with(&root) {
            return true;
        }
    }
    if is_app_cache_path(&rp) {
        return true;
    }
    if is_trash_path(&rp) {
        return true;
    }
    false
}

/// Delete the *contents* of a designated cache/temp dir (dir itself stays).
fn empty_dir(dir: &Path) {
    if !is_safe_path(dir) || !exists(dir) {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let target = entry.path();
        if !target.starts_with(dir) || target == *dir {
            continue;
        }
        let md = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if md.is_dir() {
            let _ = std::fs::remove_dir_all(&target);
        } else {
            let _ = std::fs::remove_file(&target);
        }
    }
}

fn discover_app_caches() -> Vec<PathBuf> {
    let rels = [
        "Cache", "Code Cache", "GPUCache", "CachedData", "DawnGraphiteCache",
        "DawnWebGPUCache", "logs", "Service Worker/CacheStorage",
        "Default/Cache", "Default/Code Cache", "Default/GPUCache",
        "Default/Service Worker/CacheStorage", "Default/DawnGraphiteCache",
        "Default/DawnWebGPUCache",
    ];
    let asup = app_support();
    let mut out = Vec::new();
    let apps = match std::fs::read_dir(&asup) {
        Ok(a) => a,
        Err(_) => return out,
    };
    for app in apps.flatten() {
        let name = app.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        for rel in rels {
            let mut p = asup.join(&*name);
            for seg in rel.split('/') {
                p = p.join(seg);
            }
            if exists(&p) && is_app_cache_path(&p) {
                out.push(p);
            }
        }
    }
    out
}

fn discover_other_user_caches() -> Vec<PathBuf> {
    let uc = user_caches();
    let mut out = Vec::new();
    let kids = match std::fs::read_dir(&uc) {
        Ok(k) => k,
        Err(_) => return out,
    };
    for k in kids.flatten() {
        let name = k.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || EXPLICIT_CACHE_DIRS.contains(&&*name) {
            continue;
        }
        out.push(uc.join(&*name));
    }
    out
}

pub fn trash_paths() -> Vec<PathBuf> {
    let mut list = vec![home().join(".Trash")];
    let uid_s = uid().to_string();
    if let Ok(vols) = std::fs::read_dir("/Volumes") {
        for vol in vols.flatten() {
            let base = vol.path().join(".Trashes");
            let per_user = base.join(&uid_s);
            if exists(&per_user) {
                list.push(per_user);
            } else if exists(&base) {
                list.push(base);
            }
        }
    }
    list
}

fn empty_trash_via_finder() {
    let script = [
        "tell application \"Finder\"",
        "  set warnsBefore to warns before emptying of trash",
        "  set warns before emptying of trash to false",
        "  try",
        "    empty the trash",
        "  end try",
        "  set warns before emptying of trash to warnsBefore",
        "end tell",
    ]
    .join("\n");
    let _ = Command::new("osascript").args(["-e", &script]).output();
    // Fallback sweep of user-owned leftovers.
    for p in trash_paths() {
        if exists(&p) {
            empty_dir(&p);
        }
    }
}

pub struct Target {
    pub id: &'static str,
    pub label: &'static str,
    pub desc: &'static str,
    pub safe: bool,
    pub action: bool,
    pub empty_trash: bool,
}

pub fn targets() -> Vec<Target> {
    vec![
        Target { id: "appcache", label: "App caches (Slack, Chrome, VS Code, Claude…)", desc: "Cache folders inside Electron/Chromium apps — rebuilt automatically.", safe: true, action: false, empty_trash: false },
        Target { id: "npm", label: "npm cache", desc: "Downloaded package tarballs — re-downloaded on demand.", safe: true, action: false, empty_trash: false },
        Target { id: "yarn", label: "Yarn cache", desc: "Yarn package cache.", safe: true, action: false, empty_trash: false },
        Target { id: "pnpm", label: "pnpm store", desc: "pnpm content-addressed store — re-fetched when needed.", safe: true, action: false, empty_trash: false },
        Target { id: "bun", label: "Bun cache", desc: "Bun install cache.", safe: true, action: false, empty_trash: false },
        Target { id: "homebrew", label: "Homebrew cache", desc: "Downloaded bottles and formula caches.", safe: true, action: false, empty_trash: false },
        Target { id: "pip", label: "pip cache", desc: "Python wheel/download cache.", safe: true, action: false, empty_trash: false },
        Target { id: "typescript", label: "TypeScript cache", desc: "tsc incremental build cache.", safe: true, action: false, empty_trash: false },
        Target { id: "node-gyp", label: "node-gyp headers", desc: "Cached Node headers for native builds.", safe: true, action: false, empty_trash: false },
        Target { id: "electron", label: "Electron / electron-builder cache", desc: "Downloaded Electron binaries — re-fetched on build.", safe: true, action: false, empty_trash: false },
        Target { id: "playwright", label: "Playwright browsers", desc: "Downloaded test browsers — reinstalled via `playwright install`.", safe: true, action: false, empty_trash: false },
        Target { id: "next-swc", label: "Next.js SWC cache", desc: "Next.js compiler cache.", safe: true, action: false, empty_trash: false },
        Target { id: "xcode", label: "Xcode DerivedData", desc: "Build intermediates — regenerated on next build.", safe: true, action: false, empty_trash: false },
        Target { id: "logs", label: "User logs", desc: "Old application log files in ~/Library/Logs.", safe: true, action: false, empty_trash: false },
        Target { id: "othercaches", label: "Other app caches (~/Library/Caches)", desc: "All remaining caches (Zoom, system services, misc apps). Review before clearing.", safe: false, action: false, empty_trash: false },
        Target { id: "browser", label: "Browser caches", desc: "Chrome/Arc/Safari web caches in ~/Library/Caches — pages re-cache as you browse.", safe: false, action: false, empty_trash: false },
        Target { id: "trash", label: "Empty Trash", desc: "Permanently remove items in the Trash (incl. external drives).", safe: true, action: true, empty_trash: true },
    ]
}

fn paths_for(id: &str) -> Vec<PathBuf> {
    let h = home();
    let uc = user_caches();
    match id {
        "appcache" => discover_app_caches(),
        "npm" => vec![h.join(".npm/_cacache"), h.join(".npm/_logs")],
        "yarn" => vec![uc.join("Yarn"), h.join(".yarn/berry/cache")],
        "pnpm" => vec![uc.join("pnpm")],
        "bun" => vec![h.join(".bun/install/cache")],
        "homebrew" => vec![uc.join("Homebrew")],
        "pip" => vec![uc.join("pip")],
        "typescript" => vec![uc.join("typescript")],
        "node-gyp" => vec![uc.join("node-gyp")],
        "electron" => vec![uc.join("electron"), uc.join("electron-builder")],
        "playwright" => vec![uc.join("ms-playwright"), uc.join("ms-playwright-go")],
        "next-swc" => vec![uc.join("next-swc")],
        "xcode" => vec![h.join("Library/Developer/Xcode/DerivedData")],
        "logs" => vec![h.join("Library/Logs")],
        "othercaches" => discover_other_user_caches(),
        "browser" => vec![uc.join("Google"), uc.join("Arc"), uc.join("com.apple.Safari")],
        "trash" => trash_paths(),
        _ => vec![],
    }
}

#[derive(Serialize)]
pub struct TargetReport {
    pub id: String,
    pub label: String,
    pub desc: String,
    pub safe: bool,
    pub action: bool,
    pub bytes: u64,
    pub count: usize,
    pub junk: bool,
}

pub fn scan() -> Vec<TargetReport> {
    targets()
        .into_iter()
        .map(|t| {
            let present: Vec<PathBuf> = paths_for(t.id).into_iter().filter(|p| exists(p)).collect();
            let bytes = du_multi(&present);
            TargetReport {
                id: t.id.into(),
                label: t.label.into(),
                desc: t.desc.into(),
                safe: t.safe,
                action: t.action,
                bytes,
                count: present.len(),
                junk: false,
            }
        })
        .collect()
}

#[derive(Serialize)]
pub struct CleanDetail {
    pub id: String,
    pub label: String,
    pub freed: u64,
}

#[derive(Serialize)]
pub struct CleanResult {
    pub freed: u64,
    pub detail: Vec<CleanDetail>,
}

pub fn clean(ids: &[String]) -> CleanResult {
    let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
    let mut freed = 0u64;
    let mut detail = Vec::new();
    for t in targets() {
        if !wanted.contains(t.id) {
            continue;
        }
        let present: Vec<PathBuf> = paths_for(t.id).into_iter().filter(|p| exists(p)).collect();
        let before = du_multi(&present);
        if t.empty_trash {
            empty_trash_via_finder();
        } else {
            for p in &present {
                empty_dir(p);
            }
        }
        let after_present: Vec<PathBuf> = present.into_iter().filter(|p| exists(p)).collect();
        let after = du_multi(&after_present);
        let f = before.saturating_sub(after);
        freed += f;
        detail.push(CleanDetail { id: t.id.into(), label: t.label.into(), freed: f });
    }
    CleanResult { freed, detail }
}

#[derive(Serialize, Clone, Default)]
pub struct DiskInfo {
    pub total: u64,
    pub used: u64,
    pub avail: u64,
}

pub fn disk_info(helper: &Path) -> DiskInfo {
    // Native helper (matches Finder/System Settings, counts purgeable).
    if let Ok(out) = Command::new(helper).arg("disk").output() {
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
            let total = v.get("total").and_then(|x| x.as_u64()).unwrap_or(0);
            if total > 0 {
                return DiskInfo {
                    total,
                    used: v.get("used").and_then(|x| x.as_u64()).unwrap_or(0),
                    avail: v.get("avail").and_then(|x| x.as_u64()).unwrap_or(0),
                };
            }
        }
    }
    df_disk_info()
}

fn df_disk_info() -> DiskInfo {
    let out = sh("df", &["-k", "/"]);
    if let Some(line) = out.trim().lines().last() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 4 {
            let total = cols[1].parse::<u64>().unwrap_or(0) * 1024;
            let used = cols[2].parse::<u64>().unwrap_or(0) * 1024;
            let avail = cols[3].parse::<u64>().unwrap_or(0) * 1024;
            return DiskInfo { total, used, avail };
        }
    }
    DiskInfo::default()
}
