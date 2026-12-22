// The harness registry: one uniform writer surface per supported coding-agent
// harness, so `switchboard init --for <list>` and `switchboard uninstall` can
// iterate instead of special-casing. Claude Code is deliberately NOT in here —
// its config (.claude/settings.json, .mcp.json, CLAUDE.md) is written
// unconditionally by init itself, which is also why parseForFlag accepts
// 'claude' and drops it rather than rejecting it: a user listing every harness
// they use is right, not wrong.

import type { SwitchboardConfig } from '../files.ts'
import { codexNotes, stripCodex, writeCodex } from './codex.ts'
import { cursorNotes, stripCursor, writeCursor } from './cursor.ts'
import { geminiNotes, stripGemini, writeGemini } from './gemini.ts'
import { opencodeNotes, stripOpencode, writeOpencode } from './opencode.ts'

export type HarnessName = 'codex' | 'cursor' | 'gemini' | 'opencode' | 'aider'

export const HARNESS_NAMES: readonly HarnessName[] = ['codex', 'cursor', 'gemini', 'opencode', 'aider']

export type HarnessWriter = {
  /** Writes/updates this harness's committed config; returns repo-relative paths written. */
  write(root: string, config: SwitchboardConfig): string[]
  /** Removes exactly what write() added; returns repo-relative paths touched. */
  strip(root: string): string[]
  /** Facts the init output should state for this harness (auth model, caveats). */
  notes(config: SwitchboardConfig): string[]
}

/**
 * The registry surface is fixed — write() returns paths, notes() returns the
 * facts init prints — but the OpenCode writer can REFUSE a file: a foreign
 * .opencode/plugins/switchboard.js without our marker is left alone
 * (opencode.ts). init calls write() and notes() back to back per harness, so
 * the refusal report from the most recent write rides notes() through this
 * module-scoped stash; before any write it is empty and notes() states only
 * the static facts.
 */
let opencodeLastWriteNotes: string[] = []

export const HARNESSES: Record<HarnessName, HarnessWriter> = {
  codex: { write: writeCodex, strip: stripCodex, notes: codexNotes },
  cursor: { write: writeCursor, strip: stripCursor, notes: cursorNotes },
  gemini: { write: writeGemini, strip: stripGemini, notes: geminiNotes },
  opencode: {
    write(root: string, config: SwitchboardConfig): string[] {
      const result = writeOpencode(root, config)
      opencodeLastWriteNotes = result.notes
      return result.written
    },
    strip: stripOpencode,
    notes(config: SwitchboardConfig): string[] {
      return [...opencodeNotes(config), ...opencodeLastWriteNotes]
    },
  },
  aider: {
    // aider 0.86.x has NO config surface to write — no hooks, no MCP — so the
    // writer is honest about it: nothing written, nothing to strip, and the
    // notes carry everything the operator can actually do.
    write: () => [],
    strip: () => [],
    notes: aiderNotes,
  },
}

/**
 * aider is covered by the wrapper, not by files: `switchboard run -- aider`
 * provides presence, the working-tree sweep and advisory lease facts from the
 * outside. The .aider.conf.yml line is STATED, never written — merging YAML
 * without a parser corrupts user config, the exact failure mode the TOML
 * marked-block dance in codex.ts exists to avoid, and YAML offers no
 * comment-marker equivalent that survives a round-trip.
 */
function aiderNotes(_config: SwitchboardConfig): string[] {
  return [
    'aider (0.86.x) has no hook or MCP surface, so nothing was written; run it as `switchboard run -- aider` for presence, the sweep, and advisory lease facts.',
    'aider auto-commits with --no-verify, which bypasses the L2 pre-commit guard; `aider --git-commit-verify` restores it.',
    'aider does not read AGENTS.md natively; the line `read: [AGENTS.md]` in .aider.conf.yml adds it (stated here, not written — .aider.conf.yml is user-owned YAML).',
  ]
}

/**
 * Parses the `--for` flag value. undefined (flag absent) means no extra
 * harnesses; 'all' means all five; otherwise a comma list, spaces tolerated,
 * case-insensitive. 'claude' is accepted and DROPPED — Claude Code's config is
 * always installed, so naming it is redundant rather than an error. Any unknown
 * name is 'invalid': a typo that silently installed nothing would be discovered
 * weeks later as a harness with no hooks.
 */
export function parseForFlag(raw: string | undefined): HarnessName[] | 'invalid' {
  if (raw === undefined) return []
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0)
  const out: HarnessName[] = []
  const add = (name: HarnessName) => {
    if (!out.includes(name)) out.push(name)
  }
  for (const token of tokens) {
    if (token === 'all') {
      for (const name of HARNESS_NAMES) add(name)
    } else if (token === 'claude') {
      // always installed — dropping it keeps `--for claude,codex` meaning codex
    } else if ((HARNESS_NAMES as readonly string[]).includes(token)) {
      add(token as HarnessName)
    } else {
      return 'invalid'
    }
  }
  return out
}
