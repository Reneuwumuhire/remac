// Background services manager — launch agents, Homebrew services, heavy procs.

use crate::util::{sh, uid};
use serde::{Deserialize, Serialize};
use std::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rss: Option<u64>,
    pub running: bool,
    pub stoppable: bool,
}

fn launch_agents() -> Vec<Service> {
    let out = sh("launchctl", &["list"]);
    let mut items = Vec::new();
    for line in out.lines().skip(1) {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 3 {
            continue;
        }
        let pid = parts[0].trim();
        let label = parts[2].trim();
        if label.is_empty() || label == "-" {
            continue;
        }
        if label.starts_with("com.apple.") || label.starts_with("application.") {
            continue;
        }
        items.push(Service {
            id: format!("agent:{}", label),
            kind: "Launch agent".into(),
            name: label.into(),
            pid: if pid == "-" { None } else { Some(pid.into()) },
            full_name: None,
            rss: None,
            running: pid != "-" && pid != "0",
            stoppable: true,
        });
    }
    items
}

fn brew_services() -> Vec<Service> {
    let out = sh("brew", &["services", "list"]);
    let mut items = Vec::new();
    for line in out.lines().skip(1) {
        let mut it = line.trim().split_whitespace();
        let name = match it.next() {
            Some(n) => n,
            None => continue,
        };
        let status = it.next().unwrap_or("");
        if status == "none" || status.is_empty() {
            continue;
        }
        items.push(Service {
            id: format!("brew:{}", name),
            kind: "Homebrew service".into(),
            name: name.into(),
            pid: None,
            full_name: None,
            rss: None,
            running: status == "started" || status == "scheduled",
            stoppable: true,
        });
    }
    items
}

fn heavy_processes() -> Vec<Service> {
    let out = sh("ps", &["-axo", "pid=,rss=,comm="]);
    let mut procs = Vec::new();
    for line in out.lines() {
        let trimmed = line.trim_start();
        let (pid, rest) = match trimmed.split_once(char::is_whitespace) {
            Some((p, r)) => (p, r.trim_start()),
            None => continue,
        };
        let (rss, comm) = match rest.split_once(char::is_whitespace) {
            Some((r, c)) => (r, c.trim()),
            None => continue,
        };
        let rss_kb: u64 = match rss.parse() {
            Ok(v) => v,
            Err(_) => continue,
        };
        if rss_kb < 150 * 1024 {
            continue;
        }
        if comm.to_lowercase().contains("remac") {
            continue;
        }
        let base = comm.rsplit('/').next().unwrap_or(comm);
        procs.push(Service {
            id: format!("proc:{}", pid),
            kind: "Process".into(),
            name: base.into(),
            pid: Some(pid.into()),
            full_name: Some(comm.into()),
            rss: Some(rss_kb * 1024),
            running: true,
            stoppable: true,
        });
    }
    procs.sort_by(|a, b| b.rss.unwrap_or(0).cmp(&a.rss.unwrap_or(0)));
    procs.truncate(20);
    procs
}

#[derive(Serialize)]
pub struct ServicesList {
    pub agents: Vec<Service>,
    pub brew: Vec<Service>,
    pub procs: Vec<Service>,
}

pub fn list() -> ServicesList {
    ServicesList {
        agents: launch_agents(),
        brew: brew_services(),
        procs: heavy_processes(),
    }
}

#[derive(Deserialize)]
pub struct ServiceRef {
    pub id: String,
}

#[derive(Serialize)]
pub struct StopResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

pub fn stop(item: &ServiceRef) -> StopResult {
    let id = &item.id;
    if let Some(name) = id.strip_prefix("brew:") {
        let _ = Command::new("brew").args(["services", "stop", name]).output();
        return StopResult { ok: true, error: None };
    }
    if let Some(label) = id.strip_prefix("agent:") {
        if label.starts_with("com.apple.") {
            return StopResult { ok: false, error: Some("System service is protected.".into()) };
        }
        let target = format!("gui/{}/{}", uid(), label);
        let _ = Command::new("launchctl").args(["bootout", &target]).output();
        return StopResult { ok: true, error: None };
    }
    if let Some(pid) = id.strip_prefix("proc:") {
        if let Ok(p) = pid.parse::<i32>() {
            // SAFETY: SIGTERM to a discovered pid.
            unsafe { libc_kill(p, 15) };
            return StopResult { ok: true, error: None };
        }
    }
    StopResult { ok: false, error: Some("Unknown service type".into()) }
}
