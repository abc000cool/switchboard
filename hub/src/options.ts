// The command line of every hub command, checked before the command does anything: a
// mistyped option used to be ignored, so `start --biuld "npm test"` ran a hub with no gate.
// The options themselves are the ones `--help` prints (usage.ts), so the two cannot differ.

import { commandOptions, COMMAND_NAMES } from './usage.ts'

/** setTimeout fires after 1 ms for anything longer, which is how a huge limit becomes none. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/**
 * What is wrong with `raw` as the value of `option`, or null when nothing is. Only ports
 * and `-ms` limits have a rule. `source` is what the message names: an environment variable
 * can hold the value too.
 */
export function numberProblem(option: string, raw: string, source: string = option): string | null {
  const isPort = option === '--port'
  if (!isPort && !option.endsWith('-ms')) return null
  const value = raw.trim()
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN
  if (isPort ? number <= 65_535 : number >= 1 && number <= MAX_TIMEOUT_MS) return null
  const wanted = isPort
    ? 'a port number from 0 to 65535'
    : `a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, such as 300000`
  return `${source} takes ${wanted} (got "${raw}").`
}

/** How many letters to add, drop or change to turn one word into the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      const swap = (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      next.push(Math.min(swap, (row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1))
    }
    row = next
  }
  return row[b.length] ?? 0
}

function unknownOption(cmd: string, name: string, known: string[]): string {
  const others = COMMAND_NAMES.filter((other) => commandOptions(other).has(name))
  if (others.length > 0) return `${cmd} does not take ${name}. It is an option of ${others.join(', ')}.`
  const closest = known.reduce((best, option) => (distance(name, option) < distance(name, best) ? option : best))
  return `unknown option ${name}. The closest one is ${closest}; ${cmd} --help lists them all.`
}

/**
 * The arguments after the command, with every `--name=value` split into `--name value`,
 * which is the one form the commands read; or what is wrong with them.
 */
export function readOptions(
  cmd: string,
  argv: readonly string[],
): { ok: true; argv: string[] } | { ok: false; error: string } {
  const options = commandOptions(cmd)
  if (options.size === 0) return { ok: true, argv: [...argv] }
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('-')) {
      out.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    const takesValue = options.get(name)
    if (takesValue === undefined) return { ok: false, error: unknownOption(cmd, name, [...options.keys()]) }
    out.push(name)
    if (!takesValue) {
      if (eq !== -1) return { ok: false, error: `${name} takes no value.` }
      continue
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1)
    // The commands read a value that starts with `--` as the next option, so it would be lost.
    if (value === undefined || value.startsWith('--')) return { ok: false, error: `${name} needs a value.` }
    const problem = value === '' ? null : numberProblem(name, value)
    if (problem) return { ok: false, error: problem }
    out.push(value)
  }
  return { ok: true, argv: out }
}
