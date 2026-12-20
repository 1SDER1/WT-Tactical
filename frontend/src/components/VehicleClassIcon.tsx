import { getVehicleClassLabelRu, normalizeVehicleClass } from '../canvas/vehicleIcons';
import type { VehicleClass } from '../types/api';

interface VehicleClassIconProps {
  vehicleClass?: VehicleClass | string;
  color: string;
  size?: number;
}

export function VehicleClassIcon({ vehicleClass, color, size = 16 }: VehicleClassIconProps) {
  const vc = normalizeVehicleClass(vehicleClass);
  const label = getVehicleClassLabelRu(vc);

  return (
    <svg
      width={size}
      height={size}
      viewBox="-12 -12 24 24"
      className="vehicle-class-svg"
      aria-label={label}
      role="img"
    >
      <title>{label}</title>
      {vc === 'light_tank' && (
        <rect
          x="-8.5"
          y="-2.4"
          width="17"
          height="4.8"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.5"
        />
      )}
      {vc === 'medium_tank' && (
        <polygon
          points="-8.5,-3 8.5,-3 8.5,4.2 4.2,4.2 4.2,1.2 -4.2,1.2 -4.2,4.2 -8.5,4.2"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.5"
        />
      )}
      {vc === 'heavy_tank' && (
        <polygon
          points="-3.6,-6.5 3.6,-6.5 3.6,-2.5 9,-2.5 9,4.8 4.2,4.8 4.2,1.6 -4.2,1.6 -4.2,4.8 -9,4.8 -9,-2.5 -3.6,-2.5"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.4"
        />
      )}
      {vc === 'spg' && (
        <polygon
          points="-8.5,4 -8.5,0.5 -1.4,0.5 6.4,-6.6 8.4,-4.4 2.7,0.5 8.5,0.5 8.5,4"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.4"
        />
      )}
      {vc === 'spaa' && (
        <polygon
          points="-8.4,4.6 -8.4,1.2 -4.8,1.2 -4.8,-6.8 -1.6,-6.8 -1.6,1.2 1.6,1.2 1.6,-6.8 4.8,-6.8 4.8,1.2 8.4,1.2 8.4,4.6"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.4"
        />
      )}
      {vc === 'fighter' && (
        <polygon
          points="0,-7.5 7.5,0 0,7.5 -7.5,0"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.5"
        />
      )}
      {vc === 'attacker' && (
        <polygon
          points="0,-5.4 9.2,0 0,5.4 -9.2,0"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.5"
        />
      )}
      {vc === 'bomber' && (
        <polygon
          points="-6.6,-6.6 6.6,-6.6 6.6,-0.5 0,7.3 -6.6,-0.5"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.5"
        />
      )}
      {vc === 'helicopter' && (
        <g>
          <line x1="-7.6" y1="-6.6" x2="7.6" y2="-6.6" stroke="#090d14" strokeWidth="3.4" />
          <line x1="0" y1="-6.6" x2="0" y2="-3.6" stroke="#090d14" strokeWidth="3.2" />
          <line x1="-7.6" y1="-6.6" x2="7.6" y2="-6.6" stroke={color} strokeWidth="2.0" />
          <line x1="0" y1="-6.6" x2="0" y2="-3.6" stroke={color} strokeWidth="2.0" />
          <polygon
            points="0,-3.7 5.4,1.4 0,6.6 -5.4,1.4"
            fill={color}
            stroke="#090d14"
            strokeWidth="1.4"
          />
        </g>
      )}
      {vc === 'ship' && (
        <polygon
          points="0,-9.5 4.8,-1.5 3.6,8 0,9.5 -3.6,8 -4.8,-1.5"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.5"
        />
      )}
    </svg>
  );
}
