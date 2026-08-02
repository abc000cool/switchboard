#!/usr/bin/env node
// The coordination report: what this hub actually did over a period, stated from its own
// durable record. The WAL is the instrument — every merge, overlap, denial, verdict,
// rescue and gate outcome is a mutation in it — so the report is a reading, not an
// estimate. Numbers a team can check against their own git history.
//
//   node scripts/report.mjs --data-dir <hub data dir> [--since <ISO date | Nd>] [--json]
//
// Written for two audiences at once: an operator deciding whether the coordination plane
// is earning its keep, and the report *is* the honest version of that answer — including
// when the answer is that it refused work it should not have.

import fs from 'node:fs'
import path from 'node:path'

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt
}
const dataDir = arg('data-dir', null)
if (!dataDir) {
  console.error('usage: node scripts/report.mjs --data-dir <hub data dir> [--since 7d] [--json]')
  process.exit(1)
}
const walPath = path.join(path.resolve(dataDir), 'wal.jsonl')
if (!fs.existsSync(walPath)) {
  console.error(`no WAL at ${walPath}`)
  process.exit(1)
}

const sinceArg = arg('since', '7d')
const sinceMs = /^(\d+)d$/.test(sinceArg)
  ? Date.now() - Number(/^(\d+)d$/.exec(sinceArg)[1]) * 86_400_000
  : Date.parse(sinceArg)
if (!Number.isFinite(sinceMs)) {
  console.error(`--since must be an ISO date or Nd (got ${sinceArg})`)
  process.exit(1)
}

// ---------------------------------------------------------------- read the record
const entries = []
for (const line of fs.readFileSync(walPath, 'utf8').split('\n')) {
  if (!line.trim()) continue
  try {
    const e = JSON.parse(line)
    if (typeof e.at === 'number' && e.at >= sinceMs) entries.push(e)
  } catch {
    // a torn tail line is a crash artifact, not data
  }
}

const sessions = new Map() // id -> { humanName, registeredAt, endedAt? }
const merges = []
const reaps = []
const denials = new Map() // denial id -> record
const overlaps = [] // { leaseId, sessionId, at }
const verdicts = [] // { verdict, at }
const conflicts = [] // path.heat writes
const gateHolds = []
let promptsQueued = 0
let contractsAutoAgreed = 0
let contractsProposed = 0

for (const e of entries) {
  const p = e.payload ?? {}
  switch (e.kind) {
    case 'session.register':
      sessions.set(p.session?.id, { humanName: p.session?.humanName ?? '?', registeredAt: e.at })
      break
    case 'sync.record': {
      const ev = p.event ?? {}
      if (ev.kind === 'merge') merges.push({ at: e.at, files: ev.files ?? [], sessionId: ev.sessionId, buildResult: ev.buildResult })
      break
    }
    case 'denial.record':
      if (p.record?.id) denials.set(p.record.id, { ...p.record, at: e.at })
      break
    case 'denial.verdict':
    case 'denial.adjudicated': {
      const rec = denials.get(p.denialId ?? p.id)
      if (rec) rec.adjudicationVerdict = p.verdict
      break
    }
    case 'lease.overlap':
      overlaps.push({ at: e.at, leaseId: p.leaseId, sessionId: p.overlap?.sessionId ?? p.sessionId })
      break
    case 'lease.overlapVerdict':
      verdicts.push({ at: e.at, verdict: p.verdict })
      break
    case 'path.heat':
      conflicts.push({ at: e.at, path: p.path })
      break
    case 'prompt.queue':
      // Operator prompts only — 'session.prompt' is the agent's own recorded intent, and
      // counting it here once misreported an agent's prompts as board steering.
      promptsQueued += 1
      break
    case 'activity.add': {
      const text = p.entry?.text ?? ''
      if (/scope never released, so the hub ran the sync/.test(text)) reaps.push({ at: e.at, text })
      if (/held by the build gate|failed the build gate/.test(text)) gateHolds.push({ at: e.at, text })
      if (/auto-agreed/.test(text)) contractsAutoAgreed += 1
      break
    }
    case 'notice.queue': {
      const kind = p.notice?.kind
      if (kind === 'contract_proposed') contractsProposed += 1
      break
    }
    case 'session.status':
      if (p.status === 'gone' && sessions.has(p.sessionId)) sessions.get(p.sessionId).endedAt = e.at
      break
    default:
      break
  }
}

