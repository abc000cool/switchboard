// The agent-surface credential check (docs/AUTH.md). One resolver, called by
// http/server.ts before any hook handler runs, so a refusal is side-effect-free by
// construction: nothing downstream can register a session, take a lease or write an
// activity line for a request that never reached a handler.
//
// It covers /v1/hooks/* and the two other endpoints a participating checkout writes
// state through — /v1/tasks and /v1/profile (http/server.ts CLONE_GATED). Those two
// predate the AUTH.md contract and were left unauthenticated by it, which contradicted
// its own thesis: an unauthenticated writer to state is the whole ball game. A task and
// an activity entry could be created by anyone who could reach the port, and a profile
// upsert keyed by the body's humanName could overwrite any human's `owns[]` — which is
// what `areaOwnerHumanId` reads to route hub_request_help.
//
// What a clone token proves, and what it does not:
//  - possession of a credential minted by THIS hub through /v1/enroll (or carried over
//    by the §Compatibility upgrade). Absent, unknown or revoked is 401.
//  - authority over that clone's OWN sessions, and no others. A valid token naming a
//    session registered by a different clone is 403: without that check an invited
//    teammate could take leases in a peer's name, consume a peer's queued operator
//    prompt, or end a peer's session — the same class of hole two earlier audits closed
//    for the MCP surface. The ownership comparison is the ONE shared one
//    (sessions.ts tokenFpMatchesSession); a second copy of it is how those regressions
//    started.
//  - which session the request is about. The gate settles the id once and hands handlers
//    a body whose every spelling of it is that one, so what was checked is what is used.
//
// Fail-open is not negotiable (spec §21): a refusal here must never block an edit. It
// is the CLI's job to treat 401/403 exactly like a network error, so this file's whole
// contract is that the refusal is cheap, factual, and changes nothing.

import type { IncomingHttpHeaders } from 'node:http'
import type { CloneRegistry } from '../clones.ts'
import type { Session } from '../types.ts'
import { tokenFpMatchesSession, type CloneIdentity } from '../sessions.ts'

/**
 * What a verified hook request proved about its caller. It IS a CloneIdentity — the
 * value registerSession binds a session to — plus what the enrolment records about the
 * checkout, so there is one type flowing from the credential to the session.
 */
export type CloneAuth = CloneIdentity & {
  machine: string
  /**
   * Set only when this request upgraded a legacy machineToken in place: the clone token
   * the caller is to store from here on. Stated exactly once, in this response.
   */
  enrolment?: { cloneId: string; cloneToken: string }
}

export type CloneGateResult =
  /** `body` is the request body with its identity fields settled; handlers read that one. */
  | { ok: true; auth: CloneAuth; body: Record<string, unknown> }
  | { ok: false; status: number; payload: { ok: false; error: string } }

export type CloneGate = (args: {
  bearer?: string | undefined
  /** The parsed request body, exactly as it arrived. */
  body?: unknown
  /** Only the SessionStart endpoint offers the §Compatibility upgrade (see below). */
  allowLegacyUpgrade?: boolean
}) => CloneGateResult

export type CloneGateDeps = {
  registry: CloneRegistry
  fingerprint: (cloneToken: string) => string
  session: (sessionId: string) => Session | undefined
  now: () => number
  /**
   * docs/AUTH.md §Compatibility: a checkout that predates enrolment presents its old
   * machineToken and is upgraded in place, exactly once. Absent disables the path.
   */
  upgradeLegacy?: (legacyToken: string, at: number) => { cloneId: string; cloneToken: string; machine: string } | null
}

const NOTHING_RECORDED = 'Nothing was recorded for this request.'
export const NO_CLONE_TOKEN =
  'The request carries no clone token. Every /v1/hooks/* endpoint takes one as an Authorization bearer header, as do /v1/tasks and /v1/profile, minted by `switchboard join --hub <url> --key <join-key>`. Nothing was recorded for this request.'
export const UNKNOWN_CLONE_TOKEN =
  'The presented clone token matches no enrolment on this hub. Nothing was recorded for this request.'
export const REVOKED_CLONE_TOKEN =
  'The presented clone token belongs to an enrolment this hub has revoked. Nothing was recorded for this request.'
export const FOREIGN_SESSION =
  "The named session was registered by a different clone. A clone token acts for its own clone's sessions. Nothing was recorded for this request."

/**
 * Bearer header only — never a query parameter. `?op=` exists for the board SPA because
 * EventSource cannot set headers; a hook client is an ordinary HTTP caller, and a query
 * parameter is a credential in every proxy log and every shell history.
 */
export function bearerFrom(headers: IncomingHttpHeaders): string | undefined {
  const auth = headers.authorization
  if (typeof auth !== 'string' || !auth.toLowerCase().startsWith('bearer ')) return undefined
  const token = auth.slice('bearer '.length).trim()
  return token.length > 0 ? token : undefined
}

