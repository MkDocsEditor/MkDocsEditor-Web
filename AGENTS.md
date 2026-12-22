# AGENTS.md

Notes for AI coding agents working on this repository. `README.md` has the features, the setup and the design; read its
section "Development" first: the layers of the code, the design system and the end-to-end tests are described there, not
here.

## Before you commit

```sh
npm run format      # Prettier, writes the files
npm run lint        # ESLint (with types, it takes a while), Stylelint, unused code, import cycles, copied code
npm run type-check
npm run test:unit
npm run test:e2e    # needs Go and git; CI runs it too, split over four machines
```

- After a change in `src/markdown/`, also run `npm run build:preview && npm run check:preview`: the Android app loads the
  renderer as one script, without modules or network. An import of anything else of the app breaks it.
- Fix a finding of the linter. Where a rule is wrong, switch it off for that line only, with the reason in the comment.
- Files, blocks of components and functions have a largest size (`app/size` in `eslint.config.ts`). When one is reached,
  move a part out instead of raising the number, and lower the number when a file shrinks.
- Dependencies have exact versions.

## The rest of the system

- The [backend](https://github.com/MkDocsEditor/MkDocsEditor-Backend) defines the API. Comments that name a file in `docs/`
  mean its `docs/` directory: `sync-protocol.md`, `auth.md`, `offline-resources.md`, `references.md` and more. A change
  of the protocol starts there.
- The Android app follows the same documents and design. Where a comment says that both do the same, keep it that way.
- The end-to-end tests run against the backend's `master`.

## Rules the linter cannot check

- **Never lose text.** What the user typed is in the document session, in IndexedDB or in both until the server has it
  (`src/sync/`). Nothing is written over a stored copy that could not be read or was not merged, and an old record goes
  only once the new one is stored.
- **Never drop an error silently.** Handle a rejected promise or log it with `console.warn('mkdocseditor: …', error)`.
  `void` is only for functions that handle their errors themselves; ESLint accepts it anywhere, so check that.
- **Other tabs and other accounts** use the same IndexedDB and `localStorage`. Data of an account has its owner in the
  key, and only one tab at a time writes the stored copy of a page (`claim`).
- **Offline is normal.** A request can fail or hang at any time; `navigator.onLine` says little, because the wiki is
  often reachable from home only.
- **After an `await`, check that the answer is still wanted:** another page, account or newer request may be current by
  then. Most code counts a `generation` for it.
- **Names for screen readers:** a button with only an icon and a field without a visible label get an `aria-label`. What
  works with the pointer also works with the keyboard.

## Tests

- Unit tests are next to their file (`*.spec.ts`), helpers for them in `src/test/`: a fake sync server, sessions, locks and
  answers of the API. A fixed bug gets a test that fails without the fix.
- The end-to-end tests of a file run in any order and at the same time, and those of one worker share a wiki. Name what a test creates with
  `testName` (`e2e/helpers.ts`), and import `test` and `expect` from `e2e/fixtures.ts`.
- Wait for a state (`expect(…).toBeVisible()`, `vi.waitFor`), not for a time.

## Pull requests

- The title of a merged pull request shows in the app, under Settings → About → Changelog. Write it for people who use
  the wiki: what is different for them, not how it is done.
- Give it a label that fits: `bug`, `enhancement`, `dependencies`, `docker`.
- The jobs `lint`, `type-check`, `unit-tests`, `build`, `docker-build`, `e2e` and `Analyze` are required by name before a
  merge: do not rename them.
- Actions in `.github/workflows/` are pinned to a full commit hash with the version in a comment. The job `workflow-lint`
  checks this.
