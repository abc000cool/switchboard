// Clone identity (docs/AUTH.md). A CLONE is the unit of identity on the hook surface:
// one checkout on one machine. It holds a clone token, and every /v1/hooks/* request
// proves possession of it.
//
// Why this file exists: `/v1/hooks/*` accepted any caller. Anyone who could reach the
// port could POST session-start with an invented session id, appear on the board, and
// then take LEASES through pre-tool-use — denying real agents edits to real files. Two
// earlier audits closed impersonation of an EXISTING session; neither closed creating
// one. This closes it.
//
// Shape of the secret, mirroring operators.ts exactly:
//  - the JOIN KEY is a shared enrolment secret in <data-dir>/join.key, mode 0600, the
//    same idiom as board.key. It is read from disk on every enrolment attempt, so
//    `switchboard-hub join-key --rotate` takes effect on a running hub.
//  - a CLONE TOKEN is minted per enrolment, returned once, and stored ONLY as a sha256
//    hash in <data-dir>/enrolments.json (mode 0600). It is never in HubState, never in
//    the WAL, never in a board snapshot, and never in an SSE frame.
//
// Unlike operators.json, this file is NOT re-read on every verify: verification is on
// the PreToolUse fast path. Records are held in memory and every mutation goes through
// this registry, which writes the file and updates memory together. `lastSeenAt` is
// deliberately memory-only — persisting it would put a disk write on the fast path —
// so it reads null for a clone that has not called since the hub started.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { secretMatches } from './http/capability.ts'
import { ensurePrivateDir } from './private-files.ts'

export const ENROLMENTS_FILE = 'enrolments.json'
export const JOIN_KEY_FILE = 'join.key'

/** Bounds on operator-facing strings that arrive off the network. */
const MACHINE_MAX = 64
const HINT_MAX = 200

export type EnrolmentRecord = {
  cloneId: string
  /** sha256 hex of the clone token — the token itself is never at rest anywhere. */
  tokenHash: string
  machine: string
  /** Free-text the joining checkout supplied (a directory, a branch): operator context only. */
  cloneHint?: string
  createdAt: number
  /** Set by the operator's revoke; the record is kept so the cut-off is visible. */
  revokedAt?: number
  /** This enrolment came from the docs/AUTH.md §Compatibility legacy upgrade, not a join key. */
  fromLegacy?: boolean
}

/** What GET /v1/enrolments answers: everything except anything derived from the token. */
export type PublicEnrolment = Omit<EnrolmentRecord, 'tokenHash'> & {
  /** Last hook request this clone authenticated, or null since the hub started. */
  lastSeenAt: number | null
}

export type CloneRegistry = {
  /** Mint an enrolment. The token is returned once; only its hash is stored. */
  enrol(args: {
    machine: string
    cloneHint?: string
    at: number
    /** Reuse an existing clone id (the legacy upgrade keeps a checkout's identity). */
    cloneId?: string
    /** Fixed token, for tests. */
    token?: string
    fromLegacy?: boolean
  }): { cloneId: string; cloneToken: string }
  /** Constant-time verify of a presented token; answers the record, else null. Revoked reads as revoked. */
  verify(token: string | undefined | null): { record: EnrolmentRecord; revoked: boolean } | null
  list(): PublicEnrolment[]
  /** Mark a clone cut off. Its token stops verifying immediately. */
  revoke(cloneId: string, at: number): boolean
  /** Record liveness for the ops view; memory only, never a disk write. */
  touch(cloneId: string, at: number): void
  file: string
}

export function hashCloneToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

/** Control range, stripped so a machine name cannot smuggle a newline into a log line. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

/** Bounded, control-character-free: these strings ride operator JSON and log lines. */
function cleanLabel(raw: unknown, cap: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(CONTROL_CHARS, ' ').trim().slice(0, cap)
}

function enrolmentsPath(dataDir: string): string {
  return path.join(dataDir, ENROLMENTS_FILE)
}

/** Missing or unparsable file reads as no enrolments — verify then matches nothing. */
export function readEnrolments(dataDir: string): EnrolmentRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(enrolmentsPath(dataDir), 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (r): r is EnrolmentRecord =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as EnrolmentRecord).cloneId === 'string' &&
        typeof (r as EnrolmentRecord).tokenHash === 'string',
    )
  } catch {
    return []
  }
}

