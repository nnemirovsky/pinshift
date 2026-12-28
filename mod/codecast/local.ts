// The pinshift mod's local half. The codecast daemon runs it on the author's machine, which is
// where the pinshift service can be reached (it sits on the tailnet, out of reach of codecast's
// servers and of the sandbox the mod's UI runs in). It reads the notes, publishes a short list for
// the UI, and passes the author's claim, reply and resolve on to pinshift.
//
// The agent token is read from a file each time it is needed. It is never published, never
// returned by a call and never written to the log.

import type { LocalApi, LocalCaller, LocalRegister } from "codecast-mod/local";
import { detailOf, parseSessionText, safeHref, summarize, type LocalStatus, type NoteDetail } from "./notes.ts";
import { loadConfig, readToken, scrub, type ModConfig } from "./setup.ts";

const POLL_MS = 15_000;
const TIMEOUT_MS = 10_000;

type Json = Record<string, any>;

/** Which pinshift note each published name stands for, from the last read. */
let ids = new Map<string, string>();
let siteIds = new Set<string>();
let lastNotes = "";
let lastStatus = "";

async function request(config: ModConfig, method: "GET" | "POST", path: string, body?: Json): Promise<Json> {
  const token = readToken(config.token_file);
  let res: Response;
  try {
    res = await fetch(`${config.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A redirect would carry the token to wherever it points.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    throw new Error(name === "TimeoutError" ? `The pinshift service did not answer within ${TIMEOUT_MS / 1000} seconds.` : "The pinshift service could not be reached from this machine.");
  }
  const text = await res.text();
  let json: Json | null = null;
  try {
    json = JSON.parse(text) as Json;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const said = scrub(json?.error?.message ?? "", token);
    if (res.status === 401) throw new Error("The pinshift service refused the token. Check the token file the mod's config names.");
    throw new Error(said || `The pinshift service answered HTTP ${res.status}.`);
  }
  if (!json || typeof json !== "object") throw new Error("The pinshift service sent an answer that is not JSON.");
  return json;
}

function listOf(json: Json, key: string): Json[] {
  const value = Array.isArray(json) ? json : json[key];
  return Array.isArray(value) ? (value as Json[]) : [];
}

function publishStatus($: LocalApi, status: LocalStatus): void {
  // The time is left out of the comparison, so an unchanged state is not written again every poll.
  const key = JSON.stringify([status.ok, status.service, status.error]);
  if (key === lastStatus) return;
  lastStatus = key;
  $.publish("status", status);
}

/** Reads sites and notes and publishes the list when it changed. Returns the config it read with. */
async function refresh($: LocalApi): Promise<ModConfig> {
  let config: ModConfig | null = null;
  try {
    config = loadConfig(process.env);
    const sites = listOf(await request(config, "GET", "/api/sites"), "sites");
    // One read per site: the site is the one filter every version of the service takes.
    const notes: Json[] = [];
    for (const site of sites) notes.push(...listOf(await request(config, "GET", `/api/notes?site=${encodeURIComponent(String(site.id))}`), "notes"));
    const result = summarize(sites, notes, Date.now());
    ids = result.ids;
    siteIds = new Set(result.published.sites.map((site) => site.id));
    const key = JSON.stringify([result.published.sites, result.published.notes, result.published.omitted]);
    if (key !== lastNotes) {
      lastNotes = key;
      $.publish("notes", result.published);
    }
    publishStatus($, { ok: true, at: Date.now(), service: new URL(config.url).host, error: null });
    return config;
  } catch (err) {
    const message = scrub((err as Error)?.message ?? err, null);
    publishStatus($, { ok: false, at: Date.now(), service: config ? new URL(config.url).host : null, error: message });
    throw new Error(message);
  }
}

/**
 * Once the mod is shared, every member of its team can call into this half, and it acts with the
 * author's pinshift token on the author's machine. So only the author is answered.
 */
function authorOnly(caller: LocalCaller | undefined): void {
  if (caller?.is_author !== true) throw new Error("Only the person who installed the pinshift mod can read or change notes through it.");
}

async function noteId($: LocalApi, ref: unknown): Promise<{ id: string; ref: string; config: ModConfig }> {
  const name = String(ref ?? "").toLowerCase();
  let config: ModConfig | null = null;
  if (!ids.has(name)) config = await refresh($);
  const id = ids.get(name);
  if (!id) throw new Error(`Pinshift has no note ${name.slice(0, 90)}.`);
  return { id, ref: name, config: config ?? loadConfig(process.env) };
}

function sessionOf(value: unknown): Json {
  const session = parseSessionText(value);
  return session ? { session } : {};
}

function text(value: unknown, what: string, max: number): string {
  const out = String(value ?? "").trim();
  if (!out) throw new Error(`${what} is empty.`);
  if (out.length > max) throw new Error(`${what} is longer than ${max} characters.`);
  return out;
}

async function change($: LocalApi, e: { args: any; caller?: LocalCaller }, action: "claim" | "release" | "reply" | "resolve", body: Json): Promise<{ ok: true }> {
  authorOnly(e.caller);
  const note = await noteId($, e.args?.ref);
  await request(note.config, "POST", `/api/notes/${encodeURIComponent(note.id)}/${action}`, { ...body, ...sessionOf(e.args?.session) });
  await refresh($).catch(() => undefined);
  return { ok: true };
}

export const register: LocalRegister = (on) => {
  on("local.start", async ($) => {
    await refresh($).catch((err) => console.error(`pinshift: ${(err as Error).message}`));
    $.every(POLL_MS, () => refresh($).catch(() => undefined));
  });

  on("local.call", { method: "refresh" }, async ($, e) => {
    authorOnly(e.caller);
    await refresh($);
    return { ok: true };
  });

  on("local.call", { method: "note" }, async ($, e): Promise<NoteDetail> => {
    authorOnly(e.caller);
    const note = await noteId($, e.args?.ref);
    const json = await request(note.config, "GET", `/api/notes/${encodeURIComponent(note.id)}`);
    return detailOf((json.note ?? json) as Json, note.ref);
  });

  on("local.call", { method: "claim" }, ($, e) => change($, e, "claim", {}));
  on("local.call", { method: "release" }, ($, e) => change($, e, "release", {}));
  on("local.call", { method: "reply" }, ($, e) => change($, e, "reply", { body: text(e.args?.body, "The reply", 8000) }));
  on("local.call", { method: "resolve" }, ($, e) => {
    const commit = String(e.args?.commit ?? "").trim();
    if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error("The commit must be a commit hash.");
    return change($, e, "resolve", { summary: text(e.args?.summary, "The summary", 4000), commit: commit || null });
  });

  // A review link for a session that is already attached to the site. It lets its holder leave
  // notes on that site, so it goes back to the caller only and is never published.
  on("local.call", { method: "link" }, async ($, e) => {
    authorOnly(e.caller);
    const config = await refresh($);
    const site = String(e.args?.site ?? "");
    if (!siteIds.has(site)) throw new Error("Pinshift has no such site.");
    const session = parseSessionText(e.args?.session);
    if (!session) throw new Error("A review link needs the session it belongs to.");
    const page = safeHref(e.args?.url);
    const json = await request(config, "POST", "/api/attach", { site, session, ...(page ? { url: page } : {}) });
    const link = safeHref(json.review_link);
    if (!link) throw new Error("The pinshift service gave no review link.");
    return { review_link: link };
  });
};
