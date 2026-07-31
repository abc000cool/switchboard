// Shared test wiring for the agent-tier credential (docs/AUTH.md): a real clone
// registry over a temp data dir, a real join key file, and the gate http/server.ts
// takes. Assembled exactly as src/index.ts assembles it, so a test that boots a server
// is testing the production gate rather than a stub of it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Store } from '../src/state.ts'
import type { SessionIdentity } from '../src/identity.ts'
import {
  createCloneRegistry,
  createEnrolLimiter,
  handleEnrol,
  JOIN_KEY_FILE,
  type CloneRegistry,
  type EnrolLimiter,
} from '../src/clones.ts'
import { createCloneGate, type CloneGate } from '../src/http/clone-gate.ts'
import { upgradeLegacyClone } from '../src/upgrade.ts'
import { windDownSession } from '../src/sessions.ts'
import type { EnrolmentDeps } from '../src/http/server.ts'

/**
 * For harnesses that exercise no hook endpoint at all (the board and ops surfaces).
 * It refuses everything, so a hook call that appears in one of those tests by accident
 * fails loudly instead of quietly running ungated.
 */
export const REFUSING_GATE: CloneGate = () => ({
  ok: false,
  status: 401,
  payload: { ok: false, error: 'This harness wires no clone registry; the hook surface is closed.' },
})

export type CloneFixture = {
  dir: string
  joinKey: string
  registry: CloneRegistry
  limiter: EnrolLimiter
  gate: CloneGate
  /** ServerDeps.enrolments, wired the way index.ts wires it. */
  enrolments: EnrolmentDeps
  /** Enrol a fixed token, as `switchboard join` would; returns the clone id. */
  enrol: (args: { machine: string; token: string; cloneId?: string }) => string
}

export function makeCloneFixture(
  store: Store,
  identity: SessionIdentity,
  opts: { joinKey?: string; now?: () => number; newId?: () => string; legacyUpgrade?: boolean } = {},
): CloneFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-clones-'))
  const joinKey = opts.joinKey ?? 'fixture-join-key-a1b2c3'
  const now = opts.now ?? (() => Date.now())
  const newId = opts.newId ?? (() => `cf-${Math.random().toString(36).slice(2)}`)
  fs.writeFileSync(path.join(dir, JOIN_KEY_FILE), joinKey + '\n', { mode: 0o600 })

  const registry = createCloneRegistry(dir)
  const limiter = createEnrolLimiter()
  const gate = createCloneGate({
    registry,
    fingerprint: (token) => identity.fingerprint(token),
    session: (sessionId) => store.state.sessions[sessionId],
    now,
    ...(opts.legacyUpgrade === false
      ? {}
      : {
          upgradeLegacy: (token: string, at: number) =>
            upgradeLegacyClone(
              { store, registry, fingerprint: (t) => identity.fingerprint(t) },
              token,
              at,
            ),
        }),
  })

  return {
    dir,
    joinKey,
    registry,
    limiter,
    gate,
    enrolments: {
      enrol: (body, ctx) =>
        handleEnrol({ registry, joinKey: () => joinKey, limiter }, body as Record<string, unknown>, {
          address: ctx.address,
          at: now(),
        }),
      list: () => registry.list(),
      revoke: (cloneId) => {
        const at = now()
        if (!registry.revoke(cloneId, at)) {
          return { status: 409, payload: { ok: false, error: `No live enrolment has clone id ${cloneId}.` } }
        }
        let wound = 0
        for (const session of Object.values(store.state.sessions)) {
          if (session.cloneId !== cloneId || session.status === 'gone') continue
          windDownSession(store, session, at, newId)
          wound += 1
        }
        return { status: 200, payload: { ok: true, cloneId, sessionsWoundDown: wound } }
      },
    },
    enrol: ({ machine, token, cloneId }) =>
      registry.enrol({ machine, token, at: now(), ...(cloneId ? { cloneId } : {}) }).cloneId,
  }
}
