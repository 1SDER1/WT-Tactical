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
      return 'Средний танк';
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

/**
 * Draws an authentic War Thunder tactical map icon for the given vehicle class.
 *
 * Axes & Yaw convention:
 *  - hullYaw = 0 -> North (-Y on screen), clockwise positive (+pi/2 -> East +X).
 *  - Air units rotate their silhouette to hullYaw.
 *  - Ground units stay upright for instant class readability and draw a crisp heading tick.
 */
export function drawVehicleIconCanvas(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  vehicleClass: VehicleClass,
  color: string,
  hullYaw: number | null,
  isTarget: boolean
): void {
  ctx.save();

  // Target player unmistakable bright gold halo ring
  if (isTarget) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#f59e0b';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(sx, sy, 15.5, 0, Math.PI * 2);
    ctx.lineWidth = 0.9;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
    ctx.stroke();
    ctx.restore();
  }

  const isAir = isAirVehicleClass(vehicleClass);
  const scale = isTarget ? 1.18 : 1.0;

  // Ground / ship heading tick pointing along exact screen unit vector (sin(yaw), -cos(yaw))
  if (!isAir && hullYaw != null) {
    const dx = Math.sin(hullYaw);
    const dy = -Math.cos(hullYaw);
    const tickLen = isTarget ? 14 : 11;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx * tickLen, sy + dy * tickLen);
    ctx.strokeStyle = '#090d14';
    ctx.lineWidth = isTarget ? 3.8 : 3.2;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx * tickLen, sy + dy * tickLen);
    ctx.strokeStyle = isTarget ? '#fef08a' : '#f8fafc';
    ctx.lineWidth = isTarget ? 2.0 : 1.5;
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
  ctx.strokeStyle = '#090d14';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  switch (vehicleClass) {
    case 'light_tank': {
      // Classic WT light tank: sleek thin horizontal bar
      ctx.beginPath();
      ctx.rect(-7, -2.2, 14, 4.4);
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'medium_tank': {
      // Classic WT medium tank: main horizontal bar + single thinner top bar
      ctx.beginPath();
      ctx.rect(-7, -0.3, 14, 3.8);
      ctx.rect(-4.6, -4.1, 9.2, 2.3);
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'heavy_tank': {
      // Classic WT heavy tank: bold double-bar / heavy cross-reinforced horizontal bar
      ctx.beginPath();
      ctx.rect(-7.4, -2.2, 14.8, 4.4);
      ctx.rect(-2.3, -5.6, 4.6, 11.2);
      ctx.stroke();
      ctx.fill();
      // Crisp horizontal reinforcement bar across center
      ctx.beginPath();
      ctx.rect(-7.4, -2.2, 14.8, 4.4);
      ctx.fill();
      break;
    }

    case 'spg': {
      // Classic WT SPG / Tank Destroyer: bold hollow upward chevron (^)
      ctx.beginPath();
      ctx.moveTo(-7.2, 4.6);
      ctx.lineTo(0, -5.4);
      ctx.lineTo(7.2, 4.6);
      ctx.lineTo(4.0, 4.6);
      ctx.lineTo(0, -1.1);
      ctx.lineTo(-4.0, 4.6);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'spaa': {
      // Classic WT SPAA: twin vertical parallel bars with base bar
      ctx.beginPath();
      ctx.rect(-5.4, -5.6, 2.8, 10.6);
      ctx.rect(2.6, -5.6, 2.8, 10.6);
      ctx.rect(-6.4, 2.8, 12.8, 2.6);
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'fighter': {
      // Sleek WT fighter jet/plane silhouette (nose pointing -Y = North)
      ctx.beginPath();
      ctx.moveTo(0, -9.2); // sharp nose
      ctx.lineTo(1.7, -3.2);
      ctx.lineTo(8.4, 1.4); // starboard swept wing
      ctx.lineTo(8.4, 3.3);
      ctx.lineTo(1.8, 1.8);
      ctx.lineTo(1.4, 6.2);
      ctx.lineTo(4.0, 8.2); // tailplane right
      ctx.lineTo(4.0, 9.4);
      ctx.lineTo(0, 8.2);
      ctx.lineTo(-4.0, 9.4); // tailplane left
      ctx.lineTo(-4.0, 8.2);
      ctx.lineTo(-1.4, 6.2);
      ctx.lineTo(-1.8, 1.8);
      ctx.lineTo(-8.4, 3.3);
      ctx.lineTo(-8.4, 1.4); // port swept wing
      ctx.lineTo(-1.7, -3.2);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'attacker': {
      // Broader strike aircraft silhouette with heavy wings
      ctx.beginPath();
      ctx.moveTo(0, -9.2);
      ctx.lineTo(2.1, -3.8);
      ctx.lineTo(9.4, -0.8);
      ctx.lineTo(9.4, 2.5);
      ctx.lineTo(2.4, 2.0);
      ctx.lineTo(1.8, 6.2);
      ctx.lineTo(4.8, 7.8);
      ctx.lineTo(4.8, 9.4);
      ctx.lineTo(0, 8.4);
      ctx.lineTo(-4.8, 9.4);
      ctx.lineTo(-4.8, 7.8);
      ctx.lineTo(-1.8, 6.2);
      ctx.lineTo(-2.4, 2.0);
      ctx.lineTo(-9.4, 2.5);
      ctx.lineTo(-9.4, -0.8);
      ctx.lineTo(-2.1, -3.8);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'bomber': {
      // Heavy multi-engine bomber silhouette with wide wings & engine pods
      ctx.beginPath();
      ctx.moveTo(0, -9.8);
      ctx.lineTo(2.0, -4.6);
      // Right wing + engine nacelles
      ctx.lineTo(3.8, -4.4);
      ctx.lineTo(3.8, -5.8);
      ctx.lineTo(5.4, -5.8);
      ctx.lineTo(5.4, -3.8);
      ctx.lineTo(11.2, -1.8);
      ctx.lineTo(11.2, 1.4);
      ctx.lineTo(2.1, 1.8);
      ctx.lineTo(1.8, 6.8);
      ctx.lineTo(5.6, 8.2);
      ctx.lineTo(5.6, 9.8);
      ctx.lineTo(0, 8.8);
      ctx.lineTo(-5.6, 9.8);
      ctx.lineTo(-5.6, 8.2);
      ctx.lineTo(-1.8, 6.8);
      ctx.lineTo(-2.1, 1.8);
      ctx.lineTo(-11.2, 1.4);
      ctx.lineTo(-11.2, -1.8);
      ctx.lineTo(-5.4, -3.8);
      ctx.lineTo(-5.4, -5.8);
      ctx.lineTo(-3.8, -5.8);
      ctx.lineTo(-3.8, -4.4);
      ctx.lineTo(-2.0, -4.6);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }

    case 'helicopter': {
      // Helicopter body + tail boom + crisp X rotor blades
      ctx.beginPath();
      ctx.ellipse(0, -1.5, 2.8, 4.6, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fill();

      // Tail boom & horizontal stabilizer
      ctx.beginPath();
      ctx.moveTo(0, 2.5);
      ctx.lineTo(0, 8.8);
      ctx.moveTo(-3.2, 7.6);
      ctx.lineTo(3.2, 7.6);
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = '#090d14';
      ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = color;
      ctx.stroke();

      // X rotor blades
      ctx.beginPath();
      ctx.moveTo(-7.2, -8.2);
      ctx.lineTo(7.2, 5.2);
      ctx.moveTo(7.2, -8.2);
      ctx.lineTo(-7.2, 5.2);
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = '#090d14';
      ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = isTarget ? '#fef08a' : '#f8fafc';
      ctx.stroke();
      break;
    }

    case 'ship': {
      // Sharp naval hull diamond silhouette
      ctx.beginPath();
      ctx.moveTo(0, -8.4);
      ctx.lineTo(4.2, -1.2);
      ctx.lineTo(3.2, 7.4);
      ctx.lineTo(0, 8.6);
      ctx.lineTo(-3.2, 7.4);
      ctx.lineTo(-4.2, -1.2);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      break;
    }
  }

  ctx.restore();
}