function writeEnrolments(dataDir: string, records: EnrolmentRecord[]): void {
  ensurePrivateDir(dataDir)
  const file = enrolmentsPath(dataDir)
  fs.writeFileSync(file, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 })
  // writeFileSync applies mode only on creation; an existing file keeps its bits.
  fs.chmodSync(file, 0o600)
}

export function createCloneRegistry(dataDir: string): CloneRegistry {
  const records = readEnrolments(dataDir)
  const lastSeen = new Map<string, number>()
  const persist = (): void => writeEnrolments(dataDir, records)

  return {
    file: enrolmentsPath(dataDir),

    enrol(args) {
      const cloneId = args.cloneId ?? crypto.randomBytes(16).toString('hex')
      const cloneToken = args.token ?? crypto.randomBytes(24).toString('base64url')
      const machine = cleanLabel(args.machine, MACHINE_MAX) || 'unnamed machine'
      const hint = cleanLabel(args.cloneHint, HINT_MAX)
      // A re-enrolment of the same clone id replaces its credential rather than
      // leaving two live tokens for one checkout (the legacy upgrade path).
      const existing = records.findIndex((r) => r.cloneId === cloneId)
      const record: EnrolmentRecord = {
        cloneId,
        tokenHash: hashCloneToken(cloneToken),
        machine,
        ...(hint ? { cloneHint: hint } : {}),
        createdAt: args.at,
        ...(args.fromLegacy ? { fromLegacy: true } : {}),
      }
      if (existing === -1) records.push(record)
      else records[existing] = record
      persist()
      return { cloneId, cloneToken }
    },

    verify(token) {
      if (!token) return null
      // Hashing the presentation first fixes the compared length; the compare itself is
      // the one shared constant-time helper (http/capability.ts).
      const presented = hashCloneToken(token)
      for (const record of records) {
        if (secretMatches(presented, record.tokenHash)) {
          return { record, revoked: record.revokedAt !== undefined }
        }
      }
      return null
    },

    list() {
      return records.map(({ tokenHash: _tokenHash, ...rest }) => ({
        ...rest,
        lastSeenAt: lastSeen.get(rest.cloneId) ?? null,
      }))
    },

    revoke(cloneId, at) {
      const record = records.find((r) => r.cloneId === cloneId)
      if (!record || record.revokedAt !== undefined) return false
      record.revokedAt = at
      persist()
      return true
    },

    touch(cloneId, at) {
      lastSeen.set(cloneId, at)
    },
  }
}

// ---- enrolment rate limiting ----

/**
 * The join key is a shared secret with 144 bits of entropy, so guessing it is not the
 * threat this bounds; unbounded attempts against the port are. A fixed per-IP window,
 * counting failures separately from attempts: a wrong key is cheap to answer but not
 * free to repeat, and a correct key cannot be used to mint clone tokens without limit.
 */
export const ENROL_WINDOW_MS = 15 * 60_000
export const ENROL_MAX_FAILURES = 10
export const ENROL_MAX_ATTEMPTS = 30
/** Bound on tracked addresses, so the limiter is not itself a memory amplifier. */
export const ENROL_TRACKED_ADDRESSES = 512

export type EnrolLimiter = {
  /** Count one attempt from this address; false means the window is spent. */
  attempt(address: string, now: number): { ok: true } | { ok: false; retryAfterSeconds: number }
  /** Count a failed attempt (wrong or absent join key). */
  recordFailure(address: string, now: number): void
}

