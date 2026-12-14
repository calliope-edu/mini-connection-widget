import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unwrapLayers } from '../src/bundle/unwrap-layers.ts';

test('a layer block keeps its rules, without the layer around them', () => {
  assert.equal(
    unwrapLayers('@layer calliope.components { .cui-btn { border: 1px solid; } }'),
    ' .cui-btn { border: 1px solid; } ',
  );
});

test('nested layers and media queries inside them are unwrapped too', () => {
  assert.equal(
    unwrapLayers('@layer a{@layer b{.x{color:red}}@media (min-width:1px){.y{color:blue}}}'),
    '.x{color:red}@media (min-width:1px){.y{color:blue}}',
  );
});

test('layer order statements go, the rules around them stay', () => {
  assert.equal(
    unwrapLayers('@layer calliope.tokens, calliope.components;.a{top:0}'),
    '.a{top:0}',
  );
});

test('CSS without layers is left as it is', () => {
  const css = '.a{top:0}@media print{.b{display:none}}';
  assert.equal(unwrapLayers(css), css);
});
