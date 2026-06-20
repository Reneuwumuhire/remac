// Developer-artifact scanner — finds REGENERABLE build/dependency directories
// across your projects so they can be bulk-deleted to reclaim space and rebuilt
// later. Not just node_modules: Rust `target`, framework caches, build outputs,
// Python venvs, CocoaPods, etc. Detection is context-aware (e.g. `target` only
// counts next to a Cargo.toml; a source folder named `build` is never flagged).

use crate::util::{dir_size, exists, home, sh};
use serde::Serialize;
use std::path::{Path, PathBuf};

fn scan_roots() -> Vec<PathBuf> {
    let h = home();
    vec![
        h.join("Documents"),
        h.join("Developer"),
        h.join("Desktop"),
        h.join("Projects"),
        h.join("Code"),
        h.join("src"),
    ]
}

// Directory names worth inspecting (then classified with context below).
const CANDIDATES: &[&str] = &[
    "node_modules", "target", "dist", "out", "build",
    ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".angular",
    ".dart_tool", ".gradle", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    "Pods", ".venv", "venv", "env", "vendor", "DerivedData", ".expo",
];

struct Kind {
    label: &'static str,
    regen: &'static str,
    safe: bool,
}

/// Classify a candidate directory, using sibling marker files to disambiguate.
/// Returns None for things that aren't clearly regenerable (so we never propose
/// deleting source folders that merely share a common name).
fn classify(p: &Path) -> Option<Kind> {
    let name = p.file_name()?.to_str()?;
    let parent = p.parent();
    let sib = |f: &str| parent.map(|pp| pp.join(f).exists()).unwrap_or(false);
    let k = |label, regen, safe| Some(Kind { label, regen, safe });
    match name {
        "node_modules" => k("Node modules", "npm install", true),
        "target" if sib("Cargo.toml") => k("Rust build (target)", "cargo build", true),
        ".next" => k("Next.js cache", "next build", true),
        ".nuxt" => k("Nuxt build", "nuxt build", true),
        ".svelte-kit" => k("SvelteKit cache", "rebuild", true),
        ".turbo" => k("Turborepo cache", "rebuild", true),
        ".parcel-cache" => k("Parcel cache", "rebuild", true),
        ".angular" => k("Angular cache", "ng build", true),
        ".expo" => k("Expo cache", "expo start", true),
        ".dart_tool" => k("Flutter/Dart tool", "flutter pub get", true),
        ".gradle" => k("Gradle cache", "gradle build", true),
        ".pytest_cache" => k("pytest cache", "regenerated on next run", true),
        ".mypy_cache" => k("mypy cache", "regenerated", true),
        ".ruff_cache" => k("ruff cache", "regenerated", true),
        "DerivedData" => k("Xcode DerivedData", "rebuild in Xcode", true),
        "Pods" if sib("Podfile") => k("CocoaPods", "pod install", false),
        "dist" if sib("package.json") || sib("Cargo.toml") || sib("pubspec.yaml") => {
            k("Build output (dist)", "rebuild the project", false)
        }
        "out" if sib("package.json") => k("Build output (out)", "rebuild", false),
        "build" if sib("pubspec.yaml") => k("Flutter build", "flutter build", false),
        "build" if sib("build.gradle") || sib("settings.gradle") => k("Gradle build", "gradle build", false),
        ".venv" | "venv" | "env" if p.join("pyvenv.cfg").exists() => {
            k("Python virtualenv", "python -m venv + pip install", false)
        }
        "vendor" if sib("go.mod") => k("Go vendor", "go mod vendor", false),
        "vendor" if sib("composer.json") => k("PHP vendor", "composer install", false),
        _ => None,
    }
}

fn find_candidates(root: &Path) -> Vec<PathBuf> {
    if !exists(root) {
        return vec![];
    }
    // One pruned find for all candidate names.
    let mut args: Vec<String> = vec![root.to_string_lossy().into_owned(), "(".into()];
    for (i, name) in CANDIDATES.iter().enumerate() {
        if i > 0 {
            args.push("-o".into());
        }
        args.push("-name".into());
        args.push((*name).into());
    }
    args.push(")".into());
    args.push("-type".into());
    args.push("d".into());
    args.push("-prune".into());
    args.push("-print".into());
    let argv: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let out = sh("find", &argv);
    out.lines().map(|s| s.trim()).filter(|s| !s.is_empty()).map(PathBuf::from).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevItem {
    pub path: String,
    pub project: String,
    pub project_path: String,
    pub kind: String,
    pub regen: String,
    pub safe: bool,
    pub bytes: u64,
    pub mtime: f64,
}

#[derive(Serialize)]
pub struct DevScan {
    pub items: Vec<DevItem>,
    pub total: u64,
}

fn under_home(p: &Path) -> bool {
    let h = home();
    p.starts_with(&h) && p.to_string_lossy().len() > h.to_string_lossy().len() + 4
}

pub fn scan() -> DevScan {
    let mut seen = std::collections::HashSet::new();
    let mut items: Vec<DevItem> = Vec::new();
    for root in scan_roots() {
        for d in find_candidates(&root) {
            if !under_home(&d) || !seen.insert(d.clone()) {
                continue;
            }
            let kind = match classify(&d) {
                Some(k) => k,
                None => continue,
            };
            let project = d
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let project_path = d.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            let mtime = std::fs::metadata(&d)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0);
            let bytes = dir_size(&d);
            if bytes == 0 {
                continue;
            }
            items.push(DevItem {
                path: d.to_string_lossy().into_owned(),
                project,
                project_path,
                kind: kind.label.into(),
                regen: kind.regen.into(),
                safe: kind.safe,
                bytes,
                mtime,
            });
        }
    }
    items.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    let total = items.iter().map(|i| i.bytes).sum();
    DevScan { items, total }
}

#[derive(Serialize)]
pub struct DevRemove {
    pub freed: u64,
    pub count: usize,
}

/// Delete selected artifacts. Each path is re-validated: must be under HOME and
/// still classify as a known regenerable artifact — never a source folder.
pub fn remove(paths: &[String]) -> DevRemove {
    let mut freed = 0u64;
    let mut count = 0usize;
    for p in paths {
        let path = PathBuf::from(p);
        if !under_home(&path) || classify(&path).is_none() || !exists(&path) {
            continue;
        }
        let before = dir_size(&path);
        let _ = std::fs::remove_dir_all(&path);
        if !exists(&path) {
            freed += before;
            count += 1;
        }
    }
    DevRemove { freed, count }
}
