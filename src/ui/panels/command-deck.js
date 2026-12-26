/**
 * S18 Command Deck panel: engines, throttle, gimbal, staging, landing hardware and RCS.
 * Every control calls the mission controller; nothing here touches simulation state.
 */

import { getRcsLayout } from '../../parts/rcs.js';
import { badge, button, buttonStrip, el, row, section, select, slider } from './dom.js';

const DEG = Math.PI / 180;
const RCS_LAYOUT_ID = 'generic-gn2-acs-reference';

function engineTargets(controller) {
  const stages = new Set();
  const engines = [];
  for (const body of controller.sim.state.bodies.values()) {
    if (!body.assembly) continue;
    for (const part of body.assembly.nodes.values()) {
      if (!part.capabilities?.resolvedEngine) continue;
      engines.push(part.id);
      if (part.capabilities.stage) stages.add(part.capabilities.stage);
    }
  }
  engines.sort();
  return {
    stages: [...stages].sort(),
    engines,
    options: [
      { value: 'all', label: 'All engines' },
      ...[...stages].sort().map((stage) => ({ value: `stage:${stage}`, label: `Stage ${stage}` })),
      ...engines.map((id) => ({ value: `engine:${id}`, label: id })),
    ],
  };
}

function targetArgs(value) {
  if (value === 'all') return {};
  if (value.startsWith('stage:')) return { stage: value.slice('stage:'.length) };
  if (value.startsWith('engine:')) return { engineId: value.slice('engine:'.length) };
  return {};
}

function rcsDuties(layoutId) {
  const layout = getRcsLayout(layoutId);
  const ids = layout?.thrusters?.map((thruster) => thruster.id) ?? [];
  const pick = (suffix) => Object.fromEntries(ids.filter((id) => id.endsWith(suffix)).map((id) => [id, 1]));
  // Pitch/yaw must fire ONE radial thruster per axis: firing every `-out` thruster together is a
  // net-zero wrench. Pair radially opposite units by azimuth (e.g. c1-out vs c3-out, c2-out vs c4-out).
  const radial = (layout?.thrusters ?? [])
    .filter((thruster) => thruster.id.endsWith('-out') && Number.isFinite(thruster.azimuthDeg))
    .sort((a, b) => a.azimuthDeg - b.azimuthDeg);
  const gapDeg = (a, b) => Math.abs(((b.azimuthDeg - a.azimuthDeg + 360) % 360) - 180);
  const pairs = [];
  for (const thruster of radial) {
    if (pairs.some((pair) => pair.includes(thruster))) continue;
    const opposite = radial.find((other) => other !== thruster && gapDeg(thruster, other) < 1);
    if (opposite) pairs.push([thruster, opposite]);
  }
  const pitchPair = pairs[0] ?? [];
  const yawPair = pairs[1] ?? [];
  const duty = (thruster) => (thruster ? { [thruster.id]: 1 } : {});
  return {
    rollPositive: pick('-ccw'),
    rollNegative: pick('-cw'),
    pitchPositive: duty(pitchPair[0]),
    pitchNegative: duty(pitchPair[1]),
    yawPositive: duty(yawPair[0]),
    yawNegative: duty(yawPair[1]),
  };
}

