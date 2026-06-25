// ReMac (Tauri) — menubar widget. Backend commands mirror the former
// Electron IPC handlers 1:1 so the existing renderer works unchanged (via a
// thin window.sweeper shim). A single 5s sampler drives both the tray title and
// the widget, so the two can never disagree.

mod access;
mod apps;
mod cleaner;
mod devscan;
mod diskmap;
mod junk;
mod memory;
mod network;
mod services;
mod settings;
mod util;

use cleaner::DiskInfo;
use memory::MemStats;
use serde::Serialize;
use settings::{Settings, SettingsPatch};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_notification::NotificationExt;

pub struct AppState {
    helper: PathBuf,
    settings_file: PathBuf,
    settings: Mutex<Settings>,
    last_mem: Mutex<Option<MemStats>>,
    last_disk: Mutex<Option<DiskInfo>>,
    last_auto_free: Mutex<u64>,
    tray_rect: Mutex<Option<(f64, f64, f64, f64)>>, // x, y, w, h (physical)
    // Set while a Finder-driven uninstall is in flight. macOS pops an auth/confirm
    // dialog that steals focus; without this guard the focus-loss handler would
    // hide our window mid-operation and the app would look like it had quit.
    suppress_hide: AtomicBool,
    // Disk-map sizing: cached folder sizes + a persistent worker pool (LIFO job
    // stack, condvar, in-flight guard) so each folder is sized at most once and
    // results are reused — no recalculation when navigating back.
    dir_cache: diskmap::DirCache,
    size_jobs: diskmap::SizeQueue,
    size_cv: diskmap::SizeCv,
    in_flight: diskmap::InFlight,
}

#[derive(Serialize, Clone)]
struct Tick {
    mem: Option<MemStats>,
    disk: Option<DiskInfo>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn ram_gb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / 1024f64.powi(3))
}
fn disk_gb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / 1e9)
}

fn apply_tray_title(app: &AppHandle) {
    let state = app.state::<AppState>();
    let cfg = state.settings.lock().unwrap().clone();
    let mem = state.last_mem.lock().unwrap().clone();
    let disk = state.last_disk.lock().unwrap().clone();
    let mut parts: Vec<String> = Vec::new();
    let mut tip: Vec<String> = Vec::new();
    if cfg.menubar_ram {
        if let Some(m) = &mem {
            parts.push(format!("{} RAM", ram_gb(m.available)));
            tip.push(format!("RAM available: {} GB", ram_gb(m.available)));
        }
    }
    if cfg.menubar_disk {
        if let Some(d) = &disk {
            parts.push(format!("{} Free Storage", disk_gb(d.avail)));
            tip.push(format!("Free storage: {} GB", disk_gb(d.avail)));
        }
    }
    if let Some(tray) = app.tray_by_id("main") {
        if parts.is_empty() {
            let _ = tray.set_title(Some("🧹".to_string()));
            let _ = tray.set_tooltip(Some("ReMac — reclaim disk & RAM"));
        } else {
            let _ = tray.set_title(Some(format!(" {}", parts.join(" | "))));
            let _ = tray.set_tooltip(Some(format!("ReMac — {}", tip.join("  ·  "))));
        }
    }
}

fn sample(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mem = memory::stats(&state.helper);
    let disk = cleaner::disk_info(&state.helper);
    *state.last_mem.lock().unwrap() = Some(mem.clone());
    *state.last_disk.lock().unwrap() = Some(disk.clone());
    apply_tray_title(app);
    let _ = app.emit("stats-tick", Tick { mem: Some(mem), disk: Some(disk) });
    maybe_auto_free(app);
}

fn maybe_auto_free(app: &AppHandle) {
    let state = app.state::<AppState>();
    let cfg = state.settings.lock().unwrap().clone();
    if !cfg.auto_free_ram {
        return;
    }
    let avail = match state.last_mem.lock().unwrap().clone() {
        Some(m) => m.available,
        None => return,
    };
    let threshold = (cfg.ram_threshold_gb * 1024f64.powi(3)) as u64;
    if threshold == 0 || avail >= threshold {
        return;
    }
    let now = now_ms();
    {
        let mut last = state.last_auto_free.lock().unwrap();
        if now.saturating_sub(*last) < 60_000 {
            return;
        }
        *last = now;
    }
    let r = memory::free(&state.helper);
    *state.last_mem.lock().unwrap() = Some(r.stats.clone());
    apply_tray_title(app);
    let _ = app.emit("stats-tick", Tick { mem: Some(r.stats.clone()), disk: state.last_disk.lock().unwrap().clone() });
    let freed_gb = format!("{:.1}", r.freed as f64 / 1024f64.powi(3));
    let body = if r.freed > 0 {
        format!("Freed {} GB automatically.", freed_gb)
    } else {
        "Ran a memory cleanup.".to_string()
    };
    let _ = app
        .notification()
        .builder()
        .title("ReMac — low RAM")
        .body(body)
        .show();
}

