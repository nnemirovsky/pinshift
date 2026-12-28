# Privacy policy

pinshift is software you run yourself. Its service runs on a machine of yours, and there is no hosted version. It collects no telemetry. Nothing is sent to the author or to any third party.

## What it reads

- **In the reviewer's browser**, on a page a reviewer opened through a review link: the element they point at (its tag, classes, text, test id, position, and a source location if the build left one), the page's address and title, the viewport size and browser name, and the styles of an element they tweak. A picture of an element is drawn in the browser when a note is saved. Typed input values are left out of it.
- **On the machine the service runs on**: its own config file, its data directory, and, when a site names a local repository, that repository's commit history, to tell whether a fix is in a build.
- **In an agent session**: the environment variables that name the session (`T3CODE_THREAD_ID`, `CODECAST_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `PINSHIFT_SESSION`), and the current git branch when attaching.

For a visitor who did not open a review link, the overlay script reads nothing and sends nothing.

## What it writes

- The service keeps its database, screenshots and token files in its data directory, `~/.local/share/pinshift` unless configured otherwise, and reads `~/.config/pinshift/config.json`.
- The overlay keeps a review token and its own position in the browser's storage for the reviewed site, under keys that start with `pinshift:`. On a site in production mode the token is kept for the tab only.
- The service sets one cookie, on its own address, for a reviewer who opened a review link.
- `pinshift init` copies two skill folders into `.claude/skills` and `.agents/skills` of a project, or of the home directory with `--global`.

## Where it sends data

- **From the reviewer's browser to your pinshift service**: the notes and pictures described above.
- **From your pinshift service to your coding agent**, when you configure it: a wake-up message through the T3 Code command on the same machine, or through the codecast backend you name. A wake-up holds the site name, note numbers, ids, kinds and page paths. It never holds what a reviewer wrote or text from the page.
- **From your coding agent to whoever provides its model**: whatever the agent reads through pinshift, like anything else it reads. That is between you and that provider.

Nowhere else.

## Contact

Questions go to [GitHub issues](https://github.com/nnemirovsky/pinshift/issues).
