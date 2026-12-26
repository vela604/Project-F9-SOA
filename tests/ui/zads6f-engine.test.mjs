import { assert, test } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { EARTH, SIM_HZ } from '../../src/config/constants.js';
import { createSimAudioSourceAdapter, extractListenerEcef } from '../../src/ui/audio/source-adapter.js';
import { createAcousticPropagator } from '../../src/ui/audio/propagation.js';
import { createRocketAudioEngine } from '../../src/ui/audio/engine.js';

test('adapter emits coasting and firing boosters with a downward exhaust axis', () => {
  const s = createScenario('pad-ready', { data: loadVehicleData(), sites: loadSitesFile() });
  const adapter = createSimAudioSourceAdapter();
  const off = adapter.extract(s.sim, s.session);
  assert.equal(off.emitters.length, s.sim.state.bodies.size);
  const e = off.emitters[0];
  assert.ok(e.rhoSrc > 1.0);
  assert.equal(e.thrustN, 0);
  assert.equal(e.powerW, 0);
  const up = e.posEcef.map((v) => v / Math.hypot(...e.posEcef));
  const dot = up.reduce((a, v, i) => a + v * e.axisEcef[i], 0);
  assert.ok(dot < -0.95, `dot ${dot}`);

  for (const [engineId, c] of s.session.controls) {
    if (c.stage === 's1') {
      s.session.send({ type: 'engine.ignite', source: 'script', bodyId: s.body.id, engineId, throttle: 1 });
    }
  }
  for (let i = 0; i < 40; i += 1) stepSimulation(s.sim);
  const on = adapter.extract(s.sim, s.session);
  assert.equal(on.tick, s.sim.state.tick);
  assert.equal(on.emitters[0], e, 'emitter objects are reused');
  assert.ok(e.thrustN > 0 && e.powerW > 0 && e.veMps > 0);
  assert.equal(e.activeEngines, 9);
  assert.equal(e.engineFamily, 'merlin');

  const cam = extractListenerEcef({ mode: 'onboard', bodyId: s.body.id }, s.sim);
  assert.equal(cam.onboardBodyId, s.body.id);
  assert.ok(Math.abs(cam.listenerAltM) < 200);
  assert.equal(extractListenerEcef({ mode: 'chase', posEcef: e.posEcef }, s.sim).mode, 'cinematic');
  assert.equal(extractListenerEcef({ mode: 'ground' }, s.sim), null);
});

const param = () => ({ value: 0, setTargetAtTime(v) { this.value = v; } });
function mocks({ worklet = true } = {}) {
  const log = { contexts: [], messages: [], suspended: 0, resumed: 0, closed: 0, sources: 0 };
  const node = (extra = {}) => ({ connect() {}, disconnect() {}, ...extra });
  class Ctx {
    constructor() {
      log.contexts.push(this);
      this.state = 'suspended';
      this.sampleRate = 8000;
      this.currentTime = 0;
      this.destination = node();
      this.listeners = {};
      if (worklet) this.audioWorklet = { addModule: async () => {} };
    }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    removeEventListener(type) { delete this.listeners[type]; }
    async resume() { log.resumed += 1; this.state = 'running'; }
    async suspend() { log.suspended += 1; this.state = 'suspended'; }
    async close() { log.closed += 1; this.state = 'closed'; }
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ frequency: param() }); }
    createDynamicsCompressor() {
      return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
    }
    createBuffer(_, length) {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    }
    createBufferSource() {
      log.sources += 1;
      return node({ playbackRate: param(), start() {}, stop() {} });
    }
    createScriptProcessor() { throw new Error('ScriptProcessorNode must not be used'); }
  }
  const win = {
    navigator: { audioSession: { type: 'auto' } },
    AudioWorkletNode: class {
      constructor() {
        Object.assign(this, node());
        this.port = { postMessage: (m) => log.messages.push(m) };
      }
    },
  };
  const doc = {
    hidden: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type) { delete this.listeners[type]; },
  };
  return { log, win, doc, AudioContextCtor: Ctx };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const EAR = [EARTH.a, 0, 0];