/** Longest id accepted. Platforms send UUIDs; adapters send prefixed ones. */
const ID_CAP = 256
const ID_REFUSED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

type NamedId = { ok: true; id: string | undefined } | { ok: false; error: string }

/**
 * The one id a body states under either of two spellings. A field that is absent or empty
 * states nothing. A field that states something other than a string is refused rather than
 * skipped, and so are two fields that disagree: the check and the handler behind it used
 * to read different fields, so a body naming its own session in one and a peer's in the
 * other was checked as the first and acted as the second.
 */
function namedId(body: unknown, fields: readonly [string, string]): NamedId {
  if (typeof body !== 'object' || body === null) return { ok: true, id: undefined }
  let id: string | undefined
  for (const field of fields) {
    if (!Object.hasOwn(body, field)) continue
    const value = (body as Record<string, unknown>)[field]
    if (value === '') continue
    if (typeof value !== 'string') return { ok: false, error: `The request's ${field} is not a string.` }
    if (value.length > ID_CAP || ID_REFUSED.test(value)) {
      return { ok: false, error: `The request's ${field} is over ${ID_CAP} characters or carries control characters.` }
    }
    if (id !== undefined && id !== value) {
      return { ok: false, error: `The request's ${fields[0]} and ${fields[1]} name two different ids.` }
    }
    id = value
  }
  return { ok: true, id }
}

/** The recipient name of the dashboard's own notice queue (routing.ts); no session holds it. */
const RESERVED_SESSION_ID = 'dashboard'

/** The session id a hook body names, in either wire dialect (ours, and the platform's). */
export function namedSessionId(body: unknown): NamedId {
  const named = namedId(body, ['sessionId', 'session_id'])
  if (named.ok && named.id === RESERVED_SESSION_ID) {
    return { ok: false, error: `"${RESERVED_SESSION_ID}" is a name the hub keeps for its own board.` }
  }
  return named
}

export function createCloneGate(deps: CloneGateDeps): CloneGate {
  const refuse = (status: number, error: string): CloneGateResult => ({
    ok: false,
    status,
    payload: { ok: false, error },
  })

  return ({ bearer, body, allowLegacyUpgrade }) => {
    if (!bearer) return refuse(401, NO_CLONE_TOKEN)

    const session = namedSessionId(body)
    // A clone id in a body is a claim and decides nothing: an honest clone sends a
    // placeholder until it has stored its own, so a value that differs from the
    // credential's is replaced below, not refused. One that is not an id at all is.
    const clone = namedId(body, ['cloneId', 'clone_id'])
    const malformed = !session.ok ? session.error : !clone.ok ? clone.error : null

    const verified = deps.registry.verify(bearer)
    let auth: CloneAuth
    if (verified && !verified.revoked) {
      auth = {
        cloneId: verified.record.cloneId,
        machine: verified.record.machine,
        tokenFp: deps.fingerprint(bearer),
      }
    } else if (verified) {
      return refuse(401, REVOKED_CLONE_TOKEN)
    } else {
      // Not an enrolment. It may still be a legacy machineToken from a checkout that
      // predates this — that is the one path that mints a credential without the join
      // key, so it is offered at SessionStart alone (see http/server.ts). It spends the
      // old token, so a request that would be refused below must not get that far.
      if (allowLegacyUpgrade && malformed) return refuse(400, `${malformed} ${NOTHING_RECORDED}`)
      const upgraded = allowLegacyUpgrade ? deps.upgradeLegacy?.(bearer, deps.now()) : null
      if (!upgraded) return refuse(401, UNKNOWN_CLONE_TOKEN)
      auth = {
        cloneId: upgraded.cloneId,
        machine: upgraded.machine,
        tokenFp: deps.fingerprint(upgraded.cloneToken),
        enrolment: { cloneId: upgraded.cloneId, cloneToken: upgraded.cloneToken },
      }
    }

    // Naming a session is not being it. An id this hub has never seen is not a
    // refusal — SessionStart registers one, and the other endpoints answer
    // `unknownSession` so the CLI re-registers (§21 degradation resumes).
    if (malformed) return refuse(400, `${malformed} ${NOTHING_RECORDED}`)
    const sessionId = session.ok ? session.id : undefined
    const named = sessionId ? deps.session(sessionId) : undefined
    if (named && !tokenFpMatchesSession(named, auth.tokenFp)) return refuse(403, FOREIGN_SESSION)

    deps.registry.touch(auth.cloneId, deps.now())
    // Both spellings carry the checked id, so no handler can read a different one.
    const {
      sessionId: _a,
      session_id: _b,
      clone_id: _c,
      ...rest
    } = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    return {
      ok: true,
      auth,
      body: { ...rest, cloneId: auth.cloneId, ...(sessionId ? { sessionId, session_id: sessionId } : {}) },
    }
  }
}
