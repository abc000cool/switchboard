// The CLAUDE.md section `switchboard init` commits into the target repo.
//
// This is the repo's own instructions to its own agents — the one agent-facing
// text in Switchboard that is deliberately NOT §16 factual-state, because it is
// not a hub notice. It exists because performSync has no timer: the merge to
// switchboard/live only ever runs when a model calls hub_release_scope
// {taskDone} or hub_claim_task, and a model that was never told that will hold
// finished work forever.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const CLAUDE_MD_START = '<!-- switchboard:start -->'
export const CLAUDE_MD_END = '<!-- switchboard:end -->'

export function claudeMdPath(root: string): string {
  return path.join(root, 'CLAUDE.md')
}

/** The committed guidance block, marker lines included. */
export function switchboardClaudeMdSection(args: { hubUrl: string; baseBranch: string }): string {
  return [
    CLAUDE_MD_START,
    '## Switchboard (multi-agent coordination)',
    '',
    'Several Claude Code sessions on different machines edit this repo at the same time.',
    `A Switchboard hub at ${args.hubUrl} owns the file leases, the task board, and the`,
    'shared branch `switchboard/live`. Hooks enforce it; the `hub_*` MCP tools are how you',
    'take part.',
    '',
    '- Read the board first: `hub_get_board` lists open tasks, who holds which paths, and',
    '  the state of every shared contract.',
    '- Claim before editing: `hub_claim_task {taskId}` pre-leases the task\'s paths and syncs',
    '  whatever task was already in progress.',
    '- Release when the task is genuinely done:',
    '  `hub_release_scope {taskDone: true, summary: "..."}`. That call is what triggers the',
    '  build gate and the merge to `switchboard/live` — work that is never released never',
    '  reaches the other machines.',
    '- Talk to peers: `hub_send_note {text}`, `hub_report_finding {text, relatedPath}`,',
    '  `hub_request_help {text}`. Each one arrives in the other sessions\' next hook.',
    '- A denial is a fact, not an error: another session holds that path until the time the',
    '  denial states. Re-plan around it — a free sibling path, a different task, or the',
    '  sequencing notice that fires when the lease frees. Retrying the same edit is denied',
    '  again.',
    '- `hub_resync` pulls the latest `switchboard/live` at a safe point.',
    '',
    'If a `hub_*` tool answers that it cannot identify the calling session, pass this',
    'session\'s id as the `sessionId` argument — the SessionStart context states it, and',
    'every `hub_*` tool accepts it.',
    '',
    'If the `hub_*` tools are missing from this session entirely, this clone predates the',
    'committed `.mcp.json`; registration happened during this session\'s start and they load',
    'from the next session here. Meanwhile the CLI reaches the same hub:',
    '`switchboard status --sessions` reads the board, and `switchboard task "<title>"` puts a',
    'task on it.',
    '',
    `Leave the \`switchboard/*\` branches to the hub — it merges them, and a human opens the`,
    `PR from \`switchboard/live\` to \`${args.baseBranch}\`.`,
    CLAUDE_MD_END,
  ].join('\n')
}

/**
 * Replace an existing marked section, else append one. A lone start marker (a
 * human deleted the end marker) is not treated as a section: replacing to
 * end-of-file would eat their text, so the section is appended instead.
 */
export function upsertClaudeMdText(current: string, section: string): string {
  const start = current.indexOf(CLAUDE_MD_START)
  const end = current.indexOf(CLAUDE_MD_END)
  if (start >= 0 && end > start) {
    return current.slice(0, start) + section + current.slice(end + CLAUDE_MD_END.length)
  }
  if (current.trim().length === 0) return section + '\n'
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  return current + sep + section + '\n'
}

/** Inverse of upsertClaudeMdText: drops the marked section, leaves everything else. */
export function stripClaudeMdText(current: string): string {
  const start = current.indexOf(CLAUDE_MD_START)
  const end = current.indexOf(CLAUDE_MD_END)
  if (start < 0 || end <= start) return current
  const before = current.slice(0, start).replace(/\n+$/, '')
  const after = current.slice(end + CLAUDE_MD_END.length).replace(/^\n+/, '')
  if (before.length === 0) return after
  return after.length === 0 ? before + '\n' : `${before}\n\n${after}`
}

/** Removes the section from an existing CLAUDE.md; reports whether one was there. */
export function removeClaudeMd(root: string): boolean {
  const file = claudeMdPath(root)
  if (!existsSync(file)) return false
  const current = readFileSync(file, 'utf8')
  const stripped = stripClaudeMdText(current)
  if (stripped === current) return false
  writeFileSync(file, stripped)
  return true
}

export function writeClaudeMd(root: string, args: { hubUrl: string; baseBranch: string }): 'created' | 'updated' {
  const file = claudeMdPath(root)
  const existed = existsSync(file)
  const current = existed ? readFileSync(file, 'utf8') : ''
  writeFileSync(file, upsertClaudeMdText(current, switchboardClaudeMdSection(args)))
  return existed ? 'updated' : 'created'
}
