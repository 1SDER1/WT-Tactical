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
          points="0,-10 1.8,-3.4 9.2,1.8 9.2,3.8 1.8,1.8 1.4,7 4.2,8.8 4.2,10.2 0,9 -4.2,10.2 -4.2,8.8 -1.4,7 -1.8,1.8 -9.2,3.8 -9.2,1.8 -1.8,-3.4"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.3"
        />
      )}
      {vc === 'attacker' && (
        <polygon
          points="0,-10 2.2,-3.8 10.2,-1.2 10.2,2.4 2.4,2 1.8,7 5.2,8.6 5.2,10.2 0,9 -5.2,10.2 -5.2,8.6 -1.8,7 -2.4,2 -10.2,2.4 -10.2,-1.2 -2.2,-3.8"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.3"
        />
      )}
      {vc === 'bomber' && (
        <polygon
          points="0,-10.2 2.2,-4.8 4.4,-4.5 4.4,-6.2 6,-6.2 6,-4 11,-2 11,1.6 2.2,2 1.8,7.2 6,8.8 6,10.2 0,9.2 -6,10.2 -6,8.8 -1.8,7.2 -2.2,2 -11,1.6 -11,-2 -6,-4 -6,-6.2 -4.4,-6.2 -4.4,-4.5 -2.2,-4.8"
          fill={color}
          stroke="#080c12"
          strokeWidth="1.3"
        />
      )}
      {vc === 'helicopter' && (
        <g>
          <line x1="-8" y1="-8.5" x2="8" y2="5.5" stroke={color} strokeWidth="2.0" strokeLinecap="round" />
          <line x1="8" y1="-8.5" x2="-8" y2="5.5" stroke={color} strokeWidth="2.0" strokeLinecap="round" />
          <polygon
            points="0,-6.8 2.6,-2 2,2.8 1.2,9 3.8,9 3.8,10.2 -3.8,10.2 -3.8,9 -1.2,9 -2,2.8 -2.6,-2"
            fill={color}
            stroke="#080c12"
            strokeWidth="1.3"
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
