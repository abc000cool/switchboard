// Builds the board SPA: bundles board/src/app.tsx (react, jsx automatic, minified)
// to board/dist/app.js and copies index.html + board.css alongside it. The hub
// serves board/dist as-is — no dev server, no external assets.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const hubRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const boardDir = path.join(hubRoot, 'board')
const distDir = path.join(boardDir, 'dist')

fs.mkdirSync(distDir, { recursive: true })

await esbuild.build({
  entryPoints: [path.join(boardDir, 'src', 'app.tsx')],
  outfile: path.join(distDir, 'app.js'),
  bundle: true,
  minify: true,
  format: 'esm',
  jsx: 'automatic',
  target: ['es2022'],
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
})

fs.copyFileSync(path.join(boardDir, 'index.html'), path.join(distDir, 'index.html'))
fs.copyFileSync(path.join(boardDir, 'src', 'board.css'), path.join(distDir, 'board.css'))

const size = fs.statSync(path.join(distDir, 'app.js')).size
console.log(`board built → ${path.relative(hubRoot, distDir)} (app.js ${(size / 1024).toFixed(0)} KiB)`)
