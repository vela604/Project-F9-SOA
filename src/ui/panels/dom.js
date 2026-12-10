/**
 * Tiny DOM helpers shared by the S18 panels.
 *
 * Nothing here runs at import time and nothing references `document` at module scope, so the panel
 * modules stay importable in Node for the headless registry tests. `container.ownerDocument` is used
 * so a panel can be rendered into any document.
 */

export const docOf = (container) => container.ownerDocument ?? globalThis.document;

export function el(container, tag, attrs = {}, children = []) {
  const doc = docOf(container);
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'checked' || key === 'disabled' || key === 'selected') node[key] = Boolean(value);
    else if (key === 'value') node.value = value;
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

export function section(container, title, className = '') {
  const box = el(container, 'section', { class: `ui-section ${className}`.trim() });
  box.append(el(container, 'h4', { class: 'ui-section-title', text: title }));
  return box;
}

export function row(container, className = 'ui-row') {
  return el(container, 'div', { class: className });
}

export function button(container, label, onClick, className = 'ui-button') {
  return el(container, 'button', { class: className, type: 'button', text: label, onClick });
}

export function buttonStrip(container, items, className = 'ui-strip') {
  const strip = row(container, className);
  for (const item of items) strip.append(button(container, item.label, item.onClick, item.className ?? 'ui-button'));
  return strip;
}

export function slider(container, { label, min = 0, max = 100, step = 1, value = 0, unit = '', onInput, format = null }) {
  const wrap = el(container, 'label', { class: 'ui-slider' });
  const head = row(container, 'ui-slider-head');
  head.append(el(container, 'span', { text: label }));
  const readout = el(container, 'b', { class: 'ui-num', text: format ? format(value) : `${value}${unit}` });
  head.append(readout);
  const input = el(container, 'input', { type: 'range', min, max, step, value });
  input.addEventListener('input', () => {
    const next = Number(input.value);
    readout.textContent = format ? format(next) : `${next}${unit}`;
    onInput?.(next);
  });
  wrap.append(head, input);
  return { wrap, input, readout, set(v) { input.value = String(v); readout.textContent = format ? format(v) : `${v}${unit}`; } };
}

export function select(container, { label, options = [], value = '', onChange }) {
  const wrap = el(container, 'label', { class: 'ui-select' });
  const head = row(container, 'ui-select-head');
  head.append(el(container, 'span', { text: label }));
  const node = el(container, 'select');
  const fill = (nextOptions, nextValue = value) => {
    node.replaceChildren();
    for (const option of nextOptions) {
      const item = typeof option === 'string' ? { value: option, label: option } : option;
      node.append(el(container, 'option', { value: item.value, text: item.label ?? item.value }));
    }
    if (nextValue !== undefined && nextValue !== null) node.value = String(nextValue);
  };
  fill(options, value);
  node.addEventListener('change', () => onChange?.(node.value));
  wrap.append(head, node);
  return { wrap, select: node, setOptions: fill, set(v) { node.value = String(v); } };
}

export function checkbox(container, { label, checked = false, onChange }) {
  const wrap = el(container, 'label', { class: 'ui-check' });
  const input = el(container, 'input', { type: 'checkbox', checked });
  input.addEventListener('change', () => onChange?.(input.checked));
  wrap.append(input, el(container, 'span', { text: label }));
  return { wrap, input, set(v) { input.checked = Boolean(v); } };
}

export function badge(container, text, tone = 'accent') {
  return el(container, 'span', { class: `ui-badge ui-badge-${tone}`, text });
}

export function readout(container, label) {
  const wrap = el(container, 'div', { class: 'ui-readout' });
  wrap.append(el(container, 'span', { text: label }), el(container, 'b', { text: '–' }));
  return wrap;
}
