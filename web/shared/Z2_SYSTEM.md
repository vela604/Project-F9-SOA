# ZADS Z2 design guide

## Rules
- Light, quiet, engineering studio. Mist #dce1e8, ink #14171c, soft #626b78. Cobalt accent #2456c9, deep blue #22345c, amber #9a5b08 for payload and CG.
  Workbench levels tint `--accent`: part cobalt, family indigo, stack teal, mission amber, payload plum.
- Type (`z2-fonts.css`, link it on every page): SpaceXFont wordmark only; Archivo 112% headings;
  IBM Plex Sans body and controls; IBM Plex Mono numbers. system-ui is only a fallback.
- Light only for now; dark mode is deferred.
- Glass only on layers that content scrolls under or floats over (sticky tabs, toast).
- Dots are only a gentle 2 s bridge between states. No bursts, flashes or glows.
- One ZADS element, scroll moves it. Pads sit on a plinth with a soft shadow, never floating bare.
- Open space, hairlines, sentence case. Honour reduced motion.
- Real data from data/; label design targets and anything the sim does not use.

## Files
- `z2-theme.css`: tokens and components. `z2-theme.js`: theme, navigation (`PAGES`).
- `index.html` is the reference identity. It stays light and keeps its own styles and `PAGES`
  cards; a new page needs one line there and one in `z2-theme.js`.

## New workbench page
```html
<script>try{document.documentElement.dataset.theme=localStorage.getItem('zads.theme.v1')==='dark'?'dark':'light'}catch{}</script>
<link rel="stylesheet" href="z2-theme.css">
<header class="z-top"></header>
<script type="module">
  import { mountShell } from './z2-theme.js';
  mountShell(document.querySelector('.z-top'), 'this-page.html');
</script>
```

## Tokens
`--mist` page · `--surface` drawing area · `--raise` inputs and toasts · `--ink` · `--soft` ·
`--line` hairline · `--edge` control border · `--wash` hover · `--hull` drawing fill ·
`--warn` failures only. Never hard-code a colour in a page; canvas code listens for `zads:theme`.

## Components
`.z-tabs` · `.z-btn[.solid]` (one solid per view) · `.z-row` · `.z-field` · `.z-kv` ·
`.z-table` in `.z-scroll` · `.z-list` · `.z-bar` · `details/summary`.

## Stored data
`zads.theme.v1` theme · `f9soa.fleet.v1` fleet (export format) ·
`f9soa.hardwareOverrides.v1` shared hardware · `f9soa.launch.v1` sim handoff ·
`f9soa.sites.v1` sites · `f9soa.viewpoints.v1` spectator viewpoints.
