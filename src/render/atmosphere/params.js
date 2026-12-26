// Frozen Hillaire atmosphere parameters. Lengths are km unless a name ends in _M.
import { EARTH, SOLAR } from '../../config/constants.js';

export const SUN_ANGULAR_RADIUS_RAD = SOLAR.radius / SOLAR.AU;
export const ELLIPSOID_Y_SCALE = EARTH.a / EARTH.b;

export const ATMO_RG_KM = 6360;
export const ATMO_RT_KM = 6460;
export const ATMO_THICKNESS_KM = 100;

export const RAYLEIGH_SCATTER_KM = Object.freeze([5.802e-3, 13.558e-3, 33.1e-3]);
export const RAYLEIGH_SCALE_HEIGHT_KM = 8;
export const MIE_SCATTER_KM = 3.996e-3;
export const MIE_EXTINCTION_KM = 4.440e-3;
export const MIE_SCALE_HEIGHT_KM = 1.2;
export const MIE_G = 0.8;
export const OZONE_ABSORB_KM = Object.freeze([0.650e-3, 1.881e-3, 0.085e-3]);
export const OZONE_CENTER_KM = 25;
export const OZONE_HALF_WIDTH_KM = 15;

export const SUN_IRRADIANCE_HDR = 6.0;
export const GROUND_ALBEDO = 0.3;
export const SUN_DISC_MAX_HDR = 200;
export const CLOUD_SHELL_ALT_M = 4000;

export const LUT_SIZES = Object.freeze({
  transmittance: Object.freeze([256, 64]),
  multiScatter: Object.freeze([32, 32]),
  irradiance: Object.freeze([64, 16]),
});

const tier = (skyW, skyH, rest) => Object.freeze({
  skyViewSize: Object.freeze([skyW, skyH]),
  padShadowHalfExtentM: 84,
  flightShadowHalfExtentM: 45,
  padShadowAltThresholdM: 200,
  ...rest,
});

export const ATMO_TIERS = Object.freeze({
  low: tier(96, 54, {
    marchSteps: 8, waves: false, cloudShadow: false, cloudDetail: false,
    shadowMapSize: 0, envSize: 32, envMinIntervalMs: 2000, useBlobShadow: true,
  }),
  medium: tier(128, 72, {
    marchSteps: 14, waves: true, cloudShadow: false, cloudDetail: false,
    shadowMapSize: 1024, envSize: 64, envMinIntervalMs: 500, useBlobShadow: false,
  }),
  high: tier(192, 108, {
    marchSteps: 24, waves: true, cloudShadow: true, cloudDetail: true,
    shadowMapSize: 2048, envSize: 64, envMinIntervalMs: 500, useBlobShadow: false,
  }),
  ultra: tier(192, 108, {
    marchSteps: 32, waves: true, cloudShadow: true, cloudDetail: true,
    shadowMapSize: 2048, desktopUltraShadowMapSize: 4096,
    envSize: 64, envMinIntervalMs: 500, useBlobShadow: false,
  }),
});
