// Offline false-denial report (spec Part VIII open problem 3 — "Instrumenting that rate
// is the first post-v2 measurement, because it decides whether granularity is the next
// priority"). Reads a hub WAL and replays the two denial mutations:
//
//   denial.record  {record: {id, at, deniedSessionId, holderSessionId, path, ...}}
//   denial.verdict {id, verdict: 'incompatible' | 'co_located', at}
//
// A 'co_located' verdict is the slow-path adjudicator saying the two workstreams were
// merely in the same file — the denial refused work that would have been safe. That
// count over the adjudicated count is the false-denial rate.
//
// Usage:
//   node scripts/denial-report.mjs [path/to/hub.db | wal.jsonl | data dir] [--top 10] [--json]
// With no path, the newest event log under ~/.switchboard-hub/ is used — hub.db
// (the SQLite store, SAAS_UPGRADE §1) or a pre-SQLite wal.jsonl, via readwal.mjs.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveWalSource, walEntries } from './lib/readwal.mjs'

function parseArgs(argv) {
  const args = { wal: null, top: 10, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') args.json = true
    else if (arg === '--top') {
      const value = Number(argv[i + 1])
      if (Number.isFinite(value) && value > 0) args.top = Math.floor(value)
      i += 1
    } else if (!arg.startsWith('--') && args.wal === null) args.wal = arg
  }
  return args
}

function defaultWalSource() {
  const root = path.join(os.homedir(), '.switchboard-hub')
  let newest = null
  let newestAt = -1
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // Either storage format counts (readwal.mjs); the newest data dir wins.
    for (const name of ['hub.db', 'wal.jsonl']) {
      const candidate = path.join(root, entry.name, name)
      let stat
      try {
        stat = fs.statSync(candidate)
      } catch {
        continue
      }
      if (stat.mtimeMs > newestAt) {
        newestAt = stat.mtimeMs
        newest = path.join(root, entry.name)
      }
    }
  }
  return newest === null ? null : resolveWalSource(newest)
}

async function readDenials(source) {
  const byId = new Map()
  let lines = 0
  for await (const entry of walEntries(source)) {
    lines += 1
    if (entry.kind === 'denial.record') {
      const record = entry.payload?.record
      if (record?.id) byId.set(record.id, { ...record })
    } else if (entry.kind === 'denial.verdict') {
      const existing = byId.get(entry.payload?.id)
      if (existing) {
        existing.adjudicationVerdict = entry.payload.verdict
        existing.adjudicatedAt = entry.payload.at
      }
    }
  }
  return { records: [...byId.values()], lines }
}

function summarize(records, top) {
  const byPath = new Map()
  const byPair = new Map()
  let coLocated = 0
  let incompatible = 0
  for (const record of records) {
    byPath.set(record.path, (byPath.get(record.path) ?? 0) + 1)
    const pair = `${record.deniedIntent || '(no intent)'} ⟂ ${record.holderIntent || '(no intent)'}`
    byPair.set(pair, (byPair.get(pair) ?? 0) + 1)
    if (record.adjudicationVerdict === 'co_located') coLocated += 1
    if (record.adjudicationVerdict === 'incompatible') incompatible += 1
  }
  const adjudicated = coLocated + incompatible
  const rank = (map) =>
    [...map.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, top)
  return {
    total: records.length,
    adjudicated,
    unadjudicated: records.length - adjudicated,
    coLocated,
    incompatible,
    falseDenialRate: adjudicated === 0 ? null : coLocated / adjudicated,
    adjudicationCoverage: records.length === 0 ? null : adjudicated / records.length,
    topPaths: rank(byPath),
    topIntentPairs: rank(byPair),
    firstAt: records.length ? Math.min(...records.map((r) => r.at)) : null,
    lastAt: records.length ? Math.max(...records.map((r) => r.at)) : null,
  }
}

function pct(value) {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`
}

function stamp(at) {
  return at === null ? 'n/a' : new Date(at).toISOString()
}

const args = parseArgs(process.argv.slice(2))
const source = args.wal ? resolveWalSource(args.wal) : defaultWalSource()

if (source === null) {
  console.error(
    `No event log found${args.wal ? ` at ${args.wal}` : ' under ~/.switchboard-hub'}. Usage: node scripts/denial-report.mjs [path/to/hub.db | wal.jsonl | data dir] [--top 10] [--json]`,
  )
  process.exit(1)
}

const { records, lines } = await readDenials(source)
const summary = summarize(records, args.top)

if (args.json) {
  console.log(JSON.stringify({ wal: source.file, walLines: lines, ...summary }, null, 2))
} else {
  const out = []
  out.push(`Switchboard false-denial report`)
  out.push(`WAL: ${source.file} (${lines} entries)`)
  out.push(`Window: ${stamp(summary.firstAt)} → ${stamp(summary.lastAt)}`)
  out.push('')
  out.push(`Tier-1 denials:          ${summary.total}`)
  out.push(`Adjudicated:             ${summary.adjudicated} (coverage ${pct(summary.adjudicationCoverage)})`)
  out.push(`  co_located:            ${summary.coLocated}   <- probably false denials`)
  out.push(`  incompatible:          ${summary.incompatible}`)
  out.push(`  not judged:            ${summary.unadjudicated}`)
  out.push(`False-denial rate:       ${pct(summary.falseDenialRate)} of adjudicated denials`)
  out.push('')
  out.push(`Top contended paths:`)
  if (summary.topPaths.length === 0) out.push('  (none)')
  for (const { key, count } of summary.topPaths) out.push(`  ${String(count).padStart(5)}  ${key}`)
  out.push('')
  out.push(`Top colliding intent pairs:`)
  if (summary.topIntentPairs.length === 0) out.push('  (none)')
  for (const { key, count } of summary.topIntentPairs) out.push(`  ${String(count).padStart(5)}  ${key}`)
  console.log(out.join('\n'))
}
