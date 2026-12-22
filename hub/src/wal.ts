// JSONL write-ahead log. Every non-volatile mutation is one line: {rev, at, kind, payload}.
// Replay rebuilds HubState after a restart; the log is also the product's long-term
// record of how the team's humans and agents divided work (spec Part VII).
//
// Since the SQLite swap (storage.ts, SAAS_UPGRADE §1) this format is the FALLBACK,
// not the production log: a hub on Node >=22.13 writes hub.db and imports an
// existing wal.jsonl on first boot. This module stays for three real reasons — the
// runtime-too-old fallback, the import path, and the test suites that pin Store
// replay semantics against a plain-text log a human can read in an editor.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import type { WalEntry } from './types.ts'
import { ensurePrivateDir, ensurePrivateFile } from './private-files.ts'

/** What Store needs from a log: one append per non-volatile mutation. Wal (here)
 *  and the SQLite storage (storage.ts) both satisfy it. */
export type EventSink = { append(entry: WalEntry): void }

export class Wal {
  private fd: number

  constructor(readonly filePath: string) {
    ensurePrivateDir(path.dirname(filePath))
    ensurePrivateFile(filePath)
    this.fd = fs.openSync(filePath, 'a')
  }

  append(entry: WalEntry): void {
    fs.writeSync(this.fd, JSON.stringify(entry) + '\n')
  }

  close(): void {
    fs.closeSync(this.fd)
  }
}

/** Stream the WAL and hand each parsable entry to `apply` in file order. */
export async function replayWal(filePath: string, apply: (entry: WalEntry) => void): Promise<number> {
  if (!fs.existsSync(filePath)) return 0
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, 'utf8'),
    crlfDelay: Infinity,
  })
  let applied = 0
  for await (const line of rl) {
    if (!line.trim()) continue
    let entry: WalEntry
    try {
      entry = JSON.parse(line) as WalEntry
    } catch {
      continue // torn final line after a crash is expected; skip
    }
    apply(entry)
    applied += 1
  }
  return applied
}
