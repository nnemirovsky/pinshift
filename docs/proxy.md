# The injecting proxy and the bookmarklet

Pinshift's overlay is one script tag on the reviewed site. When the site cannot carry the tag (someone else's build, a production deploy you may not change), there are two ways to get it onto the page without touching the site: a reverse proxy that adds the tag on the way through, and a bookmarklet that adds it in your own browser.

Both are in `src/proxy/`. The proxy was tested against a local fake site (`test/proxy/`). It was not tried against a real site or in a real browser.

## The proxy

`startProxy({ target, host, port, service_url, site })` listens on `host:port` and forwards everything to `target`, which may be http or https. You then open the proxy's address in place of the site's.

What it does to the traffic:

- **HTML pages get the tag.** `<script src="<service_url>/pinshift.js" data-site="<site>" data-pinshift-proxy async></script>` goes in front of the last `</body>`, or at the end of a page that has none. A page that already carries the tag is left alone. gzip, brotli and deflate bodies are opened first, and the page is sent on uncompressed with a correct `content-length`. `etag` and `content-md5` are dropped from such a page, since they no longer describe it.
- **Everything else passes through untouched**: scripts, styles, images, JSON, downloads, streamed answers, `HEAD` and `304` answers.
- **The Content-Security-Policy is extended, never dropped.** The service's origin is added to `script-src` (and `script-src-elem` when the site uses it), `connect-src` and `img-src`. Where a policy has none of those and relies on `default-src`, the directive is created from `default-src` plus the service. `'none'` is replaced by the service alone. Each policy in a header is handled, report-only headers too, and a policy written as a `<meta http-equiv>` tag in the page.
- **Nonces are honoured.** When the policy carries a nonce, the same nonce is put on the injected tag. A `'strict-dynamic'` policy that has only hashes gets one extra nonce of the proxy's own, used for the tag alone.
- **Redirects come back to the proxy.** A `Location` (or `Content-Location`) that points at the site, on http or https, is rewritten to the proxy's address. Redirects to other hosts and relative ones are left alone. `Access-Control-Allow-Origin` naming the site becomes the proxy's origin.
- **Cookies are made to stick.** `Domain` is removed, so a cookie belongs to the proxy's host. On a plain http proxy, `Secure` and `Partitioned` are removed, `SameSite=None` becomes `Lax`, and `__Secure-` and `__Host-` cookies are renamed to `__ps_Secure-` and `__ps_Host-` (a browser refuses those prefixes without https). The names are restored on the way back to the site.
- **The site sees itself.** `Host` is the site's host. `Origin` and `Referer` that name the proxy are rewritten to the site's origin. `X-Forwarded-*` headers are not passed on.
- **`Strict-Transport-Security` is removed**, so the proxy's host is not pinned to https in your browser.
- **WebSockets pass through.** An upgrade is forwarded and both sockets are joined.
- **Compression is asked for only as far as both sides can read it**: gzip, brotli, deflate, cut down to what the browser accepts.

The proxy works out its own public address from each request (`X-Forwarded-Proto`, `X-Forwarded-Host`, then `Host`). So it can sit behind `tailscale serve` or another TLS front, and redirects and cookies then use the https address.

When the site cannot be reached, the proxy answers `502` with one line that says so.

### Keep it private

The proxy hands the site to anyone who can reach its listen address, and it trusts the forwarding headers it is given. Bind it to loopback, or to a tailnet address behind `tailscale serve`. Do not expose it to the internet. While you are signed in through it, your session cookies for the site live in your browser under the proxy's host.

### What breaks behind a proxy

The page believes it is on the proxy's address. Most sites do not mind. These things do:

