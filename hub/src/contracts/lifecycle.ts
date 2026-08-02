// Contract handshake (spec §§10–12): proposed → agreed → implemented → changed, settling
// windows, silence-is-consent, and drift fold-back. Every timestamp and id comes from the
// caller so all mutations replay deterministically from the WAL.

import type { Contract, ContractKind, HubState, ScopeLease, Session } from '../types.ts'
import type { Store } from '../state.ts'
import type { NoticeDraft } from '../routing.ts'
import { sessionsOnContract, sessionsTouchingPaths, toDashboard, toSession } from '../routing.ts'
import { contractAgreed, contractDrift, contractImplemented, contractProposed } from '../messages.ts'
import {
  contractAccepted,
  contractAmended,
  contractAutoAgreed,
  contractImplicitProposal,
  noContractNamed,
  noOpenProposal,
} from './strings.ts'
import { contractId, shapeMembers } from './parser.ts'
import {
  contractDeclaration,
  contractShape,
  contractsTouchedBy,
  markShapeStated,
  shapeMoved,
  statedDeclaration,
} from './registry.ts'

export const DEFAULT_SETTLE_SECONDS = 90

/**
 * Contract-subsystem options, passed per call. The hub-level flag (config.ts,
 * `contracts.autoAgreeAdditive`) is wired by the config owner; callers that pass
 * nothing get the default.
 */
export type ContractOptions = {
  /** Additive shape changes settle in one step; absent reads as true. */
  autoAgreeAdditive?: boolean
}

// Contract has no proposedAt field (spec Part VII), so the proposal/amendment time is
// derived from the newest contract_proposed notice for the name — notices are WAL-logged
// state, so this replays. If the notice was trimmed by the cap, settling falls back to
// window expiry alone.
function proposalTime(state: HubState, contractName: string): number | null {
  let t: number | null = null
  for (const n of state.notices) {
    if (n.kind === 'contract_proposed' && n.contractName === contractName) {
      t = t === null ? n.at : Math.max(t, n.at)
    }
  }
  return t
}

// Builders in messages.ts take a Session; a contract action can outlive its session
// (WAL replay, expired registration), so a stub stands in rather than crashing.
function sessionRef(state: HubState, sessionId: string): Session {
  const s = state.sessions[sessionId]
  if (s) return s
  return {
    id: sessionId,
    humanId: sessionId,
    humanName: `session ${sessionId.slice(0, 8)}`,
    machine: 'unknown',
    cloneId: '',
    agentKind: 'other',
    status: 'gone',
    lastSeen: 0,
    lastPrompt: '',
    currentTaskId: null,
    color: '#888888',
    sync: { workBranch: '', baseSha: '', behindLive: 0, lastPullAt: 0, lastPullOk: false },
    health: { state: 'working' },
  }
}

function broadcast(
  store: Store,
  recipients: string[],
  base: Omit<NoticeDraft, 'id'>,
  now: number,
  newId: () => string,
): void {
  let sent = 0
  for (const sid of new Set(recipients)) {
    if (!store.state.sessions[sid]) continue
    toSession(store, sid, { ...base, id: newId() }, now)
    sent += 1
  }
  // Zero session recipients still leaves the dashboard record (§19: it gets everything),
  // and the contract_proposed dashboard copy is what proposalTime() reads.
  if (sent === 0) toDashboard(store, { ...base, id: newId() }, now)
}

function addActivity(store: Store, text: string, sessionId: string | undefined, severity: 'block' | 'warn' | 'info', now: number): void {
  store.mutate('activity.add', { entry: { at: now, text, sessionId, severity } }, now)
}

/**
 * The added member names when `newDecl` is `oldDecl` with members only ADDED — every
 * old member still present with unchanged optionality and type text — and null
 * otherwise (including whenever either side resists the member split, and when
 * nothing was added at all). The consumers this registry tracks are readers, for
 * whom even a required addition breaks nothing; a consumer that CONSTRUCTS the type
 * would still be broken by one, so conservatively only additions where every added
 * member is optional qualify.
 */
