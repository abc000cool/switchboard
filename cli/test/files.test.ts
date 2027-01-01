import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  configPath,
  hookPath,
  localPath,
  missingSetupFiles,
  readConfigState,
  readLocal,
  switchboardDir,
  writeLocal,
  type LocalState,
} from '../src/files.ts'

test('readConfigState tells a missing config from a broken one', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'swb-config-state-'))
  try {
    assert.deepEqual(readConfigState(root), { kind: 'missing' })

    mkdirSync(switchboardDir(root), { recursive: true })
    writeFileSync(configPath(root), '{ broken')
    const broken = readConfigState(root)
    assert.equal(broken.kind, 'invalid')
    if (broken.kind === 'invalid') assert.equal(broken.path, configPath(root))

    // Valid JSON that is not an object is invalid too: init refuses the
    // same shapes with "is not a valid JSON object".
    writeFileSync(configPath(root), '[1, 2]')
    assert.equal(readConfigState(root).kind, 'invalid')
    writeFileSync(configPath(root), 'null')
    assert.equal(readConfigState(root).kind, 'invalid')

    const config = {
      hubUrl: 'http://127.0.0.1:1',
      repoKey: 'demo',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      buildCmd: 'true',
      testCmd: 'true',
    }
    writeFileSync(configPath(root), JSON.stringify(config))
    assert.deepEqual(readConfigState(root), { kind: 'ok', config })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missingSetupFiles names each setup file that is not there', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'swb-setup-files-'))
  try {
    assert.deepEqual(missingSetupFiles(root), ['.switchboard/config.json', '.switchboard/hook.mjs'])

    mkdirSync(switchboardDir(root), { recursive: true })
    writeFileSync(configPath(root), '{}')
    assert.deepEqual(missingSetupFiles(root), ['.switchboard/hook.mjs'])

    writeFileSync(hookPath(root), '// hook\n')
    assert.deepEqual(missingSetupFiles(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('local.json is never seen half-written by another process', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'swb-files-'))
  const state = { cloneId: 'c1', machineToken: 'm'.repeat(20_000) } as unknown as LocalState
  writeLocal(root, state)
  const files = fileURLToPath(new URL('../src/files.ts', import.meta.url))
  const code = `
    const { writeLocal } = await import(${JSON.stringify(files)})
    const state = { cloneId: 'c1', machineToken: 'm'.repeat(20000) }
    process.stdout.write('go')
    const end = Date.now() + 700
    while (Date.now() < end) writeLocal(${JSON.stringify(root)}, state)
  `
  const writer = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: path.dirname(path.dirname(files)),
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    let done = false
    const exited = new Promise<number | null>((resolve) =>
      writer.on('exit', (status) => {
        done = true
        resolve(status)
      }),
    )
    await new Promise((resolve) => writer.stdout.once('data', resolve))
    let reads = 0
    let torn = 0
    while (!done) {
      for (let i = 0; i < 50; i++) {
        reads += 1
        if (readLocal(root) === null) torn += 1
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(await exited, 0)
    assert.ok(reads > 100, 'the reader overlapped the writer')
    assert.equal(torn, 0, `${torn} of ${reads} reads saw a partial file`)
    assert.deepEqual(readdirSync(switchboardDir(root)), ['local.json'], 'no temporary file is left behind')
    if (process.platform !== 'win32') assert.equal(statSync(localPath(root)).mode & 0o777, 0o600)
  } finally {
    writer.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
})
