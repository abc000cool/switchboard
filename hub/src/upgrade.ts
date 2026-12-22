// docs/AUTH.md §Compatibility: the one path that mints a clone token without the join
// key. A checkout that predates enrolment holds a `machineToken` in its gitignored
// local.json and registered it with the hub back when /v1/hooks/session-start was
// unauthenticated. On its first SessionStart after upgrading, it presents that token and
// the hub exchanges it, in place, for a clone token — so no teammate has to re-clone.
//
// "Exactly once" is structural rather than bookkept: the exchange DELETES the legacy
// token from HubState, so a second presentation of the same value finds nothing to
// upgrade and is an ordinary 401. That deletion also removes the last raw secret that
// was ever held in HubState — machineTokens stored tokens verbatim, which put them in
// every WAL line too.
//
// The honest limit, and it is not small: the legacy set is exactly as trustworthy as the
// hub was before this existed, which is not at all — session-start accepted any caller,
// so anyone who could reach the port could have planted a machineToken record to cash in
// later. Two things bound that. `--no-legacy-upgrade` turns the path off outright, and
// every enrolment minted this way is flagged `fromLegacy` in GET /v1/enrolments, so an
// owner sees which checkouts came in without a join key and can revoke any they do not
// recognise.

import type { Store } from './state.ts'
import type { CloneRegistry } from './clones.ts'
import type { HubState, MachineToken } from './types.ts'
import { constantTimeEquals } from './identity.ts'

export type LegacyUpgradeDeps = {
  store: Store
  registry: CloneRegistry
  /** identity.ts fingerprint, so the rebind lands on the same value a key derives from. */
  fingerprint: (token: string) => string
}

/**
 * The legacy record a presented bearer names, or null. A credential lookup is the last
 * place to lean on a map being well-behaved, so this one asks for an OWN property and
 * then for the record's shape: a bearer of `constructor` names nothing, and half a record
 * is not a clone identity.
 */
export function legacyTokenRecord(state: HubState, token: string): MachineToken | null {
  if (!Object.hasOwn(state.machineTokens, token)) return null
  const record = state.machineTokens[token]
  if (typeof record !== 'object' || record === null || record.token !== token) return null
  if (typeof record.cloneId !== 'string' || record.cloneId === '') return null
  return typeof record.machine === 'string' ? record : null
}

/**
 * Exchange a legacy machineToken for a clone token, keeping the checkout's clone id so
 * its existing sessions, leases and task claims stay its own. Returns null when the
 * token is not a known legacy token — which is every ordinary bad credential.
 */
export function upgradeLegacyClone(
  deps: LegacyUpgradeDeps,
  legacyToken: string,
  at: number,
): { cloneId: string; cloneToken: string; machine: string } | null {
  const record = legacyTokenRecord(deps.store.state, legacyToken)
  if (!record) return null

  const { cloneId, cloneToken } = deps.registry.enrol({
    machine: record.machine,
    cloneId: record.cloneId,
    at,
    fromLegacy: true,
  })

  // Every session bound to the old token re-binds to the new one, so a live session
  // survives the exchange as its own clone's session. Its MCP session key is derived
  // from the fingerprint and therefore changes here; the SessionStart response this
  // rides states the new key in the same breath, which is why the exchange is offered
  // at SessionStart alone.
  const legacyFp = deps.fingerprint(legacyToken)
  const newFp = deps.fingerprint(cloneToken)
  for (const session of Object.values(deps.store.state.sessions)) {
    const binding = session.keyBinding
    if (!binding || !constantTimeEquals(binding.tokenFp, legacyFp)) continue
    deps.store.mutate(
      'session.keyBinding',
      { sessionId: session.id, binding: { epoch: binding.epoch, tokenFp: newFp } },
      at,
    )
  }

  // The old value stops being a credential and stops being at rest.
  deps.store.mutate('machineToken.remove', { token: legacyToken }, at)
  deps.store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: `The checkout on ${record.machine} exchanged its machine token for a clone token; its enrolment is listed as carried over rather than joined.`,
        severity: 'info',
      },
    },
    at,
  )
  return { cloneId, cloneToken, machine: record.machine }
}
