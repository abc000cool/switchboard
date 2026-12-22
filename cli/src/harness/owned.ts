/** Ownership by command content: an entry that invokes our hook bundle is ours.
 *  A foreign hook that only happens to be named `switchboard-*` is not. */
export function ownedBySwitchboard(entry: unknown): boolean {
  return JSON.stringify(entry).includes('.switchboard/hook.mjs')
}
