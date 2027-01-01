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
    if (options[arg] === 'value') i++
  }
  return null
}
