// `switchboard-hub report` — the coordination digest, computed from the same event log
// the hub runs on (hub.db, else wal.jsonl): sessions, merges landed, gate outcomes,
// reap outcomes, denials, overlaps/adjudications, contracts. The repo-root
// scripts/report.mjs is a thin wrapper over this, the same way scripts/demo.mjs
// wraps the demo subcommand.
//
// The WAL is the instrument — every merge, overlap, denial, verdict, rescue and gate
// outcome is a mutation in it — so the report is a reading, not an estimate. Numbers a
// team can check against their own git history. The one honesty rule: a window the log
// does not cover is stated as uncovered, never printed as zeros that read as facts.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { repoKeyFrom } from './config.ts'
import { resolveOperatorDataDir } from './operators.ts'
import type { WalEntry } from './types.ts'

/** What the operator's path resolved to: the concrete log file and how to read it. */
export type WalSource = { file: string; format: 'sqlite' | 'jsonl' }

/**
 * Resolve what the operator pointed at — a data dir, a hub.db, or a wal.jsonl — to a
 * concrete file. A directory prefers the database: when both exist, the jsonl next to a
 * hub.db is either already-imported leftovers or stale. Returns null when the source
 * holds no event log at all. (Ported from hub/scripts/lib/readwal.mjs, which stays for
 * the older scripts.)
 */
export function resolveWalSource(source: string): WalSource | null {
  const resolved = path.resolve(source)
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    return null
  }
  if (!stat.isDirectory()) {
    return { file: resolved, format: resolved.endsWith('.db') ? 'sqlite' : 'jsonl' }
  }
  const candidates: Array<[string, WalSource['format']]> = [
    ['hub.db', 'sqlite'],
    ['wal.jsonl', 'jsonl'],
    ['wal.jsonl.imported', 'jsonl'], // an interrupted import: rows may be partial, the file is complete
  ]
  for (const [name, format] of candidates) {
    const candidate = path.join(resolved, name)
    if (fs.existsSync(candidate)) return { file: candidate, format }
  }
  return null
}

/**
 * Yield every event entry {rev, at, kind, payload} in rev/file order.
 *
 * The SQLite branch opens a SECOND read-only handle — safe next to a running hub
 * precisely because storage.ts sets WAL journal mode. It filters by tenant: one db
 * holds one tenant today, but the schema keys rows by (tenant_id, rev), and a report
 * that silently summed two tenants would state numbers no repo produced. With no
 * tenantId given, a single-tenant db reads as itself and a multi-tenant one refuses,
 * naming the fix (--repo).
 */
