// The capability comparison that gates every human surface (ARCHITECTURE §9: token
// link, no login). One comparison, shared by the board stream, the board actions, the
// operator endpoint, the session-key identity and the operator-token registry — a
// second implementation is a second place for a timing leak or a typo that silently
// opens an endpoint.

import { timingSafeEqual } from 'node:crypto'

/**
 * Constant-time equality of a presented secret against an expected one. Length
 * inequality short-circuits: timingSafeEqual throws on mismatched lengths, and length
 * is not the secret. An empty expected value matches nothing rather than matching an
 * empty presentation — a truncated key file is the absence of a gate otherwise.
 */
export function secretMatches(provided: string, expected: string): boolean {
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && right.length > 0 && timingSafeEqual(left, right)
}

/** Constant-time check of `?k=` against the hub's capability key. */
export function capabilityKeyMatches(url: URL, key: string): boolean {
  return secretMatches(url.searchParams.get('k') ?? '', key)
}