function additiveAddition(oldDecl: string, newDecl: string): string[] | null {
  const before = shapeMembers(oldDecl)
  const after = shapeMembers(newDecl)
  if (before === null || after === null) return null
  for (const [name, was] of before) {
    const is = after.get(name)
    if (!is || is.optional !== was.optional || is.typeText !== was.typeText) return null
  }
  const added: string[] = []
  for (const [name, member] of after) {
    if (before.has(name)) continue
    if (!member.optional) return null
    added.push(name)
  }
  return added.length > 0 ? added : null
}

/**
 * One-step settlement of an additive change: proposed and agreed in the same moment,
 * no settling window. The ceremony exists to surface disagreement, and an addition
 * every consumer can ignore has nothing to disagree about — measured, the round trip
 * was pure turn burn. One statement reaches consumers; the normal §10.5 landing path
 * still flips the contract to implemented.
 */
function settleAdditive(
  store: Store,
  contract: Contract,
  editorSessionId: string,
  addedMembers: string[],
  shapeText: string,
  now: number,
  newId: () => string,
): Contract {
  store.mutate(
    'contract.update',
    {
      contractId: contract.id,
      patch: {
        lifecycle: 'agreed',
        version: contract.version + 1,
        lastChangedBy: editorSessionId,
        proposedShape: shapeText,
      },
    },
    now,
  )
  const parties = [...new Set([...sessionsOnContract(store.state, contract.id), editorSessionId])]
  store.mutate('contract.update', { contractId: contract.id, patch: { parties } }, now)
  const updated = store.state.contracts[contract.id] as Contract
  const message = contractAutoAgreed({
    contract: updated,
    editor: sessionRef(store.state, editorSessionId),
    addedMembers,
    shape: shapeText,
  })
  const consumers = sessionsTouchingPaths(store.state, updated.consumedBy).filter(
    (sid) => sid !== editorSessionId,
  )
  broadcast(
    store,
    consumers,
    {
      kind: 'contract_changed',
      severity: 'info',
      message,
      relatedSessionId: editorSessionId,
      contractName: updated.name,
      relatedPaths: [updated.definedIn, ...updated.consumedBy].filter((p) => p !== ''),
      at: now,
    },
    now,
    newId,
  )
  addActivity(store, message, editorSessionId, 'info', now)
  return updated
}

export type ProposeContractArgs = {
  sessionId: string
  kind: ContractKind
  name: string
  shape: string
  settleSeconds?: number
  options?: ContractOptions
  now: number
  newId: () => string
}

/**
 * Open (or re-open) a negotiation (§10.1–10.2). An existing contract re-enters at
 * `proposed` with a version bump — the `changed` re-entry of §11 and §10's lifecycle
 * are the same code path. Parties are the sessions whose work touches the definer or
 * a consumer, plus the proposer; every party is notified.
 */
