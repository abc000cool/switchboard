// Operator identity (docs/MULTIPLAYER.md §1). An operator token is the CONTROL-tier
// credential: it drives agents (prompts, force-release, cancel, revert) and reads
// transcripts, so it is deliberately a second credential rather than the board key —
// the board key is designed to be shown on a projector, and anything that can steer
// an agent on someone else's laptop must not be readable off a wall.
//
// Tokens are minted on the hub machine (`switchboard-hub operator add <name>`), shown
// once, and stored only as sha256 hashes in <data-dir>/operators.json (mode 0600, like
// board.key). They are per-human so every control action is attributed by name. They
// live in a file and never in HubState: nothing here can ride a board snapshot, an SSE
// frame or a WAL replay. The file is re-read on every verify, so an `operator add` or
// `revoke` run beside a live hub takes effect without a restart.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { secretMatches } from './http/capability.ts'
import { repoKeyFrom } from './config.ts'
import { ensurePrivateDir } from './private-files.ts'

export const OPERATORS_FILE = 'operators.json'
/** Operator names appear verbatim in notices and the activity feed, so they are bounded
 *  and drawn from a plain charset — no quotes, no newlines, nothing a string can hide in. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/

export type OperatorRecord = {
  name: string
  /** sha256 hex of the minted token — the token itself is never at rest anywhere. */
  tokenHash: string
  createdAt: number
}

export type OperatorRegistry = {
  /** Mint (or accept, for tests) a token for a new operator. The token is returned once. */
  add(name: string, args: { at: number; token?: string }): { ok: true; token: string } | { ok: false; error: string }
  list(): { name: string; createdAt: number }[]
  /** Remove the named operator; their token stops verifying immediately. */
  revoke(name: string): boolean
  /** Constant-time verify of a presented token; returns the operator's NAME, else null. */
  verify(token: string | undefined | null): string | null
}

export function hashOperatorToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function operatorsPath(dataDir: string): string {
  return path.join(dataDir, OPERATORS_FILE)
}

/** Missing or unparsable file reads as no operators — verify then matches nothing. */
export function readOperators(dataDir: string): OperatorRecord[] {
  try {
    const raw = fs.readFileSync(operatorsPath(dataDir), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (r): r is OperatorRecord =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as OperatorRecord).name === 'string' &&
        typeof (r as OperatorRecord).tokenHash === 'string',
    )
  } catch {
    return []
  }
}

function writeOperators(dataDir: string, records: OperatorRecord[]): void {
  ensurePrivateDir(dataDir)
  const file = operatorsPath(dataDir)
  fs.writeFileSync(file, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 })
  // writeFileSync applies mode only on creation; an existing file keeps its bits.
  fs.chmodSync(file, 0o600)
}

export function createOperatorRegistry(dataDir: string): OperatorRegistry {
  return {
    add(name, args) {
      if (!NAME_PATTERN.test(name)) {
        return {
          ok: false,
          error: `Operator names are 1-40 characters of letters, digits, dot, dash or underscore; "${name.slice(0, 60)}" is not.`,
        }
      }
      // 'conductor' is the hub's own dispatch sender (conductor.ts): every attribution
      // sentinel keys on that string, so a human credential under it would speak to
      // agents as the machine — the exact inversion the conductor's framing promises
      // against. Reserved, case-insensitively.
      if (name.toLowerCase() === 'conductor') {
        return { ok: false, error: `'conductor' is the hub's own dispatch sender and cannot be an operator name.` }
      }
      const records = readOperators(dataDir)
      if (records.some((r) => r.name === name)) {
        return {
          ok: false,
          error: `An operator named ${name} already exists. Revoking it first is what rotates a token.`,
        }
      }
      const token = args.token ?? crypto.randomBytes(24).toString('base64url')
      records.push({ name, tokenHash: hashOperatorToken(token), createdAt: args.at })
      writeOperators(dataDir, records)
      return { ok: true, token }
    },

    list() {
      return readOperators(dataDir).map((r) => ({ name: r.name, createdAt: r.createdAt }))
    },

    revoke(name) {
      const records = readOperators(dataDir)
      const kept = records.filter((r) => r.name !== name)
      if (kept.length === records.length) return false
      writeOperators(dataDir, kept)
      return true
    },

    verify(token) {
      if (!token) return null
      // Hashing the presentation first fixes the compared length, and the compare
      // itself is the one shared constant-time helper (http/capability.ts).
      const presented = hashOperatorToken(token)
      for (const record of readOperators(dataDir)) {
        if (secretMatches(presented, record.tokenHash)) return record.name
      }
      return null
    },
  }
}

/**
 * Data-dir resolution for the operator subcommands, which run beside a live hub and
 * must land on the SAME operators.json the hub reads. `--data-dir` and `--repo`
 * resolve exactly as `start` does; with neither, a machine that hosts exactly one hub
 * data dir needs no flag at all.
 */
export function resolveOperatorDataDir(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): { ok: true; dir: string } | { ok: false; error: string } {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    const v = i === -1 ? undefined : argv[i + 1]
    return v && !v.startsWith('--') ? v : undefined
  }
  const explicit = flag('--data-dir') ?? env.SWITCHBOARD_DATA_DIR
  if (explicit) return { ok: true, dir: explicit }
  const remote = flag('--repo') ?? env.SWITCHBOARD_REPO
  const root = path.join(homeDir, '.switchboard-hub')
  if (remote) return { ok: true, dir: path.join(root, repoKeyFrom(remote)) }

  let candidates: string[] = []
  try {
    candidates = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, 'board.key')))
      .map((e) => path.join(root, e.name))
  } catch {
    candidates = []
  }
  if (candidates.length === 1) return { ok: true, dir: candidates[0] as string }
  if (candidates.length === 0) {
    return { ok: false, error: `No hub data dir was found under ${root}. --repo <url> or --data-dir <dir> names one.` }
  }
  return {
    ok: false,
    error: `${candidates.length} hub data dirs exist under ${root} (${candidates.map((c) => path.basename(c)).join(', ')}). --repo <url> or --data-dir <dir> picks one.`,
  }
}

/**
 * A folder a flag names is only a hub once a hub has started there, which writes
 * board.key. Without that check `join-key --repo <a different spelling>` creates a
 * fresh folder and prints a key no hub accepts, and `operator list` reports no
 * operators for a hub that does not exist. Returns the error to print, or null when
 * the folder is a started hub.
 */
export function startedHubError(dir: string, homeDir: string = os.homedir()): string | null {
  if (fs.existsSync(path.join(dir, 'board.key'))) return null
  const root = path.join(homeDir, '.switchboard-hub')
  let existing: string[] = []
  try {
    existing = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, 'board.key')))
      .map((e) => e.name)
  } catch {
    existing = []
  }
  const known =
    existing.length > 0
      ? ` Hubs that do exist under ${root}: ${existing.join(', ')}.`
      : ` No hub exists under ${root} yet.`
  return `No hub has been started in ${dir} (there is no board.key there), so nothing was created.${known} --repo must be the same text the hub was started with, or pass --data-dir for a hub started elsewhere. Start the hub once first.`
}
