// Sync-point build gate (spec §6). Runs the repo's build and test commands via a
// shell in the hub clone; a red exit OR a timeout gets ONE automatic retry (the
// §6 flaky rule), then the second result is the verdict. Output keeps only the
// tail — the part with the error. Empty/undefined commands are not run, and
// `commandsRun` reports how many did: a gate with nothing to run is not a gate
// that passed.

import { spawn } from 'node:child_process'

const OUTPUT_TAIL = 2000

/** The hub's own settings, and the names model credentials go by. */
const WITHHELD =
  /^(SWITCHBOARD_|ANTHROPIC_|OPENAI_|AZURE_OPENAI_|HQ_|CLAUDE_CODE_OAUTH_TOKEN$|NVIDIA_\w*(KEY|TOKEN|SECRET))/i

/**
 * The environment for anything that can run a session branch's code: the hub's, minus its
 * credentials. That is the gate's commands, which are the operator's but run whatever the
 * branch holds, and git (git.ts), which runs what the gate left configured in the clone. A
 * test file can print its environment. All of SWITCHBOARD_* goes, not only the
 * keys, because a repo URL and a webhook URL are credentials too.
 *
 * This is not a sandbox. The code still runs as the hub's user and can read its files
 * (docs/AUTH.md), and a token the build itself needs, such as NPM_TOKEN, still reaches it.
 */
export function withoutHubSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !WITHHELD.test(name)))
}

export type GateArgs = {
  cwd: string
  buildCmd?: string
  testCmd?: string
  timeoutMs: number
}

export type GateResult = {
  result: 'green' | 'red' | 'timeout'
  output: string
  /**
   * How many of buildCmd/testCmd actually executed. Zero is the hub started with
   * neither flag: nothing failed, and nothing was checked either. The verdict stays
   * 'green' so a repo with no build still merges and reverts — callers that go on to
   * publish a verification claim read this instead of the verdict.
   */
  commandsRun: number
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text
}

function runOne(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ status: 'ok' | 'fail' | 'timeout'; output: string }> {
  return new Promise((resolve) => {
    // detached: the shell gets its own process group so SIGKILL reaches grandchildren
    // (a killed shell alone would orphan them and they'd keep running).
    const child = spawn(cmd, {
      cwd,
      env: withoutHubSecrets(process.env),
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    const grab = (chunk: Buffer | string) => {
      out += String(chunk)
      if (out.length > OUTPUT_TAIL * 2) out = out.slice(-OUTPUT_TAIL)
    }
    child.stdout?.on('data', grab)
    child.stderr?.on('data', grab)
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
    const settle = (status: 'ok' | 'fail' | 'timeout') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, output: tail(out) })
    }
    child.on('error', (err) => {
      grab(err.message)
      settle('fail')
    })
    // 'exit', not 'close': an orphaned grandchild holding the stdio pipes must not stall the gate.
    child.on('exit', (code) => settle(timedOut ? 'timeout' : code === 0 ? 'ok' : 'fail'))
  })
}

export async function runGate(args: GateArgs): Promise<GateResult> {
  const commands = [args.buildCmd, args.testCmd].filter((c): c is string => !!c && c.trim().length > 0)
  const segments: string[] = []
  let commandsRun = 0
  for (const cmd of commands) {
    commandsRun += 1
    let run = await runOne(cmd, args.cwd, args.timeoutMs)
    if (run.status !== 'ok') {
      // §6: "flaky/timeout → one automatic retry, then treat as red" — a flaky test
      // failure is an intermittent red exit, not only a timeout, so red retries too.
      // Tradeoff: a genuinely red gate now costs two runs (up to 2× timeoutMs)
      // before the verdict. Accepted — a false red strands a finished task with its
      // author, while a doubled verdict time only delays the boundary.
      run = await runOne(cmd, args.cwd, args.timeoutMs)
    }
    segments.push(`$ ${cmd}\n${run.output}`.trim())
    if (run.status === 'timeout') {
      segments.push(`${cmd} exceeded ${args.timeoutMs}ms on the final attempt (one automatic retry included).`)
      return { result: 'timeout', output: tail(segments.join('\n')), commandsRun }
    }
    if (run.status === 'fail') return { result: 'red', output: tail(segments.join('\n')), commandsRun }
  }
  return { result: 'green', output: tail(segments.join('\n')), commandsRun }
}
