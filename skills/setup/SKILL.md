---
name: setup
description: This skill should be used when the user asks to "set up pinshift", "add pinshift to this site", "install the review overlay", "make this project reviewable", "add the pinshift script tag", "let me review production with pinshift", "put pinshift behind Cloudflare Access", "show pinshift only to me", or when pinshift tools are missing in a project that wants UI review. Covers running the service, registering a site, letting reviewers in through a sign-in on the site itself (Cloudflare Access or its own login), the overlay tag for local development, the build stamp, live sites, and wiring agents to the service.
version: 0.3.0
---

# Put pinshift on a site

pinshift has three parts: a small service that stores notes, an overlay on the reviewed site, and the agent side (MCP tools or the `pinshift` command). Setting a project up means making all three meet.

How a reviewer gets the overlay is the one real choice:

| Access | How it works | For |
|---|---|---|
| `login`, the default | The reviewer signs in once at `https://<site>/_pinshift/`, through Cloudflare Access or the site's own login. Every page then carries the overlay for them, and for nobody else. The site passes the notes on. | Any site on the web: staging, live, an app, a marketing site |
| `link` | The page loads the overlay from the service, and a secret review link turns it on. The reviewer's browser has to reach the service. | A site on `localhost`, or one that cannot check a sign-in |

Take `login` unless the site runs on the reviewer's own machine. Do not offer review links, a VPN address or a copy of the site first: with a sign-in none of them is needed.

## 1. Check the service

Run `pinshift status`.

- **It answers.** Note the address it prints and go on.
- **Command not found.** Install it: `npm install -g pinshift` (Node 22.18 or newer). Not `npm install -g github:nnemirovsky/pinshift`: a global install from git fails in the build step.
- **Not running.** Start it with `pinshift serve`. For anything longer than a try-out it should run as a service of the machine (systemd user unit, launchd). Ask the user before installing one.

It listens on `127.0.0.1:7467` and can stay there. The site reaches it through a private tunnel, never the reviewer's browser.

## 2. Register the site

```
pinshift site add <name> --origin <origin> [--origin <origin>]... --repo <path to this checkout>
```

- One site per product, with every origin it is reviewed on: `https://example.com`, `https://staging.example.com`, `http://localhost:3000`. Preview deployments take one leading wildcard: `https://*.example.pages.dev`.
- `--repo` lets the service tell a reviewer whether the page they look at already contains a fix.
- `--mode production` for a site real users are on: the overlay says "Live site" and takes no screenshots by itself.
- `--access` is `login` by default, and `link` when every origin is on this machine. A `login` site that also lists a localhost origin is reviewed by link there: `pinshift link <site> --url http://localhost:3000/` and the tag from step 3.
- `--deliver t3`, only when the user works in T3 Code and wants it: each round starts a new thread in its own worktree, and so an agent. `--t3-threads on` also lets reviewers pick any open thread, and shows them the titles. `docs/t3.md` in the pinshift repository has the details.

`pinshift site ls` shows the site id.

## 3. Let reviewers in

**On the web: a gateway.** Follow `references/gateway.md`. In short, for a site behind Cloudflare: an Access application that covers only `/_pinshift`, a tunnel from the machine of the service, and a small Worker that `pinshift gateway init` writes. The Worker can stand in front of the site, so the site does not change, or behind the site's own Worker. For any other site, `pinshift/gateway` does the same job with the site's own login.

Creating an Access application, a tunnel or a Worker changes the user's account: say what you will create and get their yes. If you cannot reach the account, give the user the list from `references/gateway.md`.

**On localhost: the tag.** `pinshift site add` prints it. Put it at the end of `<body>` in the layout every page shares, only in development:

```html
<script src="http://127.0.0.1:7467/pinshift.js" data-site="<site id>" async></script>
```

Where it goes in each framework, and every attribute: `references/install.md`.

## 4. Stamp the build

Give each deployed page the commit it was built from:

```html
<meta name="pinshift-build" content="<full or short commit sha>">
```

With it, notes record which build the reviewer saw, and a fixed note tells them "reload" or "not deployed yet" instead of looking unfixed. Most hosts expose the commit at build time (`VERCEL_GIT_COMMIT_SHA`, `CF_PAGES_COMMIT_SHA`, `GITHUB_SHA`, `COMMIT_REF` on Netlify). `window.__PINSHIFT_BUILD__` works too.

## 5. Content-Security-Policy

Behind a gateway everything comes from the site's own origin, so a policy with `'self'` in `script-src`, `connect-src` and `img-src` needs no change. With review links the service's origin has to be allowed in those three: `references/install.md`.

## 6. A live site

Read `references/production.md` before touching one. The sign-in decides who gets the overlay, and only the path `/_pinshift` is behind it: never the pages visitors use.

## 7. Wire the agents

An agent needs the tools and the two skills.

| Agent | Tools | Skills |
|---|---|---|
| Claude Code | the pinshift plugin (it starts `pinshift mcp`): `claude plugin install pinshift --marketplace nnemirovsky/pinshift` | the plugin |
| Codex and others that read skill files | `pinshift mcp` as a stdio MCP server, or the service's `/mcp` address | `pinshift init` copies them into `.claude/skills` and `.agents/skills` |
| Agents that read skills over MCP | `pinshift mcp` or `/mcp` | served by the same server |
| No MCP at all | the `pinshift` command | `pinshift init` |

On the machine the service runs on, the command finds the address and an agent token by itself. Anywhere else set `PINSHIFT_URL` and `PINSHIFT_TOKEN`, with a token from `pinshift token create --kind agent --name <what for>`. The secret is printed once: hand it to the user to store, do not write it into a file in the repository.

Waking a session when notes arrive is covered in the `review` skill.

## 8. Try it

1. Open `https://<site>/_pinshift/` in a browser and sign in, or ask the user to. (With review links: `pinshift link <site> --url <page>` prints the link to open.)
2. The page shows a small round handle. Clicking it opens the tools. Another page of the site shows it too.
3. Open the same page in a private window: nothing shows, and the page source does not mention pinshift.
4. Leave a note and send it. `pinshift list` shows it.

If the handle does not appear, `references/gateway.md` has a table of causes. With review links the browser console names a blocked script (CSP), a failed request (the service is not reachable from that browser, or mixed content), or a refused origin.

## 9. Leave a trace

Add a few lines to the project's agent instructions (`CLAUDE.md`, `AGENTS.md`): the site name, the address reviewers sign in at (`https://<site>/_pinshift/`), where the gateway and its settings live, and that `pinshift attach` ties a session to the site. The next session should not have to rediscover the setup.

Make the change like any other: on a branch, through the project's normal review. Letting a tool add a script to pages is a change the site's owner should see.

## Additional resources

- **`references/gateway.md`**: the sign-in setup, step by step: Cloudflare Access, the tunnel, the Worker, or your own login. How to check it, and what it protects.
- **`references/production.md`**: a live site, and what review links ask for when a sign-in is not possible.
- **`references/install.md`**: the tag in each framework, every attribute, the hotkey, single-page apps, iframes, CSP.