fn position_window(app: &AppHandle) {
    let win = match app.get_webview_window("main") {
        Some(w) => w,
        None => return,
    };
    let scale = win.scale_factor().unwrap_or(1.0);
    let win_size = win.outer_size().unwrap_or(tauri::PhysicalSize { width: 440, height: 640 });
    let rect = app.state::<AppState>().tray_rect.lock().unwrap().clone();
    let (x, y) = if let Some((tx, ty, tw, th)) = rect {
        let cx = tx + tw / 2.0 - win_size.width as f64 / 2.0;
        (cx, ty + th + 4.0)
    } else {
        // Fallback: top-right under the menu bar.
        let mon = win.current_monitor().ok().flatten();
        if let Some(m) = mon {
            let mp = m.position();
            let ms = m.size();
            let x = mp.x as f64 + ms.width as f64 - win_size.width as f64 - 12.0;
            let y = mp.y as f64 + (24.0 * scale);
            (x, y)
        } else {
            (200.0, 40.0)
        }
    };
    // Clamp to the monitor work area horizontally.
    let _ = win.set_position(tauri::PhysicalPosition { x: x.max(8.0), y });
}

fn show_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        position_window(app);
        let _ = win.show();
        let _ = win.set_focus();
        let _ = app.emit("window-shown", ());
        sample(app);
        repaint_nudge(app);
    }
}

// Transparent macOS windows can open without compositing their webview content
// (a known WKWebView bug) — the window looks blank until something forces a
// repaint. A tiny off-thread resize-and-restore reliably triggers the first
// paint. Runs once.
fn repaint_nudge(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            if let Ok(sz) = win.outer_size() {
                let _ = win.set_size(tauri::PhysicalSize::new(sz.width + 1, sz.height + 1));
                std::thread::sleep(std::time::Duration::from_millis(16));
                let _ = win.set_size(sz);
            }
        });
    }
}

fn toggle_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        if visible {
            let _ = win.hide();
        } else {
            show_window(app);
        }
    }
}

// ---------------- Commands ----------------

#[derive(Serialize)]
struct ScanResult {
    targets: Vec<cleaner::TargetReport>,
    disk: DiskInfo,
}

#[tauri::command]
fn scan(state: State<AppState>) -> ScanResult {
    let mut targets = cleaner::scan();
    targets.extend(junk::scan());
    let disk = cleaner::disk_info(&state.helper);
    ScanResult { targets, disk }
}

#[derive(Serialize)]
struct CleanResponse {
    freed: u64,
    detail: Vec<cleaner::CleanDetail>,
    disk: DiskInfo,
}

#[tauri::command]
fn clean(ids: Vec<String>, state: State<AppState>) -> CleanResponse {
    let cache_ids: Vec<String> = ids.iter().filter(|id| !junk::owns_id(id)).cloned().collect();
    let junk_ids: Vec<String> = ids.iter().filter(|id| junk::owns_id(id)).cloned().collect();
    let a = cleaner::clean(&cache_ids);
    let b = junk::clean(&junk_ids);
    let disk = cleaner::disk_info(&state.helper);
    CleanResponse { freed: a.freed + b.freed, detail: a.detail, disk }
}

#[tauri::command]
fn disk(state: State<AppState>) -> DiskInfo {
    if let Some(d) = state.last_disk.lock().unwrap().clone() {
        return d;
    }
    cleaner::disk_info(&state.helper)
}

#[tauri::command]
fn dev_scan() -> devscan::DevScan {
    devscan::scan()
}

#[tauri::command]
fn dev_delete(paths: Vec<String>) -> devscan::DevRemove {
    devscan::remove(&paths)
}

#[tauri::command]
fn disk_list(path: String, state: State<AppState>) -> diskmap::ListResult {
    diskmap::disk_list(&path, &state.helper, &state.dir_cache, &state.size_jobs, &state.size_cv, &state.in_flight)
}

#[tauri::command]
fn trash_items(paths: Vec<String>, state: State<AppState>) -> diskmap::TrashResult {
    diskmap::trash_items(&paths, &state.dir_cache)
}

#[tauri::command]
fn app_icon(path: String) -> String {
    diskmap::app_icon(&path)
}

