# The overlay tag

For a site on `localhost`, and for sites that use review links (`--access link`). Behind a gateway the tag is put on the page for you, as `<script src="/_pinshift/pinshift.js" data-site="<site id>" async>`: see `gateway.md`. The attributes, anchors and single-page notes below hold for both.

```html
<script src="https://pinshift.example/pinshift.js" data-site="<site id>" async></script>
```

## Attributes

| Attribute | Meaning | Default |
|---|---|---|
| `src` | The service's address plus `/pinshift.js` | required |
| `data-site` | Site id from `pinshift site ls` | required |
| `data-service` | Address of the service, when the script is served from somewhere else (a CDN copy, a bundler) | the origin of `src` |
| `data-build` | Commit the page is built from. A `<meta name="pinshift-build">` tag wins over it | none |
| `data-hotkey` | Keys that hide the overlay and bring it back, as `ctrl+shift+.`, `alt+shift+p`, `meta+shift+k` | `ctrl+shift+.` |
| `data-frames="allow"` | Lets the overlay run when the page sits inside a frame | off: a framed page is not reviewed |
| `data-shadow="open"` | Opens the shadow root, for automated tests of the overlay itself | closed |

Pick a hotkey the site does not use. On a phone, a two-finger double tap does the same, and opening the review link, or `/_pinshift/` on the site, always brings the overlay back.

## One switch

Read the service address and site id from configuration and render nothing when they are missing. Two variables are enough, for example `PINSHIFT_URL` and `PINSHIFT_SITE`, set in development and left unset everywhere else.

## By framework

The snippets assume `PINSHIFT_URL`, `PINSHIFT_SITE` and a commit variable. Adapt names to the project's configuration style. Use the framework's own way to expose a variable to the layout, and keep the tag out of the client bundle: it is a plain external script.

### Plain HTML, static site generators

End of `<body>` in the base template. In Hugo, Eleventy or Jekyll, wrap it in the generator's conditional on an environment or config value.

### Next.js (App Router)

`app/layout.tsx`:

```tsx
import Script from 'next/script';

const pinshift = process.env.PINSHIFT_URL && process.env.PINSHIFT_SITE;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        {process.env.VERCEL_GIT_COMMIT_SHA && <meta name="pinshift-build" content={process.env.VERCEL_GIT_COMMIT_SHA} />}
      </head>
      <body>
        {children}
        {pinshift && <Script src={`${process.env.PINSHIFT_URL}/pinshift.js`} data-site={process.env.PINSHIFT_SITE} strategy="afterInteractive" />}
      </body>
    </html>
  );
}
```

The layout is a server component, so the variables need no `NEXT_PUBLIC_` prefix. Pages Router: the same `<Script>` in `pages/_app.tsx`, with `NEXT_PUBLIC_` variables.

### Astro

In the base layout:

```astro
---
const url = import.meta.env.PINSHIFT_URL;
const site = import.meta.env.PINSHIFT_SITE;
---
{url && site && <script is:inline async src={`${url}/pinshift.js`} data-site={site}></script>}
```

`is:inline` keeps Astro from bundling the tag away. With view transitions the overlay survives navigation by itself.

### SvelteKit

`src/app.html` takes no logic, so render it from the root layout: return the two values from `+layout.server.ts` (read from `$env/dynamic/private`), then in `+layout.svelte`:

```svelte
<svelte:head>
  {#if data.pinshift}
    <script async src="{data.pinshift.url}/pinshift.js" data-site={data.pinshift.site}></script>
  {/if}
</svelte:head>
```

### Nuxt

`nuxt.config.ts`:

```ts
const on = process.env.PINSHIFT_URL && process.env.PINSHIFT_SITE;

export default defineNuxtConfig({
  app: {
    head: {
      script: on ? [{ src: `${process.env.PINSHIFT_URL}/pinshift.js`, 'data-site': process.env.PINSHIFT_SITE, async: true, tagPosition: 'bodyClose' }] : [],
    },
  },
});
```

### Remix and React Router

In `app/root.tsx`, return the values from the root `loader` and render `<script async src=... data-site=... />` after `<Scripts />`.

### Vite single-page apps

In `index.html`, Vite replaces `%VITE_PINSHIFT_URL%` at build time, but cannot drop the tag when the variable is unset. Use a small `transformIndexHtml` plugin that appends the tag only when both variables are set, or add the tag from the server that serves `index.html`.

### Rails

`app/views/layouts/application.html.erb`, before `</body>`:

```erb
<% if ENV["PINSHIFT_URL"].present? && ENV["PINSHIFT_SITE"].present? %>
  <script src="<%= ENV["PINSHIFT_URL"] %>/pinshift.js" data-site="<%= ENV["PINSHIFT_SITE"] %>" async nonce="<%= content_security_policy_nonce %>"></script>
<% end %>
```

### Django

Expose the two settings through a context processor, then in the base template:

```django
{% if PINSHIFT_URL and PINSHIFT_SITE %}
  <script src="{{ PINSHIFT_URL }}/pinshift.js" data-site="{{ PINSHIFT_SITE }}" async></script>
{% endif %}
```

### Cloudflare Workers and Pages without a framework

Add the tag with `HTMLRewriter` in the Worker or a Pages Function, so it can depend on the request (see `production.md` for doing this per hostname):

```js
return new HTMLRewriter()
  .on('body', { element: (el) => el.append(`<script src="${env.PINSHIFT_URL}/pinshift.js" data-site="${env.PINSHIFT_SITE}" async></script>`, { html: true }) })
  .transform(response);
```

## Single-page apps

The overlay watches the address and regroups its pins when the path changes. Notes record the path they were made on, with its query string and without the fragment. Nothing has to be called on navigation.

## Better anchors

A note finds its element again by, in order: a source location, a test id, its text and heading, a CSS path. Two cheap things make notes land on the right code:

- **Test ids** (`data-testid`, `data-test-id`, `data-test`, `data-cy`) on the components people comment on most.
- **Source locations** in development and staging builds. The overlay reads `data-source`, `data-source-loc`, `data-loc`, `data-component-file`, `data-sentry-source-file`, Astro's `data-astro-source-file`, the Vue and React inspector attributes, and React's debug source. Turn on the plugin the framework already has for this on staging. Leave it off in production: it tells every visitor the file layout.

## Content-Security-Policy

With a gateway, `'self'` is enough. With review links, allow the service's origin in `script-src` (and `script-src-elem` when the policy sets it), `connect-src` and `img-src`. With `'strict-dynamic'`, give the tag the page's nonce. Add `data:` to `img-src` if element screenshots are wanted: the picture is drawn in the page from a `data:` image, and without it notes are simply saved without one.

Nothing else has to change. The overlay keeps its styles in constructed stylesheets and sets element styles through the CSSOM, so a `style-src` without `'unsafe-inline'` does not block it. It builds its interface with DOM calls and never assigns HTML strings, so `require-trusted-types-for 'script'` does not either. A test runs the overlay under `default-src 'none'` with Trusted Types enforced in WebKit and Chromium.

## When the site cannot carry the tag

- `pinshift proxy <site address> --site <site>` serves the site through a local proxy that adds the tag. Add the proxy's address to the site's origins.
- `pinshift bookmarklet <site>` prints a bookmark that adds the tag on the page it is clicked on. Open the review link first, then click the bookmark.

Both have limits around sign-in, CSP and service workers. They are listed in `docs/proxy.md` of the pinshift repository.
