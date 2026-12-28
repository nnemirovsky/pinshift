// Wakes a codecast session by queueing a message for it, the way `cast send` does.
//
// Checked against codecast upstream/main (8de6d3bb14, 2026-12-28):
//   packages/convex/convex/http.ts          cliRoute("/cli/messages/send", ... pendingMessages.sendSessionMessage)
//   packages/convex/convex/lib/cliRoute.ts  POST, JSON body, the token rides in the body as `api_token`
//   packages/convex/convex/pendingMessages.ts  args: to, from?, name?, body, client_id?, api_token?, wake?, intent?, raw?
//   packages/convex/convex/lib/cliErrorStatus.ts  a plain throw answers 500 (401 only when it says "Unauthorized"),
//                                                 so the error text decides, not the status
//
// What follows from that:
// - There is no Authorization header. The cast token is a field of the JSON body.
// - `to` takes any reference of a session the token's owner can message: its short id, its id, the agent's own session id.
// - No `from`: a send from no session needs none over HTTP. `name` is what such a send reads as.
// - `client_id` makes the send idempotent per session: a second send with the same id returns the first row.
// - `wake` is left out, which delivers whatever the session's state (false would hold a send to a killed session).
// - There is no image field a caller outside codecast can fill, so screenshots travel as the links in the body.
// The address is the backend's "site" address, the one `cast` itself posts to: `convex_url` from
// `~/.codecast/config.json` with `.convex.cloud` turned into `.convex.site`. codecast.sh does not forward /cli/*.

import type { CodecastAdapterConfig, Delivery, DeliveryResult } from '../shared/config.ts';
import { isLoopbackHost, readSecretFile, safeText, sleep } from './util.ts';

export const CODECAST_SEND_PATH = '/cli/messages/send';
/** Above this the send is refused here. A round's message is a summary with links, far smaller. */
export const CODECAST_MAX_BODY_CHARS = 100_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 400;

export interface CodecastDeps {
  fetch?: typeof fetch;
  /** Wait before the one retry. Tests pass 0. */
  retry_delay_ms?: number;
}

const ARRIVES: Record<string, string> = {
  now: 'now',
  next_tool_call: 'at its next tool call',
  end_of_turn: 'when its current turn ends',
  after_prompt: 'once someone answers the prompt open in it',
  after_start: 'once it finishes starting',
  on_resume: 'once its machine resumes it',
  when_online: 'when its machine comes back online',
  held: 'only after a person clears its safety stop',
  with_owner: 'if its owner sends it on',
  never: 'never, because the target is a run log with no agent',
};

/** The address `cast` posts to, from whatever form the config holds. Null when it is not usable. */
export function codecastSiteUrl(url: string): { ok: true; base: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'adapters.codecast.url is not a URL.' };
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    return { ok: false, reason: 'adapters.codecast.url must be https, because the cast token travels in the request.' };
  }
  if (parsed.username || parsed.password) return { ok: false, reason: 'adapters.codecast.url must not carry a user or password.' };
  // The CLI makes the same swap: functions answer on .convex.cloud, HTTP routes on .convex.site.
  const host = parsed.host.replace(/\.convex\.cloud$/i, '.convex.site');
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, base: `${parsed.protocol}//${host}${path}` };
}

export function createCodecastAdapter(config: CodecastAdapterConfig, deps: CodecastDeps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const retryDelay = deps.retry_delay_ms ?? RETRY_DELAY_MS;
  const timeoutMs = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;

  async function post(url: string, payload: string): Promise<Response> {
    return doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return {
    async deliver(delivery: Delivery): Promise<DeliveryResult> {
      const session = delivery.target.id;
      const site = codecastSiteUrl(config.url);
      if (!site.ok) return { ok: false, detail: site.reason };
      if (!delivery.body.trim()) return { ok: false, detail: 'Nothing to send: the message is empty.' };
      if (delivery.body.length > CODECAST_MAX_BODY_CHARS) {
        return { ok: false, detail: 'The message is too large for codecast. Send fewer notes in one round.' };
      }
      const token = await readSecretFile(config.token_file);
      if (!token.ok) return { ok: false, detail: token.reason };
      const secrets = [token.value];

      const payload = JSON.stringify({
        api_token: token.value,
        to: session,
        name: (config.sender_name ?? 'pinshift').slice(0, 80),
        body: delivery.body,
        client_id: delivery.client_id,
      });

      let response: Response;
      try {
        response = await post(site.base + CODECAST_SEND_PATH, payload);
      } catch {
        // The request may or may not have arrived. client_id makes the second one safe.
        await sleep(retryDelay);
        try {
          response = await post(site.base + CODECAST_SEND_PATH, payload);
        } catch (error) {
          const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
          return {
            ok: false,
            detail: timedOut
              ? `Codecast did not answer within ${Math.round(timeoutMs / 1000)} seconds, twice. The notes are saved; send the round again later.`
              : 'Codecast could not be reached, twice. The notes are saved; send the round again later.',
          };
        }
      }

      const text = await response.text().catch(() => '');
      let json: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
      } catch {
        json = null;
      }
      const serverError = typeof json?.error === 'string' ? json.error : null;

      if (response.ok && json && !serverError) {
        const shortId = typeof json.to_short_id === 'string' ? safeText(json.to_short_id, secrets, 40) : safeText(session, secrets, 40);
        const arrives = typeof json.arrives === 'string' ? ARRIVES[json.arrives] : json.target_live === false ? ARRIVES.when_online : undefined;
        if (json.arrives === 'never') {
          return { ok: false, detail: `Codecast took the message for ${shortId}, but it is a run log with no agent to read it. Pick another session.` };
        }
        return { ok: true, detail: `Sent to codecast session ${shortId}${arrives ? `, arrives ${arrives}` : ''}.` };
      }

      return { ok: false, detail: failureSentence(response.status, serverError ?? '', session, secrets) };
    },
  };
}

function failureSentence(status: number, error: string, session: string, secrets: readonly string[]): string {
  const id = safeText(session, secrets, 60);
  if (status === 401 || /authentication failed|unauthorized|invalid token/i.test(error)) {
    return 'Codecast did not accept the cast token. Put a current token in the file adapters.codecast.token_file names.';
  }
  if (status === 403 || /bound to a different machine/i.test(error)) {
    return 'Codecast refused the cast token for this machine. Run `cast auth` here and store the new token in the token file.';
  }
  if (/^Not sent\./.test(error) && /names \d+ sessions/.test(error)) {
    return `The id ${id} matches several codecast sessions. Attach the session again with its longer id.`;
  }
  if (/^Not sent\./.test(error)) return `Codecast held the message: session ${id} was killed and a send would restart it.`;
  if (status === 404 || /no session found/i.test(error)) {
    return `Codecast has no session ${id} that this token can message. Attach the session again from inside it.`;
  }
  if (/has ended/i.test(error)) return `Codecast session ${id} has ended, so the message was not sent. Pick another session.`;
  if (status === 413 || /too (large|big|long)|at most [\d,]+ characters/i.test(error)) {
    return 'The message is too large for codecast. Send fewer notes in one round.';
  }
  if (status === 429) return 'Codecast is rate limiting sends. The notes are saved; send the round again in a minute.';
  const said = safeText(error, secrets, 160);
  return `Codecast answered with an error (HTTP ${status})${said ? `: ${said}` : '.'}`;
}
