// Full Disk Access detection + open the right System Settings pane.

use crate::util::home;
use std::io::ErrorKind;
use std::process::Command;

pub fn has_full_disk_access() -> bool {
    let protected = [
        home().join("Library/Application Support/com.apple.TCC"),
        home().join("Library/Safari"),
    ];
    for p in protected {
        match std::fs::read_dir(&p) {
            Ok(_) => return true, // read a protected dir => FDA granted
            Err(e) => match e.kind() {
                ErrorKind::NotFound => continue, // inconclusive, try next
                ErrorKind::PermissionDenied => return false,
                _ => continue,
            },
        }
    }
    true // nothing conclusively blocked
}

pub fn open_settings() {
    let _ = Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        .spawn();
}
