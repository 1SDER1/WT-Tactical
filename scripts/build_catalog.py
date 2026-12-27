#!/usr/bin/env python3
"""
Build WT Tactical local catalogs from unpacked VROMFS JSONs
(data/unpacked/{char,aces,mis}) and WT-Plotter's map_index.json:

  1. data/catalog/vehicles_catalog.json
  2. data/catalog/levels_catalog.json
  3. data/catalog/missions_catalog.json

All spatial coordinates are stored STRICTLY in Dagor World Meters (X, Z) with:
  +X = East, +Z = North, yaw = 0 at North (+Z), clockwise positive (+pi/2 = East).
"""
from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
UNPACKED = ROOT / "data" / "unpacked"
CATALOG_DIR = ROOT / "data" / "catalog"
MAPS_WEBP_DIR = ROOT / "data" / "maps_webp"


def find_vromfs_root(name: str) -> Path:
    """Support both data/unpacked/<name>/<name>.vromfs.bin_u and data/unpacked/<name>."""
    nested = UNPACKED / name / f"{name}.vromfs.bin_u"
    if nested.is_dir():
        return nested
    direct = UNPACKED / name
    if direct.is_dir():
        return direct
    raise FileNotFoundError(f"Unpacked VROMFS directory not found for '{name}' under {UNPACKED}")


def load_json_cached(path: Path, cache: dict[Path, Any]) -> Any:
    if path not in cache:
        cache[path] = json.loads(path.read_text(encoding="utf-8"))
    return cache[path]


def r2(val: float) -> float:
    return round(float(val), 2)


def r4(val: float) -> float:
    return round(float(val), 4)


# ---------------------------------------------------------------------------
# 1. Vehicles Catalog
# ---------------------------------------------------------------------------

def classify_vehicle(unit_id: str, entry: dict[str, Any]) -> str | None:
    utype = entry.get("type")
    tags_raw = entry.get("tags")
    tags = {k for k, v in tags_raw.items() if v} if isinstance(tags_raw, dict) else set()

    if utype == "tank":
        if "type_spaa" in tags:
            return "spaa"
        if "type_light_tank" in tags:
            return "light_tank"
        if "type_heavy_tank" in tags:
            return "heavy_tank"
        if "type_tank_destroyer" in tags or "type_missile_tank" in tags:
            return "spg"
        return "medium_tank"

    if utype == "helicopter":
        return "helicopter"

    if utype == "ship":
        return "ship"

    if utype == "aircraft":
        if tags & {"type_fighter", "type_jet_fighter", "type_interceptor", "type_aa_fighter"}:
            return "fighter"
        if tags & {"type_assault", "type_strike_aircraft", "type_drone", "type_strike_ucav"}:
            return "attacker"
        if tags & {
            "type_bomber",
            "type_jet_bomber",
            "type_frontline_bomber",
            "type_light_bomber",
            "type_longrange_bomber",
        }:
            return "bomber"
        if "type_dive_bomber" in tags:
            return "attacker"
        if "drone" in unit_id or "ucav" in unit_id:
            return "attacker"
        return "fighter"

    return None


