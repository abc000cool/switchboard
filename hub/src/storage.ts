// SQLite-backed event log + snapshots (docs/SAAS_UPGRADE.md §1) — the durable
// form of the WAL. The mutation design already treats every state change as a
// replayable `{rev, at, kind, payload}` entry (state.ts), so this is a storage
// swap, not a redesign: the JSONL WAL (wal.ts) stays as the fallback for
// runtimes without `node:sqlite` and as the import source for data dirs written
// before this module existed.
//
// What SQLite buys over an append-only JSONL file:
//  - atomic appends (a crash mid-write can tear a JSONL line; a transaction
//    either lands or doesn't),
//  - snapshots, so a cold start replays `latest snapshot + tail` instead of the
//    whole history,
//  - a queryable audit log (`denial-report.mjs` and `report.mjs` become SELECTs),
//  - Litestream-style replication when an operator wants offsite durability.
//
// Schema is the §1 shape verbatim — `tenant_id` rides every row even though a
// self-hosted hub has exactly one tenant (the repoKey), so §2 multi-tenancy is a
// data migration no-op:
//
//   events    (tenant_id, rev, at, kind, payload)  PK (tenant_id, rev)
//   snapshots (tenant_id, rev, at, state)          PK (tenant_id, rev)
//
// Events are NEVER pruned: the log is the product's long-term record of how the
// team divided work (spec Part VII) and the denial instrument reads it. A
// snapshot only accelerates the cold start; only the newest is kept.
//
// `node:sqlite` (unflagged since Node 22.13 / 23.4) is loaded dynamically so
// this module can be imported — and the hub can come up on the JSONL fallback —
// under an older runtime. The engines floor says >=22.13; openStorage returning
// null is what keeps an ignored floor a degraded start instead of a crashed one.

import fs from 'node:fs'
import path from 'node:path'
import { ensurePrivateDir, ensurePrivateFile, tightenFiles } from './private-files.ts'
import type { HubState, WalEntry } from './types.ts'
import { EMPTY_FAST_PATH_LATENCY, normalizeTask } from './state.ts'
import { dict } from './maps.ts'
import { replayWal } from './wal.ts'

/** Cold-start budget: one snapshot per this many revs keeps the tail this short. */
export const SNAPSHOT_EVERY = 1000

export const HUB_DB_FILE = 'hub.db'

export type Storage = {
  /** Newest snapshot, if any. Restore it (restoreSnapshotState) BEFORE replaying. */
  snapshot: { rev: number; at: number; state: unknown } | null
  /** Legacy wal.jsonl lines imported on this open (0 when there was nothing to import). */
  imported: number
  /** True when a wal.jsonl sat next to a NON-empty events table and was left alone. */
  legacyIgnored: boolean
  /** Store's event sink (wal.ts EventSink): one INSERT per non-volatile mutation. */
  append(entry: WalEntry): void
  /** Apply every event with rev > sinceRev, in rev order. Returns the count applied. */
  replay(apply: (entry: WalEntry) => void, sinceRev: number): number
  writeSnapshot(rev: number, at: number, state: HubState): void
  close(): void
}

/**
 * Open (or create) the hub database. Returns null when `node:sqlite` is not
 * available in this runtime — the caller falls back to the JSONL Wal and says so.
 *
 * First open against a data dir that already has a `wal.jsonl` imports every
 * line into the events table in one transaction and renames the file to
 * `wal.jsonl.imported` (kept, not deleted: it is the operator's data). A
 * non-empty events table never imports — the rename only fails to happen when
 * the process dies between COMMIT and rename, and ignoring the file then is
 * exactly right because its contents are already rows.
 */
