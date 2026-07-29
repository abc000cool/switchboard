// Agent-facing strings produced by the slow path — factual statements of state (spec §16),
// same discipline as src/messages.ts: no commands, no policy language, no second person.
// Model-generated text (reasons, packets) is relayed with factual framing, never authored
// as instruction.

import type { Contract, Session, SyncEvent, Task } from '../types.ts'

function list(items: string[], cap = 6): string {
  return items.slice(0, cap).join(', ') + (items.length > cap ? ', …' : '')
}

export function adjudicationVerdict(args: {
  path: string
  a: Session
  intentA: string
  b: Session
  intentB: string
  verdict: 'incompatible' | 'co_located'
  splitProposal?: string
}): string {
  const parts = [
    args.verdict === 'incompatible'
      ? `Adjudication of the collision on ${args.path}: the two workstreams are incompatible.`
      : `Adjudication of the collision on ${args.path}: the two workstreams are co-located, not conflicting.`,
    `${args.a.humanName}'s recorded intent: ${args.intentA || '(none recorded)'}.`,
    `${args.b.humanName}'s recorded intent: ${args.intentB || '(none recorded)'}.`,
  ]
  if (args.splitProposal) parts.push(`Proposed split: ${args.splitProposal}`)
  return parts.join(' ')
}

export function semanticConflictLine(args: { a: Session; b: Session; reason: string }): string {
  return (
    `The workstreams of ${args.a.humanName}'s session and ${args.b.humanName}'s session are expected to ` +
    `produce incompatible results even with no shared file. Reported basis: ${args.reason}`
  )
}

export function integrationConflictLine(args: { event: SyncEvent; task: Task | null; reason: string }): string {
  const what = args.task ? `${args.task.id} (${args.task.title})` : `Task ${args.event.taskId}`
  return (
    `${what} synced to switchboard/live (files: ${list(args.event.files)}). ` +
    `The recorded intent of this session conflicts with that merged work. Reported basis: ${args.reason}`
  )
}

export function staleContractDetail(contract: Contract): string {
  return `${contract.name} is at version ${contract.version} after that change and its lifecycle state is ${contract.lifecycle}.`
}

export function resyncAdvisory(args: { count: number; eventKind: SyncEvent['kind'] }): string {
  const cause = args.eventKind === 'revert' ? 'the last revert' : 'the last sync'
  return (
    `${args.count} contract${args.count === 1 ? '' : 's'} consumed by this session's current task changed in ${cause}. ` +
    `The divergence is above the single-contract threshold; a pause-and-resync for this session is pending.`
  )
}

/** Deterministic handoff packet (§14 fallback): template from file list + contract names, <600 chars. */
export function handoffPacketTemplate(args: {
  task: Task
  files: string[]
  contracts: string[]
  readyDependents: string[]
}): string {
  const parts = [`${args.task.id} (${args.task.title}) is done${args.task.summary ? `: ${args.task.summary}` : ''}.`]
  if (args.files.length > 0) parts.push(`Files changed: ${list(args.files)}.`)
  if (args.contracts.length > 0) parts.push(`Contracts touched: ${list(args.contracts)}.`)
  if (args.readyDependents.length > 0) {
    parts.push(
      `${args.readyDependents.join(', ')} ${args.readyDependents.length === 1 ? 'has' : 'have'} no remaining unmet dependencies.`,
    )
  }
  const text = parts.join(' ')
  return text.length < 600 ? text : `${text.slice(0, 596)}…`
}