export function proposeContract(store: Store, args: ProposeContractArgs): Contract {
  const { sessionId, kind, name, shape, now, newId } = args
  const settleSeconds = args.settleSeconds ?? DEFAULT_SETTLE_SECONDS
  const id = contractId(kind, name)
  const existing = store.state.contracts[id]
  // The measured turn burn: a proposal for "v2 (additive, backward-compatible)"
  // followed by responses from consumers it could not break. When the proposed
  // shape is the registered declaration with only optional members added, the
  // negotiation settles in the same moment it opens. A proposal already open stays
  // a negotiation — a mid-window re-propose is a counter, not an addition — and a
  // free-text shape resists the member split, so today's ceremony runs.
  // 'agreed' is excluded alongside 'proposed': an agreed-but-unimplemented contract's
  // truth is the NEGOTIATED shape, and the disk still shows the old one — an additive
  // read against disk would auto-settle right over the agreement, erasing a retype the
  // parties already accepted with a notice claiming nothing changed. Implementation is
  // what closes that gap, and until it lands the ceremony stands.
  if (existing && existing.lifecycle !== 'proposed' && existing.lifecycle !== 'agreed' && (args.options?.autoAgreeAdditive ?? true)) {
    const added = additiveAddition(contractDeclaration(store, id), shape)
    if (added !== null) {
      return settleAdditive(store, existing, sessionId, added, shape.replace(/\s+/g, ' ').trim(), now, newId)
    }
  }
  const contract: Contract = existing
    ? {
        ...existing,
        version: existing.version + 1,
        lifecycle: 'proposed',
        proposedShape: shape,
        settlesAt: now + settleSeconds * 1000,
        lastChangedBy: sessionId,
      }
    : {
        id,
        kind,
        name,
        definedIn: '', // proposal ahead of code: the definer file does not exist yet
        consumedBy: [],
        version: 1,
        lastChangedBy: sessionId,
        lifecycle: 'proposed',
        proposedShape: shape,
        settlesAt: now + settleSeconds * 1000,
        parties: [],
      }
  store.mutate('contract.upsert', { contract }, now)
  // Greenfield proposal (§10's flagship case — agreeing on the interface before
  // either side writes code): no definer or consumer exists yet, so the code
  // graph names nobody. Every live session is party to it — the broadcast reaches
  // the room and the all-heard settle rule is no longer vacuously true for a
  // parties list of one.
  const greenfield = contract.definedIn === '' && contract.consumedBy.length === 0
  const roomParties = greenfield
    ? Object.values(store.state.sessions)
        .filter((s) => s.status !== 'gone')
        .map((s) => s.id)
    : []
  const parties = [...new Set([...sessionsOnContract(store.state, id), ...roomParties, sessionId])]
  store.mutate('contract.update', { contractId: id, patch: { parties } }, now)
  const updated = store.state.contracts[id] as Contract

  const message = contractProposed({
    contract: updated,
    proposer: sessionRef(store.state, sessionId),
    settleSeconds,
  })
  broadcast(
    store,
    parties,
    {
      kind: 'contract_proposed',
      severity: 'warn',
      message,
      relatedSessionId: sessionId,
      contractName: name,
      relatedPaths: [updated.definedIn, ...updated.consumedBy].filter((p) => p !== ''),
      at: now,
    },
    now,
    newId,
  )
  addActivity(store, message, sessionId, 'info', now)
  return updated
}

export type RespondContractArgs = {
  sessionId: string
  contractName: string
  response: 'accept' | 'amend'
  detail?: string
  now: number
  newId: () => string
}

export type RespondContractResult =
  | { ok: true; contract: Contract }
  | { ok: false; state: 'not_found' | 'not_open'; detail: string }

/**
 * Consumer pushback on an open proposal (§10.3). An amendment re-broadcasts to all
 * parties as fact and resets the settling window; an accept records the party as heard
 * (its response is engagement, so its session is touched).
 */
