/**
 * S18 Camera & View panel: nine cameras, local/planet view, focus body, quality and overlays.
 */

import { CAMERA_MODES, VIEW_MODES } from '../../render/cameras.js';
import { QUALITY_NAMES } from '../../render/quality.js';
import { OVERLAY_FLAGS } from '../../render/debug-overlays.js';
import { badge, button, buttonStrip, checkbox, el, section, select } from './dom.js';

const OVERLAY_LABELS = Object.freeze({
  comMarker: 'COM',
  bodyAxes: 'Body Axes',
  velocityVector: 'Velocity',
  thrustVector: 'Thrust',
  aeroVector: 'Aero',
  wireframe: 'Wireframe',
});

export const cameraViewPanel = {
  id: 'camera-view',
  title: 'Camera & View',
  icon: '🎥',
  category: 'view',
  defaultDock: 'right',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 50,
  render(container, ctx) {
    const controller = ctx.controller;

    const camera = select(container, {
      label: 'Camera mode',
      options: [...CAMERA_MODES],
      value: controller.renderEngine?.getCameraMode?.() ?? 'chase',
      onChange: (value) => controller.setCameraMode(value),
    });
    container.append(camera.wrap);

    const view = section(container, 'View mode');
    const viewStrip = buttonStrip(view, VIEW_MODES.map((mode) => ({
      label: mode === 'local' ? 'Local' : 'Planet',
      className: `ui-button ${mode === 'local' ? 'active' : ''}`,
      onClick: () => {
        controller.setViewMode(mode);
        for (const other of viewStrip.querySelectorAll('button')) {
          other.classList.toggle('active', other.textContent.toLowerCase() === mode);
        }
      },
    })));
    view.append(viewStrip);
    container.append(view);

    const focus = select(container, {
      label: 'Focus body',
      options: [],
      onChange: (value) => controller.setFocusBody(value || null),
    });
    container.append(focus.wrap);

    const quality = section(container, 'Quality');
    const qualityState = () => controller.renderEngine?.quality ?? { preset: 'medium', shadows: true, atmosphere: true, plumes: true, ocean: true };
    const qualitySelect = select(quality, {
      label: 'Preset',
      options: [...QUALITY_NAMES],
      value: qualityState().preset,
      onChange: (value) => controller.setQuality(value),
    });
    quality.append(qualitySelect.wrap);
    const knobs = ['shadows', 'atmosphere', 'plumes', 'ocean'].map((key) => {
      const control = checkbox(quality, {
        label: key[0].toUpperCase() + key.slice(1),
        checked: Boolean(qualityState()[key]),
        onChange: (value) => {
          const preset = qualityState().preset;
          controller.setQuality({ preset, [key]: value });
        },
      });
      quality.append(control.wrap);
      return { key, control };
    });
    container.append(quality);

    const overlays = section(container, 'Debug Overlays');
    const overlayFlags = { ...(controller.renderEngine?.overlays?.flags ?? {}) };
    const overlayControls = [];
    for (const name of OVERLAY_FLAGS) {
      const control = checkbox(overlays, {
        label: OVERLAY_LABELS[name] ?? name,
        checked: Boolean(overlayFlags[name]),
        onChange: (value) => {
          overlayFlags[name] = value;
          controller.setOverlays({ [name]: value });
        },
      });
      overlays.append(control.wrap);
      overlayControls.push({ name, control });
    }
    container.append(overlays);
    container.append(badge(container, '9 cameras · 2 views', 'accent'));

    let bodySignature = '';
    return () => {
      const state = controller.getUiState();
      const signature = state.bodyIds.join('|');
      if (signature !== bodySignature) {
        bodySignature = signature;
        const previous = focus.select.value;
        focus.setOptions(state.bodyIds.map((id) => ({ value: id, label: id })), previous || state.activeBodyId);
      }
      qualitySelect.set(qualityState().preset);
      const current = qualityState();
      for (const knob of knobs) knob.control.set(Boolean(current[knob.key]));
      const flags = controller.renderEngine?.overlays?.flags ?? overlayFlags;
      for (const item of overlayControls) item.control.set(Boolean(flags[item.name]));
      camera.set(controller.renderEngine?.getCameraMode?.() ?? 'chase');
      for (const btn of viewStrip.querySelectorAll('button')) {
        btn.classList.toggle('active', btn.textContent.toLowerCase() === (controller.renderEngine?.getViewMode?.() ?? 'local'));
      }
    };
  },
};

export const cameraModes = CAMERA_MODES;
export const viewModes = VIEW_MODES;
export default cameraViewPanel;
