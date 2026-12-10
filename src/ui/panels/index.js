/**
 * S18 default command-room panel set.
 *
 * S19 telemetry/graphs/bodies panels register here too; the registry contract is unchanged.
 */

import { commandDeckPanel } from './command-deck.js';
import { fuelingPanel } from './fueling.js';
import { environmentPanel } from './environment.js';
import { timeControlsPanel } from './time-controls.js';
import { cameraViewPanel } from './camera-view.js';
import { cheatScenarioPanel } from './cheat-scenario.js';

export const DEFAULT_PANELS = Object.freeze([
  commandDeckPanel,
  fuelingPanel,
  environmentPanel,
  timeControlsPanel,
  cameraViewPanel,
  cheatScenarioPanel,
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
};
