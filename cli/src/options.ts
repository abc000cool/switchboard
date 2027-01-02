// The `--` options of each command, checked before the command does anything: a
// mistyped option used to be ignored, so `init --biuld x` installed the hooks with
// the default build command and said nothing. `task` checks its own (its words are a
// title), and `profile` takes free text.

/** `value`: the next argument belongs to the option. `flag`: the option stands alone. */
type OptionKind = 'value' | 'flag'

export const COMMAND_OPTIONS: Readonly<Record<string, Readonly<Record<string, OptionKind>>>> = {
  init: {
    '--hub': 'value',
    '--key': 'value',
    '--for': 'value',
    '--base': 'value',
    '--build': 'value',
    '--test': 'value',
    '--no-join': 'flag',
  },
  join: { '--hub': 'value', '--key': 'value', '--force': 'flag' },
  status: { '--sessions': 'flag', '--key': 'value' },
  serve: { '--hub': 'value', '--detach': 'flag', '--stop': 'flag' },
  watch: { '--name': 'value', '--interval': 'value' },
  run: { '--name': 'value' },
  reset: { '--yes': 'flag' },
  uninstall: {},
}

function listed(names: string[]): string {
  if (names.length === 0) return 'no options'
  if (names.length === 1) return String(names[0])
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * What to print when `argv` has an option that `cmd` does not take, or null when it
 * has none. The argument after a `value` option is skipped unread: whether it is a
 * usable value is for the command to say. For `run`, everything from `--` on belongs
 * to the command it wraps.
 */
export function unknownOption(cmd: string, argv: readonly string[]): string | null {
  if (!Object.hasOwn(COMMAND_OPTIONS, cmd)) return null
  const options = COMMAND_OPTIONS[cmd] ?? {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined || !arg.startsWith('--')) continue
    if (cmd === 'run' && arg === '--') return null
    if (!Object.hasOwn(options, arg)) {
      return `unknown option ${arg}. ${cmd} takes ${listed(Object.keys(options))}.`
    }
    if (options[arg] === 'value' && !(cmd === 'run' && argv[i + 1] === '--')) i++
  }
  return null
}

/**
 * What to print when `argv` has a word that `cmd` does not use, or null when it
 * has none. Leaves `task` and `profile` alone (their words are free text), skips
 * the value after a `value` option, allows `-y` on `reset`, and stops at `--`
 * for `run`.
 */
export function unexpectedArgument(cmd: string, argv: readonly string[]): string | null {
  if (!Object.hasOwn(COMMAND_OPTIONS, cmd)) return null
  const options = COMMAND_OPTIONS[cmd] ?? {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (cmd === 'run' && arg === '--') return null
    if (arg.startsWith('--')) {
      if (options[arg] === 'value' && !(cmd === 'run' && argv[i + 1] === '--')) i++
      continue
    }
    if (cmd === 'reset' && arg === '-y') continue
    const shown = arg === '' ? '""' : arg
    if ((arg.startsWith('http://') || arg.startsWith('https://')) && Object.hasOwn(options, '--hub')) {
      return `unexpected argument ${shown}. Did you mean --hub ${arg}?`
    }
    if (Object.hasOwn(options, `--${arg}`)) {
      return `unexpected argument ${shown}. Did you mean --${arg}?`
    }
    if (cmd === 'run') {
      return `unexpected argument ${shown}. Put -- before the command: switchboard run [--name <label>] -- <command> [args...].`
    }
    const names = Object.keys(options)
    return `unexpected argument ${shown}. ${cmd} takes ${names.length === 0 ? 'no arguments' : listed(names)}.`
  }
  return null
}
