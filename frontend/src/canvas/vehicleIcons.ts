import type { VehicleClass } from '../types/api';

const VALID_CLASSES = new Set<VehicleClass>([
  'light_tank',
  'medium_tank',
  'heavy_tank',
  'spg',
  'spaa',
  'fighter',
  'attacker',
  'bomber',
  'helicopter',
  'ship',
]);

export function normalizeVehicleClass(raw?: string | null): VehicleClass {
  if (!raw) return 'medium_tank';
  const k = raw.trim().toLowerCase();
  if (VALID_CLASSES.has(k as VehicleClass)) {
    return k as VehicleClass;
  }
  if (k.includes('light')) return 'light_tank';
  if (k.includes('heavy')) return 'heavy_tank';
  if (k.includes('spg') || k.includes('tank_destroyer') || k.includes('td')) return 'spg';
  if (k.includes('spaa') || k.includes('aa')) return 'spaa';
  if (k.includes('heli')) return 'helicopter';
  if (k.includes('bomb')) return 'bomber';
  if (k.includes('attack') || k.includes('assault') || k.includes('strike')) return 'attacker';
  if (k.includes('fight') || k.includes('air') || k.includes('jet') || k.includes('plane')) return 'fighter';
  if (k.includes('ship') || k.includes('boat') || k.includes('naval')) return 'ship';
  return 'medium_tank';
}

export function isAirVehicleClass(vc: VehicleClass): boolean {
  return vc === 'fighter' || vc === 'attacker' || vc === 'bomber' || vc === 'helicopter';
}

export function getVehicleClassLabelRu(vc: VehicleClass): string {
  switch (vc) {
    case 'light_tank':
      return 'Лёгкий танк';
    case 'medium_tank':
      return 'Средний танк / ОБТ';
    case 'heavy_tank':
      return 'Тяжёлый танк';
    case 'spg':
      return 'ПТ-САУ / САУ';
    case 'spaa':
      return 'ЗСУ';
    case 'fighter':
      return 'Истребитель';
    case 'attacker':
      return 'Штурмовик';
    case 'bomber':
      return 'Бомбардировщик';
    case 'helicopter':
      return 'Вертолёт';
    case 'ship':
      return 'Корабль';
  }
}

export function getWreckColor(isTarget: boolean, isAlly: boolean): string {
  if (isTarget) return '#784c0e';
  if (isAlly) return '#1e4263';
  return '#691c22';
}

/**
 * Draws authentic War Thunder in-game tactical vehicle class icons:
 *  - light_tank  : sleek flat horizontal bar (━)
 *  - medium_tank : horizontal bar with two track blocks underneath on both sides ([‾‾‾])
 *  - heavy_tank  : bold horizontal bar + two bottom track blocks + central turret block on top
 *  - spg (TD)    : low hull base with angled casemate/barrel pointing up-right
 *  - spaa        : low hull base with two tall parallel vertical AA barrels pointing straight up
 *  - fighter / attacker / bomber / helicopter : crisp WT air silhouettes rotated to hullYaw
 *
 * When `isWreck` is true, renders a darkened, muted silhouette for destroyed vehicles.
 */
