// Web Audio output for the acoustic propagator. AudioContext is created only inside unlock().
import { createAcousticPropagator } from './propagation.js';
import { createRocketSynthState, renderRocketAudioBlock } from './rocket-worklet.js';

const MASTER_GAIN = 0.7; // headroom for the compressor's automatic make-up gain
const RAMP_S = 0.05;
const BUFFER_LEVEL = 0.3;

const quiet = (fn) => { try { return fn(); } catch { return undefined; } };

// Renders past the loop end and cross-fades it into the start, so the loop has no click.
function renderSamples(sampleRate, seconds, params) {
  const state = createRocketSynthState({ sampleRate });
  const warm = Math.round(0.2 * sampleRate);
  const fade = Math.round(0.05 * sampleRate);
  const length = Math.round(seconds * sampleRate);
  const raw = new Float32Array(warm + length + fade);
  renderRocketAudioBlock(state, raw, params);
  const out = raw.slice(warm, warm + length);
  for (let i = 0; i < fade; i += 1) {
    const w = i / fade;
    out[i] = out[i] * w + raw[warm + length + i] * (1 - w);
  }
  return out;
}

export function createRocketAudioEngine({
  propagator = null, win = globalThis.window, doc = globalThis.document,
  AudioContextCtor = null, workletUrl = null,
} = {}) {
  const solver = propagator ?? createAcousticPropagator();
  let ctx = null;
  let master = null;
  let limiter = null;
  let node = null;
  let fallback = null;
  let building = null;
  let muted = false;
  let needsTap = true;
  let disposed = false;
  const result = { shakeLevel: 0, muted: false, state: 'locked', needsTapToUnlock: true };

  const stateName = () => (disposed ? 'disposed' : ctx?.state ?? 'locked');
  const ramp = (p, value) => p.setTargetAtTime(value, ctx.currentTime, RAMP_S);

  async function resume() {
    try {
      await ctx.resume();
      needsTap = ctx.state !== 'running';
    } catch {
      needsTap = true;
    }
  }

  const onVisibility = () => {
    if (!ctx || disposed) return;
    if (doc.hidden || doc.visibilityState === 'hidden') Promise.resolve(quiet(() => ctx.suspend())).catch(() => {});
    else resume();
  };
  const onState = () => {
    if (ctx?.state === 'interrupted') needsTap = true;
    else if (ctx?.state === 'running') needsTap = false;
  };
  doc?.addEventListener?.('visibilitychange', onVisibility);

  function buildFallback() {
    const sr = ctx.sampleRate;
    const toBuffer = (data) => {
      const buffer = ctx.createBuffer(1, data.length, sr);
      buffer.getChannelData(0).set(data);
      return buffer;
    };
    const base = { level: BUFFER_LEVEL, distanceM: 20, cutoffHz: 16000 };
    const roar = renderSamples(sr, 2, { ...base, crackle: 0 });
    const full = renderSamples(sr, 2, { ...base, crackle: 1 });
    for (let i = 0; i < full.length; i += 1) full[i] -= roar[i];

    const gain = (value, to) => {
      const g = ctx.createGain();
      g.gain.value = value;
      g.connect(to);
      return g;
    };
    const lowpass = (hz, to) => {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = hz;
      f.connect(to);
      return f;
    };
    const loop = (data, to) => {
      const source = ctx.createBufferSource();
      source.buffer = toBuffer(data);
      source.loop = true;
      source.connect(to);
      source.start();
      return source;
    };
    const level = gain(0, limiter);
    const filter = lowpass(2000, level);
    const crackle = gain(0, filter);
    const rumble = gain(0, limiter);
    const sources = [loop(roar, filter), loop(full, crackle), loop(roar, lowpass(150, rumble))];
    // N-waves are single and triple, rendered once.
    const booms = [1, 3].map((boomCount) => {
      const data = new Float32Array(Math.round(0.55 * sr));
      renderRocketAudioBlock(createRocketSynthState({ sampleRate: sr }), data, { level: 0, boomTrigger: 1, boomCount });
      return toBuffer(data);
    });
    fallback = { level, filter, crackle, rumble, sources, booms };
  }

  async function build() {
    limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;
    master = ctx.createGain();
    master.gain.value = MASTER_GAIN;
    limiter.connect(master);
    master.connect(ctx.destination);
    const WorkletNode = win?.AudioWorkletNode ?? globalThis.AudioWorkletNode;
    if (ctx.audioWorklet && WorkletNode) {
      try {
        await ctx.audioWorklet.addModule(workletUrl ?? new URL('./rocket-worklet.js', import.meta.url));
        if (disposed) return;
        node = new WorkletNode(ctx, 'rocket-audio-processor', { numberOfInputs: 0, outputChannelCount: [2] });
        node.connect(limiter);
        return;
      } catch {
        node = null;
      }
    }
    if (!disposed) buildFallback();
  }

  // Call from a tap or key handler. Safe to call again for "Tap for sound".
  async function unlock() {
    if (disposed) return false;
    if (!ctx) {
      const Ctor = AudioContextCtor ?? win?.AudioContext ?? win?.webkitAudioContext;
      if (!Ctor) return false;
      const session = win?.navigator?.audioSession;
      if (session) quiet(() => { session.type = 'playback'; });
      try {
        ctx = new Ctor();
      } catch {
        return false;
      }
      ctx.addEventListener?.('statechange', onState);
    }
    // resume() must start inside the gesture, before any await.
    const resumed = resume();
    building ??= build().catch(() => {});
    await Promise.all([resumed, building]);
    return !disposed && !needsTap;
  }

  function apply(res, mode, lowTier, silent, vacuumSilence) {
    let top = null;
    let rumble = 0;
    let level = 0;
    for (const v of res.voices) {
      level += v.levelLinear;
      rumble = Math.max(rumble, v.structureRumble);
      if (!top || v.levelLinear > top.levelLinear) top = v;
    }
    level = silent ? 0 : Math.min(level, 1);
    rumble = silent || vacuumSilence ? 0 : rumble;
    const params = {
      level,
      structureRumble: rumble,
      lowTier,
      cutoffHz: top?.cutoffHz ?? 1000,
      fPeakHz: top?.fPeakHz ?? 60,
      doppler: top?.doppler ?? 1,
      distanceM: top?.distanceM ?? 0,
      crackle: (top?.gAir ?? 0) * (mode === 'onboard' ? 0.35 : 1),
    };
    if (node) {
      node.port.postMessage(params);
      if (!silent) {
        for (const boom of res.booms) node.port.postMessage({ boomTrigger: boom.strength, boomCount: boom.count });
      }
    } else if (fallback) {
      ramp(fallback.level.gain, level / BUFFER_LEVEL);
      ramp(fallback.filter.frequency, params.cutoffHz);
      ramp(fallback.crackle.gain, params.crackle);
      ramp(fallback.rumble.gain, rumble);
      for (const s of fallback.sources) ramp(s.playbackRate, params.doppler);
      if (!silent) {
        for (const boom of res.booms) {
          const source = ctx.createBufferSource();
          source.buffer = fallback.booms[boom.count > 1 ? 1 : 0];
          const g = ctx.createGain();
          g.gain.value = boom.strength;
          source.connect(g);
          g.connect(limiter);
          source.onended = () => g.disconnect();
          source.start();
        }
      }
    }
  }

  function update({
    simTimeS, listenerEcef, listenerAltM = 0, mode = 'ground', onboardBodyId = null,
    cinematicFx = 'high', warp = 1, paused = false, userMuted = false, pureVacuumSilence = false,
  }) {
    const res = !disposed && listenerEcef && Number.isFinite(simTimeS)
      ? solver.evaluate({
        simTimeS, listenerEcef, listenerAltM, mode, onboardBodyId, cinematicFx, warp, paused,
      })
      : null;
    const silent = !res || res.muted || paused || warp > 1 || userMuted || muted;
    if (res && ctx && !disposed) apply(res, mode, cinematicFx === 'low', silent, pureVacuumSilence);
    result.shakeLevel = res?.shakeLevel ?? 0;
    result.muted = silent;
    result.state = stateName();
    result.needsTapToUnlock = !disposed && needsTap;
    return result;
  }

  function setMuted(value) {
    muted = !!value;
    if (master) ramp(master.gain, muted ? 0 : MASTER_GAIN);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    doc?.removeEventListener?.('visibilitychange', onVisibility);
    if (!ctx) return;
    ctx.removeEventListener?.('statechange', onState);
    if (node) {
      quiet(() => node.port.postMessage({ type: 'dispose' }));
      quiet(() => node.disconnect());
    }
    for (const s of fallback?.sources ?? []) quiet(() => { s.stop(); s.disconnect(); });
    quiet(() => limiter?.disconnect());
    quiet(() => master?.disconnect());
    Promise.resolve(quiet(() => ctx.close())).catch(() => {});
  }

  return {
    unlock,
    record: (sample) => solver.recordSample(sample),
    update,
    setMuted,
    isUnlocked: () => !disposed && ctx?.state === 'running',
    getStatus: () => ({
      state: stateName(),
      unlocked: !disposed && ctx?.state === 'running',
      path: node ? 'worklet' : fallback ? 'fallback' : null,
      muted,
      needsTapToUnlock: !disposed && needsTap,
    }),
    dispose,
  };
}
