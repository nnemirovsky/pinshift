// The wake-up adapters behind one seam: the service asks to deliver, an adapter per provider carries it.

import type { Deliverer, Delivery, DeliveryResult, PinshiftConfig } from '../shared/config.ts';
import type { SessionProvider } from '../shared/types.ts';
import { createCastCommandAdapter } from './cast.ts';
import type { CastCommandDeps } from './cast.ts';
import { createCodecastAdapter } from './codecast.ts';
import type { CodecastDeps } from './codecast.ts';
import { createT3Adapter } from './t3.ts';
import type { T3Deps } from './t3.ts';

interface Adapter {
  deliver(delivery: Delivery): Promise<DeliveryResult>;
}

/** Only tests pass `deps`. */
export function createDeliverer(config: PinshiftConfig, deps: { cast?: CastCommandDeps; codecast?: CodecastDeps; t3?: T3Deps } = {}): Deliverer {
  const adapters = new Map<SessionProvider, Adapter>();
  const codecast = config.adapters?.codecast;
  // With an address and a token file the message goes over HTTP. Without them the `cast` command carries it.
  if (codecast && 'token_file' in codecast) {
    if (codecast.url && codecast.token_file) adapters.set('codecast', createCodecastAdapter(codecast, deps.codecast));
  } else if (codecast) adapters.set('codecast', createCastCommandAdapter(codecast, deps.cast));
  // An empty object switches T3 on with every default.
  const t3 = config.adapters?.t3 ? createT3Adapter(config.adapters.t3, deps.t3) : null;
  if (t3) adapters.set('t3', t3);

  return {
    supports: (provider) => adapters.has(provider),
    ...(t3 ? { t3 } : {}),
    async deliver(delivery) {
      const adapter = adapters.get(delivery.target.provider);
      if (!adapter) {
        const provider = delivery.target.provider;
        // Nothing can push into a plain Claude Code session from outside, so there is never an adapter for it.
        if (provider === 'claude') return { ok: false, detail: 'A Claude Code session picks its notes up through its channel or `pinshift watch`, so nothing was pushed.' };
        if (provider === 'other') return { ok: false, detail: 'This session has no wake-up adapter. Its agent picks the notes up the next time it lists them.' };
        return { ok: false, detail: `No ${provider} adapter is configured, so nothing was sent. The notes wait until the agent lists them.` };
      }
      try {
        return await adapter.deliver(delivery);
      } catch {
        // An adapter answers with a sentence for every failure it knows. This is the one it does not,
        // and its message is left out on purpose: it could quote a request.
        return { ok: false, detail: `The ${delivery.target.provider} adapter failed unexpectedly. The notes are saved; send the round again.` };
      }
    },
  };
}
