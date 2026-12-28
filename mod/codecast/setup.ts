// What the local half needs from the machine it runs on: its config file and the agent token.
// Kept apart from notes.ts so the sandboxed UI never bundles a node: import.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { clean } from "./notes.ts";

type Json = Record<string, any>;


export interface ModConfig {
  url: string;
  token_file: string;
}

export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

/** Where the local half looks for its settings: PINSHIFT_MOD_CONFIG, else `<config dir>/pinshift/codecast-mod.json`. */
export function configPath(env: Record<string, string | undefined>): string {
  if (env.PINSHIFT_MOD_CONFIG) return resolve(expandHome(env.PINSHIFT_MOD_CONFIG));
  const base = env.XDG_CONFIG_HOME ? expandHome(env.XDG_CONFIG_HOME) : join(homedir(), ".config");
  return join(base, "pinshift", "codecast-mod.json");
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** The service address, checked: the token rides on every request, so it is https unless it is this machine. */
export function checkServiceUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("The pinshift mod has no service address. Set \"url\" in its config file.");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("The pinshift service address in the mod's config file is not a URL.");
  }
  if (url.username || url.password) throw new Error("The pinshift service address must not hold a user name or password.");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new Error("The pinshift service address must start with https://, or be http:// on this machine.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** The settings from the file's text, with PINSHIFT_URL and PINSHIFT_TOKEN_FILE taking precedence. */
export function parseConfig(text: string | null, env: Record<string, string | undefined>): ModConfig {
  let file: Json = {};
  if (text !== null) {
    try {
      file = JSON.parse(text) as Json;
    } catch {
      throw new Error("The pinshift mod's config file is not valid JSON.");
    }
    if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("The pinshift mod's config file must hold a JSON object.");
  }
  const tokenFile = env.PINSHIFT_TOKEN_FILE || file.token_file;
  if (typeof tokenFile !== "string" || !tokenFile.trim()) throw new Error("The pinshift mod has no token file. Set \"token_file\" in its config file.");
  return { url: checkServiceUrl(env.PINSHIFT_URL || file.url), token_file: resolve(expandHome(tokenFile.trim())) };
}

export function loadConfig(env: Record<string, string | undefined>): ModConfig {
  const path = configPath(env);
  let text: string | null = null;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    if (!env.PINSHIFT_URL || !env.PINSHIFT_TOKEN_FILE) throw new Error(`The pinshift mod is not set up on this machine: ${path} does not exist. It needs {"url": "https://...", "token_file": "..."}.`);
  }
  return parseConfig(text, env);
}

/**
 * The agent token, read when it is needed and never kept. The file must be the user's alone:
 * anyone who can read it can claim and resolve notes. Errors never hold the file's content.
 */
export function readToken(path: string): string {
  let mode: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("not a file");
    mode = stat.mode;
  } catch {
    throw new Error(`The pinshift token file ${path} cannot be read.`);
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) throw new Error(`The pinshift token file ${path} is readable by other users. Run: chmod 600 ${path}`);
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`The pinshift token file ${path} cannot be read.`);
  }
  if (!/^ps_[ax]_[A-Za-z0-9_-]{16,200}$/.test(token)) throw new Error(`The pinshift token file ${path} must hold one agent token (it starts with ps_a_).`);
  return token;
}

/** Text from the service or the network, with the token taken out, for a message a person reads. */
export function scrub(text: unknown, token: string | null): string {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("[token]").split(encodeURIComponent(token)).join("[token]");
  return clean(out.replace(/ps_[rax]_[A-Za-z0-9_-]{8,}/g, "[token]"), 300);
}
