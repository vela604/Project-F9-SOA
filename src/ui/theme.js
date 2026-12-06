// Dark mission-control theme (S18a, Plan §9.2, D10).
//
// The theme is data: colour, font and spacing tokens plus CSS variables the pages install on :root.
// Panels and pages never hardcode a colour of their own, so a later light/high-contrast theme is a
// second token set rather than a search-and-replace through the UI.

export const THEME = Object.freeze({
  id: 'mission-control-dark',
  color: Object.freeze({
    background: '#05080f',
    panel: '#0a1220',
    panelAlt: '#0e1a2b',
    border: '#1d3550',
    borderStrong: '#2c5378',
    text: '#d7e6f7',
    muted: '#7f97b3',
    accent: '#46a6ff',
    accentDim: '#1f4a72',
    ok: '#52d99a',
    warn: '#ffb340',
    danger: '#ff5d5d',
    grid: '#142538',
  }),
  font: Object.freeze({
    family: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    sizePx: 12,
    lineHeight: 1.45,
    headingPx: 13,
  }),
  panel: Object.freeze({
    headerPx: 30,
    railWidthPx: 320,
    maxWidthPx: 380,
    maxHeightPx: 420,
  }),
  radiusPx: 4,
  spacingPx: 8,
});

const HEADER_TOKENS = Object.freeze({
  font: { family: 'family', sizePx: 'size', lineHeight: 'line-height', headingPx: 'heading-size' },
  panel: {
    headerPx: 'header-height',
    railWidthPx: 'rail-width',
    maxWidthPx: 'max-width',
    maxHeightPx: 'max-height',
  },
});

/** Flat `--ui-*` CSS variables for a theme. Deterministic key order. */
export function themeCssVariables(theme = THEME) {
  if (!theme || typeof theme !== 'object') throw new TypeError('themeCssVariables: needs a theme');
  const lines = [];
  for (const [name, value] of Object.entries(theme.color ?? {})) lines.push(`--ui-color-${name}: ${value};`);
  for (const [name, value] of Object.entries(theme.font ?? {})) {
    const token = HEADER_TOKENS.font[name] ?? name;
    const suffix = name.endsWith('Px') ? 'px' : '';
    lines.push(`--ui-font-${token}: ${value}${suffix};`);
  }
  for (const [name, value] of Object.entries(theme.panel ?? {})) {
    const token = HEADER_TOKENS.panel[name] ?? name;
    lines.push(`--ui-panel-${token}: ${value}px;`);
  }
  lines.push(`--ui-radius: ${theme.radiusPx}px;`);
  lines.push(`--ui-spacing: ${theme.spacingPx}px;`);
  return lines.join('\n');
}

/** A complete `selector { ... }` rule installing the theme variables. */
export function themeCss(selector = ':root', theme = THEME) {
  if (typeof selector !== 'string' || selector.trim().length === 0) {
    throw new TypeError('themeCss: selector must be a non-empty string');
  }
  return `${selector} {\n${themeCssVariables(theme)}\n}`;
}