export function respondContract(store: Store, args: RespondContractArgs): RespondContractResult {
  const { sessionId, contractName, response, now, newId } = args
  const byName = Object.values(store.state.contracts).filter((c) => c.name === contractName)
  if (byName.length === 0) return { ok: false, state: 'not_found', detail: noContractNamed(contractName) }
  const contract = byName.find((c) => c.lifecycle === 'proposed')
  if (!contract) {
    return { ok: false, state: 'not_open', detail: noOpenProposal(byName[0] as Contract) }
  }

  if (!contract.parties.includes(sessionId)) {
    // Late joiner engaging inside the window (§11): it becomes a party through the
    // same channel as anyone else.
    store.mutate(
      'contract.update',
      { contractId: contract.id, patch: { parties: [...contract.parties, sessionId] } },
      now,
    )
  }
  const responder = sessionRef(store.state, sessionId)

  // An explicit response IS receipt of the proposal: the responder's pending
  // contract_proposed notice for this contract counts as delivered for the
  // all-heard settle rule (notice.delivered is WAL-logged, so this replays).
  const markResponderHeard = () => {
    const ids = store.state.notices
      .filter(
        (n) =>
          !n.delivered &&
          n.kind === 'contract_proposed' &&
          n.contractName === contract.name &&
          n.toSessionId === sessionId,
      )
      .map((n) => n.id)
    if (ids.length > 0) store.mutate('notice.delivered', { ids }, now)
  }

  if (response === 'accept') {
    markResponderHeard()
    // The response is engagement, so the session is touched too (volatile liveness).
    store.mutate('session.touch', { sessionId, at: now }, now)
    addActivity(store, contractAccepted({ contract, responder }), sessionId, 'info', now)
    return { ok: true, contract: store.state.contracts[contract.id] as Contract }
  }

  const settleSeconds = DEFAULT_SETTLE_SECONDS
  // The amender now authors the live proposal content: lastChangedBy moves to it,
  // so the settle sweep's authored-it exemption applies to the amender and the
  // ORIGINAL proposer must actually hear the amendment (or the window must expire)
  // before all-heard can settle — otherwise every amendment self-settles on the
  // next 1s sweep with the pushback still undelivered.
  store.mutate(
    'contract.update',
    { contractId: contract.id, patch: { settlesAt: now + settleSeconds * 1000, lastChangedBy: sessionId } },
    now,
  )
  store.mutate('session.touch', { sessionId, at: now }, now)
  const updated = store.state.contracts[contract.id] as Contract
  const message = contractAmended({
    contract: updated,
    responder,
    detail: args.detail ?? '(no detail given)',
    settleSeconds,
  })
  broadcast(
    store,
    updated.parties,
    {
      kind: 'contract_proposed',
      severity: 'warn',
      message,
      relatedSessionId: sessionId,
      contractName: updated.name,
      relatedPaths: [updated.definedIn, ...updated.consumedBy].filter((p) => p !== ''),
      at: now,
    },
    now,
    newId,
  )
  // The amender authored the amendment: their own re-broadcast copy (queued just
  // above) counts as heard, so only the OTHER parties can park the reset window.
  markResponderHeard()
  addActivity(store, message, sessionId, 'info', now)
  return { ok: true, contract: updated }
}

export type JoinOpenProposalsArgs = {
  sessionId: string
  /** Paths the joiner's new work touches (a claimed task's suggestedPaths); empty for a bare registration. */
  paths: string[]
  /** A newly-registered live session joins open greenfield proposals (room-wide parties). */
  newSession?: boolean
  now: number
  newId: () => string
}

/**
 * Late joiner (§11): a session whose newly-claimed task touches an open proposal's
 * definer or a consumer — or a session registering mid-window, for greenfield
 * proposals whose parties are the whole room — becomes a party and receives the
 * proposal with the remaining window stated. Its undelivered copy parks the
 * all-heard settle until it is drained, exactly like any original party's.
 */
export function joinOpenProposals(store: Store, args: JoinOpenProposalsArgs): void {
  const { sessionId, paths, now, newId } = args
  if (!store.state.sessions[sessionId]) return
  for (const contract of Object.values(store.state.contracts)) {
    if (contract.lifecycle !== 'proposed') continue
    if (contract.parties.includes(sessionId)) continue
    const greenfield = contract.definedIn === '' && contract.consumedBy.length === 0
    const touches = paths.some((p) => p === contract.definedIn || contract.consumedBy.includes(p))
    if (!touches && !(greenfield && args.newSession)) continue
    store.mutate(
      'contract.update',
      { contractId: contract.id, patch: { parties: [...contract.parties, sessionId] } },
      now,
    )
    const updated = store.state.contracts[contract.id] as Contract
    const remainingSeconds =
      updated.settlesAt !== undefined
        ? Math.max(0, Math.round((updated.settlesAt - now) / 1000))
        : DEFAULT_SETTLE_SECONDS
    toSession(
      store,
      sessionId,
      {
        id: newId(),
        kind: 'contract_proposed',
        severity: 'warn',
        message: contractProposed({
          contract: updated,
          proposer: sessionRef(store.state, updated.lastChangedBy ?? ''),
          settleSeconds: remainingSeconds,
        }),
        relatedSessionId: updated.lastChangedBy ?? undefined,
        contractName: updated.name,
        relatedPaths: [updated.definedIn, ...updated.consumedBy].filter((p) => p !== ''),
        at: now,
      },
      now,
    )
  }
}

