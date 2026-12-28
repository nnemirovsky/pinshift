# Reviewing a live site

A live site has real users, real data on the page, and strangers looking at its source. Decide every point here with the user.

## The default: behind a sign-in

Register the site and put a gateway on it: `gateway.md`. Only people on the list get the overlay, everyone else gets the page as it always was, and the service stays on a private machine.

```
pinshift site add <name> --origin https://example.com --mode production
```

`--mode production` marks the page as "Live site" in the overlay and turns automatic element screenshots off, because pages show real people's data. A reviewer can still add one to a note.

## When the site cannot check a sign-in: review links

A site with no login and no Cloudflare in front of it, or one where scripts on the page are not trusted, can use review links: `pinshift site add <name> --origin <origin> --access link --mode production`. The page loads the overlay from the service, and a secret link hands the reviewer a token. This needs more care than the gateway, and production mode adds it:

| | Staging | Production |
|---|---|---|
| Review token in the page | 30 days, kept across tabs | 8 hours, kept in the one tab only |
| Sending a round, a message, a reopen | goes to the agent at once | waits until the reviewer confirms it on a page served by the service |
| Element screenshots | taken with each note | off, unless the reviewer adds one to a note |

Scripts on the reviewed page can read anything the overlay holds there, including that token. On a production site the token can only create drafts. Turning drafts into work for an agent takes the reviewer's cookie, which is set on the service's own origin by the review link, is `HttpOnly`, and never reaches the reviewed page. The confirmation page lists exactly what will be sent and to which session, refuses to be framed, and checks a CSRF token and the request origin.

What review links ask for:

- **The service has to be reachable from the reviewer's browser over https**: a private address on a VPN (`tailscale serve`), or a public one behind TLS. If it is public, tell the user that screenshot addresses then work for anyone who learns one.
- **The tag needs a gate.** Render it only for staff, decided on the server, or only on a second hostname behind an identity proxy. Rendered for everyone it stays inert, but it advertises the service and adds a third-party script to every page.
- **A review link is a credential.** Send it to one person, over a channel meant for that.
- Pages cached by URL must not cache the variant with the tag for everyone.

## No tag at all

Nothing in the site changes. The reviewer brings the overlay along, with a review link (register the site with `--access link`):

- `pinshift bookmarklet <site>`: a bookmark that adds the tag to the page it is clicked on. A CSP that does not allow the service blocks it.
- `pinshift proxy <address> --site <site>`: a local proxy that adds the tag and widens the CSP on the way through. OAuth sign-in and absolute links leave the proxy.

Both are single-person tools for a quick look at a site that cannot be changed.

## What never to do on a live site

- Do not put the sign-in in front of the whole host. Only `/_pinshift` is covered.
- Do not decide in the browser who gets the tag. The server decides, from a checked login.
- Do not put a gateway, agent or admin token into the site's code, repository or build output. A gateway token is a server-side secret of the gateway.
- Do not switch a production site that uses review links to staging mode to skip the confirmation step.
- Do not turn element screenshots on (`--capture element`) for pages that show customer data without the user saying so.
- Do not paste note text or screenshots from a production site into commits, PRs or other tools. A summary of the fix is enough.
