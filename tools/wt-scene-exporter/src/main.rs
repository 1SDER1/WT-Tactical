use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use rewrite_bridge::{AssetKind, Image, Model, Node, Provider, SceneModel};
use serde::Serialize;
use wt_unpack::bridge::WarThunder;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        bail!("usage:\n  wt-scene-exporter level <game_dir> <level_id> <out_dir> [--min-x X --min-z Z --max-x X --max-z Z]\n  wt-scene-exporter vehicle <game_dir> <vehicle_id> <out_dir>");
    }
    match args[0].as_str() {
        "level" => cmd_level(&args[1..]),
        "vehicle" => cmd_vehicle(&args[1..]),
        "list-vehicles" => cmd_list_vehicles(&args[1..]),
        other => bail!("unknown subcommand: {other}"),
    }
}

fn cmd_list_vehicles(args: &[String]) -> Result<()> {
    if args.is_empty() {
        bail!("usage: wt-scene-exporter list-vehicles <game_dir> [filter]");
    }
    let wt = WarThunder::new(&args[0]);
    let filter = args.get(1).map(|s| s.as_str()).unwrap_or("");
    let mut items = wt.list(filter).map_err(|e| anyhow!("{e}"))?;
    items.retain(|a| a.kind == AssetKind::Vehicle);
    for a in items.iter().take(60) {
        println!("{}  ({})", a.id, a.name);
    }
    println!("total matched: {}", items.len());
    Ok(())
}

// ============================================================================
// Math helpers
// ============================================================================

fn quat_mul(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

fn quat_rot(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    let u = [q[0], q[1], q[2]];
    let uv = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ];
    let uuv = [
        u[1] * uv[2] - u[2] * uv[1],
        u[2] * uv[0] - u[0] * uv[2],
        u[0] * uv[1] - u[1] * uv[0],
    ];
    [
        v[0] + 2.0 * (q[3] * uv[0] + uuv[0]),
        v[1] + 2.0 * (q[3] * uv[1] + uuv[1]),
        v[2] + 2.0 * (q[3] * uv[2] + uuv[2]),
    ]
}