/**
 * Settling sweep (§10.4, ~1s cadence). A proposal settles to `agreed` when its window
 * closed OR every party that is currently engaging has actually RECEIVED the
 * proposal — its own contract_proposed notice drained into a real hook response
 * (notice.delivered), or an explicit hub_respond_contract. Heartbeats bump lastSeen
 * without delivering anything, so lastSeen is NOT receipt — silence is consent only
 * after the party heard the proposal. Sessions that are stale/gone never park a
 * proposal, and a notice lost to the push budget falls back to window expiry.
 * notice.delivered is WAL-logged, so the rule is replay-safe.
 */
export function settleSweep(store: Store, now: number, newId: () => string): Contract[] {
  const settled: Contract[] = []
  for (const contract of Object.values(store.state.contracts)) {
    if (contract.lifecycle !== 'proposed') continue
    const windowClosed = contract.settlesAt !== undefined && contract.settlesAt <= now
    let allHeard = false
    const proposedAt = proposalTime(store.state, contract.name)
    if (proposedAt !== null) {
      allHeard = contract.parties.every((pid) => {
        if (pid === contract.lastChangedBy) return true // the proposer authored the proposal
        const s = store.state.sessions[pid]
        if (!s || s.status === 'stale' || s.status === 'gone') return true // not engaging
        return store.state.notices.some(
          (n) =>
            n.kind === 'contract_proposed' &&
            n.contractName === contract.name &&
            n.toSessionId === pid &&
            n.at >= proposedAt &&
            n.delivered,
        )
      })
    }
    // With no party other than the author, all-heard is vacuous (a solo session,
    // or a gap in party computation): only window expiry settles such a proposal.
    if (contract.parties.every((pid) => pid === contract.lastChangedBy)) allHeard = false
    if (!windowClosed && !allHeard) continue

    store.mutate('contract.update', { contractId: contract.id, patch: { lifecycle: 'agreed' } }, now)
    const updated = store.state.contracts[contract.id] as Contract
    const message = contractAgreed({ contract: updated })
    broadcast(
      store,
      updated.parties,
      {
        kind: 'contract_changed',
        severity: 'info',
        message,
        relatedSessionId: updated.lastChangedBy ?? undefined,
        contractName: updated.name,
        at: now,
      },
      now,
      newId,
    )
    addActivity(store, message, updated.lastChangedBy ?? undefined, 'info', now)
    settled.push(updated)
  }
  return settled
}

/**
 * Build-gated sync landed the defining code (§10.5): agreed/proposed contracts among
 * `contractNames` flip to `implemented`, their version pinned to that sync.
 */
export function markImplemented(
  store: Store,
  contractNames: string[],
  now: number,
  newId: () => string,
): Contract[] {
  const wanted = new Set(contractNames)
  const flipped: Contract[] = []
  for (const contract of Object.values(store.state.contracts)) {
    if (!wanted.has(contract.name)) continue
    if (contract.lifecycle !== 'agreed' && contract.lifecycle !== 'proposed') continue
    store.mutate('contract.update', { contractId: contract.id, patch: { lifecycle: 'implemented' } }, now)
    const updated = store.state.contracts[contract.id] as Contract
    const message = contractImplemented({ contract: updated })
    broadcast(
      store,
      updated.parties,
      {
        kind: 'contract_changed',
        severity: 'info',
        message,
        relatedSessionId: updated.lastChangedBy ?? undefined,
        contractName: updated.name,
        at: now,
      },
      now,
      newId,
    )
    addActivity(store, message, updated.lastChangedBy ?? undefined, 'info', now)
    flipped.push(updated)
  }
  return flipped
}

