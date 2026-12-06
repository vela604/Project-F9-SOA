import { test, assert } from '../harness.mjs';
import { formatValue, createTelemetryModel } from '../../src/ui/telemetry.js';
import { decimate, pathFor, createGraphPanel } from '../../src/ui/graphs.js';

const recorder = () => ({
  channels: [
    { id: 'altitude', unit: 'm' },
    { id: 'speed', unit: 'm/s' },
    { id: 'mass', unit: 'kg' },
    { id: 'dynamicPressure', unit: 'Pa' },
    { id: 'pitch', unit: 'deg' },
  ],
  rows: [
    { tick: 0, seconds: 0, bodyId: 'a', altitude: 0, speed: 0, mass: 550000, dynamicPressure: 0, pitch: 0 },
    { tick: 8, seconds: 0.1, bodyId: 'a', altitude: 1500, speed: 120, mass: 540000, dynamicPressure: 12000, pitch: 42.25 },
    { tick: 8, seconds: 0.1, bodyId: 'b', altitude: 700, speed: 90, mass: 30000, dynamicPressure: 800, pitch: 5 },
  ],
});

test('telemetry: values format with mission-friendly units', () => {
  assert.equal(formatValue(1500, 'm'), '1.5 km');
  assert.equal(formatValue(999, 'm'), '999 m');
  assert.equal(formatValue(12.5, 'm'), '12.5 m');
  assert.equal(formatValue(550000, 'kg'), '550 t');
  assert.equal(formatValue(5000, 'Pa'), '5 kPa');
  assert.equal(formatValue(42.25, 'deg'), '42.3°');
  assert.equal(formatValue(NaN, 'm'), '—');
});

test('telemetry: the panel reads the latest recorder row per body', () => {
  const panel = createTelemetryModel({ recorder: recorder() });
  assert.deepEqual(panel.bodyIds(), ['a', 'b']);
  const a = panel.read('a');
  assert.equal(a.length, 5);
  assert.equal(a[0].text, '1.5 km');
  assert.equal(a[4].text, '42.3°');
  const b = panel.latest('b');
  assert.equal(b.mass, 30000);
  assert.equal(panel.latest('nope'), null);
  const table = panel.table();
  assert.equal(table.length, 2);
  assert.equal(table[1].bodyId, 'b');
  assert.equal(table[1].channels[2].text, '30 t');
});

test('graphs: decimation keeps endpoints and every spike', () => {
  const points = Array.from({ length: 1000 }, (_, index) => ({ x: index, y: Math.sin(index / 50) }));
  points[500] = { x: 500, y: 999 };
  const drawn = decimate(points, 120);
  assert.ok(drawn.length <= 120, `drew ${drawn.length} points`);
  assert.equal(drawn[0].x, 0);
  assert.equal(drawn.at(-1).x, 999);
  assert.ok(drawn.some((point) => point.y === 999), 'the spike survives decimation');
});

test('graphs: paths stay inside the box and a flat series is not NaN', () => {
  const points = [{ x: 0, y: 5 }, { x: 10, y: 5 }];
  const flat = pathFor(points, { width: 200, height: 100 });
  assert.ok(flat.d.startsWith('M '));
  assert.ok(!flat.d.includes('NaN'));
  const rising = pathFor([{ x: 0, y: 0 }, { x: 5, y: 10 }], { width: 100, height: 50, padding: 4 });
  const coords = [...rising.d.matchAll(/(-?\d+\.\d+) (-?\d+\.\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  for (const [x, y] of coords) {
    assert.ok(x >= 4 && x <= 96, `x ${x}`);
    assert.ok(y >= 4 && y <= 46, `y ${y}`);
  }
  assert.equal(pathFor([], { width: 10, height: 10 }).d, '');
});

test('graphs: a series filters by channel, body and tick', () => {
  const panel = createGraphPanel({ recorder: recorder(), maxPoints: 50 });
  const series = panel.series({ channelId: 'altitude', bodyId: 'a', sinceTick: 8 });
  assert.equal(series.points.length, 1);
  assert.equal(series.unit, 'm');
  assert.equal(panel.drawable({ channelId: 'mass' }).points.length, 3);
  assert.throws(() => panel.series({ channelId: 'nope' }), /no channel/);
  assert.throws(() => createGraphPanel({ recorder: recorder(), maxPoints: 1 }), /maxPoints/);
});
