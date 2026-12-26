#!/usr/bin/env python3
"""
Extract real high-resolution HM2 heightmap from a War Thunder level .bin file
using the user's locally installed War Thunder CDK (daKernel-dev.dll) or an
oo2core_*_win64.dll library.

Read-only on game files; writes a compact heightmap JSON matching WT Tactical's
/api/maps/{level_id}/heightmap contract into data/heightmaps/<level_id>.json.
"""
from __future__ import annotations

import argparse
import base64
import ctypes
import json
import math
import os
import struct
import sys
from pathlib import Path


def load_oodle_decompress(dll_path: str):
    dll_dir = os.path.dirname(os.path.abspath(dll_path))
    if hasattr(os, "add_dll_directory") and dll_dir:
        os.add_dll_directory(dll_dir)
    lib = ctypes.CDLL(dll_path)

    fn = None
    for name in ("OodleLZ_Decompress", "oodle_decompress"):
        try:
            fn = getattr(lib, name)
            break
        except AttributeError:
            pass
    if fn is None:
        # Fallback ordinal used in some daKernel-dev.dll builds
        fn = lib[574]

    fn.argtypes = [
        ctypes.c_void_p,  # compBuf
        ctypes.c_size_t,  # compBufSize
        ctypes.c_void_p,  # rawBuf
        ctypes.c_size_t,  # rawLen
        ctypes.c_int,     # fuzzSafe
        ctypes.c_int,     # checkCRC
        ctypes.c_int,     # verbosity
        ctypes.c_void_p,  # decBufBase
        ctypes.c_size_t,  # decBufSize
        ctypes.c_void_p,  # fpCallback
        ctypes.c_void_p,  # callbackUserParam
        ctypes.c_void_p,  # workerPool
        ctypes.c_size_t,  # workerPoolSize
        ctypes.c_int,     # threadPhase
    ]
    fn.restype = ctypes.c_ssize_t

    def decompress(comp: bytes, raw_len: int) -> bytes:
        in_buf = ctypes.create_string_buffer(comp, len(comp))
        out_buf = ctypes.create_string_buffer(raw_len)
        got = fn(in_buf, len(comp), out_buf, raw_len, 1, 0, 0, None, 0, None, None, None, 0, 3)
        if got <= 0:
            raise RuntimeError(f"OodleLZ_Decompress returned {got} (expected {raw_len})")
        return out_buf.raw[:got]

    return decompress


def find_hm2_chunk(data: bytes) -> bytes:
    if len(data) < 0x128 or data[:4] != b"DBLD":
        raise RuntimeError("File is not a DBLD level container")
    pos = 0x120
    while pos + 8 <= len(data):
        sz = struct.unpack_from("<I", data, pos)[0]
        tag = data[pos + 4 : pos + 8]
        if sz < 4 or pos + 4 + sz > len(data):
            break
        if tag == b"\x00HM2":
            return data[pos + 8 : pos + 4 + sz]
        pos += 4 + sz
    raise RuntimeError("No HM2 heightmap chunk found in level .bin")


