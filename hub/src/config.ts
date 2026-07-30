// Hub configuration: flags > env > defaults. One hub process serves one team+repo.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Load KEY=VALUE lines from an env file into process.env, without a dependency and
 * without ever throwing. Real environment variables always win, so an exported key
 * overrides the file. Model keys are the reason this exists: they must never be
 * committed, and `hub/.env` is gitignored.
 *
 * Looked for at SWITCHBOARD_ENV_FILE, else `.env` in the working directory.
 */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const candidate = env.SWITCHBOARD_ENV_FILE ?? path.join(cwd, '.env')
  let raw: string
  try {
    if (!fs.existsSync(candidate)) return null
    raw = fs.readFileSync(candidate, 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '')
    if (!key || key in env) continue // an exported variable outranks the file
    let value = trimmed.slice(eq + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    env[key] = value
  }
  return candidate
}

export type HubConfig = {
  port: number
  /** Git remote URL (or local path) of the team repo the hub coordinates. */
  remote: string
  baseBranch: string
  liveBranch: string
  buildCmd?: string
  testCmd?: string
  gateTimeoutMs: number
  repoKey: string
  dataDir: string
  walPath: string
  clonePath: string
  boardKey: string
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  if (i === -1 || i + 1 >= argv.length) return undefined
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : undefined
}

export function repoKeyFrom(remote: string): string {
  const base = remote.replace(/\/+$/, '').split('/').pop() ?? 'repo'
  const name = base.replace(/\.git$/, '').replace(/[^a-zA-Z0-9_-]/g, '-')
  const hash = crypto.createHash('sha256').update(remote).digest('hex').slice(0, 8)
  return `${name}-${hash}`
}

/** The board capability key survives restarts so the projector URL stays valid. */
function loadOrCreateBoardKey(dataDir: string): string {
  const keyPath = path.join(dataDir, 'board.key')
  if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath, 'utf8').trim()
  const key = crypto.randomBytes(18).toString('base64url')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(keyPath, key + '\n', { mode: 0o600 })
  return key
}

export function loadConfig(argv: string[]): HubConfig {
  const remote = flagValue(argv, '--repo') ?? process.env.SWITCHBOARD_REPO
  if (!remote) {
    throw new Error(
      'A repo is required: switchboard-hub start --repo <git-url-or-path> [--base main] [--port 7420] [--build "npm run build"] [--test "npm test"]',
    )
  }
  const repoKey = repoKeyFrom(remote)
  const dataDir =
    flagValue(argv, '--data-dir') ??
    process.env.SWITCHBOARD_DATA_DIR ??
    path.join(os.homedir(), '.switchboard-hub', repoKey)
  fs.mkdirSync(dataDir, { recursive: true })
  return {
    port: Number(flagValue(argv, '--port') ?? process.env.SWITCHBOARD_PORT ?? 7420),
    remote,
    baseBranch: flagValue(argv, '--base') ?? 'main',
    liveBranch: flagValue(argv, '--live') ?? 'switchboard/live',
    buildCmd: flagValue(argv, '--build') ?? process.env.SWITCHBOARD_BUILD_CMD,
    testCmd: flagValue(argv, '--test') ?? process.env.SWITCHBOARD_TEST_CMD,
    gateTimeoutMs: Number(flagValue(argv, '--gate-timeout-ms') ?? 5 * 60_000),
    repoKey,
    dataDir,
    walPath: path.join(dataDir, 'wal.jsonl'),
    clonePath: path.join(dataDir, 'repo'),
    boardKey: loadOrCreateBoardKey(dataDir),
  }
}
