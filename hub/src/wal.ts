// JSONL write-ahead log. Every non-volatile mutation is one line: {rev, at, kind, payload}.
// Replay rebuilds HubState after a restart; the file is also the product's long-term
// record of how the team's humans and agents divided work (spec Part VII).

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import type { WalEntry } from './types.ts'

export class Wal {
  private fd: number

  constructor(readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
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
