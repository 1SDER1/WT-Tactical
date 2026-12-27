import type { ProjectilePoint, ProjectileTrack } from '../types/api';

const MAX_WORLD_COORD = 120000;
const MIN_ALT_OFFSET = -250;
const MAX_ALT_OFFSET = 30000;
const MAX_GAP_DT = 3.5;
const MAX_GAP_DIST = 3000;
const MAX_SPEED_MPS = 2600;
const REVERSAL_MIN_DT = 1.0;
const REVERSAL_MIN_DIST = 1500;
const REVERSAL_MIN_COS = -0.2;

function isValidProjectilePoint(pt: ProjectilePoint, groundBaseY: number): boolean {
  return (
    Number.isFinite(pt.t) &&
    Number.isFinite(pt.x) &&
    Number.isFinite(pt.y) &&
    Number.isFinite(pt.z) &&
    Math.abs(pt.x) < MAX_WORLD_COORD &&
    Math.abs(pt.z) < MAX_WORLD_COORD &&
    pt.y >= groundBaseY + MIN_ALT_OFFSET &&
    pt.y <= groundBaseY + MAX_ALT_OFFSET
  );
}

/**
 * Truncates corrupted projectile trajectory tails (underground dives, huge teleports,
 * supersonic Mach > 7.5 spikes, or sharp unphysical reversals) while preserving valid
 * high-speed BVR missile curves.
 */
export function sanitizeProjectilePoints(
  rawPts: ProjectilePoint[],
  groundBaseY = 0
): ProjectilePoint[] {
  if (!rawPts || rawPts.length < 2) return [];

  const p0 = rawPts[0];
  if (!isValidProjectilePoint(p0, groundBaseY)) return [];

  const clean: ProjectilePoint[] = [p0];

  for (let i = 1; i < rawPts.length; i++) {
    const pt = rawPts[i];
    if (!isValidProjectilePoint(pt, groundBaseY)) break;

    const prev = clean[clean.length - 1];
    const dt = pt.t - prev.t;
    if (dt < -0.05) continue;

    const dx = pt.x - prev.x;
    const dy = pt.y - prev.y;
    const dz = pt.z - prev.z;
    const dist = Math.hypot(dx, dy, dz);

    if (dt > MAX_GAP_DT && dist > MAX_GAP_DIST) break;
    if (dt > 0.05 && dist / dt > MAX_SPEED_MPS) break;
    if (dt <= 0.05 && dist > REVERSAL_MIN_DIST) break;

    if (clean.length >= 2 && dt > REVERSAL_MIN_DT && dist > REVERSAL_MIN_DIST) {
      const prevPrev = clean[clean.length - 2];
      const v1x = prev.x - prevPrev.x;
      const v1y = prev.y - prevPrev.y;
      const v1z = prev.z - prevPrev.z;
      const len1 = Math.hypot(v1x, v1y, v1z);
      if (len1 > 1e-3 && dist > 1e-3) {
        const cosAngle = (v1x * dx + v1y * dy + v1z * dz) / (len1 * dist);
        if (cosAngle < REVERSAL_MIN_COS) break;
      }
    }

    clean.push(pt);
  }

  return clean.length >= 2 ? clean : [];
}

/**
 * Returns the effective end timestamp of a projectile based on its sanitized points,
 * preventing frozen in-flight markers or inflated flight durations when corrupted tails
 * were truncated.
 */
export function getEffectiveProjectileEndT(
  proj: ProjectileTrack,
  cleanPts: ProjectilePoint[]
): number {
  return cleanPts.length > 0 ? cleanPts[cleanPts.length - 1].t : proj.end_t;
}