// Adjudication verdicts can live on denial records (denied path) or overlap entries
// (advisory path); count both without double-counting a record.
const deniedRecords = [...denials.values()]
const verdictCounts = { co_located: 0, incompatible: 0 }
for (const d of deniedRecords) if (d.adjudicationVerdict) verdictCounts[d.adjudicationVerdict] = (verdictCounts[d.adjudicationVerdict] ?? 0) + 1
for (const v of verdicts) verdictCounts[v.verdict] = (verdictCounts[v.verdict] ?? 0) + 1

const report = {
  period: { since: new Date(sinceMs).toISOString(), until: new Date().toISOString() },
  sessions: {
    total: sessions.size,
    people: [...new Set([...sessions.values()].map((s) => s.humanName))],
  },
  landed: {
    merges: merges.length,
    files: [...new Set(merges.flatMap((m) => m.files))].length,
    ungated: merges.filter((m) => m.buildResult === 'ungated').length,
    rescuedByReaper: reaps.length,
  },
  gate: { holds: gateHolds.length },
  coordination: {
    overlapsObserved: overlaps.length,
    denials: deniedRecords.length,
    verdicts: verdictCounts,
    mergeConflictsSurfaced: conflicts.length,
    contractsProposed,
    contractsAutoAgreed,
    operatorPromptsDelivered: promptsQueued,
  },
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

// ---------------------------------------------------------------- the readable form
const line = '─'.repeat(64)
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
console.log(`\n${line}\n  SWITCHBOARD COORDINATION REPORT   ${day(sinceMs)} → ${day(Date.now())}\n${line}\n`)
console.log(`  ${report.sessions.total} agent session${report.sessions.total === 1 ? '' : 's'} across ${report.sessions.people.length} ${report.sessions.people.length === 1 ? 'person' : 'people'}: ${report.sessions.people.join(', ') || '(none)'}\n`)

console.log(`  LANDED`)
console.log(`    ${report.landed.merges} gated merge${report.landed.merges === 1 ? '' : 's'} to the live branch, touching ${report.landed.files} file${report.landed.files === 1 ? '' : 's'}`)
if (report.landed.ungated > 0) console.log(`    ${report.landed.ungated} of them ungated — this hub ran no build/test command for them`)
console.log(`    ${report.landed.rescuedByReaper} abandoned session${report.landed.rescuedByReaper === 1 ? "'s work" : "s' work"} rescued and landed by the hub unattended`)
console.log(`    ${report.gate.holds} merge${report.gate.holds === 1 ? '' : 's'} held by the build gate before reaching the live branch\n`)

console.log(`  COORDINATION`)
console.log(`    ${report.coordination.overlapsObserved} overlap${report.coordination.overlapsObserved === 1 ? '' : 's'} observed (two sessions in one file) — allowed and tracked`)
console.log(`    ${report.coordination.denials} edit${report.coordination.denials === 1 ? '' : 's'} denied`)
const vc = report.coordination.verdicts
if (vc.co_located + vc.incompatible > 0) {
  console.log(`    adjudication: ${vc.incompatible} genuinely incompatible, ${vc.co_located} merely co-located`)
}
console.log(`    ${report.coordination.mergeConflictsSurfaced} merge conflict${report.coordination.mergeConflictsSurfaced === 1 ? '' : 's'} surfaced factually at release time`)
if (report.coordination.contractsProposed + report.coordination.contractsAutoAgreed > 0) {
  console.log(`    contracts: ${report.coordination.contractsProposed} proposed for negotiation, ${report.coordination.contractsAutoAgreed} auto-agreed as additive`)
}
if (report.coordination.operatorPromptsDelivered > 0) {
  console.log(`    ${report.coordination.operatorPromptsDelivered} operator prompt${report.coordination.operatorPromptsDelivered === 1 ? '' : 's'} steered into running sessions from the board`)
}
console.log(`\n${line}\n`)
