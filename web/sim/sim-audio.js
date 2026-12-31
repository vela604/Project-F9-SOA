// Rocket audio: the same adapter and engine as the flight page, plus one toggle in the mission bar.
import { createSimAudioSourceAdapter, extractListenerEcef } from '../../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../../src/ui/audio/engine.js';
import { SIM_HZ } from '../../src/config/constants.js';

export function createSimAudio({ controller, engine, host, flash }) {
  const adapter = createSimAudioSourceAdapter();
  const audio = createRocketAudioEngine();
  let userMuted = false;
  let broken = false;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cr-top-btn sim-audio-btn';
  host.append(button);

  function paint() {
    const status = audio.getStatus();
    const locked = !status.unlocked || status.needsTapToUnlock;
    const label = broken ? 'Sound unavailable' : userMuted ? 'Muted' : locked ? 'Enable sound' : 'Sound on';
    if (button.textContent !== label) button.textContent = label;
    button.classList.toggle('active', !broken && !userMuted && !locked);
    button.setAttribute('aria-pressed', String(!userMuted && !locked));
  }

  async function unlock() {
    try { await audio.unlock(); } catch { /* retried on the next gesture */ }
    paint();
  }

  async function toggle() {
    const status = audio.getStatus();
    if (userMuted || !status.unlocked || status.needsTapToUnlock) {
      userMuted = false;
      audio.setMuted(false);
      await unlock();
      return;
    }
    userMuted = true;
    audio.setMuted(true);
    paint();
  }
  button.addEventListener('click', () => { void toggle(); });

  // Autoplay rules: keep trying on real user gestures until the context runs.
  const onGesture = (event) => {
    if (event.target === button || userMuted || audio.getStatus().unlocked) return;
    void unlock();
  };
  for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
    window.addEventListener(type, onGesture, { capture: true, passive: true });
  }

  let lastPaintMs = 0;
  /** Feed one rendered frame to the audio engine and return the camera shake level. */
  function frame() {
    if (broken) return 0;
    try {
      audio.record(adapter.extract(controller.sim, controller.session));
      const bodyId = controller.getUiState().controlledBodyId;
      const listener = extractListenerEcef({ ...engine.getAudioListenerState(), bodyId }, controller.sim) ?? {};
      const out = audio.update({
        simTimeS: controller.sim.state.tick / SIM_HZ,
        ...listener,
        onboardBodyId: listener.onboardBodyId ?? bodyId,
        cinematicFx: engine.quality?.preset ?? 'medium',
        warp: controller.timeScale,
        paused: controller.paused,
        userMuted,
      });
      const now = performance.now();
      if (now - lastPaintMs > 400) {
        lastPaintMs = now;
        paint();
      }
      return out.shakeLevel;
    } catch (error) {
      // Audio must never stop the flight loop.
      broken = true;
      console.warn('[sim audio]', error);
      flash(`sound disabled: ${error.message}`);
      paint();
      return 0;
    }
  }

  paint();
  return { frame, toggle, engine: audio };
}
