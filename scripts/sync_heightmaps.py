#!/usr/bin/env python3
"""
Download pre-extracted War Thunder terrain contour JSON files from WT-MAP-ANALYZE
(https://github.com/ShioUmiusi/WT-MAP-ANALYZE) and bake compact heightmap grids
into data/heightmaps/<level_id>.json for the WT Tactical 3D view.

Uses only the Python standard library (no numpy/scipy/Oodle DLL required).
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import json
import math
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "data" / "heightmaps"
INDEX_PATH = OUT_DIR / "index.json"
LEVELS_CATALOG_PATH = ROOT / "data" / "catalog" / "levels_catalog.json"

BASE_URL = "https://raw.githubusercontent.com/ShioUmiusi/WT-MAP-ANALYZE/main/dataset/contours"
INDEX_URL = f"{BASE_URL}/index.json"
USER_AGENT = "wt-tactical/1.0"


def ensure_index(force: bool = False) -> dict:
    if force or not INDEX_PATH.is_file():
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(INDEX_URL, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as resp:
            INDEX_PATH.write_bytes(resp.read())
    return json.loads(INDEX_PATH.read_text(encoding="utf-8"))


def load_levels_catalog() -> dict:
    if not LEVELS_CATALOG_PATH.is_file():
        return {}
    try:
        return json.loads(LEVELS_CATALOG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def snap_bounds(min_x: float, min_z: float, max_x: float, max_z: float) -> tuple[float, float, float, float]:
    """Snap contour bounds slightly outward to clean map multiples (e.g. 1..4095 -> 0..4096)."""
    span = max(max_x - min_x, max_z - min_z)
    step = 256.0 if span >= 1500 else 64.0
    if span >= 20000:
        step = 1024.0

    def snap_lo(v: float) -> float:
        s = math.floor(v / step) * step
        return s if (v - s) <= step * 0.25 else round(v, 1)

    def snap_hi(v: float) -> float:
        s = math.ceil(v / step) * step
        return s if (s - v) <= step * 0.25 else round(v, 1)

    return snap_lo(min_x), snap_lo(min_z), snap_hi(max_x), snap_hi(max_z)


def rasterize_contours(
    levels: list[dict],
    bounds: tuple[float, float, float, float],
    grid_size: int,
    water_polys: list[list[float]],
    fallback_bounds: tuple[float, float, float, float] | None = None,
) -> tuple[list[float], float, float, list[list[list[float]]]]:
    min_x, min_z, max_x, max_z = bounds
    span_x = max(1.0, max_x - min_x)
    span_z = max(1.0, max_z - min_z)
    cols = grid_size
    rows = grid_size
    n = cols * rows
    dx = span_x / (cols - 1)
    dz = span_z / (rows - 1)
    sample_step = max(1.0, min(dx, dz) * 0.5)

    acc = [0.0] * n
    wt = [0.0] * n
    obs_min = float("inf")
    obs_max = float("-inf")

    for lv in levels:
        elev = lv.get("elev")
        if elev is None:
            continue
        elev = float(elev)
        if not math.isfinite(elev):
            continue
        for line in lv.get("lines", []):
            cnt = len(line)
            if cnt < 4:
                continue
            for i in range(0, cnt - 2, 2):
                x0 = float(line[i])
                z0 = float(line[i + 1])
                x1 = float(line[i + 2])
                z1 = float(line[i + 3])
                # Quick reject outside bounds
                if (x0 < min_x and x1 < min_x) or (x0 > max_x and x1 > max_x):
                    continue
                if (z0 < min_z and z1 < min_z) or (z0 > max_z and z1 > max_z):
                    continue
                seg_len = math.hypot(x1 - x0, z1 - z0)
                steps = max(1, min(64, int(math.ceil(seg_len / sample_step))))
                for s in range(steps + 1):
                    t = s / steps
                    px = x0 + (x1 - x0) * t
                    pz = z0 + (z1 - z0) * t
                    if px < min_x or px > max_x or pz < min_z or pz > max_z:
                        continue
                    gx = int(round((px - min_x) / dx))
                    gz = int(round((pz - min_z) / dz))
                    if 0 <= gx < cols and 0 <= gz < rows:
                        idx = gz * cols + gx
                        acc[idx] += elev
                        wt[idx] += 1.0
                        if elev < obs_min:
                            obs_min = elev
                        if elev > obs_max:
                            obs_max = elev

    if not math.isfinite(obs_min) or not math.isfinite(obs_max):
        return [0.0] * n, 0.0, 0.0, []

    heights = [0.0] * n
    known = [False] * n
    remaining = 0
    for i in range(n):
        if wt[i] > 0.0:
            heights[i] = acc[i] / wt[i]
            known[i] = True
        else:
            remaining += 1

    # Fast dilation fill so empty cells start near nearest contour elevation
    tmp = [0.0] * n
    known_curr = known[:]
    known_next = known[:]
    guard = 0
    while remaining > 0 and guard < grid_size * 2:
        guard += 1
        changed = 0
        for r in range(rows):
            row_off = r * cols
            for c in range(cols):
                idx = row_off + c
                if known_curr[idx]:
                    tmp[idx] = heights[idx]
                    known_next[idx] = True
                    continue
                s_val = 0.0
                s_cnt = 0
                if c > 0 and known_curr[idx - 1]:
                    s_val += heights[idx - 1]
                    s_cnt += 1
                if c + 1 < cols and known_curr[idx + 1]:
                    s_val += heights[idx + 1]
                    s_cnt += 1
                if r > 0 and known_curr[idx - cols]:
                    s_val += heights[idx - cols]
                    s_cnt += 1
                if r + 1 < rows and known_curr[idx + cols]:
                    s_val += heights[idx + cols]
                    s_cnt += 1
                if s_cnt > 0:
                    tmp[idx] = s_val / s_cnt
                    known_next[idx] = True
                    changed += 1
                    remaining -= 1
                else:
                    tmp[idx] = 0.0
                    known_next[idx] = False
        heights, tmp = tmp, heights
        known_curr, known_next = known_next, known_curr
        if changed == 0:
            break

    # Harmonic Laplacian smoothing anchored tightly to contour pixels
    iterations = 40
    for _ in range(iterations):
        for r in range(rows):
            row_off = r * cols
            r_up = row_off - cols if r > 0 else row_off
            r_dn = row_off + cols if r + 1 < rows else row_off
            for c in range(cols):
                idx = row_off + c
                if known[idx]:
                    tmp[idx] = heights[idx]
                    continue
                c_l = c - 1 if c > 0 else c
                c_r = c + 1 if c + 1 < cols else c
                tmp[idx] = (
                    heights[row_off + c_l]
                    + heights[row_off + c_r]
                    + heights[r_up + c]
                    + heights[r_dn + c]
                ) * 0.25
        heights, tmp = tmp, heights

    # Filter & simplify water polygons overlapping the chosen bounds
    pad_x = span_x * 0.02
    pad_z = span_z * 0.02
    out_water: list[list[list[float]]] = []
    max_water_polys = 48
    max_total_pts = 2200
    total_pts = 0
    for poly in water_polys:
        if len(out_water) >= max_water_polys or total_pts >= max_total_pts:
            break
        if len(poly) < 6:
            continue
        pmin_x = float("inf")
        pmax_x = float("-inf")
        pmin_z = float("inf")
        pmax_z = float("-inf")
        for i in range(0, len(poly) - 1, 2):
            px = float(poly[i])
            pz = float(poly[i + 1])
            if px < pmin_x:
                pmin_x = px
            if px > pmax_x:
                pmax_x = px
            if pz < pmin_z:
                pmin_z = pz
            if pz > pmax_z:
                pmax_z = pz
        if pmax_x < min_x - pad_x or pmin_x > max_x + pad_x:
            continue
        if pmax_z < min_z - pad_z or pmin_z > max_z + pad_z:
            continue
        # Decimate huge polygons lightly while preserving shape
        raw_pairs = [
            [round(float(poly[i]), 1), round(float(poly[i + 1]), 1)]
            for i in range(0, len(poly) - 1, 2)
        ]
        if len(raw_pairs) > 90:
            stride = max(2, int(math.ceil(len(raw_pairs) / 80)))
            pts = raw_pairs[::stride]
            if pts[-1] != raw_pairs[-1]:
                pts.append(raw_pairs[-1])
        else:
            pts = raw_pairs
        if len(pts) >= 3:
            out_water.append(pts)
            total_pts += len(pts)

    _ = fallback_bounds
    return heights, obs_min, obs_max, out_water


def bake_one(entry: dict, catalog: dict, grid_size: int, force: bool) -> tuple[str, str, int]:
    level_id = str(entry.get("map", "")).strip().lower()
    filename = str(entry.get("file", "")).strip()
    if not level_id or not filename:
        return level_id or "?", "skip", 0

    dest = OUT_DIR / f"{level_id}.json"
    if not force and dest.is_file() and dest.stat().st_size > 128:
        return level_id, "cached", dest.stat().st_size

    url = f"{BASE_URL}/{filename}"
    raw_bytes: bytes | None = None
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw_bytes = resp.read()
            break
        except Exception as exc:
            last_err = exc
            time.sleep(0.6 * (attempt + 1))

    if raw_bytes is None:
        return level_id, f"error: {last_err}", 0

    try:
        doc = json.loads(raw_bytes.decode("utf-8"))
        meta = doc.get("meta") or {}
        detail = doc.get("contoursDetail") or []
        outer = doc.get("contours") or []
        water_polys = doc.get("water") or []

        use_detail = len(detail) > 0
        chosen_levels = detail if use_detail else outer
        if not chosen_levels:
            return level_id, "skip: no contours", 0

        # Resolve target bounds: prefer catalog tank bounds when detail contours overlap
        cat_entry = catalog.get(level_id) if isinstance(catalog, dict) else None
        bounds: tuple[float, float, float, float] | None = None
        if use_detail:
            xs: list[float] = []
            zs: list[float] = []
            for lv in detail:
                for line in lv.get("lines", []):
                    for i in range(0, len(line) - 1, 2):
                        xs.append(float(line[i]))
                        zs.append(float(line[i + 1]))
            if xs and zs:
                bounds = snap_bounds(min(xs), min(zs), max(xs), max(zs))
        if bounds is None and isinstance(cat_entry, dict) and isinstance(cat_entry.get("tank_bounds"), dict):
            tb = cat_entry["tank_bounds"]
            bmin = tb.get("map_min")
            bmax = tb.get("map_max")
            if isinstance(bmin, list) and isinstance(bmax, list) and len(bmin) == 2 and len(bmax) == 2:
                bounds = (float(bmin[0]), float(bmin[1]), float(bmax[0]), float(bmax[1]))
        if bounds is None:
            mb = meta.get("bounds") or entry.get("bounds") or {}
            bounds = (
                float(mb.get("minX", 0.0)),
                float(mb.get("minY", 0.0)),
                float(mb.get("maxX", 4096.0)),
                float(mb.get("maxY", 4096.0)),
            )

        heights, h_min, h_max, water_out = rasterize_contours(
            chosen_levels, bounds, grid_size, water_polys
        )
        span_h = max(1e-4, h_max - h_min)
        u16 = [
            max(0, min(65535, int(round(((h - h_min) / span_h) * 65535.0))))
            for h in heights
        ]
        b64 = base64.b64encode(struct.pack(f"<{len(u16)}H", *u16)).decode("ascii")

        span_x = bounds[2] - bounds[0]
        span_z = bounds[3] - bounds[1]
        out_obj = {
            "level_id": level_id,
            "source": "wt_map_analyze_contours",
            "raw_source": meta.get("source") or entry.get("source") or "contours",
            "detail": use_detail,
            "cols": grid_size,
            "rows": grid_size,
            "bounds": {
                "map_min": [bounds[0], bounds[1]],
                "map_max": [bounds[2], bounds[3]],
                "grid_steps": [round(span_x / 10.0), round(span_z / 10.0)],
            },
            "min_height": round(h_min, 3),
            "max_height": round(h_max, 3),
            "water": water_out,
            "heights_u16_b64": b64,
        }
        payload = json.dumps(out_obj, separators=(",", ":")).encode("utf-8")
        tmp = dest.with_suffix(".json.tmp")
        tmp.write_bytes(payload)
        tmp.replace(dest)
        return level_id, "downloaded", len(payload)
    except Exception as exc:
        return level_id, f"error: {exc}", 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Sync pre-extracted War Thunder terrain heightmaps from WT-MAP-ANALYZE"
    )
    parser.add_argument("--workers", type=int, default=6, help="Concurrent download workers (default: 6)")
    parser.add_argument("--grid", type=int, default=96, help="Baked heightmap grid size (default: 96)")
    parser.add_argument("--avg-only", action="store_true", help="Only download avg_* ground maps")
    parser.add_argument(
        "--maps",
        nargs="*",
        help="Filter level IDs by exact ID or substring (e.g. --maps avg_poland normandy)",
    )
    parser.add_argument("--force", action="store_true", help="Re-download and re-bake existing heightmaps")
    args = parser.parse_args()

    grid_size = max(32, min(160, args.grid))
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    index = ensure_index(force=args.force)
    catalog = load_levels_catalog()
    entries = list(index.get("maps", []))

    if args.avg_only:
        entries = [e for e in entries if str(e.get("map", "")).startswith("avg_")]
    if args.maps:
        needles = [n.strip().lower() for n in args.maps if n.strip()]
        if needles:
            entries = [e for e in entries if any(n in str(e.get("map", "")).lower() for n in needles)]
    if not entries:
        print("No matching maps found in WT-MAP-ANALYZE index.")
        return 0

    print(
        f"Syncing {len(entries)} terrain heightmaps ({grid_size}x{grid_size}) "
        f"to {OUT_DIR} with {args.workers} workers..."
    )
    t0 = time.time()
    downloaded = 0
    cached = 0
    skipped = 0
    errors: list[tuple[str, str]] = []
    total_bytes = 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(bake_one, e, catalog, grid_size, args.force): e for e in entries}
        for idx, fut in enumerate(concurrent.futures.as_completed(futures), 1):
            lvl, status, size = fut.result()
            total_bytes += size
            if status == "downloaded":
                downloaded += 1
            elif status == "cached":
                cached += 1
            elif status.startswith("skip"):
                skipped += 1
            else:
                errors.append((lvl, status))
            if idx % 10 == 0 or idx == len(entries):
                print(
                    f"  [{idx}/{len(entries)}] downloaded={downloaded} cached={cached} "
                    f"skipped={skipped} errors={len(errors)} ({total_bytes / (1024 * 1024):.2f} MB)"
                )

    elapsed = time.time() - t0
    print(
        f"Done in {elapsed:.1f}s: {downloaded} downloaded, {cached} cached, "
        f"{skipped} skipped, {len(errors)} errors, {total_bytes / (1024 * 1024):.2f} MB total."
    )
    if errors:
        for lvl, err in errors[:10]:
            print(f"  ERROR {lvl}: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
