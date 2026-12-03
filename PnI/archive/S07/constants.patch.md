# constants.patch.md — src/config/constants.js (S07)

`engine-layouts.js` and `rcs.js` read `DEFAULTS.angles.fullTurnDeg`. The `DEFAULTS` block shown
in the S07 bundle (lines 220-242) has no `angles` entry, so importing either module throws
`TypeError: Cannot read properties of undefined (reading 'fullTurnDeg')` unless it exists
elsewhere in the file. If `DEFAULTS.angles.fullTurnDeg` is already defined, skip this patch.

Add inside `export const DEFAULTS = deepFreeze({ ... })`, after `tolerance`:

```js
  angles: {
    fullTurnDeg: 360, // one full turn [deg] (definition)
  },
```

No other constants are needed by S07. All physical numbers live in the data files with provenance.
