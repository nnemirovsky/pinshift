<p align="center"><img src="docs/img/logo.svg" width="96" height="96" alt="pinshift logo"></p>
<h1 align="center">pinshift</h1>
<p align="center"><b>Mark up the live page. Your agent fixes it.</b></p>

Your coding agent shipped the page. You open it, and the button is too narrow, the heading says the wrong thing and the card sits too low. With pinshift you fix that where you see it: click the button and say what you want, retype the heading, drag the card up. Press Send, and the notes land in the agent session that built the page, each with enough about its element to find it in the code.

![Tweaking a heading: the changes are a preview on the reviewer's screen](docs/img/tweak.png)

- **Point at it.** A note is pinned to an element and carries its text, its styles and a picture of it, so the agent knows which button you mean.
- **Or just change it.** Retype text in place, try spacing, type and colours live, drag things to a new spot. The agent gets the exact before and after.
- **Only you see it.** Sign in once on your own site and every page gets a small handle. Every other visitor gets the page exactly as it was.
- **Nothing to install in the browser.** The overlay is a script on the page, made for Safari and a phone as much as for Chrome on a desktop.
- **You see the fix arrive.** When the agent reports a fix, the pin on your page turns green, and pinshift tells you whether the page in front of you already has it.
- **Yours to run.** One small Node service on your machine keeps the notes, and a gateway on your site lets you in. MIT licensed.

It works with Claude Code, Codex, T3 Code, codecast and anything else that speaks MCP.

## What you can do on a page

| Tool | What it makes |
|---|---|
| Comment | A note pinned to an element, with a picture of it. Shift-click adds more elements to the same note. |
| Tweak | Exact changes: text retyped in place, spacing, type, colours and box values previewed live, with before and after. |
| Move | A drag, a resize or a new place among siblings, as a request and not as pixels to paste. |
| Region | A rectangle over an area that is no single element. |
| Screen | An overview note about everything in view, with no element picked. It records which part of the page was on screen. |
| Notes | Everything on this page or all pages, what waits to be sent, what waits to be checked. |

Notes stay drafts until you send them. Previews never write to the page's markup or inline styles. They are held animations and constructed stylesheets, so the site's own code keeps running untouched and everything is gone on reload.

The overlay collapses to a small round handle that can be dragged anywhere, and hides completely with `Control+Shift+.` (configurable). On a phone the tools are a bottom sheet, and a two-finger double tap brings a hidden overlay back.

<details>
<summary>More screenshots</summary>

A comment pinned to a button, with the element it points at outlined:

![A comment pinned to a button, with the element it points at outlined](docs/img/comment.png)

A note about the whole screen. The frame shows what it covers:

![A note about the whole screen: the frame shows what it covers](docs/img/screen.png)

The Notes panel, with three drafts and the session they will be delivered to:

![The Notes panel: three drafts and the session they will be delivered to](docs/img/notes.png)

A fixed note: what the agent did, and whether this page has it yet:

![A fixed note: what the agent did, and whether this page has it yet](docs/img/thread.png)

The tools as a bottom sheet on a phone:

<img src="docs/img/phone.png" alt="The tools as a bottom sheet on a phone" width="320">

</details>

## Set it up

### Let your agent do it

Paste this into the coding agent that works on your site:

```text
Set up pinshift for this project: https://github.com/nnemirovsky/pinshift. Read its setup guide at https://raw.githubusercontent.com/nnemirovsky/pinshift/main/skills/setup/SKILL.md (the files it mentions are in the references folder next to it) and follow it: install the pinshift command, start or find the service, register this site, put the overlay on it, and wire yourself up so that review notes reach you. Go ahead with everything that stays on this machine. Ask me before you install a system service or touch my hosting, DNS or Cloudflare account.
```

The agent follows the setup guide in this repository. What stays on your machine it does by itself, and it asks before anything beyond it, such as a Cloudflare Access application for a site on the web.

### Or by hand

This is the short way, with a site on your own machine. Needs Node 22.18 or newer.

**1. Install the command and start the service.**

```sh
npm install -g https://github.com/nnemirovsky/pinshift/releases/latest/download/pinshift.tgz
pinshift serve                                  # http://127.0.0.1:7467
```

That installs the built package of the newest release. `npm install -g github:nnemirovsky/pinshift` does not work: for a global install npm builds a git package without its build tools. To install from a checkout, pack it first: `npm ci && npm pack && npm install -g ./pinshift-*.tgz`.

**2. Register your site.**

```sh
pinshift site add shop --origin http://localhost:3000 --repo .
```

It prints a tag. Put it in the layout your pages share:

```html
<script src="http://127.0.0.1:7467/pinshift.js" data-site="<site id>" async></script>
```

**3. Connect your agent.** For Claude Code, one command adds this repository as a marketplace and installs the plugin from it:

```sh
claude plugin install pinshift --marketplace nnemirovsky/pinshift
```

Inside a session the same line works as `/plugin install pinshift --marketplace nnemirovsky/pinshift`. It needs Claude Code 2.1.292 or newer. On an older one, run `claude plugin marketplace add nnemirovsky/pinshift` and then `claude plugin install pinshift@pinshift`. For every other agent, see [Agents](#agents).

**4. Review.** From the agent session that works on the site:

```sh
pinshift attach shop --url http://localhost:3000/cart
```

That prints a review link. Open it, leave notes, press Send. The agent then works through them:

```sh
pinshift list
pinshift get n_...
pinshift claim n_...
pinshift resolve n_... -m "Made the button full width." --commit a41f9c2
```

### A site on the web

Sign in once at `https://example.com/_pinshift/`, and from then on every page of the site has the handle, in that browser. This works the same on staging and on a live site.

For a site behind Cloudflare it takes four things, all described in [skills/setup/references/gateway.md](skills/setup/references/gateway.md):

1. A Cloudflare Access application that covers only the path `/_pinshift`, with the people who may review.
2. A Cloudflare Tunnel from the machine pinshift runs on, with no public address.
3. A Workers VPC service on that tunnel, to `127.0.0.1:7467`.
4. The gateway Worker, written by one command:

```sh
pinshift site add shop --origin https://example.com --mode production --repo .
pinshift token create --kind gateway --name shop --site shop
pinshift gateway init ./pinshift-gateway --host example.com=shop --team <team> --aud <AUD> --vpc-service <id> --front
cd pinshift-gateway && npx wrangler deploy && npx wrangler secret put PINSHIFT_TOKEN
```

With `--front` the Worker stands in front of the site and the site does not change. On the Workers Free plan set its route to fail open, as the guide says. Without it, the site's own Worker calls the gateway through a service binding.

Not on Cloudflare, or the site has its own login? `import { createGateway } from 'pinshift/gateway'` is the same thing as one function on the standard `Request` and `Response`, with your own check of who is signed in.

When a site can do neither, there are **review links**: the page loads the overlay from the service, and a secret link turns it on. The reviewer's browser then has to reach the service itself, over https. See [skills/setup/references/production.md](skills/setup/references/production.md).

## How it fits together

```
 reviewer's browser        your site               pinshift service           coding agent
+------------------+     +--------------------+     +-------------------+     +--------------------+
| a page           | --> | /_pinshift gateway | --> | SQLite, HTTP, SSE | --> | T3 Code, codecast  |
|  + overlay       | <-- | checks the sign-in | <-- | MCP at /mcp       | <-- | Claude Code, Codex |
+------------------+     +--------------------+     +-------------------+     +--------------------+
```

- **The overlay** is one script. It draws inside a closed shadow root and changes nothing in the page for good. It is put on the page only for people who signed in as reviewers. Everybody else gets the page exactly as it was.
- **The gateway** runs on the site, under `/_pinshift`. It checks who is signed in (Cloudflare Access, or the site's own login), and passes the overlay's calls on. The browser never talks to the service and never holds a key.
- **The service** listens on your machine only. It stores notes and screenshots, routes each round to a session, and serves the agent side as MCP tools and as a command line.
- **The agent** lists the notes, claims one, fixes it, and resolves it with a summary and a commit.

## Agents

The same eight operations exist as MCP tools (`pinshift_list`, `pinshift_get`, `pinshift_claim`, `pinshift_release`, `pinshift_reply`, `pinshift_resolve`, `pinshift_wait`, `pinshift_attach`) and as commands.

| Agent | Setup |
|---|---|
| Claude Code | `claude plugin install pinshift --marketplace nnemirovsky/pinshift`. Brings the tools, two skills and the wake-up monitor. |
| Codex and other agents that read skill files | `pinshift init` copies the skills into `.claude/skills` and `.agents/skills`. Register `pinshift mcp` as a stdio MCP server, or use the commands. |
| Anything that speaks MCP over HTTP | `POST <service>/mcp` with an agent token. The server also serves the skills as resources (the MCP skills extension), for clients that read them. |
| A gateway in front of several MCP servers | Register `/mcp` once there. The session is passed in the `x-pinshift-session` header or as the `session` argument of each tool. |

Two skills teach an agent the job: `review` (hand over the address, get woken, work through a round) and `setup` (put pinshift on a site, behind its own sign-in).

## How a session gets woken

A reviewer sends a round minutes or hours after the agent is done. What brings the session back depends on where it runs.

| Session | How |
|---|---|
| T3 Code | The service sends a message into the thread through the `t3` command. See [docs/t3.md](docs/t3.md). |
| codecast | The service sends a message through the `cast` command, or codecast's API. A codecast mod also shows the notes inside codecast. See [docs/codecast.md](docs/codecast.md). |
| Claude Code | The session picks its notes up itself: a plugin monitor running `pinshift watch` by default, a channel when started with one, or `pinshift wait` in the background. See [docs/claude-code.md](docs/claude-code.md). |
| Anything else | `pinshift_wait`, or list when told. |

A wake-up carries the site, the round, and each note's number, kind, page path and id. It never carries what the reviewer wrote or anything from the page. The agent reads that through `pinshift_get`, inside a block marked as untrusted data.

## Live sites

Register a site with real users with `--mode production`. The overlay then says "Live site", and takes no screenshots unless the reviewer adds one.

Behind a sign-in, sending goes straight to the agent. With review links on a production site, nothing reaches an agent until the reviewer confirms it on a page served by the service itself. [skills/setup/references/production.md](skills/setup/references/production.md) has the details.

## Security model in short

- Reviewer text and page text are data. Tool answers fence them with a random marker, and wake-ups leave them out entirely.
- The gateway checks the signature, audience, issuer and expiry of the login itself, takes changes only from pages of the same origin, passes on only the calls the overlay makes, and never forwards a cookie.
- A hostile script on the reviewed page can act as the reviewer while a signed-in reviewer has the page open, because it runs on the same origin. The agent reads note text as untrusted data. For a site where that is not enough, review links in production mode add a confirmation such a script cannot reach.
- Tokens are scoped: a gateway or reviewer token can only do what a reviewer can, and an agent never sees a draft, only what the reviewer sent.
- The overlay never evaluates text from the service, builds its interface without HTML strings, and runs under a strict Content-Security-Policy with Trusted Types.
- Screenshots are drawn in the browser from a copy of the element. Typed input values are left out, and images from other origins are replaced by grey boxes.
- The one exception is the screenshot of a whole-screen note: real pixels of the tab, taken through the browser's own sharing prompt, only when the reviewer clicks for it, and only where the browser can share the single tab.
- The gateway token is a server-side secret of the gateway. The codecast token and other secrets stay in the service. Nothing but a site id reaches a page.

Report a vulnerability through the private form linked in [SECURITY.md](SECURITY.md).

## Status

Version 0.2. What has been run:

- The overlay in WebKit and Chromium against a real service: comment, tweak, move, region, a whole-screen note, send, fix, accept, reopen, hide, a live site with confirmation, a live site behind a sign-in, a phone, and a page with a strict CSP (`npm run test:e2e`).
- The service, gateway, MCP server, command line, adapters, proxy and codecast mod against fakes (`npm test`), on Node 22.18 and Node 24.
- A codecast session woken by a real round.
- The setup prompt above, once: a new Claude Code session without the plugin, in a two-page static site on localhost, on a machine that had the command already. It read the guide, started a service, registered the site, added the overlay to both pages and attached itself. The overlay then loaded through its review link in Chromium and WebKit.
- The one-step plugin install, with Claude Code 2.1.355.

What has not been run yet: the setup prompt on a machine without the command, for a site on the web, or with an agent other than Claude Code, a real T3 Code receiving a wake-up, the codecast mod inside codecast, the Claude Code plugin monitor and channel inside a real session, the proxy in front of a real site, the tab screenshot of a whole-screen note (headless browsers cannot share a tab), and Safari on a real iPhone. The docs for each say so too.

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:e2e        # needs: npx playwright-core install webkit chromium
npm run serve
```

The code is TypeScript that Node runs directly. `src/shared` is the contract, `src/server` the service, `src/gateway` the part that runs on the reviewed site, `src/overlay` the browser bundle (built with esbuild into `dist/pinshift.js`), `src/mcp` and `src/cli` the agent side, `src/adapters` the wake-ups, `src/proxy` the injecting proxy, `mod/codecast` the codecast mod, `skills` the agent skills.

## Credits

The idea of previewing a style change as a held animation, so that the page's own markup stays untouched, comes from [Tack](https://github.com/Dkibkalo/tack) (MIT), as does the order in which a note looks for its element again.

## License

[MIT](LICENSE)
