// Harness config writer tests — pure filesystem, no git, no hub, no model. Each
// writer's contract is the same triangle: a fresh write produces the exact
// committed shape (templates, never token literals), a second write changes
// nothing, and strip removes exactly ours — foreign config in the same files
// survives, and a file that held nothing but our scaffolding is deleted.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'

import { CLAUDE_MD_END, CLAUDE_MD_START } from '../src/claudemd.ts'
import type { SwitchboardConfig } from '../src/files.ts'
import { removeAgentsMd, switchboardAgentsMdSection, writeAgentsMd } from '../src/harness/agentsmd.ts'
import {
  CODEX_TOML_END,
  CODEX_TOML_START,
  stripCodex,
  stripCodexToml,
  upsertCodexToml,
  writeCodex,
} from '../src/harness/codex.ts'
import { stripCursor, writeCursor } from '../src/harness/cursor.ts'
import { GEMINI_DEFAULT_CONTEXT_FILENAMES, stripGemini, writeGemini } from '../src/harness/gemini.ts'
import { HARNESS_NAMES, HARNESSES, parseForFlag } from '../src/harness/index.ts'
import { OPENCODE_PLUGIN_MARKER, opencodePluginSource, stripOpencode, writeOpencode } from '../src/harness/opencode.ts'

const HUB = 'http://hub.local:7420'
const ENDPOINT = `${HUB}/v1/mcp`

const config: SwitchboardConfig = {
  hubUrl: HUB,
  repoKey: 'demo-repo',
  baseBranch: 'main',
  liveBranch: 'switchboard/live',
  buildCmd: 'true',
  testCmd: 'true',
}

const roots: string[] = []

/** The writers never touch git, so a bare tmp dir stands in for a repo root. */
function makeRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'swb-harness-'))
  roots.push(root)
  return root
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function read(root: string, rel: string): string {
  return readFileSync(path.join(root, rel), 'utf8')
}

function readJson(root: string, rel: string): any {
  return JSON.parse(read(root, rel))
}

/**
 * Every file these writers produce is COMMITTED, so none may carry a token
 * value — only env-var templates. The regex is the shape of a real bearer
 * credential; the templates all put a non-alphanumeric right after "Bearer ".
 */
function assertNoTokenLiteral(text: string): void {
  assert.doesNotMatch(text, /Bearer [A-Za-z0-9]{16}/, 'a committed file must never carry a token literal')
}

/* -------------------------------- AGENTS.md -------------------------------- */

