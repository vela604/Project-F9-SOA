// sim-full panel catalogue and workspace presets (S18a, Plan §9.2).
//
// The ids here are the contract between the page, the layout store and the panel renderers. A panel
// entry is only metadata; the actual renderer lives with the page (DOM) or its model module.
//
// Workspace presets say which panels a phase cares about: Ascent keeps the throttle deck and the
// flight numbers up, Staging opens the body cards, Landing brings the camera and legs forward,
// Orbit favours graphs, and Debug exposes the cheat/quicksave tools.

import { createPanelRegistry } from './panel-registry.js';

export const SIM_PANELS = Object.freeze([
  Object.freeze({ id: 'telemetry', title: 'Telemetry', group: 'flight', description: 'Number panels from the recorder channel registry', defaultDock: 'left', defaultOrder: 0 }),
  Object.freeze({ id: 'graphs', title: 'Graphs', group: 'flight', description: 'Channel plots over the sampled run', defaultDock: 'left', defaultOrder: 1 }),
  Object.freeze({ id: 'events', title: 'Event timeline', group: 'flight', description: 'Tick-stamped event log', defaultDock: 'left', defaultOrder: 2 }),
  Object.freeze({ id: 'command-deck', title: 'Command deck', group: 'vehicle', description: 'Throttle, gimbal, ignite, staging, fairing, legs, fins and RCS', defaultDock: 'right', defaultOrder: 0 }),
  Object.freeze({ id: 'fueling', title: 'Fueling', group: 'vehicle', description: 'Master load and per-tank loading', defaultDock: 'right', defaultOrder: 1 }),
  Object.freeze({ id: 'bodies', title: 'Bodies', group: 'vehicle', description: 'One card per rigid body; focus, follow and camera', defaultDock: 'right', defaultOrder: 2 }),
  Object.freeze({ id: 'environment', title: 'Environment', group: 'world', description: 'Wind, atmosphere offset and slosh switch', defaultDock: 'right', defaultOrder: 3 }),
  Object.freeze({ id: 'time', title: 'Time controls', group: 'flight', description: 'Pause, single step, scale and fast-forward', defaultDock: 'bottom', defaultOrder: 0 }),
  Object.freeze({ id: 'camera', title: 'Camera', group: 'view', description: 'Camera rig registry, local and planet view', defaultDock: 'bottom', defaultOrder: 1 }),
  Object.freeze({ id: 'quality', title: 'Quality', group: 'view', description: 'Resolution scale, shadows and effects', defaultDock: 'bottom', defaultOrder: 2 }),
  Object.freeze({ id: 'glossary', title: 'Glossary', group: 'view', description: 'Terms used by the simulator', defaultDock: 'right', defaultOrder: 4 }),
  Object.freeze({ id: 'quicksave', title: 'Quicksave', group: 'debug', description: 'Named checkpoints and restore', defaultDock: 'right', defaultOrder: 5 }),
  Object.freeze({ id: 'cheat', title: 'Cheat / debug', group: 'debug', description: 'State edits; a cheated run is always flagged', defaultDock: 'right', defaultOrder: 6 }),
  Object.freeze({ id: 'layout', title: 'Layout', group: 'debug', description: 'Panel visibility, order and layout export', defaultDock: 'right', defaultOrder: 7 }),
]);

export const SIM_WORKSPACES = Object.freeze({
  Ascent: Object.freeze({
    title: 'Ascent',
    description: 'Throttle, gimbal, flight numbers and the event timeline',
    panels: Object.freeze({
      'command-deck': { dock: 'right', order: 0 },
      telemetry: { dock: 'left', order: 0 },
      graphs: { dock: 'left', order: 1 },
      events: { dock: 'left', order: 2 },
      time: { dock: 'bottom', order: 0 },
      camera: { dock: 'bottom', order: 1 },
      quality: { dock: 'bottom', order: 2 },
      bodies: { dock: 'right', order: 1 },
      cheat: { hidden: true },
      layout: { hidden: true },
      quicksave: { hidden: true },
      glossary: { hidden: true },
      fueling: { hidden: true },
      environment: { hidden: true },
    }),
  }),
  Staging: Object.freeze({
    title: 'Staging',
    description: 'Body cards, separation and the upper-stage deck',
    panels: Object.freeze({
      bodies: { dock: 'right', order: 0 },
      'command-deck': { dock: 'right', order: 1 },
      telemetry: { dock: 'left', order: 0 },
      events: { dock: 'left', order: 1 },
      graphs: { dock: 'left', order: 2 },
      time: { dock: 'bottom', order: 0 },
      camera: { dock: 'bottom', order: 1 },
      cheat: { hidden: true },
      layout: { hidden: true },
      quicksave: { hidden: true },
      glossary: { hidden: true },
      fueling: { hidden: true },
      environment: { hidden: true },
      quality: { hidden: true },
    }),
  }),
  Landing: Object.freeze({
    title: 'Landing',
    description: 'Camera, legs, RCS and the landing body',
    panels: Object.freeze({
      'command-deck': { dock: 'right', order: 0 },
      bodies: { dock: 'right', order: 1 },
      telemetry: { dock: 'left', order: 0 },
      events: { dock: 'left', order: 1 },
      camera: { dock: 'bottom', order: 0 },
      time: { dock: 'bottom', order: 1 },
      graphs: { hidden: true },
      quality: { hidden: true },
      cheat: { hidden: true },
      layout: { hidden: true },
      quicksave: { hidden: true },
      glossary: { hidden: true },
      fueling: { hidden: true },
      environment: { hidden: true },
    }),
  }),
  Orbit: Object.freeze({
    title: 'Orbit',
    description: 'Graphs, telemetry, time controls and the planet camera',
    panels: Object.freeze({
      graphs: { dock: 'left', order: 0 },
      telemetry: { dock: 'left', order: 1 },
      events: { dock: 'left', order: 2 },
      time: { dock: 'bottom', order: 0 },
      camera: { dock: 'bottom', order: 1 },
      bodies: { dock: 'right', order: 0 },
      'command-deck': { dock: 'right', order: 1, collapsed: true },
      cheat: { hidden: true },
      layout: { hidden: true },
      quicksave: { hidden: true },
      glossary: { hidden: true },
      fueling: { hidden: true },
      environment: { hidden: true },
      quality: { hidden: true },
    }),
  }),
  Debug: Object.freeze({
    title: 'Debug',
    description: 'Cheat, quicksave, layout export and the recorder',
    panels: Object.freeze({
      cheat: { dock: 'right', order: 0 },
      quicksave: { dock: 'right', order: 1 },
      layout: { dock: 'right', order: 2 },
      telemetry: { dock: 'left', order: 0 },
      events: { dock: 'left', order: 1 },
      graphs: { dock: 'left', order: 2 },
      time: { dock: 'bottom', order: 0 },
      camera: { dock: 'bottom', order: 1 },
      quality: { dock: 'bottom', order: 2 },
      'command-deck': { hidden: true, dock: 'left' },
      fueling: { hidden: true },
      environment: { hidden: true },
      bodies: { hidden: true },
      glossary: { hidden: true },
    }),
  }),
});

/** The sim-full panel registry (immutable). */
export function createSimPanelRegistry() {
  return createPanelRegistry(SIM_PANELS);
}

export const SIM_WORKSPACE_IDS = Object.freeze(Object.keys(SIM_WORKSPACES));