fn quat_norm(q: [f32; 4]) -> [f32; 4] {
    let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if l < 1e-8 {
        [0.0, 0.0, 0.0, 1.0]
    } else {
        [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
    }
}

fn vec3_norm(v: [f32; 3]) -> [f32; 3] {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if l < 1e-8 {
        [0.0, 1.0, 0.0]
    } else {
        [v[0] / l, v[1] / l, v[2] / l]
    }
}

#[derive(Clone, Copy)]
struct WorldTr {
    t: [f32; 3],
    r: [f32; 4],
    s: [f32; 3],
}

impl WorldTr {
    const ID: Self = Self {
        t: [0.0; 3],
        r: [0.0, 0.0, 0.0, 1.0],
        s: [1.0; 3],
    };
    fn apply_point(&self, p: [f32; 3]) -> [f32; 3] {
        let sp = [p[0] * self.s[0], p[1] * self.s[1], p[2] * self.s[2]];
        let rp = quat_rot(self.r, sp);
        [rp[0] + self.t[0], rp[1] + self.t[1], rp[2] + self.t[2]]
    }
    fn apply_dir(&self, n: [f32; 3]) -> [f32; 3] {
        vec3_norm(quat_rot(self.r, n))
    }
    fn combine(parent: Self, child: &Node) -> Self {
        let st = [
            child.translation[0] * parent.s[0],
            child.translation[1] * parent.s[1],
            child.translation[2] * parent.s[2],
        ];
        let rt = quat_rot(parent.r, st);
        Self {
            t: [parent.t[0] + rt[0], parent.t[1] + rt[1], parent.t[2] + rt[2]],
            r: quat_norm(quat_mul(parent.r, child.rotation)),
            s: [
                parent.s[0] * child.scale[0],
                parent.s[1] * child.scale[1],
                parent.s[2] * child.scale[2],
            ],
        }
    }
}

fn compute_world_nodes(nodes: &[Node]) -> Vec<WorldTr> {
    let mut out = vec![WorldTr::ID; nodes.len()];
    for (i, n) in nodes.iter().enumerate() {
        let p = match n.parent {
            Some(pi) if pi < i => out[pi],
            _ => WorldTr::ID,
        };
        out[i] = WorldTr::combine(p, n);
    }
    out
}

fn sample_tex_srgb(img: Option<&Image>, uv: [f32; 2], factor: [f32; 4]) -> [u8; 3] {
    let (mut r, mut g, mut b) = (factor[0].clamp(0.0, 1.0), factor[1].clamp(0.0, 1.0), factor[2].clamp(0.0, 1.0));
    if let Some(tex) = img {
        if tex.width > 0 && tex.height > 0 && tex.rgba.len() >= (tex.width * tex.height * 4) as usize {
            let u = uv[0].rem_euclid(1.0);
            let v = uv[1].rem_euclid(1.0);
            let x = ((u * (tex.width - 1) as f32).round() as u32).min(tex.width - 1);
            let y = ((v * (tex.height - 1) as f32).round() as u32).min(tex.height - 1);
            let off = ((y * tex.width + x) * 4) as usize;
            r *= tex.rgba[off] as f32 / 255.0;
            g *= tex.rgba[off + 1] as f32 / 255.0;
            b *= tex.rgba[off + 2] as f32 / 255.0;
        }
    }
    [
        (r.clamp(0.0, 1.0) * 255.0).round() as u8,
        (g.clamp(0.0, 1.0) * 255.0).round() as u8,
        (b.clamp(0.0, 1.0) * 255.0).round() as u8,
    ]
}

// ============================================================================
// Fast spatial vertex-grid clustering simplifier (keeps WebGL at 60 FPS!)
// ============================================================================

fn decimate_colored_mesh(
    positions: Vec<f32>,
    normals: Vec<f32>,
    colors: Vec<u8>,
    indices: Vec<u32>,
    cell: f32,
) -> (Vec<f32>, Vec<f32>, Vec<u8>, Vec<u32>) {
    if indices.len() / 3 <= 400 || cell <= 0.0 {
        return (positions, normals, colors, indices);
    }
    let inv = 1.0 / cell;
    let vcount = positions.len() / 3;
    let mut grid: HashMap<(i32, i32, i32), u32> = HashMap::with_capacity(vcount / 2);
    let mut remap: Vec<u32> = vec![0; vcount];
    let mut acc_p: Vec<[f64; 3]> = Vec::new();
    let mut acc_n: Vec<[f64; 3]> = Vec::new();
    let mut acc_c: Vec<[f64; 3]> = Vec::new();
    let mut acc_w: Vec<f64> = Vec::new();

    for i in 0..vcount {
        let px = positions[i * 3];
        let py = positions[i * 3 + 1];
        let pz = positions[i * 3 + 2];
        let key = (
            (px * inv).round() as i32,
            (py * inv).round() as i32,
            (pz * inv).round() as i32,
        );
        let ni = if let Some(&existing) = grid.get(&key) {
            existing as usize
        } else {
            let idx = acc_w.len();
            grid.insert(key, idx as u32);
            acc_p.push([0.0; 3]);
            acc_n.push([0.0; 3]);
            acc_c.push([0.0; 3]);
            acc_w.push(0.0);
            idx
        };
        remap[i] = ni as u32;
        acc_p[ni][0] += px as f64;
        acc_p[ni][1] += py as f64;
        acc_p[ni][2] += pz as f64;
        acc_n[ni][0] += normals[i * 3] as f64;
        acc_n[ni][1] += normals[i * 3 + 1] as f64;
        acc_n[ni][2] += normals[i * 3 + 2] as f64;
        acc_c[ni][0] += colors[i * 3] as f64;
        acc_c[ni][1] += colors[i * 3 + 1] as f64;
        acc_c[ni][2] += colors[i * 3 + 2] as f64;
        acc_w[ni] += 1.0;
    }

    let mut out_idx = Vec::with_capacity(indices.len() / 2);
    for tri in indices.chunks_exact(3) {
        let a = remap[tri[0] as usize];
        let b = remap[tri[1] as usize];
        let c = remap[tri[2] as usize];
        if a != b && b != c && c != a {
            out_idx.push(a);
            out_idx.push(b);
            out_idx.push(c);
        }
    }
    if out_idx.len() < 3 {
        return (positions, normals, colors, indices);
    }

    let n_new = acc_w.len();
    let mut out_p = Vec::with_capacity(n_new * 3);
    let mut out_n = Vec::with_capacity(n_new * 3);
    let mut out_c = Vec::with_capacity(n_new * 3);
    for i in 0..n_new {
        let inv_w = 1.0 / acc_w[i].max(1.0);
        out_p.push((acc_p[i][0] * inv_w) as f32);
        out_p.push((acc_p[i][1] * inv_w) as f32);
        out_p.push((acc_p[i][2] * inv_w) as f32);
        let n = vec3_norm([acc_n[i][0] as f32, acc_n[i][1] as f32, acc_n[i][2] as f32]);
        out_n.extend_from_slice(&n);
        out_c.push((acc_c[i][0] * inv_w).clamp(0.0, 255.0).round() as u8);
        out_c.push((acc_c[i][1] * inv_w).clamp(0.0, 255.0).round() as u8);
        out_c.push((acc_c[i][2] * inv_w).clamp(0.0, 255.0).round() as u8);
    }
    (out_p, out_n, out_c, out_idx)
}

fn decimate_uv_bucket(
    positions: Vec<f32>,
    normals: Vec<f32>,
    uvs: Vec<f32>,
    indices: Vec<u32>,
    cell: f32,
) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>) {
    if indices.len() / 3 <= 1200 || cell <= 0.0 {
        return (positions, normals, uvs, indices);
    }
    let inv = 1.0 / cell;
    let vcount = positions.len() / 3;
    // Key includes coarse UV bucket so texture seams never stretch
    let mut grid: HashMap<(i32, i32, i32, i16, i16), u32> = HashMap::with_capacity(vcount / 2);
    let mut remap: Vec<u32> = vec![0; vcount];
    let mut acc_p: Vec<[f64; 3]> = Vec::new();
    let mut acc_n: Vec<[f64; 3]> = Vec::new();
    let mut acc_u: Vec<[f64; 2]> = Vec::new();
    let mut acc_w: Vec<f64> = Vec::new();

    for i in 0..vcount {
        let px = positions[i * 3];
        let py = positions[i * 3 + 1];
        let pz = positions[i * 3 + 2];
        let u = uvs[i * 2];
        let v = uvs[i * 2 + 1];
        let key = (
            (px * inv).round() as i32,
            (py * inv).round() as i32,
            (pz * inv).round() as i32,
            (u * 12.0).floor().clamp(-30000.0, 30000.0) as i16,
            (v * 12.0).floor().clamp(-30000.0, 30000.0) as i16,
        );
        let ni = if let Some(&existing) = grid.get(&key) {
            existing as usize
        } else {
            let idx = acc_w.len();
            grid.insert(key, idx as u32);
            acc_p.push([0.0; 3]);
            acc_n.push([0.0; 3]);
            acc_u.push([0.0; 2]);
            acc_w.push(0.0);
            idx
        };
        remap[i] = ni as u32;
        acc_p[ni][0] += px as f64;
        acc_p[ni][1] += py as f64;
        acc_p[ni][2] += pz as f64;
        acc_n[ni][0] += normals[i * 3] as f64;
        acc_n[ni][1] += normals[i * 3 + 1] as f64;
        acc_n[ni][2] += normals[i * 3 + 2] as f64;
        acc_u[ni][0] += u as f64;
        acc_u[ni][1] += v as f64;
        acc_w[ni] += 1.0;
    }

    let mut out_idx = Vec::with_capacity(indices.len() / 2);
    for tri in indices.chunks_exact(3) {
        let a = remap[tri[0] as usize];
        let b = remap[tri[1] as usize];
        let c = remap[tri[2] as usize];
        if a != b && b != c && c != a {
            out_idx.push(a);
            out_idx.push(b);
            out_idx.push(c);
        }
    }
    if out_idx.len() < 3 {
        return (positions, normals, uvs, indices);
    }

    let n_new = acc_w.len();
    let mut out_p = Vec::with_capacity(n_new * 3);
    let mut out_n = Vec::with_capacity(n_new * 3);
    let mut out_u = Vec::with_capacity(n_new * 2);
    for i in 0..n_new {
        let inv_w = 1.0 / acc_w[i].max(1.0);
        out_p.push((acc_p[i][0] * inv_w) as f32);
        out_p.push((acc_p[i][1] * inv_w) as f32);
        out_p.push((acc_p[i][2] * inv_w) as f32);
        let n = vec3_norm([acc_n[i][0] as f32, acc_n[i][1] as f32, acc_n[i][2] as f32]);
        out_n.extend_from_slice(&n);
        out_u.push((acc_u[i][0] * inv_w) as f32);
        out_u.push((acc_u[i][1] * inv_w) as f32);
    }
    (out_p, out_n, out_u, out_idx)
}

// ============================================================================
// LEVEL EXPORTER -> WTSC v1 binary + high-res HM2 heightmap.json + meta.json
// ============================================================================