describe('AGENTS.md writer', () => {
  test('the section is harness-neutral but keeps the hub_* guidance verbatim', () => {
    const section = switchboardAgentsMdSection({ hubUrl: HUB, baseBranch: 'main' })
    assert.ok(section.startsWith(CLAUDE_MD_START))
    assert.ok(section.endsWith(CLAUDE_MD_END))
    assert.match(section, /Several coding-agent sessions edit this repo in parallel/)
    // If claudemd.ts ever rewords its first sentence, the neutralising replace
    // becomes a no-op and this assertion catches the leaked harness name.
    assert.doesNotMatch(section, /Claude Code/)
    // The four common-path tools, verbatim — the MCP tools are identical everywhere.
    assert.match(section, /hub_release_scope \{taskDone: true/)
    assert.match(section, /hub_get_board/)
    assert.match(section, /hub_send_note/)
    assert.match(section, /hub_request_help/)
  })

  test("upsert/replace/strip round-trip alongside a user's own AGENTS.md prose", () => {
    const root = makeRoot()
    const file = path.join(root, 'AGENTS.md')
    writeFileSync(file, '# Conventions\n\nUse tabs.\n')

    assert.equal(writeAgentsMd(root, { hubUrl: HUB, baseBranch: 'main' }), 'updated')
    const once = read(root, 'AGENTS.md')
    assert.ok(once.startsWith('# Conventions\n\nUse tabs.\n'))
    assert.equal(once.split(CLAUDE_MD_START).length - 1, 1)

    // Re-running with a different hub replaces in place — never duplicates.
    assert.equal(writeAgentsMd(root, { hubUrl: 'http://elsewhere:7420', baseBranch: 'main' }), 'updated')
    const moved = read(root, 'AGENTS.md')
    assert.equal(moved.split(CLAUDE_MD_START).length - 1, 1)
    assert.match(moved, /http:\/\/elsewhere:7420/)
    assert.doesNotMatch(moved, /hub\.local/)

    assert.equal(removeAgentsMd(root), true)
    assert.equal(read(root, 'AGENTS.md'), '# Conventions\n\nUse tabs.\n')
    assert.equal(removeAgentsMd(root), false, 'a second remove finds no section')
  })

  test('a file init created from nothing is deleted with its section', () => {
    const root = makeRoot()
    assert.equal(writeAgentsMd(root, { hubUrl: HUB, baseBranch: 'main' }), 'created')
    assert.ok(existsSync(path.join(root, 'AGENTS.md')))
    assert.equal(removeAgentsMd(root), true)
    assert.equal(existsSync(path.join(root, 'AGENTS.md')), false, 'ours-only AGENTS.md goes with the section')
  })
})

/* ------------------------------ codex writer ------------------------------- */

describe('codex writer', () => {
  test('fresh write: marked TOML block with the endpoint, hooks.json with the canonical modes, no token', () => {
    const root = makeRoot()
    assert.deepEqual(writeCodex(root, config), ['.codex/config.toml', '.codex/hooks.json'])

    const toml = read(root, '.codex/config.toml')
    assert.ok(toml.includes(CODEX_TOML_START))
    assert.ok(toml.includes(CODEX_TOML_END))
    assert.ok(toml.includes('[mcp_servers.switchboard]'))
    assert.ok(toml.includes(`url = "${ENDPOINT}"`))
    // The token line ships COMMENTED: it references an env var NAME as optional
    // hardening, and stays inert until the operator uncomments it.
    assert.ok(toml.includes('# bearer_token_env_var = "SWITCHBOARD_CLONE_TOKEN"'))
    assert.doesNotMatch(toml, /^bearer_token_env_var/m)
    assertNoTokenLiteral(toml)

    const hooks = readJson(root, '.codex/hooks.json')
    assert.deepEqual(Object.keys(hooks), ['hooks'])
    assert.deepEqual(Object.keys(hooks.hooks).sort(), [
      'PostToolUse',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'UserPromptSubmit',
    ])
    assert.deepEqual(hooks.hooks.SessionStart, [
      {
        hooks: [
          {
            type: 'command',
            command:
              'node "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.switchboard/hook.mjs" session-start --agent codex',
            timeout: 10,
          },
        ],
      },
    ])
    const pre = hooks.hooks.PreToolUse[0]
    assert.equal(
      pre.matcher,
      '^(Bash|Shell|shell|local_shell|exec_command|apply_patch|write_file|edit|str_replace_editor|Edit|Write|MultiEdit)',
    )
    assert.equal(pre.hooks[0].timeout, 5)
    assert.match(pre.hooks[0].command, /pre-tool-use --agent codex$/)
    assert.deepEqual(hooks.hooks.PostToolUse[0].matcher, pre.matcher)
    assert.equal(hooks.hooks.PostToolUse[0].hooks[0].timeout, 8)
    assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].timeout, 5)
    assert.equal(hooks.hooks.Stop[0].hooks[0].timeout, 8)
    assert.equal(hooks.hooks.SessionEnd[0].hooks[0].timeout, 8)
    assertNoTokenLiteral(JSON.stringify(hooks))
  })

  test('idempotence: a second write leaves identical bytes', () => {
    const root = makeRoot()
    writeCodex(root, config)
    const toml = read(root, '.codex/config.toml')
    const hooks = read(root, '.codex/hooks.json')
    writeCodex(root, config)
    assert.equal(read(root, '.codex/config.toml'), toml)
    assert.equal(read(root, '.codex/hooks.json'), hooks)
  })

  test('coexistence: foreign TOML and foreign hook groups survive write and strip', () => {
    const root = makeRoot()
    mkdirSync(path.join(root, '.codex'), { recursive: true })
    const foreignToml = '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n'
    writeFileSync(path.join(root, '.codex', 'config.toml'), foreignToml)
    writeFileSync(
      path.join(root, '.codex', 'hooks.json'),
      JSON.stringify({
        note: 'theirs',
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-linter', timeout: 5 }] }] },
      }),
    )

    writeCodex(root, config)
    const toml = read(root, '.codex/config.toml')
    assert.ok(toml.startsWith(foreignToml), 'the foreign TOML stays first; our block appends at EOF')
    assert.ok(toml.includes(CODEX_TOML_START))
    const merged = readJson(root, '.codex/hooks.json')
    assert.equal(merged.note, 'theirs')
    assert.equal(merged.hooks.PreToolUse.length, 2)
    assert.equal(merged.hooks.PreToolUse[0].hooks[0].command, 'my-linter')

    const touched = stripCodex(root)
    assert.deepEqual(touched.sort(), ['.codex/config.toml', '.codex/hooks.json'])
    assert.equal(read(root, '.codex/config.toml'), foreignToml, 'only our block is removed')
    assert.deepEqual(readJson(root, '.codex/hooks.json'), {
      note: 'theirs',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-linter', timeout: 5 }] }] },
    })
    assert.ok(existsSync(path.join(root, '.codex')), 'a directory with foreign files stays')
  })

  test('strip deletes files (and the emptied directory) that held only ours', () => {
    const root = makeRoot()
    writeCodex(root, config)
    const touched = stripCodex(root)
    assert.deepEqual(touched.sort(), ['.codex/config.toml', '.codex/hooks.json'])
    assert.equal(existsSync(path.join(root, '.codex')), false)
    assert.deepEqual(stripCodex(root), [], 'strip is a safe no-op when nothing is installed')
  })

  test('upsertCodexToml never eats config past a lone start marker', () => {
    const mangled = `${CODEX_TOML_START} — managed by \`switchboard init\`; edits inside are overwritten\n[tools]\nkeep = true\n`
    const out = upsertCodexToml(mangled, HUB)
    assert.match(out, /keep = true/)
    assert.equal(out.split(CODEX_TOML_END).length - 1, 1)
    assert.equal(stripCodexToml('[tools]\nkeep = true\n'), '[tools]\nkeep = true\n', 'no markers, no change')
  })
})

