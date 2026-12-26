#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$ROOT/frontend"
BACKEND_DIR="$ROOT/backend"
DATA_DIR="$ROOT/data"
DIST_DIR="$FRONTEND_DIR/dist"
SERVER_BIN="$BACKEND_DIR/bin/wt-server"
EXPORTER_MANIFEST="$ROOT/tools/wt-scene-exporter/Cargo.toml"
EXPORTER_BIN="$ROOT/tools/wt-scene-exporter/target/release/wt-scene-exporter"
EXPORTER_FALLBACK_BIN="$DATA_DIR/tools/wt-scene-exporter"

DEV=0
REBUILD=0
NO_BROWSER=0
SYNC_MAPS=0
SKIP_EXPORTER=0
PORT=8090

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dev) DEV=1; shift ;;
    --rebuild) REBUILD=1; shift ;;
    --no-browser) NO_BROWSER=1; shift ;;
    --sync-maps) SYNC_MAPS=1; shift ;;
    --skip-exporter) SKIP_EXPORTER=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: ./start.sh [--dev] [--rebuild] [--no-browser] [--sync-maps] [--skip-exporter] [--port 8090]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

ensure_scene_exporter() {
  if [[ "$SKIP_EXPORTER" -eq 1 || ! -f "$EXPORTER_MANIFEST" ]]; then
    return
  fi
  if [[ "$REBUILD" -eq 0 && ( -x "$EXPORTER_BIN" || -x "$EXPORTER_FALLBACK_BIN" ) ]]; then
    return
  fi
  if ! command -v cargo >/dev/null 2>&1; then
    echo "[!] cargo not found — skipping wt-scene-exporter build (basic 3D still works)."
    echo "    Install Rust (https://rustup.rs) or place prebuilt wt-scene-exporter in data/tools/ for game 3D assets."
    return
  fi
  echo "[*] Building wt-scene-exporter (cargo will fetch wt-unpack automatically)..."
  cargo build --release --manifest-path "$EXPORTER_MANIFEST" || {
    echo "[!] Failed to build wt-scene-exporter; continuing without it."
  }
}

open_browser() {
  local url="$1"
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 &
  elif command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 &
  fi
}

wait_and_open() {
  local health="$1"
  local url="$2"
  (
    for _ in $(seq 1 40); do
      if curl -fsS "$health" >/dev/null 2>&1; then
        open_browser "$url"
        exit 0
      fi
      sleep 0.3
    done
  ) &
}

if [[ "$SYNC_MAPS" -eq 1 ]] && command -v python3 >/dev/null 2>&1; then
  python3 "$ROOT/scripts/sync_maps.py" --avg-only || true
  python3 "$ROOT/scripts/sync_heightmaps.py" --avg-only || true
fi

ensure_scene_exporter

if [[ "$DEV" -eq 1 ]]; then
  if [[ ! -d "$FRONTEND_DIR/node_modules" ]]; then
    (cd "$FRONTEND_DIR" && npm install)
  fi
  (cd "$BACKEND_DIR" && go run ./cmd/server -addr ":$PORT" -data "$DATA_DIR" -static "$DIST_DIR") &
  BACK_PID=$!
  trap 'kill "$BACK_PID" 2>/dev/null || true' EXIT INT TERM
  if [[ "$NO_BROWSER" -eq 0 ]]; then
    wait_and_open "http://127.0.0.1:$PORT/api/health" "http://localhost:5173"
  fi
  (cd "$FRONTEND_DIR" && npm run dev)
  exit 0
fi

if [[ "$REBUILD" -eq 1 || ! -f "$DIST_DIR/index.html" ]]; then
  if [[ ! -d "$FRONTEND_DIR/node_modules" ]]; then
    (cd "$FRONTEND_DIR" && npm install)
  fi
  (cd "$FRONTEND_DIR" && npm run build)
fi

if [[ "$REBUILD" -eq 1 || ! -x "$SERVER_BIN" ]]; then
  mkdir -p "$(dirname "$SERVER_BIN")"
  (cd "$BACKEND_DIR" && go build -o "$SERVER_BIN" ./cmd/server)
fi

URL="http://localhost:$PORT"
if [[ "$NO_BROWSER" -eq 0 ]]; then
  wait_and_open "http://127.0.0.1:$PORT/api/health" "$URL"
fi

echo "=== WT Tactical: $URL (Ctrl+C to stop) ==="
exec "$SERVER_BIN" -addr ":$PORT" -data "$DATA_DIR" -static "$DIST_DIR"