function consumerPathFor(state: HubState, sessionId: string, contract: Contract): string | null {
  const consumed = new Set(contract.consumedBy)
  for (const lease of Object.values(state.leases)) {
    if (lease.sessionId !== sessionId || lease.status !== 'held') continue
    const hit = lease.paths.find((p) => consumed.has(p))
    if (hit) return hit
  }
  const session = state.sessions[sessionId]
  const task = session?.currentTaskId ? state.tasks[session.currentTaskId] : undefined
  const hit = task?.suggestedPaths.find((p) => consumed.has(p))
  return hit ?? null
}

function openImplicitProposal(
  store: Store,
  contract: Contract,
  editorSessionId: string,
  now: number,
  newId: () => string,
): void {
  const settleSeconds = DEFAULT_SETTLE_SECONDS
  store.mutate(
    'contract.update',
    {
      contractId: contract.id,
      patch: {
        lifecycle: 'proposed',
        version: contract.version + 1,
        lastChangedBy: editorSessionId,
        settlesAt: now + settleSeconds * 1000,
      },
    },
    now,
  )
  const parties = [...new Set([...sessionsOnContract(store.state, contract.id), editorSessionId])]
  store.mutate('contract.update', { contractId: contract.id, patch: { parties } }, now)
  const updated = store.state.contracts[contract.id] as Contract
  const message = contractImplicitProposal({
    contract: updated,
    editor: sessionRef(store.state, editorSessionId),
    settleSeconds,
  })
  broadcast(
    store,
    parties,
    {
      kind: 'contract_proposed',
      severity: 'warn',
      message,
      relatedSessionId: editorSessionId,
      contractName: updated.name,
      relatedPaths: [updated.definedIn, ...updated.consumedBy].filter((p) => p !== ''),
      at: now,
    },
    now,
    newId,
  )
  addActivity(store, message, editorSessionId, 'warn', now)
}

export type DefinerLeaseArgs = {
  lease: ScopeLease
  options?: ContractOptions
  now: number
  newId: () => string
}

// What each lease has already said about each contract, as the shape digest that was
// true when it said it. Derived from the shape book, so like the book it is rebuilt
// after a restart rather than replayed; the cost of losing it is one repeated notice
// per lease, and the cost of not having it was the trial's 309 notices.
const announcedByLease = new WeakMap<Store, Map<string, Map<string, string>>>()

function announcementLedger(store: Store, leaseId: string): Map<string, string> {
  let byLease = announcedByLease.get(store)
  if (!byLease) {
    byLease = new Map()
    announcedByLease.set(store, byLease)
  }
  // A lease that is no longer held will never be consulted again; its row would
  // otherwise sit in memory for the life of the hub.
  for (const id of byLease.keys()) {
    if (id !== leaseId && store.state.leases[id]?.status !== 'held') byLease.delete(id)
  }
  let ledger = byLease.get(leaseId)
  if (!ledger) {
    ledger = new Map()
    byLease.set(leaseId, ledger)
  }
  return ledger
}

/**
 * Whether this lease has something new to say about this contract (§12).
 *
 * A lease names a FILE. When the file defines one contract, the lease is unambiguous
 * evidence about it. When it defines ten, the lease says nothing about which one is
 * being reshaped, so the hub waits for a parse to show which shape actually moved —
 * co-location is not evidence. Either way, repeating a statement whose shape has not
 * moved since the lease last made it adds no fact, so it is not made twice.
 *
 * shapeMoved answers "is this contract's current shape still unstated", not "did the
 * most recent parse touch it", so a lease arriving any number of syncs after the
 * reshape still finds the change waiting for it.
 */
function announcementDue(
  store: Store,
  ledger: Map<string, string>,
  contract: Contract,
  contractsInDefiner: number,
): boolean {
  const said = ledger.get(contract.id)
  if (said !== undefined) return said !== contractShape(store, contract.id)
  return contractsInDefiner === 1 || shapeMoved(store, contract.id)
}

