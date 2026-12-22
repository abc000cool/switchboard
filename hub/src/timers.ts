// The hub's periodic work runs with nobody to catch what it throws: an exception out of a
// setInterval callback, or a rejection nobody awaited, ends the process, and with it every
// clone's enforcement. One bad record is not worth that, so each piece of timed work runs
// in here and a failure costs that piece, that tick.

/**
 * Run `fn` and keep whatever it throws or rejects with. Stated once per distinct failure:
 * a broken record fails identically on every tick, and a line every five seconds would
 * bury the first one.
 */
export function createGuard(log: (line: string) => void = console.error) {
  const stated = new Set<string>()
  const report = (what: string, err: unknown): void => {
    const line = `[hub] ${what} failed: ${err instanceof Error ? err.message : String(err)}`
    if (stated.has(line) || stated.size > 200) return
    stated.add(line)
    log(line)
  }
  return (what: string, fn: () => unknown): void => {
    try {
      const result = fn()
      if (result instanceof Promise) result.catch((err: unknown) => report(what, err))
    } catch (err) {
      report(what, err)
    }
  }
}
