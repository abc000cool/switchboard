// Agent-facing strings for the L1/L2 tiers. Same discipline as hub/src/messages.ts
// (spec §16): factual statements of state — no commands, no second person.

export function clock(at: number): string {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function l1LeaseDenied(args: { path: string; holderName: string; expiresAt: number }): string {
  return `${args.path} is leased by ${args.holderName}'s session until ${clock(args.expiresAt)} (local snapshot; hub unreachable).`
}

export function commitBlockedByLeases(
  violations: { path: string; holderName: string; expiresAt: number }[],
): string {
  const lines = violations.map(
    (v) => `${v.path} is leased by ${v.holderName}'s session until ${clock(v.expiresAt)} (local snapshot).`,
  )
  lines.push('The commit was not created; the leased paths remain staged.')
  return lines.join('\n')
}
