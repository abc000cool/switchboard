// The AGENTS.md section `switchboard init --for <harness>` commits into the
// target repo.
//
// AGENTS.md is the cross-harness instruction standard: Codex, Cursor, OpenCode
// and Amp read it natively, and the Gemini writer points `context.fileName` at
// it (gemini.ts). Claude Code is the one harness that does NOT read it, which is
// why CLAUDE.md stays a separate file (claudemd.ts) instead of a symlink to this
// one. The content is the same guidance family — the sync engine has no timer,
// so an agent that is never told about hub_release_scope holds finished work
// forever — with the one Claude-specific sentence made harness-neutral.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { stripClaudeMdText, switchboardClaudeMdSection, upsertClaudeMdText } from '../claudemd.ts'

export function agentsMdPath(root: string): string {
  return path.join(root, 'AGENTS.md')
}

/**
 * The committed guidance block, marker lines included. It is claudemd.ts's
 * section with the harness-naming sentence neutralised — the four hub_* tool
 * paragraphs are kept verbatim because the MCP tools are identical in every
 * harness. A single targeted replace keeps the two files from drifting apart:
 * any future edit to the Claude section flows through here automatically (and
 * the harness test asserts no "Claude Code" survives, so a reworded sentence
 * that dodges the replace is caught rather than shipped).
 */
export function switchboardAgentsMdSection(args: { hubUrl: string; baseBranch: string }): string {
  return switchboardClaudeMdSection(args).replace('Several Claude Code sessions', 'Several coding-agent sessions')
}

/**
 * upsertClaudeMdText and stripClaudeMdText are marker-agnostic string
 * transforms — they scan for the CLAUDE_MD_START/END markers the section itself
 * carries — so AGENTS.md reuses them and inherits the same guarantees: replace
 * in place, never duplicate, never eat text past a lone start marker.
 */
export function writeAgentsMd(root: string, args: { hubUrl: string; baseBranch: string }): 'created' | 'updated' {
  const file = agentsMdPath(root)
  const existed = existsSync(file)
  const current = existed ? readFileSync(file, 'utf8') : ''
  writeFileSync(file, upsertClaudeMdText(current, switchboardAgentsMdSection(args)))
  return existed ? 'updated' : 'created'
}

/**
 * Removes the section from an existing AGENTS.md; reports whether one was there.
 * Unlike CLAUDE.md — which usually predates Switchboard — AGENTS.md is in most
 * repos a file init itself created, so a whitespace-only remainder is our own
 * scaffolding and the file is deleted with the section rather than left empty.
 */
export function removeAgentsMd(root: string): boolean {
  const file = agentsMdPath(root)
  if (!existsSync(file)) return false
  const current = readFileSync(file, 'utf8')
  const stripped = stripClaudeMdText(current)
  if (stripped === current) return false
  if (stripped.trim().length === 0) rmSync(file, { force: true })
  else writeFileSync(file, stripped)
  return true
}