export const commandDeckPanel = {
  id: 'command-deck',
  title: 'Command Deck',
  icon: '⌘',
  category: 'flight',
  defaultDock: 'left',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 10,
  render(container, ctx) {
    const controller = ctx.controller;
    let targets = engineTargets(controller);
    let target = targets.stages.length > 0 ? `stage:${targets.stages[0]}` : 'all';
    const duties = rcsDuties(RCS_LAYOUT_ID);

    const focusBadge = badge(container, '');
    let engineSelect = null;
    let stageSelect = null;
    let targetSig = '';
    const update = (state) => {
      const nextSig = `${state.vehicleId}|${state.scenarioId}|${(state.bodyIds ?? []).join(',')}`;
      if (nextSig !== targetSig) {
        targetSig = nextSig;
        targets = engineTargets(controller);
        const validValues = new Set(targets.options.map((option) => option.value));
        if (!validValues.has(target)) {
          target = targets.stages.length > 0 ? `stage:${targets.stages[0]}` : 'all';
        }
        engineSelect?.setOptions(targets.options, target);
        const stageValues = targets.stages.length ? targets.stages : ['s1'];
        const prevStage = stageSelect?.select.value;
        const nextStage = stageValues.includes(prevStage) ? prevStage : stageValues[0];
        stageSelect?.setOptions(stageValues, nextStage);
      }
      focusBadge.textContent = `Body: ${state.focusBodyId ?? state.activeBodyId ?? '—'} · Target: ${target}${state.crashed ? ' · CRASHED' : ''}`;
    };

    engineSelect = select(container, {
      label: 'Target',
      options: targets.options,
      value: target,
      onChange: (value) => { target = value; },
    });
    container.append(engineSelect.wrap);

    const throttle = slider(container, {
      label: 'Throttle',
      min: 0,
      max: 100,
      step: 1,
      value: 100,
      unit: '%',
      onInput: (value) => controller.setThrottle(value / 100, targetArgs(target)),
    });
    container.append(throttle.wrap);

    container.append(buttonStrip(container, [0, 40, 70, 100].map((pct) => ({
      label: `${pct}%`,
      onClick: () => {
        throttle.set(pct);
        controller.setThrottle(pct / 100, targetArgs(target));
      },
    }))));

    const main = row(container, 'ui-strip');
    main.append(
      button(container, 'IGNITE', () => controller.ignite({ ...targetArgs(target), throttle: Number(throttle.input.value) / 100 }), 'ui-button ui-primary'),
      button(container, 'SHUTDOWN', () => controller.shutdown(targetArgs(target)), 'ui-button ui-danger'),
      button(container, 'RELEASE CLAMPS', () => controller.releaseClamps(), 'ui-button ui-warn'),
    );
    container.append(main);

    const gimbal = section(container, 'Gimbal');
    const gimbalPitch = slider(gimbal, {
      label: 'Pitch', min: -10, max: 10, step: 0.5, value: 0, unit: '°',
      onInput: (value) => controller.setGimbal(value * DEG, Number(gimbalYaw.input.value) * DEG, targetArgs(target)),
    });
    const gimbalYaw = slider(gimbal, {
      label: 'Yaw', min: -10, max: 10, step: 0.5, value: 0, unit: '°',
      onInput: (value) => controller.setGimbal(Number(gimbalPitch.input.value) * DEG, value * DEG, targetArgs(target)),
    });
    gimbal.append(gimbalPitch.wrap, gimbalYaw.wrap);
    gimbal.append(button(gimbal, 'CENTER', () => {
      gimbalPitch.set(0);
      gimbalYaw.set(0);
      controller.setGimbal(0, 0, targetArgs(target));
    }, 'ui-button ui-small'));
    container.append(gimbal);

    const staging = section(container, 'Separation');
    let armed = false;
    const arm = el(container, 'label', { class: 'ui-check' });
    const armInput = el(container, 'input', { type: 'checkbox' });
    armInput.addEventListener('change', () => { armed = armInput.checked; });
    arm.append(armInput, el(container, 'span', { text: 'Safety arm' }));
    stageSelect = select(container, {
      label: 'Stage', options: targets.stages.length ? targets.stages : ['s1'], value: targets.stages[0] ?? 's1',
    });
    update(controller.getUiState());
    const stagingButtons = row(container, 'ui-strip');
    stagingButtons.append(
      button(container, 'STAGE SEPARATE', () => {
        if (!armed) { ctx.flash?.('Arm the separation control first'); return; }
        controller.separateStage(stageSelect.select.value);
      }, 'ui-button ui-danger'),
      button(container, 'FAIRING SPLIT', () => {
        if (!armed) { ctx.flash?.('Arm the separation control first'); return; }
        controller.splitFairing();
      }, 'ui-button ui-warn'),
    );
    staging.append(arm, stageSelect.wrap, stagingButtons);
    container.append(staging);

    const landing = section(container, 'Landing Hardware');
    landing.append(buttonStrip(landing, [
      { label: 'DEPLOY LEGS', onClick: () => controller.setLegsDeploy(true), className: 'ui-button ui-primary' },
      { label: 'STOW LEGS', onClick: () => controller.setLegsDeploy(false) },
    ]));
    landing.append(buttonStrip(landing, [
      { label: 'DEPLOY FINS', onClick: () => controller.setFinsDeploy?.(true), className: 'ui-button ui-primary' },
      { label: 'STOW FINS', onClick: () => {
        roll.set(0); pitch.set(0); yaw.set(0);
        controller.setFinsDeploy?.(false);
      } },
    ]));
    const roll = slider(landing, { label: 'Fin roll', min: -20, max: 20, step: 0.5, value: 0, unit: '°' });
    const pitch = slider(landing, { label: 'Fin pitch', min: -20, max: 20, step: 0.5, value: 0, unit: '°' });
    const yaw = slider(landing, { label: 'Fin yaw', min: -20, max: 20, step: 0.5, value: 0, unit: '°' });
    const applyFins = () => {
      if (Number(roll.input.value) !== 0 || Number(pitch.input.value) !== 0 || Number(yaw.input.value) !== 0) {
        controller.setFinsDeploy?.(true);
      }
      controller.setFinCollective({
        rollRad: Number(roll.input.value) * DEG,
        pitchRad: Number(pitch.input.value) * DEG,
        yawRad: Number(yaw.input.value) * DEG,
      });
    };
    for (const control of [roll, pitch, yaw]) {
      control.input.addEventListener('input', applyFins);
      landing.append(control.wrap);
    }
    landing.append(button(landing, 'ZERO FINS', () => {
      roll.set(0); pitch.set(0); yaw.set(0);
      controller.setFinCollective({ rollRad: 0, pitchRad: 0, yawRad: 0 });
    }, 'ui-button ui-small'));

    const rcs = section(landing, 'RCS');
    const rcsStrip = row(rcs, 'ui-strip');
    const rcsButton = (label, duties) => {
      const node = button(rcs, label, null);
      let held = false;
      let pulse = null;
      let suppressClick = false;
      const release = () => {
        if (!held) return;
        held = false;
        controller.fireRcs({});
      };
      node.addEventListener('pointerdown', (event) => {
        event?.preventDefault?.();
        held = true;
        suppressClick = true;
        if (pulse !== null) { clearTimeout(pulse); pulse = null; }
        controller.fireRcs(duties);
      });
      node.addEventListener('pointerup', release);
      node.addEventListener('pointerleave', release);
      node.addEventListener('pointercancel', release);
      node.addEventListener('click', () => {
        if (suppressClick) { suppressClick = false; return; }
        // Headless .click() (no pointer events): fire a short pulse instead of latching.
        controller.fireRcs(duties);
        if (pulse !== null) clearTimeout(pulse);
        pulse = setTimeout(() => { pulse = null; controller.fireRcs({}); }, 150);
      });
      rcsStrip.append(node);
      return node;
    };
    rcsButton('ROLL −', duties.rollNegative);
    rcsButton('ROLL +', duties.rollPositive);
    rcsButton('PITCH −', duties.pitchNegative);
    rcsButton('PITCH +', duties.pitchPositive);
    rcsButton('YAW −', duties.yawNegative);
    rcsButton('YAW +', duties.yawPositive);
    rcs.append(rcsStrip);
    rcs.append(button(rcs, 'STOP RCS', () => controller.fireRcs({}), 'ui-button ui-small'));
    landing.append(rcs);
    container.append(landing);

    container.append(badge(container, 'MANUAL · source=manual', 'accent'));

    return () => update(controller.getUiState());
  },
};

export default commandDeckPanel;
