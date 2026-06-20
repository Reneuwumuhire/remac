// System-junk scanner — port of junk.js. Broader categories than cleaner.rs:
// installer leftovers, .DS_Store, Xcode junk, saved state, crash reports, mail
// downloads, iOS backups, broken login items. Each path passes a validator.

use crate::cleaner::TargetReport;
use crate::util::{du_multi, exists, home, sh};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

fn lib() -> PathBuf {
    home().join("Library")
}
fn dev() -> PathBuf {
    lib().join("Developer")
}

fn under(p: &Path, root: &Path) -> bool {
    p == root || p.starts_with(root)
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Empty,
    Delete,
}

fn validate(id: &str, p: &Path) -> bool {
    let h = home();
    let s = p.to_string_lossy();
    match id {
        "installers" => {
            under(p, &h.join("Downloads"))
                && {
                    let l = s.to_lowercase();
                    l.ends_with(".dmg") || l.ends_with(".pkg") || l.ends_with(".iso")
                }
        }
        "dsstore" => p.file_name().map(|n| n == ".DS_Store").unwrap_or(false) && under(p, &h),
        "xcode" => under(p, &dev()),
        "archives" => under(p, &dev().join("Xcode/Archives")),
        "savedstate" => under(p, &lib().join("Saved Application State")),
        "crashreports" => under(p, &lib().join("Logs/DiagnosticReports")),
        "mail" => s.contains("/Mail Downloads"),
        "iosbackups" => under(p, &lib().join("Application Support/MobileSync/Backup")),
        "loginitems" => under(p, &lib().join("LaunchAgents")) && s.ends_with(".plist"),
        _ => false,
    }
}

fn empty_dir(dir: &Path, id: &str) {
    if !validate(id, dir) || !exists(dir) {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let t = e.path();
            if !t.starts_with(dir) || t == *dir {
                continue;
            }
            if e.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                let _ = std::fs::remove_dir_all(&t);
            } else {
                let _ = std::fs::remove_file(&t);
            }
        }
    }
}

