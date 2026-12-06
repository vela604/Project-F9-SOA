// Earth, atmosphere and ocean (S16b, Plan §9.3).
//
// The Earth is a sphere at the render-space position of the geocentre: with a floating origin at
// the focus, that is simply `-focus`. The atmosphere is a second, slightly larger sphere with an
// additive rim shader (a visual atmosphere, not a scattering model). Texture hooks let a caller
// install an Earth day map and a normal/roughness map later without changing this module.
//
// The ocean is a tangent plane at the sea-level point below the focus: fine for a pad, a droneship
// or a low approach, and it is hidden when the focus is far above the surface (the Earth sphere and
// its texture take over). Waves, foam and swell are not modelled.

import * as THREE from 'three';
import { EARTH } from '../config/constants.js';
import { resolveQuality } from './quality.js';

const ATMOSPHERE_SCALE = 1.025;
const SKY_RADIUS = EARTH.meanRadius + 120e3;
const OCEAN_SIZE = 120e3; // tangent plane extent [m]
const OCEAN_MAX_ALTITUDE = 400e3; // above this the planet sphere is the better view

/** Earth sphere + atmospheric rim shell. */
export function createEarthView({ quality = 'low', texture = null } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const group = new THREE.Group();
  group.name = 'earth';

  const geometry = new THREE.SphereGeometry(EARTH.meanRadius, preset.earthSegments * 2, preset.earthSegments);
  const material = new THREE.MeshPhongMaterial({
    map: texture,
    color: texture ? 0xffffff : 0x2f6fa8,
    emissive: 0x050a12,
    shininess: 6,
    specular: 0x101820,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'earth-surface';
  group.add(mesh);

  const atmosphereGeometry = new THREE.SphereGeometry(EARTH.meanRadius * ATMOSPHERE_SCALE, preset.atmosphereSegments * 2, preset.atmosphereSegments);
  const atmosphereMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uSun: { value: new THREE.Vector3(1, 0, 0) },
      uColor: { value: new THREE.Color(0x5aa7ff) },
    },
    vertexShader: `
      varying vec3 vNormalW;
      varying vec3 vPosW;
      void main() {
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vec4 world = modelMatrix * vec4(position, 1.0);
        vPosW = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      uniform vec3 uSun;
      uniform vec3 uColor;
      varying vec3 vNormalW;
      varying vec3 vPosW;
      void main() {
        vec3 viewDir = normalize(cameraPosition - vPosW);
        float rim = pow(1.0 - abs(dot(viewDir, vNormalW)), 2.5);
        float lit = clamp(dot(normalize(vNormalW), normalize(uSun)) * 0.5 + 0.5, 0.0, 1.0);
        gl_FragColor = vec4(uColor, rim * (0.2 + 0.8 * lit) * 0.9);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const atmosphere = new THREE.Mesh(atmosphereGeometry, atmosphereMaterial);
  atmosphere.name = 'earth-atmosphere';
  group.add(atmosphere);

  let map = texture;
  return {
    object: group,
    mesh,
    atmosphere,
    /** Install an Earth colour texture (three Texture) or null for the flat colour. */
    setTexture(next) {
      map = next ?? null;
      material.map = map;
      material.color.set(map ? 0xffffff : 0x2f6fa8);
      material.needsUpdate = true;
    },
    get texture() { return map; },
    /** Place the planet for the current focus and light the rim. */
    update(focus, sunDirection) {
      group.position.set(-focus[0], -focus[1], -focus[2]);
      if (sunDirection) atmosphereMaterial.uniforms.uSun.value.set(sunDirection[0], sunDirection[1], sunDirection[2]);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      atmosphereGeometry.dispose();
      atmosphereMaterial.dispose();
      group.removeFromParent();
    },
  };
}

/** Tangent ocean plane below the focus (sea level). */
export function createOceanView({ quality = 'low', size = OCEAN_SIZE } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const geometry = new THREE.PlaneGeometry(size, size, 1, 1);
  const material = new THREE.MeshStandardMaterial({
    color: 0x123a5a,
    roughness: 0.32,
    metalness: 0.05,
    transparent: true,
    opacity: 0.94,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'ocean';
  mesh.receiveShadow = preset.shadows;
  const planeNormal = new THREE.Vector3(0, 0, 1); // PlaneGeometry faces +Z

  return {
    object: mesh,
    /** Position the plane tangent at the sub-focus point and hide it from orbit. */
    update(focus) {
      const distance = Math.hypot(focus[0], focus[1], focus[2]);
      if (distance <= EARTH.meanRadius || distance - EARTH.meanRadius > OCEAN_MAX_ALTITUDE) {
        mesh.visible = false;
        return;
      }
      const altitude = distance - EARTH.meanRadius;
      const scale = Math.min(1, altitude / 2e5); // fade the plane in near the ground
      mesh.visible = true;
      material.opacity = 0.55 + 0.4 * scale;
      const unit = new THREE.Vector3(focus[0] / distance, focus[1] / distance, focus[2] / distance);
      const surface = unit.clone().multiplyScalar(-(distance - EARTH.meanRadius));
      mesh.position.copy(surface);
      mesh.quaternion.setFromUnitVectors(planeNormal, unit);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      mesh.removeFromParent();
    },
  };
}

/** Radius of the sky dome used by the sun/moon discs and the background. */
export const SKY_DOME_RADIUS = SKY_RADIUS;