#[derive(Serialize)]
struct SceneExportMeta {
    level_id: String,
    models_count: usize,
    instances_count: usize,
    unique_triangles: usize,
    drawn_triangles: usize,
    water_level: Option<f32>,
    bounds: [f32; 4], // [minX, minZ, maxX, maxZ] Dagor meters
}

#[derive(Serialize)]
struct HeightmapJson {
    level_id: String,
    source: String,
    raw_source: String,
    detail: bool,
    cols: usize,
    rows: usize,
    bounds: HeightmapBounds,
    min_height: f32,
    max_height: f32,
    water: Vec<Vec<[f32; 2]>>,
    heights_u16_b64: String,
}

#[derive(Serialize)]
struct HeightmapBounds {
    map_min: [f32; 2],
    map_max: [f32; 2],
    grid_steps: [f32; 2],
}

fn cmd_level(args: &[String]) -> Result<()> {
    if args.len() < 3 {
        bail!("usage: wt-scene-exporter level <game_dir> <level_id> <out_dir> [--min-x X --min-z Z --max-x X --max-z Z]");
    }
    let game_dir = PathBuf::from(&args[0]);
    let level_id = args[1].trim().to_lowercase();
    let out_dir = PathBuf::from(&args[2]);

    let mut req_min_x: Option<f32> = None;
    let mut req_min_z: Option<f32> = None;
    let mut req_max_x: Option<f32> = None;
    let mut req_max_z: Option<f32> = None;

    let mut i = 3;
    while i + 1 < args.len() {
        match args[i].as_str() {
            "--min-x" => req_min_x = args[i + 1].parse().ok(),
            "--min-z" => req_min_z = args[i + 1].parse().ok(),
            "--max-x" => req_max_x = args[i + 1].parse().ok(),
            "--max-z" => req_max_z = args[i + 1].parse().ok(),
            _ => {}
        }
        i += 2;
    }

    fs::create_dir_all(&out_dir).context("create out_dir")?;

    let wt = WarThunder::new(&game_dir);
    let scene_key = format!("levels/{level_id}.bin");
    let scene = wt
        .load_scene(&scene_key)
        .map_err(|e| anyhow!("load_scene({scene_key}): {e}"))?;

    // Check water level from water model if present
    let mut water_level: Option<f32> = None;
    for inst in &scene.instances {
        if let Some(SceneModel::Inline(m)) = scene.models.get(inst.model) {
            if m.name == "water" {
                let wy = inst.transform.translation[1]
                    + m.meshes
                        .first()
                        .and_then(|mm| mm.positions.first())
                        .map(|p| p[1])
                        .unwrap_or(0.0);
                water_level = Some(wy);
                break;
            }
        }
    }

    // Determine Dagor XZ filter box (default from HM2/terrain or requested tank bounds + 350m pad)
    // Remember rewrite-bridge coords: bridge (x_b, y_b, z_b) = Dagor (z_d, y_d, x_d).
    let (mut min_x, mut min_z, mut max_x, mut max_z) = match (req_min_x, req_min_z, req_max_x, req_max_z) {
        (Some(x0), Some(z0), Some(x1), Some(z1)) if x1 > x0 && z1 > z0 => (x0, z0, x1, z1),
        _ => {
            // Infer from terrain/buildings cluster if bounds not supplied
            let mut xs = Vec::new();
            let mut zs = Vec::new();
            for inst in &scene.instances {
                if let Some(SceneModel::Inline(m)) = scene.models.get(inst.model) {
                    if m.name != "terrain" && m.name != "water" {
                        xs.push(inst.transform.translation[2]); // x_dagor = z_bridge
                        zs.push(inst.transform.translation[0]); // z_dagor = x_bridge
                    }
                }
            }
            if xs.len() >= 10 {
                xs.sort_by(|a, b| a.total_cmp(b));
                zs.sort_by(|a, b| a.total_cmp(b));
                let lo = xs.len() / 20;
                let hi = (xs.len() * 19) / 20;
                (xs[lo], zs[lo], xs[hi], zs[hi])
            } else {
                (-2048.0, -2048.0, 2048.0, 2048.0)
            }
        }
    };
    let pad = 350.0f32;
    let fmin_x = min_x - pad;
    let fmax_x = max_x + pad;
    let fmin_z = min_z - pad;
    let fmax_z = max_z + pad;

    // 1. Sample terrain models inside [min_x..max_x] x [min_z..max_z] into a crisp 160x160 heightmap.json
    if let Some(hm) = build_heightmap_from_terrain(&scene, &level_id, min_x, min_z, max_x, max_z, 160) {
        let hm_json = serde_json::to_vec(&hm)?;
        fs::write(out_dir.join("heightmap.json"), hm_json)?;
    }

    // 2. Measure every non-terrain/non-water model's bounding radius & bake compact vertex-colored geometry
    struct BakedModel {
        name: String,
        positions: Vec<f32>,
        normals: Vec<f32>,
        colors: Vec<u8>,
        indices: Vec<u32>,
    }

    let mut model_radii: Vec<f32> = vec![0.0; scene.models.len()];
    let mut model_heights: Vec<f32> = vec![0.0; scene.models.len()];
    let mut model_eligible: Vec<bool> = vec![false; scene.models.len()];

    for (mi, sm) in scene.models.iter().enumerate() {
        let SceneModel::Inline(m) = sm else { continue };
        if m.name == "terrain" || m.name == "water" {
            continue;
        }
        let low = m.name.to_lowercase();
        // Skip microscopic clutter / decals / sleepers / shutters that bloat draw count without helping tactical readability
        if low.contains("sleeper")
            || low.contains("shutter")
            || low.contains("decal")
            || low.contains("pavement_border")
            || low.contains("trash")
            || low.contains("flower")
            || low.contains("grass")
            || low.contains("weed")
            || low.contains("twig")
            || low.contains("pebble")
            || low.contains("rail_")
        {
            continue;
        }
        let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
        let mut tris = 0usize;
        for mesh in &m.meshes {
            tris += mesh.indices.len() / 3;
            for p in &mesh.positions {
                for k in 0..3 {
                    lo[k] = lo[k].min(p[k]);
                    hi[k] = hi[k].max(p[k]);
                }
            }
        }
        if tris == 0 || lo[0] > hi[0] {
            continue;
        }
        let dx = hi[0] - lo[0];
        let dy = hi[1] - lo[1];
        let dz = hi[2] - lo[2];
        let rad = 0.5 * (dx * dx + dy * dy + dz * dz).sqrt();
        // Keep real buildings, walls, rocks, bridges, towers, and medium/large trees (>= 1.8 m radius & >= 1.2 m tall)
        if rad >= 1.8 && dy >= 1.2 {
            model_radii[mi] = rad;
            model_heights[mi] = dy;
            model_eligible[mi] = true;
        }
    }

    // Collect filtered instances in the tank battlefield area, prioritizing larger structures (buildings/bridges/trees)
    struct OutInst {
        orig_model: usize,
        priority: f32,
        tx: f32, // Dagor X
        ty: f32, // Dagor Y
        tz: f32, // Dagor Z
        q: [f32; 4], // Quaternion in WT Tactical Three.js space (+90 deg Y applied)
        s: [f32; 3],
    }

    // +90 deg rotation around +Y: converts bridge (x_b=z_d, y_b=y_d, z_b=x_d) -> Three.js (x3=+x_d, y3=+y_d, z3=-z_d)
    let q_y90 = [0.0f32, std::f32::consts::FRAC_1_SQRT_2, 0.0, std::f32::consts::FRAC_1_SQRT_2];

    let mut raw_instances: Vec<OutInst> = Vec::new();
    for inst in &scene.instances {
        if inst.model >= scene.models.len() || !model_eligible[inst.model] {
            continue;
        }
        let tr = &inst.transform;
        let x_d = tr.translation[2];
        let y_d = tr.translation[1];
        let z_d = tr.translation[0];
        if !x_d.is_finite() || !y_d.is_finite() || !z_d.is_finite() {
            continue;
        }
        if x_d < fmin_x || x_d > fmax_x || z_d < fmin_z || z_d > fmax_z {
            continue;
        }
        let max_s = tr.scale[0].abs().max(tr.scale[1].abs()).max(tr.scale[2].abs());
        if max_s < 0.05 || max_s > 100.0 {
            continue;
        }
        let world_rad = model_radii[inst.model] * max_s;
        if world_rad < 1.6 {
            continue;
        }
        // Check if it's a building/structure for higher priority over small bushes
        let is_building = match &scene.models[inst.model] {
            SceneModel::Inline(m) => {
                let l = m.name.to_lowercase();
                l.contains("house")
                    || l.contains("build")
                    || l.contains("church")
                    || l.contains("barn")
                    || l.contains("factory")
                    || l.contains("bridge")
                    || l.contains("tower")
                    || l.contains("bunker")
                    || l.contains("castle")
                    || l.contains("hangar")
                    || l.contains("ruin")
                    || l.contains("wall")
            }
            _ => false,
        };
        let prio = world_rad + if is_building { 80.0 } else { 0.0 };
        let q_three = quat_norm(quat_mul(q_y90, tr.rotation));
        raw_instances.push(OutInst {
            orig_model: inst.model,
            priority: prio,
            tx: x_d,
            ty: y_d,
            tz: z_d,
            q: q_three,
            s: tr.scale,
        });
    }

    // Cap total instances to keep WebGL silky 60 FPS while preserving all buildings & major trees
    const MAX_INSTANCES: usize = 14000;
    if raw_instances.len() > MAX_INSTANCES {
        raw_instances.sort_by(|a, b| b.priority.total_cmp(&a.priority));
        raw_instances.truncate(MAX_INSTANCES);
    }

    // Count surviving instances per model so heavily-instanced props (cliffs/bushes/fences)
    // decimate harder while unique buildings stay sharp.
    let mut inst_counts: HashMap<usize, usize> = HashMap::new();
    for inst in &raw_instances {
        *inst_counts.entry(inst.orig_model).or_insert(0) += 1;
    }

    // Bake only models actually referenced by surviving instances
    let mut orig_to_out: HashMap<usize, u32> = HashMap::new();
    let mut baked_models: Vec<BakedModel> = Vec::new();
    let mut unique_triangles = 0usize;
    let mut drawn_triangles = 0usize;

    for inst in &raw_instances {
        if orig_to_out.contains_key(&inst.orig_model) {
            continue;
        }
        let SceneModel::Inline(m) = &scene.models[inst.orig_model] else { continue };
        let world_nodes = compute_world_nodes(&m.nodes);

        let mut positions = Vec::new();
        let mut normals = Vec::new();
        let mut colors = Vec::new();
        let mut indices = Vec::new();

        for mesh in &m.meshes {
            let mat = m.materials.get(mesh.material);
            let tex = mat.and_then(|mm| mm.base_color.as_ref());
            let factor = mat.map(|mm| mm.base_color_factor).unwrap_or([0.75, 0.75, 0.75, 1.0]);
            let node_tr = world_nodes.get(mesh.node).copied().unwrap_or(WorldTr::ID);
            let vbase = (positions.len() / 3) as u32;

            for (vi, p) in mesh.positions.iter().enumerate() {
                let wp = node_tr.apply_point(*p);
                let n = mesh.normals.get(vi).copied().unwrap_or([0.0, 1.0, 0.0]);
                let wn = node_tr.apply_dir(n);
                let uv = mesh.uvs.get(vi).copied().unwrap_or([0.0, 0.0]);
                let rgb = sample_tex_srgb(tex, uv, factor);

                positions.push(wp[0]);
                positions.push(wp[1]);
                positions.push(wp[2]);
                normals.push(wn[0]);
                normals.push(wn[1]);
                normals.push(wn[2]);
                colors.push(rgb[0]);
                colors.push(rgb[1]);
                colors.push(rgb[2]);
            }
            for &idx in &mesh.indices {
                indices.push(vbase + idx);
            }
        }
        if indices.len() < 3 {
            continue;
        }
        // Decimate dense props/buildings cleanly for fast WebGL download & 60 FPS instancing
        let rad = model_radii[inst.orig_model];
        let tri_cnt = indices.len() / 3;
        let copies = inst_counts.get(&inst.orig_model).copied().unwrap_or(1);
        let low_name = m.name.to_lowercase();
        let is_cliff_or_foliage = low_name.contains("cliff")
            || low_name.contains("rock")
            || low_name.contains("bush")
            || low_name.contains("tree")
            || low_name.contains("fence")
            || low_name.contains("pile");
        let cell = if is_cliff_or_foliage && rad > 35.0 && tri_cnt > 1200 {
            (rad * 0.065).clamp(1.2, 4.5)
        } else if is_cliff_or_foliage && copies >= 60 && tri_cnt > 250 {
            (rad * 0.11).clamp(0.38, 1.8)
        } else if tri_cnt > 2000 {
            (rad * 0.065).clamp(0.35, 1.35)
        } else if tri_cnt > 500 {
            (rad * 0.04).clamp(0.22, 0.65)
        } else {
            0.0
        };
        let (positions, normals, colors, indices) =
            decimate_colored_mesh(positions, normals, colors, indices, cell);

        let out_idx = baked_models.len() as u32;
        orig_to_out.insert(inst.orig_model, out_idx);
        unique_triangles += indices.len() / 3;
        baked_models.push(BakedModel {
            name: m.name.clone(),
            positions,
            normals,
            colors,
            indices,
        });
    }

    let final_instances: Vec<(u32, &OutInst)> = raw_instances
        .iter()
        .filter_map(|inst| orig_to_out.get(&inst.orig_model).map(|&mid| (mid, inst)))
        .collect();

    for (mid, _) in &final_instances {
        drawn_triangles += baked_models[*mid as usize].indices.len() / 3;
    }

    // Write compact WTSC v1 binary
    let mut buf: Vec<u8> = Vec::with_capacity(4 * 1024 * 1024);
    buf.extend_from_slice(b"WTSC");
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&water_level.unwrap_or(0.0).to_le_bytes());
    buf.extend_from_slice(&(if water_level.is_some() { 1u32 } else { 0u32 }).to_le_bytes());
    buf.extend_from_slice(&(baked_models.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(final_instances.len() as u32).to_le_bytes());

    for bm in &baked_models {
        let nb = bm.name.as_bytes();
        let nlen = nb.len().min(255) as u16;
        buf.extend_from_slice(&nlen.to_le_bytes());
        buf.extend_from_slice(&nb[..nlen as usize]);
        let vcount = (bm.positions.len() / 3) as u32;
        let icount = bm.indices.len() as u32;
        buf.extend_from_slice(&vcount.to_le_bytes());
        buf.extend_from_slice(&icount.to_le_bytes());
        for &f in &bm.positions {
            buf.extend_from_slice(&f.to_le_bytes());
        }
        for &f in &bm.normals {
            buf.extend_from_slice(&f.to_le_bytes());
        }
        buf.extend_from_slice(&bm.colors);
        for &idx in &bm.indices {
            buf.extend_from_slice(&idx.to_le_bytes());
        }
    }

    for (mid, inst) in &final_instances {
        buf.extend_from_slice(&mid.to_le_bytes());
        for &f in &[
            inst.tx, inst.ty, inst.tz, inst.q[0], inst.q[1], inst.q[2], inst.q[3], inst.s[0],
            inst.s[1], inst.s[2],
        ] {
            buf.extend_from_slice(&f.to_le_bytes());
        }
    }

    let wtsc_path = out_dir.join("scene.wtsc");
    fs::write(&wtsc_path, &buf)?;

    if min_x > max_x {
        std::mem::swap(&mut min_x, &mut max_x);
    }
    if min_z > max_z {
        std::mem::swap(&mut min_z, &mut max_z);
    }

    let meta = SceneExportMeta {
        level_id: level_id.clone(),
        models_count: baked_models.len(),
        instances_count: final_instances.len(),
        unique_triangles,
        drawn_triangles,
        water_level,
        bounds: [min_x, min_z, max_x, max_z],
    };
    fs::write(out_dir.join("meta.json"), serde_json::to_vec_pretty(&meta)?)?;

    println!(
        "Exported level {level_id}: {} models, {} instances, {} unique tris ({} drawn), {:.2} MB -> {}",
        baked_models.len(),
        final_instances.len(),
        unique_triangles,
        drawn_triangles,
        buf.len() as f64 / (1024.0 * 1024.0),
        wtsc_path.display()
    );
    Ok(())
}