fn delete_paths(paths: &[PathBuf], id: &str) {
    for p in paths {
        if validate(id, p) && exists(p) {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

fn find_files(roots: &[PathBuf], args: &[&str]) -> Vec<PathBuf> {
    let present: Vec<String> = roots
        .iter()
        .filter(|p| exists(p))
        .filter_map(|p| p.to_str().map(|s| s.to_string()))
        .collect();
    if present.is_empty() {
        return vec![];
    }
    let mut argv: Vec<&str> = present.iter().map(|s| s.as_str()).collect();
    argv.extend_from_slice(args);
    let out = sh("find", &argv);
    out.lines().map(|s| s.trim()).filter(|s| !s.is_empty()).map(PathBuf::from).collect()
}

fn find_dsstore() -> Vec<PathBuf> {
    let h = home();
    find_files(
        &[h.join("Documents"), h.join("Desktop"), h.join("Downloads")],
        &[
            "(", "-type", "d", "(", "-name", "node_modules", "-o", "-name", ".git", "-o",
            "-name", "*.photoslibrary", "-o", "-name", "*.app", "-o", "-name", "*.imovielibrary",
            "-o", "-name", "*.theater", "-o", "-name", "*.fcpbundle", ")", "-prune", ")", "-o",
            "-name", ".DS_Store", "-type", "f", "-print",
        ],
    )
}

fn find_installers() -> Vec<PathBuf> {
    let h = home();
    find_files(
        &[h.join("Downloads")],
        &["-maxdepth", "2", "(", "-iname", "*.dmg", "-o", "-iname", "*.pkg", "-o", "-iname", "*.iso", ")", "-type", "f"],
    )
}

fn read_default(plist: &Path, key: &str) -> String {
    Command::new("defaults")
        .args(["read", &plist.to_string_lossy(), key])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

fn find_broken_login_items() -> Vec<PathBuf> {
    let dir = lib().join("LaunchAgents");
    let mut out = Vec::new();
    let files = match std::fs::read_dir(&dir) {
        Ok(f) => f,
        Err(_) => return out,
    };
    for f in files.flatten() {
        let p = f.path();
        if p.extension().map(|e| e != "plist").unwrap_or(true) {
            continue;
        }
        let mut prog = read_default(&p, "Program").trim().to_string();
        if prog.is_empty() {
            let args = read_default(&p, "ProgramArguments");
            // first token that looks like a path (contains a '/')
            prog = args
                .split(|c: char| c == '"' || c == '\n' || c == ',' || c == '(' || c == ')')
                .map(|s| s.trim())
                .find(|s| s.contains('/'))
                .unwrap_or("")
                .to_string();
        }
        if !prog.is_empty()
            && !prog.starts_with("/usr/")
            && !prog.starts_with("/bin/")
            && !exists(Path::new(&prog))
        {
            out.push(p);
        }
    }
    out
}

struct JunkTarget {
    id: &'static str,
    label: &'static str,
    desc: &'static str,
    safe: bool,
    mode: Mode,
}

fn junk_targets() -> Vec<JunkTarget> {
    vec![
        JunkTarget { id: "installers", label: "Installer leftovers (Downloads)", desc: "Old .dmg / .pkg / .iso files in ~/Downloads — safe to delete after installing.", safe: false, mode: Mode::Delete },
        JunkTarget { id: "dsstore", label: ".DS_Store files", desc: "Finder folder-metadata files scattered across your folders.", safe: true, mode: Mode::Delete },
        JunkTarget { id: "savedstate", label: "Saved application state", desc: "Saved window/state snapshots — apps reopen fresh.", safe: true, mode: Mode::Empty },
        JunkTarget { id: "crashreports", label: "Crash & diagnostic reports", desc: "Crash logs and spin/diagnostic reports in ~/Library/Logs.", safe: true, mode: Mode::Empty },
        JunkTarget { id: "xcode", label: "Xcode junk", desc: "iOS/watchOS device-support files and Simulator caches.", safe: true, mode: Mode::Empty },
        JunkTarget { id: "archives", label: "Xcode archives", desc: "Built .xcarchive bundles — keep if you still ship/notarize them.", safe: false, mode: Mode::Empty },
        JunkTarget { id: "mail", label: "Mail downloads", desc: "Attachments saved by Mail.app.", safe: true, mode: Mode::Empty },
        JunkTarget { id: "iosbackups", label: "iOS device backups", desc: "Local iPhone/iPad backups — DATA. Only clear if backed up elsewhere.", safe: false, mode: Mode::Empty },
        JunkTarget { id: "loginitems", label: "Broken login items", desc: "Launch agents pointing to apps that are no longer installed.", safe: true, mode: Mode::Delete },
    ]
}

fn paths_for(id: &str) -> Vec<PathBuf> {
    let l = lib();
    let d = dev();
    match id {
        "installers" => find_installers(),
        "dsstore" => find_dsstore(),
        "savedstate" => vec![l.join("Saved Application State")],
        "crashreports" => vec![l.join("Logs/DiagnosticReports")],
        "xcode" => vec![
            d.join("Xcode/iOS DeviceSupport"),
            d.join("Xcode/watchOS DeviceSupport"),
            d.join("Xcode/tvOS DeviceSupport"),
            d.join("CoreSimulator/Caches"),
        ],
        "archives" => vec![d.join("Xcode/Archives")],
        "mail" => vec![
            l.join("Containers/com.apple.mail/Data/Library/Mail Downloads"),
            l.join("Mail Downloads"),
        ],
        "iosbackups" => vec![l.join("Application Support/MobileSync/Backup")],
        "loginitems" => find_broken_login_items(),
        _ => vec![],
    }
}

pub fn owns_id(id: &str) -> bool {
    junk_targets().iter().any(|t| t.id == id)
}

pub fn scan() -> Vec<TargetReport> {
    junk_targets()
        .into_iter()
        .map(|t| {
            let present: Vec<PathBuf> = paths_for(t.id).into_iter().filter(|p| exists(p)).collect();
            let bytes = du_multi(&present);
            TargetReport {
                id: t.id.into(),
                label: t.label.into(),
                desc: t.desc.into(),
                safe: t.safe,
                action: false,
                bytes,
                count: present.len(),
                junk: true,
            }
        })
        .collect()
}

#[derive(Serialize)]
pub struct JunkCleanResult {
    pub freed: u64,
}

pub fn clean(ids: &[String]) -> JunkCleanResult {
    let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
    let mut freed = 0u64;
    for t in junk_targets() {
        if !wanted.contains(t.id) {
            continue;
        }
        let present: Vec<PathBuf> = paths_for(t.id).into_iter().filter(|p| exists(p)).collect();
        let before = du_multi(&present);
        match t.mode {
            Mode::Delete => delete_paths(&present, t.id),
            Mode::Empty => {
                for p in &present {
                    empty_dir(p, t.id);
                }
            }
        }
        let after_present: Vec<PathBuf> = present.into_iter().filter(|p| exists(p)).collect();
        let after = du_multi(&after_present);
        freed += before.saturating_sub(after);
    }
    JunkCleanResult { freed }
}
