// Reading/writing the .switchboard/* files. Everything here is best-effort:
// missing or corrupt files return null so the hook tiers fail open.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { LeaseSnapshot } from './wire.ts'

/** Committed, public-repo safe — carries no secrets. */
export type SwitchboardConfig = {
  hubUrl: string
  repoKey: string
  baseBranch: string
  liveBranch: string
  buildCmd: string
  testCmd: string
  /** `false` disables transcript projection entirely (docs/MULTIPLAYER.md §2 opt-out). */
  transcripts?: boolean
}

/** Gitignored per-clone state. The machine token never leaves this file except toward the hub. */
export type LocalState = {
  cloneId: string
  machineToken: string
  lastSessionId?: string
  baseSha?: string
  mcpRegistered?: boolean
  /** The platform transcript JSONL for the last session, tailed by transcript pump passes. */
  transcriptPath?: string
  /**
   * Last hub-acknowledged tail position. Every pump pass resumes here and,
   * because seq assignment is deterministic over (acked state, file bytes),
   * regenerates identical seqs for anything re-tailed — the hub can drop what
   * it already holds instead of duplicating turns.
   */
  transcriptTail?: { sessionId: string; offset: number; seq: number }
}

/** L1 lease-snapshot cache; older than CACHE_MAX_AGE_MS it is untrustworthy and ignored. */
export type L1Cache = {
  fetchedAt: number
  leases: LeaseSnapshot
}

export function switchboardDir(root: string): string {
  return path.join(root, '.switchboard')
}

/**
 * Marker line in the .git/hooks/pre-commit file the session-start hook installs.
 * Install (hookmain) and removal (uninstall) both key on it, so a pre-commit
 * hook that belongs to somebody else is never overwritten or deleted.
 */
export const PRE_COMMIT_MARKER = '# installed by switchboard (L2 lease guard)'

export function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

export function configPath(root: string): string {
  return path.join(switchboardDir(root), 'config.json')
}

export function localPath(root: string): string {
  return path.join(switchboardDir(root), 'local.json')
}

export function cachePath(root: string): string {
  return path.join(switchboardDir(root), 'cache.json')
}

export function heartbeatPidPath(root: string): string {
  return path.join(switchboardDir(root), 'heartbeat.pid')
}

export function bgSyncPidPath(root: string): string {
  return path.join(switchboardDir(root), 'bgsync.pid')
}

/** Serializes transcript pump passes; holds the running pump's pid (hookmain.ts). */
export function transcriptLockPath(root: string): string {
  return path.join(switchboardDir(root), 'transcript.lock')
}

export function readConfig(root: string): SwitchboardConfig | null {
  return readJsonFile<SwitchboardConfig>(configPath(root))
}

export function readLocal(root: string): LocalState | null {
  return readJsonFile<LocalState>(localPath(root))
}

export function writeLocal(root: string, state: LocalState): void {
  writeJsonFile(localPath(root), state)
}

export function readCache(root: string): L1Cache | null {
  return readJsonFile<L1Cache>(cachePath(root))
}

export function writeCache(root: string, cache: L1Cache): void {
  writeJsonFile(cachePath(root), cache)
}
