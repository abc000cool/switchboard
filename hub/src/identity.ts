// Per-session identity for the token-less MCP path (ARCHITECTURE §5b).
//
// The committed project-scope `.mcp.json` cannot carry a per-clone secret, so a
// connection opened from it identifies itself by naming a session. A NAME alone is
// not a credential: every agent is handed its own session id at SessionStart, and
// `hub_get_board` reports peers' session ids, so an id that authorises by itself
// lets any reachable client act as any peer — releasing its lease, completing its
// task and publishing its branch to the live branch. That is precisely the
// capability `/v1/ops` withholds from agents behind the board key.
//
// So the token-less path carries a second value the caller must POSSESS rather than
// read: a session key. The first version of this module derived that key from the
// session id alone, which made it possessable in name only — `/v1/hooks/session-start`
// was unauthenticated then, and answered a POST naming an existing session with that
// session's own seed, so anyone who could reach the port could ask for a peer's key by
// naming the peer. The key is therefore derived from a value only the real clone holds,
// and is stated only to a caller that presents it:
//
//   key = HMAC(secret, `${sessionId}:${epoch}:${tokenFp}`)
//
//  - `tokenFp` fingerprints the CLONE TOKEN the request authenticated with — the one
//    credential a clone holds (docs/AUTH.md), minted by /v1/enroll, stored in the
//    clone's gitignored `.switchboard/local.json` and hashed at rest on the hub. There
//    is one notion of what a clone is: the token that opens the hook surface is the same
//    token this key derives from, so a session's MCP authority and its hook authority
//    can never disagree about who owns it. (It used to fingerprint a separate,
//    self-generated `machineToken` that the hub accepted from anyone; docs/AUTH.md
//    §Compatibility retires those in place.)
//  - `epoch` is the registration epoch, bumped when the session ends. A key read out
//    of one session's context is dead the moment that session ends — per-session
//    revocation, where deleting the hub secret used to be the only revocation there
//    was. A gone session is also revivable only by the clone that holds its token, so
//    a POST from any other clone cannot re-arm a key by reviving the session it
//    belongs to.
//
// What still holds: the key survives a WAL replay and a hub restart (the secret lives
// in the data dir, mode 0600, like the board key; the fingerprint and the epoch are
// ordinary session state and replay with it), the key itself never enters HubState and
// so can never ride an SSE frame or a `hub_get_board` result, and it costs no
// bookkeeping a sweep would have to prune.
//
// Honest limits, two of them. The key rides in the agent's context window, so anyone
// who can READ that context can act as that session for as long as it lives — the
// binding proves possession of the clone's token at SessionStart, not at call time.
// And the fingerprint is derived from the same hub secret, so rotating the secret
// invalidates every existing binding: those sessions keep working over hooks and over
// `?t=`, and get a working key again at their next fresh registration. What this is not
// is a session-level authorisation model — it is one credential per checkout, scoped to
// that checkout's sessions; docs/SAAS_UPGRADE.md §3 still owns per-user auth.

import { createHmac } from 'node:crypto'
import { secretMatches } from './http/capability.ts'

/** Length of the derived key in base64url characters — 24 chars ≈ 144 bits. */
const KEY_CHARS = 24
/** Length of a clone-token fingerprint in base64url characters — 32 chars ≈ 192 bits. */
const FINGERPRINT_CHARS = 32

/** What a session's key is derived from; lives on the Session, never the key itself. */
export type SessionKeyBinding = {
  /** Registration epoch. A bump revokes every key stated for an earlier epoch. */
  epoch: number
  /** Fingerprint of the clone's token — the value only the real clone holds. */
  tokenFp: string
}

/** The epoch a fresh registration binds at; `session.keyEpoch` walks it forward. */
export const FIRST_KEY_EPOCH = 1

export type SessionIdentity = {
  /** Fingerprint a presented clone token, for binding and for comparison. */
  fingerprint: (cloneToken: string) => string
  /** This session's key, or null when the session carries no binding (no key exists). */
  keyFor: (sessionId: string) => string | null
  /** Constant-time check of a presented key against the one this session's CURRENT binding derives. */
  matches: (sessionId: string, provided: string | undefined) => boolean
}

/** Length-safe constant-time compare — the one shared comparison (http/capability.ts). */
export function constantTimeEquals(a: string, b: string): boolean {
  return secretMatches(a, b)
}

export function fingerprintToken(secret: string, cloneToken: string): string {
  return createHmac('sha256', secret)
    .update(`clone-token:${cloneToken}`)
    .digest('base64url')
    .slice(0, FINGERPRINT_CHARS)
}

export function deriveSessionKey(secret: string, sessionId: string, binding: SessionKeyBinding): string {
  return createHmac('sha256', secret)
    .update(`${sessionId}:${binding.epoch}:${binding.tokenFp}`)
    .digest('base64url')
    .slice(0, KEY_CHARS)
}

/**
 * `bindingOf` reads the session's CURRENT binding from state on every call, so an
 * epoch bump (session end) or a session that never bound a token takes effect for
 * calls already in flight rather than at the next hub restart.
 */
export function createSessionIdentity(
  secret: string,
  bindingOf: (sessionId: string) => SessionKeyBinding | null,
): SessionIdentity {
  return {
    fingerprint: (machineToken) => fingerprintToken(secret, machineToken),

    keyFor(sessionId) {
      // An empty secret would make every key computable by anyone who knows the
      // algorithm, so it states nothing rather than stating something forgeable.
      // config.ts always generates one; this only closes the door on a hub whose
      // secret file was truncated.
      if (secret.length === 0) return null
      const binding = bindingOf(sessionId)
      return binding ? deriveSessionKey(secret, sessionId, binding) : null
    },

    matches(sessionId, provided) {
      if (secret.length === 0) return false
      if (!provided) return false
      const binding = bindingOf(sessionId)
      // No binding, no key: a session registered with no clone identity at all
      // authorises nothing on this path rather than authorising a derivable value.
      if (!binding) return false
      return constantTimeEquals(deriveSessionKey(secret, sessionId, binding), provided)
    },
  }
}
