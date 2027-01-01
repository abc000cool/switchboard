// `switchboard join` — exchange the shared join key for this clone's own token
// (docs/AUTH.md). One checkout on one machine is one clone; the token it gets is
// the durable credential every /v1/hooks/* request presents afterwards.
//
// Nothing here can brick a clone: a hub that refuses, times out or answers
// nonsense leaves local.json exactly as it was, and an unenrolled clone still
// works — it is simply ungated and invisible (spec §21).

import { randomBytes, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import type { LocalState } from './files.ts'
import {
  invalidConfigMessage,
  localSettingsPath,
  missingSetupFiles,
  readCommittedConfig,
  readConfig,
  readConfigState,
  readJsonToMerge,
  readLocal,
  writeLocal,
  writeLocalSettings,
} from './files.ts'
import { gitUserName } from './git.ts'
import { hubPostRaw } from './hub.ts'
import { hubDataDirCandidates, readKeyFile } from './hubdir.ts'
import { appendGitignore } from './init.ts'
import { CLONE_TOKEN_ENV, removeLocalMcpRegistration } from './mcpjson.ts'
import { mergeLocalSettings } from './settings.ts'
import type { SettingsJson } from './settings.ts'
import type { EnrollBody, EnrollResponse } from './wire.ts'

const ENROLL_TIMEOUT_MS = 8000

export const JOIN_KEY_FILE = 'join.key'

export type JoinKeyResolution = { key: string; from: string }

/**
 * Flag, then env, then the hub's own join.key on THIS machine — the same ladder
 * `status --sessions` uses for the board key, and the reason the single-machine
 * case (hub and first clone on one laptop) needs no key typed at all. The file
 * exists only where the hub runs, so nothing about this reaches across machines.
 */
export function discoverJoinKey(args: {
  explicit?: string
  repoKey: string
  env: NodeJS.ProcessEnv
  homeDir: string
}): JoinKeyResolution | null {
  if (args.explicit && args.explicit.trim().length > 0) return { key: args.explicit.trim(), from: '--key' }
  const fromEnv = args.env.SWITCHBOARD_JOIN_KEY?.trim()
  if (fromEnv) return { key: fromEnv, from: 'SWITCHBOARD_JOIN_KEY' }
  const dataDir = args.env.SWITCHBOARD_DATA_DIR?.trim()
  if (dataDir) {
    const file = path.join(dataDir, JOIN_KEY_FILE)
    const key = readKeyFile(file)
    return key === null ? null : { key, from: file }
  }
  for (const dir of hubDataDirCandidates(args.homeDir, args.repoKey, JOIN_KEY_FILE)) {
    const file = path.join(dir, JOIN_KEY_FILE)
    const key = readKeyFile(file)
    if (key !== null) return { key, from: file }
  }
  return null
}

export type EnrollOutcome =
  | { ok: true; cloneId: string; cloneToken: string; replaced: boolean }
  | { ok: false; reason: 'unreachable' | 'rejected' | 'refused' | 'malformed'; detail?: string }

/** One POST /v1/enroll. Never throws; every failure is a reason the caller can state. */
export async function enrollWithHub(args: {
  hubUrl: string
  joinKey: string
  machine: string
  cloneHint?: string
  replaces?: string
}): Promise<EnrollOutcome> {
  const body: EnrollBody = {
    joinKey: args.joinKey,
    machine: args.machine,
    ...(args.cloneHint !== undefined ? { cloneHint: args.cloneHint } : {}),
    ...(args.replaces !== undefined ? { replaces: args.replaces } : {}),
  }
  const reply = await hubPostRaw<EnrollResponse>(args.hubUrl, '/v1/enroll', body, ENROLL_TIMEOUT_MS)
  if (reply === null) return { ok: false, reason: 'unreachable' }
  if (reply.status === 401 || reply.status === 403) {
    return { ok: false, reason: 'rejected', detail: reply.body?.detail ?? reply.body?.error }
  }
  if (reply.status < 200 || reply.status >= 300) {
    return { ok: false, reason: 'refused', detail: reply.body?.detail ?? reply.body?.error ?? `HTTP ${reply.status}` }
  }
  const cloneToken = reply.body?.cloneToken
  const cloneId = reply.body?.cloneId
  if (typeof cloneToken !== 'string' || cloneToken.length === 0) return { ok: false, reason: 'malformed' }
  return {
    ok: true,
    cloneToken,
    cloneId: typeof cloneId === 'string' && cloneId.length > 0 ? cloneId : randomUUID(),
    replaced: reply.body?.replaced === true,
  }
}

/**
 * Store the enrolment. Everything else in local.json survives (the last session
 * id, the transcript tail), and a machineToken is minted if this clone joined
 * before it ever ran a session — the transcript POSTs still key on it.
 * writeLocal is what makes the file 0600.
 *
 * The token is recorded twice, deliberately: local.json is what every hook call
 * reads, and .claude/settings.local.json carries it as the env var the committed
 * .mcp.json's Authorization header template expands (mcpjson.ts CLONE_TOKEN_ENV) —
 * that second copy is what binds MCP identity from the FIRST session in this
 * clone, where before it the first connection was token-less. Both files are
 * gitignored; appendGitignore ran before this in every caller.
 *
 * `hubUrl` is set only for a hub other than the committed one, and its absence
 * clears an earlier override: a token works on the hub that issued it and nowhere
 * else, so the address and the token are always written together.
 */
export function storeEnrolment(
  root: string,
  enrolled: { cloneId: string; cloneToken: string; hubUrl?: string },
): LocalState {
  const existing = readLocal(root)
  const { hubUrl: previousHub, ...kept }: Partial<LocalState> = existing ?? {}
  // A local-scope MCP registration names the hub it was made for, and would win
  // over the committed one. The next session start registers again if it must.
  if (previousHub !== enrolled.hubUrl && existing?.mcpRegistered) {
    if (process.env.SWITCHBOARD_SKIP_MCP !== '1') removeLocalMcpRegistration(root)
    delete kept.mcpRegistered
  }
  const local: LocalState = {
    ...kept,
    ...(enrolled.hubUrl !== undefined ? { hubUrl: enrolled.hubUrl } : {}),
    cloneId: enrolled.cloneId,
    cloneToken: enrolled.cloneToken,
    machineToken: existing?.machineToken ?? randomBytes(16).toString('hex'),
  }
  writeLocal(root, local)
  const settingsFile = localSettingsPath(root)
  writeLocalSettings(root, mergeLocalSettings(readJsonToMerge<SettingsJson>(settingsFile), enrolled.cloneToken))
  return local
}

/** Where a join key comes from when there is none — printed rather than guessed at. */
export function joinKeyMissingLines(hubUrl: string): string[] {
  return [
    `no join key was given and none was found on this machine, so nothing was sent to ${hubUrl}.`,
    "The join key is the hub's shared enrolment secret: `switchboard-hub join-key` prints it on the hub machine",
    `(it is stored there as <data-dir>/${JOIN_KEY_FILE}, default ~/.switchboard-hub/<repoKey>-<hash>/${JOIN_KEY_FILE}).`,
    'Pass it as --key <join-key>, or set SWITCHBOARD_JOIN_KEY.',
  ]
}

export type JoinResult = { code: number; enrolled: boolean }

/**
 * The body of `switchboard join`, also used by `init --key` so both paths report
 * identically. A repo whose committed setup files (config.json, hook.mjs) have
 * not reached this clone is refused before anything is sent or written: there
 * are no hooks here to present the token it would mint.
 *
 * Idempotent: a clone that already holds a token is told so and
 * nothing is sent — re-running never mints a second clone identity for the same
 * checkout. `force` is the deliberate re-enrolment (a revoked clone, a rotated
 * join key), and it is the only way past that.
 *
 * A hub other than the committed one is this clone's business alone: the address is
 * kept in local.json, next to the token it belongs to, and config.json is left as
 * it is for everyone else. `init --hub` is how a repo moves.
 */
export async function runJoin(args: {
  root: string
  hubUrl?: string
  joinKey?: string
  force?: boolean
  /** init reports its own next steps; join prints the full block. */
  quiet?: boolean
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): Promise<JoinResult> {
  const { root } = args
  // The setup files come first, before anything is sent or written: without
  // them this clone has no hooks, so enrolment would mint a token no session
  // ever presents while telling the user the opposite, and the .gitignore
  // written below would sit untracked in the way of the pull that brings the
  // files. A --hub or --key from the flags does not stand in for them. init
  // calls this after writing both files, so the first clone still enrols.
  const missing = missingSetupFiles(root)
  if (missing.length > 0) {
    console.error(`switchboard is not set up in this repo yet: ${missing.join(' and ')} missing.`)
    console.error('Without the hook files no session here presents a clone token, so joining would enrol')
    console.error('a clone that never appears on the board.')
    console.error('Pull the commit that adds Switchboard to this repo first, then join again.')
    console.error('If nobody has set Switchboard up here yet, `switchboard init` writes those files.')
    console.error('Nothing was sent and nothing was written.')
    return { code: 1, enrolled: false }
  }
  if (args.hubUrl === undefined && readConfigState(root).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return { code: 1, enrolled: false }
  }
  const config = readConfig(root)
  const hubUrl = (args.hubUrl ?? config?.hubUrl)?.replace(/\/$/, '')
  if (!hubUrl) {
    console.error('no hub configured here. Run switchboard init first, or pass --hub <url>')
    return { code: 1, enrolled: false }
  }

  const local = readLocal(root)
  const currentHub = config?.hubUrl.replace(/\/$/, '')
  if (local?.cloneToken && args.force !== true && currentHub !== undefined && currentHub !== hubUrl) {
    console.error(
      `this clone is enrolled with ${currentHub} as clone ${local.cloneId}, not with ${hubUrl}; nothing was sent.`,
    )
    console.error(`\`switchboard join --hub ${hubUrl} --force\` moves this clone there.`)
    return { code: 1, enrolled: false }
  }
  if (local?.cloneToken && args.force !== true) {
    console.log(`this clone is already enrolled with ${hubUrl} as clone ${local.cloneId}; nothing was sent.`)
    console.log('--force re-enrols it (a revoked clone, a rotated join key), replacing the stored token.')
    return { code: 0, enrolled: true }
  }

  const resolved = discoverJoinKey({
    explicit: args.joinKey,
    repoKey: config?.repoKey ?? path.basename(root),
    env: args.env ?? process.env,
    homeDir: args.homeDir ?? os.homedir(),
  })
  if (resolved === null) {
    for (const line of joinKeyMissingLines(hubUrl)) console.error(line)
    return { code: 1, enrolled: false }
  }

  const humanName = gitUserName(root) ?? os.userInfo().username
  // The old enrolment is retired with the new one, so its branches and sessions move
  // over instead of staying with a clone that no longer exists. The token is the proof,
  // and it goes back only to the hub that issued it.
  const old = local?.cloneToken ? { cloneId: local.cloneId, hub: currentHub } : null
  const outcome = await enrollWithHub({
    hubUrl,
    joinKey: resolved.key,
    machine: os.hostname(),
    cloneHint: `${humanName}/${path.basename(root)}`,
    ...(old !== null && old.hub === hubUrl ? { replaces: local?.cloneToken } : {}),
  })
  if (!outcome.ok) {
    if (outcome.reason === 'unreachable') {
      console.error(`the hub at ${hubUrl} is unreachable; this clone was not enrolled and local.json is unchanged.`)
    } else if (outcome.reason === 'rejected') {
      console.error(
        `${hubUrl} rejected the join key from ${resolved.from}${outcome.detail ? `: ${outcome.detail}` : ''}. This clone was not enrolled.`,
      )
    } else if (outcome.reason === 'malformed') {
      console.error(`${hubUrl} accepted the join key but returned no clone token; this clone was not enrolled.`)
    } else {
      console.error(`${hubUrl} did not enrol this clone: ${outcome.detail}`)
    }
    return { code: 1, enrolled: false }
  }

  const committedHub = readCommittedConfig(root)?.hubUrl.replace(/\/$/, '')
  const isOverride = committedHub !== undefined && committedHub !== hubUrl
  appendGitignore(root)
  storeEnrolment(root, {
    cloneId: outcome.cloneId,
    cloneToken: outcome.cloneToken,
    ...(isOverride ? { hubUrl } : {}),
  })
  console.log(`enrolled with ${hubUrl} as clone ${outcome.cloneId} (join key from ${resolved.from}).`)
  if (outcome.replaced) {
    console.log(`The old enrolment, clone ${old?.cloneId}, was retired; its branches belong to this one now.`)
  } else if (old !== null && old.hub !== undefined && old.hub !== hubUrl) {
    console.log(`clone ${old.cloneId} is still enrolled with ${old.hub}: only that hub's operator can revoke it.`)
  }
  console.log('The clone token is stored in .switchboard/local.json (mode 0600) and as the')
  console.log(`${CLONE_TOKEN_ENV} env var in .claude/settings.local.json. Both are gitignored.`)
  console.log('MCP connections from this clone now authenticate with an Authorization header.')
  if (isOverride) {
    console.log('')
    console.log(
      `.switchboard/config.json names another hub, ${committedHub}. That file is shared, so it was not changed:`,
    )
    console.log(
      `only this clone uses ${hubUrl}. To move the whole repo, run \`switchboard init --hub ${hubUrl}\` and commit it.`,
    )
    console.log('The committed MCP files still name the old address: Claude Code gets its own entry at the next')
    console.log('session start, but the hub_* tools in other agents stay on the committed hub.')
  }
  if (old !== null) {
    // A session belongs to the clone that registered it, so the hub refuses its calls
    // under the new token and the hooks go quiet: worth saying before it looks like a fault.
    console.log('')
    console.log('Sessions already open in this clone are not carried over: the hub no longer records or checks them.')
    console.log('Start a new session in your agent to go on, rather than resuming the old one.')
  }
  if (args.quiet !== true) {
    console.log(
      'Every hook call from this clone now presents it; sessions from here appear on the board and hold leases.',
    )
  }
  return { code: 0, enrolled: true }
}