export async function* walEntries(src: WalSource, tenantId?: string): AsyncGenerator<WalEntry, void, undefined> {
  if (src.format === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(src.file, { readOnly: true })
    try {
      const tenants = db
        .prepare('SELECT DISTINCT tenant_id AS t FROM events')
        .all()
        .map((row) => String((row as { t: unknown }).t))
      let tenant = tenantId
      if (tenant !== undefined && !tenants.includes(tenant)) {
        // A mistyped --repo would otherwise yield zero rows and an all-zero report that
        // reads as a quiet week. Refuse with the tenants this db actually holds.
        throw new Error(
          `${src.file} holds no events for ${tenant}; it has ${tenants.length === 0 ? 'no tenants at all' : `: ${tenants.join(', ')}`}`,
        )
      }
      if (tenant === undefined) {
        if (tenants.length > 1) {
          throw new Error(
            `${src.file} holds events for ${tenants.length} repos (${tenants.join(', ')}); --repo <url> names which one to report on`,
          )
        }
        tenant = tenants[0]
      }
      if (tenant === undefined) return // an empty events table: nothing to yield
      const rows = db.prepare('SELECT rev, at, kind, payload FROM events WHERE tenant_id = ? ORDER BY rev').all(tenant)
      for (const row of rows) {
        const r = row as { rev: number; at: number; kind: string; payload: string }
        let payload: unknown
        try {
          payload = JSON.parse(r.payload)
        } catch {
          continue
        }
        yield { rev: r.rev, at: r.at, kind: r.kind, payload }
      }
    } finally {
      db.close()
    }
    return
  }
  const rl = readline.createInterface({ input: fs.createReadStream(src.file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      yield JSON.parse(line) as WalEntry
    } catch {
      // a torn final line after a crash is expected; skip
    }
  }
}

/**
 * A --since value: 24h/7d relative to `now`, or anything Date.parse accepts.
 * Returns the window start in epoch ms, or null for a value that names no time.
 */
export function parseSince(raw: string, now: number): number | null {
  const hours = /^(\d+)h$/.exec(raw)
  if (hours?.[1]) return now - Number(hours[1]) * 3_600_000
  const days = /^(\d+)d$/.exec(raw)
  if (days?.[1]) return now - Number(days[1]) * 86_400_000
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

export type CoordinationReport = {
  period: {
    since: string
    until: string
    /**
     * Present when the log's first event is AFTER the window start: the stretch
     * before it is unobserved, not quiet — the report must not let zeros over that
     * stretch read as facts.
     */
    logBegins?: string
    /** True when the window's source held no events at all — nothing below is observed. */
    logEmpty?: boolean
  }
  sessions: { total: number; people: string[] }
  landed: { merges: number; files: number; ungated: number; rescuedByReaper: number }
  gate: { holds: number }
  coordination: {
    overlapsObserved: number
    denials: number
    verdicts: { co_located: number; incompatible: number }
    mergeConflictsSurfaced: number
    contractsProposed: number
    contractsAutoAgreed: number
    operatorPromptsQueued: number
    conductorDispatches: number
  }
}

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** Read the record and compute the digest for [sinceMs, now]. */
export async function collectReport(args: {
  source: WalSource
  sinceMs: number
  now: number
  tenantId?: string
}): Promise<CoordinationReport> {
  const { source, sinceMs, now, tenantId } = args

  const sessions = new Map<string, { humanName: string }>()
  const merges: Array<{ files: string[]; buildResult?: string }> = []
  const denials = new Map<string, { adjudicationVerdict?: string }>()
  const verdicts: string[] = []
  let firstEventAt: number | null = null
  let overlapsObserved = 0
  let conflictsSurfaced = 0
  let gateHolds = 0
  let reaps = 0
  let promptsQueued = 0
  let conductorDispatches = 0
  const denialVerdictActs = new Set<string>()
  let contractsAutoAgreed = 0
  let contractsProposed = 0

  for await (const e of walEntries(source, tenantId)) {
    if (typeof e.at !== 'number') continue
    if (firstEventAt === null) firstEventAt = e.at
    if (e.at < sinceMs) continue
    const p = rec(e.payload)
    switch (e.kind) {
      case 'session.register': {
        const session = rec(p.session)
        const id = str(session.id)
        if (id) sessions.set(id, { humanName: str(session.humanName) ?? '?' })
        break
      }
      case 'sync.record': {
        const ev = rec(p.event)
        if (ev.kind === 'merge') {
          const files = Array.isArray(ev.files) ? ev.files.filter((f): f is string => typeof f === 'string') : []
          merges.push({ files, buildResult: str(ev.buildResult) })
        }
        break
      }
      case 'denial.record': {
        const id = str(rec(p.record).id)
        if (id) denials.set(id, {})
        break
      }
      case 'denial.verdict':
      case 'denial.adjudicated': {
        const record = denials.get(str(p.denialId) ?? str(p.id) ?? '')
        const verdict = str(p.verdict)
        if (record && verdict) {
          record.adjudicationVerdict = verdict
          // One adjudication act writes this AND (when the holder still holds the
          // path) a lease.overlapVerdict, both stamped with the same `at` — the key
          // the overlap arm uses to skip its half of the pair.
          denialVerdictActs.add(`${e.at}:${verdict}`)
        }
        break
      }
      case 'lease.overlap':
        overlapsObserved += 1
        break
      case 'lease.overlapVerdict': {
        const verdict = str(p.verdict)
        // Skipped when a denial.verdict in this same act (same at, same verdict)
        // already counted the judgment; a same-millisecond different judgment would
        // under-count by one, which beats double-counting every denied-and-held pair.
        if (verdict && !denialVerdictActs.has(`${e.at}:${verdict}`)) verdicts.push(verdict)
        break
      }
      case 'path.heat':
        conflictsSurfaced += 1
        break
      case 'prompt.queue':
        // Operator prompts only — 'session.prompt' is the agent's own recorded intent, and
        // counting it here once misreported an agent's prompts as board steering. The
        // conductor's dispatches ride this same event kind and are counted from their
        // own 'conductor.dispatch' record instead: a machine is not board steering.
        if (str(rec(p.prompt).operator) !== 'conductor') promptsQueued += 1
        break
      case 'conductor.dispatch':
        conductorDispatches += 1
        break
      case 'activity.add': {
        const entry = rec(p.entry)
        const text = str(entry.text) ?? ''
        // Tagged entries (this round on) count by tag; the sentence regex stays for
        // WALs written before the tag existed and never fires twice on one entry.
        if (
          entry.tag === 'reap.landed' ||
          (entry.tag === undefined && /scope never released, so the hub ran the sync/.test(text))
        )
          reaps += 1
        if (/held by the build gate|failed the build gate/.test(text)) gateHolds += 1
        if (/auto-agreed/.test(text)) contractsAutoAgreed += 1
        break
      }
      case 'build.status':
        // The structured gate-hold signal (source rides the payload; a session's local
        // `npm test` exit code also writes build.status and is not a gate hold).
        if (p.status === 'failing' && p.source === 'gate') gateHolds += 1
        break
      case 'notice.queue':
      case 'notice.replace': {
        // A revised proposal dedups into 'notice.replace' (notices.ts) — still a proposal.
        if (rec(p.notice).kind === 'contract_proposed') contractsProposed += 1
        break
      }
      default:
        break
    }
  }

  // Adjudication verdicts can live on denial records (denied path) or overlap entries
  // (advisory path); count both without double-counting a record.
  const verdictCounts: Record<string, number> = { co_located: 0, incompatible: 0 }
  for (const d of denials.values()) {
    if (d.adjudicationVerdict) verdictCounts[d.adjudicationVerdict] = (verdictCounts[d.adjudicationVerdict] ?? 0) + 1
  }
  for (const v of verdicts) verdictCounts[v] = (verdictCounts[v] ?? 0) + 1

  return {
    period: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(now).toISOString(),
      ...(firstEventAt !== null && firstEventAt > sinceMs ? { logBegins: new Date(firstEventAt).toISOString() } : {}),
      ...(firstEventAt === null ? { logEmpty: true } : {}),
    },
    sessions: {
      total: sessions.size,
      people: [...new Set([...sessions.values()].map((s) => s.humanName))],
    },
    landed: {
      merges: merges.length,
      files: [...new Set(merges.flatMap((m) => m.files))].length,
      ungated: merges.filter((m) => m.buildResult === 'ungated').length,
      rescuedByReaper: reaps,
    },
    gate: { holds: gateHolds },
    coordination: {
      overlapsObserved,
      denials: denials.size,
      verdicts: { co_located: verdictCounts.co_located ?? 0, incompatible: verdictCounts.incompatible ?? 0 },
      mergeConflictsSurfaced: conflictsSurfaced,
      contractsProposed,
      contractsAutoAgreed,
      operatorPromptsQueued: promptsQueued,
      conductorDispatches,
    },
  }
}

/** The readable form — one string so tests can read what an operator would. */
export function renderReport(report: CoordinationReport): string {
  const out: string[] = []
  const line = '─'.repeat(64)
  const day = (iso: string): string => iso.slice(0, 10)
  out.push('')
  out.push(line)
  out.push(`  SWITCHBOARD COORDINATION REPORT   ${day(report.period.since)} → ${day(report.period.until)}`)
  out.push(line)
  out.push('')
  if (report.period.logBegins) {
    out.push(`  The event log begins ${report.period.logBegins} — the window before that is unobserved, not quiet.`)
    out.push('')
  }
  if (report.period.logEmpty) {
    out.push('  The event log holds no events at all — every count below is unobserved, not quiet.')
    out.push('')
  }
  out.push(
    `  ${report.sessions.total} agent session${report.sessions.total === 1 ? '' : 's'} across ${report.sessions.people.length} ${report.sessions.people.length === 1 ? 'person' : 'people'}: ${report.sessions.people.join(', ') || '(none)'}`,
  )
  out.push('')
  out.push(`  LANDED`)
  out.push(
    `    ${report.landed.merges} gated merge${report.landed.merges === 1 ? '' : 's'} to the live branch, touching ${report.landed.files} file${report.landed.files === 1 ? '' : 's'}`,
  )
  if (report.landed.ungated > 0) {
    out.push(`    ${report.landed.ungated} of them ungated — this hub ran no build/test command for them`)
  }
  out.push(
    `    ${report.landed.rescuedByReaper} abandoned session${report.landed.rescuedByReaper === 1 ? "'s work" : "s' work"} rescued and landed by the hub unattended`,
  )
  out.push(
    `    ${report.gate.holds} merge${report.gate.holds === 1 ? '' : 's'} held by the build gate before reaching the live branch`,
  )
  out.push('')
  out.push(`  COORDINATION`)
  const c = report.coordination
  out.push(
    `    ${c.overlapsObserved} overlap${c.overlapsObserved === 1 ? '' : 's'} observed (two sessions in one file) — allowed and tracked`,
  )
  out.push(`    ${c.denials} edit${c.denials === 1 ? '' : 's'} denied`)
  if (c.verdicts.co_located + c.verdicts.incompatible > 0) {
    out.push(
      `    adjudication: ${c.verdicts.incompatible} genuinely incompatible, ${c.verdicts.co_located} merely co-located`,
    )
  }
  out.push(
    `    ${c.mergeConflictsSurfaced} merge conflict${c.mergeConflictsSurfaced === 1 ? '' : 's'} surfaced factually at release time`,
  )
  if (c.contractsProposed + c.contractsAutoAgreed > 0) {
    out.push(
      `    contracts: ${c.contractsProposed} proposed for negotiation, ${c.contractsAutoAgreed} auto-agreed as additive`,
    )
  }
  if (c.operatorPromptsQueued > 0) {
    out.push(
      `    ${c.operatorPromptsQueued} operator prompt${c.operatorPromptsQueued === 1 ? '' : 's'} queued for running sessions from the board`,
    )
  }
  if (c.conductorDispatches > 0) {
    out.push(
      `    ${c.conductorDispatches} task${c.conductorDispatches === 1 ? '' : 's'} dispatched to idle sessions by the conductor`,
    )
  }
  out.push('')
  out.push(line)
  out.push('')
  return out.join('\n')
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  if (i === -1 || i + 1 >= argv.length) return undefined
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : undefined
}

export async function reportCommand(argv: string[]): Promise<number> {
  const resolved = resolveOperatorDataDir(argv)
  if (!resolved.ok) {
    console.error(`[hub] ${resolved.error}`)
    return 1
  }
  const source = resolveWalSource(resolved.dir)
  if (source === null) {
    console.error(`[hub] no event log (hub.db or wal.jsonl) under ${path.resolve(resolved.dir)}`)
    return 1
  }
  const now = Date.now()
  const sinceArg = flagValue(argv, '--since') ?? '24h'
  const sinceMs = parseSince(sinceArg, now)
  if (sinceMs === null) {
    console.error(`[hub] --since must be 24h, 7d, or an ISO date (got ${sinceArg})`)
    return 1
  }
  // The tenant filter only needs naming when --repo names it; a single-tenant db
  // (every db a hub writes today) resolves itself inside walEntries.
  const remote = flagValue(argv, '--repo') ?? process.env.SWITCHBOARD_REPO
  let report: CoordinationReport
  try {
    report = await collectReport({ source, sinceMs, now, ...(remote ? { tenantId: repoKeyFrom(remote) } : {}) })
  } catch (err) {
    console.error(`[hub] ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  console.log(renderReport(report))
  return 0
}
