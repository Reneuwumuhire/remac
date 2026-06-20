#!/usr/bin/env bash
# Mac Sweeper — headless cleanup. Same safe targets as the app, for use when
# disk is full and a Claude agent (or you) needs space back fast.
# Usage: ./clean.sh [--browser]   (--browser also clears Chrome/Arc/Safari caches)
set -uo pipefail

HOME_DIR="$HOME"
before=$(df -k / | tail -1 | awk '{print $4}')

wipe() { # wipe <dir> — empties contents only, never the dir itself
  local d="$1"
  [ -d "$d" ] || return 0
  case "$d" in
    "$HOME_DIR"|"$HOME_DIR/Library"|"$HOME_DIR/Library/Caches"|"/"|"") return 0 ;;
  esac
  find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null
  echo "  cleared $d"
}

echo "Cleaning developer & system caches…"
wipe "$HOME/.npm/_cacache"
wipe "$HOME/.npm/_logs"
wipe "$HOME/Library/Caches/Homebrew"
wipe "$HOME/Library/Caches/Yarn"
wipe "$HOME/Library/Caches/pnpm"
wipe "$HOME/.bun/install/cache"
wipe "$HOME/Library/Caches/pip"
wipe "$HOME/Library/Caches/typescript"
wipe "$HOME/Library/Caches/node-gyp"
wipe "$HOME/Library/Caches/electron"
wipe "$HOME/Library/Caches/electron-builder"
wipe "$HOME/Library/Caches/ms-playwright"
wipe "$HOME/Library/Caches/ms-playwright-go"
wipe "$HOME/Library/Caches/next-swc"
wipe "$HOME/Library/Developer/Xcode/DerivedData"
wipe "$HOME/Library/Logs"
wipe "$HOME/.Trash"

if [ "${1:-}" = "--browser" ]; then
  echo "Cleaning browser caches…"
  wipe "$HOME/Library/Caches/Google"
  wipe "$HOME/Library/Caches/Arc"
  wipe "$HOME/Library/Caches/com.apple.Safari"
fi

command -v brew >/dev/null 2>&1 && brew cleanup -s >/dev/null 2>&1

after=$(df -k / | tail -1 | awk '{print $4}')
freed_mb=$(( (after - before) / 1024 ))
avail_gb=$(( after / 1024 / 1024 ))
echo "Done. Freed ~${freed_mb} MB. Now ${avail_gb} GB free."
