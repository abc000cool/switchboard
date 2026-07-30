// The capability key that gates every human surface (ARCHITECTURE §9: token link, no
// login). One comparison, shared by the board stream, the board actions and the operator
// endpoint — a second implementation is a second place for a timing leak or a typo that
// silently opens an endpoint.

import { timingSafeEqual } from 'node:crypto'

/** Constant-time check of `?k=` against the hub's capability key. */
export function capabilityKeyMatches(url: URL, key: string): boolean {
  const provided = Buffer.from(url.searchParams.get('k') ?? '', 'utf8')
  const expected = Buffer.from(key, 'utf8')
  // Length inequality short-circuits: timingSafeEqual throws on mismatched lengths, and
  // length is not the secret. An empty configured key matches nothing rather than
  // matching an absent `?k=` — config.ts always generates one, so this only closes the
  // door on a misconfigured hub.
  return provided.length === expected.length && provided.length > 0 && timingSafeEqual(provided, expected)
}
