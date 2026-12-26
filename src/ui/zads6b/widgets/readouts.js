/**
 * ZADS-6B phase-aware 3-slot hero readouts + Flying header + STALE badge.
 * DOM nodes are created once; updates write textContent only when the text changes.
 */

import { el } from '../../panels/dom.js';

export function setText(node, text) {
  const value = String(text ?? '');
  if (node.textContent !== value) node.textContent = value;
}

export function createReadoutsWidget(doc) {
  const host = { ownerDocument: doc };
  const element = el(host, 'section', { class: 'z6b-hero-zone', 'aria-label': 'Hero readouts' });
  const headerTag = el(host, 'div', { class: 'z6b-hero-header hidden', text: '' });
  const staleBadge = el(host, 'div', { class: 'z6b-stale hidden', text: 'STALE' });
  const hero = el(host, 'div', { class: 'z6b-hero' });

  const slots = [];
  for (let i = 0; i < 3; i += 1) {
    const slot = el(host, 'div', { class: 'z6b-hero-slot' });
    const labelEl = el(host, 'span', { class: 'z6b-hero-label', text: '' });
    const valueEl = el(host, 'span', { class: 'z6b-hero-value', text: '' });
    slot.append(labelEl, valueEl);
    hero.append(slot);
    slots.push({ slot, labelEl, valueEl });
  }

  element.append(headerTag, staleBadge, hero);

  function update(model) {
    if (!model) return;
    const differs = model.lensDiffersFromStick === true;
    headerTag.classList.toggle('hidden', !differs);
    if (differs) setText(headerTag, `Flying ${model.flyingLabel}`);

    const stale = model.stale === true;
    element.classList.toggle('is-stale', stale);
    staleBadge.classList.toggle('hidden', !stale);

    const heroSlots = Array.isArray(model.hero) ? model.hero : [];
    for (let i = 0; i < slots.length; i += 1) {
      const item = heroSlots[i] ?? { id: '', label: '', value: '—', alert: false };
      const row = slots[i];
      row.slot.dataset.slot = item.id ?? '';
      row.slot.classList.toggle('is-alert', Boolean(item.alert));
      row.valueEl.classList.toggle('is-alert', Boolean(item.alert));
      setText(row.labelEl, item.label ?? '');
      setText(row.valueEl, item.value ?? '—');
    }
  }

  function dispose() {
    element.remove?.();
  }

  return { element, headerTag, staleBadge, slots, update, dispose };
}
