// The CLAUDE.md section `switchboard init` commits into the target repo.
//
// This is the repo's own instructions to its own agents — the one agent-facing
// text in Switchboard that is deliberately NOT §16 factual-state, because it is
// not a hub notice. It exists because performSync has no timer: the merge to
// switchboard/live only ever runs when a model calls hub_release_scope
// {taskDone} or hub_claim_task, and a model that was never told that will hold
// finished work forever.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    'Several Claude Code sessions edit this repo in parallel, coordinated by a',
    `Switchboard hub at ${args.hubUrl}. The session-start context carries the board`,
    '(open tasks, peers, held paths) and is authoritative when the session begins;',
    'a `hub_get_board` call at that point reads the same state again.',
    '',
    'Four `hub_*` tools cover the common path:',
    '',
    '- `hub_release_scope {taskDone: true, summary: "..."}` when the work is done.',
    '  This call is what runs the build gate and the merge to `switchboard/live`:',
    '  the sync engine has no timer, and unreleased work never reaches the other',
    '  machines.',
    '- `hub_get_board` re-reads the board mid-task, once the seed is stale.',
    "- `hub_send_note {text}` arrives in the other sessions' next hook.",
    '- `hub_request_help {text}` does the same, flagged as a request for help.',
    '',
    'An edit may return with a notice that a peer is editing the same file. That',
    "is information, not an obstacle: each session's work lands on its own branch",
    'and the merge is where the two meet. A note to the peer is worth a turn only when the',
    'two changes genuinely interact.',
    '',
    'A denial is rare and evidence-backed: adjudicated incompatible intents, a',
    'path that recently produced a real merge conflict, or a hub running strict',
    'leases. The denial names free work: that work is the productive next step.',
    '',
    'If a `hub_*` tool answers that it cannot identify the calling session, every',
    "`hub_*` tool accepts this session's id as `sessionId`, and the SessionStart",
    'context states the id.',
    '',
    `The \`switchboard/*\` branches belong to the hub. It merges them, and a human`,
    `opens the PR from \`switchboard/live\` to \`${args.baseBranch}\`.`,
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
  if (stripped.trim().length === 0) rmSync(file, { force: true })
  else writeFileSync(file, stripped)
  return true
}

export function writeClaudeMd(root: string, args: { hubUrl: string; baseBranch: string }): 'created' | 'updated' {
  const file = claudeMdPath(root)
  const existed = existsSync(file)
  const current = existed ? readFileSync(file, 'utf8') : ''
  writeFileSync(file, upsertClaudeMdText(current, switchboardClaudeMdSection(args)))
  return existed ? 'updated' : 'created'
}
