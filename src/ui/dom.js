// Tiny DOM helpers for the UI pages (S18). No framework, no build step: the pages are plain ES
// modules, which keeps the Termux/phone workflow and the headless core untouched.
//
// These helpers are the only UI code that assumes a browser; every model module stays DOM-free.

/** Create an element: el('button', { class: 'x', text: 'Go', onclick }, [child]). */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child?.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** A labelled row of controls. */
export function row(label, controls, { className = 'row' } = {}) {
  return el('div', { class: className }, [el('span', { class: 'row-label', text: label }), ...([].concat(controls))]);
}

export function button(label, onClick, props = {}) {
  return el('button', { type: 'button', text: label, onclick: onClick, ...props });
}

export function slider({ min = 0, max = 1, step = 0.01, value = 0, onInput = null, label = null } = {}) {
  const input = el('input', {
    type: 'range',
    min: String(min),
    max: String(max),
    step: String(step),
    value: String(value),
    oninput: onInput ? (event) => onInput(Number(event.target.value)) : null,
  });
  return label === null ? input : row(label, input);
}

export function numberInput({ value = 0, min = null, max = null, step = 'any', onInput = null } = {}) {
  return el('input', {
    type: 'number',
    value: String(value),
    ...(min === null ? {} : { min: String(min) }),
    ...(max === null ? {} : { max: String(max) }),
    step: String(step),
    oninput: onInput ? (event) => onInput(Number(event.target.value)) : null,
  });
}

export function textInput({ value = '', placeholder = '', onInput = null, className = null } = {}) {
  return el('input', {
    type: 'text',
    value: String(value),
    placeholder,
    ...(className ? { class: className } : {}),
    oninput: onInput ? (event) => onInput(event.target.value) : null,
  });
}

export function select({ options = [], value = null, onChange = null } = {}) {
  const node = el('select', {
    onchange: onChange ? (event) => onChange(event.target.value) : null,
  });
  for (const option of options) {
    const entry = typeof option === 'string' ? { value: option, label: option } : option;
    node.append(el('option', { value: entry.value, text: entry.label, selected: entry.value === value }));
  }
  return node;
}

/** "12 345" with a fixed decimal count (no locale surprises between devices). */
export function num(value, decimals = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = value.toFixed(decimals);
  const [whole, fraction] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

export function clear(node) {
  node.replaceChildren();
  return node;
}
