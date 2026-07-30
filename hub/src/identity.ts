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
// read: a session key, stated once in that session's own SessionStart context and
// never in any board snapshot, notice or peer-visible payload.
//
// The key is DERIVED, not stored: HMAC(hub secret, sessionId). Three consequences
// that matter here — it survives a WAL replay and a hub restart (the secret lives in
// the data dir, mode 0600, like the board key), it never enters HubState and so can
// never ride an SSE frame or a `hub_get_board` result, and it costs no bookkeeping
// that a sweep would have to prune.
//
// Honest limit: the key rides in the agent's context window, so it is scoped to one
// session and dies with it. It is a binding for a LAN-trust demo surface, not
// SaaS-grade auth — docs/SAAS_UPGRADE.md §3 still owns that.

import { createHmac, timingSafeEqual } from 'node:crypto'

/** Length of the derived key in base64url characters — 24 chars ≈ 144 bits. */
const KEY_CHARS = 24

export type SessionIdentity = {
  /** The key for this session id, as stated in its SessionStart context. */
  keyFor: (sessionId: string) => string
  /** Constant-time check of a presented key against the one derived for this session. */
  matches: (sessionId: string, provided: string | undefined) => boolean
}

export function createSessionIdentity(secret: string): SessionIdentity {
  const keyFor = (sessionId: string): string =>
    createHmac('sha256', secret).update(sessionId).digest('base64url').slice(0, KEY_CHARS)

  return {
    keyFor,
    matches(sessionId, provided) {
      // An empty secret would make every key computable by anyone who knows the
      // algorithm, so it authorises nothing rather than authorising everything.
      // config.ts always generates one; this only closes the door on a hub whose
      // secret file was truncated.
      if (secret.length === 0) return false
      if (!provided) return false
      const expected = Buffer.from(keyFor(sessionId), 'utf8')
      const actual = Buffer.from(provided, 'utf8')
      // Length inequality short-circuits (timingSafeEqual throws on mismatched
      // lengths, and length is not the secret).
      return actual.length === expected.length && timingSafeEqual(actual, expected)
    },
  }
}
