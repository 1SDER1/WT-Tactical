---
name: wt-replay-contract
description: >-
  Technical reference for War Thunder .wrpl binary headers, multi-part server
  replay CDN downloads, Dagor world-to-minimap coordinate projection, and the
  BattleRecord JSON contract used across backend and frontend.
---

# War Thunder Replay Technical Contract

## 1. Server Replay CDN & Session ID Conversion
- Official match URL: `https://warthunder.com/{en|ru}/tournament/replay/<decimal_uint64>`
- Session ID hex normalization: 64-bit unsigned integer formatted as **16-character zero-padded lowercase hex**: `fmt.Sprintf("%016x", id)`.
- CDN chunk URL:
  ```text
  https://wt-game-replays.warthunder.com/<16_char_hex>/<index:04d>.wrpl
  ```
- Fetch `0000.wrpl`, `0001.wrpl`, ... with bounded concurrency (2–3 workers max) and stop cleanly on HTTP `404`. No Gaijin login or CAPTCHA is required on this CDN.

## 2. `.wrpl` Binary Container Structure
Every chunk (`0000.wrpl`..`00NN.wrpl`) and client `.wrpl` starts with:
- Magic bytes: `E5 AC 00 10` (little-endian `0x1000ace5`)
- Static `WRPLHeader` (`0x4AC` / 1196 bytes standard):
  - `0x000` (4B): Magic (`E5 AC 00 10`)
  - `0x004` (4B): Version (`uint32` LE)
  - `0x008` (128B): `Level` (null-terminated ASCII, e.g. `levels/avg_poland.bin`)
  - `0x088` (260B): `LevelSettings` (null-terminated ASCII, mission `.blk` path)
  - `0x18C` (128B): `BattleType` (null-terminated ASCII)
  - `0x20C` (128B): `Environment` (null-terminated ASCII)
  - `0x28C` (32B): `Visibility` (null-terminated ASCII)
  - `0x2AC` (4B): `RezOffset` (`uint32` LE — offset to trailing `rez` BLK if non-zero)
  - `0x2B0` (1B): `Difficulty` (`uint8`: low bits indicate AB/RB/SB)
  - `0x2B4` (4B): `SessionType` (`uint32` LE)
  - `0x2DC` (8B): `SessionID` (`uint64` LE)
  - `0x2E8` (4B): `MSetSize` (`uint32` LE — size of `m_set` BLK following header)
  - `0x368` (4B): `StartTime` (`uint32` LE Unix timestamp)
  - `0x374` (4B): `TimeLimit` (`uint32` LE)
  - `0x3A4` (1B): `ReplayPartNumber` (`uint8` / part index for server replays)
  *(Note: verify offsets dynamically against `wrpl-inspector` when integrating Layer 2, as minor offsets can vary across WT major versions.)*
- Immediately after `WRPLHeader`: `m_set` BLK blob, followed by `zlib`-compressed `wrplu` packet stream (`78 9C` / `78 DA` / `78 01` header), and optional trailing `rez` BLK at `RezOffset`.

## 3. World-to-Minimap Coordinate Projection
Dagor world coordinates: `(X, Y, Z)` in meters (`+X` East, `+Y` Up, `+Z` North).
Given `bounds.map_min = [x_min, z_min]` (SW corner) and `bounds.map_max = [x_max, z_max]` (NE corner):
```ts
const u = (x - mapMin[0]) / (mapMax[0] - mapMin[0]);
const v = (mapMax[1] - z) / (mapMax[1] - mapMin[1]);
const px = u * width;
const py = v * height;
```

## 4. `localhost:8111` Local Game API (Map Harvester)
When War Thunder is running locally:
- `GET http://localhost:8111/map.img` -> official minimap image (PNG/JPG)
- `GET http://localhost:8111/map_info.json` -> `{ valid, map_generation, map_min, map_max, grid_steps, grid_zero, grid_size }`
- `GET http://localhost:8111/map_obj.json` -> normalized `[0,1]` capture zones (`type == "capture_zone"`) and spawn bases (`type == "respawn_base_tank"`).
