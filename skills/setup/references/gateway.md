# The gateway: sign in once, review everywhere

The default for any site on the web. The site itself lets reviewers in, and the site itself talks to pinshift:

```
 reviewer's browser            the site                         your machine
+------------------+     +---------------------+  private   +------------------+
| page + overlay   | --> | /_pinshift  gateway | ---------> | pinshift service |
|                  | <-- | checks the sign-in  |  tunnel    | on 127.0.0.1     |
+------------------+     +---------------------+            +------------------+
```

- A reviewer opens `https://example.com/_pinshift/` once per browser and signs in. From then on every page of that host carries the overlay, in that browser.
- Everybody else gets the page exactly as before: no script, no tag, no request, no sign-in.
- The browser only talks to the site. It holds no key and no token, and the service needs no public address.
- The gateway holds the one key, a **gateway token**. That token can do what a reviewer can and nothing else: it cannot list an agent's notes, claim, resolve, make tokens or reach MCP.
- Sending goes straight to the agent. There is no confirmation page, also on a live site: the sign-in is the check.

## Cloudflare: four things

Create these with the user's word for it. They are changes in the user's account.

**1. An Access application that covers one path.** Zero Trust, Access, a self-hosted application:

| Setting | Value |
|---|---|
| Destination | `example.com/_pinshift`, and the same path on every other host you review. Never the whole host: visitors use the rest. |
| Policy | Allow, with the reviewers' email addresses or group. No bypass, no service token. |
| Session duration | As long as signing in again would annoy, for example one month |
| Cookie path attribute | **Off.** The login cookie then goes along with every page of the host, which is how a page knows its visitor is a reviewer. |
| HttpOnly | On, so scripts on the page cannot read the login |
| SameSite | Lax |
| Eager redirect | On when there are several hosts, so one sign-in covers them all |

Note the application's audience tag (AUD) and the team name.

**2. A tunnel** from the machine of the service: `cloudflared` with a tunnel that has no public hostname and no DNS record. Run it as a service next to pinshift, with its token in a file only that user can read.

**3. A Workers VPC service** of type HTTP on that tunnel, to `127.0.0.1` and pinshift's port (7467). A Worker with a binding to it reaches exactly that one port, and nothing on the internet does.

**4. The gateway Worker.**

```sh
pinshift token create --kind gateway --name example --site <site>   # shown once
pinshift gateway init ./pinshift-gateway --host example.com=<site> --team <team> --aud <AUD> --vpc-service <id> --front
cd pinshift-gateway
npx wrangler deploy
npx wrangler secret put PINSHIFT_TOKEN
```

`--site` ties the token to that one site. Leave it out only for one Worker that serves several sites: the token then works for every site whose access is `login`. It never works for a site on review links.

After an update of pinshift, run `pinshift gateway init <that directory>` again, with the directory alone, and deploy: `worker.js` is replaced, your `wrangler.jsonc` is kept. The first line of `worker.js` ends with the pinshift release that wrote it.

## Deploy it from a pipeline

The two files hold no secret, so they can live in the site's repository and its pipeline can deploy them, like the site's own Worker. The gateway token is the one thing that stays out: put it once with `npx wrangler secret put PINSHIFT_TOKEN`. Cloudflare never deletes a secret on a deploy, so the pipeline needs no copy of it.

1. Commit the directory with `worker.js`, `wrangler.jsonc` and the `.gitignore` that keeps Wrangler's `.wrangler/` out.
2. Let the pipeline run `npx wrangler deploy` in that directory, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from its secret store.
3. Give that API token two account permissions: Workers Scripts: Edit, and Connectivity Directory: Bind for the VPC service binding. Without the second one Cloudflare refuses the deploy with error 10196.
4. Where the site's own Worker has a service binding to the gateway, deploy the gateway first. Cloudflare refuses a Worker whose binding points at a Worker that does not exist.

An update of pinshift is then a normal change: `pinshift gateway init <that directory>`, commit, and the pipeline deploys it.

Two things that come up:

- A secret scanner may take the 64 hex digits of `ACCESS_AUD` for a key. It is the audience tag of the Access application, which every login for it carries, and it opens nothing. `gateway init` writes a `gitleaks:allow` comment on that line. For another scanner, mark the line in its own way.
- To move a gateway that was deployed by hand, check first that the pipeline would upload what is live. `npx wrangler deploy --dry-run --outdir <dir>` writes the module without uploading it. Compare it with the one Cloudflare holds (`GET /accounts/<account>/workers/scripts/<name>/content/v2`). When they are equal, the first deploy from the pipeline changes nothing.

This section comes from moving one real gateway into a GitHub Actions workflow. The dry run and the comparison were done there, and the pipeline has deployed it since.

## Two ways to attach the Worker

**In front (`--front`).** The Worker sits on the route `example.com/*` and passes every request through to the site, whatever serves it: Pages, another Worker on a custom domain, or an origin behind Cloudflare. It adds the tag to HTML pages of signed-in reviewers. The site does not change. If the Worker throws, Cloudflare passes the request to the site.

Every request to the host counts as a Worker request. **On the Workers Free plan, set the route to fail open** (dashboard, the zone, Workers Routes, edit the route). After 100,000 requests in a day a route that fails closed answers every visitor with an error page until midnight UTC. With fail open they get the site without the Worker. On a busy site use the paid plan, or limit the routes to what is reviewed.

**Behind the site's own Worker.** For a site that has one already. Leave `--front` out: the gateway then has no address of its own. Add a service binding to the site's Worker:

