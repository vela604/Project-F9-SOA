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
  // Loft a chined section through stations [zFraction, centreY, halfWidth, depth].
  const loft = (stations, material, name, shadowCaster = false) => {
    const section = [[-1, 0], [-1, -0.34], [-0.64, -0.46], [-0.44, -1], [0.44, -1], [0.64, -0.46], [1, -0.34], [1, 0], [0.5, 0], [-0.5, 0]];
    const rings = stations.map(([t, cy, w, d]) => section.map(([u, v]) => { const y = cy + u * w; return [v * d, y, t * length]; }));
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
    loft([[0, s * 1.02, 0.3, 0.16], [0.1, s * 0.8, 0.45, 0.38], [0.2, s * 0.56, 0.6, 0.56]], materials.carbon, 'leg-base-arm', true);
  }
  loft([[0.18, 0, 1.15, 0.54], [0.25, 0, 1.08, 0.6], [0.35, 0, 0.98, 0.52], [0.55, 0, 0.78, 0.42], [0.75, 0, 0.58, 0.34], [0.9, 0, 0.45, 0.28], [0.965, 0, 0.42, 0.24], [0.99, 0, 0.33, 0.2], [1, 0, 0.2, 0.12]], materials.carbon, 'leg-body', true);

  const rod = (radius, len, material, name, x, y, z, axis = 'z') => {
    const geometry = new THREE.CylinderGeometry(radius, radius, len, 16);
    if (axis === 'z') geometry.rotateX(Math.PI / 2);
    add(geometry, material, name).position.set(x, y, z);
  };
  for (const s of [-1, 1]) { // clevis hinges on the octaweb
    rod(0.13, 0.34, materials.darkMetal, 'leg-hinge-boot', 0, s * 1.02, 0, 'y');
    rod(0.06, 0.46, materials.metal, 'leg-hinge-pin', 0, s * 1.02, 0, 'y');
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
