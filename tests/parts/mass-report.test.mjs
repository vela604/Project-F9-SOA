import { test, assert } from '../harness.mjs';
import { runScript } from '../helpers.mjs';

test('mass-report prints shipped structures and evidence-classified external references', () => {
  const result = runScript('tests/mass-report.mjs');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  for (const id of [
    'f9b5-fairing-half',
    'f9b5-interstage',
    'f9b5-engine-section-skirt',
    'f9b5-payload-adapter',
    'f9b5-landing-legs',
  ]) {
    assert.ok(result.stdout.includes(id), 'missing report for ' + id);
  }
  assert.ok(result.stdout.includes('SHIPPED STRUCTURE PART REPORTS'));
  assert.ok(result.stdout.includes('EXTERNAL F9B5 REFERENCE COMPARISONS'));
  assert.ok(result.stdout.includes('F9 fairing, both halves (research estimate)'));
  assert.ok(result.stdout.includes('Reference type: research estimate (not a SpaceX manufacturer specification)'));
  assert.ok(result.stdout.includes('Reference mass: 1700.0 kg'));
  assert.ok(result.stdout.includes('Reference mass: 1800.0 kg'));
  assert.ok(result.stdout.includes('Reference mass: 1900.0 kg'));
  assert.ok(result.stdout.includes('thesis engineering estimate (not a SpaceX manufacturer specification)'));
  assert.ok(result.stdout.includes('F9 fairing, both halves (nominal thesis estimate)'));
  assert.ok(result.stdout.includes('F9 fairing and payload adapter (thesis subtotal)'));
  assert.ok(result.stdout.includes('f9b5-fairing-half x 2, f9b5-payload-adapter x 1'));
  assert.ok(result.stdout.includes('25.4 mm at 48 kg/m^3'));
  assert.ok(result.stdout.includes('not established'));
  assert.ok(!result.stdout.includes('Published: 1900.0 kg'));
  assert.ok(!result.stdout.includes('Published: 22200.0 kg'));
  assert.ok(!result.stdout.includes('Published: 4000.0 kg'));
  assert.ok(result.stdout.includes('f9b5-fairing-half x 2'));
  assert.ok(result.stdout.includes('F9B5 first stage dry mass'));
  assert.ok(result.stdout.includes('F9 second stage dry mass'));
  assert.ok(result.stdout.includes('NOT COMPUTED'));
});

test('mass-report --suggest is read-only and excludes the uncalibrated fairing half', () => {
  const result = runScript('tests/mass-report.mjs', ['--suggest']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes('SUGGESTED LAYER-3 RESIDUALS'));
  assert.ok(result.stdout.includes('No shipped part has an expectedKg calibration value.'));
  assert.ok(!result.stdout.includes('Suggested L3 residual'));
  assert.ok(!result.stdout.includes('f9b5-fairing-half'));
  assert.ok(result.stdout.includes('Nothing is written to the data files'));
});

test('mass-report rejects unknown CLI arguments', () => {
  const result = runScript('tests/mass-report.mjs', ['--unknown-option']);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('Unknown argument'));
});
