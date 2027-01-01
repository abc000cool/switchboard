// The command line (options.ts), and the numbers it can carry (config.ts).

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { listenProblem, loadConfig } from '../src/config.ts'
import { readOptions } from '../src/options.ts'
import { COMMAND_NAMES, commandOptions } from '../src/usage.ts'

const HUB = path.resolve(import.meta.dirname, '..')
const ENTRY = path.join(HUB, 'src', 'index.ts')
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-options-'))

function refusal(cmd: string, ...argv: string[]): string {
  const read = readOptions(cmd, argv)
  return read.ok ? `accepted: ${read.argv.join(' ')}` : read.error
}

test('every option in usage.ts is accepted, in both forms', () => {
  assert.ok(COMMAND_NAMES.includes('start') && COMMAND_NAMES.includes('up'))
  for (const cmd of COMMAND_NAMES) {
    const options = commandOptions(cmd)
    assert.ok(options.size > 0, cmd)
    for (const [name, takesValue] of options) {
      const spaced = takesValue ? [name, '7'] : [name]
      assert.deepEqual(readOptions(cmd, spaced), { ok: true, argv: spaced }, `${cmd} ${name}`)
      if (takesValue) {
        assert.deepEqual(readOptions(cmd, [`${name}=7`]), { ok: true, argv: spaced }, `${cmd} ${name}=`)
      }
    }
  }
})

test('an unknown option is refused and the closest one is named', () => {
  assert.match(refusal('start', '--biuld', 'npm test'), /--biuld.*closest one is --build;/)
  assert.match(refusal('start', '--repo', 'x', '--lease', 'strict'), /--lease\..*closest one is --leases;/)
  assert.match(refusal('start', '--prot=7421'), /--prot\..*closest one is --port;/)
  assert.match(refusal('start', '-port', '7421'), /-port\..*closest one is --port;/)
  assert.match(refusal('join-key', '--rotat'), /closest one is --rotate;/)
})

test('up refuses an option it does not pass on to the hub', () => {
  assert.equal(refusal('up', '--conductor', 'on'), 'up does not take --conductor. It is an option of start.')
  assert.equal(refusal('start', '--stop'), 'start does not take --stop. It is an option of demo, up.')
})

test('--name=value is read like --name value, with the value left as it is', () => {
  const read = readOptions('start', ['--repo=/a=b', '--build=npm run build -- --x=1', '--no-legacy-upgrade'])
  assert.deepEqual(read, {
    ok: true,
    argv: ['--repo', '/a=b', '--build', 'npm run build -- --x=1', '--no-legacy-upgrade'],
  })
  const dir = tempDir()
  const config = loadConfig(read.ok ? [...read.argv, '--data-dir', dir] : [])
  assert.equal(config.buildCmd, 'npm run build -- --x=1')
})

test('an option without its value is refused, and so is a value nobody reads', () => {
  assert.equal(refusal('start', '--build', '--test', 'npm test'), '--build needs a value.')
  assert.equal(refusal('start', '--build'), '--build needs a value.')
  assert.equal(refusal('up', '--stop=yes'), '--stop takes no value.')
})

test('names and lease modes are left for the commands to judge', () => {
  assert.deepEqual(readOptions('operator', ['add', 'eve', '--repo', 'x']), {
    ok: true,
    argv: ['add', 'eve', '--repo', 'x'],
  })
  assert.equal(readOptions('start', ['--leases', 'strct']).ok, true)
})

test('a port or a limit that is not a whole number is refused, from a flag or the environment', () => {
  for (const bad of ['5m', '0', '-1', '1.5', '1e3', '2147483648']) {
    assert.match(refusal('start', '--gate-timeout-ms', bad), /^--gate-timeout-ms takes a whole number/, bad)
  }
  for (const bad of ['abc', '-1', '65536', '74.20']) {
    for (const cmd of ['start', 'up', 'demo']) assert.match(refusal(cmd, '--port', bad), /^--port takes a port/, bad)
  }

  const dataDir = path.join(tempDir(), 'data')
  const base = ['--repo', 'file:///tmp/example.git', '--data-dir', dataDir]
  const before = process.env.SWITCHBOARD_PORT
  try {
    process.env.SWITCHBOARD_PORT = 'abc'
    assert.throws(() => loadConfig(base), /^Error: SWITCHBOARD_PORT takes a port number.*\(got "abc"\)/)
    assert.equal(fs.existsSync(dataDir), false, 'refused before the data folder is made')
    assert.equal(loadConfig([...base, '--port', '7421']).port, 7421, 'a flag wins over the variable')
  } finally {
    if (before === undefined) delete process.env.SWITCHBOARD_PORT
    else process.env.SWITCHBOARD_PORT = before
  }
  assert.throws(() => loadConfig([...base, '--gate-timeout-ms', '5m']), /^Error: --gate-timeout-ms takes.*\(got "5m"\)/)
  assert.equal(loadConfig([...base, '--gate-timeout-ms', '300000']).gateTimeoutMs, 300_000)
})

test('a busy or forbidden port is explained in one line that names it', () => {
  const problem = (code: string) => listenProblem(Object.assign(new Error('listen failed'), { code }), 80)
  assert.match(problem('EADDRINUSE'), /^port 80 is already in use\. --port /)
  assert.match(problem('EACCES'), /not allowed to open port 80\. --port /)
  assert.equal(problem('EOTHER'), 'cannot listen on port 80: listen failed')
})

test('the hub exits 1 on a misspelled option or a bad number, before it touches the repo', () => {
  const dir = tempDir()
  const dataDir = path.join(dir, 'data')
  for (const [args, expected] of [
    [
      ['--biuld', 'npm test', '--lease', 'strict'],
      /^\[hub\] unknown option --biuld\. The closest one is --build; .*\n$/,
    ],
    [['--port', 'abc'], /^\[hub\] --port takes a port number from 0 to 65535 \(got "abc"\)\.\n$/],
  ] as const) {
    const run = spawnSync(
      process.execPath,
      ['--import', 'tsx', ENTRY, 'start', '--repo', path.join(dir, 'none.git'), '--data-dir', dataDir, ...args],
      { cwd: HUB, encoding: 'utf8', timeout: 30_000 },
    )
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, expected)
    assert.equal(run.stdout, '')
  }
  assert.equal(fs.existsSync(dataDir), false)
})

test('start on a busy port says so and exits 1, with no stack trace', async (t) => {
  const dir = tempDir()
  const bare = path.join(dir, 'origin.git')
  const seed = path.join(dir, 'seed')
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  }
  git('init', '-q', '--bare', '--initial-branch=main', bare)
  git('clone', '-q', bare, seed)
  git('-C', seed, 'commit', '-q', '--allow-empty', '-m', 'first')
  git('-C', seed, 'push', '-q', 'origin', 'HEAD:main')

  const other = net.createServer()
  await new Promise<void>((resolve) => other.listen(0, resolve))
  t.after(() => other.close())
  const { port } = other.address() as net.AddressInfo

  const hub = spawn(
    process.execPath,
    ['--import', 'tsx', ENTRY, 'start', '--repo', bare, `--port=${port}`, '--data-dir', path.join(dir, 'data')],
    { cwd: HUB, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  t.after(() => hub.kill())
  let stderr = ''
  hub.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const code = await new Promise((resolve) => hub.on('exit', resolve))
  assert.equal(code, 1, stderr)
  assert.match(stderr, new RegExp(`^\\[hub\\] fatal: port ${port} is already in use\\. --port .*$`, 'm'))
  assert.doesNotMatch(stderr, /^ {4}at /m)
})
