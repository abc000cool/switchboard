// Promise-chain mutex for the one hub clone. performSync and performRevert both run
// checkout -B / merge / commit / build gate / push sequences in the same working
// tree, so two concurrent calls interleave: the second call's checkout resets local
// live while the first call's gate is still running, and the first call's push then
// publishes an un-gated candidate. Every git-touching operation (including the
// post-green listTree/tipOf/refreshContracts refresh) goes through one lock so the
// build-gate invariant — nothing lands on live un-gated — holds under concurrency.
// Read-only timers (divergence rev-list/rev-parse) stay outside the lock.

export type GitLock = <T>(fn: () => Promise<T>) => Promise<T>

export function createGitLock(): GitLock {
  let chain: Promise<unknown> = Promise.resolve()
  return function withGitLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn)
    // The chain never rejects: a failed operation must not wedge the lock.
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
