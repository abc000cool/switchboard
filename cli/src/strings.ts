// Agent-facing strings for the L1/L2 tiers. Same discipline as hub/src/messages.ts
// (spec §16): factual statements of state — no commands, no second person.

export function clock(at: number): string {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function l1LeaseDenied(args: { path: string; holderName: string; expiresAt: number }): string {
  return `${args.path} is leased by ${args.holderName}'s session until ${clock(args.expiresAt)} (local lease snapshot).`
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

/**
 * SessionStart addendum for the session whose own start performed the one-time
 * MCP registration. The hub's seed text names the hub_* tools as present; in
 * this particular session they are not, because Claude Code reads its MCP
 * server list before any hook runs. Appended to the hub's context, never
 * replacing it — a few hundred characters against the §17 4000-char budget.
 */
export function mcpToolsFromNextSession(): string {
  return (
    'The switchboard MCP server was registered in this clone during this session start, ' +
    'so the hub_* tools load from the next Claude Code session in this clone and are absent from this one. ' +
    'The switchboard CLI reaches the same hub from the shell in the meantime: ' +
    '`switchboard status --sessions` reports board state, `switchboard task "<title>"` puts a task on the board.'
  )
}

/**
 * The hub answered 401 to this session's registration (docs/AUTH.md): this clone
 * holds no clone token the hub recognises. The condition is stated once, here at
 * session start, because every later hook fails open in silence — an unenrolled
 * clone is meant to be diagnosable, not invisible to its own agent. No hook ever
 * blocks on it: a 401 degrades exactly like an unreachable hub.
 */
export function cloneNotEnrolled(hubUrl: string): string {
  return (
    `The hub at ${hubUrl} answered 401 to this session's registration: this clone holds no clone token the hub recognises, ` +
    'so this session is not on the board, holds no leases, and receives no hub notices or peer findings. ' +
    'Edits are ungated and unaffected — every hook call fails open, exactly as it does when the hub is unreachable. ' +
    '`switchboard join --hub <url> --key <join-key>` enrols this clone; the join key is printed by `switchboard-hub join-key` on the hub machine.'
  )
}

/**
 * The registration command itself failed (no `claude` on PATH for the hook, a
 * name already registered, a timeout). Whether the tools exist in this session
 * is genuinely unknown here, and the string says exactly that.
 */
export function mcpRegistrationIncomplete(): string {
  return (
    'The switchboard MCP registration command did not complete successfully during this session start; ' +
    'the hub_* tools are present only if this clone registered them at an earlier session start. ' +
    '`claude mcp list` reports the current registration, and the switchboard CLI reaches the same hub from the shell either way.'
  )
}
