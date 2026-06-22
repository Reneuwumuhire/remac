// JSON-backed settings store (menu-bar display prefs + auto-free).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub menubar_ram: bool,
    pub menubar_disk: bool,
    pub auto_free_ram: bool,
    #[serde(rename = "ramThresholdGB")]
    pub ram_threshold_gb: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            menubar_ram: true,
            menubar_disk: true,
            auto_free_ram: false,
            ram_threshold_gb: 2.0,
        }
    }
}

/// Partial patch coming from the renderer (any subset of keys).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub menubar_ram: Option<bool>,
    pub menubar_disk: Option<bool>,
    pub auto_free_ram: Option<bool>,
    #[serde(rename = "ramThresholdGB")]
    pub ram_threshold_gb: Option<f64>,
}

pub fn load(file: &PathBuf) -> Settings {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str::<Settings>(&s).ok())
        .unwrap_or_default()
}

pub fn save(file: &PathBuf, s: &Settings) {
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string(s) {
        let _ = std::fs::write(file, json);
    }
}

pub fn apply_patch(s: &mut Settings, patch: SettingsPatch) {
    if let Some(v) = patch.menubar_ram {
        s.menubar_ram = v;
    }
    if let Some(v) = patch.menubar_disk {
        s.menubar_disk = v;
    }
    if let Some(v) = patch.auto_free_ram {
        s.auto_free_ram = v;
    }
    if let Some(v) = patch.ram_threshold_gb {
        s.ram_threshold_gb = v;
    }
}