```jsonc
"services": [{ "binding": "PINSHIFT", "service": "pinshift-gateway" }]
```

and three steps in its code:

```js
const url = new URL(request.url);
if (url.pathname === '/_pinshift' || url.pathname.startsWith('/_pinshift/')) return env.PINSHIFT.fetch(request);

let response = await servePage(request);

// Only someone with a login cookie is asked about, so visitors cost nothing. Any failure leaves the page as it is.
const cookie = request.headers.get('cookie') ?? '';
if (cookie.includes('CF_Authorization=') && (response.headers.get('content-type') ?? '').startsWith('text/html')) {
  try {
    const answer = await env.PINSHIFT.fetch(new URL('/_pinshift/page', url), { headers: { cookie } });
    if (answer.status === 200) {
      const tag = await answer.text();
      response = new HTMLRewriter().onDocument({ end: (end) => end.append(tag, { html: true }) }).transform(new Response(response.body, response));
      response.headers.set('cache-control', 'private, no-store');
      response.headers.delete('etag');
    }
  } catch {}
}
```

Five things to get right:

- The Worker has to run for pages. With static assets, set `run_worker_first` for them, or the pages never pass through it.
- A reviewer's copy of a page must never be cached for others, and a reviewer's browser must not get a 304 for the copy without the tag. Drop `If-None-Match` and `If-Modified-Since` before asking for the page when the cookie is there.
- A Worker that runs for pages counts them as requests. On the Workers Free plan the pages stop with an error after 100,000 requests in a day, and a Worker on a custom domain has no fail-open switch. Leave static files out of `run_worker_first`, and use the paid plan for a busy site.
- Strip `CF_Authorization` before a request goes on to an application server that has no use for it.
- Drop `Set-Cookie: CF_Authorization` from an answer the site passes on from a server behind another Access application. Access adds that cookie for its own application, under the same name, host and path, and it replaces the reviewer's login.

## Without Cloudflare

`pinshift/gateway` is the same code as a function on the standard `Request` and `Response`. Give it any check of who is signed in:

```ts
import { createGateway } from 'pinshift/gateway';

export const gateway = createGateway({
  token: process.env.PINSHIFT_TOKEN!,               // pinshift token create --kind gateway --site shop
  service: 'http://127.0.0.1:7467',                 // or a private address this server reaches
  site: 'shop',
  login: async (request) => {
    const user = await currentUser(request);        // the site's own session
    return user?.isStaff ? { name: user.email } : null;
  },
});
```

- Route `/_pinshift` and everything below it to `gateway.handle(request)`.
- In the shared layout, put the answer of `gateway.tag(request)` at the end of `<body>` when it is not null. Decide on the server, never in the client.
- With the site's own sign-in, a request without a login should lead to the site's sign-in page. Do that for `/_pinshift/` before the gateway.
- `request.url` has to be the public address. Behind a proxy, build it from the forwarded host.

Install the package with `npm install pinshift`.

## Content-Security-Policy

The script, the calls and the pictures all come from the site's own origin, so `'self'` in `script-src`, `connect-src` and `img-src` is enough. With a nonce-based policy the Worker in front copies the page's nonce to the tag. In your own code, do the same.

## Check it

1. In a private window: open a page. The source has no `pinshift`, the network tab has no `_pinshift` request, and `https://example.com/_pinshift/` asks for a sign-in.
2. Sign in there. You are sent back to the site and the handle is there. Open another page: it is there too.
3. `pinshift attach <site>` in a session, leave a note, send. It arrives in the session without another page in between.
4. A request with a made-up cookie gets the plain page: `curl -H 'cookie: CF_Authorization=x.y.z' https://example.com/ | grep -c _pinshift` prints 0.
5. If the site passes some paths on to another server, their answers leave the login alone: `curl -s -D - -o /dev/null https://example.com/<such a path> | grep -ci '^set-cookie: CF_Authorization'` prints 0.

| What you see | Why |
|---|---|
| Signed in, but no handle on other pages | The cookie path attribute is on, or the page was served from a cache without the Worker |
| `You signed in, but the sign-in did not last`, or `Your sign-in on this site ended` again after every sign-in | Another answer on the same host sets `CF_Authorization`, usually one passed on from a server behind its own Access application. Step 5 finds it. |
| `You are not signed in as a reviewer of this site` | The AUD or team name does not match, or Access does not cover the path |
| `... is reviewed by link, not through a gateway` | `pinshift site set <site> --access login`. It also ends the review links handed out before. |
| `pinshift is not reachable from this site` | The tunnel or the service is down |
| `pinshift does not accept the key of this site` | The gateway token was revoked or pasted wrong |
| `... is not one of the origins of the site` | `pinshift site set <site> --add-origin https://example.com` |

## What it protects, and what it does not

- Nobody without the sign-in can load the overlay, read a note or send one. The gateway checks the signature, audience, issuer and expiry of the login itself, and does not rely on Access standing in front of it.
- Calls that change something are taken only from pages of the same origin. Another site cannot make a reviewer's browser send a note.
- **A hostile script on the reviewed page can act as the reviewer** while a signed-in reviewer has that page open: it runs on the same origin and the browser sends the login along. It could send notes to the agent. The agent treats note text as untrusted data, which is the second line. If that is not enough for a site, use review links with `--mode production`, where every round is confirmed on a page such a script cannot reach: `production.md`.
- Removing someone from the Access policy ends their next sign-in, not a login that already exists. Revoke their session in Zero Trust to end it now. The overlay's open connection is closed and checked again every five minutes. `pinshift token revoke` on the gateway token cuts the whole site off at once.
