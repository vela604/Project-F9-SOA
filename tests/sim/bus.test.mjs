import { test, assert } from '../harness.mjs';
import { COMMAND_SOURCES, COMMAND_TYPES, CommandError, createCommandBus } from '../../src/sim/bus.js';

const simAt = (tick) => ({ state: { tick } });

function recordingBus() {
  const applied = [];
  const bus = createCommandBus({
    handlers: {
      'engine.throttle': (command) => applied.push(command),
      'engine.run': (command) => applied.push(command),
      'clamps.release': (command) => applied.push(command),
      'engine.gimbal': (command) => applied.push(command),
    },
  });
  return { bus, applied };
}

const throttle = { bodyId: 'v', engineId: 'e1', throttle: 0.5 };

test('bus: only the documented command types exist and each payload is validated strictly', () => {
  assert.deepEqual([...COMMAND_TYPES].sort(), ['clamps.release', 'engine.gimbal', 'engine.run', 'engine.throttle', 'fairing.split', 'gridfin.set', 'legs.deploy', 'rcs.set', 'stage.separate']);
  assert.deepEqual([...COMMAND_SOURCES], ['manual', 'script', 'cheat', 'guidance']);
  const { bus } = recordingBus();
  const code = (fn) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof CommandError, `expected CommandError, got ${error}`);
      return error.code;
    }
    return null;
  };
  assert.equal(code(() => bus.send('engine.nonsense', {})), 'unknown_command');
  assert.equal(code(() => bus.send('engine.throttle', { ...throttle, throttle: 1.5 })), 'bad_payload');
  assert.equal(code(() => bus.send('engine.throttle', { ...throttle, extra: 1 })), 'bad_payload');
  assert.equal(code(() => bus.send('engine.throttle', { ...throttle, bodyId: ' v' })), 'bad_payload');
  assert.equal(code(() => bus.send('engine.gimbal', { bodyId: 'v', engineId: 'e', pitch: NaN, yaw: 0 })), 'bad_payload');
  assert.equal(code(() => bus.send('engine.run', { bodyId: 'v', engineId: 'e', run: 'yes' })), 'bad_payload');
  assert.equal(code(() => bus.send('engine.throttle', throttle, { source: 'wizard' })), 'bad_source');
  assert.equal(code(() => bus.send('engine.throttle', throttle, { tick: -1 })), 'bad_tick');
  assert.equal(code(() => bus.send('engine.throttle', throttle, { tick: 1.5 })), 'bad_tick');
  // valid payloads keep their defaults
  const command = bus.send('engine.run', { bodyId: 'v', engineId: 'e', run: true });
  assert.deepEqual(command.payload, { bodyId: 'v', engineId: 'e', run: true });
  assert.equal(command.source, 'manual');
  assert.equal(command.tick, 0);
});

test('bus: a command type without a handler is refused at send time', () => {
  const bus = createCommandBus({ handlers: {} });
  assert.throws(() => bus.send('engine.throttle', throttle), (e) => e.code === 'unhandled_command');
  assert.throws(() => createCommandBus({ handlers: { 'no.such': () => {} } }), (e) => e.code === 'unknown_command');
  assert.throws(() => createCommandBus({ handlers: { 'engine.throttle': 42 } }), (e) => e.code === 'bad_handler');
});

test('bus: dispatch applies exactly the commands for the current tick, in send order, once', () => {
  const { bus, applied } = recordingBus();
  bus.send('engine.throttle', throttle, { tick: 0, source: 'script' });
  bus.send('engine.run', { bodyId: 'v', engineId: 'e1', run: true }, { tick: 1 });
  bus.send('engine.throttle', { ...throttle, throttle: 1 }, { tick: 1 });
  const sim = simAt(0);
  const first = bus.dispatch(sim);
  assert.equal(first.length, 1);
  assert.equal(applied.length, 1);
  assert.equal(bus.pending, 2);
  sim.state.tick = 1;
  const second = bus.dispatch(sim);
  assert.equal(second.length, 2);
  assert.equal(applied.length, 3);
  assert.deepEqual(applied.map((c) => c.type), ['engine.throttle', 'engine.run', 'engine.throttle']);
  assert.equal(bus.pending, 0);
  assert.equal(bus.dispatch(sim).length, 0);
  // the log records what was applied, in order
  assert.deepEqual(bus.log.map((c) => c.tick), [0, 1, 1]);
});

test('bus: scheduling for a past tick is refused, and a stale queue entry is a hard error', () => {
  const { bus } = recordingBus();
  bus.dispatch(simAt(0));
  assert.throws(() => bus.send('engine.throttle', throttle, { tick: 0 }), (e) => e.code === 'late_command');
  // a command whose tick passed while it waited must not be silently dropped
  const queued = createCommandBus({ handlers: { 'engine.throttle': () => {} } });
  queued.send('engine.throttle', throttle, { tick: 2 });
  assert.throws(() => queued.dispatch(simAt(3)), (e) => e.code === 'late_command');
});

test('bus: commands and their payloads are frozen copies, and the log cannot be edited', () => {
  const { bus } = recordingBus();
  const payload = { ...throttle };
  const command = bus.send('engine.throttle', payload, { tick: 0 });
  payload.throttle = 0.9;
  assert.equal(command.payload.throttle, 0.5, 'the bus keeps its own copy');
  assert.throws(() => {
    command.payload.throttle = 0.9;
  }, TypeError);
  bus.dispatch(simAt(0));
  const log = bus.log;
  assert.equal(log.length, 1);
  assert.throws(() => log.push(command), TypeError, 'log is a frozen copy');
  assert.equal(bus.log.length, 1);
});

test('bus: replay reproduces the same applied command sequence', () => {
  const source = recordingBus();
  source.bus.send('engine.throttle', throttle, { tick: 0, source: 'script' });
  source.bus.send('engine.run', { bodyId: 'v', engineId: 'e1', run: true }, { tick: 2, source: 'script' });
  source.bus.send('clamps.release', { bodyId: 'v' }, { tick: 2, source: 'script' });
  const sim = simAt(0);
  for (let tick = 0; tick <= 3; tick += 1) {
    sim.state.tick = tick;
    source.bus.dispatch(sim);
  }

  const copy = recordingBus();
  copy.bus.replay(source.bus.log);
  const replaySim = simAt(0);
  for (let tick = 0; tick <= 3; tick += 1) {
    replaySim.state.tick = tick;
    copy.bus.dispatch(replaySim);
  }
  const shape = (list) => list.map((c) => `${c.tick}:${c.type}:${JSON.stringify(c.payload)}:${c.source}`);
  assert.deepEqual(shape(copy.applied), shape(source.applied));
});
