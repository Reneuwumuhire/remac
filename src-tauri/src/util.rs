// Shared helpers: shell-out, path checks, sizes — mirrors the Node modules.

use std::path::{Path, PathBuf};
use std::process::Command;

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into()))
}

pub fn exists(p: &Path) -> bool {
    p.symlink_metadata().is_ok()
}

pub fn uid() -> u32 {
    // SAFETY: getuid is always safe.
    unsafe { libc_getuid() }
}

extern "C" {
    #[link_name = "getuid"]
    fn libc_getuid() -> u32;
}

/// Run a command, returning stdout as a lossy string (empty on failure).
pub fn sh(cmd: &str, args: &[&str]) -> String {
    Command::new(cmd)
        .args(args)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

/// Combined size in bytes of many paths via a single `du -sk` call.
pub fn du_multi(paths: &[PathBuf]) -> u64 {
    let present: Vec<&str> = paths
        .iter()
        .filter(|p| exists(p))
        .filter_map(|p| p.to_str())
        .collect();
    if present.is_empty() {
        return 0;
    }
    let mut args = vec!["-sk"];
    args.extend(present);
    let out = sh("du", &args);
    let mut total: u64 = 0;
    for line in out.lines() {
        let kb: u64 = line
            .split_whitespace()
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        total += kb * 1024;
    }
    total
}

pub fn dir_size(p: &Path) -> u64 {
    du_multi(&[p.to_path_buf()])
}

/// Standard base64 encode (no deps) — used to inline app icons as data URLs.
pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}