fn build_heightmap_from_terrain(
    scene: &rewrite_bridge::Scene,
    level_id: &str,
    min_x: f32,
    min_z: f32,
    max_x: f32,
    max_z: f32,
    grid: usize,
) -> Option<HeightmapJson> {
    let span_x = (max_x - min_x).max(1.0);
    let span_z = (max_z - min_z).max(1.0);
    let n = grid * grid;
    let mut sum = vec![0.0f64; n];
    let mut wt = vec![0.0f64; n];
    let mut obs_min = f32::INFINITY;
    let mut obs_max = f32::NEG_INFINITY;

    for inst in &scene.instances {
        let Some(SceneModel::Inline(m)) = scene.models.get(inst.model) else { continue };
        if m.name != "terrain" {
            continue;
        }
        let t = &inst.transform;
        for mesh in &m.meshes {
            for p in &mesh.positions {
                let sp = [p[0] * t.scale[0], p[1] * t.scale[1], p[2] * t.scale[2]];
                let rp = quat_rot(t.rotation, sp);
                let bx = rp[0] + t.translation[0];
                let by = rp[1] + t.translation[1];
                let bz = rp[2] + t.translation[2];
                // Dagor X = bz, Dagor Z = bx
                let x = bz;
                let z = bx;
                if x < min_x || x > max_x || z < min_z || z > max_z || !by.is_finite() {
                    continue;
                }
                let gx = (((x - min_x) / span_x) * (grid - 1) as f32).round() as usize;
                let gz = (((z - min_z) / span_z) * (grid - 1) as f32).round() as usize;
                let idx = gz.min(grid - 1) * grid + gx.min(grid - 1);
                sum[idx] += by as f64;
                wt[idx] += 1.0;
                if by < obs_min {
                    obs_min = by;
                }
                if by > obs_max {
                    obs_max = by;
                }
            }
        }
    }

    if !obs_min.is_finite() || !obs_max.is_finite() {
        return None;
    }

    let mut heights = vec![0.0f32; n];
    let mut known = vec![false; n];
    let mut rem = 0usize;
    for i in 0..n {
        if wt[i] > 0.0 {
            heights[i] = (sum[i] / wt[i]) as f32;
            known[i] = true;
        } else {
            rem += 1;
        }
    }

    // Dilation fill for any sparse cells
    let mut tmp = heights.clone();
    let mut kc = known.clone();
    let mut kn = known.clone();
    let mut guard = 0;
    while rem > 0 && guard < grid * 2 {
        guard += 1;
        let mut changed = 0;
        for r in 0..grid {
            let ro = r * grid;
            for c in 0..grid {
                let idx = ro + c;
                if kc[idx] {
                    tmp[idx] = heights[idx];
                    kn[idx] = true;
                    continue;
                }
                let mut acc = 0.0f32;
                let mut cnt = 0;
                if c > 0 && kc[idx - 1] {
                    acc += heights[idx - 1];
                    cnt += 1;
                }
                if c + 1 < grid && kc[idx + 1] {
                    acc += heights[idx + 1];
                    cnt += 1;
                }
                if r > 0 && kc[idx - grid] {
                    acc += heights[idx - grid];
                    cnt += 1;
                }
                if r + 1 < grid && kc[idx + grid] {
                    acc += heights[idx + grid];
                    cnt += 1;
                }
                if cnt > 0 {
                    tmp[idx] = acc / cnt as f32;
                    kn[idx] = true;
                    changed += 1;
                    rem -= 1;
                } else {
                    kn[idx] = false;
                }
            }
        }
        std::mem::swap(&mut heights, &mut tmp);
        std::mem::swap(&mut kc, &mut kn);
        if changed == 0 {
            break;
        }
    }

    let hspan = (obs_max - obs_min).max(1e-4);
    let mut raw_u16 = Vec::with_capacity(n * 2);
    for &h in &heights {
        let q = (((h - obs_min) / hspan).clamp(0.0, 1.0) * 65535.0).round() as u16;
        raw_u16.extend_from_slice(&q.to_le_bytes());
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(raw_u16);
    Some(HeightmapJson {
        level_id: level_id.to_string(),
        source: "wt_unpack_hm2".to_string(),
        raw_source: "hm2_game".to_string(),
        detail: true,
        cols: grid,
        rows: grid,
        bounds: HeightmapBounds {
            map_min: [min_x, min_z],
            map_max: [max_x, max_z],
            grid_steps: [(span_x / 10.0).round(), (span_z / 10.0).round()],
        },
        min_height: (obs_min * 1000.0).round() / 1000.0,
        max_height: (obs_max * 1000.0).round() / 1000.0,
        water: Vec::new(),
        heights_u16_b64: b64,
    })
}

// ============================================================================
// VEHICLE EXPORTER -> Self-contained GLB (glTF 2.0) with hull + turret nodes
// ============================================================================

fn normalize_veh_key(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect()
}

fn strip_nation_prefix(s: &str) -> &str {
    for p in &[
        "ussr_", "germ_", "usa_", "us_", "uk_", "jp_", "cn_", "it_", "fr_", "sw_", "il_",
    ] {
        if let Some(rest) = s.strip_prefix(p) {
            return rest;
        }
    }
    s
}

fn resolve_vehicle_asset_id(wt: &WarThunder, raw_id: &str) -> Result<String> {
    let want = normalize_veh_key(raw_id);
    let want_no_nation = strip_nation_prefix(&want).to_string();
    let mut items = wt.list("").map_err(|e| anyhow!("{e}"))?;
    items.retain(|a| a.kind == AssetKind::Vehicle);

    // 1. Exact full asset id match
    if let Some(a) = items.iter().find(|a| a.id.eq_ignore_ascii_case(raw_id)) {
        return Ok(a.id.clone());
    }
    // 2. Exact .grp stem match (e.g. tanks/ussr_t_80u.grp:t_80u)
    for a in &items {
        if let Some((path, model_name)) = a.id.split_once(':') {
            let stem = Path::new(path)
                .file_stem()
                .and_then(|s| s.to_str())
                .map(normalize_veh_key)
                .unwrap_or_default();
            let mn = normalize_veh_key(model_name);
            if stem == want || mn == want || mn == want_no_nation {
                return Ok(a.id.clone());
            }
        }
    }
    // 3. Best substring match on model name or stem (prefer shortest extra length)
    let mut best: Option<(usize, String)> = None;
    for a in &items {
        let low_id = normalize_veh_key(&a.id);
        let mn = a
            .id
            .split_once(':')
            .map(|(_, m)| normalize_veh_key(m))
            .unwrap_or_else(|| low_id.clone());
        let matched = (!want_no_nation.is_empty() && (mn.contains(&want_no_nation) || want_no_nation.contains(&mn)))
            || low_id.contains(&want);
        if matched && mn.len() >= 3 {
            let diff = mn.len().abs_diff(want_no_nation.len());
            if best.as_ref().map(|(d, _)| diff < *d).unwrap_or(true) {
                best = Some((diff, a.id.clone()));
            }
        }
    }
    best.map(|(_, id)| id)
        .ok_or_else(|| anyhow!("vehicle '{raw_id}' not found in game assets"))
}

fn collect_descendants(nodes: &[Node], root: usize) -> HashSet<usize> {
    let mut set = HashSet::new();
    set.insert(root);
    let mut changed = true;
    while changed {
        changed = false;
        for (i, n) in nodes.iter().enumerate() {
            if !set.contains(&i) {
                if let Some(p) = n.parent {
                    if set.contains(&p) {
                        set.insert(i);
                        changed = true;
                    }
                }
            }
        }
    }
    set
}

fn downscale_rgba(img: &Image, max_dim: u32) -> (u32, u32, Vec<u8>) {
    let sw = img.width.max(1);
    let sh = img.height.max(1);
    if sw <= max_dim && sh <= max_dim {
        return (sw, sh, img.rgba.clone());
    }
    let scale = (max_dim as f32 / sw.max(sh) as f32).min(1.0);
    let dw = ((sw as f32 * scale).round() as u32).max(1);
    let dh = ((sh as f32 * scale).round() as u32).max(1);
    let mut out = vec![0u8; (dw * dh * 4) as usize];
    for y in 0..dh {
        let sy = ((y as f32 + 0.5) * (sh as f32 / dh as f32)).floor() as u32;
        let sy = sy.min(sh - 1);
        for x in 0..dw {
            let sx = ((x as f32 + 0.5) * (sw as f32 / dw as f32)).floor() as u32;
            let sx = sx.min(sw - 1);
            let si = ((sy * sw + sx) * 4) as usize;
            let di = ((y * dw + x) * 4) as usize;
            out[di..di + 4].copy_from_slice(&img.rgba[si..si + 4]);
        }
    }
    (dw, dh, out)
}

fn encode_png_rgba(w: u32, h: u32, rgba: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header()?;
        writer.write_image_data(rgba)?;
    }
    Ok(out)
}