function firingPropagator() {
  const p = createAcousticPropagator();
  for (let tick = 0; tick <= 12 * SIM_HZ; tick += SIM_HZ / 20) {
    p.recordSample({
      tick,
      emitters: [{
        bodyId: 'stack', posEcef: [EARTH.a, 3400, 0], axisEcef: [-1, 0, 0], thrustN: 7.6e6, veMps: 3000,
        exitDiameterM: 0.92, activeEngines: 9, rhoSrc: 1.2,
      }],
    });
  }
  return p;
}
const frame = { simTimeS: 10.5, listenerEcef: EAR };

test('no context before unlock, shake still arrives on time', async () => {
  const m = mocks();
  const engine = createRocketAudioEngine({ ...m, propagator: firingPropagator() });
  const expected = firingPropagator().evaluate(frame).shakeLevel;
  const locked = engine.update(frame);
  assert.equal(m.log.contexts.length, 0);
  assert.ok(expected > 0);
  assert.equal(locked.shakeLevel, expected);
  assert.equal(locked.state, 'locked');
  assert.equal(locked.needsTapToUnlock, true);
  assert.equal(await engine.unlock(), true);
  assert.equal(m.log.contexts.length, 1);
  assert.equal(m.win.navigator.audioSession.type, 'playback');
  assert.equal(engine.getStatus().path, 'worklet');
  engine.dispose();
});

test('worklet receives level and booms, mute silences but keeps shake', async () => {
  const m = mocks();
  const res = {
    muted: false, shakeLevel: 0.5, booms: [{ strength: 0.8, count: 3 }],
    voices: [{
      levelLinear: 0.25, structureRumble: 0.2, cutoffHz: 900, fPeakHz: 40, doppler: 1.5, distanceM: 3400, gAir: 1,
    }],
  };
  const engine = createRocketAudioEngine({ ...m, propagator: { evaluate: () => res, recordSample() {} } });
  await engine.unlock();
  engine.update(frame);
  assert.equal(m.log.messages[0].level, 0.25);
  assert.equal(m.log.messages[0].cutoffHz, 900);
  assert.deepEqual(m.log.messages[1], { boomTrigger: 0.8, boomCount: 3 });
  m.log.messages.length = 0;
  const out = engine.update({ ...frame, userMuted: true, pureVacuumSilence: true });
  assert.equal(out.muted, true);
  assert.equal(out.shakeLevel, 0.5);
  assert.equal(m.log.messages.length, 1);
  assert.equal(m.log.messages[0].level, 0);
  assert.equal(m.log.messages[0].structureRumble, 0);
  engine.dispose();
});

test('fallback uses looped buffers without ScriptProcessorNode', async () => {
  const m = mocks({ worklet: false });
  const engine = createRocketAudioEngine({ ...m, propagator: firingPropagator() });
  await engine.unlock();
  assert.equal(engine.getStatus().path, 'fallback');
  assert.equal(m.log.sources, 3);
  assert.ok(engine.update(frame).shakeLevel > 0);
  engine.dispose();
});

test('visibility, iOS interruption and dispose', async () => {
  const m = mocks();
  const engine = createRocketAudioEngine({ ...m, propagator: firingPropagator() });
  await engine.unlock();
  const ctx = m.log.contexts[0];
  m.doc.hidden = true;
  m.doc.listeners.visibilitychange();
  await flush();
  assert.equal(m.log.suspended, 1);
  m.doc.hidden = false;
  m.doc.listeners.visibilitychange();
  await flush();
  assert.equal(m.log.resumed, 2);
  ctx.state = 'interrupted';
  ctx.listeners.statechange();
  assert.equal(engine.update(frame).needsTapToUnlock, true);
  await engine.unlock();
  assert.equal(engine.getStatus().needsTapToUnlock, false);
  engine.dispose();
  engine.dispose();
  await flush();
  assert.equal(m.log.closed, 1);
  assert.deepEqual(m.doc.listeners, {});
  assert.deepEqual(ctx.listeners, {});
});
