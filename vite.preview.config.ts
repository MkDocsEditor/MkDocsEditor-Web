import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'

const outDir = 'dist-preview'

/**
 * The standalone markdown renderer for the Android app, in two builds (`npm run build:preview`):
 * - the default one: `mkdocs-renderer.js` and `mkdocs-renderer.css`, which every preview loads;
 * - `--mode print`: `mkdocs-renderer-print.css`, the print stylesheet with its fonts inlined
 *   (about 0.5 MB), which only the print template loads. It runs second and keeps the files of
 *   the first.
 */
export default defineConfig(({ mode }) =>
  mode === 'print'
    ? {
        publicDir: false,
        build: {
          target: 'es2022',
          outDir,
          emptyOutDir: false,
          // the fonts go into the stylesheet: the app loads nothing from elsewhere
          assetsInlineLimit: () => true,
          rollupOptions: {
            input: fileURLToPath(new URL('./src/markdown/print.css', import.meta.url)),
            output: { assetFileNames: 'mkdocs-renderer-print[extname]' },
          },
        },
      }
    : {
        publicDir: false,
        define: {
          'process.env.NODE_ENV': JSON.stringify('production'),
        },
        build: {
          target: 'es2022',
          outDir,
          emptyOutDir: true,
          cssCodeSplit: false,
          lib: {
            entry: fileURLToPath(new URL('./src/markdown/rendererEntry.ts', import.meta.url)),
            formats: ['iife'],
            name: 'MkDocsRendererBundle',
            fileName: () => 'mkdocs-renderer.js',
            cssFileName: 'mkdocs-renderer',
          },
          rollupOptions: {
            output: {
              comments: { legal: true },
            },
          },
        },
      },
)