- **OAuth and SSO sign-in.** The identity provider redirects to a registered redirect URI, which is the real site, not the proxy. The proxy leaves redirects to other hosts alone and cannot rewrite the `redirect_uri` inside them. After signing in you land on the real site, outside the proxy, and the session cookie is set there. Sign-in by password form on the site itself works. For OAuth, either register the proxy's address with the provider as a second redirect URI, or use the bookmarklet on the real site.
- **Origin checks on the client.** The server gets `Origin` and `Referer` rewritten to its own address, so server-side CSRF checks pass. Code in the page that compares `location.origin` with a built-in value, `postMessage` targets that name the real origin, and `document.domain` tricks see the proxy's origin and may refuse.
- **Absolute links in the page.** The proxy rewrites headers, not page bodies. A link or form action written as `https://real.site/...` leaves the proxy when followed. So do API base addresses compiled into the scripts: those calls go straight to the real site as cross-origin requests, without the cookies the proxy holds, and may be blocked by CORS.
- **Cookies read by scripts.** On a plain http proxy a `__Host-` or `__Secure-` cookie is stored under its `__ps_` name. A script that reads `document.cookie` for the original name (some CSRF double-submit setups) does not find it. Serve the proxy over https to avoid the renaming.
- **Cookie scope across subdomains.** With `Domain` removed, a cookie set for `.example.com` no longer reaches `api.example.com`. Only the one proxied host is covered.
- **HSTS and preloaded hosts.** The proxy drops the HSTS header, but that only helps for the proxy's own host. A link back to a real host that is HSTS-pinned or preloaded goes to https on the real site, outside the proxy. And if the browser already holds an https-only pin for the hostname you serve the proxy on, a plain http proxy there will not load.
- **Service workers.** A worker registered through the proxy belongs to the proxy's origin. It can answer pages from its cache without the proxy seeing the request, so no tag is added, and a cached copy of a tagged page may be served long after the proxy is gone. Unregister it in the browser's developer tools, or review in a private window. A worker that takes over on the first visit usually leaves the first load tagged.
- **Features tied to a secure origin or to the real origin.** On plain http: geolocation, the clipboard, WebAuthn, service workers themselves. On any proxy: passkeys and saved passwords (bound to the real host), push subscriptions, payment and identity widgets that check the embedding origin, and third-party keys locked to the real domain (maps, captcha).
- **Integrity and signatures.** A page whose HTML is covered by a signature or hash checked elsewhere no longer matches, since the tag changes it. Subresource integrity on scripts and styles is not affected.
- **A CSP that still says no.** The proxy widens fetch directives. It does not touch `require-trusted-types-for`, `sandbox`, or a `frame-ancestors` rule, and it cannot help a policy delivered some other way. A nonce is copied from the response's header or meta tag. If neither carries one, a `'strict-dynamic'` policy with hashes gets the proxy's own nonce, and any other policy relies on the added origin.
- **Pages the proxy cannot read.** A page compressed with something other than gzip, brotli or deflate, a body that fails to decode, a page over 16 MiB, and a page declared as UTF-16 or UTF-32 all pass through without the tag. HTML sent with another content type (not `text/html` or `application/xhtml+xml`) is not recognised as a page.
- **Streamed pages wait.** An HTML answer is held until it is complete, so a page that streams its content in pieces shows up all at once.
- **Caches in front of the site.** The proxy asks the site for the page itself, so a CDN in front of the real site is used as usual. A cache in front of the proxy would store tagged pages.
- **HTTP/2 and HTTP/3 only features.** The proxy speaks HTTP/1.1 to the browser and to the site.

## The bookmarklet

`bookmarklet(serviceUrl, site)` returns a `javascript:` address. Saved as a bookmark and clicked on any page of the site, it adds the same script tag once and switches the overlay on. Clicked again, it calls `window.pinshift.on()` on the overlay that is already there. While the script is still loading it sets `window.__pinshift_activate = true`, which the overlay reads when it starts.

The page stays on its real address, so sign-in, cookies, service workers and origin checks all behave as usual. That makes it the better choice for a production site with OAuth.

What stops it:

- **A Content-Security-Policy that does not allow the service.** The browser blocks the script, and nothing appears. The console shows the refusal. The proxy exists for this case, or the site adds the service's origin to its policy.
- **Trusted Types.** A site that enforces them may refuse the script address.
- **One page at a time.** A full page load loses the tag. Click again after navigating, unless the site is a single-page app.
- **Mobile Safari.** Bookmarklets work, but saving one takes a detour: add any bookmark, then edit its address.

The site id and the service address are written into the bookmarklet as JSON strings, so neither can break out of the script. `bookmarklet` throws for a service address that is not http or https and for an empty site id.

## What was tested

`test/proxy/rewrite.test.ts` covers the rules as plain functions: the policy cases, meta policies, tag placement and escaping, redirect and origin rewriting, cookie rewriting both ways, and the bookmarklet run in a fake page.

`test/proxy/proxy.test.ts` runs the proxy in front of a fake site: plain, gzip, brotli and both deflate forms of a page, a chunked page, a page without a body tag, an already tagged page, an error page, unreadable pages, JSON and compressed scripts left alone, `HEAD` and `304`, policies in headers and meta tags with and without a nonce, redirects, cookies on http and behind https, request headers and body as the site sees them, a WebSocket echo, and the 502.

Not tested: an https target, a real site, any real browser (Safari included), a service worker, an OAuth flow, and load.
