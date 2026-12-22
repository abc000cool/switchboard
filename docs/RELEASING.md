# Releasing

For maintainers. The two packages are released separately, each from its own tag.

| Package | Folder | Tag |
| --- | --- | --- |
| `switchboard-hub` | `hub/` | `hub-v<version>` |
| `switchboard-agent` | `cli/` | `agent-v<version>` |

## Each release

1. In a pull request, set the version without creating a tag:
   `cd hub && npm version <version> --no-git-tag-version` (or `cd cli`).
2. In the same pull request, move the "Unreleased" lines in [CHANGELOG.md](../CHANGELOG.md)
   under the new version and date. For `cli/`, also rebuild and commit `cli/dist`.
3. Merge it once CI is green.
4. Tag the merge commit and push the tag:

   ```bash
   git switch main && git pull
   git tag hub-v2.3.1 && git push origin hub-v2.3.1
   ```

5. Approve the run under Actions. The `Release` workflow tests, builds and publishes.
6. Check the result: `npx switchboard-hub@latest --help`.
7. Create a GitHub release from the tag and paste in the changelog section.

The hub's libraries are bundled into the file we publish. A fix in one of them reaches
users only when we release the hub again, and `npm audit` in a user's project cannot see it.
Run `npm audit` in `hub/` before each release.

## One-time setup

Until this is done, publish by hand with `npm publish` from `hub/` or `cli/`.

1. **On GitHub:** Settings, Environments, New environment, named `npm`. Add yourself as a
   required reviewer. Limit it to tags that match `hub-v*` and `agent-v*`.
2. **On npmjs.com, for each of the two packages:** Settings, Trusted publisher, GitHub
   Actions. Enter user `abc000cool`, repository `switchboard`, workflow `release.yml`,
   environment `npm`, and allow `npm publish`.
3. After one release has worked this way, set each package's publishing access to require
   two-factor authentication and disallow tokens, then delete old publish tokens.

See npm's guide to [trusted publishing](https://docs.npmjs.com/trusted-publishers).
