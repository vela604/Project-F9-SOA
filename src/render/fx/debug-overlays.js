/**
 * S16 engineering debug overlays (mission-control view).
 *
 * Six independent toggles: COM marker, body axes, velocity, thrust, aero force and wireframe.
 * Everything is read-only with respect to the simulation and uses the focus body's current state.
 */

import * as quat from '../../math/quat.js';

export const OVERLAY_FLAGS = Object.freeze([
  'comMarker',
  'bodyAxes',
  'velocityVector',
  'thrustVector',
  'aeroVector',
  'wireframe',
]);

const COLORS = Object.freeze({
  com: 0xffd43b,
  axisX: 0xff4d4d,
  axisY: 0x51cf66,
  axisZ: 0x4dabf7,
  velocity: 0x38d9a9,
  thrust: 0xff922b,
  aero: 0xf06595,
});

const DEFAULT_LENGTH = 24;

const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const identityFlags = () => Object.fromEntries(OVERLAY_FLAGS.map((name) => [name, false]));

/**
 * @param {object} options
 * @param {object} options.THREE
 * @param {object} options.scene
 */
export function createDebugOverlays({ THREE, scene } = {}) {
  if (!THREE) throw new TypeError('createDebugOverlays: THREE must be injected');
  if (!scene) throw new TypeError('createDebugOverlays: pass a Three.js scene');

  const flags = identityFlags();
  const group = new THREE.Group();
  group.name = 'overlay-layer';
  scene.add(group);

  const com = new THREE.Mesh(
    new THREE.SphereGeometry(1.6, 16, 12),
    new THREE.MeshBasicMaterial({ color: COLORS.com }),
  );
  com.name = 'overlay-com';
  com.visible = false;
  group.add(com);

  const axes = new THREE.Group();
  axes.name = 'overlay-body-axes';
  axes.visible = false;
  const axisX = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.axisX);
  const axisY = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.axisY);
  const axisZ = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.axisZ);
  axes.add(axisX);
  axes.add(axisY);
  axes.add(axisZ);
  group.add(axes);

  const velocity = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.velocity);
  velocity.name = 'overlay-velocity';
  velocity.visible = false;
  group.add(velocity);

  const thrust = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.thrust);
  thrust.name = 'overlay-thrust';
  thrust.visible = false;
  group.add(thrust);

  const aero = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 0), DEFAULT_LENGTH, COLORS.aero);
  aero.name = 'overlay-aero';
  aero.visible = false;
  group.add(aero);

  const markers = Object.freeze({ com, axes, axisX, axisY, axisZ, velocity, thrust, aero });

  const _renderPos = new Float64Array(3);
  const _quaternion = new Float64Array(4);
  const _dir = new Float64Array(3);
  const _axis = new Float64Array(3);
  const _bodyZ = Float64Array.of(0, 0, 1);
  const _dirThree = new THREE.Vector3(0, 1, 0);
  let thrustAvailable = false;
  let aeroAvailable = false;

  function applyVisibility() {
    com.visible = flags.comMarker;
    axes.visible = flags.bodyAxes;
    velocity.visible = flags.velocityVector;
    thrust.visible = flags.thrustVector && thrustAvailable;
    aero.visible = flags.aeroVector && aeroAvailable;
  }

  function setDirection(arrow, out, eciVector, origin) {
    origin.eciDirToRenderDir(out, eciVector);
    const length = Math.hypot(out[0], out[1], out[2]);
    if (!(length > 0) || !Number.isFinite(length)) return false;
    if (_dirThree.set) _dirThree.set(out[0] / length, out[1] / length, out[2] / length);
    if (arrow.setDirection) arrow.setDirection(_dirThree);
    if (arrow.position?.set) arrow.position.set(_renderPos[0], _renderPos[1], _renderPos[2]);
    return true;
  }

  /** Refresh the overlays from the focus body. */
  function update({ sim, body, session, origin } = {}) {
    if (!body || !origin) {
      thrustAvailable = false;
      aeroAvailable = false;
      applyVisibility();
      return { ...flags };
    }
    origin.eciToRenderPos(_renderPos, body.r);
    origin.eciQuatToRenderQuat(_quaternion, body.q);

    com.position.set(_renderPos[0], _renderPos[1], _renderPos[2]);
    axes.position.set(_renderPos[0], _renderPos[1], _renderPos[2]);
    axes.quaternion.set(_quaternion[0], _quaternion[1], _quaternion[2], _quaternion[3]);

    // Velocity: inertial velocity.
    if (flags.velocityVector) setDirection(velocity, _dir, body.v, origin);

    // Thrust: actual gimbaled ECI thrust force recorded by the force assembler.
    thrustAvailable = false;
    if (flags.thrustVector) {
      const thrustMap = sim?.lastThrustEci;
      if (typeof thrustMap?.get === 'function') {
        const forceEci = thrustMap.get(body.id);
        if (forceEci) {
          const magnitude = Math.hypot(forceEci[0], forceEci[1], forceEci[2]);
          if (magnitude >= 1) thrustAvailable = setDirection(thrust, _dir, forceEci, origin);
        }
      } else {
        // Fallback only when the simulation force map is unavailable (standalone overlays).
        quat.rotate(_axis, body.q, _bodyZ);
        const anyEngine = session?.engineState && session.controls
          ? [...session.controls.keys()].some((id) => (session.engineState(id)?.massFlowFraction ?? 0) > 0)
          : true;
        if (anyEngine) thrustAvailable = setDirection(thrust, _dir, _axis, origin);
      }
    }

    // Aero force: actual ECI aerodynamic force recorded by the force assembler.
    aeroAvailable = false;
    if (flags.aeroVector) {
      const aeroMap = sim?.lastAeroEci;
      if (typeof aeroMap?.get === 'function') {
        const forceEci = aeroMap.get(body.id);
        if (forceEci) {
          const magnitude = Math.hypot(forceEci[0], forceEci[1], forceEci[2]);
          if (magnitude >= 1) aeroAvailable = setDirection(aero, _dir, forceEci, origin);
        }
      } else {
        _axis[0] = -body.v[0];
        _axis[1] = -body.v[1];
        _axis[2] = -body.v[2];
        aeroAvailable = setDirection(aero, _dir, _axis, origin);
      }
    }

    applyVisibility();
    return { ...flags };
  }

  /** Merge new toggle values (unknown keys ignored). */
  function setFlags(next = {}) {
    for (const name of OVERLAY_FLAGS) {
      if (typeof next[name] === 'boolean') flags[name] = next[name];
    }
    applyVisibility();
    return { ...flags };
  }

  function toggle(name) {
    if (!OVERLAY_FLAGS.includes(name)) throw new RangeError(`debugOverlays.toggle: unknown flag "${String(name)}"`);
    flags[name] = !flags[name];
    applyVisibility();
    return flags[name];
  }

  function dispose() {
    for (const object of [com, axes, velocity, thrust, aero]) {
      group.remove?.(object);
      object.geometry?.dispose?.();
      object.material?.dispose?.();
    }
    scene.remove?.(group);
  }

  applyVisibility();
  return { group, flags, markers, setFlags, toggle, update, dispose };
}
