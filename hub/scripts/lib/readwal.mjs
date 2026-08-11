// One reader for the hub's event log, either storage format (SAAS_UPGRADE §1):
// the SQLite hub.db a current hub writes, or the JSONL wal.jsonl of a pre-SQLite
// data dir / an old-runtime fallback hub. Every report script goes through this
// so "the WAL is the audit log" stays true across the format change.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

/**
 * Resolve what the operator pointed at — a data dir, a hub.db, or a wal.jsonl —
 * to a concrete file. A directory prefers the database: when both exist, the
 * jsonl next to a hub.db is either already-imported leftovers or stale.
 * Returns null when the source holds no event log at all.
 */
export function resolveWalSource(source) {
  const resolved = path.resolve(source)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    return null
  }
  if (!stat.isDirectory()) {
    return { file: resolved, format: resolved.endsWith('.db') ? 'sqlite' : 'jsonl' }
  }
  for (const [name, format] of [
    ['hub.db', 'sqlite'],
    ['wal.jsonl', 'jsonl'],
    ['wal.jsonl.imported', 'jsonl'], // an interrupted import: rows may be partial, the file is complete
  ]) {
    const candidate = path.join(resolved, name)
    if (fs.existsSync(candidate)) return { file: candidate, format }
  }
  return null
}

/** Yield every event entry `{rev, at, kind, payload}` in rev/file order. */
export async function* walEntries({ file, format }) {
  if (format === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db.prepare('SELECT rev, at, kind, payload FROM events ORDER BY rev').all()
      for (const row of rows) {
        let payload
        try {
          payload = JSON.parse(row.payload)
        } catch {
          continue
        }
        yield { rev: row.rev, at: row.at, kind: row.kind, payload }
      }
    } finally {
      db.close()
    }
    return
  }
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      yield JSON.parse(line)
    } catch {
      // a torn final line after a crash is expected; skip
    }
  }
}
