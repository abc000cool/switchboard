# Contributing to Switchboard

Thanks for helping. Bug reports, docs fixes and code are all welcome.

- **Found a bug?** [Open an issue](https://github.com/abc000cool/switchboard/issues/new/choose).
- **Have a question or an idea?** Start a [discussion](https://github.com/abc000cool/switchboard/discussions).
- **Found a security problem?** Follow [SECURITY.md](SECURITY.md). Please do not open a public issue.
- **Planning a big change?** Open an issue first, so we can agree on the approach before you write it.

By taking part you agree to follow the [code of conduct](CODE_OF_CONDUCT.md).

## Set up

You need git and Node 22.13 or newer. macOS and Linux are tested. Windows is not yet, and
help there is welcome.

```bash
git clone https://github.com/<you>/switchboard.git   # your fork
cd switchboard
npm run setup      # installs the root tools, hub/ and cli/
npm run build
npm run demo       # a full demo from your working copy; stop it with: npm run demo -- --stop
```

`hub/` and `cli/` are separate npm packages with their own lockfiles. The root
`package.json` only has shortcuts and the formatter.

## Check your change

```bash
npm run check      # formatting, types and all tests: what CI runs
```

While you work, it is quicker to run one part:

| Command | What it does |
| --- | --- |
| `npm run format` | Formats the code with Biome |
| `npm run typecheck` | Type checks both packages |
| `cd hub && npm test` | Hub unit tests, about a minute |
| `cd hub && npm run test:integration` | The full loop against a local git repo, a few seconds |
| `cd cli && npm test` | Builds the CLI, then tests the built files |
| `cd hub && npx tsx --test test/sync.test.ts` | One test file |

No test needs the network, a model key or a coding agent. Two extra suites do need more and
are not in CI: `npm run test:drawer` and
`npm run test:control` in `hub/` need Playwright, and
`cd hub && node scripts/e2e-live.mjs` runs two real Claude Code sessions, which uses your
account.

## Commit the built files

Two build outputs are committed on purpose, so a fresh clone works without a build. CI fails
if they do not match the source.

| If you change | Run | Commit |
| --- | --- | --- |
| `cli/src/` | `cd cli && npm run build` | `cli/dist/` |
| `hub/board/src/` | `cd hub && npm run build:board` | `hub/board/dist/` |

`hub/dist/` is not committed.

## Rules that matter here

1. **Identity comes from the credential.** Never decide who is calling from a field in the
   request body. Several serious bugs here came from breaking this rule. If you touch
   sessions, clones, prompts or the board, ask: does this let someone act as someone else?
2. **Hooks fail open.** If the hub is slow, down or confused, the agent carries on. A hook
   must never block someone's work because of our bug.
3. **Nothing slow on the fast path.** The code that decides whether an edit may go ahead
   does no disk, network or model work.
4. **Tell agents facts, not orders.** Text sent to an agent says what is true. It does not
   say "you must" or "please". A test checks this.
5. **No secrets in committed files.** `switchboard init` writes files people commit.
6. **Keep the hub free of runtime dependencies.** Libraries are bundled at build time, so
   add them to `devDependencies`.

[ARCHITECTURE.md](ARCHITECTURE.md) explains the reasons. In code comments, "spec §N" means a
section of [docs/SPEC.md](docs/SPEC.md).

## Good places to start

- Issues labelled [good first issue](https://github.com/abc000cool/switchboard/labels/good%20first%20issue).
- Support for another coding agent. [docs/HARNESSES.md](docs/HARNESSES.md) is a step-by-step guide.
- Anything in the docs that confused you. If it confused you, it is a bug.

## Pick an issue

Leave a comment on the issue saying you would like it, and how you plan to fix it. We will assign
it to you, so two people do not write the same fix. If someone else is already assigned, pick
another one. An issue with no news for ten days may go to someone else.

## Open a pull request

1. Branch from `main`, and keep the pull request to one topic.
2. Add a test for a change in behaviour. For a bug fix, the test should fail without the fix.
3. Update the docs if you change a flag, a command, a default or a message.
4. Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) if users will notice.
5. Say what you changed, why, and how you checked it.

Two things you will see on your first pull request:

- The checks wait until a maintainer has read the change and started them.
- The Vercel check fails with "Authorization required". It is about previews of the website, not
  your change, and it does not block merging.

If you used an AI agent to write the change, that is fine. Read it and test it before you
send it, because you are the one answering for it.

Your contribution is licensed under the [MIT license](LICENSE), like the rest of the project.