export async function openStorage(opts: {
  dbPath: string
  legacyWalPath: string
  tenantId: string
}): Promise<Storage | null> {
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync
  try {
    ;({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    return null
  }

  ensurePrivateDir(path.dirname(opts.dbPath))
  ensurePrivateFile(opts.dbPath)
  // A previous run's leftovers keep the modes they were made with: SQLite reuses them.
  const importedWalPath = `${opts.legacyWalPath}.imported`
  tightenFiles(`${opts.dbPath}-wal`, `${opts.dbPath}-shm`, opts.legacyWalPath, importedWalPath)
  const db = new DatabaseSync(opts.dbPath)
  // WAL mode: appends are a single fsync-light write and readers never block the
  // fast path's writer. NORMAL is durable to application-crash and loses at most
  // the final transactions on power loss — the same envelope the JSONL file had,
  // now without torn lines.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      tenant_id TEXT NOT NULL,
      rev       INTEGER NOT NULL,
      at        INTEGER NOT NULL,
      kind      TEXT NOT NULL,
      payload   TEXT NOT NULL,
      PRIMARY KEY (tenant_id, rev)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS snapshots (
      tenant_id TEXT NOT NULL,
      rev       INTEGER NOT NULL,
      at        INTEGER NOT NULL,
      state     TEXT NOT NULL,
      PRIMARY KEY (tenant_id, rev)
    ) WITHOUT ROWID;
  `)

  const tenant = opts.tenantId
  const insert = db.prepare('INSERT OR REPLACE INTO events (tenant_id, rev, at, kind, payload) VALUES (?, ?, ?, ?, ?)')

  // ---- one-time import of a pre-SQLite data dir --------------------------------
  let imported = 0
  let legacyIgnored = false
  const hasRows =
    (db.prepare('SELECT rev FROM events WHERE tenant_id = ? LIMIT 1').get(tenant) as unknown) !== undefined
  if (fs.existsSync(opts.legacyWalPath)) {
    if (hasRows) {
      legacyIgnored = true
    } else {
      db.exec('BEGIN')
      try {
        // INSERT OR REPLACE inside the txn: a crashed pre-import hub can carry a
        // duplicated rev across a torn tail, and the later line is the one a full
        // JSONL replay would have left standing.
        await replayWal(opts.legacyWalPath, (entry) => {
          insert.run(tenant, entry.rev, entry.at, entry.kind, JSON.stringify(entry.payload))
          imported += 1
        })
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      fs.renameSync(opts.legacyWalPath, importedWalPath)
    }
  }

  const newestSnapshot = db
    .prepare('SELECT rev, at, state FROM snapshots WHERE tenant_id = ? ORDER BY rev DESC LIMIT 1')
    .get(tenant) as { rev: number; at: number; state: string } | undefined
  let snapshot: Storage['snapshot'] = null
  if (newestSnapshot !== undefined) {
    try {
      snapshot = { rev: newestSnapshot.rev, at: newestSnapshot.at, state: JSON.parse(newestSnapshot.state) }
    } catch {
      snapshot = null // unreadable snapshot: fall back to a full replay, never to a crash
    }
  }

  const selectTail = db.prepare(
    'SELECT rev, at, kind, payload FROM events WHERE tenant_id = ? AND rev > ? ORDER BY rev',
  )
  const insertSnapshot = db.prepare(
    'INSERT OR REPLACE INTO snapshots (tenant_id, rev, at, state) VALUES (?, ?, ?, ?)',
  )
  const pruneSnapshots = db.prepare('DELETE FROM snapshots WHERE tenant_id = ? AND rev < ?')

  return {
    snapshot,
    imported,
    legacyIgnored,

    append(entry) {
      insert.run(tenant, entry.rev, entry.at, entry.kind, JSON.stringify(entry.payload))
    },

    replay(apply, sinceRev) {
      const rows = selectTail.all(tenant, sinceRev) as { rev: number; at: number; kind: string; payload: string }[]
      for (const row of rows) {
        let payload: unknown
        try {
          payload = JSON.parse(row.payload)
        } catch {
          continue // a row that predates a schema mistake must not stop the rest
        }
        apply({ rev: row.rev, at: row.at, kind: row.kind, payload } as WalEntry)
      }
      return rows.length
    },

    writeSnapshot(rev, at, state) {
      insertSnapshot.run(tenant, rev, at, JSON.stringify(state))
      pruneSnapshots.run(tenant, rev)
    },

    close() {
      db.close()
    },
  }
}

/**
 * Turn a stored snapshot back into the boot state, or null when it does not look
 * like one — a snapshot is an accelerator, and a malformed one falls back to a
 * full replay rather than deciding anything.
 *
 * Four normalizations, each restoring an invariant a full replay provides:
 *  - `repo` is configuration, not history. Mutators never touch it, so replay
 *    always leaves the CURRENT config's value; the snapshot's copy is whatever
 *    the config said when it was written.
 *  - `hubHealth.fastPath` is volatile (state.ts VOLATILE_KINDS): the rolling
 *    latency window is rebuilt from reality and a restart starts it empty.
 *  - `session.sync.pullRequested` is a one-shot advisory consumed by the next
 *    hook response; a copy that survived a restart would deliver a pull advisory
 *    nobody issued.
 *  - every keyed collection is rebuilt without a prototype (maps.ts), and every task
 *    with string lists: JSON.parse returns ordinary objects holding whatever was written.
 * The other volatile-written fields (`lastSeen`, the divergence counters) are
 * deliberately KEPT: they are facts about clones' git state that a restart does
 * not change, `clampLivenessToBoot` already fences `lastSeen`, and the next hook
 * cycle refreshes the rest. Losing them was a deficiency of replay-from-zero,
 * not a semantics anyone depends on.
 */
export function restoreSnapshotState(raw: unknown, repo: HubState['repo']): HubState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const state = raw as HubState
  if (typeof state.rev !== 'number' || typeof state.sessions !== 'object' || state.sessions === null) return null
  state.repo = repo
  if (typeof state.hubHealth !== 'object' || state.hubHealth === null) return null
  state.hubHealth.fastPath = { ...EMPTY_FAST_PATH_LATENCY }
  // Fields younger than the snapshot's writer get their empty-state value, the same
  // as an old-WAL replay into a fresh emptyState() would give them.
  state.dropped ??= { notices: 0, prompts: 0 }
  state.conductor ??= { configured: false, enabled: false }
  state.sessions = dict(state.sessions)
  state.leases = dict(state.leases)
  state.tasks = dict(state.tasks)
  state.contracts = dict(state.contracts)
  state.profiles = dict(state.profiles)
  state.pathHeat = dict(state.pathHeat)
  state.dispatches = dict(state.dispatches)
  state.machineTokens = dict(state.machineTokens)
  state.caches = {
    adjudication: dict(state.caches?.adjudication),
    semantic: dict(state.caches?.semantic),
    integration: dict(state.caches?.integration),
  }
  for (const task of Object.values(state.tasks)) normalizeTask(task)
  for (const session of Object.values(state.sessions)) {
    if (session.sync?.pullRequested !== undefined) delete session.sync.pullRequested
  }
  return state
}