/* ------------------------------ cursor writer ------------------------------ */

describe('cursor writer', () => {
  test('fresh write: mcp.json with the ${env:VAR} template, hooks.json with the cursor-* modes', () => {
    const root = makeRoot()
    assert.deepEqual(writeCursor(root, config), ['.cursor/mcp.json', '.cursor/hooks.json'])

    assert.deepEqual(readJson(root, '.cursor/mcp.json'), {
      mcpServers: {
        switchboard: {
          url: ENDPOINT,
          headers: { Authorization: 'Bearer ${env:SWITCHBOARD_CLONE_TOKEN}' },
        },
      },
    })
    assertNoTokenLiteral(read(root, '.cursor/mcp.json'))

    const hooks = readJson(root, '.cursor/hooks.json')
    assert.equal(hooks.version, 1)
    assert.deepEqual(hooks.hooks, {
      sessionStart: [{ command: 'node .switchboard/hook.mjs cursor-session-start', timeout: 10 }],
      beforeShellExecution: [{ command: 'node .switchboard/hook.mjs cursor-shell', timeout: 5 }],
      afterFileEdit: [{ command: 'node .switchboard/hook.mjs cursor-edit', timeout: 8 }],
      postToolUse: [{ command: 'node .switchboard/hook.mjs cursor-post', timeout: 8 }],
      beforeSubmitPrompt: [{ command: 'node .switchboard/hook.mjs cursor-prompt', timeout: 5 }],
      stop: [{ command: 'node .switchboard/hook.mjs cursor-stop', timeout: 8 }],
      sessionEnd: [{ command: 'node .switchboard/hook.mjs cursor-session-end', timeout: 8 }],
    })
    assertNoTokenLiteral(read(root, '.cursor/hooks.json'))
  })

  test('idempotence: a second write leaves identical bytes', () => {
    const root = makeRoot()
    writeCursor(root, config)
    const mcp = read(root, '.cursor/mcp.json')
    const hooks = read(root, '.cursor/hooks.json')
    writeCursor(root, config)
    assert.equal(read(root, '.cursor/mcp.json'), mcp)
    assert.equal(read(root, '.cursor/hooks.json'), hooks)
  })

  test('coexistence: foreign servers, hooks and the version key survive write and strip', () => {
    const root = makeRoot()
    mkdirSync(path.join(root, '.cursor'), { recursive: true })
    writeFileSync(
      path.join(root, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { linear: { url: 'https://mcp.linear.app/mcp' } } }),
    )
    writeFileSync(
      path.join(root, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'notify-send done', timeout: 5 }] } }),
    )

    writeCursor(root, config)
    const mergedMcp = readJson(root, '.cursor/mcp.json')
    assert.deepEqual(mergedMcp.mcpServers.linear, { url: 'https://mcp.linear.app/mcp' })
    assert.equal(mergedMcp.mcpServers.switchboard.url, ENDPOINT)
    const mergedHooks = readJson(root, '.cursor/hooks.json')
    assert.equal(mergedHooks.version, 1)
    assert.equal(mergedHooks.hooks.stop.length, 2)
    assert.equal(mergedHooks.hooks.stop[0].command, 'notify-send done')

    const touched = stripCursor(root)
    assert.deepEqual(touched.sort(), ['.cursor/hooks.json', '.cursor/mcp.json'])
    assert.deepEqual(readJson(root, '.cursor/mcp.json'), {
      mcpServers: { linear: { url: 'https://mcp.linear.app/mcp' } },
    })
    assert.deepEqual(readJson(root, '.cursor/hooks.json'), {
      version: 1,
      hooks: { stop: [{ command: 'notify-send done', timeout: 5 }] },
    })
  })

  test('strip deletes files that held only ours — a bare version key is scaffolding, not config', () => {
    const root = makeRoot()
    writeCursor(root, config)
    stripCursor(root)
    assert.equal(existsSync(path.join(root, '.cursor')), false)
    assert.deepEqual(stripCursor(root), [], 'strip is a safe no-op when nothing is installed')
  })
})

