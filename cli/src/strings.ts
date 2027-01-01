// Agent-facing strings for the L1/L2 tiers. Same discipline as hub/src/messages.ts
// (spec §16): factual statements of state — no commands, no second person.

export function clock(at: number): string {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * "until HH:MM" was a deadline this tier could not promise. The clock on a lease is when it
 * LAPSES if nothing refreshes it, and an edit refreshes it — so the real end is usually much
 * earlier (a release) and occasionally much later. An agent that read it as an ETA planned
 * against it: in the trial one armed a timer for the lapse and was gone two seconds before
 * the path actually freed. The hub's own denial stopped saying it; this tier is exactly as
 * agent-facing, and the two must not describe one lease differently.
 */
export function l1LeaseDenied(args: { path: string; holderName: string; expiresAt: number }): string {
  return `${args.path} is leased by ${args.holderName}'s session; that lease lapses at ${clock(args.expiresAt)} if no further edit refreshes it (local lease snapshot).`
}

/** An edit call in a shape the adapter does not know. The edit goes ahead, so this is the only trace of it. */
export function editNotChecked(toolName: string): string {
  return (
    `Switchboard could not tell which files this ${toolName} call writes, so they were not checked against ` +
    "other sessions' work. The agent may have changed its tool format since this adapter was written."
  )
}

export function commitBlockedByLeases(violations: { path: string; holderName: string; expiresAt: number }[]): string {
  const lines = violations.map(
    (v) =>
      `${v.path} is leased by ${v.holderName}'s session; that lease lapses at ${clock(v.expiresAt)} if no further edit refreshes it (local snapshot).`,
  )
  lines.push('The commit was not created; the leased paths remain staged.')
  return lines.join('\n')
}

/**
 * Why a file is left out: it was in no commit when the session started; the same, as
 * far as a session with no record can tell; git ignored it at that point, or its whole
 * folder; its name; or it is a left-out file moved.
 */
export type LeftOutReason = 'before' | 'unsure' | 'ignored' | 'secret' | 'moved'

const LEFT_OUT_NAMED = 5

/** A file name comes from disk, so it cannot be allowed to add lines to an agent's context. */
function quoted(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
  const plain = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029`]/g, '?')
  return `\`${plain.length > 120 ? `${plain.slice(0, 117)}...` : plain}\``
}

/** Up to five names, and how many more there are. */
function nameSome(names: string[]): string {
  const more = names.length - LEFT_OUT_NAMED
  const rest = more > 0 ? ` and ${more.toLocaleString('en-US')} more` : ''
  return names.slice(0, LEFT_OUT_NAMED).map(quoted).join(', ') + rest
}

export function commitBlockedByConflicts(files: string[]): string {
  return (
    `Switchboard has not committed the latest changes: ${nameSome(files)} ${files.length === 1 ? 'has' : 'have'} ` +
    'unresolved merge conflicts. Commits resume once git lists no conflicts; `git add` marks a file as resolved.'
  )
}

/** The line where git says what went wrong, out of everything it printed. */
function gitReason(out: string): string {
  const lines = out.split('\n').filter((l) => l.trim().length > 0)
  return quoted(lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? 'no reason given')
}

export function commitRefused(out: string): string {
  return `The latest changes were not committed, so nobody else has them yet. Git's reason: ${gitReason(out)}.`
}

export function notStaged(files: string[]): string {
  return (
    `Git could not add ${nameSome(files)}, so ${files.length === 1 ? 'it is' : 'they are'} not in Switchboard's ` +
    'commits. The usual causes are a file that cannot be read and a folder that is a git repository with no commits.'
  )
}

export function pullSkipped(
  live: string,
  why: 'midway' | 'conflict' | { dirty: string[] } | { clash: string[] } | { git: string },
): string {
  const reason =
    why === 'midway'
      ? 'a merge, rebase, cherry-pick or revert is unfinished here.'
      : why === 'conflict'
        ? `commits in this clone conflict with ${live}.`
        : 'dirty' in why
          ? `uncommitted changes in ${nameSome(why.dirty)}.`
          : 'clash' in why
            ? `${live} has a file at the same path as ${nameSome(why.clash)}, which ${why.clash.length === 1 ? 'is' : 'are'} ` +
              'in no commit here and would be overwritten.'
            : `${gitReason(why.git)}.`
  return `The team's latest work on ${live} was not pulled into this clone: ${reason} The pull is tried again at a later stop.`
}

/** What the hooks' own commits leave out, said once per file. */
export function leftOutOfCommits(files: { file: string; reason: LeftOutReason }[]): string {
  const part = (reason: LeftOutReason, why: (one: boolean) => string): string | null => {
    const names = files.filter((f) => f.reason === reason).map((f) => f.file)
    if (names.length === 0) return null
    return `Left out of Switchboard's automatic commits: ${nameSome(names)}. ${why(names.length === 1)}`
  }
  const byName = 'A file like this is committed from the moment an edit tool changes it by name.'
  return [
    part('before', (one) => `${one ? 'It was' : 'They were'} not in any commit when this session started. ${byName}`),
    part(
      'unsure',
      (one) =>
        `${one ? 'It was' : 'They were'} in no commit when Switchboard began to keep track in this session, ` +
        `so ${one ? 'it' : 'they'} may be older than the session. ${byName}`,
    ),
    part('ignored', (one) => `Git ignored ${one ? 'it' : 'them'} when this session started. ${byName}`),
    part(
      'moved',
      (one) => (one ? 'It is the new name of a file' : 'They are the new names of files') + ' left out earlier.',
    ),
    part(
      'secret',
      (one) =>
        `${one ? 'Its name looks like that of a file' : 'Their names look like those of files'} holding a secret. ` +
        'Commits made with git directly are not affected.',
    ),
  ]
    .filter((s): s is string => s !== null)
    .join('\n')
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
    'Edits are ungated and unaffected. Every hook call fails open, exactly as it does when the hub is unreachable. ' +
    '`switchboard join --hub <url> --key <join-key>` enrols this clone; the join key is printed by `switchboard-hub join-key` on the hub machine.'
  )
}

