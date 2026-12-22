// Edit tools, translated: (agent kind, native tool name, native tool_input) ->
// the canonical tool name and the absolute paths it writes.
//
// The hub has one wire dialect, Claude Code's: it gates a call when `tool_name`
// is Edit, Write, MultiEdit or NotebookEdit and `tool_input.file_path` names a
// file (hub/src/http/hooks.ts EDIT_TOOLS). Every other name is allowed without a
// check, so an adapter that forwards its native names has no gate at all. This
// module is the only place that knows what a foreign harness calls its edit tools
// and how it reads a path. It answers with the path the harness will open; which
// checkout and which file that is, targets.ts decides.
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

import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { git } from '../git.ts'

export type CanonicalToolName = 'Edit' | 'Write' | 'MultiEdit'

export type CanonicalEdit = {
  toolName: CanonicalToolName
  /** Absolute, in the order the call names them, without repeats. Empty when the input names no file. */
  paths: string[]
  /** The harness's own name for the tool, set when we could not tell what the call writes. */
  unread?: string
}

type EditTool = { toolName: CanonicalToolName; paths: (input: Record<string, unknown>) => string[] | null }

/** Every one of these fields that is there, because which one a harness reads depends on its version. */
const fileField =
  (...fields: string[]) =>
  (input: Record<string, unknown>): string[] | null => {
    const found = fields.map((f) => input[f]).filter((v): v is string => typeof v === 'string' && v.length > 0)
    return found.length > 0 ? found : null
  }

const patchField =
  (field: string, dialect: PatchDialect) =>
  (input: Record<string, unknown>): string[] | null => {
    const value = input[field]
    if (typeof value !== 'string') return null
    const paths = patchPaths(value, dialect)
    return paths.length > 0 || EMPTY_PATCH.test(value) ? paths : null
  }

const EDIT_TOOLS: Record<string, Record<string, EditTool>> = {
  codex: {
    apply_patch: { toolName: 'Edit', paths: patchField('command', 'codex') },
  },
  gemini: {
    write_file: { toolName: 'Write', paths: fileField('file_path') },
    replace: { toolName: 'Edit', paths: fileField('file_path') },
  },
  opencode: {
    edit: { toolName: 'Edit', paths: fileField('filePath', 'path') },
    write: { toolName: 'Write', paths: fileField('filePath', 'path') },
    multiedit: { toolName: 'MultiEdit', paths: fileField('filePath', 'path') },
    apply_patch: { toolName: 'Edit', paths: patchField('patchText', 'opencode') },
    patch: { toolName: 'Edit', paths: patchField('patchText', 'opencode') },
  },
}

/** A harness that already uses the wire's own names needs no entry above. */
const CANONICAL_TOOLS: Record<string, EditTool> = {
  Edit: { toolName: 'Edit', paths: fileField('file_path') },
  Write: { toolName: 'Write', paths: fileField('file_path') },
  MultiEdit: { toolName: 'MultiEdit', paths: fileField('file_path') },
}

export type PatchDialect = 'codex' | 'opencode'

/** Rust's str::trim. One step at a time, because `\s+$` is quadratic on a long line and a slow hook is no gate. */
function rustTrim(line: string, start?: number): string {
  let from = start ?? 0
  let to = line.length
  while (to > from && /\p{White_Space}/u.test(line[to - 1] as string)) to--
  while (start === undefined && from < to && /\p{White_Space}/u.test(line[from] as string)) from++
  return line.slice(from, to)
}

/** Nothing between the markers, or nothing at all: both harnesses refuse it. */
const EMPTY_PATCH = /^\s*(?:\*\*\* Begin Patch\s*\*\*\* End Patch\s*)?$/

/**
 * How each parser reads a line. They disagree in three places, and each one is a way
 * to name a file that the other would not see:
 *
 * - Codex wants one space after the colon and keeps the rest of the line as the path.
 *   OpenCode 1.x wants none and trims what follows. OpenCode 2 is between the two.
 * - Codex trims what Unicode calls white space (Rust's str::trim), which has U+0085
 *   and lacks U+FEFF. JavaScript's trim is the other way round.
 * - Lines end at \n alone. A lone \r, U+2028 or U+2029 is part of the path, although
 *   `.` in a regular expression stops at all three; hence the `s` flag.
 *
 * https://github.com/openai/codex/blob/main/codex-rs/apply-patch/src/streaming_parser.rs
 * https://github.com/anomalyco/opencode/blob/v1.18.35/packages/opencode/src/patch/index.ts
 * https://github.com/anomalyco/opencode/blob/v2.6.6/packages/util/src/patch.ts
 */
