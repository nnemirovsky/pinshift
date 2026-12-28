# Contributing

Thanks for looking at `pinshift`. This covers the dev loop, the tests and how changes land.

## Dev loop

Needs Node 22.18 or newer. The code is TypeScript that Node runs directly, so there is no build step for the service or the command.

```sh
npm install
npm run serve                 # the service on http://127.0.0.1:7467, from source
node bin/pinshift.js status   # the command, from source
npm run build:overlay         # the browser bundle, dist/pinshift.js
```

`e2e/site/index.html` is a small demo page to review. The overlay lives in `src/overlay` and has its own `tsconfig.json`, because it is the only code that runs in a browser.

To try the Claude Code plugin from the checkout: `claude --plugin-dir .`.

## Tests

```sh
npm run typecheck             # the service, the overlay and the browser tests
npm test                      # unit tests against a real service with fake adapters
npm run test:e2e              # the overlay in WebKit and Chromium
claude plugin validate .      # the plugin manifest and skills
```

The browser tests need the engines once: `npx playwright-core install --with-deps webkit chromium`. CI takes them from Playwright's container image instead, the one for the `playwright-core` version in the lockfile. A test that runs longer than a minute fails with its name.

CI runs all four on every PR, as the jobs `test`, `browsers` and `plugin`.

Tests never talk to a real codecast, T3 Code or Claude Code. A change to an adapter or to a wake-up path comes with a test against a fake, and says in its PR what was tried by hand.

`node scripts/screenshots.mjs` retakes the pictures in `docs/img` from the real overlay. Run it when the overlay's look changes.

## Pull requests

- Open a PR against `main`. Direct pushes are blocked.
- CI must be green and every review thread resolved before a PR can merge.
- PRs are squash-merged, and the PR title becomes the commit subject, so write it as a commit message.

## Commits

Scoped conventional commits with a lowercase description:

```
feat(scope): add the thing
fix(scope): stop doing the wrong thing
```

## Releases

Set the same version in `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `.codex-plugin/plugin.json`, merge that, then push the tag `v<version>`. The `release` workflow refuses a tag that disagrees with them, builds the package, attaches it to a GitHub release as `pinshift.tgz` and publishes the same file to npm.

npm accepts it from the workflow without a token, because the package names `release.yml` in this repository as its trusted publisher.

That needs a package that exists, so the owner of the npm account publishes one version by hand, once. Make it a pre-release, right before a real release: npm drops a new trusted publisher that no release has used within two days.

```sh
npm login
npm version 0.2.1-rc.0 --no-git-tag-version   # do not commit this
npm publish --access public --tag next
npm trust github pinshift --repo nnemirovsky/pinshift --file release.yml --allow-publish
git restore package.json package-lock.json
```
