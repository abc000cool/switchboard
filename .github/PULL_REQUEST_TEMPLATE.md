## What changes, and why

<!-- One or two sentences. Link the issue if there is one: "Fixes #123". -->

## How you checked it

<!-- The commands you ran, or what you did by hand. Screenshots help for board and website changes. -->

## Checklist

- [ ] Typecheck and tests pass in each package I touched (`hub/`, `cli/`).
- [ ] I added or updated a test for any change in behaviour.
- [ ] I rebuilt and committed the bundles if I changed `cli/src` (`npm run build`) or `hub/board/src` (`npm run build:board`).
- [ ] I updated the docs if a flag, command, default or message changed.
- [ ] If this touches sessions, clones, prompts or the board: identity still comes from the authenticated credential, never from the request body.
