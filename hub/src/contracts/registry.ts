// Contract graph reconciliation: the parser's fresh view of the repo merged with the
// negotiation state the lifecycle machinery is holding open. A re-parse never resets a
// negotiation (spec §10) — code appearing or disappearing is orthogonal to agreement.

import type { Contract, HubState } from '../types.ts'
import type { Store } from '../state.ts'
import { dict } from '../maps.ts'
import { parseContractsWithShapes } from './parser.ts'

// Shape book: the digest of every contract's own declaration at the most recent parse,
// alongside the digest the room was last TOLD about. It is derived from the repo, never
// from the WAL — a hub that restarts re-derives it from the first parse, so the book is
// not state the replay has to agree about.
//
// `stated` is deliberately not a per-parse delta. refreshContracts runs at startup and
// after EVERY green sync, so a delta lives only until the next unrelated merge: a genuine
// reshape parsed at 10:00 was erased by someone else's sync at 10:01 and the drift notice
// for it was never sent. The memory a shape change needs is "has this been said yet",
// which outlives any number of unrelated parses and ends only when it has been said.
//
// Keyed by Store rather than module-global: two hubs (or two tests) in one process each
// read their own repo, and a digest from one must never answer for the other.
type ShapeBook = {
  /** contract id → digest at the most recent parse. */
  shapes: Map<string, string>
  /** contract id → raw declaration text at the most recent parse, alongside its digest. */
  decls: Map<string, string>
  /**
   * contract id → the digest the room has heard: the shape at the baseline parse, or at
   * the most recent announcement about this contract. Entries for contracts that have
   * disappeared are kept: dropping them would make a contract that vanishes from one
   * parse (an unreadable file, a raced delete) and returns unchanged look reshaped.
   */
  stated: Map<string, string>
  /**
   * contract id → the declaration text behind `stated`. The digest can only say THAT a
   * shape moved; the text is what the member-level additive comparison reads.
   */
  statedDecls: Map<string, string>
  /**
   * contract id → the digest at the parse BEFORE the most recent one. `parsedMoved`
   * reads it: `stated` cannot answer "did this very parse change the shape?" because an
   * announced change reads unmoved and a merge that RESTORES the stated shape (a hand
   * revert landing as an ordinary merge) reads unmoved too — while it is exactly the
   * change a session that built on the intermediate shape has to hear about.
   */
  prevShapes: Map<string, string>
  /** False until the first parse: nothing can have moved before there was a baseline. */
  baselined: boolean
}

const books = new WeakMap<Store, ShapeBook>()

function bookOf(store: Store): ShapeBook {
  let book = books.get(store)
  if (!book) {
    book = {
      shapes: new Map(),
      decls: new Map(),
      stated: new Map(),
      statedDecls: new Map(),
      prevShapes: new Map(),
      baselined: false,
    }
    books.set(store, book)
  }
  return book
}

/** The digest of this contract's own shape at the most recent parse; '' when unparsed. */
export function contractShape(store: Store, contractId: string): string {
  return bookOf(store).shapes.get(contractId) ?? ''
}

/** This contract's declaration text at the most recent parse; '' when unparsed. */
export function contractDeclaration(store: Store, contractId: string): string {
  return bookOf(store).decls.get(contractId) ?? ''
}

/** The declaration text the room last heard for this contract; '' when never stated. */
export function statedDeclaration(store: Store, contractId: string): string {
  return bookOf(store).statedDecls.get(contractId) ?? ''
}

/**
 * Whether this contract's own shape differs from the shape the room has been told
 * about. False for everything at the first parse of a repo: a baseline is the shapes as
 * they already are, not a repo's worth of new work. False again once the change has been
 * announced — and true continuously until then, however many unrelated parses intervene.
 */
/**
 * Whether the MOST RECENT parse changed this contract's shape — regardless of what the
 * room has been told. Complements shapeMoved: an announced-then-merged change reads
 * unmoved there but parse-moved here, and so does a merge restoring the stated shape
 * over work a session built on the intermediate one.
 */
export function parsedMoved(store: Store, contractId: string): boolean {
  const book = bookOf(store)
  if (!book.baselined) return false
  return (book.prevShapes.get(contractId) ?? '') !== (book.shapes.get(contractId) ?? '')
}

export function shapeMoved(store: Store, contractId: string): boolean {
  const book = bookOf(store)
  return (book.shapes.get(contractId) ?? '') !== (book.stated.get(contractId) ?? '')
}

/**
 * Record that the room has now heard this contract's current shape, so the same change
 * is not announced twice. Called at the point a drift notice or an implicit proposal is
 * actually emitted (§12) — never on a bare parse, which tells nobody anything.
 */
export function markShapeStated(store: Store, contractId: string): void {
  const book = bookOf(store)
  const digest = book.shapes.get(contractId)
  if (digest === undefined) {
    book.stated.delete(contractId)
    book.statedDecls.delete(contractId)
  } else {
    book.stated.set(contractId, digest)
    book.statedDecls.set(contractId, book.decls.get(contractId) ?? '')
  }
}

/**
 * Re-parse the repo and replace the registry, preserving lifecycle fields of every
 * contract the hub already knows: a `proposed` contract keeps its proposal (shape,
 * window, parties) across re-parses; agreed/implemented contracts keep their version
 * history. Brand-new contracts arrive `implemented`. Disappeared contracts are dropped
 * unless `proposed` — a proposal ahead of code is the handshake's whole point.
 */
export function refreshContracts(store: Store, repoDir: string, tree: string[], now: number): Contract[] {
  const { contracts: parsed, shapes, declarations } = parseContractsWithShapes(repoDir, tree)
  const book = bookOf(store)
  // The first parse is the baseline: every shape it finds counts as already heard,
  // because the code around it was written against exactly those shapes. After that a
  // parse only refreshes what IS — what has been SAID moves at announcement time, so a
  // change parsed now survives every later parse until something states it. A contract
  // absent from `stated` is a new declaration (including the second half of a rename,
  // whose old id simply disappeared) and reads as moved.
  if (!book.baselined) {
    book.stated = new Map(shapes)
    book.statedDecls = new Map(declarations)
  }
  // The baseline parse is its own predecessor: nothing "moved in this parse" on a fresh
  // hub, where every contract would otherwise read as parse-moved once.
  book.prevShapes = book.baselined ? book.shapes : new Map(shapes)
  book.shapes = shapes
  book.decls = declarations
  book.baselined = true

  const prev = store.state.contracts
  const next = dict<Contract>()
  for (const c of parsed) {
    const existing = prev[c.id]
    next[c.id] = existing
      ? {
          ...c,
          version: existing.version,
          lastChangedBy: existing.lastChangedBy,
          lifecycle: existing.lifecycle,
          proposedShape: existing.proposedShape,
          settlesAt: existing.settlesAt,
          parties: existing.parties,
        }
      : c
  }
  for (const existing of Object.values(prev)) {
    if (!next[existing.id] && existing.lifecycle === 'proposed') next[existing.id] = existing
  }
  store.mutate('contract.replaceAll', { contracts: next }, now)
  return Object.values(next)
}

/** Contracts whose defining file is among `files`. */
export function contractsTouchedBy(state: HubState, files: string[]): Contract[] {
  const set = new Set(files)
  return Object.values(state.contracts).filter((c) => set.has(c.definedIn))
}
