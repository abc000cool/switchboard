// The two-tier resolver (docs/MULTIPLAYER.md §1, §5). A request proves VIEW with the
// board key (`?k=`, the projector link) and CONTROL with an operator token (`?op=` or
// an Authorization bearer header). Control subsumes view — an operator token is
// per-human and never shown on a wall, so it is the stronger credential. One resolver,
// so every gated endpoint agrees on what a request proved.

import type { IncomingHttpHeaders } from 'node:http'
import { capabilityKeyMatches } from './capability.ts'

export type ControlDeps = {
  boardKey: string
  /** Constant-time operator-token verify (operators.ts); answers the operator's name. */
  verifyOperator: (token: string | undefined) => string | null
}

/** The refusal every control route gives, so what was missing reads the same everywhere. */
export const NO_CONTROL_ERROR =
  'The request carries no valid operator token. Control endpoints take one as the `op` query parameter or an Authorization bearer header; the board key alone is the view tier.'

export type RequestTiers = {
  /** The request proved view: the board key matched, or control (which subsumes it). */
  view: boolean
  /** The request proved control: the verified operator's name, else null. */
  operator: string | null
}

/** `?op=` wins over the header: the board SPA carries the token in its URL hash and
 *  EventSource cannot set headers, so the query form is the one every surface can use. */
export function operatorTokenFrom(url: URL, headers: IncomingHttpHeaders): string | undefined {
  const q = url.searchParams.get('op')
  if (q) return q
  const auth = headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice('bearer '.length).trim()
    return token.length > 0 ? token : undefined
  }
  return undefined
}

export function resolveTiers(url: URL, headers: IncomingHttpHeaders, deps: ControlDeps): RequestTiers {
  const operator = deps.verifyOperator(operatorTokenFrom(url, headers))
  return { view: operator !== null || capabilityKeyMatches(url, deps.boardKey), operator }
}
