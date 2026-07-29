// Never-throw hub HTTP wrapper (runner/src/index.ts idiom). Any failure —
// timeout, refused connection, non-2xx, bad JSON — returns null; hooks fail open.

import { PROTOCOL_VERSION } from './wire.ts'

export const HUB_TIMEOUT_MS = 2500

export async function hubPost<T>(
  hubUrl: string,
  pathName: string,
  body: unknown,
  timeoutMs = HUB_TIMEOUT_MS,
): Promise<T | null> {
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
    if (!res.ok) return null
    return (await res.json()) as T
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
