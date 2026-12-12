/**
 * Takes calliope-ui's styles out of their cascade layers
 * (`@layer calliope.components { … }` → the rules inside). In an editor's
 * page any unlayered rule beats a layered one whatever its specificity, so a
 * CSS reset there (Chakra's `button { border: 0 }` in the MicroPython
 * editor) would strip the widget's buttons. Unlayered, its class selectors win
 * over such element selectors again.
 */
export function unwrapLayers(css: string): string {
  let out = '';
  let i = 0;
  const layer = /@layer\b[^;{]*([;{])/g;
  for (let m = layer.exec(css); m; m = layer.exec(css)) {
    out += css.slice(i, m.index);
    if (m[1] === ';') {
      // A layer order statement: nothing to keep.
      i = layer.lastIndex;
      continue;
    }
    // Keep the block's content, drop its braces.
    let depth = 1;
    let j = layer.lastIndex;
    for (; j < css.length && depth > 0; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
    }
    out += unwrapLayers(css.slice(layer.lastIndex, j - 1));
    i = j;
    layer.lastIndex = j;
  }
  return out + css.slice(i);
}