def decode_hm2(hm2: bytes, oodle_decompress, target_grid: int) -> dict:
    if len(hm2) < 60:
        raise RuntimeError(f"HM2 chunk too short ({len(hm2)} bytes)")

    cell_size, h_min, h_scale, origin_x, origin_z = struct.unpack_from("<5f", hm2, 0)
    w_px = struct.unpack_from("<H", hm2, 20)[0]
    h_px = struct.unpack_from("<H", hm2, 24)[0]
    if cell_size <= 0 or w_px < 16 or h_px < 16 or not math.isfinite(h_scale) or h_scale <= 0:
        raise RuntimeError(
            f"Unsupported HM2 header: cell={cell_size} w={w_px} h={h_px} hMin={h_min} hScale={h_scale}"
        )

    # Locate packed stream flag/size header around offset 0x30 (0x8c 0x06/0x0a/0x0c Oodle magic)
    stream_off = -1
    for probe in range(0x28, min(0x80, len(hm2) - 4)):
        if hm2[probe] == 0x8C and hm2[probe + 1] in (0x06, 0x0A, 0x0C, 0x0D):
            stream_off = probe
            break
    if stream_off < 0:
        raise RuntimeError("Could not locate Oodle stream magic inside HM2 chunk")

    comp_size = struct.unpack_from("<I", hm2, stream_off - 4)[0] & 0x3FFFFFFF
    comp_bytes = hm2[stream_off : stream_off + comp_size] if 0 < comp_size <= len(hm2) - stream_off else hm2[stream_off:]
    expected_raw = w_px * h_px * 2
    raw = oodle_decompress(comp_bytes, expected_raw)

    # Downsample uint16 heightmap cleanly to target_grid x target_grid
    if len(raw) < expected_raw:
        # Handle 8-bit or alternate layout honestly
        raise RuntimeError(
            f"Decoded HM2 buffer size mismatch: got {len(raw)} bytes, expected {expected_raw} (16-bit {w_px}x{h_px})"
        )

    src = memoryview(raw)
    span_x = w_px * cell_size
    span_z = h_px * cell_size
    out_u16 = [0] * (target_grid * target_grid)
    obs_min = float("inf")
    obs_max = float("-inf")
    sampled = [0.0] * (target_grid * target_grid)

    for rz in range(target_grid):
        sz = min(h_px - 1, int(round((rz / (target_grid - 1)) * (h_px - 1))))
        row_off = sz * w_px * 2
        for cx in range(target_grid):
            sx = min(w_px - 1, int(round((cx / (target_grid - 1)) * (w_px - 1))))
            q = struct.unpack_from("<H", src, row_off + sx * 2)[0]
            elev = h_min + (q / 65535.0) * h_scale
            sampled[rz * target_grid + cx] = elev
            if elev < obs_min:
                obs_min = elev
            if elev > obs_max:
                obs_max = elev

    elev_span = max(1e-4, obs_max - obs_min)
    for i, elev in enumerate(sampled):
        out_u16[i] = max(0, min(65535, int(round(((elev - obs_min) / elev_span) * 65535.0))))

    b64 = base64.b64encode(struct.pack(f"<{len(out_u16)}H", *out_u16)).decode("ascii")
    return {
        "source": "cdk_hm2",
        "raw_source": "hm2_cdk",
        "detail": True,
        "cols": target_grid,
        "rows": target_grid,
        "bounds": {
            "map_min": [round(origin_x, 2), round(origin_z, 2)],
            "map_max": [round(origin_x + span_x, 2), round(origin_z + span_z, 2)],
            "grid_steps": [round(span_x / 10.0), round(span_z / 10.0)],
        },
        "min_height": round(obs_min, 3),
        "max_height": round(obs_max, 3),
        "water": [],
        "heights_u16_b64": b64,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract HM2 heightmap using War Thunder CDK DLL")
    parser.add_argument("--game-dir", required=True)
    parser.add_argument("--dll", required=True)
    parser.add_argument("--level", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--grid", type=int, default=160)
    args = parser.parse_args()

    level_id = args.level.strip().lower()
    bin_path = Path(args.game_dir) / "levels" / f"{level_id}.bin"
    if not bin_path.is_file():
        print(f"Level file not found: {bin_path}", file=sys.stderr)
        return 2

    target_grid = max(64, min(256, args.grid))
    data = bin_path.read_bytes()
    hm2 = find_hm2_chunk(data)
    oodle_decompress = load_oodle_decompress(args.dll)
    result = decode_hm2(hm2, oodle_decompress, target_grid)
    result["level_id"] = level_id

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    tmp.replace(out_path)
    print(f"Extracted {level_id} ({target_grid}x{target_grid}, {result['min_height']}..{result['max_height']}m) -> {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
