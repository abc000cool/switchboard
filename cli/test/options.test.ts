import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { COMMAND_OPTIONS, unknownOption } from '../src/options.ts'

const cliBin = path.join(fileURLToPath(new URL('.', import.meta.url)), '..', 'dist', 'switchboard.mjs')

/** The options the help text gives each command, read from what `--help` prints. */
function optionsInHelp(): Map<string, Set<string>> {
  const { stdout } = spawnSync(process.execPath, [cliBin, '--help'], { encoding: 'utf8' })
  const byCommand = new Map<string, Set<string>>()
  // `claude --resume ...` in the text of `serve` is another program's command line.
  for (const section of stdout
    .replace(/`[^`]*`/g, '')
    .split(/^ {2}switchboard /m)
    .slice(1)) {
    const name = section.split(/\s/, 1)[0] ?? ''
    // `init --hub` in the text of `join` is an option of init, and join has it too.
    byCommand.set(name, new Set(section.match(/--[a-z][a-z-]*/g) ?? []))
  }
  return byCommand
}

describe('options of each command', () => {
  test('the list and the help text name the same options', () => {
    const help = optionsInHelp()
    // `task` checks its own options, and `profile` takes free text.
    assert.deepEqual([...help.keys()].sort(), [...Object.keys(COMMAND_OPTIONS), 'profile', 'task'].sort())
    for (const [cmd, options] of Object.entries(COMMAND_OPTIONS)) {
      assert.deepEqual([...(help.get(cmd) ?? [])].sort(), Object.keys(options).sort(), cmd)
    }
  })

  test('every listed option is accepted, alone and together', () => {
    for (const [cmd, options] of Object.entries(COMMAND_OPTIONS)) {
      const all: string[] = []
      for (const [name, kind] of Object.entries(options)) {
        const args = kind === 'value' ? [name, 'x'] : [name]
        assert.equal(unknownOption(cmd, args), null, `${cmd} ${name}`)
        all.push(...args)
      }
      assert.equal(unknownOption(cmd, all), null, cmd)
    }
  })

  test('an unknown option is named wherever it stands', () => {
    assert.match(unknownOption('init', ['--no-join', '--biuld', 'x']) ?? '', /^unknown option --biuld\. init takes /)
    assert.match(unknownOption('init', ['--hub', 'http://x', '--build=x']) ?? '', /^unknown option --build=x\./)
    assert.match(unknownOption('join', ['--force', 'x', '--kee']) ?? '', /^unknown option --kee\./)
    assert.match(unknownOption('status', ['--toString']) ?? '', /^unknown option --toString\./)
  })

  test('the argument after a value option is left to the command', () => {
    assert.equal(unknownOption('init', ['--test', '--watch-all']), null)
    assert.equal(unknownOption('watch', ['--name', '--interval', '500']), null)
    assert.equal(unknownOption('init', ['--test', '']), null)
  })

  test('run stops at -- and reads nothing after it', () => {
    assert.equal(unknownOption('run', ['--', 'aider', '--model', 'sonnet']), null)
    assert.equal(unknownOption('run', ['--name', 'a', '--', 'x', '--its-own-option']), null)
    assert.match(
      unknownOption('run', ['--model', 'x', '--', 'aider']) ?? '',
      /^unknown option --model\. run takes --name\./,
    )
  })

  test('short options, other words, task, profile and unknown commands are not its business', () => {
    assert.equal(unknownOption('reset', ['-y']), null)
    assert.equal(unknownOption('status', ['extra']), null)
    for (const cmd of ['task', 'profile', 'nope', 'constructor']) assert.equal(unknownOption(cmd, ['--x']), null, cmd)
  })
})
