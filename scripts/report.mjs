#!/usr/bin/env node
// Thin wrapper: the report itself lives in the hub package (`switchboard-hub report`,
// hub/src/report.ts) so the published npx path and this repo script are the same code.
// The metrics, the flags and the readable form are all the subcommand's; this file only
// spawns the checkout's own source so a source change here is what the report exercises.
//
//   node scripts/report.mjs --data-dir <hub data dir> [--since 24h|7d|<ISO>] [--json]
//   node scripts/report.mjs --repo <url> [--since 24h|7d|<ISO>] [--json]

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const HUB = path.join(REPO, 'hub')

const child = spawn(
  path.join(HUB, 'node_modules/.bin/tsx'),
  [path.join(HUB, 'src/index.ts'), 'report', ...process.argv.slice(2)],
  { stdio: 'inherit' },
)
child.on('close', (code) => process.exit(code ?? 1))