// Listing apps recursively sizes every bundle (a heavy fs walk), so run it off
// the main thread to keep the popover responsive.
#[tauri::command]
async fn apps_list() -> apps::AppsList {
    tauri::async_runtime::spawn_blocking(apps::list)
        .await
        .unwrap_or_else(|_| apps::AppsList { apps: Vec::new(), duplicates: Vec::new() })
}

#[tauri::command]
async fn apps_leftovers(app: apps::AppRef) -> apps::Leftovers {
    tauri::async_runtime::spawn_blocking(move || apps::leftovers(&app))
        .await
        .unwrap_or_else(|_| apps::Leftovers { items: Vec::new(), total: 0 })
}

// Uninstall shells out to Finder via osascript, which blocks until the trash
// operation (and any auth prompt) completes. Run it on the blocking pool so the
// UI thread stays live, and hold `suppress_hide` so Finder's prompt stealing
// focus doesn't make our window disappear mid-uninstall.
#[tauri::command]
async fn apps_uninstall(
    handle: AppHandle,
    app: apps::AppRef,
    leftover_paths: Vec<String>,
) -> apps::UninstallResult {
    handle.state::<AppState>().suppress_hide.store(true, Ordering::SeqCst);
    let result = tauri::async_runtime::spawn_blocking(move || apps::uninstall(&app, &leftover_paths))
        .await
        .unwrap_or_else(|e| apps::UninstallResult {
            ok: false,
            trashed: None,
            error: Some(format!("Uninstall task failed: {e}")),
        });
    handle.state::<AppState>().suppress_hide.store(false, Ordering::SeqCst);
    result
}

// Network usage shells out to `nettop` (a ~1s sample); run it off-thread.
#[tauri::command]
async fn net_usage() -> network::NetUsage {
    tauri::async_runtime::spawn_blocking(network::usage)
        .await
        .unwrap_or_else(|_| network::NetUsage { apps: Vec::new(), total_rx: 0, total_tx: 0 })
}

// Each speed-test phase runs ~10s, so it must not block the UI thread.
#[tauri::command]
async fn net_speedtest(phase: String) -> network::SpeedResult {
    tauri::async_runtime::spawn_blocking(move || network::speedtest(&phase))
        .await
        .unwrap_or_else(|_| network::SpeedResult {
            ok: false,
            down_mbps: 0.0,
            up_mbps: 0.0,
            rtt_ms: 0.0,
            error: Some("Speed test task failed".into()),
        })
}

#[tauri::command]
fn services_list() -> services::ServicesList {
    services::list()
}

#[tauri::command]
fn services_stop(item: services::ServiceRef) -> services::StopResult {
    services::stop(&item)
}

#[tauri::command]
fn access_check() -> bool {
    access::has_full_disk_access()
}

#[tauri::command]
fn access_open() {
    access::open_settings();
}

#[tauri::command]
fn memory_stats(state: State<AppState>) -> MemStats {
    if let Some(m) = state.last_mem.lock().unwrap().clone() {
        return m;
    }
    memory::stats(&state.helper)
}

#[tauri::command]
fn memory_consumers() -> Vec<memory::Consumer> {
    memory::top_consumers(6)
}

