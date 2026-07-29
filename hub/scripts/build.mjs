// Bundle the hub into a single executable ESM file (same pattern as the v1 runner build).
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const outfile = path.join(root, 'dist', 'switchboard-hub.mjs')

await build({
  entryPoints: [path.join(root, 'src', 'index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: false,
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
})
fs.chmodSync(outfile, 0o755)

// The board bundle ships alongside the binary; build-board.mjs produces it.
const boardDist = path.join(root, 'board', 'dist')
if (fs.existsSync(boardDist)) {
  fs.cpSync(boardDist, path.join(root, 'dist', 'board'), { recursive: true })
}
console.log(`built ${outfile}`)
