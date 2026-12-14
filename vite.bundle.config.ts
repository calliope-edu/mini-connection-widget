/**
 * Builds the prebuilt widget (src/bundle/index.ts) for editors that are not
 * Svelte apps: one self-contained script, dist/bundle/connection-widget.js,
 * exposing `window.CalliopeConnectionWidget`. `pnpm build:bundle`.
 *
 * Built from this repository's own install, so the patched
 * @microbit/microbit-connection (pnpm patchedDependencies) is the one inside.
 */
import { execSync } from 'node:child_process';
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { unwrapLayers } from './src/bundle/unwrap-layers';

/**
 * Moves the stylesheets Vite extracts (calliope-ui's plain .css files, the
 * dialog and toast styles) into the script, which adds them to <head> as it
 * runs: the editor loads one file.
 */
function inlineCss(): Plugin {
  return {
    name: 'inline-css',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      let css = '';
      for (const [name, asset] of Object.entries(bundle)) {
        if (asset.type === 'asset' && name.endsWith('.css')) {
          css += unwrapLayers(String(asset.source));
          delete bundle[name];
        }
      }
      if (!css) return;
      const inject =
        `(function(){if(typeof document==='undefined')return;` +
        `var s=document.createElement('style');s.setAttribute('data-calliope-connection-widget','components');` +
        `s.textContent=${JSON.stringify(css)};document.head.appendChild(s);})();\n`;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.isEntry) chunk.code = inject + chunk.code;
      }
    },
  };
}

function commit(): string {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export default defineConfig({
  plugins: [
    svelte({
      // Component styles travel inside the script, so the bundle is one file.
      compilerOptions: { css: 'injected' },
      preprocess: { style: ({ content }) => ({ code: unwrapLayers(content) }) },
    }),
    inlineCss(),
  ],
  define: {
    __WIDGET_BUILD__: JSON.stringify({ commit: process.env.WIDGET_COMMIT || commit(), builtAt: new Date().toISOString() }),
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: 'dist/bundle',
    emptyOutDir: true,
    // Images (the replug animation) inline too.
    assetsInlineLimit: 100_000_000,
    target: 'es2020',
    sourcemap: true,
    lib: {
      entry: 'src/bundle/index.ts',
      name: 'CalliopeConnectionWidget',
      formats: ['iife'],
      fileName: () => 'connection-widget.js',
    },
  },
});
