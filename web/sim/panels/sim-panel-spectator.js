// Viewpoints: every rig camera plus the Ground Control spectator sites.
import { CAMERA_MODES } from '../../../src/render/cameras.js';
import { button, el, section } from '../../../src/ui/panels/dom.js';

const title = (mode) => mode.charAt(0).toUpperCase() + mode.slice(1).replace('-', ' ');

export const spectatorPanel = {
  id: 'spectator',
  title: 'Viewpoints',
  icon: '',
  category: 'view',
  defaultDock: 'right',
  defaultVisible: false,
  defaultOrder: 52,
  render(container, ctx) {
    const { controller } = ctx;
    const engine = controller.renderEngine;
    const guard = (action) => {
      try {
        action();
        engine.sync(controller.sim, controller.session);
        refresh();
      } catch (error) {
        ctx.flash(`view failed: ${error.message}`);
      }
    };

    const rigs = section(container, 'Cameras');
    const grid = el(container, 'div', { class: 'view-grid' });
    const modeButtons = CAMERA_MODES.map((mode) => {
      const node = button(container, title(mode), () => guard(() => controller.setCameraMode(mode)), 'ui-button ui-small');
      grid.append(node);
      return { mode, node };
    });
    rigs.append(grid);

    const zoom = el(container, 'div', { class: 'ui-strip' });
    zoom.append(
      button(container, 'Zoom out', () => guard(() => controller.zoomBy(1.25)), 'ui-button ui-small'),
      button(container, 'Zoom in', () => guard(() => controller.zoomBy(0.8)), 'ui-button ui-small'),
    );
    rigs.append(zoom);
    container.append(rigs);

    const spots = section(container, 'Spectator sites');
    const list = el(container, 'div', { class: 'view-list' });
    const siteName = (id) => controller.getUiState().siteTargets.find((site) => site.id === id)?.name ?? id;
    const spotButtons = engine.listViewpoints().map((viewpoint) => {
      const node = button(container, '', () => guard(() => {
        controller.setViewMode('local');
        controller.setFocusBody(controller.getUiState().controlledBodyId);
        engine.setViewpoint(viewpoint.id);
      }), 'view-spot');
      const range = viewpoint.rangeM >= 1000 ? `${(viewpoint.rangeM / 1000).toFixed(1)} km` : `${Math.round(viewpoint.rangeM)} m`;
      node.append(
        el(container, 'b', { text: viewpoint.name }),
        el(container, 'span', { text: range }),
        el(container, 'small', { text: siteName(viewpoint.siteId) }),
      );
      list.append(node);
      return { id: viewpoint.id, node };
    });
    const leave = button(container, 'Leave spectator site', () => guard(() => engine.setViewpoint(null)), 'ui-button ui-small');
    const manage = el(container, 'a', { class: 'view-link', href: 'zads-bases.html', text: 'Manage sites in Ground Control' });
    spots.append(list, leave, manage);
    container.append(spots);

    function refresh() {
      const active = engine.getViewpoint()?.id ?? null;
      const mode = engine.getCameraMode();
      for (const item of modeButtons) {
        const on = active === null && item.mode === mode;
        item.node.classList.toggle('active', on);
        item.node.setAttribute('aria-pressed', String(on));
      }
      for (const item of spotButtons) {
        item.node.classList.toggle('active', item.id === active);
        item.node.setAttribute('aria-pressed', String(item.id === active));
      }
      leave.hidden = active === null;
    }

    refresh();
    return refresh;
  },
};
