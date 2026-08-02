// Agent-facing strings for the contract subsystem, same discipline as messages.ts
// (spec §16): factual statements of state — no commands, no second person. The tone-lint
// test scans this module too.

import type { Contract, Session } from '../types.ts'

export function contractAmended(args: {
  contract: Contract
  responder: Session
  detail: string
  settleSeconds: number
}): string {
  const { contract, responder, detail, settleSeconds } = args
  return `Contract ${contract.name} v${contract.version} amendment from ${responder.humanName}'s session: ${detail}. Settling window closes in ${settleSeconds} seconds.`
}

export function contractAccepted(args: { contract: Contract; responder: Session }): string {
  return `Contract ${args.contract.name} v${args.contract.version} accepted by ${args.responder.humanName}'s session.`
}

export function contractImplicitProposal(args: {
  contract: Contract
  editor: Session
  settleSeconds: number
}): string {
  const { contract, editor, settleSeconds } = args
  return `Contract ${contract.name} v${contract.version} entered proposed: its definer ${contract.definedIn} is under edit by ${editor.humanName}'s session without a prior proposal. Settling window closes in ${settleSeconds} seconds.`
}

export function contractAutoAgreed(args: {
  contract: Contract
  editor: Session
  addedMembers: string[]
  shape: string
}): string {
  const { contract, editor, addedMembers, shape } = args
  const noun = addedMembers.length === 1 ? 'member' : 'members'
  return `Contract ${contract.name} v${contract.version} changed additively from ${editor.humanName}'s session: optional ${noun} ${addedMembers.join(', ')} added, every prior member unchanged. The change is auto-agreed as additive; no settling window opened. Agreed shape: ${shape}.`
}

export function noContractNamed(name: string): string {
  return `No contract named ${name} is registered.`
}

export function noOpenProposal(contract: Contract): string {
  return `Contract ${contract.name} v${contract.version} is ${contract.lifecycle}; no proposal is open. A change proposal re-enters the contract at proposed with a version bump.`
}
