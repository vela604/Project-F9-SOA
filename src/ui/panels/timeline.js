/**
 * S19 Timeline panel: filterable mission event log plus recorder CSV/JSON export.
 */

import { filterTimelineEvents, TIMELINE_CATEGORIES } from '../telemetry-store.js';
import { badge, button, el, section } from './dom.js';

const CATEGORY_LABELS = Object.freeze({
  all: 'All',
  flight: 'Flight',
  separation: 'Separation',
  landing: 'Landing',
  cheat: 'Cheat',
});

function download(container, filename, text, mime) {
  const doc = container.ownerDocument;
  const view = doc?.defaultView;
  const BlobCtor = view?.Blob ?? globalThis.Blob;
  const URLCtor = view?.URL ?? globalThis.URL;
  if (!BlobCtor || !URLCtor?.createObjectURL) return false;
  const url = URLCtor.createObjectURL(new BlobCtor([text], { type: mime }));
  const anchor = el(doc.body, 'a', { href: url, download: filename });
  doc.body.append(anchor);
  anchor.click();
  anchor.remove?.();
  URLCtor.revokeObjectURL(url);
  return true;
}

export const timelinePanel = {
  id: 'timeline',
  title: 'Timeline',
  icon: '🗓',
  category: 'telemetry',
  defaultDock: 'bottom',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 81,
  render(container, ctx) {
    const controller = ctx.controller;
    let category = 'all';
    let signature = '';

    const filterBox = section(container, 'Filter');
    const filterStrip = el(filterBox, 'div', { class: 'ui-strip' });
    filterBox.append(filterStrip);
    container.append(filterBox);
    container.append(filterBox);

    const list = el(container, 'div', { class: 'ui-timeline' });
    container.append(list);

    const exportBox = section(container, 'Recorder Export');
    const status = el(exportBox, 'div', { class: 'ui-muted', text: 'CSV / JSON read session.recorder' });
    const toolbar = el(exportBox, 'div', { class: 'ui-strip' });
    toolbar.append(
      button(toolbar, 'Export CSV', () => {
        const ok = download(container, 'f9-telemetry.csv', controller.exportRecorderCSV(), 'text/csv');
        status.textContent = ok ? 'CSV downloaded' : 'download unavailable';
      }, 'ui-button ui-small'),
      button(toolbar, 'CSV + Units', () => {
        const ok = download(container, 'f9-telemetry-units.csv', controller.exportRecorderCSV({ includeUnits: true }), 'text/csv');
        status.textContent = ok ? 'CSV with units downloaded' : 'download unavailable';
      }, 'ui-button ui-small'),
      button(toolbar, 'Export JSON', () => {
        const ok = download(container, 'f9-telemetry.json', controller.exportRecorderJSON(), 'application/json');
        status.textContent = ok ? 'JSON downloaded' : 'download unavailable';
      }, 'ui-button ui-small ui-primary'),
      button(toolbar, 'Clear Data', () => {
        controller.clearRecorder();
        status.textContent = 'recorder cleared';
        signature = '';
      }, 'ui-button ui-small ui-danger'),
    );
    exportBox.append(toolbar, status);
    container.append(exportBox);

    function rebuildFilters() {
      filterStrip.replaceChildren();
      for (const name of TIMELINE_CATEGORIES) {
        const node = button(filterStrip, CATEGORY_LABELS[name] ?? name, () => {
          category = name;
          for (const other of filterStrip.querySelectorAll('button')) other.classList.toggle('active', other === node);
          signature = '';
        }, `ui-button ui-small${name === category ? ' active' : ''}`);
        filterStrip.append(node);
      }
    }

    function renderList() {
      const events = filterTimelineEvents(controller.session.events.log.list(), { category });
      const next = `${category}|${events.length}|${events[events.length - 1]?.tick ?? -1}`;
      if (next === signature) return;
      signature = next;
      list.replaceChildren();
      if (events.length === 0) {
        list.append(el(list, 'div', { class: 'ui-muted', text: 'no events in this category' }));
        return;
      }
      for (const event of [...events].reverse()) {
        const row = el(list, 'div', { class: `ui-event ui-event-${event.severity}` });
        row.append(badge(row, `T+${event.timeS.toFixed(3)}s`, 'accent'));
        row.append(el(row, 'b', { text: event.type }));
        row.append(el(row, 'span', { class: 'ui-event-message', text: event.message }));
        list.append(row);
      }
    }

    rebuildFilters();
    renderList();

    return () => {
      renderList();
    };
  },
};

export default timelinePanel;