const PATCH_DIALECTS = {
  codex: {
    header: /^\*\*\* (Add|Update|Delete) File: (.+)$/s,
    move: /^\*\*\* Move to: (.+)$/s,
    trim: (line: string) => rustTrim(line),
    trimEnd: (line: string) => rustTrim(line, 0),
    path: (rest: string) => rest,
  },
  opencode: {
    header: /^\*\*\* (Add|Update|Delete) File:(.+)$/s,
    move: /^\*\*\* Move to:(.+)$/s,
    trim: (line: string) => line.trim(),
    trimEnd: (line: string) => line.trimEnd(),
    path: (rest: string) => rest.trim(),
  },
}

/**
 * Every path an apply_patch document writes: added, updated and deleted files, and
 * both ends of a move.
 *
 * White space before a file header is tolerated everywhere except inside an update,
 * where a leading space means "context line": a patch to a file that itself quotes a
 * patch header must not lease the file it quotes.
 */
export function patchPaths(patch: string, dialect: PatchDialect = 'codex'): string[] {
  const read = PATCH_DIALECTS[dialect]
  const paths: string[] = []
  let inUpdate = false
  for (const raw of patch.split('\n')) {
    // The long lines of a patch are content, and no header starts like content.
    if (!raw.includes('***')) continue
    const line = inUpdate ? read.trimEnd(raw) : read.trim(raw)
    const header = read.header.exec(line)
    const found = header?.[2] ?? (inUpdate ? read.move.exec(line)?.[1] : undefined)
    const file = found === undefined ? '' : read.path(found)
    if (file === '') continue
    paths.push(file)
    if (header !== null) inUpdate = header[1] === 'Update'
  }
  return paths
}

type PathReader = (args: { cwd: string; file: string; toolName: string; input: Record<string, unknown> }) => string

/**
 * OpenCode 2 expands a leading ~, and `local:` names the machine it runs on
 * (packages/core/src/file-access.ts, environment/path.ts).
 */
const openCodePath: PathReader = ({ cwd, file }) => {
  const local = file.replace(/^local:(?=[/~])/, '')
  const home = local === '~' || local.startsWith('~/')
  return home ? path.join(os.homedir(), local.slice(1)) : path.resolve(cwd, local)
}

/**
 * Gemini CLI repairs the path a model gives it, so these are its rules, not ours: NULs
 * go, a leading @ goes unless a file or directory has that name, %xx is decoded, and
 * `replace` turns a path that is not there into the one file whose path ends that way.
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/paths.ts (resolveDefensiveToolPath, resolveToRealPath)
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/pathCorrector.ts
 */
const geminiPath: PathReader = ({ cwd, file, toolName, input }) => {
  let name = file.replaceAll('\0', '')
  if (/^@./s.test(name) && !existsSync(path.resolve(cwd, name))) {
    const bare = name.slice(1).replace(/^[\\/]+/, '')
    const first = bare.split(/[\\/]/)[0] as string
    if (bare !== '' && (/^@[\\/]/.test(name) || !existsSync(path.resolve(cwd, `@${first}`)))) name = bare
  }
  let direct = path.resolve(cwd, name)
  try {
    direct = path.resolve(decodeURIComponent(direct))
  } catch {
    // Not valid encoding: Gemini keeps it as written.
  }
  if (toolName !== 'replace' || input.old_string === '' || existsSync(direct)) return direct
  const wanted = name.replaceAll('\\', '/')
  const base = path.basename(name)
  const pattern = `:(glob)**/${base.replace(/[*?[\]\\]/g, '\\$&')}`
  const listed = git(cwd, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', pattern)
  const found = listed.ok ? [...new Set(listed.out.split('\0'))].map((f) => path.join(cwd, f)) : []
  const matches = found.filter((f) => path.basename(f) === base && f.replaceAll('\\', '/').endsWith(wanted))
  return matches.length === 1 ? (matches[0] as string) : direct
}

const PATH_READERS: Record<string, PathReader> = { gemini: geminiPath, opencode: openCodePath }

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
  const input = args.toolInput ?? {}
  const named = tool.paths(input)
  if (named === null) return { toolName: tool.toolName, paths: [], unread: args.toolName }
  const read = PATH_READERS[args.agent] ?? (({ cwd, file }) => path.resolve(cwd, file))
  const paths = named.map((file) => read({ cwd: args.cwd, file, toolName: args.toolName as string, input }))
  return { toolName: tool.toolName, paths: [...new Set(paths)] }
}
