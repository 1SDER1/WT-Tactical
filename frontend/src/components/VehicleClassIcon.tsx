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
          y="-2.8"
          width="17"
          height="5.6"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.6"
        />
      )}
      {vc === 'medium_tank' && (
        <g fill={color} stroke="#090d14" strokeWidth="1.5">
          <rect x="-8.5" y="-0.2" width="17" height="4.8" />
          <rect x="-5.5" y="-5.2" width="11" height="3.2" />
        </g>
      )}
      {vc === 'heavy_tank' && (
        <g fill={color} stroke="#090d14" strokeWidth="1.5">
          <rect x="-8.8" y="-2.8" width="17.6" height="5.6" />
          <rect x="-2.8" y="-7" width="5.6" height="14" />
          <rect x="-8.2" y="-2.2" width="16.4" height="4.4" stroke="none" />
        </g>
      )}
      {vc === 'spg' && (
        <polygon
          points="-8.5,5.5 0,-6.8 8.5,5.5 4.8,5.5 0,-1.4 -4.8,5.5"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      )}
      {vc === 'spaa' && (
        <g fill={color} stroke="#090d14" strokeWidth="1.4">
          <rect x="-6.6" y="-6.8" width="3.5" height="12.6" />
          <rect x="3.1" y="-6.8" width="3.5" height="12.6" />
          <rect x="-7.6" y="3.2" width="15.2" height="3.2" />
        </g>
      )}
      {vc === 'fighter' && (
        <polygon
          points="0,-10 2,-3.5 9.5,1.5 9.5,3.8 2,2 1.6,7 4.5,9 4.5,10.2 0,9 -4.5,10.2 -4.5,9 -1.6,7 -2,2 -9.5,3.8 -9.5,1.5 -2,-3.5"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      )}
      {vc === 'attacker' && (
        <polygon
          points="0,-10 2.4,-4 10.2,-0.8 10.2,3 2.6,2.2 2,7 5.2,8.8 5.2,10.2 0,9.2 -5.2,10.2 -5.2,8.8 -2,7 -2.6,2.2 -10.2,3 -10.2,-0.8 -2.4,-4"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      )}
      {vc === 'bomber' && (
        <polygon
          points="0,-10.2 2.2,-4.8 4.4,-4.5 4.4,-6.2 6,-6.2 6,-4 11,-2 11,1.6 2.2,2 1.8,7.2 6,8.8 6,10.2 0,9.2 -6,10.2 -6,8.8 -1.8,7.2 -2.2,2 -11,1.6 -11,-2 -6,-4 -6,-6.2 -4.4,-6.2 -4.4,-4.5 -2.2,-4.8"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      )}
      {vc === 'helicopter' && (
        <g>
          <ellipse cx="0" cy="-1.5" rx="3.2" ry="5" fill={color} stroke="#090d14" strokeWidth="1.4" />
          <line x1="0" y1="3" x2="0" y2="9.5" stroke={color} strokeWidth="2.2" strokeLinecap="round" />
          <line x1="-3.5" y1="8.2" x2="3.5" y2="8.2" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
          <line x1="-7.5" y1="-8.5" x2="7.5" y2="5.5" stroke="#f8fafc" strokeWidth="1.8" strokeLinecap="round" />
          <line x1="7.5" y1="-8.5" x2="-7.5" y2="5.5" stroke="#f8fafc" strokeWidth="1.8" strokeLinecap="round" />
        </g>
      )}
      {vc === 'ship' && (
        <polygon
          points="0,-9.5 4.8,-1.5 3.6,8 0,9.5 -3.6,8 -4.8,-1.5"
          fill={color}
          stroke="#090d14"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