export function drawVehicleIconCanvas(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  vehicleClass: VehicleClass,
  color: string,
  hullYaw: number | null,
  isTarget: boolean,
  isWreck = false
): void {
  ctx.save();

  if (isWreck) {
    ctx.globalAlpha = 0.78;
  }

  // Target player unmistakable bright gold halo ring (only when alive)
  if (isTarget && !isWreck) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, 13.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.20)';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#f59e0b';
    ctx.stroke();
    ctx.restore();
  }

  const isAir = isAirVehicleClass(vehicleClass);
  const scale = isWreck ? 0.92 : isTarget ? 1.18 : 1.0;

  // Ground / ship heading tick pointing along exact screen unit vector (sin(yaw), -cos(yaw))
  if (!isAir && !isWreck && hullYaw != null) {
    const dx = Math.sin(hullYaw);
    const dy = -Math.cos(hullYaw);
    const tickLen = isTarget ? 13.5 : 10.5;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx * tickLen, sy + dy * tickLen);
    ctx.strokeStyle = '#070b11';
    ctx.lineWidth = isTarget ? 3.6 : 3.0;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx * tickLen, sy + dy * tickLen);
    ctx.strokeStyle = isTarget ? '#fef08a' : '#f8fafc';
    ctx.lineWidth = isTarget ? 1.8 : 1.4;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();
  }

  ctx.translate(sx, sy);
  ctx.scale(scale, scale);

  if (isAir && hullYaw != null) {
    ctx.rotate(hullYaw);
  }

  ctx.fillStyle = color;
  ctx.strokeStyle = isWreck ? '#04060a' : '#080c12';
  ctx.lineWidth = isWreck ? 1.8 : 2.1;
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'butt';

  switch (vehicleClass) {
    case 'light_tank': {
      // Official WT Light Tank: flat single horizontal bar (low-profile hull)
      ctx.beginPath();
      ctx.rect(-7.5, -2.0, 15, 4.0);
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'medium_tank': {
      // Official WT Medium Tank / MBT: horizontal hull bar with track blocks underneath both ends ([‾‾‾])
      ctx.beginPath();
      ctx.moveTo(-7.5, -2.6);
      ctx.lineTo(7.5, -2.6);
      ctx.lineTo(7.5, 3.6);
      ctx.lineTo(3.8, 3.6);
      ctx.lineTo(3.8, 1.0);
      ctx.lineTo(-3.8, 1.0);
      ctx.lineTo(-3.8, 3.6);
      ctx.lineTo(-7.5, 3.6);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'heavy_tank': {
      // Official WT Heavy Tank: thick horizontal hull + side tracks below + central turret block on top
      ctx.beginPath();
      ctx.moveTo(-3.2, -5.6);
      ctx.lineTo(3.2, -5.6);
      ctx.lineTo(3.2, -2.2);
      ctx.lineTo(8.0, -2.2);
      ctx.lineTo(8.0, 4.2);
      ctx.lineTo(3.8, 4.2);
      ctx.lineTo(3.8, 1.4);
      ctx.lineTo(-3.8, 1.4);
      ctx.lineTo(-3.8, 4.2);
      ctx.lineTo(-8.0, 4.2);
      ctx.lineTo(-8.0, -2.2);
      ctx.lineTo(-3.2, -2.2);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'spg': {
      // Official WT Tank Destroyer / SPG: flat low hull base + single angled casemate/barrel pointing up-right
      ctx.beginPath();
      ctx.moveTo(-7.6, 3.4);
      ctx.lineTo(-7.6, 0.4);
      ctx.lineTo(-1.2, 0.4);
      ctx.lineTo(5.6, -5.8);
      ctx.lineTo(7.4, -3.9);
      ctx.lineTo(2.4, 0.4);
      ctx.lineTo(7.6, 0.4);
      ctx.lineTo(7.6, 3.4);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'spaa': {
      // Official WT SPAA: low hull base + twin parallel vertical AA gun barrels pointing straight up
      ctx.beginPath();
      ctx.moveTo(-7.4, 4.0);
      ctx.lineTo(-7.4, 1.0);
      ctx.lineTo(-4.2, 1.0);
      ctx.lineTo(-4.2, -5.8);
      ctx.lineTo(-1.4, -5.8);
      ctx.lineTo(-1.4, 1.0);
      ctx.lineTo(1.4, 1.0);
      ctx.lineTo(1.4, -5.8);
      ctx.lineTo(4.2, -5.8);
      ctx.lineTo(4.2, 1.0);
      ctx.lineTo(7.4, 1.0);
      ctx.lineTo(7.4, 4.0);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'fighter': {
      // Official WT Fighter: sharp swept-wing arrow silhouette
      ctx.beginPath();
      ctx.moveTo(0, -9.5);
      ctx.lineTo(1.6, -3.0);
      ctx.lineTo(8.5, 1.6);
      ctx.lineTo(8.5, 3.4);
      ctx.lineTo(1.6, 1.6);
      ctx.lineTo(1.2, 6.4);
      ctx.lineTo(3.8, 8.2);
      ctx.lineTo(3.8, 9.5);
      ctx.lineTo(0, 8.2);
      ctx.lineTo(-3.8, 9.5);
      ctx.lineTo(-3.8, 8.2);
      ctx.lineTo(-1.2, 6.4);
      ctx.lineTo(-1.6, 1.6);
      ctx.lineTo(-8.5, 3.4);
      ctx.lineTo(-8.5, 1.6);
      ctx.lineTo(-1.6, -3.0);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'attacker': {
      // Official WT Strike Aircraft: wide straight-winged assault plane
      ctx.beginPath();
      ctx.moveTo(0, -9.2);
      ctx.lineTo(2.0, -3.4);
      ctx.lineTo(9.4, -1.2);
      ctx.lineTo(9.4, 2.0);
      ctx.lineTo(2.2, 1.8);
      ctx.lineTo(1.6, 6.4);
      ctx.lineTo(4.8, 7.8);
      ctx.lineTo(4.8, 9.4);
      ctx.lineTo(0, 8.2);
      ctx.lineTo(-4.8, 9.4);
      ctx.lineTo(-4.8, 7.8);
      ctx.lineTo(-1.6, 6.4);
      ctx.lineTo(-2.2, 1.8);
      ctx.lineTo(-9.4, 2.0);
      ctx.lineTo(-9.4, -1.2);
      ctx.lineTo(-2.0, -3.4);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'bomber': {
      // Official WT Bomber: broad multi-engine wing span with nacelles
      ctx.beginPath();
      ctx.moveTo(0, -9.5);
      ctx.lineTo(2.0, -4.4);
      ctx.lineTo(4.0, -4.0);
      ctx.lineTo(4.0, -5.8);
      ctx.lineTo(5.6, -5.8);
      ctx.lineTo(5.6, -3.6);
      ctx.lineTo(10.5, -1.6);
      ctx.lineTo(10.5, 1.6);
      ctx.lineTo(2.0, 2.0);
      ctx.lineTo(1.6, 6.8);
      ctx.lineTo(5.8, 8.4);
      ctx.lineTo(5.8, 9.8);
      ctx.lineTo(0, 8.8);
      ctx.lineTo(-5.8, 9.8);
      ctx.lineTo(-5.8, 8.4);
      ctx.lineTo(-1.6, 6.8);
      ctx.lineTo(-2.0, 2.0);
      ctx.lineTo(-10.5, 1.6);
      ctx.lineTo(-10.5, -1.6);
      ctx.lineTo(-5.6, -3.6);
      ctx.lineTo(-5.6, -5.8);
      ctx.lineTo(-4.0, -5.8);
      ctx.lineTo(-4.0, -4.0);
      ctx.lineTo(-2.0, -4.4);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'helicopter': {
      // Official WT Helicopter: narrow fuselage + tail + crisp rotor blades in team color
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(-7.2, -7.8);
      ctx.lineTo(7.2, 5.2);
      ctx.moveTo(7.2, -7.8);
      ctx.lineTo(-7.2, 5.2);
      ctx.strokeStyle = isWreck ? '#04060a' : '#080c12';
      ctx.lineWidth = 3.4;
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.7;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, -6.2);
      ctx.lineTo(2.4, -2.0);
      ctx.lineTo(1.8, 2.5);
      ctx.lineTo(1.0, 8.4);
      ctx.lineTo(3.4, 8.4);
      ctx.lineTo(3.4, 9.6);
      ctx.lineTo(-3.4, 9.6);
      ctx.lineTo(-3.4, 8.4);
      ctx.lineTo(-1.0, 8.4);
      ctx.lineTo(-1.8, 2.5);
      ctx.lineTo(-2.4, -2.0);
      ctx.closePath();
      ctx.strokeStyle = isWreck ? '#04060a' : '#080c12';
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.fill();
      ctx.restore();
      break;
    }

    case 'ship': {
      ctx.beginPath();
      ctx.moveTo(0, -8.8);
      ctx.lineTo(4.2, -1.4);
      ctx.lineTo(3.2, 7.4);
      ctx.lineTo(0, 8.8);
      ctx.lineTo(-3.2, 7.4);
      ctx.lineTo(-4.2, -1.4);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }
  }

  ctx.restore();
}
