// What `switchboard-hub <command> --help` prints. Kept apart from the commands so that
// asking for help runs none of them: `join-key --rotate --help` must not rotate a key.

/** Which hub a command on the hub machine is about (operators.ts resolveOperatorDataDir). */
const WHICH_HUB = [
  ['--repo <url>', 'the hub started with this --repo value'],
  ['--data-dir <dir>', "the hub's data folder, if it was started with one"],
] as const

type Help = { lines: string[]; about: string; flags: readonly (readonly [string, string])[] }

const COMMANDS: Record<string, Help> = {
  start: {
    lines: ['start --repo <git-url-or-path> [options]'],
    about: 'Runs the hub in the foreground.',
    flags: [
      ['--repo <url>', 'the repo to coordinate: a git URL or a local path (required)'],
      ['--base <branch>', 'the branch the shared branch starts from (main)'],
      ['--live <branch>', 'the shared branch that finished work lands on (switchboard/live)'],
      ['--port <n>', 'the port for everything (7420)'],
      ['--build "<cmd>"', 'must pass before work lands'],
      ['--test "<cmd>"', 'must pass before work lands, after --build'],
      ['--gate-timeout-ms <n>', 'limit for each of those two (300000)'],
      ['--leases advisory|strict', 'whether an overlapping edit is allowed or refused (advisory)'],
      ['--public-url <url>', 'the address teammates use'],
      ['--data-dir <dir>', 'where the hub keeps its state (~/.switchboard-hub/<repo>)'],
      ['--conductor on|off', 'give open tasks to idle agents (off)'],
      ['--webhook <url>', 'post room events to this URL'],
      ['--replay on|off', 'board history for operators (on)'],
      ['--auto-agree on|off', 'agree at once to a contract change that only adds (on)'],
      ['--land-on-session-end on|off', 'merge pushed work soon after its session ends (on)'],
      ['--git-timeout-ms <n>', 'limit for local git commands (20000)'],
      ['--git-network-timeout-ms <n>', 'limit for clone, fetch and push (300000)'],
      ['--git-merge-timeout-ms <n>', 'limit for merge and revert (60000)'],
      ['--no-legacy-upgrade', 'refuse clones that only hold a token from before enrolment'],
    ],
  },
  operator: {
    lines: ['operator add <name> [options]', 'operator list [options]', 'operator revoke <name> [options]'],
    about: 'Creates, lists or revokes the tokens that let a person steer agents from the board.',
    flags: WHICH_HUB,
  },
  'join-key': {
    lines: ['join-key [--rotate] [options]'],
    about: 'Prints the key a new clone joins with.',
    flags: [['--rotate', 'replace the key; clones that already joined keep working'], ...WHICH_HUB],
  },
  demo: {
    lines: ['demo [options]', 'demo --stop [--dir <dir>]'],
    about: 'Builds a sample repo with a hub, clones and tasks. Your own repos are not touched.',
    flags: [
      ['--clones <n>', 'how many clones to make (2)'],
      ['--dir <dir>', 'where to put it; anything already there is deleted (a temporary folder)'],
      ['--port <n>', "the hub's port (7420)"],
      ['--host <addr>', 'the address the clones use (127.0.0.1)'],
      ['--leases advisory|strict', 'whether the second edit to a file is allowed or refused (advisory)'],
      ['--stop', 'stop a running demo and keep its files'],
    ],
  },
  up: {
    lines: ['up [options]', 'up --stop'],
    about: 'Run at the root of your repo: starts its hub in the background and joins this clone to it.',
    flags: [
      ['--port <n>', "the hub's port (7420)"],
      ['--public-url <url>', 'the address teammates use, such as a Tailscale name'],
      ['--build "<cmd>"', 'must pass before work lands'],
      ['--test "<cmd>"', 'must pass before work lands, after --build'],
      ['--leases advisory|strict', 'whether an overlapping edit is allowed or refused (advisory)'],
      ['--stop', "stop this repo's hub"],
    ],
  },
  report: {
    lines: ['report [options]'],
    about: 'Summarises what the room did.',
    flags: [['--since 24h|7d|<ISO date>', 'how far back to look (24h)'], ['--json', 'print it as JSON'], ...WHICH_HUB],
  },
}

export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS)

/** The options `cmd` takes, each with whether a value follows it. Empty for no such command. */
export function commandOptions(cmd: string): Map<string, boolean> {
  const flags = Object.hasOwn(COMMANDS, cmd) ? (COMMANDS[cmd]?.flags ?? []) : []
  return new Map(flags.map(([flag]) => [flag.split(' ')[0] ?? flag, flag.includes(' ')]))
}

/** Every command, one line each. */
export function usage(self: string): string {
  const lines = Object.values(COMMANDS).flatMap((c) => c.lines)
  return [
    ...lines.map((line, i) => `${i === 0 ? 'Usage: ' : '       '}${self} ${line}`),
    '',
    `${self} <command> --help lists the options of one command.`,
  ].join('\n')
}

/** The help for the command this argv asks about, or null when it asks for none. */
export function commandHelp(argv: string[], self: string): string | null {
  const [cmd = '', ...rest] = argv[0] === 'help' ? argv.slice(1) : argv
  const asked = argv[0] === 'help' || rest.includes('--help') || rest.includes('-h')
  const help = asked && Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined
  if (!help) return null
  const width = Math.max(...help.flags.map(([flag]) => flag.length)) + 2
  return [
    ...help.lines.map((line, i) => `${i === 0 ? 'Usage: ' : '       '}${self} ${line}`),
    '',
    help.about,
    '',
    ...help.flags.map(([flag, what]) => `  ${flag.padEnd(width)}${what}`),
  ].join('\n')
}
