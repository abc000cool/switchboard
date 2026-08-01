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

/* ------------------- the resident resumer (`switchboard serve`) ------------------ */

/**
 * What the resumer daemon tells the hub about a resume (docs/MULTIPLAYER.md §3).
 * These reach the board in place of a prompt that would otherwise sit pending
 * forever, and reach the resumed session's own activity feed, so they hold to the
 * same §16 discipline as everything else here: what happened to what, stated once,
 * with no instruction attached. Each one is capped by the daemon before it is sent.
 */

/** No `claude` resolved on the daemon's PATH — the clone is registered and still cannot be woken. */
export function resumeNoClaudeBinary(): string {
  return (
    'No `claude` executable resolved on the PATH of the switchboard serve daemon in this clone, ' +
    'so the resume did not start and the session is unchanged.'
  )
}

/**
 * The session id is unknown to this clone: no transcript for it exists under any
 * directory the CLI can name. Stated with the directories searched, because the
 * one benign cause — transcripts living somewhere else — is only diagnosable if
 * the place that was looked at is on screen.
 */
export function resumeUnknownSession(args: { sessionId: string; searched: string[] }): string {
  return (
    `The switchboard serve daemon found no transcript for session ${args.sessionId} in this clone ` +
    `(searched ${args.searched.join(', ')}), so \`claude --resume\` had nothing to pick up and the resume did not start.`
  )
}

/**
 * The safety rule, stated as the fact that stopped the resume: a resumed session
 * micro-commits every edit and rebases at its safe points, so uncommitted work in
 * the tracked tree would be absorbed into a commit attributed to that session or
 * replayed over. Untracked files are excluded — the same boundary the Stop hook's
 * pull uses when it chooses between a reset and a rebase.
 */
export function resumeDirtyTree(args: { sessionId: string; paths: string[] }): string {
  const shown = args.paths.slice(0, 5).join(', ')
  const more = args.paths.length > 5 ? `, and ${args.paths.length - 5} more` : ''
  const plural = args.paths.length === 1 ? 'file' : 'files'
  return (
    `The clone holds uncommitted changes to ${args.paths.length} tracked ${plural} (${shown}${more}). ` +
    `A resumed session micro-commits each edit and rebases at its safe points, which would absorb or replay over them, ` +
    `so the resume of session ${args.sessionId} did not start and the uncommitted work is untouched.`
  )
}

/** The queue behind the one running resume is full; this job was refused rather than dropped silently. */
export function resumeQueueFull(args: { sessionId: string; depth: number }): string {
  return (
    `The switchboard serve daemon in this clone is resuming one session and already holds ${args.depth} more, ` +
    `so the resume of session ${args.sessionId} did not start.`
  )
}

/** The spawn itself failed (permissions, a binary that vanished between the check and the run). */
export function resumeSpawnFailed(args: { sessionId: string; detail: string }): string {
  return `\`claude --resume ${args.sessionId}\` did not start in this clone: ${args.detail}.`
}

export function resumeTimedOut(args: { sessionId: string; ms: number }): string {
  return (
    `\`claude --resume ${args.sessionId}\` was still running after ${Math.round(args.ms / 1000)}s and was stopped by the ` +
    'switchboard serve daemon; whatever it had already committed remains in the clone.'
  )
}

export function resumeFailed(args: { sessionId: string; exitCode: number | null; detail: string }): string {
  const how = args.exitCode === null ? 'ended without an exit code' : `exited ${args.exitCode}`
  return `\`claude --resume ${args.sessionId}\` ${how}${args.detail.length > 0 ? `: ${args.detail}` : '.'}`
}

/**
 * An operator cancelled the resume from the board (docs/MULTIPLAYER.md §8). Two
 * facts, both of which the board is owed: the run was stopped by a human rather
 * than by failing, and whatever it had already committed is still in the clone —
 * a cancelled agent leaves its finished micro-commits behind, and a line that
 * implied otherwise would send somebody looking for work that is not missing.
 */
export function resumeCancelled(args: { sessionId: string; started: boolean; ms?: number }): string {
  if (!args.started) {
    return (
      `The resume of session ${args.sessionId} was cancelled from the board before \`claude --resume\` started, ` +
      'so the clone is unchanged.'
    )
  }
  const ran = args.ms === undefined ? '' : ` after ${Math.round(args.ms / 1000)}s`
  return (
    `\`claude --resume ${args.sessionId}\` was cancelled from the board${ran} and stopped by the switchboard serve ` +
    'daemon; whatever it had already committed remains in the clone.'
  )
}

export function resumeFinished(args: { sessionId: string; ms: number; resumedSessionId?: string }): string {
  const forked =
    args.resumedSessionId !== undefined && args.resumedSessionId !== args.sessionId
      ? ` The resumed run reported session id ${args.resumedSessionId}.`
      : ''
  return `\`claude --resume ${args.sessionId}\` completed in ${Math.round(args.ms / 1000)}s.${forked}`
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
