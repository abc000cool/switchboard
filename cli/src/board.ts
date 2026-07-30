// `switchboard status --sessions`: reading hub state from the shell.
//
// The hub exposes board state on exactly one surface — the SSE stream at
// /v1/board/stream, gated by the capability key (hub/src/http/board.ts). There
// is no key-free listing endpoint and this CLI does not add one, so this module
// resolves the key the operator already has (flag, env, or the hub's own
// board.key file when this machine IS the hub machine) and reads one snapshot
// frame off the stream.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { PROTOCOL_VERSION } from './wire.ts'

/** Subset of hub/src/types.ts HubState the table renders; everything is optional on the wire. */
export type BoardSessionLite = {
  id?: string
  humanName?: string
  machine?: string
  status?: string
  currentTaskId?: string | null
  sync?: { behindLive?: number; lastPullOk?: boolean }
}
export type BoardLeaseLite = { sessionId?: string; paths?: string[]; status?: string; expiresAt?: number }
export type BoardTaskLite = { id?: string; title?: string; status?: string }
export type BoardSnapshotLite = {
  sessions?: Record<string, BoardSessionLite>
  leases?: Record<string, BoardLeaseLite>
  tasks?: Record<string, BoardTaskLite>
}

export type BoardKeyResolution = { key: string; from: string }

export type SnapshotResult =
  | { ok: true; snapshot: BoardSnapshotLite }
  | { ok: false; reason: 'unreachable' | 'unauthorized' | 'no-snapshot'; detail?: string }

/**
 * Hub data dirs on THIS machine that could belong to this repo. The hub's own
 * repoKey is `<name>-<8 hex of the remote>` (hub/src/config.ts) while the CLI's
 * is the bare name (init.ts), so the match is by prefix. The single-candidate
 * fallback covers sanitiser drift between the two (the CLI keeps dots, the hub
 * does not) on a machine that hosts exactly one hub.
 */
export function hubDataDirCandidates(homeDir: string, repoKey: string): string[] {
  const base = path.join(homeDir, '.switchboard-hub')
  let names: string[] = []
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
  const withKey = names.filter((n) => existsSync(path.join(base, n, 'board.key')))
  const prefixed = withKey.filter((n) => n === repoKey || n.startsWith(`${repoKey}-`))
  const chosen = prefixed.length > 0 ? prefixed : withKey.length === 1 ? withKey : []
  return chosen.map((n) => path.join(base, n))
}

function readKeyFile(file: string): string | null {
  try {
    const key = readFileSync(file, 'utf8').trim()
    return key.length > 0 ? key : null
  } catch {
    return null
  }
}

/** Flag, then env, then the hub's board.key on this machine. */
export function resolveBoardKey(args: {
  explicit?: string
  repoKey: string
  env: NodeJS.ProcessEnv
  homeDir: string
}): BoardKeyResolution | null {
  if (args.explicit && args.explicit.trim().length > 0) return { key: args.explicit.trim(), from: '--key' }
  const fromEnv = args.env.SWITCHBOARD_BOARD_KEY?.trim()
  if (fromEnv) return { key: fromEnv, from: 'SWITCHBOARD_BOARD_KEY' }
  const dataDir = args.env.SWITCHBOARD_DATA_DIR?.trim()
  if (dataDir) {
    const file = path.join(dataDir, 'board.key')
    const key = readKeyFile(file)
    if (key !== null) return { key, from: file }
    return null
  }
  for (const dir of hubDataDirCandidates(args.homeDir, args.repoKey)) {
    const file = path.join(dir, 'board.key')
    const key = readKeyFile(file)
    if (key !== null) return { key, from: file }
  }
  return null
}

/**
 * The first COMPLETE `event: snapshot` frame in an SSE buffer, or null while the
 * frame is still arriving. Only blocks terminated by a blank line are parsed —
 * a half-received data line is not JSON.
 */
