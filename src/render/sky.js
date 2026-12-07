// Sky, sun and moon from the ephemeris (S16b, Plan §9.3).
//
// Directions come from src/world/ephemeris.js (ECI unit vectors). For rendering they are placed at
// a fixed visual distance inside the far plane: the real Sun and Moon distances would waste depth
// precision, and only direction and angular size matter. The discs keep their true angular radii by
// scaling with that visual distance, and the directional light follows the Sun direction.
//
// The gradient dome is a backdrop, not a scattering model: it depends on view direction and the Sun
// direction, not on altitude or the atmosphere model.

import * as THREE from 'three';
import {
  moonAngularRadius,
  moonDirection,
  moonIlluminatedFraction,
  sunAngularRadius,
  sunDirection,
} from '../world/ephemeris.js';
import { resolveQuality } from './quality.js';

const SUN_DISTANCE = 4e5; // visual distance [m]
const MOON_DISTANCE = 3.5e5;
const DOME_RADIUS = 1.5e6;

/**
 * @param {{quality?: string|object}} [options]
 */
export function createSkyView({ quality = 'low' } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const group = new THREE.Group();
  group.name = 'sky';

  const domeGeometry = new THREE.SphereGeometry(DOME_RADIUS, 24, 16);
  const domeMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uSun: { value: new THREE.Vector3(1, 0, 0) },
      uSpace: { value: new THREE.Color(0x02040a) },
      uHorizon: { value: new THREE.Color(0x24425e) },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uSun;
      uniform vec3 uSpace;
      uniform vec3 uHorizon;
      varying vec3 vDir;
      void main() {
        float glow = pow(max(dot(normalize(vDir), normalize(uSun)), 0.0), 8.0);
        vec3 color = mix(uSpace, uHorizon, glow * 0.85);
        gl_FragColor = vec4(color, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const dome = new THREE.Mesh(domeGeometry, domeMaterial);
  dome.name = 'sky-dome';
  group.add(dome);

  const sunMaterial = new THREE.MeshBasicMaterial({ color: 0xfff3d0 });
  const sunMesh = new THREE.Mesh(new THREE.CircleGeometry(1, 24), sunMaterial);
  sunMesh.name = 'sun';
  group.add(sunMesh);

  const moonMaterial = new THREE.MeshBasicMaterial({ color: 0xcfd8e3 });
  const moonMesh = new THREE.Mesh(new THREE.CircleGeometry(1, 24), moonMaterial);
  moonMesh.name = 'moon';
  group.add(moonMesh);

  const sunLight = new THREE.DirectionalLight(0xfff2dc, 3.1);
  sunLight.name = 'sun-light';
  sunLight.castShadow = preset.shadows;
  if (preset.shadows && preset.shadowMapSize > 0) {
    sunLight.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
    sunLight.shadow.camera.near = 1;
    sunLight.shadow.camera.far = 400;
    // Shadow frustum sized for one vehicle on a pad (metres, visual only).
    sunLight.shadow.camera.left = -90;
    sunLight.shadow.camera.right = 90;
    sunLight.shadow.camera.top = 130;
    sunLight.shadow.camera.bottom = -50;
  }
  group.add(sunLight);
  group.add(sunLight.target);

  // Enough neutral fill that the white painted body still reads as white when the sun is behind it
  // (the low-quality preset has no shadow map to shape the vehicle with).
  const ambient = new THREE.AmbientLight(0x6c7f96, 1.05);
  group.add(ambient);
  const fill = new THREE.HemisphereLight(0x9fb6cf, 0x1a1d22, 0.6);
  group.add(fill);

  const sunDir = new Float64Array(3);
  const moonDir = new Float64Array(3);

  return {
    object: group,
    sunLight,
    ambient,
    sunMesh,
    moonMesh,
    sunDirection: sunDir,
    moonDirection: moonDir,
    /** Place sun/moon discs and the light for an ephemeris and tick. */
    update(eph, tick) {
      const sunM = sunDirection(sunDir, eph, tick);
      const moonM = moonDirection(moonDir, eph, tick);
      const sunAngle = sunAngularRadius(sunM);
      const moonAngle = moonAngularRadius(moonM);
      sunMesh.position.set(sunDir[0] * SUN_DISTANCE, sunDir[1] * SUN_DISTANCE, sunDir[2] * SUN_DISTANCE);
      sunMesh.scale.setScalar(Math.tan(sunAngle) * SUN_DISTANCE);
      moonMesh.position.set(moonDir[0] * MOON_DISTANCE, moonDir[1] * MOON_DISTANCE, moonDir[2] * MOON_DISTANCE);
      moonMesh.scale.setScalar(Math.tan(moonAngle) * MOON_DISTANCE);
      moonMaterial.color.setScalar(0.55 + 0.45 * moonIlluminatedFraction(sunDir, moonDir));
      sunLight.position.set(sunDir[0] * SUN_DISTANCE * 0.5, sunDir[1] * SUN_DISTANCE * 0.5, sunDir[2] * SUN_DISTANCE * 0.5);
      sunLight.target.position.set(0, 0, 0);
      sunLight.target.updateMatrixWorld();
      domeMaterial.uniforms.uSun.value.set(sunDir[0], sunDir[1], sunDir[2]);
      return { sunDistanceM: sunM, moonDistanceM: moonM, sunAngularRadiusRad: sunAngle, moonAngularRadiusRad: moonAngle };
    },
    /** Keep the discs facing the camera (call after the camera moves). */
    faceCamera(camera) {
      sunMesh.lookAt(camera.position);
      moonMesh.lookAt(camera.position);
    },
    dispose() {
      domeGeometry.dispose();
      domeMaterial.dispose();
      sunMesh.geometry.dispose();
      sunMaterial.dispose();
      moonMesh.geometry.dispose();
      moonMaterial.dispose();
      group.removeFromParent();
    },
  };
}
