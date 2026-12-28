// Entry of the overlay bundle. Loaded by one script tag:
//
//   <script src="/_pinshift/pinshift.js" data-site="<site id>" async></script>
//
// Loaded from the site's own gateway like this, the visitor is signed in already: the gateway serves the script to nobody
// else. It uses the browser's login and shows itself.
//
// Loaded from the service (`https://pinshift.example/pinshift.js`) it needs a review token, and without one it does
// nothing at all: no element, no request, no listener. A token arrives in the address fragment of a review link (`#pinshift=<token>`) and is kept for the
// tab (live sites) or until it expires (staging sites).

import { GATEWAY_PATH, TOKEN_PREFIX } from '../shared/api.ts';
import { startOverlay, type Overlay } from './app.ts';
import { SITE_LOGIN, loadToken, loadUi, saveToken, type Config } from './state.ts';

declare global {
  interface Window {
    pinshift?: Overlay;
    __pinshiftLoaded?: boolean;
    /** Set by the bookmarklet while the script loads: the person asked for the overlay, so show it. */
    __pinshift_activate?: boolean;
  }
}

function findScript(): HTMLScriptElement | null {
  const current = document.currentScript;
  if (current instanceof HTMLScriptElement && current.dataset.site) return current;
  return document.querySelector<HTMLScriptElement>('script[data-site][src*="pinshift"]');
}

function readConfig(script: HTMLScriptElement): Config | null {
  const site = script.dataset.site?.trim();
  if (!site) return null;
  let service = script.dataset.service?.trim() ?? '';
  let login = false;
  if (!service) {
    try {
      const src = new URL(script.src, location.href);
      login = src.origin === location.origin && src.pathname === `${GATEWAY_PATH}/pinshift.js`;
      service = login ? src.origin + GATEWAY_PATH : src.origin;
    } catch {
      return null;
    }
  }
  const hotkey = (script.dataset.hotkey ?? 'ctrl+shift+.').toLowerCase().replace(/\s+/g, '');
  return {
    service: service.replace(/\/+$/, ''),
    login,
    site,
    hotkey: /^((ctrl|shift|alt|meta)\+)+[^+]$|^((ctrl|shift|alt|meta)\+)+[a-z0-9]+$/.test(hotkey) ? hotkey : 'ctrl+shift+.',
    build: script.dataset.build?.trim() || null,
    shadow: script.dataset.shadow === 'open' ? 'open' : 'closed',
  };
}

/** Takes `pinshift=<value>` out of the address fragment, leaving the rest of it alone. */
function takeTokenFromAddress(): string | null {
  const match = location.hash.match(/(?:^#|[#&])pinshift=([A-Za-z0-9_\-.~]+)/);
  if (!match) return null;
  const rest = location.hash.slice(1).split('&').filter((part) => !part.startsWith('pinshift=')).join('&');
  try {
    history.replaceState(history.state, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
  } catch {
    // An address that cannot be rewritten keeps the fragment. The token still works.
  }
  return match[1]!;
}

function main(): void {
  if (window.__pinshiftLoaded) return;
  const script = findScript();
  if (!script) return;
  const config = readConfig(script);
  if (!config) return;
  // A page inside someone else's frame is not reviewed: the frame's owner could draw over the tools.
  if (window.top !== window && script.dataset.frames !== 'allow') return;
  window.__pinshiftLoaded = true;

  const given = takeTokenFromAddress();
  const asked = window.__pinshift_activate === true;
  // The gateway sends a person back with `#pinshift=show` when they open its address.
  if (config.login) return begin(config, SITE_LOGIN, given !== null, asked);

  const fromAddress = given?.startsWith(TOKEN_PREFIX.reviewer) ? given : null;
  if (fromAddress) saveToken(config.site, fromAddress, false);
  const token = fromAddress ?? loadToken(config.site);
  // No token, never had one, and nobody asked: stay out of the page entirely.
  if (!token && !loadUi(config.site)?.renew && !asked) return;
  begin(config, token, !!fromAddress, asked);
}

function begin(config: Config, token: string | null, arrived: boolean, asked: boolean): void {
  const start = () => {
    window.pinshift = startOverlay(config, { value: token }, arrived);
    if (asked) window.pinshift.on();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

main();
