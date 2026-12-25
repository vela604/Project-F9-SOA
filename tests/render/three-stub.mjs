// Minimal zero-dependency Three.js stand-in shared by the S16 and S17 render suites.
//
// It implements just enough of the API surface for `src/render/*` with no WebGL, DOM or packages.
// Geometry records `rotateX`/`translate` calls so orientation bugs are observable headlessly.

export class Vector2 {
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
  set(x, y) { this.x = x; this.y = y; return this; }
}

export class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  normalize() { const l = Math.hypot(this.x, this.y, this.z) || 1; return this.set(this.x / l, this.y / l, this.z / l); }
  length() { return Math.hypot(this.x, this.y, this.z); }
}

export class Quaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q) { return this.set(q.x, q.y, q.z, q.w); }
  clone() { return new Quaternion(this.x, this.y, this.z, this.w); }
  setFromUnitVectors(from, to) { this.from = from.clone(); this.to = to.clone(); return this; }
}

export class Object3D {
  constructor() {
    this.children = [];
    this.position = new Vector3();
    this.rotation = { x: 0, y: 0, z: 0 };
    this.quaternion = new Quaternion();
    this.scale = new Vector3(1, 1, 1);
    this.visible = true;
    this.userData = {};
    this.name = '';
    this.parent = null;
  }
  add(...objects) {
    for (const object of objects) {
      if (!object) continue;
      object.parent = this;
      this.children.push(object);
    }
    return this;
  }
  remove(object) {
    const index = this.children.indexOf(object);
    if (index >= 0) {
      this.children.splice(index, 1);
      object.parent = null;
    }
    return this;
  }
  traverse(fn) {
    fn(this);
    for (const child of this.children) child.traverse?.(fn);
  }
}

export class Group extends Object3D {}
export class Scene extends Object3D { constructor() { super(); this.background = null; } }
export class Mesh extends Object3D {
  constructor(geometry = null, material = null) { super(); this.geometry = geometry; this.material = material; this.isMesh = true; }
}
export class Points extends Object3D {
  constructor(geometry = null, material = null) { super(); this.geometry = geometry; this.material = material; this.isPoints = true; }
}
export class Line extends Object3D {
  constructor(geometry = null, material = null) { super(); this.geometry = geometry; this.material = material; this.isLine = true; }
}
export class ArrowHelper extends Object3D {
  constructor(direction, origin, length, color) {
    super();
    this.direction = direction;
    this.origin = origin;
    this.length = length;
    this.color = color;
    this.lengthCalls = 0;
  }
  setDirection(direction) { this.direction = direction.clone(); return this; }
  setLength(length) { this.length = length; this.lengthCalls += 1; return this; }
}

export class Material {
  constructor(options = {}) { Object.assign(this, options); this.disposed = false; }
  dispose() { this.disposed = true; }
}
export class MeshStandardMaterial extends Material {}
export class MeshBasicMaterial extends Material {}
export class PointsMaterial extends Material {}
export class LineBasicMaterial extends Material {}
export class ShaderMaterial extends Material {
  constructor(options = {}) { super(options); this.uniforms = options.uniforms ?? {}; }
}

