// Application manager — list apps, detect duplicates, find leftovers, uninstall
// by moving app + leftovers to Trash via Finder (which auth-prompts when needed).

use crate::util::{dir_size, exists, home};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

fn app_dirs() -> Vec<PathBuf> {
    vec![PathBuf::from("/Applications"), home().join("Applications")]
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppEntry {
    pub name: String,
    pub path: String,
    pub bundle_id: String,
    pub version: String,
    pub bytes: u64,
    pub last_used: f64,
    pub protected: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRef {
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub bundle_id: String,
    #[serde(default)]
    pub protected: bool,
}

fn plist_value(app_path: &Path, key: &str) -> String {
    let plist = app_path.join("Contents/Info.plist");
    if !exists(&plist) {
        return String::new();
    }
    Command::new("defaults")
        .args(["read", &plist.to_string_lossy(), key])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

#[derive(Serialize)]
pub struct DuplicateGroup {
    pub key: String,
    pub apps: Vec<AppEntry>,
}

#[derive(Serialize)]
pub struct AppsList {
    pub apps: Vec<AppEntry>,
    pub duplicates: Vec<DuplicateGroup>,
}

pub fn list() -> AppsList {
    let mut apps: Vec<AppEntry> = Vec::new();
    for dir in app_dirs() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.ends_with(".app") {
                continue;
            }
            let app_path = dir.join(&*name);
            let bundle_id = plist_value(&app_path, "CFBundleIdentifier");
            let version = plist_value(&app_path, "CFBundleShortVersionString");
            let is_apple = bundle_id.starts_with("com.apple.");
            let last_used = entry
                .metadata()
                .ok()
                .and_then(|m| m.accessed().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0);
            let bytes = dir_size(&app_path);
            apps.push(AppEntry {
                name: name.trim_end_matches(".app").to_string(),
                path: app_path.to_string_lossy().into_owned(),
                bundle_id,
                version,
                bytes,
                last_used,
                protected: is_apple,
            });
        }
    }
    apps.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    let duplicates = find_duplicates(&apps);
    AppsList { apps, duplicates }
}

fn norm(n: &str) -> String {
    let lower = n.to_lowercase();
    // strip trailing version like " 2" / " 2.1" and " copy"
    let mut s = lower.trim().to_string();
    if let Some(stripped) = s.strip_suffix(" copy") {
        s = stripped.trim().to_string();
    }
    // remove a trailing " <number(.number)*>"
    if let Some(sp) = s.rfind(' ') {
        let tail = &s[sp + 1..];
        if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit() || c == '.') {
            s = s[..sp].trim().to_string();
        }
    }
    s
}

fn find_duplicates(apps: &[AppEntry]) -> Vec<DuplicateGroup> {
    use std::collections::HashMap;
    let mut by_key: HashMap<String, Vec<AppEntry>> = HashMap::new();
    for a in apps {
        let mut keys: Vec<String> = Vec::new();
        if !a.bundle_id.is_empty() {
            keys.push(format!("id:{}", a.bundle_id));
        }
        keys.push(format!("name:{}", norm(&a.name)));
        for k in keys {
            by_key.entry(k).or_default().push(a.clone());
        }
    }
    let mut groups = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (key, arr) in by_key {
        if arr.len() < 2 {
            continue;
        }
        let mut sig: Vec<String> = arr.iter().map(|a| a.path.clone()).collect();
        sig.sort();
        let sig = sig.join("|");
        if seen.contains(&sig) {
            continue;
        }
        seen.insert(sig);
        groups.push(DuplicateGroup { key, apps: arr });
    }
    groups
}

fn leftover_candidates(app: &AppRef) -> Vec<PathBuf> {
    let l = home().join("Library");
    let mut c: Vec<PathBuf> = Vec::new();
    let id = &app.bundle_id;
    if !id.is_empty() {
        c.push(l.join("Application Support").join(id));
        c.push(l.join("Caches").join(id));
        c.push(l.join("Caches").join(format!("{}.ShipIt", id)));
        c.push(l.join("Preferences").join(format!("{}.plist", id)));
        c.push(l.join("Preferences/ByHost").join(format!("{}.plist", id)));
        c.push(l.join("Saved Application State").join(format!("{}.savedState", id)));
        c.push(l.join("Containers").join(id));
        c.push(l.join("HTTPStorages").join(id));
        c.push(l.join("HTTPStorages").join(format!("{}.binarycookies", id)));
        c.push(l.join("WebKit").join(id));
        c.push(l.join("Cookies").join(format!("{}.binarycookies", id)));
        c.push(l.join("LaunchAgents").join(format!("{}.plist", id)));
        c.push(l.join("Logs").join(id));
    }
    let name = &app.name;
    if !name.is_empty() {
        c.push(l.join("Application Support").join(name));
        c.push(l.join("Caches").join(name));
        c.push(l.join("Logs").join(name));
        c.push(l.join("Preferences").join(format!("{}.plist", name)));
    }
    // de-dup preserving order, keep only existing
    let mut seen = std::collections::HashSet::new();
    c.into_iter()
        .filter(|p| seen.insert(p.clone()))
        .filter(|p| exists(p))
        .collect()
}

#[derive(Serialize)]
pub struct LeftoverItem {
    pub path: String,
    pub bytes: u64,
}

#[derive(Serialize)]
pub struct Leftovers {
    pub items: Vec<LeftoverItem>,
    pub total: u64,
}

pub fn leftovers(app: &AppRef) -> Leftovers {
    let mut items = Vec::new();
    let mut total = 0u64;
    for p in leftover_candidates(app) {
        let bytes = dir_size(&p);
        total += bytes;
        items.push(LeftoverItem { path: p.to_string_lossy().into_owned(), bytes });
    }
    Leftovers { items, total }
}

fn osa_path(p: &str) -> String {
    format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\""))
}

fn move_to_trash(paths: &[String]) -> (usize, Option<String>) {
    let h = home();
    let valid: Vec<&String> = paths
        .iter()
        .filter(|p| {
            let path = Path::new(p.as_str());
            exists(path) && p.len() > 1 && Path::new(p.as_str()) != h && p.as_str() != "/"
        })
        .collect();
    if valid.is_empty() {
        return (0, None);
    }
    let list = valid
        .iter()
        .map(|p| format!("POSIX file {}", osa_path(p)))
        .collect::<Vec<_>>()
        .join(", ");
    let script = format!("tell application \"Finder\" to delete {{ {} }}", list);
    match Command::new("osascript").args(["-e", &script]).output() {
        Ok(o) if o.status.success() => (valid.len(), None),
        Ok(o) => (0, Some(String::from_utf8_lossy(&o.stderr).trim().to_string())),
        Err(e) => (0, Some(e.to_string())),
    }
}

#[derive(Serialize)]
pub struct UninstallResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn uninstall(app: &AppRef, leftover_paths: &[String]) -> UninstallResult {
    if app.path.is_empty() {
        return UninstallResult { ok: false, trashed: None, error: Some("No app specified".into()) };
    }
    if app.protected {
        return UninstallResult { ok: false, trashed: None, error: Some("System apps cannot be removed.".into()) };
    }
    if !app.path.ends_with(".app") {
        return UninstallResult { ok: false, trashed: None, error: Some("Invalid app path.".into()) };
    }
    let mut targets = vec![app.path.clone()];
    targets.extend_from_slice(leftover_paths);
    let (trashed, error) = move_to_trash(&targets);
    UninstallResult { ok: trashed > 0, trashed: Some(trashed), error }
}