def _economic_rank_to_br(er: Any) -> float:
    if not isinstance(er, (int, float)) or er < 0:
        return 0.0
    n = int(er)
    return round(1.0 + (n // 3) + (0.0, 0.3, 0.7)[n % 3], 1)


def build_vehicles_br_catalog(char_root: Path) -> dict[str, dict[str, float]]:
    wpcost_path = char_root / "config" / "wpcost.blkx"
    if not wpcost_path.is_file():
        return {}
    raw = json.loads(wpcost_path.read_text(encoding="utf-8"))
    catalog: dict[str, dict[str, float]] = {}
    for unit_id, entry in sorted(raw.items(), key=lambda kv: kv[0].lower()):
        if not isinstance(entry, dict):
            continue
        ab = _economic_rank_to_br(entry.get("economicRankArcade"))
        rb = _economic_rank_to_br(entry.get("economicRankHistorical"))
        sb = _economic_rank_to_br(entry.get("economicRankSimulation"))
        trb = _economic_rank_to_br(entry.get("economicRankTankHistorical"))
        tsb = _economic_rank_to_br(entry.get("economicRankTankSimulation"))
        if ab or rb or sb:
            item: dict[str, float] = {"ab": ab, "rb": rb, "sb": sb}
            if trb:
                item["tank_rb"] = trb
            if tsb:
                item["tank_sb"] = tsb
            catalog[unit_id.lower()] = item
    return catalog


def build_vehicles_catalog(char_root: Path) -> dict[str, str]:
    unittags_path = char_root / "config" / "unittags.blkx"
    if not unittags_path.is_file():
        unittags_path = char_root / "config" / "unittags.blk.json"
    raw = json.loads(unittags_path.read_text(encoding="utf-8"))

    catalog: dict[str, str] = {}
    for unit_id, entry in sorted(raw.items(), key=lambda kv: kv[0].lower()):
        if not isinstance(entry, dict):
            continue
        cls = classify_vehicle(unit_id.lower(), entry)
        if cls is not None:
            catalog[unit_id.lower()] = cls
    return catalog


# ---------------------------------------------------------------------------
# 2. Levels Catalog
# ---------------------------------------------------------------------------

LEVEL_NAMES_RU: dict[str, str] = {
    "avg_abandoned_factory": "Заброшенный завод",
    "avg_abandoned_town": "Заброшенный город",
    "avg_africa_desert": "Эль-Аламейн",
    "avg_alaska_town": "Аляска",
    "avg_american_valley": "Американская пустыня",
    "avg_aral_sea": "Аральское море",
    "avg_arctic": "Арктика",
    "avg_ardennes": "Арденны",
    "avg_ardennes_snow": "Арденны (Зима)",
    "avg_berlin": "Берлин",
    "avg_breslau": "Бреслау",
    "avg_container_port": "Грузовой порт",
    "avg_eastern_europe": "Восточная Европа",
    "avg_egypt_sinai": "Синай",
    "avg_european_fortress": "Белая скала",
    "avg_falklands": "Фолклендские острова",
    "avg_finland": "Финляндия",
    "avg_football_field": "Футбольное поле",
    "avg_fulda": "Фульда",
    "avg_greece": "Аттика",
    "avg_guadalcanal": "Джунгли",
    "avg_hurtgen": "Хюртгенский лес",
    "avg_iberian_castle": "Иберийская крепость",
    "avg_ireland": "Пепельная река",
    "avg_israel": "Солнечный город",
    "avg_japan": "Япония",
    "avg_karantan": "Карантан",
    "avg_karelia_forest_a": "Карелия",
    "avg_karpaty_passage": "Карпаты",
    "avg_korea_lake": "38-я параллель",
    "avg_krymsk": "Кубань",
    "avg_kursk_villages": "Огненная дуга",
    "avg_lazzaro_italy_new_city": "Кампания",
    "avg_maginot_rework": "Линия Мажино",
    "avg_mozdok": "Моздок",
    "avg_netherlands": "Северная Голландия",
    "avg_normandy": "Нормандия",
    "avg_northern_india": "Прув",
    "avg_northern_valley": "Золотой карьер",
    "avg_nuclear_incident": "Космодром",
    "avg_poland": "Польша",
    "avg_poland_snow": "Польша (Зима)",
    "avg_port_novorossiysk": "Порт Новороссийск",
    "avg_red_desert": "Красная пустыня",
    "avg_rheinland": "Переправа через Рейн",
    "avg_rheinland_snow": "Переправа через Рейн (Зима)",
    "avg_sector_montmedy": "Линия Мажино",
    "avg_sector_montmedy_snow": "Линия Мажино (Зима)",
    "avg_snow_alps": "Ледяной перевал",
    "avg_soviet_range": "Тестовый полигон-2271",
    "avg_soviet_suburban": "Северск-13",
    "avg_soviet_suburban_snow": "Северск-13 (Зима)",
    "avg_stalingrad_factory": "Сталинград",
    "avg_sweden": "Швеция",
    "avg_syria": "Ближний Восток",
    "avg_training_ground": "Полигон",
    "avg_tunisia_desert": "Тунис",
    "avg_vietnam_hills": "Вьетнам",
    "avg_vlaanderen": "Фландрия",
    "avg_volokolamsk": "Волоколамск",
    "avg_western_europe": "Поля Нормандии",
}


def load_level_names_ru() -> dict[str, str]:
    """
    Return {level_id: russian_name} from LEVEL_NAMES_RU, supplemented/overridden
    by official translations in data/unpacked/lang/.../missions_locations.csv if present.
    """
    names = dict(LEVEL_NAMES_RU)
    lang_dir = UNPACKED / "lang"
    if not lang_dir.is_dir():
        return names

    for csv_path in sorted(lang_dir.rglob("missions_locations.csv")):
        try:
            text = csv_path.read_text(encoding="utf-8-sig")
        except Exception:
            continue
        lines = text.splitlines()
        if not lines:
            continue
        delimiter = ";" if ";" in lines[0] else ","
        reader = csv.reader(lines, delimiter=delimiter)
        header = next(reader, None)
        if not header:
            continue

        ru_idx: int | None = None
        for idx, col in enumerate(header):
            if col.strip().strip("<>").lower() == "russian":
                ru_idx = idx
                break
        if ru_idx is None:
            continue

        for row in reader:
            if len(row) <= ru_idx:
                continue
            key = row[0].strip()
            if not key.startswith("location/"):
                continue
            level_id = key[len("location/"):].strip()
            ru_val = row[ru_idx].strip()
            if level_id and ru_val:
                names[level_id] = ru_val

    return names


def _pair(val: Any) -> list[float] | None:
    if isinstance(val, (list, tuple)) and len(val) >= 2:
        # Handle duplicate BLK keys emitted as list of pairs [[x, z], [x, z]]
        if isinstance(val[-1], (list, tuple)):
            val = val[-1]
        if len(val) >= 2 and isinstance(val[0], (int, float)) and isinstance(val[1], (int, float)):
            return [r2(val[0]), r2(val[1])]
    return None


def build_levels_catalog(aces_root: Path, map_index_path: Path) -> dict[str, dict[str, Any]]:
    level_names_ru = load_level_names_ru()
    idx_by_level: dict[str, dict[str, Any]] = {}
    if map_index_path.is_file():
        mi = json.loads(map_index_path.read_text(encoding="utf-8"))
        for item in mi.get("maps", []):
            lv = item.get("level")
            kind = item.get("kind")
            if lv and kind:
                idx_by_level.setdefault(lv, {})[kind] = item

    levels: dict[str, dict[str, Any]] = {}
    levels_dir = aces_root / "levels"

    for path in sorted(levels_dir.glob("*.blkx")):
        level_id = path.stem
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(d, dict):
            continue

        entry: dict[str, Any] = {"level_id": level_id}

        # Tank bounds: prefer tankMapCoord0/1, fallback to aiTanksMapCoord0/1, then map_index tankmap
        t0 = _pair(d.get("tankMapCoord0")) or _pair(d.get("aiTanksMapCoord0"))
        t1 = _pair(d.get("tankMapCoord1")) or _pair(d.get("aiTanksMapCoord1"))
        tgrid = _pair(d.get("tankGridSteps"))
        idx_tank = idx_by_level.get(level_id, {}).get("tankmap")
        if (not t0 or not t1) and idx_tank and len(idx_tank.get("bounds", [])) == 4:
            b = idx_tank["bounds"]
            t0 = [r2(b[0]), r2(b[1])]
            t1 = [r2(b[2]), r2(b[3])]
        if t0 and t1:
            tb: dict[str, Any] = {"map_min": t0, "map_max": t1}
            if tgrid:
                tb["grid_steps"] = tgrid
            entry["tank_bounds"] = tb

        # Alternative tank bounds (when mission sets useAlternativeMapCoord: true)
        amc = d.get("alternativeMapCoord")
        if isinstance(amc, dict):
            a0 = _pair(amc.get("tankMapCoord0")) or _pair(amc.get("aiTanksMapCoord0"))
            a1 = _pair(amc.get("tankMapCoord1")) or _pair(amc.get("aiTanksMapCoord1"))
            agrid = _pair(amc.get("tankGridSteps"))
            if a0 and a1:
                ab: dict[str, Any] = {"map_min": a0, "map_max": a1}
                if agrid:
                    ab["grid_steps"] = agrid
                entry["alt_bounds"] = ab

        # Air bounds: mapCoord0/1, fallback to aiMapCoord0/1, then map_index map
        m0 = _pair(d.get("mapCoord0")) or _pair(d.get("aiMapCoord0"))
        m1 = _pair(d.get("mapCoord1")) or _pair(d.get("aiMapCoord1"))
        mgrid = _pair(d.get("gridSteps"))
        idx_map = idx_by_level.get(level_id, {}).get("map")
        if (not m0 or not m1) and idx_map and len(idx_map.get("bounds", [])) == 4:
            b = idx_map["bounds"]
            m0 = [r2(b[0]), r2(b[1])]
            m1 = [r2(b[2]), r2(b[3])]
        if m0 and m1:
            airb: dict[str, Any] = {"map_min": m0, "map_max": m1}
            if mgrid:
                airb["grid_steps"] = mgrid
            entry["air_bounds"] = airb

        if idx_tank and idx_tank.get("image"):
            entry["tankmap_image"] = f"{idx_tank['image']}.webp"
        if idx_map and idx_map.get("image"):
            entry["map_image"] = f"{idx_map['image']}.webp"
        if level_id in level_names_ru:
            entry["name_ru"] = level_names_ru[level_id]

        if "tank_bounds" in entry or "air_bounds" in entry:
            levels[level_id] = entry

    # Ensure any level present only in map_index.json is also included
    for level_id, kinds in sorted(idx_by_level.items()):
        if level_id in levels:
            continue
        entry = {"level_id": level_id}
        if level_id in level_names_ru:
            entry["name_ru"] = level_names_ru[level_id]
        if "tankmap" in kinds and len(kinds["tankmap"].get("bounds", [])) == 4:
            b = kinds["tankmap"]["bounds"]
            entry["tank_bounds"] = {
                "map_min": [r2(b[0]), r2(b[1])],
                "map_max": [r2(b[2]), r2(b[3])],
            }
            if kinds["tankmap"].get("image"):
                entry["tankmap_image"] = f"{kinds['tankmap']['image']}.webp"
        if "map" in kinds and len(kinds["map"].get("bounds", [])) == 4:
            b = kinds["map"]["bounds"]
            entry["air_bounds"] = {
                "map_min": [r2(b[0]), r2(b[1])],
                "map_max": [r2(b[2]), r2(b[3])],
            }
            if kinds["map"].get("image"):
                entry["map_image"] = f"{kinds['map']['image']}.webp"
        if "tank_bounds" in entry or "air_bounds" in entry:
            levels[level_id] = entry

    return levels


# ---------------------------------------------------------------------------
# 3. Missions Catalog
# ---------------------------------------------------------------------------

def build_case_insensitive_index(root: Path) -> dict[str, Path]:
    idx: dict[str, Path] = {}
    for p in root.rglob("*.blkx"):
        rel = p.relative_to(root).as_posix().lower()
        idx[rel] = p
    return idx


def load_dynaf_specs(aces_root: Path) -> dict[str, tuple[list[float], list[float]]]:
    """
    Load local (start, end) runway vectors from aces/gamedata/objectgroups/dynaf_*.blkx.
    Returns {unit_class_lower: ([sx, sy, sz], [ex, ey, ez])}.
    """
    specs: dict[str, tuple[list[float], list[float]]] = {}
    og_dir = aces_root / "gamedata" / "objectgroups"
    if not og_dir.is_dir():
        return specs
    for p in og_dir.glob("dynaf_*.blkx"):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        af = d.get("airfield")
        if isinstance(af, list) and af:
            af = af[0]
        if isinstance(af, dict):
            s = af.get("start")
            e = af.get("end")
            if isinstance(s, list) and isinstance(e, list) and len(s) >= 3 and len(e) >= 3:
                dist = math.hypot(e[0] - s[0], e[2] - s[2])
                if dist >= 100.0:
                    specs[p.stem.lower()] = (s, e)
                    continue
        sz = d.get("size")
        if isinstance(sz, list) and len(sz) >= 1 and float(sz[0]) >= 100.0:
            half = float(sz[0]) * 0.5
            specs[p.stem.lower()] = ([half, 0.0, 0.0], [-half, 0.0, 0.0])
    return specs


def transform_point_tm(tm: list[list[float]], pt: list[float]) -> tuple[float, float]:
    """Transform local 3D point (x, y, z) by Dagor 4x3 tm -> world (X, Z)."""
    lx, ly, lz = float(pt[0]), float(pt[1]), float(pt[2])
    wx = tm[0][0] * lx + tm[1][0] * ly + tm[2][0] * lz + tm[3][0]
    wz = tm[0][2] * lx + tm[1][2] * ly + tm[2][2] * lz + tm[3][2]
    return wx, wz


def box_tm_to_polygon(tm: list[list[float]]) -> list[list[float]]:
    """Convert Dagor Box tm to 4-corner world-meter polygon ordered around perimeter."""
    vx_x, vx_z = float(tm[0][0]) * 0.5, float(tm[0][2]) * 0.5
    vz_x, vz_z = float(tm[2][0]) * 0.5, float(tm[2][2]) * 0.5
    cx, cz = float(tm[3][0]), float(tm[3][2])
    corners = [
        [r2(cx - vx_x - vz_x), r2(cz - vx_z - vz_z)],
        [r2(cx + vx_x - vz_x), r2(cz + vx_z - vz_z)],
        [r2(cx + vx_x + vz_x), r2(cz + vx_z + vz_z)],
        [r2(cx - vx_x + vz_x), r2(cz - vx_z + vz_z)],
    ]
    # Ensure consistent winding (counter-clockwise in world X, Z via shoelace signed area > 0)
    area2 = 0.0
    for i in range(4):
        x1, z1 = corners[i]
        x2, z2 = corners[(i + 1) % 4]
        area2 += (x1 * z2 - x2 * z1)
    if area2 < 0:
        corners.reverse()
    return corners


def cylinder_tm_to_circle(tm: list[list[float]]) -> tuple[float, float, float]:
    """Return (cx, cz, radius) for Dagor Cylinder/Sphere/Box area (unit primitive diameter = 1)."""
    cx, cz = float(tm[3][0]), float(tm[3][2])
    dx = math.hypot(float(tm[0][0]), float(tm[0][2]))
    dz = math.hypot(float(tm[2][0]), float(tm[2][2]))
    radius = 0.5 * (dx + dz) * 0.5
    return cx, cz, radius


def area_to_polygon(area: dict[str, Any], circle_segments: int = 16) -> list[list[float]] | None:
    tm = area.get("tm")
    if not isinstance(tm, list) or len(tm) < 4:
        return None
    atype = area.get("type")
    if atype == "Box":
        return box_tm_to_polygon(tm)
    if atype in ("Cylinder", "Sphere"):
        cx, cz, rad = cylinder_tm_to_circle(tm)
        if rad <= 0.1:
            return None
        pts = []
        for i in range(circle_segments):
            ang = 2.0 * math.pi * i / circle_segments
            pts.append([r2(cx + rad * math.cos(ang)), r2(cz + rad * math.sin(ang))])
        return pts
    return None


SUBMAP_LABELS_RU: dict[str, str] = {
    "eastern_europe_province": "Европейская провинция",
    "poland_fields": "Поля Польши",
    "poland_snow_fields": "Поля Польши",
    "sinai_sands": "Пески Синая",
    "volokolamsk_surroundings": "Окрестности Волоколамска",
}


def detect_mode_kind(stem: str) -> str:
    stem_lower = stem.lower()
    tokens = stem_lower.split("_")
    last = tokens[-1]

    # Check naval and air modes before ground modes so e.g. ndom/air_dom do not match dom.
    if last == "ndom" or "ndom" in tokens:
        return "ndom"
    if last.startswith("nconq") or any(t.startswith("nconq") for t in tokens):
        return "nconq"
    if last == "nbttl" or "nbttl" in tokens:
        return "nbttl"
    if last == "nenc" or "nenc" in tokens:
        return "nenc"

    if "air_dom" in stem_lower or last == "airdom" or "airdom" in tokens:
        return "air_dom"
    if "air_gs" in stem_lower or last in ("gs", "airgs") or "airgs" in tokens:
        return "air_gs"
    if last == "ec" or "ec" in tokens:
        return "ec"

    if last in ("dom", "dbldom") or "dom" in tokens:
        return "dom"
    if last.startswith("conq") or any(t.startswith("conq") for t in tokens):
        return "conq"
    if last in ("bttl", "dbttla", "dbttlb") or "bttl" in tokens:
        return "bttl"
    if last == "bto" or "bto" in tokens:
        return "bto"
    return "other"


def compute_battle_area_span(battle_area: list[list[list[float]]]) -> float:
    """Return diagonal of the bounding box across all battle_area vertices, rounded to 1 decimal."""
    pts = [pt for poly in battle_area for pt in poly]
    if not pts:
        return 0.0
    xs = [p[0] for p in pts]
    zs = [p[1] for p in pts]
    return round(math.hypot(max(xs) - min(xs), max(zs) - min(zs)), 1)


def area_difficulty_tag(name_lower: str) -> str:
    """Return 'realistic', 'arcade', 'hardcore', or 'common'."""
    if "_realistic" in name_lower or name_lower.endswith("realistic") or "_rb_" in name_lower:
        return "realistic"
    if "_hardcore" in name_lower or name_lower.endswith("hardcore") or "_sb_" in name_lower:
        return "hardcore"
    if "_arcade" in name_lower or name_lower.endswith("arcade") or "_ab_" in name_lower:
        return "arcade"
    return "common"


def filter_preferred_difficulty(items: list[tuple[str, Any]]) -> list[tuple[str, Any]]:
    """
    Prefer realistic difficulty areas when available; otherwise prefer arcade + common
    (standard WT RB behavior when no dedicated _realistic area exists); fallback to hardcore.
    """
    if not items:
        return []
    buckets: dict[str, list[tuple[str, Any]]] = {
        "realistic": [],
        "arcade": [],
        "common": [],
        "hardcore": [],
    }
    for name, val in items:
        buckets[area_difficulty_tag(name.lower())].append((name, val))

    if buckets["realistic"]:
        return buckets["realistic"]
    if buckets["arcade"] or buckets["common"]:
        # If both arcade and common exist, combine them (avoiding duplicates with same base)
        return buckets["arcade"] + buckets["common"]
    return buckets["hardcore"]


def resolve_mission_tree(
    mission_path: Path,
    mis_root: Path,
    file_index: dict[str, Path],
    json_cache: dict[Path, Any],
) -> tuple[dict[str, Any], dict[str, dict[str, Any]], list[tuple[dict[str, Any], str, str]]]:
    """
    Recursively collect areas and objectGroups from a mission file and its imports.
    Prefers `difficulty == "realistic"` when difficulty-tagged imports exist (fallback arcade -> hardcore).
    Skips World War (`isWorldWar`) and pure logic/decor/sound templates.
    Returns: (root_data, combined_areas, object_groups_with_context[(og, source_rel, rank_tier)])
    """
    root_data = load_json_cached(mission_path, json_cache)
    combined_areas: dict[str, dict[str, Any]] = {}
    object_groups: list[tuple[dict[str, Any], str, str]] = []
    visited: set[str] = set()

    def infer_rank_tier(rel: str, rank_range: Any, inherited: str) -> str:
        rl = rel.lower()
        if "low_rank" in rl:
            return "low"
        if "mid_rank" in rl or "high_rank" in rl or "top_rank" in rl:
            return "mid"
        if isinstance(rank_range, list) and len(rank_range) >= 1:
            return "low" if int(rank_range[0]) <= 5 else "mid"
        return inherited

    def walk(path: Path, rel_norm: str, rank_tier: str) -> None:
        if rel_norm in visited:
            return
        visited.add(rel_norm)
        data = load_json_cached(path, json_cache)
        if not isinstance(data, dict):
            return

        # Collect areas
        areas = data.get("areas")
        if isinstance(areas, dict):
            for k, v in areas.items():
                if isinstance(v, dict) and k not in combined_areas:
                    combined_areas[k] = v

        # Collect objectGroups (airfields / helipads)
        units = data.get("units")
        if isinstance(units, dict):
            og = units.get("objectGroups")
            if isinstance(og, dict):
                og = [og]
            if isinstance(og, list):
                for g in og:
                    if isinstance(g, dict):
                        object_groups.append((g, rel_norm, rank_tier))

        # Recurse imports
        imp = data.get("imports")
        if not isinstance(imp, dict):
            return
        recs = imp.get("import_record")
        if isinstance(recs, dict):
            recs = [recs]
        if not isinstance(recs, list):
            return

        # Separate difficulty-tagged imports from always-on imports
        always_recs: list[dict[str, Any]] = []
        diff_recs: dict[str, list[dict[str, Any]]] = {}
        for r in recs:
            if not isinstance(r, dict):
                continue
            if r.get("importByParameter") == "isWorldWar":
                continue
            f = r.get("file")
            if not isinstance(f, str) or not f:
                continue
            fl = f.replace("\\", "/").lower()
            if any(
                skip in fl
                for skip in (
                    "tank_templates/",
                    "airfields_decor/",
                    "sound_areas",
                    "zonedef",
                )
            ):
                continue
            diff = r.get("difficulty")
            if isinstance(diff, str) and diff:
                diff_recs.setdefault(diff.lower(), []).append(r)
            else:
                always_recs.append(r)

        selected_recs = list(always_recs)
        if diff_recs:
            for pref in ("realistic", "arcade", "hardcore"):
                if pref in diff_recs:
                    selected_recs.extend(diff_recs[pref])
                    break
            else:
                for lst in diff_recs.values():
                    selected_recs.extend(lst)

        for r in selected_recs:
            f = r["file"].replace("\\", "/")
            fl = f.lower()
            if fl.endswith(".blk"):
                fl = fl[:-4] + ".blkx"
            elif not fl.endswith(".blkx"):
                fl = fl + ".blkx"
            target = file_index.get(fl)
            if target is not None:
                child_tier = infer_rank_tier(fl, r.get("rankRange"), rank_tier)
                walk(target, fl, child_tier)

    root_rel = mission_path.relative_to(mis_root).as_posix().lower()
    walk(mission_path, root_rel, "")
    return root_data, combined_areas, object_groups


def extract_capture_zones(areas: dict[str, dict[str, Any]], mode_kind: str) -> list[dict[str, Any]]:
    raw_caps: list[tuple[str, dict[str, Any]]] = []
    for name, area in areas.items():
        nl = name.lower()
        if nl.startswith("briefing") or "_effect" in nl or "fake_" in nl:
            continue
        if area.get("type") == "Point":
            continue
        if (
            "capture_area" in nl
            or "capturezone" in nl
            or "capture_zone" in nl
            or "capture_point" in nl
        ):
            if isinstance(area.get("tm"), list) and len(area["tm"]) >= 4:
                raw_caps.append((name, area))

    chosen = filter_preferred_difficulty(raw_caps)
    if not chosen:
        return []

    # Sort deterministically so 01 -> A, 02 -> B, 03 -> C (and t1 before t2 for bttl)
    def sort_key(item: tuple[str, dict[str, Any]]) -> tuple[int, int, str]:
        nl = item[0].lower()
        m_team = re.search(r"(?:^|_)t([12])(?:_|$)", nl)
        team_ord = int(m_team.group(1)) if m_team else 0
        m_num = re.search(r"(\d+)", nl.replace("t1_", "").replace("t2_", ""))
        num_ord = int(m_num.group(1)) if m_num else 99
        return (team_ord, num_ord, nl)

    chosen.sort(key=sort_key)

    zones: list[dict[str, Any]] = []
    labels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    for idx, (name, area) in enumerate(chosen):
        nl = name.lower()
        cx, cz, rad = cylinder_tm_to_circle(area["tm"])
        if rad <= 0.1:
            rad = 25.0

        team = 0
        if mode_kind == "bttl" or re.search(r"(?:^|_)t[12]_.*capture", nl):
            if re.search(r"(?:^|_)t1_", nl):
                team = 1
            elif re.search(r"(?:^|_)t2_", nl):
                team = 2

        # Determine zone ID: single conq cap is always "A"; dom uses 01->A, 02->B, 03->C; bttl uses A/B
        if len(chosen) == 1 and mode_kind == "conq":
            zid = "A"
        else:
            m_idx = re.search(r"capture_area_0?([1-9])", nl)
            if m_idx and mode_kind == "dom":
                i = int(m_idx.group(1)) - 1
                zid = labels[i] if 0 <= i < len(labels) else str(i + 1)
            else:
                zid = labels[idx] if idx < len(labels) else str(idx + 1)

        zones.append(
            {
                "id": zid,
                "kind": "capture",
                "x": r2(cx),
                "z": r2(cz),
                "radius": r2(rad),
                "team": team,
            }
        )

    # Deduplicate identical coordinates if a mission imported overlapping cap aliases
    deduped: list[dict[str, Any]] = []
    seen_pos: set[tuple[int, int, int]] = set()
    for z in zones:
        key = (round(z["x"]), round(z["z"]), z["team"])
        if key not in seen_pos:
            seen_pos.add(key)
            deduped.append(z)
    return deduped


def cluster_points(points: list[tuple[float, float]], threshold: float = 260.0) -> list[tuple[float, float]]:
    """Connected-component spatial clustering of 2D world-meter points."""
    n = len(points)
    visited = [False] * n
    centroids: list[tuple[float, float]] = []
    thresh2 = threshold * threshold

    for i in range(n):
        if visited[i]:
            continue
        stack = [i]
        visited[i] = True
        comp: list[tuple[float, float]] = []
        while stack:
            cur = stack.pop()
            px, pz = points[cur]
            comp.append((px, pz))
            for j in range(n):
                if not visited[j]:
                    dx = points[j][0] - px
                    dz = points[j][1] - pz
                    if dx * dx + dz * dz <= thresh2:
                        visited[j] = True
                        stack.append(j)
        mx = sum(p[0] for p in comp) / len(comp)
        mz = sum(p[1] for p in comp) / len(comp)
        centroids.append((mx, mz))
    return centroids


def extract_spawns(areas: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    raw_spawns: list[tuple[str, dict[str, Any]]] = []
    skip_words = (
        "air_spawn",
        "heli_spawn",
        "bomber",
        "artillery",
        "top_spawns",
        "plane",
        "aaa_",
        "clear_respawn",
    )
    spawn_patterns = (
        "tankspawn",
        "tank_spawn",
        "tanks_spawn",
        "teama_spawn",
        "teamb_spawn",
        "t1_spawn_",
        "t2_spawn_",
        "t1_spawnpoint",
        "t2_spawnpoint",
    )
    for name, area in areas.items():
        nl = name.lower()
        if nl.startswith("briefing") or any(w in nl for w in skip_words):
            continue
        if any(p in nl for p in spawn_patterns):
            if isinstance(area.get("tm"), list) and len(area["tm"]) >= 4:
                raw_spawns.append((name, area))

    chosen = filter_preferred_difficulty(raw_spawns)
    if not chosen:
        return []

    # Group by (team, spawn_group_prefix) first, then cluster spatially within each group
    grouped: dict[tuple[int, str], list[tuple[float, float]]] = {}
    for name, area in chosen:
        nl = name.lower()
        team: int | None = None
        if "teama_" in nl:
            team = 1
        elif "teamb_" in nl:
            team = 2
        else:
            m_team = re.match(r"^(?:[a-z0-9]+_)?t([12])_", nl) or re.search(r"(?:^|_)t([12])_", nl)
            if m_team:
                team = int(m_team.group(1))
        if team is None:
            continue

        # Normalize group key by stripping per-slot suffixes (_zoneNN, _pt_NN, _NN, difficulty)
        gkey = re.sub(r"(_zone\d+|_pt_\d+|_\d{2})$", "", nl)
        gkey = re.sub(r"_(arcade|realistic|hardcore)$", "", gkey)
        tm = area["tm"]
        grouped.setdefault((team, gkey), []).append((float(tm[3][0]), float(tm[3][2])))

    spawns: list[dict[str, Any]] = []
    for team in (1, 2):
        # Collect centroids from all groups for this team, then merge very close centroids (<120m)
        team_centers: list[tuple[float, float]] = []
        for (t, _gkey), pts in sorted(grouped.items()):
            if t != team:
                continue
            team_centers.extend(cluster_points(pts, threshold=260.0))

        merged = cluster_points(team_centers, threshold=120.0)
        # Deterministic ordering (North-to-South, then West-to-East)
        merged.sort(key=lambda p: (-p[1], p[0]))
        for idx, (cx, cz) in enumerate(merged, 1):
            spawns.append(
                {
                    "id": f"T{team}-{idx}",
                    "kind": f"spawn_t{team}",
                    "x": r2(cx),
                    "z": r2(cz),
                    "radius": 80,
                    "team": team,
                }
            )
    return spawns


def extract_polygons_by_predicate(
    areas: dict[str, dict[str, Any]],
    predicate,
    apply_difficulty: bool = True,
) -> list[list[list[float]]]:
    matched: list[tuple[str, dict[str, Any]]] = []
    for name, area in areas.items():
        if predicate(name.lower(), area):
            matched.append((name, area))
    if apply_difficulty:
        matched = filter_preferred_difficulty(matched)
    matched.sort(key=lambda item: item[0].lower())
    polys: list[list[list[float]]] = []
    for _name, area in matched:
        poly = area_to_polygon(area)
        if poly:
            polys.append(poly)
    return polys


def extract_airfields_and_helipads(
    object_groups: list[tuple[dict[str, Any], str, str]],
    dynaf_specs: dict[str, tuple[list[float], list[float]]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    airfields: list[dict[str, Any]] = []
    helipads: list[dict[str, Any]] = []
    seen_af: set[tuple[int, str, int, int]] = set()
    seen_hp: set[tuple[int, bool, int, int]] = set()

    for og, _src, rank_tier in object_groups:
        name = str(og.get("name") or "")
        nl = name.lower()
        tm = og.get("tm")
        if not isinstance(tm, list) or len(tm) < 4:
            continue
        props = og.get("props") if isinstance(og.get("props"), dict) else {}
        army = props.get("army")
        if army in (1, 2):
            team = int(army)
        elif "t1_" in nl or nl.startswith("t1"):
            team = 1
        elif "t2_" in nl or nl.startswith("t2"):
            team = 2
        else:
            continue

        unit_class = str(og.get("unit_class") or "")
        ucl = unit_class.lower()

        if "airfield" in nl or ucl.startswith("dynaf_"):
            tier = rank_tier if rank_tier in ("low", "mid") else ("mid" if "3000" in ucl else "low")
            spec = dynaf_specs.get(ucl)
            if spec is not None:
                sx, sz = transform_point_tm(tm, spec[0])
                ex, ez = transform_point_tm(tm, spec[1])
                cx = 0.5 * (sx + ex)
                cz = 0.5 * (sz + ez)
                dx = ex - sx
                dz = ez - sz
                length = math.hypot(dx, dz)
                # Yaw: 0 = North (+Z), +pi/2 = East (+X)
                yaw = math.atan2(dx, dz)
            else:
                cx, cz = float(tm[3][0]), float(tm[3][2])
                # Local runway takeoff direction is -tm[0]
                dx, dz = -float(tm[0][0]), -float(tm[0][2])
                yaw = math.atan2(dx, dz)
                m_len = re.search(r"_(\d{4})(?:_|$)", ucl)
                length = float(m_len.group(1)) if m_len else 1800.0

            key = (team, tier, round(cx), round(cz))
            if key not in seen_af:
                seen_af.add(key)
                airfields.append(
                    {
                        "id": name or f"t{team}_airfield",
                        "team": team,
                        "x": r2(cx),
                        "z": r2(cz),
                        "yaw": r4(yaw),
                        "length": r2(length),
                        "rank_tier": tier,
                    }
                )
        elif "helipad" in nl or "dynhelipad" in ucl:
            cx, cz = float(tm[3][0]), float(tm[3][2])
            far = "far" in nl or "farspawn" in nl
            key = (team, far, round(cx), round(cz))
            if key not in seen_hp:
                seen_hp.add(key)
                helipads.append(
                    {
                        "id": name or f"t{team}_helipad",
                        "team": team,
                        "x": r2(cx),
                        "z": r2(cz),
                        "far": far,
                    }
                )

    airfields.sort(key=lambda a: (a["rank_tier"], a["team"], a["id"]))
    helipads.sort(key=lambda h: (h["team"], h["far"], h["id"]))
    return airfields, helipads


def build_missions_catalog(mis_root: Path, aces_root: Path) -> dict[str, dict[str, Any]]:
    file_index = build_case_insensitive_index(mis_root)
    dynaf_specs = load_dynaf_specs(aces_root)
    json_cache: dict[Path, Any] = {}

    tanks_root = mis_root / "gamedata" / "missions" / "cta" / "tanks"
    missions: dict[str, dict[str, Any]] = {}

    for map_dir in sorted(tanks_root.iterdir()):
        if not map_dir.is_dir():
            continue
        for mission_path in sorted(map_dir.glob("*.blkx")):
            if mission_path.name.lower().startswith("template_"):
                continue

            root_data, areas, object_groups = resolve_mission_tree(
                mission_path, mis_root, file_index, json_cache
            )
            ms = (root_data.get("mission_settings") or {}).get("mission") or {}
            level_raw = str(ms.get("level") or "")
            if not level_raw:
                continue
            level_id = level_raw.replace("\\", "/").split("/")[-1]
            if level_id.lower().endswith(".bin"):
                level_id = level_id[:-4]

            rel_no_ext = mission_path.relative_to(mis_root).with_suffix("").as_posix().lower()
            mode_kind = detect_mode_kind(mission_path.stem.lower())
            use_alt = bool(ms.get("useAlternativeMapCoord", False))

            capture_zones = extract_capture_zones(areas, mode_kind)
            spawns = extract_spawns(areas)

            battle_area = extract_polygons_by_predicate(
                areas,
                lambda nl, _a: (
                    ("battle_area" in nl or "battlearea" in nl)
                    and "exclude" not in nl
                    and not nl.startswith("briefing")
                    and not nl.startswith("fake_")
                ),
                apply_difficulty=True,
            )
            exclude_areas = extract_polygons_by_predicate(
                areas,
                lambda nl, _a: "exclude" in nl and "battle" in nl and not nl.startswith("briefing"),
                apply_difficulty=False,
            )
            kill_areas = extract_polygons_by_predicate(
                areas,
                lambda nl, _a: ("killarea" in nl or "kill_area" in nl) and not nl.startswith("briefing"),
                apply_difficulty=True,
            )
            airfields, helipads = extract_airfields_and_helipads(object_groups, dynaf_specs)
            submap_label = SUBMAP_LABELS_RU.get(map_dir.name.lower(), "")
            battle_area_span = compute_battle_area_span(battle_area)

            entry: dict[str, Any] = {
                "level_id": level_id,
                "mission_file": rel_no_ext,
                "mode_kind": mode_kind,
                "use_alt_map_coord": use_alt,
                "capture_zones": capture_zones,
                "spawns": spawns,
                "battle_area": battle_area,
                "exclude_areas": exclude_areas,
                "kill_areas": kill_areas,
                "airfields": airfields,
                "helipads": helipads,
            }
            if submap_label:
                entry["submap_label"] = submap_label
            if battle_area_span > 0:
                entry["battle_area_span"] = battle_area_span

            missions[rel_no_ext] = entry

    by_level: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for rel_no_ext, entry in missions.items():
        stem_lower = rel_no_ext.rsplit("/", 1)[-1]
        by_level.setdefault(entry["level_id"], []).append((stem_lower, entry))

    for items in by_level.values():
        std_spans = [
            entry.get("battle_area_span", 0.0)
            for stem_lower, entry in items
            if entry.get("battle_area_span", 0.0) > 0
            and entry["mode_kind"] in ("dom", "bttl", "conq")
            and not stem_lower.startswith(("aaa_", "ctf_"))
            and "dbttl" not in stem_lower
            and "aslt" not in stem_lower
        ]
        base_span = min(std_spans) if std_spans else 0.0

        for _stem_lower, entry in items:
            span = entry.get("battle_area_span", 0.0)
            sub_label = entry.get("submap_label", "")
            is_large = (
                (span >= 2800 and base_span > 0 and span >= base_span * 1.25)
                or (sub_label != "" and span >= 3000)
            )
            if is_large:
                entry["is_large_layout"] = True

    return missions


def write_json(path: Path, payload: Any, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    else:
        text = json.dumps(payload, indent=2, ensure_ascii=False)
    path.write_text(text + "\n", encoding="utf-8")


def main() -> int:
    char_root = find_vromfs_root("char")
    aces_root = find_vromfs_root("aces")
    mis_root = find_vromfs_root("mis")

    print("1/4 Building vehicles_catalog.json ...")
    vehicles = build_vehicles_catalog(char_root)
    write_json(CATALOG_DIR / "vehicles_catalog.json", vehicles, compact=False)
    print(f"    -> {len(vehicles)} vehicles written to data/catalog/vehicles_catalog.json")

    print("2/4 Building vehicles_br.json ...")
    vehicles_br = build_vehicles_br_catalog(char_root)
    write_json(CATALOG_DIR / "vehicles_br.json", vehicles_br, compact=True)
    print(f"    -> {len(vehicles_br)} vehicles BR written to data/catalog/vehicles_br.json")

    print("3/4 Building levels_catalog.json ...")
    levels = build_levels_catalog(aces_root, CATALOG_DIR / "map_index.json")
    write_json(CATALOG_DIR / "levels_catalog.json", levels, compact=False)
    print(f"    -> {len(levels)} levels written to data/catalog/levels_catalog.json")

    print("4/4 Building missions_catalog.json ...")
    missions = build_missions_catalog(mis_root, aces_root)
    write_json(CATALOG_DIR / "missions_catalog.json", missions, compact=True)
    print(f"    -> {len(missions)} missions written to data/catalog/missions_catalog.json")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
