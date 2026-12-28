// Entry of the overlay bundle. Loaded by one script tag:
//
//   <script src="https://pinshift.example/pinshift.js" data-site="<site id>" async></script>
//
// Without a review token this script does nothing at all: no element, no request, no listener.
// A token arrives in the address fragment of a review link (`#pinshift=<token>`) and is kept for the
// tab (live sites) or until it expires (staging sites).

import { TOKEN_PREFIX } from '../shared/api.ts';
import { startOverlay, type Overlay } from './app.ts';
import { loadToken, loadUi, saveToken, type Config } from './state.ts';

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
  if (!service) {
    try {
      service = new URL(script.src, location.href).origin;
    } catch {
      return null;
    }
  }
  const hotkey = (script.dataset.hotkey ?? 'ctrl+shift+.').toLowerCase().replace(/\s+/g, '');
  return {
    service: service.replace(/\/+$/, ''),
    site,
    hotkey: /^((ctrl|shift|alt|meta)\+)+[^+]$|^((ctrl|shift|alt|meta)\+)+[a-z0-9]+$/.test(hotkey) ? hotkey : 'ctrl+shift+.',
    build: script.dataset.build?.trim() || null,
    shadow: script.dataset.shadow === 'open' ? 'open' : 'closed',
  };
}

/** Takes `pinshift=<token>` out of the address fragment, leaving the rest of it alone. */
function takeTokenFromAddress(): string | null {
  const match = location.hash.match(/(?:^#|[#&])pinshift=([A-Za-z0-9_\-.~]+)/);
  if (!match) return null;
  const rest = location.hash.slice(1).split('&').filter((part) => !part.startsWith('pinshift=')).join('&');
  try {
    history.replaceState(history.state, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
  } catch {
    // An address that cannot be rewritten keeps the fragment. The token still works.
  }
  return match[1]!.startsWith(TOKEN_PREFIX.reviewer) ? match[1]! : null;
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

  const fromAddress = takeTokenFromAddress();
  if (fromAddress) saveToken(config.site, fromAddress, false);
  const token = { value: fromAddress ?? loadToken(config.site) };
  const asked = window.__pinshift_activate === true;
  // No token, never had one, and nobody asked: stay out of the page entirely.
  if (!token.value && !loadUi(config.site)?.renew && !asked) return;

  const start = () => {
    window.pinshift = startOverlay(config, token, !!fromAddress);
    if (asked) window.pinshift.on();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

main();
