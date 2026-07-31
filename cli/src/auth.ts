// The clone credential (docs/AUTH.md): which token every hub call presents, and
// how an upgrade the hub hands back is persisted.
//
// A clone is the unit of identity. `switchboard join` exchanges the shared join
// key for a clone token; a checkout that predates enrolment holds only the old
// locally-generated machineToken, presents that, and stores whatever the hub
// upgrades it to. A clone with neither is simply unenrolled: it gets 401s, every
// hook fails open, and the SessionStart hook states the condition.

import type { LocalState } from './files.ts'
import { readLocal, writeLocal } from './files.ts'
import type { HubHttpReply } from './hub.ts'

/** The bearer credential for /v1/hooks/*: the clone token, else the legacy machine token. */
export function bearerToken(local: LocalState | null): string | undefined {
  for (const candidate of [local?.cloneToken, local?.machineToken]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

export type CloneUpgrade = { cloneToken: string; cloneId?: string }

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The upgrade a hub reply carries. The hub states it in the SessionStart response
 * body as `enrolment: {cloneId, cloneToken}` (hub/src/http/hooks.ts) — the one
 * response that also states the session key the new fingerprint derives, which is
 * why the exchange is offered there and nowhere else. The two flatter spellings
 * are accepted as well, so the response headers or a top-level pair work without
 * a CLI change; this side is endpoint-agnostic on purpose, because the cost of
 * missing an upgrade is a clone that silently 401s from then on.
 *
 * Null for every ordinary reply, which is all of them once a clone is enrolled.
 */
export function cloneUpgradeFrom(reply: HubHttpReply<unknown> | null): CloneUpgrade | null {
  if (reply === null) return null
  const body = (typeof reply.body === 'object' && reply.body !== null ? reply.body : {}) as Record<string, unknown>
  const nested = (typeof body.enrolment === 'object' && body.enrolment !== null ? body.enrolment : {}) as Record<
    string,
    unknown
  >
  const token = nonEmpty(reply.cloneToken) ?? nonEmpty(nested.cloneToken) ?? nonEmpty(body.cloneToken)
  if (token === null) return null
  const cloneId = nonEmpty(reply.cloneId) ?? nonEmpty(nested.cloneId) ?? nonEmpty(body.cloneId)
  return { cloneToken: token, ...(cloneId !== null ? { cloneId } : {}) }
}

/**
 * Persist an upgrade into local.json. local.json is re-read here rather than
 * taken from the caller: the hook that made the call may have written it since
 * (session-start writes baseSha and the transcript path around its POST), and
 * the upgrade must not roll those back. Returns whether anything changed.
 */
export function applyCloneUpgrade(root: string, reply: HubHttpReply<unknown> | null): boolean {
  const upgrade = cloneUpgradeFrom(reply)
  if (upgrade === null) return false
  const local = readLocal(root)
  if (local === null) return false
  if (local.cloneToken === upgrade.cloneToken && (upgrade.cloneId === undefined || local.cloneId === upgrade.cloneId)) {
    return false
  }
  local.cloneToken = upgrade.cloneToken
  if (upgrade.cloneId !== undefined) local.cloneId = upgrade.cloneId
  writeLocal(root, local)
  return true
}