fn cmd_vehicle(args: &[String]) -> Result<()> {
    if args.len() < 3 {
        bail!("usage: wt-scene-exporter vehicle <game_dir> <vehicle_id> <out_dir>");
    }
    let game_dir = PathBuf::from(&args[0]);
    let raw_id = &args[1];
    let out_dir = PathBuf::from(&args[2]);
    fs::create_dir_all(&out_dir).context("create out_dir")?;

    let wt = WarThunder::new(&game_dir);
    let asset_id = resolve_vehicle_asset_id(&wt, raw_id)?;
    let anim = wt
        .load_animated(&asset_id)
        .map_err(|e| anyhow!("load_animated({asset_id}): {e}"))?;
    let model: &Model = &anim.model;
    let world_nodes = compute_world_nodes(&model.nodes);

    // Find turret node (if any) via bridge socket
    let turret_node = anim.socket("turret").map(|s| s.node);
    let turret_set = turret_node
        .map(|tn| collect_descendants(&model.nodes, tn))
        .unwrap_or_default();
    let turret_pivot_bridge = turret_node
        .and_then(|tn| world_nodes.get(tn))
        .map(|wt| wt.t)
        .unwrap_or([0.0, 0.0, 0.0]);

    // Convert rewrite-bridge vehicle coords (+Z forward, +Y up) -> WT Tactical local (-Z forward, +Y up)
    // Pure 180 deg rotation around +Y: (x, y, z) -> (-x, y, -z) (det=+1, preserves CCW winding!)
    let to_wt_pt = |p: [f32; 3]| -> [f32; 3] { [-p[0], p[1], -p[2]] };
    let to_wt_dir = |n: [f32; 3]| -> [f32; 3] { [-n[0], n[1], -n[2]] };
    let turret_pivot_wt = to_wt_pt(turret_pivot_bridge);

    // Group meshes into (is_turret, material_idx) buckets so draw calls stay tiny!
    struct Bucket {
        positions: Vec<f32>,
        normals: Vec<f32>,
        uvs: Vec<f32>,
        indices: Vec<u32>,
    }
    let mut hull_buckets: HashMap<usize, Bucket> = HashMap::new();
    let mut turret_buckets: HashMap<usize, Bucket> = HashMap::new();
    let mut total_tris = 0usize;

    for mesh in &model.meshes {
        if mesh.indices.len() < 3 || mesh.positions.is_empty() {
            continue;
        }
        let is_turret = turret_set.contains(&mesh.node);
        let node_tr = world_nodes.get(mesh.node).copied().unwrap_or(WorldTr::ID);
        let target_map = if is_turret {
            &mut turret_buckets
        } else {
            &mut hull_buckets
        };
        let b = target_map.entry(mesh.material).or_insert_with(|| Bucket {
            positions: Vec::new(),
            normals: Vec::new(),
            uvs: Vec::new(),
            indices: Vec::new(),
        });
        let vbase = (b.positions.len() / 3) as u32;
        for (vi, p) in mesh.positions.iter().enumerate() {
            // Skinned meshes are already in bind-pose model space; rigid meshes use node_tr
            let wp = if mesh.skin.is_some() {
                *p
            } else {
                node_tr.apply_point(*p)
            };
            let mut q = to_wt_pt(wp);
            if is_turret {
                q[0] -= turret_pivot_wt[0];
                q[1] -= turret_pivot_wt[1];
                q[2] -= turret_pivot_wt[2];
            }
            let n = mesh.normals.get(vi).copied().unwrap_or([0.0, 1.0, 0.0]);
            let wn = if mesh.skin.is_some() {
                n
            } else {
                node_tr.apply_dir(n)
            };
            let qn = to_wt_dir(wn);
            let uv = mesh.uvs.get(vi).copied().unwrap_or([0.0, 0.0]);
            b.positions.extend_from_slice(&q);
            b.normals.extend_from_slice(&qn);
            b.uvs.extend_from_slice(&uv);
        }
        for &idx in &mesh.indices {
            b.indices.push(vbase + idx);
        }
        total_tris += mesh.indices.len() / 3;
    }

    // Simplify ultra-dense LOD 0 vehicle buckets so 32 real vehicles stay crisp at 60 FPS
    let veh_cell = if total_tris > 180_000 {
        0.13
    } else if total_tris > 60_000 {
        0.09
    } else if total_tris > 25_000 {
        0.05
    } else {
        0.0
    };
    if veh_cell > 0.0 {
        let mut new_total = 0usize;
        for b in hull_buckets.values_mut().chain(turret_buckets.values_mut()) {
            let p = std::mem::take(&mut b.positions);
            let n = std::mem::take(&mut b.normals);
            let u = std::mem::take(&mut b.uvs);
            let ix = std::mem::take(&mut b.indices);
            let (p2, n2, u2, ix2) = decimate_uv_bucket(p, n, u, ix, veh_cell);
            new_total += ix2.len() / 3;
            b.positions = p2;
            b.normals = n2;
            b.uvs = u2;
            b.indices = ix2;
        }
        total_tris = new_total;
    }

    // Build self-contained GLB (glTF 2.0 binary) with downscaled 256x256 diffuse PNGs
    let mut bin_data: Vec<u8> = Vec::with_capacity(512 * 1024);
    let mut buffer_views: Vec<serde_json::Value> = Vec::new();
    let mut accessors: Vec<serde_json::Value> = Vec::new();
    let mut images_json: Vec<serde_json::Value> = Vec::new();
    let mut textures_json: Vec<serde_json::Value> = Vec::new();
    let mut materials_json: Vec<serde_json::Value> = Vec::new();
    let mut mat_map: HashMap<usize, usize> = HashMap::new();

    let push_bytes = |bin: &mut Vec<u8>, bvs: &mut Vec<serde_json::Value>, bytes: &[u8], target: Option<u32>| -> usize {
        while bin.len() % 4 != 0 {
            bin.push(0);
        }
        let off = bin.len();
        bin.extend_from_slice(bytes);
        let idx = bvs.len();
        let mut obj = serde_json::json!({
            "buffer": 0,
            "byteOffset": off,
            "byteLength": bytes.len(),
        });
        if let Some(t) = target {
            obj["target"] = serde_json::json!(t);
        }
        bvs.push(obj);
        idx
    };

    let mut ensure_material = |orig_mat_idx: usize,
                               bin_data: &mut Vec<u8>,
                               buffer_views: &mut Vec<serde_json::Value>|
     -> Result<usize> {
        if let Some(&mapped) = mat_map.get(&orig_mat_idx) {
            return Ok(mapped);
        }
        let new_idx = materials_json.len();
        if let Some(m) = model.materials.get(orig_mat_idx) {
            let mut pbr = serde_json::json!({
                "baseColorFactor": m.base_color_factor,
                "metallicFactor": m.metallic.clamp(0.0, 0.85),
                "roughnessFactor": m.roughness.clamp(0.25, 1.0),
            });
            if let Some(img) = &m.base_color {
                let (dw, dh, rgba) = downscale_rgba(img, 256);
                let png_bytes = encode_png_rgba(dw, dh, &rgba)?;
                let bv_idx = push_bytes(bin_data, buffer_views, &png_bytes, None);
                let img_idx = images_json.len();
                images_json.push(serde_json::json!({
                    "bufferView": bv_idx,
                    "mimeType": "image/png",
                }));
                let tex_idx = textures_json.len();
                textures_json.push(serde_json::json!({ "source": img_idx }));
                pbr["baseColorTexture"] = serde_json::json!({ "index": tex_idx });
            }
            let mut mat_obj = serde_json::json!({
                "name": m.name,
                "pbrMetallicRoughness": pbr,
                "doubleSided": m.double_sided,
            });
            match m.alpha {
                rewrite_bridge::AlphaMode::Mask(c) => {
                    mat_obj["alphaMode"] = serde_json::json!("MASK");
                    mat_obj["alphaCutoff"] = serde_json::json!(c);
                }
                rewrite_bridge::AlphaMode::Blend => {
                    mat_obj["alphaMode"] = serde_json::json!("BLEND");
                }
                _ => {}
            }
            materials_json.push(mat_obj);
        } else {
            materials_json.push(serde_json::json!({
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.65, 0.68, 0.62, 1.0],
                    "metallicFactor": 0.25,
                    "roughnessFactor": 0.65,
                }
            }));
        }
        mat_map.insert(orig_mat_idx, new_idx);
        Ok(new_idx)
    };

    let mut build_primitives = |buckets: &HashMap<usize, Bucket>| -> Result<Vec<serde_json::Value>> {
        let mut prims = Vec::new();
        let mut keys: Vec<usize> = buckets.keys().copied().collect();
        keys.sort_unstable();
        for mat_idx in keys {
            let b = &buckets[&mat_idx];
            if b.indices.len() < 3 || b.positions.is_empty() {
                continue;
            }
            let gltf_mat = ensure_material(mat_idx, &mut bin_data, &mut buffer_views)?;
            let vcount = b.positions.len() / 3;

            let mut pmin = [f32::MAX; 3];
            let mut pmax = [f32::MIN; 3];
            let mut pos_bytes = Vec::with_capacity(b.positions.len() * 4);
            for chunk in b.positions.chunks_exact(3) {
                for k in 0..3 {
                    pmin[k] = pmin[k].min(chunk[k]);
                    pmax[k] = pmax[k].max(chunk[k]);
                    pos_bytes.extend_from_slice(&chunk[k].to_le_bytes());
                }
            }
            let pos_bv = push_bytes(&mut bin_data, &mut buffer_views, &pos_bytes, Some(34962));
            let pos_acc = accessors.len();
            accessors.push(serde_json::json!({
                "bufferView": pos_bv,
                "componentType": 5126,
                "count": vcount,
                "type": "VEC3",
                "min": pmin,
                "max": pmax,
            }));

            let mut norm_bytes = Vec::with_capacity(b.normals.len() * 4);
            for &f in &b.normals {
                norm_bytes.extend_from_slice(&f.to_le_bytes());
            }
            let norm_bv = push_bytes(&mut bin_data, &mut buffer_views, &norm_bytes, Some(34962));
            let norm_acc = accessors.len();
            accessors.push(serde_json::json!({
                "bufferView": norm_bv,
                "componentType": 5126,
                "count": vcount,
                "type": "VEC3",
            }));

            let mut uv_bytes = Vec::with_capacity(b.uvs.len() * 4);
            for &f in &b.uvs {
                uv_bytes.extend_from_slice(&f.to_le_bytes());
            }
            let uv_bv = push_bytes(&mut bin_data, &mut buffer_views, &uv_bytes, Some(34962));
            let uv_acc = accessors.len();
            accessors.push(serde_json::json!({
                "bufferView": uv_bv,
                "componentType": 5126,
                "count": vcount,
                "type": "VEC2",
            }));

            let mut idx_bytes = Vec::with_capacity(b.indices.len() * 4);
            for &idx in &b.indices {
                idx_bytes.extend_from_slice(&idx.to_le_bytes());
            }
            let idx_bv = push_bytes(&mut bin_data, &mut buffer_views, &idx_bytes, Some(34963));
            let idx_acc = accessors.len();
            accessors.push(serde_json::json!({
                "bufferView": idx_bv,
                "componentType": 5125,
                "count": b.indices.len(),
                "type": "SCALAR",
            }));

            prims.push(serde_json::json!({
                "attributes": {
                    "POSITION": pos_acc,
                    "NORMAL": norm_acc,
                    "TEXCOORD_0": uv_acc,
                },
                "indices": idx_acc,
                "material": gltf_mat,
            }));
        }
        Ok(prims)
    };

    let hull_prims = build_primitives(&hull_buckets)?;
    let turret_prims = build_primitives(&turret_buckets)?;

    let mut meshes_json = Vec::new();
    let mut nodes_json = Vec::new();
    let mut root_children = Vec::new();

    if !hull_prims.is_empty() {
        let mi = meshes_json.len();
        meshes_json.push(serde_json::json!({ "name": "hull_mesh", "primitives": hull_prims }));
        let ni = nodes_json.len();
        nodes_json.push(serde_json::json!({ "name": "hull", "mesh": mi }));
        root_children.push(ni);
    }
    if !turret_prims.is_empty() {
        let mi = meshes_json.len();
        meshes_json.push(serde_json::json!({ "name": "turret_mesh", "primitives": turret_prims }));
        let ni = nodes_json.len();
        nodes_json.push(serde_json::json!({
            "name": "turret",
            "mesh": mi,
            "translation": turret_pivot_wt,
        }));
        root_children.push(ni);
    }
    let root_idx = nodes_json.len();
    nodes_json.push(serde_json::json!({
        "name": "vehicle_root",
        "children": root_children,
    }));

    while bin_data.len() % 4 != 0 {
        bin_data.push(0);
    }

    let mut gltf = serde_json::json!({
        "asset": { "version": "2.0", "generator": "wt-scene-exporter" },
        "scene": 0,
        "scenes": [{ "nodes": [root_idx] }],
        "nodes": nodes_json,
        "meshes": meshes_json,
        "materials": materials_json,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{ "byteLength": bin_data.len() }],
    });
    if !images_json.is_empty() {
        gltf["images"] = serde_json::Value::Array(images_json);
    }
    if !textures_json.is_empty() {
        gltf["textures"] = serde_json::Value::Array(textures_json);
    }

    let mut json_bytes = serde_json::to_vec(&gltf)?;
    while json_bytes.len() % 4 != 0 {
        json_bytes.push(b' ');
    }

    let total_len = 12 + 8 + json_bytes.len() + 8 + bin_data.len();
    let glb_path = out_dir.join("model.glb");
    let mut f = fs::File::create(&glb_path)?;
    // GLB header
    f.write_all(b"glTF")?;
    f.write_all(&2u32.to_le_bytes())?;
    f.write_all(&(total_len as u32).to_le_bytes())?;
    // JSON chunk
    f.write_all(&(json_bytes.len() as u32).to_le_bytes())?;
    f.write_all(b"JSON")?;
    f.write_all(&json_bytes)?;
    // BIN chunk
    f.write_all(&(bin_data.len() as u32).to_le_bytes())?;
    f.write_all(b"BIN\0")?;
    f.write_all(&bin_data)?;

    println!(
        "Exported vehicle {raw_id} ({asset_id}): {total_tris} tris, has_turret={}, {:.1} KB -> {}",
        !turret_prims.is_empty(),
        total_len as f64 / 1024.0,
        glb_path.display()
    );
    Ok(())
}