#[tauri::command]
fn memory_free(app: AppHandle, state: State<AppState>) -> memory::FreeResult {
    let r = memory::free(&state.helper);
    *state.last_mem.lock().unwrap() = Some(r.stats.clone());
    apply_tray_title(&app);
    r
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConsumerRef {
    name: String,
    #[serde(default)]
    pids: Vec<i32>,
    #[serde(default)]
    system: bool,
}

#[tauri::command]
fn memory_quit(group: ConsumerRef) -> memory::QuitResult {
    memory::quit(&group.name, &group.pids, group.system)
}

#[tauri::command]
fn settings_get(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn settings_set(app: AppHandle, patch: SettingsPatch, state: State<AppState>) -> Settings {
    let next = {
        let mut s = state.settings.lock().unwrap();
        settings::apply_patch(&mut s, patch);
        settings::save(&state.settings_file, &s);
        s.clone()
    };
    apply_tray_title(&app);
    next
}

#[tauri::command]
fn login_get(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn login_set(app: AppHandle, on: bool) -> bool {
    let mgr = app.autolaunch();
    if on {
        let _ = mgr.enable();
    } else {
        let _ = mgr.disable();
    }
    mgr.is_enabled().unwrap_or(false)
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

// Full Disk Access is granted to the app's signing identity but only takes
// effect for a freshly-launched process — a running app keeps its old TCC
// decision until relaunch. So after the user grants access we restart here to
// pick it up (which clears the banner).
#[tauri::command]
fn relaunch_app(app: AppHandle) {
    app.restart();
}

#[tauri::command]
fn open_external(url: String) {
    let _ = std::process::Command::new("open").arg(url).spawn();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            scan, clean, disk, dev_scan, dev_delete, apps_list, apps_leftovers,
            apps_uninstall, net_usage, net_speedtest, services_list, services_stop,
            access_check, access_open,
            memory_stats, memory_consumers, memory_free, memory_quit, settings_get,
            settings_set, login_get, login_set, hide_window, quit_app, relaunch_app,
            open_external, disk_list, trash_items, app_icon
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // Resolve the macmem helper for dev + packaged layouts.
            let resource_dir = app.path().resource_dir().ok();
            let helper = memory::helper_path(resource_dir);

            // Settings file in app data dir.
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| util::home().join(".mac-sweeper"));
            let settings_file = data_dir.join("settings.json");
            let loaded = settings::load(&settings_file);

            app.manage(AppState {
                helper,
                settings_file,
                settings: Mutex::new(loaded),
                last_mem: Mutex::new(None),
                last_disk: Mutex::new(None),
                last_auto_free: Mutex::new(0),
                tray_rect: Mutex::new(None),
                suppress_hide: AtomicBool::new(false),
                dir_cache: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
                size_jobs: std::sync::Arc::new(Mutex::new(Vec::new())),
                size_cv: std::sync::Arc::new(std::sync::Condvar::new()),
                in_flight: std::sync::Arc::new(Mutex::new(std::collections::HashSet::new())),
            });

            // Persistent background pool that sizes folders for the disk map.
            {
                let st = app.state::<AppState>();
                diskmap::start_workers(
                    app.handle().clone(),
                    st.size_jobs.clone(),
                    st.size_cv.clone(),
                    st.in_flight.clone(),
                    st.dir_cache.clone(),
                );
            }

            // Menubar-only: hide from the Dock.
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Start at login by default (idempotent; mirrors the old behavior).
            let mgr = app.autolaunch();
            if !mgr.is_enabled().unwrap_or(false) {
                let _ = mgr.enable();
            }

            // Tray with the template broom icon.
            let icon = tauri::image::Image::from_path(
                app.path()
                    .resolve("icons/trayTemplate.png", tauri::path::BaseDirectory::Resource)
                    .unwrap_or_else(|_| PathBuf::from("icons/trayTemplate.png")),
            )
            .ok();
            // Right-click menu with Open and Quit (standard menubar pattern).
            let open_item = MenuItemBuilder::with_id("open", "Open ReMac").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit ReMac").build(app)?;
            let tray_menu = MenuBuilder::new(app).items(&[&open_item, &quit_item]).build()?;

            let mut builder = TrayIconBuilder::with_id("main").icon_as_template(true);
            if let Some(img) = icon {
                builder = builder.icon(img);
            }
            builder
                .tooltip("ReMac — reclaim disk & RAM")
                .menu(&tray_menu)
                // Left-click toggles the popover; the menu opens on right-click.
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    let app = tray.app_handle();
                    if let TrayIconEvent::Click { button, button_state, rect, .. } = event {
                        // Remember the icon rect for popover positioning.
                        let scale = app
                            .get_webview_window("main")
                            .and_then(|w| w.scale_factor().ok())
                            .unwrap_or(1.0);
                        let pos = rect.position.to_physical::<f64>(scale);
                        let size = rect.size.to_physical::<f64>(scale);
                        *app.state::<AppState>().tray_rect.lock().unwrap() =
                            Some((pos.x, pos.y, size.width, size.height));
                        if button == MouseButton::Left && button_state == MouseButtonState::Up {
                            toggle_window(app);
                        }
                    }
                })
                .build(app)?;

            // Hide the widget when it loses focus (popover behavior).
            // MACSWEEPER_NOHIDE keeps it open (used only for visual QA).
            let nohide = std::env::var("MACSWEEPER_NOHIDE").is_ok();
            if let Some(win) = app.get_webview_window("main") {
                let h = handle.clone();
                win.on_window_event(move |ev| {
                    if nohide {
                        return;
                    }
                    if let tauri::WindowEvent::Focused(false) = ev {
                        // Don't hide while an uninstall's Finder prompt has focus.
                        if h.state::<AppState>().suppress_hide.load(Ordering::SeqCst) {
                            return;
                        }
                        if let Some(w) = h.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                });
            }

            // First sample, then auto-show once after a short delay.
            let h2 = handle.clone();
            std::thread::spawn(move || {
                sample(&h2);
                std::thread::sleep(std::time::Duration::from_millis(450));
                show_window(&h2);
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    sample(&h2);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running ReMac")
        .run(|_app, event| {
            if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
                // Keep running in the menubar when the WINDOW closes (code = None),
                // but allow an explicit Quit (app.exit(0) sets code = Some(_)).
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}