/**
 * Drift (§12): a lease newly covering a contract's defining file fires contract_changed
 * notices at every session holding or tasked with a consumer path — before any breaking
 * edit lands. If the contract was not already under proposal, an implicit proposal opens
 * (§12 fold-back): rogue changes re-enter the negotiation machinery instead of bypassing
 * it. Call when a lease is created or gains paths, not on every TTL refresh.
 *
 * Per contract, not per file: see announcementDue. A lease that grows a path re-enters
 * here with its whole path list, so without that gate every earlier file's contracts
 * were re-announced on every later grant.
 */
export function onDefinerLeaseGranted(store: Store, args: DefinerLeaseArgs): void {
  const { lease, now, newId } = args
  const touched = contractsTouchedBy(store.state, lease.paths)
  if (touched.length === 0) return
  const perDefiner = new Map<string, number>()
  for (const c of touched) perDefiner.set(c.definedIn, (perDefiner.get(c.definedIn) ?? 0) + 1)
  const ledger = announcementLedger(store, lease.id)
  const editor = sessionRef(store.state, lease.sessionId)
  for (const contract of touched) {
    if (!announcementDue(store, ledger, contract, perDefiner.get(contract.definedIn) ?? 1)) continue
    // Implementing an agreed contract is the expected §10.5 step, not drift: a
    // party to the agreement already did the handshake, so its definer edit never
    // folds back into a new proposal. Non-parties editing an 'agreed' contract,
    // and any edit to 'implemented'/'changed' ones, still re-enter negotiation (§12).
    const negotiatedByEditor =
      contract.lifecycle === 'agreed' && contract.parties.includes(lease.sessionId)
    const foldsBack = contract.lifecycle !== 'proposed' && !negotiatedByEditor
    // The additive comparison reads the stated declaration against the one on disk,
    // so it runs before markShapeStated below advances the stated side. Only a change
    // that would otherwise fold back is eligible: an open proposal stays a
    // negotiation, and a party implementing its agreement owes nothing new.
    // Same 'agreed' exclusion as the explicit path: the negotiated shape, not the disk,
    // is the baseline for an agreed contract, so drift lands as the ceremony instead.
    const added =
      foldsBack && contract.lifecycle !== 'agreed' && (args.options?.autoAgreeAdditive ?? true)
        ? additiveAddition(statedDeclaration(store, contract.id), contractDeclaration(store, contract.id))
        : null
    // Recorded against the shape it was true of: the next statement about this
    // contract under this lease waits for that shape to move.
    ledger.set(contract.id, contractShape(store, contract.id))
    // And recorded room-wide: this shape has now been stated, so the parse that found
    // it stops counting as an unannounced change. Until this line runs the change is
    // still owed to the room, which is why an unrelated re-parse cannot cancel it.
    markShapeStated(store, contract.id)
    if (added !== null) {
      // The one auto-agree statement carries what the drift notice and the implicit
      // proposal would each have said, so it replaces both.
      settleAdditive(
        store,
        contract,
        lease.sessionId,
        added,
        contractDeclaration(store, contract.id).replace(/\s+/g, ' ').trim(),
        now,
        newId,
      )
      continue
    }
    const consumers = sessionsTouchingPaths(store.state, contract.consumedBy).filter(
      (sid) => sid !== lease.sessionId,
    )
    const minutesAgo = (now - lease.grantedAt) / 60_000
    for (const sid of consumers) {
      const consumerPath = consumerPathFor(store.state, sid, contract) ?? contract.consumedBy[0] ?? contract.definedIn
      const message = contractDrift({
        definerPath: contract.definedIn,
        editor,
        contract,
        consumerPath,
        minutesAgo,
      })
      toSession(
        store,
        sid,
        {
          id: newId(),
          kind: 'contract_changed',
          severity: 'warn',
          message,
          relatedSessionId: lease.sessionId,
          contractName: contract.name,
          relatedPaths: [contract.definedIn, consumerPath],
          at: now,
        },
        now,
      )
    }
    if (foldsBack) {
      openImplicitProposal(store, contract, lease.sessionId, now, newId)
    }
  }
}
