# ReMac

**ReMac** ("Rene + Mac") is a lightweight **menubar widget** for macOS — a mini
CleanMyMac that reclaims both **disk** and **RAM** in one app, with a glassy,
translucent, rounded "Liquid Glass" UI. It starts automatically at login (toggle
on the Memory tab) and shows a **live readout right in the menu bar**
(e.g. `5.0 RAM | 30.8 Free Storage` — toggle each under *Show in menu bar* on the
Memory tab). Free-storage matches Finder/System Settings (counts purgeable
space), and the menu-bar and in-app numbers always agree (one shared sample).
Click the menubar readout and work across six tabs:

> Formerly "Mac Sweeper" — renamed to **ReMac** to avoid confusion with
> unrelated apps of that name.

- **Memory** *(first tab)* — live RAM dashboard (CleanMyMac-style): a segmented
  pressure donut (app / wired / compressed / free), Pressure & Swap cards, the
  apps eating the most RAM with **Quit** buttons, a **Free Up RAM** button, and a
  **Start at login** toggle. Freeing RAM uses a tiny native helper and needs
  **no password**. Turn on **Auto-free when RAM below _N_ GB** and the app
  cleans memory automatically whenever available RAM drops under your threshold
  (checked every 5s, at most once a minute, with a notification).
- **Files** — a **disk map (Space Lens)** that shows where your space actually
  lives. Start at **Macintosh HD** (Home / Applications / a *System & other*
  bucket so the rows always sum to the occupied storage — no mystery space),
  then **drill into any folder** via the bubble chart or the list, see each
  item's size, and **move what you don't want to the Trash** (recoverable).
  Folders show a bubble proportional to their size; apps show their **real
  icon**. Breadcrumbs navigate back up.
- **Clean** — a junk scan grouped into **Caches & temp** (dev-tool caches, app
  caches, browser caches, Trash incl. external drives) and **System junk**
  (installer leftovers in Downloads, `.DS_Store` files, saved app state, crash
  & diagnostic reports, Xcode junk, Mail downloads, iOS backups, and broken
  login items). Safe items are pre-selected; riskier ones are tagged *review*.
- **Dev** — scan your project folders for **regenerable build & dependency
  caches** and bulk-delete them to reclaim space: `node_modules`, Rust
  `target/`, `.next`/`.nuxt`/`.turbo`/`.angular`/`.svelte-kit` caches, Flutter
  `.dart_tool`, `dist`/`out` build output, Python virtualenvs, CocoaPods, Go/PHP
  `vendor`, and more. Each row shows how to rebuild it (`npm install`,
  `cargo build`, …). Detection is **context-aware** — `target` is only flagged
  next to a `Cargo.toml`, a source folder named `build` is never touched — and
  the clearly-safe items are pre-selected (riskier ones tagged *review*).
- **Apps** — list installed apps **with their real icons**, flag duplicates, and
  **uninstall** an app *with its leftover files* (caches, preferences,
  containers, logs…) moved to the Trash — macOS prompts for your password when
  needed.
- **Services** — see Homebrew services, launch agents, and memory-heavy
  background processes, and **stop** the ones you choose.

### Emptying the Trash
**Empty Trash** runs through Finder, so it also clears items a plain delete
leaves behind — locked files and root-owned files inside deleted apps. macOS
asks for your password only when an item genuinely needs admin rights to remove
(exactly like emptying the Trash in Finder).

### Full Disk Access
Removing some app leftovers (and measuring Trash size) needs Full Disk Access.
If the app lacks it, a banner appears — click **Grant access**, add
**ReMac** in System Settings → Privacy & Security → Full Disk Access, then
reopen the app. (macOS doesn't let an app grant itself this.)

## What it cleans (safely)

It only ever empties the **contents** of known cache/temp directories. It never
touches apps, documents, project source, or your projects' `node_modules`.

- npm / Yarn / pnpm / Bun package caches
- Homebrew downloaded bottles
- pip, TypeScript, node-gyp, Next.js SWC caches
- Electron & electron-builder binary caches
- Playwright downloaded browsers
- Xcode DerivedData
- `~/Library/Logs`
- Trash
- *(optional, off by default)* Chrome / Arc / Safari web caches

### Safety model
Every path is validated against an allow-list of roots (`cleaner.js` →
`isSafePath`). Anything resolving to `/`, your home folder, `~/Library`, or
`~/Library/Caches` itself is **blocked**. Deletions go through a single guarded
function, so a target can never escape its sandbox.

## Stack
- **Tauri 2 + Rust** backend (menubar-only via `LSUIElement` + Accessory
  activation policy, no Dock icon). All the cleanup/RAM/app/service logic lives
  in `src-tauri/src/*.rs`; the system WKWebView hosts the UI. The app bundle is
  ~3.6 MB (vs ~200 MB for the old Electron build).
- Vanilla HTML/CSS/JS renderer (native macOS vibrancy, purple theme,
  light/dark aware), unchanged from before — a thin `renderer/sweeper-shim.js`
  re-creates the old `window.sweeper` API on top of Tauri's `invoke`/event
  bridge, so the renderer runs as-is.
- A tiny native helper (`native/macmem.m` → `src-tauri/macmem`) reads memory
  from the Mach kernel and frees RAM without a password; bundled as a resource.
- `tauri build` → ad-hoc-signed `.dmg` for Apple Silicon.

> Migrated from Electron. The original Electron entry points (`main.js`,
> `preload.js`) and the JS backend modules (`cleaner.js`, `memory.js`, …) remain
> in the repo as the reference the Rust port was written from; they are no longer
> used to build or run the app.

## Install
The built installer is at
`src-tauri/target/release/bundle/dmg/ReMac_1.0.0_aarch64.dmg`.
Open it and drag **ReMac** to Applications.

> First launch: it's signed locally (not notarized), so macOS may warn.
> Right-click the app → **Open** → **Open**, or run:
> `xattr -dr com.apple.quarantine "/Applications/ReMac.app"`

## Develop
Requires the Rust toolchain (`rustup`) and Xcode command-line tools.
```bash
npm install
npm run build:native   # compile the macmem helper (once / when it changes)
npm run dev            # run the widget with hot-reload (tauri dev)
npm run build          # rebuild the .app + .dmg (tauri build)
```
Set `MACSWEEPER_NOHIDE=1` when running the binary to stop the popover hiding on
blur (handy for screenshots/QA). The window is transparent with macOS
`hudWindow` vibrancy + 20px rounded corners; a one-time off-thread resize nudge
after first show defeats the transparent-WKWebView blank-paint bug.

## Headless cleanup (for Claude agents / terminal)
When the disk is full and you need space back without the GUI:
```bash
./clean.sh            # dev & system caches
./clean.sh --browser  # also clear browser web caches
```
Same safe targets as the app; prints how much was freed.
