// Never-throw hub HTTP wrapper (runner/src/index.ts idiom). Any failure —
// timeout, refused connection, non-2xx, bad JSON — returns null; hooks fail open.

import { PROTOCOL_VERSION } from './wire.ts'

export const HUB_TIMEOUT_MS = 2500

export type HubHttpReply<T> = { status: number; body: T | null }

/**
 * POST that surfaces the HTTP status and any JSON body even on non-2xx — the CLI
 * commands use it to print the hub's own 4xx `detail` (a plain hubPost maps every
 * non-2xx to null, which is indistinguishable from the hub being down). Returns
 * null only when the hub is unreachable (network error, timeout).
 */
export async function hubPostRaw<T>(
  hubUrl: string,
  pathName: string,
  body: unknown,
  timeoutMs = HUB_TIMEOUT_MS,
): Promise<HubHttpReply<T> | null> {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, '')}${pathName}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Switchboard-Version': String(PROTOCOL_VERSION),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let parsed: T | null = null
    try {
      parsed = (await res.json()) as T
    } catch {
      parsed = null
    }
    return { status: res.status, body: parsed }
  } catch {
    return null
  }
}

export async function hubPost<T>(
  hubUrl: string,
  pathName: string,
  body: unknown,
  timeoutMs = HUB_TIMEOUT_MS,
): Promise<T | null> {
  const reply = await hubPostRaw<T>(hubUrl, pathName, body, timeoutMs)
  if (reply === null || reply.status < 200 || reply.status >= 300) return null
  return reply.body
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