export function createEnrolLimiter(): EnrolLimiter {
  const windows = new Map<string, { start: number; attempts: number; failures: number }>()

  const windowFor = (address: string, now: number) => {
    const existing = windows.get(address)
    if (existing && now - existing.start < ENROL_WINDOW_MS) return existing
    if (!existing && windows.size >= ENROL_TRACKED_ADDRESSES) {
      for (const [key, w] of windows) if (now - w.start >= ENROL_WINDOW_MS) windows.delete(key)
      // Still full: the oldest window goes, so a flood of distinct addresses cannot
      // evict a real attacker's counter faster than it evicts its own.
      if (windows.size >= ENROL_TRACKED_ADDRESSES) {
        let oldestKey: string | null = null
        let oldestStart = Infinity
        for (const [key, w] of windows) {
          if (w.start < oldestStart) {
            oldestStart = w.start
            oldestKey = key
          }
        }
        if (oldestKey !== null) windows.delete(oldestKey)
      }
    }
    const fresh = { start: now, attempts: 0, failures: 0 }
    windows.set(address, fresh)
    return fresh
  }

  return {
    attempt(address, now) {
      const w = windowFor(address, now)
      const spent = w.failures >= ENROL_MAX_FAILURES || w.attempts >= ENROL_MAX_ATTEMPTS
      if (spent) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + ENROL_WINDOW_MS - now) / 1000)) }
      }
      w.attempts += 1
      return { ok: true }
    },

    recordFailure(address, now) {
      windowFor(address, now).failures += 1
    },
  }
}

// ---- POST /v1/enroll ----

export type EnrolBody = {
  joinKey?: unknown
  machine?: unknown
  cloneHint?: unknown
  /** The clone token this checkout held until now, when it is joining again. */
  replaces?: unknown
}

export type EnrolDeps = {
  registry: CloneRegistry
  /** Read from <data-dir>/join.key on every attempt, so a rotation needs no restart. */
  joinKey: () => string
  limiter: EnrolLimiter
  /** End the replaced clone's sessions and hand its branches to the new one (sessions.ts retireClone). */
  retire: (args: { cloneId: string; heir: string; at: number }) => void
}

export const ENROL_RATE_LIMITED =
  'Enrolment attempts from this address have used their window. The hub answers enrolments again once the window resets.'
export const ENROL_BAD_JOIN_KEY =
  'The presented join key does not match this hub. `switchboard-hub join-key` prints the current one on the hub machine.'
export const ENROL_NO_MACHINE = 'An enrolment carries a machine name of 1-64 characters.'

/**
 * The one place a clone token is minted from the join key. The token is in the response
 * and nowhere else: only its sha256 reaches disk.
 *
 * `replaces` is how a checkout that joins again keeps what was its own. Holding the old
 * token is the proof, so nothing else is taken for it, a clone id least of all: every board
 * shows those. A value that is no live clone's token replaces nothing and the enrolment goes
 * ahead, because a checkout whose old token has died is just what `join --force` is for.
 */
export function handleEnrol(
  deps: EnrolDeps,
  body: EnrolBody,
  ctx: { address: string; at: number },
): { status: number; payload: Record<string, unknown> } {
  const gate = deps.limiter.attempt(ctx.address, ctx.at)
  if (!gate.ok) {
    return {
      status: 429,
      payload: { ok: false, error: ENROL_RATE_LIMITED, retryAfterSeconds: gate.retryAfterSeconds },
    }
  }
  const presented = typeof body.joinKey === 'string' ? body.joinKey : ''
  if (!secretMatches(presented, deps.joinKey())) {
    deps.limiter.recordFailure(ctx.address, ctx.at)
    return { status: 401, payload: { ok: false, error: ENROL_BAD_JOIN_KEY } }
  }
  const machine = cleanLabel(body.machine, MACHINE_MAX)
  if (machine.length === 0) {
    // A malformed body from a caller that already proved the join key is not a
    // brute-force attempt, so it does not spend the failure budget.
    return { status: 400, payload: { ok: false, error: ENROL_NO_MACHINE } }
  }
  const old = typeof body.replaces === 'string' ? deps.registry.verify(body.replaces) : null
  const { cloneId, cloneToken } = deps.registry.enrol({
    machine,
    cloneHint: cleanLabel(body.cloneHint, HINT_MAX),
    at: ctx.at,
  })
  const replaced = old !== null && deps.registry.revoke(old.record.cloneId, ctx.at)
  if (replaced) deps.retire({ cloneId: old.record.cloneId, heir: cloneId, at: ctx.at })
  return { status: 200, payload: { ok: true, cloneId, cloneToken, ...(replaced ? { replaced } : {}) } }
}