/* ------------------------------ gemini writer ------------------------------ */

describe('gemini writer', () => {
  test('fresh write: one settings.json carrying mcp, hooks, and context.fileName', () => {
    const root = makeRoot()
    assert.deepEqual(writeGemini(root, config), ['.gemini/settings.json'])

    const settings = readJson(root, '.gemini/settings.json')
    assert.deepEqual(settings.mcpServers.switchboard, {
      httpUrl: ENDPOINT,
      headers: { Authorization: 'Bearer ${SWITCHBOARD_CLONE_TOKEN}' },
      timeout: 5000,
    })
    assert.deepEqual(settings.context.fileName, ['AGENTS.md', 'GEMINI.md'])
    assert.deepEqual(Object.keys(settings.hooks).sort(), [
      'AfterAgent',
      'AfterTool',
      'BeforeTool',
      'SessionEnd',
      'SessionStart',
    ])
    assert.deepEqual(settings.hooks.BeforeTool, [
      {
        matcher: 'write_file|replace|edit|run_shell_command',
        hooks: [
          {
            name: 'switchboard-gate',
            type: 'command',
            command: 'node "$GEMINI_PROJECT_DIR/.switchboard/hook.mjs" pre-tool-use --agent gemini',
            timeout: 5000,
          },
        ],
      },
    ])
    // Gemini timeouts are milliseconds; a seconds-shaped value here would make
    // every hook die within a hundredth of its budget.
    assert.equal(settings.hooks.SessionStart[0].hooks[0].timeout, 10000)
    assert.equal(settings.hooks.AfterTool[0].hooks[0].timeout, 8000)
    assert.match(settings.hooks.AfterAgent[0].hooks[0].command, / stop --agent gemini$/)
    assert.match(settings.hooks.SessionEnd[0].hooks[0].command, / session-end --agent gemini$/)
    assertNoTokenLiteral(read(root, '.gemini/settings.json'))
  })

  test('idempotence: a second write leaves identical bytes', () => {
    const root = makeRoot()
    writeGemini(root, config)
    const settings = read(root, '.gemini/settings.json')
    writeGemini(root, config)
    assert.equal(read(root, '.gemini/settings.json'), settings)
  })

  test('coexistence: foreign servers, hooks and unrelated keys survive write and strip; ours-only file is deleted', () => {
    const root = makeRoot()
    mkdirSync(path.join(root, '.gemini'), { recursive: true })
    writeFileSync(
      path.join(root, '.gemini', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        mcpServers: { linear: { httpUrl: 'https://mcp.linear.app/mcp' } },
        hooks: { SessionStart: [{ hooks: [{ name: 'greet', type: 'command', command: 'echo hi', timeout: 1000 }] }] },
      }),
    )

    writeGemini(root, config)
    const merged = readJson(root, '.gemini/settings.json')
    assert.equal(merged.theme, 'dark')
    assert.deepEqual(merged.mcpServers.linear, { httpUrl: 'https://mcp.linear.app/mcp' })
    assert.equal(merged.hooks.SessionStart.length, 2)
    assert.equal(merged.hooks.SessionStart[0].hooks[0].command, 'echo hi')

    const touched = stripGemini(root)
    assert.deepEqual(touched, ['.gemini/settings.json'])
    assert.deepEqual(readJson(root, '.gemini/settings.json'), {
      theme: 'dark',
      mcpServers: { linear: { httpUrl: 'https://mcp.linear.app/mcp' } },
      hooks: { SessionStart: [{ hooks: [{ name: 'greet', type: 'command', command: 'echo hi', timeout: 1000 }] }] },
    })

    // An install into an empty .gemini strips back to nothing at all.
    const bare = makeRoot()
    writeGemini(bare, config)
    stripGemini(bare)
    assert.equal(existsSync(path.join(bare, '.gemini')), false)
    assert.deepEqual(stripGemini(bare), [], 'strip is a safe no-op when nothing is installed')
  })

  test('context.fileName: absent gets the default, a string is lifted, an array is prepended once', () => {
    const defaults = makeRoot()
    writeGemini(defaults, config)
    assert.deepEqual(readJson(defaults, '.gemini/settings.json').context.fileName, [
      ...GEMINI_DEFAULT_CONTEXT_FILENAMES,
    ])

    const lifted = makeRoot()
    mkdirSync(path.join(lifted, '.gemini'), { recursive: true })
    writeFileSync(path.join(lifted, '.gemini', 'settings.json'), JSON.stringify({ context: { fileName: 'GEMINI.md' } }))
    writeGemini(lifted, config)
    assert.deepEqual(readJson(lifted, '.gemini/settings.json').context.fileName, ['AGENTS.md', 'GEMINI.md'])

    const arr = makeRoot()
    mkdirSync(path.join(arr, '.gemini'), { recursive: true })
    writeFileSync(
      path.join(arr, '.gemini', 'settings.json'),
      JSON.stringify({ context: { fileName: ['GEMINI.md', 'CONTEXT.md'] } }),
    )
    writeGemini(arr, config)
    writeGemini(arr, config) // prepended once, not per write
    assert.deepEqual(readJson(arr, '.gemini/settings.json').context.fileName, ['AGENTS.md', 'GEMINI.md', 'CONTEXT.md'])
  })

  test('strip removes only the exact default context list; a user-modified list stays whole', () => {
    const root = makeRoot()
    mkdirSync(path.join(root, '.gemini'), { recursive: true })
    writeFileSync(
      path.join(root, '.gemini', 'settings.json'),
      JSON.stringify({ context: { fileName: ['GEMINI.md', 'CONTEXT.md'] } }),
    )
    writeGemini(root, config)
    stripGemini(root)
    // The list we merely prepended to is the user's now: removing AGENTS.md
    // from it could drop context they have since come to rely on.
    assert.deepEqual(readJson(root, '.gemini/settings.json'), {
      context: { fileName: ['AGENTS.md', 'GEMINI.md', 'CONTEXT.md'] },
    })
  })
})

