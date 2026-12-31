// One vocabulary for the whole control room. The stock shell writes some labels again on every
// refresh, so they are translated as they appear rather than once at mount.
const TERMS = new Map(Object.entries({
  Orbits: 'Trajectory', Trails: 'Flight Path', 'Take Control': 'Command Vehicle',
  'Focus target': 'Tracked vehicle', 'View & Hardware': 'View & Staging', 'VIEW & HARDWARE': 'VIEW & STAGING',
  'Planet View': 'Orbital View', 'Auto Planet View': 'Auto Orbital View',
  'Separate Stage': 'Stage Separation', 'Split Fairing': 'Jettison Fairing',
  IGNITE: 'IGNITION', CUT: 'CUTOFF', FF: 'Fast-Fwd', Keys: 'Shortcuts',
}));

function translate(node) {
  if (node.nodeType === 3) {
    const raw = node.nodeValue;
    const next = TERMS.get(raw) ?? (raw.startsWith('CTRL: ') ? raw.replace('CTRL:', 'CMD:').replace('CAM:', 'VIEW:') : null);
    if (next && next !== raw) node.nodeValue = next;
  } else for (const child of node.childNodes) translate(child);
}

export function mountTerms(root) {
  translate(root);
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') translate(record.target);
      else for (const node of record.addedNodes) translate(node);
    }
  }).observe(root, { subtree: true, childList: true, characterData: true });
}
