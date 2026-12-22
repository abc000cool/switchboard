// Maps keyed by strings that arrive from outside: session ids, task ids, tokens, human
// names, paths. On an ordinary object `sessions['constructor']` answers with a function
// nobody stored, and a write to `sessions['__proto__']` replaces the map's prototype
// instead of adding a record. A map with no prototype has neither behaviour, so every
// lookup in the hub is an own-property lookup without each call site saying so.
//
// JSON does not carry the difference: a snapshot or a WAL payload parses back into
// ordinary objects, which is why the restore path and `contract.replaceAll` rebuild
// their maps through here rather than adopting what was parsed.

export function dict<T>(from?: Record<string, T> | null): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, from ?? undefined)
}

/** The strings of a value that claims to be a list of them; anything else is no strings. */
export function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Whether a value is a list holding nothing but strings. */
export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}
