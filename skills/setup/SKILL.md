---
name: setup
description: This skill should be used when the user asks to "set up pinshift", "add pinshift to this site", "install the review overlay", "make this project reviewable", "add the pinshift script tag", "let me review production with pinshift", "put pinshift behind Cloudflare Access", or when pinshift tools are missing in a project that wants UI review. Covers running the service, registering a site, adding the overlay tag for the project's framework, the build stamp, Content-Security-Policy, production gating, and wiring agents to the service.
version: 0.1.0
---

# Put pinshift on a site

pinshift has three parts: a small service that stores notes, an overlay loaded on the reviewed site by one script tag, and the agent side (MCP tools or the `pinshift` command). Setting a project up means making all three meet.

The overlay stays out of a page entirely until the visitor arrives through a review link: no element, no request, no listener. An ordinary visitor's browser fetches one cacheable script and nothing else happens.

## 1. Check the service

Run `pinshift status`.

- **It answers.** Note the address it prints and go on.
- **Command not found.** Install it: `npm install -g https://github.com/nnemirovsky/pinshift/releases/latest/download/pinshift.tgz` (Node 24 or newer). Not `npm install -g github:nnemirovsky/pinshift`: a global install from git fails in the build step.
- **Not running.** Start it with `pinshift serve`. For anything longer than a try-out it should run as a service of the machine (systemd user unit, launchd). Ask the user before installing one.

The reviewer's browser has to reach the service, and a page on https can only load it over https. On one machine `http://127.0.0.1:7467` is enough for a site on `localhost`. For a deployed site, put the service behind TLS on a private address (`tailscale serve`, a reverse proxy on a VPN) and start it with `--public-url <that address>`. Do not expose it to the open internet without asking the user: see `references/production.md` for what is and is not protected.

## 2. Register the site

```
pinshift site add <name> --origin <origin> [--origin <origin>]... --repo <path to this checkout>
```

- One site per product, with every origin it is reviewed on: `https://staging.example.com`, `http://localhost:3000`. Preview deployments take one leading wildcard: `https://*.example.pages.dev`.
- `--repo` lets the service tell a reviewer whether the page they look at already contains a fix.
- Add `--mode production` for a site real users are on. Read section 6 first.

`pinshift site ls` shows the site id. The tag needs it.

## 3. Add the tag

```html
<script src="https://pinshift.example/pinshift.js" data-site="<site id>" async></script>
```

Put it in the layout every page shares, at the end of `<body>`. Take the service address and site id from configuration (an environment variable per deployment), and render no tag when they are unset, so production stays untouched until someone decides otherwise.

Where it goes in Next.js, Astro, SvelteKit, Nuxt, Remix, Rails, Django and plain HTML, with the attributes the tag understands: `references/install.md`.

## 4. Stamp the build

Give each deployed page the commit it was built from:

```html
<meta name="pinshift-build" content="<full or short commit sha>">
```

With it, notes record which build the reviewer saw, and a fixed note tells them "reload" or "not deployed yet" instead of looking unfixed. Most hosts expose the commit at build time (`VERCEL_GIT_COMMIT_SHA`, `CF_PAGES_COMMIT_SHA`, `GITHUB_SHA`, `COMMIT_REF` on Netlify). `data-build` on the tag and `window.__PINSHIFT_BUILD__` work too.

## 5. Open the Content-Security-Policy

A site with a CSP has to allow the service's origin in three directives:

```
script-src  https://pinshift.example
connect-src https://pinshift.example
img-src     https://pinshift.example
```

With a nonce-based policy, put the page's nonce on the tag as on any other script. Add these in the same place the project builds its policy, behind the same configuration switch as the tag. Nothing else is needed: the overlay draws inside a closed shadow root with its own styles, uses no inline script, and sets no cookie on the site.

## 6. Decide who may see it on a live site

Staging needs nothing more. For a site with real users, choose with the user, never alone:

| Option | The tag is rendered | Good for |
|---|---|---|
| Staff only | only for signed-in users with a staff or admin role | apps with a login |
| A gated hostname | only on a second hostname behind Cloudflare Access (or another identity proxy) that serves the same deployment | Cloudflare Workers and Pages sites without a login |
| No tag | never. The reviewer uses `pinshift proxy` or a bookmarklet | sites that cannot be changed |

Register such a site with `--mode production`. That changes three things: the review token lives 8 hours and only in the tab, nothing reaches an agent until the reviewer confirms it on a page served by the service itself, and no screenshots are taken unless the reviewer adds one.

How to build each option, and what a production site must never do: `references/production.md`.

## 7. Wire the agents

An agent needs the tools and the two skills.

| Agent | Tools | Skills |
|---|---|---|
| Claude Code | the pinshift plugin (it starts `pinshift mcp`) | the plugin |
| Codex and others that read skill files | `pinshift mcp` as a stdio MCP server, or the service's `/mcp` address | `pinshift init` copies them into `.claude/skills` and `.agents/skills` |
| Agents that read skills over MCP | `pinshift mcp` or `/mcp` | served by the same server |
| No MCP at all | the `pinshift` command | `pinshift init` |

On the machine the service runs on, the command finds the address and an agent token by itself. Anywhere else set `PINSHIFT_URL` and `PINSHIFT_TOKEN`, with a token from `pinshift token create --kind agent --name <what for>`. The secret is printed once: hand it to the user to store, do not write it into a file in the repository.

Waking a session when notes arrive is covered in the `review` skill.

## 8. Try it

1. `pinshift link <site> --url <a page of the site>` prints a review link. Give it to the user, or open it in a browser at hand.
2. The page shows a small round handle. Clicking it opens the tools.
3. Open the same page without the link in a private window: nothing shows, and the network tab has one request for `pinshift.js`.
4. Leave a note and send it. `pinshift list` shows it.

If the handle does not appear: the browser console names a blocked script (CSP), a failed request (the service is not reachable from that browser, or mixed content), or a refused origin (the page's origin is not among the site's origins).

## 9. Leave a trace

Add a few lines to the project's agent instructions (`CLAUDE.md`, `AGENTS.md`): the site name, where the tag and its switch live, and that review links come from `pinshift attach`. The next session should not have to rediscover the setup.

Make the change like any other: on a branch, through the project's normal review. Adding a third-party script tag to a site is a change its owner should see.

## Additional resources

- **`references/install.md`**: the tag in each framework, every attribute, the hotkey, single-page apps, iframes.
- **`references/production.md`**: the three gating options in detail, Cloudflare Access, what production mode protects and what it does not.
