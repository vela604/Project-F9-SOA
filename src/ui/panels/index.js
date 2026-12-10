/**
 * S18/S19 default command-room panel set.
 *
 * S18: command deck, fueling, environment, time, camera/view, cheat/scenario.
 * S19: telemetry, graphs, bodies, timeline, glossary.
 */

import { commandDeckPanel } from './command-deck.js';
import { fuelingPanel } from './fueling.js';
import { environmentPanel } from './environment.js';
import { timeControlsPanel } from './time-controls.js';
import { cameraViewPanel } from './camera-view.js';
import { cheatScenarioPanel } from './cheat-scenario.js';
import { telemetryPanel } from './telemetry.js';
import { graphsPanel } from './graphs.js';
import { bodiesPanel } from './bodies.js';
import { timelinePanel } from './timeline.js';
import { glossaryPanel } from './glossary.js';

export const DEFAULT_PANELS = Object.freeze([
  commandDeckPanel,
  fuelingPanel,
  environmentPanel,
  timeControlsPanel,
  cameraViewPanel,
  cheatScenarioPanel,
  telemetryPanel,
  graphsPanel,
  bodiesPanel,
  timelinePanel,
  glossaryPanel,
]);

export function registerDefaultPanels(registry) {
  for (const panel of DEFAULT_PANELS) registry.register(panel);
  return registry;
}

export {
  commandDeckPanel,
  fuelingPanel,
  environmentPanel,
  timeControlsPanel,
  cameraViewPanel,
  cheatScenarioPanel,
  telemetryPanel,
  graphsPanel,
  bodiesPanel,
  timelinePanel,
  glossaryPanel,
};
