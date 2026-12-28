// Falcon 9 landing leg in the pivot frame: +z runs hinge to foot, -x faces outboard. Visual only.
export function buildLegShell({ THREE, pivot, length, hullRadius, materials, geometries }) {
  let meshes = 0;
  const shell = new THREE.Group();
  shell.name = 'leg-fairing';
  pivot.add(shell);
  const add = (geometry, material, name, parent = shell, shadowCaster = false) => {
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.userData.shadowCaster = Boolean(shadowCaster);
    parent.add(mesh);
    meshes += 1;
    return mesh;
  };
  // The skin wraps the hull, so points away from the centre line curve inboard with the tank.
  const hug = (y) => (y * y) / (2.3 * hullRadius);
  // Loft a chined section through stations [zFraction, centreY, halfWidth, depth].
  const loft = (stations, material, name, shadowCaster = false) => {
    const section = [[-1, 0.02], [-1, -0.34], [-0.64, -0.46], [-0.44, -1], [0.44, -1], [0.64, -0.46], [1, -0.34], [1, 0.02], [0.5, -0.12], [-0.5, -0.12]];
    const rings = stations.map(([t, cy, w, d]) => section.map(([u, v]) => { const y = cy + u * w; return [v * d + hug(y), y, t * length]; }));
    const verts = [];
    const tri = (...p) => p.forEach((q) => verts.push(...q));
    for (let i = 0; i < rings.length - 1; i += 1) {
      for (let k = 0; k < section.length; k += 1) {
        const j = (k + 1) % section.length;
        tri(rings[i][k], rings[i][j], rings[i + 1][j]);
        tri(rings[i][k], rings[i + 1][j], rings[i + 1][k]);
      }
    }
    for (const r of [rings[0], rings.at(-1)]) for (let k = 1; k < section.length - 1; k += 1) tri(r[0], r[k], r[k + 1]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return add(geometry, material, name, shell, shadowCaster);
  };
  // Proportions follow pad and hangar photographs: broad root, straight taper, blunt rounded tip.
  for (const s of [-1, 1]) {
    loft([[0, s * 1.02, 0.3, 0.34], [0.1, s * 0.8, 0.45, 0.42], [0.2, s * 0.56, 0.6, 0.46]], materials.carbon, 'leg-base-arm', true);
  }
  loft([[0.18, 0, 1.15, 0.46], [0.35, 0, 0.98, 0.46], [0.55, 0, 0.78, 0.42], [0.75, 0, 0.58, 0.36], [0.9, 0, 0.45, 0.31], [0.965, 0, 0.42, 0.28], [0.99, 0, 0.33, 0.23], [1, 0, 0.2, 0.15]], materials.carbon, 'leg-body', true);

  // A round fitting on the outer face, axis pointing outboard, with a raised rim.
  const fitting = (t, y, r, d, fill, name) => {
    const x = hug(y) - d;
    const face = new THREE.CylinderGeometry(r, r, 0.05, 28);
    if (face.rotateZ) face.rotateZ(Math.PI / 2);
    add(face, fill, name).position.set(x, y, t * length);
    if (THREE.TorusGeometry) {
      const rim = new THREE.TorusGeometry(r, 0.03, 8, 28);
      if (rim.rotateY) rim.rotateY(Math.PI / 2);
      add(rim, materials.darkMetal, `${name}-rim`).position.set(x - 0.02, y, t * length);
    } else {
      const rim = new THREE.CylinderGeometry(r + 0.03, r + 0.03, 0.05, 28);
      if (rim.rotateZ) rim.rotateZ(Math.PI / 2);
      add(rim, materials.darkMetal, `${name}-rim`).position.set(x - 0.02, y, t * length);
    }
  };
  for (const s of [-1, 1]) { // access holes through the root web
    fitting(0.07, s * 0.98, 0.17, 0.35, materials.darkMetal, 'leg-access-hole');
    fitting(0.155, s * 0.7, 0.23, 0.44, materials.darkMetal, 'leg-access-hole');
  }
  fitting(0.27, 0, 0.27, 0.46, materials.darkMetal, 'leg-access-hole');
  fitting(0.955, 0, 0.33, 0.3, materials.carbon, 'leg-tip-puck');
  for (const [t, w] of [[0.42, 0.91], [0.66, 0.67]]) {
    for (const s of [-1, 1]) { // restraint lugs on the flange edges
      const lug = new THREE.BoxGeometry(0.14, 0.12, 0.22);
      add(lug, materials.metal, 'leg-lug').position.set(hug(w) - 0.17, s * (w + 0.04), t * length);
    }
  }

  const rod = (radius, len, material, name, x, y, z, axis = 'z') => {
    const geometry = new THREE.CylinderGeometry(radius, radius, len, 16);
    if (axis === 'z') geometry.rotateX(Math.PI / 2);
    add(geometry, material, name).position.set(x, y, z);
  };
  for (const s of [-1, 1]) { // clevis hinges on the octaweb
    rod(0.13, 0.34, materials.darkMetal, 'leg-hinge-boot', hug(1.02) - 0.04, s * 1.02, 0, 'y');
    rod(0.06, 0.46, materials.metal, 'leg-hinge-pin', hug(1.02) - 0.04, s * 1.02, 0, 'y');
  }
  rod(0.07, 0.56, materials.darkMetal, 'leg-strut-socket', -0.04, 0, length * 0.94, 'y');

  // Foot: ball joint carrying a shallow round pad. Moves with the deploy stroke.
  const foot = new THREE.Group();
  foot.name = 'leg-footpad-root';
  foot.position.set(0, 0, length * 0.99);
  pivot.add(foot);
  add(new THREE.SphereGeometry(0.11, 20, 14), materials.metal, 'leg-foot-joint', foot).position.z = 0;
  const pad = new THREE.CylinderGeometry(0.3, 0.44, 0.16, 32);
  pad.rotateX(Math.PI / 2);
  add(pad, materials.darkMetal, 'leg-footpad', foot, true).position.z = -0.13;
  return { footpad: foot, meshes };
}