export class BufferGeometry {
  constructor() { this.attributes = {}; this.index = null; this.disposed = false; this.rotateXCalls = []; this.translateCalls = []; }
  setAttribute(name, attribute) { this.attributes[name] = attribute; return this; }
  // Match Three.js r170: plain Arrays are wrapped, anything else (including raw TypedArrays) is
  // assigned as-is so `.array` stays undefined and downstream WebGL checks fail like production.
  setIndex(index) {
    if (Array.isArray(index)) {
      const needsUint32 = index.some((value) => value > 65535);
      this.index = new (needsUint32 ? Uint32BufferAttribute : Uint16BufferAttribute)(index, 1);
    } else {
      this.index = index;
    }
    return this;
  }
  rotateX(angle) { this.rotateXCalls.push(angle); return this; }
  translate(x, y, z) { this.translateCalls.push([x, y, z]); return this; }
  dispose() { this.disposed = true; }
}
export class BufferAttribute {
  constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; }
}
export class Float32BufferAttribute extends BufferAttribute {}
export class Uint16BufferAttribute extends BufferAttribute {}
export class Uint32BufferAttribute extends BufferAttribute {}
export class CylinderGeometry extends BufferGeometry {
  constructor(radiusTop, radiusBottom, height, radialSegments = 8, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = Math.PI * 2) {
    super();
    this.parameters = { radiusTop, radiusBottom, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength };
  }
}
export class SphereGeometry extends BufferGeometry {
  constructor(radius, widthSegments = 8, heightSegments = 6) { super(); this.parameters = { radius, widthSegments, heightSegments }; }
}
export class LatheGeometry extends BufferGeometry {
  constructor(points, segments = 8, phiStart = 0, phiLength = Math.PI * 2) {
    super();
    this.points = points;
    this.parameters = { segments, phiStart, phiLength };
  }
}
export class BoxGeometry extends BufferGeometry {
  constructor(width, height, depth) { super(); this.parameters = { width, height, depth }; }
}
export class PlaneGeometry extends BufferGeometry {
  constructor(width, height) { super(); this.parameters = { width, height }; }
}
export class CircleGeometry extends BufferGeometry {
  constructor(radius, segments = 8) { super(); this.parameters = { radius, segments }; }
}

export class Color {
  constructor(value = 0) { this.value = value; }
  setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; return this; }
  copy(color) { this.value = color.value; return this; }
}

export class PerspectiveCamera extends Object3D {
  constructor(fov, aspect, near, far) {
    super();
    this.fov = fov;
    this.aspect = aspect;
    this.near = near;
    this.far = far;
    this.up = new Vector3(0, 1, 0);
  }
  updateProjectionMatrix() {}
  lookAt(x, y, z) { this.lookTarget = typeof x === 'object' ? x : new Vector3(x, y, z); }
}

export class WebGLRenderer {
  constructor(options = {}) {
    this.options = options;
    this.domElement = options.canvas ?? new Object3D();
    this.shadowMap = { enabled: false, type: null };
    this.pixelRatio = 1;
    this.size = { width: 0, height: 0 };
    this.renderCount = 0;
  }
  setPixelRatio(value) { this.pixelRatio = value; }
  setSize(width, height) { this.size = { width, height }; }
  render() { this.renderCount += 1; }
  dispose() {}
}

export class DirectionalLight extends Object3D {
  constructor(color, intensity) {
    super();
    this.color = color;
    this.intensity = intensity;
    this.castShadow = false;
    this.shadow = { mapSize: { set() {} }, camera: {} };
  }
}
export class HemisphereLight extends Object3D {
  constructor(skyColor, groundColor, intensity = 1) {
    super();
    this.skyColor = skyColor;
    this.groundColor = groundColor;
    this.intensity = intensity;
  }
}
export class AmbientLight extends Object3D {
  constructor(color, intensity = 1) {
    super();
    this.color = color;
    this.intensity = intensity;
  }
}

export const THREE = {
  Vector2,
  Vector3,
  Quaternion,
  Color,
  Object3D,
  Group,
  Scene,
  Mesh,
  Points,
  Line,
  ArrowHelper,
  MeshStandardMaterial,
  MeshBasicMaterial,
  PointsMaterial,
  LineBasicMaterial,
  ShaderMaterial,
  BufferGeometry,
  BufferAttribute,
  Float32BufferAttribute,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  CylinderGeometry,
  SphereGeometry,
  LatheGeometry,
  BoxGeometry,
  PlaneGeometry,
  CircleGeometry,
  PerspectiveCamera,
  WebGLRenderer,
  DirectionalLight,
  HemisphereLight,
  AmbientLight,
  AdditiveBlending: 2,
  DoubleSide: 2,
  BackSide: 1,
  PCFSoftShadowMap: 2,
  ACESFilmicToneMapping: 4,
};