export function takeSnapshotFrame(buffer: string): { snapshot?: BoardSnapshotLite } | null {
  const lastBreak = buffer.lastIndexOf('\n\n')
  if (lastBreak < 0) return null
  for (const block of buffer.slice(0, lastBreak).split('\n\n')) {
    if (!block.startsWith('event: snapshot')) continue
    const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
    if (dataLine === undefined) continue
    try {
      return JSON.parse(dataLine.slice('data: '.length)) as { snapshot?: BoardSnapshotLite }
    } catch {
      return null
    }
  }
  return null
}

const MAX_FRAME_BYTES = 8 * 1024 * 1024

/** Opens the board stream, keeps the first snapshot frame, drops the connection. */
export async function fetchBoardSnapshot(hubUrl: string, key: string, timeoutMs = 6000): Promise<SnapshotResult> {
  const url = `${hubUrl.replace(/\/$/, '')}/v1/board/stream?k=${encodeURIComponent(key)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream', 'X-Switchboard-Version': String(PROTOCOL_VERSION) },
      signal: controller.signal,
    })
    if (res.status === 401) return { ok: false, reason: 'unauthorized' }
    if (!res.ok || res.body === null) return { ok: false, reason: 'no-snapshot', detail: `HTTP ${res.status}` }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      const frame = takeSnapshotFrame(buffer)
      if (frame !== null) return { ok: true, snapshot: frame.snapshot ?? {} }
      if (buffer.length > MAX_FRAME_BYTES) break
    }
    return { ok: false, reason: 'no-snapshot' }
  } catch {
    return { ok: false, reason: 'unreachable' }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 3) + '...'
}

const COLUMNS = ['human', 'machine', 'status', 'task', 'held paths', 'behind'] as const
const MAX_TASK = 30
const MAX_PATHS = 44

/**
 * Compact operator table. `now` is a parameter so lease expiry is evaluated
 * against one instant and the formatting is testable without a clock.
 */
export function formatSessionsTable(snapshot: BoardSnapshotLite, now: number): string[] {
  const sessions = Object.values(snapshot.sessions ?? {})
  const tasks = snapshot.tasks ?? {}
  const leases = Object.values(snapshot.leases ?? {})

  const rows: string[][] = sessions
    .map((s) => {
      const held = leases
        .filter((l) => l.sessionId === s.id && l.status === 'held' && (l.expiresAt ?? 0) > now)
        .flatMap((l) => l.paths ?? [])
      const task = s.currentTaskId ? tasks[s.currentTaskId] : undefined
      const behind = String(s.sync?.behindLive ?? 0)
      return [
        s.humanName ?? '-',
        s.machine ?? '-',
        s.status ?? '-',
        s.currentTaskId ? truncate(`${s.currentTaskId} ${task?.title ?? ''}`.trim(), MAX_TASK) : '-',
        held.length > 0 ? truncate(held.join(', '), MAX_PATHS) : '-',
        s.sync?.lastPullOk === false ? `${behind} degraded` : behind,
      ]
    })
    .sort((a, b) => (a[0] as string).localeCompare(b[0] as string) || (a[1] as string).localeCompare(b[1] as string))

  if (rows.length === 0) return ['no sessions registered with this hub']

  const widths = COLUMNS.map((c, i) => Math.max(c.length, ...rows.map((r) => (r[i] ?? '').length)))
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd()

  const openTasks = Object.values(tasks).filter((t) => t.status === 'open').length
  const heldLeases = leases.filter((l) => l.status === 'held' && (l.expiresAt ?? 0) > now).length
  return [
    line(COLUMNS),
    line(COLUMNS.map((_, i) => '-'.repeat(widths[i] ?? 0))),
    ...rows.map(line),
    '',
    `${rows.length} session${rows.length === 1 ? '' : 's'}, ${openTasks} open task${openTasks === 1 ? '' : 's'}, ${heldLeases} held lease${heldLeases === 1 ? '' : 's'}`,
  ]
}
