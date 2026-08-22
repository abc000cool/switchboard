#!/usr/bin/env node
// Thin wrapper: the demo itself lives in the hub package (`switchboard-hub demo`,
// hub/src/demo.ts) so the published npx path and this repo script are the same
// code. What this wrapper adds is the repo-local wiring — the agent CLI is the
// checkout's own build instead of an npx fetch of the published package, so a
// source change here is what the demo exercises.
//
//   node scripts/demo.mjs                 # 2 clones in a temp dir
//   node scripts/demo.mjs --clones 3 --dir ~/switchboard-demo
//   node scripts/demo.mjs --stop          # stop the hub started by a previous run

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLI = path.join(REPO, 'cli', 'dist', 'switchboard.mjs')
const HUB = path.join(REPO, 'hub')

if (!fs.existsSync(CLI)) {
  console.error(`The CLI bundle is missing at ${CLI}\nBuild it first:  cd ${path.join(REPO, 'cli')} && npm install && npm run build`)
  process.exit(1)
}

const child = spawn(
  path.join(HUB, 'node_modules/.bin/tsx'),
  [path.join(HUB, 'src/index.ts'), 'demo', ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    env: { ...process.env, SWITCHBOARD_AGENT_CLI: CLI },
  },
)
child.on('close', (code) => process.exit(code ?? 1))