/**
 * The committed config.json does not parse, so no session in this repo reaches
 * the board. Stated once at session start, like the 401 above: every other
 * hook stays silent about it, so without this line the repo looks merely
 * quiet. A fact, not an order (CONTRIBUTING rule 4), and the hook still
 * exits 0 — a broken committed file never blocks anyone's work.
 */
export function configNotValidJson(): string {
  return 'Switchboard is off in this repo: .switchboard/config.json is not valid JSON.'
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

/**
 * The clone is between the steps of a git operation — a stopped rebase, an
 * unfinished merge, a cherry-pick, a revert, a bisect. The worktree can be clean in
 * every one of them, so the uncommitted-work rule above does not see them at all,
 * and a resumed session's micro-commits would land on whatever HEAD the operation
 * left behind (a detached one, mid-rebase) rather than on the branch a human is
 * halfway through moving.
 */
export function resumeMidGitOperation(args: { sessionId: string; operation: string }): string {
  return (
    `This clone is in the middle of ${args.operation}: the operation's own state is on disk and HEAD is where it left it. ` +
    `A resumed session micro-commits each edit and rebases at its safe points, which would land its commits inside that operation, ` +
    `so the resume of session ${args.sessionId} did not start and the clone is untouched.`
  )
}

/**
 * The dirty-tree rule could not be evaluated. Stated as its own outcome rather than
 * folded into either answer, because "the clone is clean" and "whether the clone is
 * clean is unknown" are different facts and only one of them is safe to resume over.
 * The same fail-closed posture `locateSessionTranscript` takes for a `missing`
 * transcript: what cannot be established is not assumed in the resume's favour.
 */
export function resumeTreeStateUnknown(args: { sessionId: string; detail: string }): string {
  return (
    `The switchboard serve daemon could not read this clone's git state (${args.detail}), ` +
    `so whether a resume would run over uncommitted work is unknown; ` +
    `the resume of session ${args.sessionId} did not start and the clone is untouched.`
  )
}

/**
 * A session id arrived that this daemon will not put in `claude`'s argv
 * (docs/MULTIPLAYER.md §7, "What becomes argv is checked"). `claude` declares
 * `-r, --resume [value]` with an OPTIONAL value, so an id beginning with `-` is
 * parsed as a separate option of the run rather than as the conversation to resume.
 * The id is also joined onto a filesystem path when the transcript is looked for.
 * Neither is a thing to establish by trusting the sender.
 */
export function resumeRejectedSessionId(args: { sessionId: string }): string {
  const shown = args.sessionId.length > 60 ? `${args.sessionId.slice(0, 60)}…` : args.sessionId
  return (
    `The switchboard serve daemon was handed "${shown}" as the session to resume in this clone. ` +
    'A session id becomes an argument of `claude --resume` and a filename under the transcript directory, ' +
    'and this one is not of that shape (letters and digits, then letters, digits, dots, underscores or hyphens, up to 128 characters), ' +
    'so nothing was started and the clone is untouched.'
  )
}

/**
 * The prompt text arrived beginning with `-`. `claude` takes the prompt as the
 * positional after `-p`, so a leading `-` makes the text an option instead of the
 * words — `--append-system-prompt=…`, `--settings <json>` and everything else the
 * binary accepts. Under an honest hub the text always begins with the attributed
 * relay ("Operator <name> sent: "), which is what has kept this shape unreachable;
 * a hub that is not authenticated to this daemon is not something to depend on for it.
 */
export function resumeRejectedPromptText(args: { sessionId: string }): string {
  return (
    `The text handed to the switchboard serve daemon for session ${args.sessionId} begins with "-", ` +
    'which `claude` reads as an option of the run rather than as the prompt after `-p`, ' +
    'so the resume did not start and the clone is untouched.'
  )
}

/**
 * Two checkouts hold the same clone token — a `cp -R`, a restored backup, a
 * container image built from a joined clone — so the hub regards them as one clone
 * and hands resume jobs to whichever polls. The pidfile is per checkout and cannot
 * see the other one; the hub's own record of this clone's resumer can, and this is
 * what the daemon that is not it says before stopping. Stated as the two facts that
 * differ, because which checkout is the unexpected one is not knowable from here.
 */
export function resumerNotSole(args: {
  holder: { pid: number; machine: string; root?: string | undefined }
  self: { pid: number; machine: string; root: string }
}): string {
  const where = args.holder.root === undefined ? '' : ` in ${args.holder.root}`
  return (
    `The hub records pid ${args.holder.pid} on ${args.holder.machine}${where} as the resumer for this clone, ` +
    `and this process is pid ${args.self.pid} on ${args.self.machine} in ${args.self.root}: ` +
    "two checkouts hold the same clone token, so the hub distributes this clone's resume jobs between them and two " +
    '`claude --resume` runs could edit in parallel. This daemon stopped; the resumer the hub records is unaffected.'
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
