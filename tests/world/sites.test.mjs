import { readFileSync } from 'node:fs';
import { EARTH } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import {
  ecefToGeodetic,
  earthRotationAngle,
  siteEciVelocity,
} from '../../src/frames/frames.js';
import { createSitesRegistry, oceanAreaContains, SITE_TYPES, surfaceDistance } from '../../src/world/sites.js';
import { SITES_FILE, loadSitesRegistryNode } from '../../src/world/sites-node.js';
import { airVelocityEci } from '../../src/world/wind.js';
import { near, vecNear } from '../math/approx.mjs';
import { assert, test } from '../harness.mjs';

const raw = () => JSON.parse(readFileSync(SITES_FILE, 'utf8'));
const v3 = () => new Float64Array(3);

test('data/sites.json loads: 4 launch sites, 2-3 landing zones, a droneship spawn, an ocean area', () => {
  const reg = loadSitesRegistryNode();
  assert.equal(reg.byType('launchPad').length, 4);
  const lz = reg.byType('landingZone').length;
  assert.ok(lz >= 2 && lz <= 3);
  assert.equal(reg.byType('droneship').length, 1);
  assert.ok(reg.oceanAreas.length >= 1);
  assert.ok(reg.sites.every((s) => SITE_TYPES.includes(s.type)));
});

test('the four launch sites serve F9B5, FH, Starship and Vandenberg SLC-4E', () => {
  const reg = loadSitesRegistryNode();
  for (const vehicle of ['f9b5', 'fh', 'starship']) {
    assert.ok(reg.forVehicle(vehicle, 'launchPad').length >= 1, vehicle);
  }
  assert.deepEqual(reg.forVehicle('starship').map((s) => s.id), ['launch-starship-tx']);
  assert.ok(reg.forVehicle('f9b5', 'landingZone').length >= 2);
  const ca = reg.get('launch-f9-ca');
  assert.equal(ca.padStyle, 'strongback');
  assert.ok(Math.abs(ca.heading - Math.PI) < 1e-12, 'SLC-4E launches south (heading 180 deg)');
  assert.equal(reg.get('launch-fh-fl').padStyle, 'heavy-strongback');
  assert.deepEqual([...reg.get('launch-fh-fl').parts], ['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench']);
});

test('site frames: SI units, round trip back to the degrees in the file', () => {
  const data = raw();
  const reg = createSitesRegistry(data);
  for (const entry of data.sites) {
    const site = reg.get(entry.id);
    near(site.frame.lat, entry.lat * DEG, 1e-15);
    near(site.frame.lon, entry.lon * DEG, 1e-15);
    near(site.frame.alt, entry.alt ?? 0, 0);
    near(site.heading, (entry.heading ?? 0) * DEG, 1e-15);
    const geo = ecefToGeodetic(v3(), site.frame.ecef);
    near(geo[0], site.frame.lat, 1e-12);
    near(geo[1], site.frame.lon, 1e-12);
    near(geo[2], site.frame.alt, 1e-4);
    assert.ok(Object.isFrozen(site) && Object.isFrozen(site.parts) && Object.isFrozen(site.compatibleVehicles));
  }
});

test('real-location sanity: Florida pads are ~6 km apart, Texas ~1700 km away, LZ spacing and SLC-4E recovery', () => {
  const reg = loadSitesRegistryNode();
  const f9 = reg.get('launch-f9-fl').frame.ecef;
  const fh = reg.get('launch-fh-fl').frame.ecef;
  const ca = reg.get('launch-f9-ca').frame.ecef;
  const tx = reg.get('launch-starship-tx').frame.ecef;
  const lz = reg.get('lz-fl-1').frame.ecef;
  const lz2 = reg.get('lz-fl-2').frame.ecef;
  const lzCa = reg.get('lz-ca-4').frame.ecef;
  const d = (a, b) => surfaceDistance(a, b);
  assert.ok(d(f9, fh) > 4e3 && d(f9, fh) < 9e3, `${d(f9, fh)}`);
  assert.ok(d(f9, tx) > 1.55e6 && d(f9, tx) < 1.8e6, `${d(f9, tx)}`);
  assert.ok(d(f9, lz) < 15e3);
  const lzSpacing = d(lz, lz2);
  assert.ok(lzSpacing > 280 && lzSpacing < 350, `LZ-1 / LZ-2 spacing ${lzSpacing}`);
  const caRecovery = d(ca, lzCa);
  assert.ok(caRecovery > 300 && caRecovery < 550, `SLC-4E / LZ-4 spacing ${caRecovery}`);
  assert.ok(reg.get('lz-ca-4').frame.lon < -120 * DEG);
});