/* ----------------------------- opencode writer ----------------------------- */

describe('opencode writer', () => {
  test('fresh write: opencode.json with $schema and the {env:VAR} template, plus the marked plugin', () => {
    const root = makeRoot()
    const result = writeOpencode(root, config)
    assert.deepEqual(result.written, ['opencode.json', '.opencode/plugins/switchboard.js'])
    assert.deepEqual(result.notes, [])

    assert.deepEqual(readJson(root, 'opencode.json'), {
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        switchboard: {
          type: 'remote',
          url: ENDPOINT,
          headers: { Authorization: 'Bearer {env:SWITCHBOARD_CLONE_TOKEN}' },
        },
      },
    })
    assertNoTokenLiteral(read(root, 'opencode.json'))

    const plugin = read(root, '.opencode/plugins/switchboard.js')
    assert.equal(plugin, opencodePluginSource(), 'the plugin is written verbatim')
    assert.ok(plugin.startsWith(OPENCODE_PLUGIN_MARKER), 'the marker is the first line')
    assert.match(plugin, /"--agent", "opencode"/)
    assertNoTokenLiteral(plugin)
  })

  test('idempotence: a second write leaves identical bytes', () => {
    const root = makeRoot()
    writeOpencode(root, config)
    const json = read(root, 'opencode.json')
    const plugin = read(root, '.opencode/plugins/switchboard.js')
    writeOpencode(root, config)
    assert.equal(read(root, 'opencode.json'), json)
    assert.equal(read(root, '.opencode/plugins/switchboard.js'), plugin)
  })

  test('coexistence: a foreign server survives, $schema is not added to an existing file', () => {
    const root = makeRoot()
    writeFileSync(path.join(root, 'opencode.json'), JSON.stringify({ mcp: { linear: { type: 'remote', url: 'x' } } }))
    writeOpencode(root, config)
    const merged = readJson(root, 'opencode.json')
    assert.equal(
      '$schema' in merged,
      false,
      "$schema is only added on a fresh create — an existing file's absence is the user's",
    )
    assert.deepEqual(merged.mcp.linear, { type: 'remote', url: 'x' })

    const touched = stripOpencode(root)
    assert.ok(touched.includes('opencode.json'))
    assert.deepEqual(readJson(root, 'opencode.json'), { mcp: { linear: { type: 'remote', url: 'x' } } })
  })

  test('strip deletes an opencode.json that held only ours ($schema included) and the marked plugin', () => {
    const root = makeRoot()
    writeOpencode(root, config)
    const touched = stripOpencode(root)
    assert.deepEqual(touched.sort(), ['.opencode/plugins/switchboard.js', 'opencode.json'])
    assert.equal(existsSync(path.join(root, 'opencode.json')), false)
    assert.equal(existsSync(path.join(root, '.opencode')), false)
    assert.deepEqual(stripOpencode(root), [], 'strip is a safe no-op when nothing is installed')
  })

  test('a foreign switchboard.js without the marker is never overwritten and never deleted', () => {
    const root = makeRoot()
    const foreign = 'export const TheirPlugin = async () => ({})\n'
    mkdirSync(path.join(root, '.opencode', 'plugins'), { recursive: true })
    writeFileSync(path.join(root, '.opencode', 'plugins', 'switchboard.js'), foreign)

    const result = writeOpencode(root, config)
    assert.deepEqual(result.written, ['opencode.json'])
    assert.equal(result.notes.length, 1)
    assert.match(result.notes[0]!, /left untouched/)
    assert.match(result.notes[0]!, /NOT installed/)
    assert.equal(read(root, '.opencode/plugins/switchboard.js'), foreign)

    // ...and the registry surfaces that refusal through notes() after write().
    const viaRegistry = HARNESSES.opencode.write(root, config)
    assert.deepEqual(viaRegistry, ['opencode.json'])
    assert.ok(HARNESSES.opencode.notes(config).some((n) => /left untouched/.test(n)))

    const touched = stripOpencode(root)
    assert.equal(read(root, '.opencode/plugins/switchboard.js'), foreign, 'strip keys on the same marker')
    assert.ok(!touched.includes('.opencode/plugins/switchboard.js'))
  })

  test('a stale marked plugin (old bytes, same marker) is overwritten', () => {
    const root = makeRoot()
    mkdirSync(path.join(root, '.opencode', 'plugins'), { recursive: true })
    writeFileSync(path.join(root, '.opencode', 'plugins', 'switchboard.js'), `${OPENCODE_PLUGIN_MARKER}\n// v1 bytes\n`)
    const result = writeOpencode(root, config)
    assert.ok(result.written.includes('.opencode/plugins/switchboard.js'))
    assert.equal(read(root, '.opencode/plugins/switchboard.js'), opencodePluginSource())
  })
})

