# War Thunder Replay Analyzer — Project Rules

## Stack & Environment (Windows)
- **Backend / Parser:** Go 1.26 (`backend/`), pure Go (avoid CGO on Windows so `go build` works with zero C compiler).
- **Frontend:** React + TypeScript + Vite + HTML5 Canvas2D (`frontend/`).
- **Windows PowerShell note:** Always invoke `npm.cmd` instead of `npm` (PowerShell execution policy blocks `npm.ps1`).
- **Local runtime:** App runs locally (`localhost:8090` for Go API, Vite dev server during development). Store runtime data under `data/` (gitignored).

## Non-Negotiable Domain Rules
1. **World Meters Only:** Store, index, and aggregate ALL player trajectories, events, and multi-battle overlays strictly in Dagor world meters `(X, Z)` keyed by `level_id` (e.g. `avg_poland`). NEVER store tracks in normalized `[0, 1]` minimap coordinates because mission variants crop maps differently.
2. **Axes & Yaw Convention:**
   - `+X` = East (right), `+Z` = North (up in world, inverted on screen `v = (map_max[1] - Z) / (map_max[1] - map_min[1])`), `+Y` = altitude.
   - Angles (`hull_yaw`, `look_yaw`) are in radians with `0 = North (+Z)`, clockwise positive (`+π/2 = East (+X)`). Screen unit vector: `(sin(yaw), -cos(yaw))`.
3. **Multi-Part Server Replay Chunks (`0000.wrpl`..`00NN.wrpl`):**
   - NEVER raw byte-concatenate `.wrpl` chunks. Every chunk has its own `E5 AC 00 10` header, `m_set` BLK, and independent `zlib` stream.
   - Validate matching `SessionID` and contiguous `ReplayPartNumber` across chunks.
4. **Honest Telemetry Quality:** Always populate `telemetry_quality` (`has_positions`, `has_look_angles`, `has_events`, `is_server_replay`, `missing_chunks`, `parser_notes`). Never fabricate missing enemy tracks on client replays or fake look vectors when unavailable.
5. **Canvas Performance:** Keep map pan/zoom/playback in a dedicated `requestAnimationFrame` Canvas2D renderer outside React state loops so multi-battle overlays (10+ battles × 32 players) stay at 60 FPS without freezes.

## Verification Commands
- Backend tests: `cd backend; go test ./...`
- Frontend typecheck & build: `cd frontend; npm.cmd run build`

## Progressive Reference
For binary `.wrpl` header offsets, CDN download rules, and map projection formulas, read `.agents/skills/wt-replay-contract/SKILL.md`.
