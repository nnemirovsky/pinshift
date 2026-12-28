<p align="center"><img src="docs/img/logo.svg" width="96" height="96" alt="pinshift logo"></p>
<h1 align="center">pinshift</h1>
<p align="center"><b>Mark up the live page. Your agent fixes it.</b></p>

Review a deployed web UI in your own browser and hand the notes straight to the coding agent that can fix them.

Open a review link on staging. Pin a comment on a button, retype a heading, nudge a margin and watch it move, drag a card somewhere else. Send the lot. The notes land in the agent session that built the page, with enough about each element to find it in the code. When the agent reports a fix, the pin on your page turns green, and pinshift tells you whether the page you are looking at already has it.

![Tweaking a heading: the changes are a preview on the reviewer's screen](docs/img/tweak.png)

It works in any browser, Safari and iPhone included, because the overlay is a script on the page and not a browser extension. It is self-hosted: one small Node service, one script tag.

## How it fits together

```
 reviewer's browser                 pinshift service                coding agent
+--------------------+   notes    +-------------------+   wake    +----------------------+
| your site          | ---------> | SQLite, HTTP, SSE | --------> | T3 Code, codecast    |
|  + overlay script  | <--------- | MCP at /mcp       | <-------- | Claude Code, Codex   |
+--------------------+   status   +-------------------+   tools   +----------------------+
```

- **The overlay** is loaded by one script tag. It draws inside a closed shadow root, changes nothing in the page for good, and does nothing at all for a visitor who did not arrive through a review link.
- **The service** stores notes and screenshots, routes each round to a session, and serves the agent side as MCP tools and as a command line.
- **The agent** lists the notes, claims one, fixes it, and resolves it with a summary and a commit.

## What a reviewer can do

| Tool | What it makes |
|---|---|
| Comment | A note pinned to an element, with a picture of it. Shift-click adds more elements to the same note. |
| Tweak | Exact changes: text retyped in place, spacing, type, colours and box values previewed live, with before and after. |
| Move | A drag, a resize or a new place among siblings, as a request and not as pixels to paste. |
| Region | A rectangle over an area that is no single element. |
| Screen | An overview note about everything in view, with no element picked. It records which part of the page was on screen. |
| Notes | Everything on this page or all pages, what waits to be sent, what waits to be checked. |

Previews never write to the page's markup or inline styles. They are held animations and constructed stylesheets, so the site's own code keeps running untouched and everything is gone on reload.

![A comment pinned to a button, with the element it points at outlined](docs/img/comment.png)

![A note about the whole screen: the frame shows what it covers](docs/img/screen.png)

Notes stay drafts until you send them. The Notes panel lists them and shows which agent session the round goes to.

![The Notes panel: three drafts and the session they will be delivered to](docs/img/notes.png)

When the agent resolves a note, its thread shows what was done and whether the page in front of you already has the change.

![A fixed note: what the agent did, and whether this page has it yet](docs/img/thread.png)

The overlay collapses to a small round handle that can be dragged anywhere, and hides completely with `Control+Shift+.` (configurable). On a phone the tools are a bottom sheet, and a two-finger double tap brings a hidden overlay back.

<img src="docs/img/phone.png" alt="The tools as a bottom sheet on a phone" width="320">

## Quick start

Needs Node 24 or newer.

```sh
npm install -g https://github.com/nnemirovsky/pinshift/releases/latest/download/pinshift.tgz
pinshift serve                                  # http://127.0.0.1:7467
pinshift site add shop --origin http://localhost:3000 --repo .
```

That installs the built package of the newest release. `npm install -g github:nnemirovsky/pinshift` does not work: for a global install npm builds a git package without its build tools. To install from a checkout, pack it first: `npm ci && npm pack && npm install -g ./pinshift-*.tgz`.

`site add` prints the tag. Put it in the layout your pages share:

```html
<script src="http://127.0.0.1:7467/pinshift.js" data-site="<site id>" async></script>
```

Then, from the agent session that works on the site:

```sh
pinshift attach shop --url http://localhost:3000/cart
```

That prints a review link. Open it, leave notes, press Send. In the session:

```sh
pinshift list
pinshift get n_...
pinshift claim n_...
pinshift resolve n_... -m "Made the button full width." --commit a41f9c2
```

For a deployed site the service has to be reachable from the reviewer's browser over https. Put it on a private address (`tailscale serve`, a VPN) and start it with `--public-url`.

## Agents

The same eight operations exist as MCP tools (`pinshift_list`, `pinshift_get`, `pinshift_claim`, `pinshift_release`, `pinshift_reply`, `pinshift_resolve`, `pinshift_wait`, `pinshift_attach`) and as commands.

| Agent | Setup |
|---|---|
| Claude Code | `claude plugin marketplace add nnemirovsky/pinshift`, then `claude plugin install pinshift@pinshift`. Brings the tools, two skills and the wake-up monitor. |
| Codex and other agents that read skill files | `pinshift init` copies the skills into `.claude/skills` and `.agents/skills`. Register `pinshift mcp` as a stdio MCP server, or use the commands. |
| Anything that speaks MCP over HTTP | `POST <service>/mcp` with an agent token. The server also serves the skills as resources (the MCP skills extension), for clients that read them. |
| A gateway in front of several MCP servers | Register `/mcp` once there. The session is passed in the `x-pinshift-session` header or as the `session` argument of each tool. |

Two skills teach an agent the job: `review` (hand over a link, get woken, work through a round) and `setup` (put pinshift on a site, for the project's framework, CSP and hosting).

## How a session gets woken

A reviewer sends a round minutes or hours after getting the link. What brings the session back depends on where it runs.

| Session | How |
|---|---|
| T3 Code | The service sends a message into the thread through the `t3` command. See [docs/t3.md](docs/t3.md). |
| codecast | The service sends a message through codecast's API. A codecast mod also shows the notes inside codecast. See [docs/codecast.md](docs/codecast.md). |
| Claude Code | The session picks its notes up itself: a plugin monitor running `pinshift watch` by default, a channel when started with one, or `pinshift wait` in the background. See [docs/claude-code.md](docs/claude-code.md). |
| Anything else | `pinshift_wait`, or list when told. |

A wake-up carries the site, the round, and each note's number, kind, page path and id. It never carries what the reviewer wrote or anything from the page. The agent reads that through `pinshift_get`, inside a block marked as untrusted data.

## Live sites

On a site with real users, register it with `--mode production`. Then:

- the review token lives 8 hours and only in the one tab,
- nothing reaches an agent until the reviewer confirms it on a page served by the service itself, which scripts on the reviewed page cannot reach,
- no screenshots are taken unless the reviewer adds one.

And decide who gets the tag: staff only, a second hostname behind Cloudflare Access for sites without a login, or no tag at all with `pinshift proxy` or `pinshift bookmarklet`. The `setup` skill walks through each, and [skills/setup/references/production.md](skills/setup/references/production.md) has the details.

## Security model in short

- Reviewer text and page text are data. Tool answers fence them with a random marker, and wake-ups leave them out entirely.
- Tokens are scoped: a reviewer token works for one site, and an agent never sees a draft, only what the reviewer sent.
- The overlay never evaluates text from the service, builds its interface without HTML strings, and runs under a strict Content-Security-Policy with Trusted Types.
- Screenshots are drawn in the browser from a copy of the element. Typed input values are left out, and images from other origins are replaced by grey boxes.
- The one exception is the screenshot of a whole-screen note: real pixels of the tab, taken through the browser's own sharing prompt, only when the reviewer clicks for it, and only where the browser can share the single tab.
- The codecast token and other secrets stay in the service. Nothing but a site id and the service's address goes into a site.

Report a vulnerability through the private form linked in [SECURITY.md](SECURITY.md).

## Status

Version 0.1. What has been run:

- The overlay in WebKit and Chromium against a real service: comment, tweak, move, region, a whole-screen note, send, fix, accept, reopen, hide, a live site with confirmation, a phone, and a page with a strict CSP (`npm run test:e2e`).
- The service, MCP server, command line, adapters, proxy and codecast mod against fakes (`npm test`).

What has not been run yet: a real codecast or T3 Code receiving a wake-up, the codecast mod inside codecast, the Claude Code plugin monitor and channel inside a real session, the proxy in front of a real site, the tab screenshot of a whole-screen note (headless browsers cannot share a tab), and Safari on a real iPhone. The docs for each say so too.

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:e2e        # needs: npx playwright-core install webkit chromium
npm run serve
```

The code is TypeScript that Node runs directly. `src/shared` is the contract, `src/server` the service, `src/overlay` the browser bundle (built with esbuild into `dist/pinshift.js`), `src/mcp` and `src/cli` the agent side, `src/adapters` the wake-ups, `src/proxy` the injecting proxy, `mod/codecast` the codecast mod, `skills` the agent skills.

## Credits

The idea of previewing a style change as a held animation, so that the page's own markup stays untouched, comes from [Tack](https://github.com/Dkibkalo/tack) (MIT), as does the order in which a note looks for its element again.

## License

[MIT](LICENSE)
