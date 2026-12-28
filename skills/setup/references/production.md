# Reviewing a live site

A staging site has test data and a handful of visitors. A live site has real users, real data on the page, and strangers looking at its source. Three things change: who gets the tag, what a stolen token is worth, and what may leave the page.

Decide every point here with the user. None of it is a default to apply silently.

## What production mode does

Register the site with `pinshift site add <name> --origin <origin> --mode production`, or switch an existing one with `pinshift site set <name> --mode production`.

| | Staging | Production |
|---|---|---|
| Review token in the page | 30 days, kept across tabs | 8 hours, kept in the one tab only |
| Sending a round, a message, a reopen | goes to the agent at once | waits until the reviewer confirms it on a page served by the service |
| Element screenshots | taken with each note | off, unless the reviewer adds one to a note |
| Wake-up text | identifiers only | identifiers only |

The confirmation step is the important one. Scripts on the reviewed page (the site's own, its analytics, an injected extension) can read anything the overlay holds there, including the page token. On a production site that token can only create drafts. Turning drafts into work for an agent takes the reviewer's cookie, which is set on the service's own origin by the review link, is `HttpOnly`, and never reaches the reviewed page. The confirmation page lists exactly what will be sent and to which session, refuses to be framed, and checks a CSRF token and the request origin.

So the worst a hostile script on the page can do is fill the reviewer's draft list with junk they will see before sending.

## Option A: staff only

For apps with a login. Render the tag only when the signed-in user has a staff or admin role, on the server:

```erb
<% if current_user&.staff? && ENV["PINSHIFT_URL"].present? %>
  <script src="<%= ENV["PINSHIFT_URL"] %>/pinshift.js" data-site="<%= ENV["PINSHIFT_SITE"] %>" async></script>
<% end %>
```

- Decide on the server. A client-side check ships the tag, and the service's address, to everyone.
- Add the service's origin to the CSP only on responses that carry the tag, if the policy is built per response.
- Pages cached at the edge by URL must not cache the staff variant for everyone. Vary the cache on the session, or keep such pages out of review.
- Staff see the same page as any user, with their own account's data. A review link still has to be opened: being staff only makes the script present.

## Option B: a gated hostname

For sites without a login, typically on Cloudflare Workers or Pages. Serve the same deployment on a second hostname that only chosen people can reach, and render the tag only there.

1. **Add a hostname** for the same Worker or Pages project, for example `review.example.com`. On Pages a custom domain, on Workers a second route or custom domain.
2. **Put Cloudflare Access in front of it.** In Zero Trust, add a self-hosted application for `review.example.com` with a policy naming the people or the identity group. Everyone else gets Cloudflare's sign-in page instead of the site.
3. **Render the tag by hostname**, in the Worker or a Pages Function:

   ```js
   export default {
     async fetch(request, env, ctx) {
       const response = await env.ASSETS.fetch(request);
       const host = new URL(request.url).hostname;
       const isPage = (response.headers.get('content-type') ?? '').includes('text/html');
       if (host !== env.REVIEW_HOST || !isPage) return response;
       return new HTMLRewriter()
         .on('body', { element: (el) => el.append(`<script src="${env.PINSHIFT_URL}/pinshift.js" data-site="${env.PINSHIFT_SITE}" async></script>`, { html: true }) })
         .transform(response);
     },
   };
   ```

4. **Check Access in the Worker too** when the hostname must never be reachable around Access: validate the `Cf-Access-Jwt-Assertion` header against the team's public keys before adding the tag. The hostname test alone is enough to keep the tag off the public hostname, which is the point here.
5. **Register only the review hostname** as the site's origin: `--origin https://review.example.com`. The service then refuses overlay calls from the public hostname outright.
6. **Mind the edge cache.** A cached HTML response must not be shared between the two hostnames. Cache keys include the hostname by default. A custom cache key that drops it would leak the tag.

The public hostname's pages stay byte for byte as they were. Any identity-aware proxy does the same job as Access (Tailscale Funnel with an ACL, oauth2-proxy, IAP), as long as the tag depends on which door the request came through.

Preview deployments on `*.pages.dev` are public unless Access is enabled for previews. Treat them as staging only when their data is test data.

## Option C: no tag

Nothing in the site changes. The reviewer brings the overlay along:

- `pinshift bookmarklet <site>`: a bookmark that adds the tag to the page it is clicked on. The page stays on its real address, so sign-in works as usual. A CSP that does not allow the service blocks it.
- `pinshift proxy <address> --site <site>`: a local proxy that adds the tag and widens the CSP on the way through. OAuth sign-in and absolute links leave the proxy.

Both are single-person tools. Use them for a quick look at a site that cannot be changed, not as the standing setup.

## The service itself

- The service's address shows up in the HTML of every page that carries the tag. That is one more reason to gate the tag: without it, anyone can find the service.
- Reaching the service is not enough to use it. Every API call needs a token, review links are random codes, and screenshots sit behind unguessable addresses. Still, keep it on a private network (a tailnet, a VPN) unless reviewers cannot be on one. If it must be public, put it behind TLS, keep it updated, and tell the user that the screenshot addresses then work for anyone who learns one.
- A review link is a credential. Send it to one person, over a channel meant for that. `pinshift token revoke` ends a leaked one.
- Agent and admin tokens never go into the site, its repository or its build. Only the site id and the service address do.

## What never to do on a live site

- Do not render the tag for every visitor to "keep it simple". It works, since the overlay stays inert without a link, but it advertises the service and adds a third-party script to every page.
- Do not switch a production site to staging mode to skip the confirmation step.
- Do not turn element screenshots on (`--capture element`) for pages that show customer data without the user saying so.
- Do not paste note text or screenshots from a production site into commits, PRs or other tools. A summary of the fix is enough.
