// Network monitor — per-process network usage (via `nettop`) and an on-demand
// internet speed test (via macOS's built-in `networkQuality`). Both shell out to
// system tools and are run off the main thread by their command wrappers.

use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NetApp {
    pub name: String,
    pub rx: u64, // bytes received
    pub tx: u64, // bytes sent
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetUsage {
    pub apps: Vec<NetApp>,
    pub total_rx: u64,
    pub total_tx: u64,
}

// Per-process bytes in/out, aggregated by process name. `nettop -P -L 1 -x`
// prints one CSV snapshot of cumulative counters per process; rows look like
// `Browser Helper.1111,16946348,1788991,` (the pid is the segment after the
// final dot) and the header row has an empty first column.
pub fn usage() -> NetUsage {
    use std::collections::HashMap;
    let stdout = Command::new("nettop")
        .args(["-P", "-L", "1", "-x", "-J", "bytes_in,bytes_out", "-n"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();

    let mut by_name: HashMap<String, (u64, u64)> = HashMap::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split(',').collect();
        if cols.len() < 3 {
            continue;
        }
        let label = cols[0];
        if label.is_empty() {
            continue; // header row
        }
        // Strip the trailing ".<pid>" so instances of the same app group together.
        let name = match label.rsplit_once('.') {
            Some((n, pid)) if !pid.is_empty() && pid.chars().all(|c| c.is_ascii_digit()) => n,
            _ => label,
        };
        let rx: u64 = cols[1].trim().parse().unwrap_or(0);
        let tx: u64 = cols[2].trim().parse().unwrap_or(0);
        if rx == 0 && tx == 0 {
            continue;
        }
        if name.to_lowercase().contains("remac") {
            continue; // don't report ourselves
        }
        let e = by_name.entry(name.to_string()).or_insert((0, 0));
        e.0 += rx;
        e.1 += tx;
    }

    let mut apps: Vec<NetApp> = by_name
        .into_iter()
        .map(|(name, (rx, tx))| NetApp { name, rx, tx })
        .collect();
    apps.sort_by(|a, b| (b.rx + b.tx).cmp(&(a.rx + a.tx)));
    let total_rx = apps.iter().map(|a| a.rx).sum();
    let total_tx = apps.iter().map(|a| a.tx).sum();
    apps.truncate(30);
    NetUsage { apps, total_rx, total_tx }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedResult {
    pub ok: bool,
    pub down_mbps: f64,
    pub up_mbps: f64,
    pub rtt_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// Pull a single numeric JSON value by key (the output has only flat numbers for
// the fields we want, so a tiny extractor avoids adding a JSON dependency).
fn json_num(text: &str, key: &str) -> f64 {
    let pat = format!("\"{}\"", key);
    let Some(i) = text.find(&pat) else { return 0.0 };
    let rest = &text[i + pat.len()..];
    let Some(colon) = rest.find(':') else { return 0.0 };
    let after = rest[colon + 1..].trim_start();
    let end = after
        .find(|c: char| c != '-' && c != '.' && !c.is_ascii_digit())
        .unwrap_or(after.len());
    after[..end].parse().unwrap_or(0.0)
}

// Run one phase of the speed test. `phase` is "download" (adds -u, skips upload),
// "upload" (adds -d, skips download), or anything else for the full parallel run.
// networkQuality only emits its JSON at the end of a run, so we measure each
// direction separately to drive the sequential download-then-upload UI.
pub fn speedtest(phase: &str) -> SpeedResult {
    let fail = |msg: String, rtt: f64| SpeedResult {
        ok: false,
        down_mbps: 0.0,
        up_mbps: 0.0,
        rtt_ms: rtt,
        error: Some(msg),
    };
    let mut cmd = Command::new("networkQuality");
    cmd.arg("-c");
    match phase {
        "download" => { cmd.arg("-u"); } // do not run the upload test
        "upload" => { cmd.arg("-d"); }   // do not run the download test
        _ => {}
    }
    let out = match cmd.output() {
        Ok(o) => o,
        Err(e) => return fail(format!("Speed test unavailable: {e}"), 0.0),
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let dl = json_num(&text, "dl_throughput"); // bits/sec
    let ul = json_num(&text, "ul_throughput");
    let rtt = json_num(&text, "base_rtt"); // ms
    let measured = match phase {
        "download" => dl > 0.0,
        "upload" => ul > 0.0,
        _ => dl > 0.0 || ul > 0.0,
    };
    if !measured {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let msg = if err.is_empty() { "Speed test failed — check your connection.".into() } else { err };
        return fail(msg, rtt);
    }
    SpeedResult {
        ok: true,
        down_mbps: dl / 1_000_000.0,
        up_mbps: ul / 1_000_000.0,
        rtt_ms: rtt,
        error: None,
    }
}
