import { tokenize } from '../../tools/lib/js-lex.mjs';
import { assert, test } from '../harness.mjs';

const numbers = (src) => tokenize(src).filter((t) => t.type === 'num').map((t) => t.value);

test('numbers in comments, strings, regexes and template text are not code', () => {
  const src = [
    '// 1',
    '/* 2 */',
    "const a = '3' + \"4\" + `5`;",
    'const r = /6[/]7/g;',
    'const s = x.replace(/\\/8/, "");',
    'const real = 9;',
  ].join('\n');
  assert.deepEqual(numbers(src), ['9']);
});

test('template substitutions are code, including nested ones', () => {
  assert.deepEqual(numbers('`a ${ {k: 11}.k + `b ${12} c` } 13 ${14}` + 15'), ['11', '12', '14', '15']);
});

test('a "/" at a template boundary is read correctly', () => {
  assert.deepEqual(numbers('`${a}${/[0-9_]1/.test(b)}` + 2'), ['2']);
  assert.deepEqual(numbers('`${ {} }` / 3 / 4'), ['3', '4']);
});

test('division is not mistaken for a regex', () => {
  assert.deepEqual(numbers('a / 2 / 3; (b) / 4; c[0] / 5; d++ / 6; o.in / 7 / 8'),
    ['2', '3', '4', '0', '5', '6', '7', '8']);
});

test('every numeric literal form is one token; identifiers with digits are not numbers', () => {
  assert.deepEqual(numbers('J2 + G0 + vec3 + .5 + 1_000 + 3e-4 + 0x1F + 10n + 2.'),
    ['.5', '1_000', '3e-4', '0x1F', '10n', '2.']);
});

test('line numbers survive multi-line comments and templates', () => {
  const found = tokenize('/*\n\n*/\n`\n${\n1}\n`;\n2').filter((t) => t.type === 'num');
  assert.deepEqual(found.map((t) => t.line), [6, 8]);
});

test('unterminated input is an error, never silently skipped', () => {
  for (const src of ['/* x', "'x", '`x', '`x ${1']) assert.throws(() => tokenize(src), SyntaxError);
});
