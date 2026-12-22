// Edit tools, translated: (agent kind, native tool name, native tool_input) ->
// the canonical tool name and the absolute paths it writes.
//
// The hub has one wire dialect, Claude Code's: it gates a call when `tool_name`
// is Edit, Write, MultiEdit or NotebookEdit and `tool_input.file_path` names a
// file (hub/src/http/hooks.ts EDIT_TOOLS). Every other name is allowed without a
// check, so an adapter that forwards its native names has no gate at all. This
// module is pure — no filesystem, no git, no hub — and is the only place that
// knows what a foreign harness calls its edit tools.
//
// Payload shapes, read from each harness's own source on 2026-12-22:
//
//  gemini    write_file {file_path, content}, replace {file_path, old_string, ...}
//            https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/definitions/base-declarations.ts
//            https://geminicli.com/docs/hooks/reference/ (tool_input is "the raw arguments")
//  codex     apply_patch {command: "<the whole patch>"} — `Edit` and `Write` are
//            matcher aliases only, stdin always says apply_patch
//            https://learn.chatgpt.com/docs/hooks
//            https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/apply_patch.rs
//  opencode  1.x: edit, write, multiedit {filePath, ...}, apply_patch {patchText}
//            https://github.com/anomalyco/opencode/tree/v1.18.35/packages/opencode/src/tool
//            2.x: edit, write {path, ...}, patch {patchText}
//            https://github.com/anomalyco/opencode/tree/v2.6.6/packages/core/src/tool/plugin

import os from 'node:os'
import path from 'node:path'

export type CanonicalToolName = 'Edit' | 'Write' | 'MultiEdit'

export type CanonicalEdit = {
  toolName: CanonicalToolName
  /** Absolute, in the order the call names them, without repeats. Empty when the input names no file. */
  paths: string[]
}

type EditTool = { toolName: CanonicalToolName; paths: (input: Record<string, unknown>) => string[] }

const fileField =
  (...fields: string[]) =>
  (input: Record<string, unknown>): string[] => {
    for (const field of fields) {
      const value = input[field]
      if (typeof value === 'string' && value.length > 0) return [value]
    }
    return []
  }

const patchField =
  (field: string) =>
  (input: Record<string, unknown>): string[] => {
    const value = input[field]
    return typeof value === 'string' ? patchPaths(value) : []
  }

const EDIT_TOOLS: Record<string, Record<string, EditTool>> = {
  codex: {
    apply_patch: { toolName: 'Edit', paths: patchField('command') },
  },
  gemini: {
    write_file: { toolName: 'Write', paths: fileField('file_path') },
    replace: { toolName: 'Edit', paths: fileField('file_path') },
  },
  opencode: {
    edit: { toolName: 'Edit', paths: fileField('filePath', 'path') },
    write: { toolName: 'Write', paths: fileField('filePath', 'path') },
    multiedit: { toolName: 'MultiEdit', paths: fileField('filePath', 'path') },
    apply_patch: { toolName: 'Edit', paths: patchField('patchText') },
    patch: { toolName: 'Edit', paths: patchField('patchText') },
  },
}

/** A harness that already uses the wire's own names needs no entry above. */
const CANONICAL_TOOLS: Record<string, EditTool> = {
  Edit: { toolName: 'Edit', paths: fileField('file_path') },
  Write: { toolName: 'Write', paths: fileField('file_path') },
  MultiEdit: { toolName: 'MultiEdit', paths: fileField('file_path') },
}

const FILE_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/
const MOVE_HEADER = /^\*\*\* Move to: (.+)$/

/**
 * Every path an apply_patch document writes: added, updated and deleted files,
 * and both ends of a move. Codex and OpenCode share the format
 * (https://github.com/openai/codex/blob/main/codex-rs/apply-patch/src/streaming_parser.rs).
 *
 * Both parsers tolerate whitespace before a file header everywhere except inside
 * an update, where a leading space means "context line": a patch to a file that
 * itself quotes a patch header must not lease the file it quotes.
 */
export function patchPaths(patch: string): string[] {
  const paths: string[] = []
  let inUpdate = false
  for (const raw of patch.split('\n')) {
    const line: string = inUpdate ? raw.trimEnd() : raw.trim()
    const header = FILE_HEADER.exec(line)
    if (header !== null) {
      paths.push((header[1] as string).trim())
      inUpdate = line.startsWith('*** Update File: ')
      continue
    }
    const move = inUpdate ? MOVE_HEADER.exec(line) : null
    if (move !== null) paths.push((move[1] as string).trim())
  }
  return paths
}

/**
 * The canonical form of an edit call, or null when the call is not one of this
 * agent's edit tools. Relative paths resolve against `cwd`, the directory the
 * harness itself resolves them against — which is not always the repo root.
 *
 * Claude Code is never translated: its calls are the canonical form. Cursor has
 * its own hook modes (hookmain.ts cursor-*) and does not come through here.
 */
export function translateEdit(args: {
  agent: string
  toolName: string | undefined
  toolInput: Record<string, unknown> | undefined
  cwd: string
}): CanonicalEdit | null {
  const own = EDIT_TOOLS[args.agent]
  if (own === undefined || typeof args.toolName !== 'string') return null
  const tools = { ...CANONICAL_TOOLS, ...own }
  if (!Object.hasOwn(tools, args.toolName)) return null
  const tool = tools[args.toolName] as EditTool
  const paths = tool.paths(args.toolInput ?? {}).map((p) => {
    // OpenCode 2 expands a leading ~ before it resolves (packages/core/src/file-access.ts resolvePath).
    const expanded = args.agent === 'opencode' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
    return path.resolve(args.cwd, expanded)
  })
  return { toolName: tool.toolName, paths: [...new Set(paths)] }
}