test('surfaceDistance: quarter of the equator and zero for identical points', () => {
  const a = new Float64Array([EARTH.a, 0, 0]);
  const b = new Float64Array([0, EARTH.a, 0]);
  // chord on the equator (radius a) mapped onto the mean-radius sphere: ~0.15 % long, by design
  near(surfaceDistance(a, b), (Math.PI / 2) * EARTH.meanRadius, 3e-3 * EARTH.meanRadius);
  assert.equal(surfaceDistance(a, a), 0);
});

test('ocean area membership and lookup; the droneship spawn is inside it', () => {
  const reg = loadSitesRegistryNode();
  const ship = reg.get('droneship-atlantic');
  const area = reg.oceanAreaAt(ship.frame.lat, ship.frame.lon);
  assert.ok(area && area.id === 'ocean-atlantic-west');
  assert.equal(reg.getOcean(area.id), area);
  assert.ok(oceanAreaContains(area, ship.frame.lat, ship.frame.lon));
  // Texas pad is far outside it
  const tx = reg.get('launch-starship-tx').frame;
  assert.equal(oceanAreaContains(area, tx.lat, tx.lon), false);
  assert.equal(reg.oceanAreaAt(tx.lat, tx.lon), null);
});

test('registry lookups: get/has/byType errors are explicit', () => {
  const reg = loadSitesRegistryNode();
  assert.equal(reg.has('lz-fl-1'), true);
  assert.equal(reg.has('nope'), false);
  assert.throws(() => reg.get('nope'), /unknown site id/);
  assert.throws(() => reg.getOcean('nope'), /unknown ocean area id/);
  assert.throws(() => reg.byType('spaceport'), /unknown site type/);
  assert.ok(Object.isFrozen(reg) && Object.isFrozen(reg.sites));
});

test('validation rejects bad data with a located message', () => {
  const bad = (mutate, pattern) => {
    const data = raw();
    mutate(data);
    assert.throws(() => createSitesRegistry(data), pattern);
  };
  bad((d) => { d.schema = 2; }, /schema/);
  bad((d) => { d.sites = {}; }, /sites must be an array/);
  bad((d) => { d.sites[1].id = d.sites[0].id; }, /duplicate id/);
  bad((d) => { d.sites[0].type = 'hangar'; }, /type must be one of/);
  bad((d) => { d.sites[0].lat = 91; }, /createSiteFrame|lat/);
  bad((d) => { d.sites[0].lon = 'west'; }, /lon must be a finite number/);
  bad((d) => { delete d.sites[0].id; }, /id must be a non-empty string/);
  bad((d) => { d.sites[0].parts = [1]; }, /parts must be an array/);
  bad((d) => { d.oceanAreas[0].radius = 0; }, /radius must be > 0/);
  bad((d) => { d.oceanAreas[0].radius = 1000; }, /droneship must lie inside an ocean area/);
  assert.throws(() => createSitesRegistry(null), /schema/);
});

test('a ground-fixed site has inertial velocity w x r, equal to the co-rotating air at rest', () => {
  const reg = loadSitesRegistryNode();
  const site = reg.get('launch-f9-fl').frame;
  const theta = earthRotationAngle(12345, 0.7);
  const vSite = siteEciVelocity(v3(), site, theta);
  const vAir = airVelocityEci(v3(), site.ecef, v3(), theta);
  vecNear(vAir, vSite, 1e-9);
  // ~408 m/s at 28.5 deg north
  near(Math.hypot(...vSite), 408, 3);
});
