// The service's configuration file and the seam between the service and the wake-up adapters.

import type { OpenThread, SessionProvider, SessionRef } from './types.ts';

/** `~/.config/pinshift/config.json`, mode 600. Every field has a default. */
export interface PinshiftConfig {
  /** Address the service listens on. Keep it on loopback and put HTTPS in front (for example `tailscale serve`). */
  listen: { host: string; port: number };
  /**
   * The HTTPS address browsers and agents reach the service at. Review links, script tags and
   * screenshot links are built from it. A page served over HTTPS cannot call a plain HTTP service.
   */
  public_url: string;
  /** Database, screenshots and the admin token live here. Default `~/.local/share/pinshift`. */
  data_dir: string;
  adapters: {
    codecast?: CodecastAdapterConfig | CastCommandAdapterConfig;
    t3?: T3AdapterConfig;
  };
}

export interface CodecastAdapterConfig {
  /**
   * The address `cast` itself posts to: the backend's "site" address, which is `convex_url` from
   * `~/.codecast/config.json` (a `.convex.cloud` host is turned into `.convex.site` for you), or a
   * self-hosted backend's site address. Not `https://codecast.sh`, which does not forward `/cli/*`.
   * Must be https unless it is this machine.
   */
  url: string;
  /**
   * File that holds the cast API token, mode 600. A cast token authorizes every write in codecast,
   * so it is read by the service at send time and never reaches a config value, a page or a log.
   */
  token_file: string;
  /** Name the message is signed with. Default `pinshift`. */
  sender_name?: string;
  /** How long one request may take, in milliseconds. Default 15000. */
  timeout_ms?: number;
}

/**
 * Codecast through the `cast` command of the machine the service runs on. The command signs itself in,
 * so pinshift holds no token. Used when `url` and `token_file` are not both set.
 */
export interface CastCommandAdapterConfig {
  /** Path of the `cast` binary. Default: found on PATH. */
  bin?: string;
  /** How long the `cast` command may take, in milliseconds. Default 20000. */
  timeout_ms?: number;
}

export interface T3AdapterConfig {
  /** Path of the `t3` binary. Default: found on PATH. */
  bin?: string;
  /** T3 base directory, when it is not the default. */
  base_dir?: string;
  /** How long the `t3` command may take, in milliseconds. Default 20000. */
  timeout_ms?: number;
}

/** One wake-up: a short message for a session, with links it can open. */
export interface Delivery {
  target: SessionRef;
  /** One line, for example `pinshift: 3 notes on staging`. */
  title: string;
  /** The message. Plain text with light Markdown. Text typed by a reviewer is already fenced as untrusted. */
  body: string;
  /** Screenshots on disk, for adapters that can attach images. Others rely on the links in the body. */
  files: Array<{ path: string; mime: string; name: string }>;
  /** Stable id of this delivery, so an adapter can make the send idempotent. */
  client_id: string;
}

export interface DeliveryResult {
  ok: boolean;
  /** A sentence for the reviewer: where it went, or why it did not. Never holds a token. */
  detail: string;
}

/** What the service calls to wake a session. Built by `createDeliverer` in src/adapters. */
export interface Deliverer {
  /** Whether an adapter for this provider is configured. */
  supports(provider: SessionProvider): boolean;
  deliver(delivery: Delivery): Promise<DeliveryResult>;
  /** T3 Code's part beyond waking a thread. Missing when its adapter is not configured. */
  t3?: ThreadStarter;
}

export interface ThreadStarter {
  /** Starts one thread with this message. Never repeated by itself: T3 has no key that would make a second try safe. */
  start(request: { project: string; base: string; title: string; body: string }): Promise<StartResult>;
  /** The threads of a project that are not settled, newest first. */
  threads(project: string): Promise<{ ok: true; threads: OpenThread[] } | { ok: false; detail: string }>;
}

/** `detail` is a sentence for the reviewer, as in DeliveryResult. */
export type StartResult = { ok: true; session: SessionRef; detail: string } | { ok: false; detail: string };
