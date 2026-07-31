// Never-throw hub HTTP wrapper (runner/src/index.ts idiom). Any failure —
// timeout, refused connection, non-2xx, bad JSON — returns null; hooks fail open.
//
// Every /v1/hooks/* request carries the clone token as `Authorization: Bearer`
// (docs/AUTH.md). A 401 is not special here: it comes back as a status like any
// other, and the caller treats it exactly as it treats an unreachable hub.

import { PROTOCOL_VERSION } from './wire.ts'

export const HUB_TIMEOUT_MS = 2500

/**
 * The hub's answer to a legacy `machineToken` presented as a bearer credential:
 * it accepts it once and hands back the clone token that replaces it
 * (docs/AUTH.md "Compatibility"). A response header carries it because the two
 * wire dialects on /v1/hooks/* have different body shapes — the platform's
 * hookSpecificOutput for pre-tool-use, our HookResponse elsewhere — and one
 * mechanism has to work for both, including the daemon's heartbeat.
 * `cloneTokenFrom` below also accepts the same two fields in a JSON body, so a
 * hub that chooses the body instead is understood without a CLI change.
 */
export const CLONE_TOKEN_HEADER = 'X-Switchboard-Clone-Token'
export const CLONE_ID_HEADER = 'X-Switchboard-Clone-Id'

export type HubHttpReply<T> = {
  status: number
  body: T | null
  /** Present only when the hub upgraded the presented credential. */
  cloneToken?: string
  cloneId?: string
}

function headers(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Switchboard-Version': String(PROTOCOL_VERSION),
    ...(token !== undefined && token.length > 0 ? { Authorization: `Bearer ${token}` } : {}),
  }
}

function upgradeHeaders(res: Response): { cloneToken?: string; cloneId?: string } {
  const token = res.headers.get(CLONE_TOKEN_HEADER)
  if (typeof token !== 'string' || token.length === 0) return {}
  const id = res.headers.get(CLONE_ID_HEADER)
  return { cloneToken: token, ...(typeof id === 'string' && id.length > 0 ? { cloneId: id } : {}) }
}

/**
 * POST that surfaces the HTTP status and any JSON body even on non-2xx — the CLI
 * commands use it to print the hub's own 4xx `detail`, and the hooks use it to
 * tell a 401 (this clone is not enrolled) from a dead hub. Collapsing every
 * non-2xx to null — which the CLI did until the clone token existed — makes a
 * refused credential indistinguishable from a hub that is simply down.
 * Returns null only when the hub is unreachable (network error, timeout).
 */
export async function hubPostRaw<T>(
  hubUrl: string,
  pathName: string,
  body: unknown,
  timeoutMs = HUB_TIMEOUT_MS,
  token?: string,
): Promise<HubHttpReply<T> | null> {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, '')}${pathName}`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let parsed: T | null = null
    try {
      parsed = (await res.json()) as T
    } catch {
      parsed = null
    }
    return { status: res.status, body: parsed, ...upgradeHeaders(res) }
  } catch {
    return null
  }
}

export async function hubGet<T>(hubUrl: string, pathName: string, timeoutMs = HUB_TIMEOUT_MS): Promise<T | null> {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, '')}${pathName}`, {
      method: 'GET',
      headers: { 'X-Switchboard-Version': String(PROTOCOL_VERSION) },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}
