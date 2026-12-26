#!/usr/bin/env python3
"""
Download official War Thunder minimap WebP images from WT-Plotter into data/maps_webp/.
Reads data/catalog/map_index.json (downloading it first if missing) and fetches
all `<image>.webp` files concurrently with a bounded thread pool.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAP_INDEX_PATH = ROOT / "data" / "catalog" / "map_index.json"
OUT_DIR = ROOT / "data" / "maps_webp"

MAP_INDEX_URL = "https://raw.githubusercontent.com/Sgambe33/WT-Plotter/main/assets/map_index.json"
MAP_IMAGE_BASE_URL = "https://raw.githubusercontent.com/Sgambe33/WT-Plotter/main/assets/map_images"
USER_AGENT = "wt-tactical/1.0"


def is_valid_webp(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size < 16:
        return False
    with path.open("rb") as f:
        header = f.read(12)
    return header[:4] == b"RIFF" and header[8:12] == b"WEBP"


def ensure_map_index() -> dict:
    if not MAP_INDEX_PATH.is_file():
        MAP_INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(MAP_INDEX_URL, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as resp:
            MAP_INDEX_PATH.write_bytes(resp.read())
    return json.loads(MAP_INDEX_PATH.read_text(encoding="utf-8"))


def download_one(image_name: str, force: bool = False) -> tuple[str, str, int]:
    filename = f"{image_name}.webp"
    dest = OUT_DIR / filename
    if not force and is_valid_webp(dest):
        return filename, "cached", dest.stat().st_size

    url = f"{MAP_IMAGE_BASE_URL}/{filename}"
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
            if len(data) < 16 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                raise ValueError(f"Invalid WebP header for {filename} ({len(data)} bytes)")
            tmp = dest.with_suffix(".webp.tmp")
            tmp.write_bytes(data)
            tmp.replace(dest)
            return filename, "downloaded", len(data)
        except Exception as exc:
            last_err = exc
            time.sleep(0.5 * (attempt + 1))
    return filename, f"error: {last_err}", 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync War Thunder map WebP images from WT-Plotter")
    parser.add_argument("--workers", type=int, default=6, help="Concurrent download workers (default: 6)")
    parser.add_argument("--avg-only", action="store_true", help="Only download avg_* ground map images")
    parser.add_argument(
        "--maps",
        nargs="*",
        help="Filter map image names by exact ID or substring (e.g. --maps avg_poland normandy)",
    )
    parser.add_argument("--force", action="store_true", help="Re-download existing files")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    index = ensure_map_index()
    images = sorted({m["image"] for m in index.get("maps", []) if m.get("image")})
    if args.avg_only:
        images = [img for img in images if img.startswith("avg_")]
    if args.maps:
        needles = [n.strip().lower() for n in args.maps if n.strip()]
        if needles:
            images = [img for img in images if any(n in img.lower() for n in needles)]
    if not images:
        print("No matching map images found.")
        return 0

    print(f"Syncing {len(images)} map WebP images to {OUT_DIR} with {args.workers} workers...")
    t0 = time.time()
    downloaded = 0
    cached = 0
    errors: list[tuple[str, str]] = []
    total_bytes = 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(download_one, img, args.force): img for img in images}
        for idx, fut in enumerate(concurrent.futures.as_completed(futures), 1):
            filename, status, size = fut.result()
            total_bytes += size
            if status == "downloaded":
                downloaded += 1
            elif status == "cached":
                cached += 1
            else:
                errors.append((filename, status))
            if idx % 25 == 0 or idx == len(images):
                print(
                    f"  [{idx}/{len(images)}] downloaded={downloaded} cached={cached} "
                    f"errors={len(errors)} ({total_bytes / (1024 * 1024):.2f} MB)"
                )

    elapsed = time.time() - t0
    print(
        f"Done in {elapsed:.1f}s: {downloaded} downloaded, {cached} cached, "
        f"{len(errors)} errors, {total_bytes / (1024 * 1024):.2f} MB total."
    )
    if errors:
        for fn, err in errors[:10]:
            print(f"  ERROR {fn}: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