/* ---------------------------- registry + parseFor --------------------------- */

describe('harness registry', () => {
  test("every name has a writer, and aider's writes nothing but says what to do instead", () => {
    assert.deepEqual(HARNESS_NAMES, ['codex', 'cursor', 'gemini', 'opencode', 'aider'])
    for (const name of HARNESS_NAMES) assert.ok(HARNESSES[name], `${name} has a registry entry`)

    const root = makeRoot()
    assert.deepEqual(HARNESSES.aider.write(root, config), [])
    assert.deepEqual(HARNESSES.aider.strip(root), [])
    const notes = HARNESSES.aider.notes(config).join('\n')
    assert.match(notes, /switchboard run -- aider/)
    assert.match(notes, /--git-commit-verify/)
    assert.match(notes, /read: \[AGENTS\.md\]/)
    assert.doesNotMatch(notes, /Bearer/, 'aider has no MCP surface to put a header template into')
  })

  test('a full write/strip cycle across every harness leaves the repo as it was', () => {
    const root = makeRoot()
    for (const name of HARNESS_NAMES) HARNESSES[name].write(root, config)
    for (const name of HARNESS_NAMES) HARNESSES[name].strip(root)
    for (const left of ['.codex', '.cursor', '.gemini', '.opencode', 'opencode.json']) {
      assert.equal(existsSync(path.join(root, left)), false, `${left} is gone after strip`)
    }
  })
})

describe('parseForFlag', () => {
  test('the specced forms', () => {
    assert.deepEqual(parseForFlag(undefined), [])
    assert.deepEqual(parseForFlag('all'), ['codex', 'cursor', 'gemini', 'opencode', 'aider'])
    assert.deepEqual(parseForFlag('codex, cursor'), ['codex', 'cursor'])
    assert.deepEqual(parseForFlag('claude'), [], 'claude is always installed, so naming it adds nothing')
    assert.deepEqual(parseForFlag('claude,codex'), ['codex'])
    assert.equal(parseForFlag('nonsense'), 'invalid')
  })

  test('case, spacing and duplicates are tolerated; typos are not', () => {
    assert.deepEqual(parseForFlag('  Codex ,GEMINI '), ['codex', 'gemini'])
    assert.deepEqual(parseForFlag('codex,codex'), ['codex'])
    assert.deepEqual(parseForFlag('ALL'), ['codex', 'cursor', 'gemini', 'opencode', 'aider'])
    assert.equal(parseForFlag('codex,cursorr'), 'invalid')
  })
})
