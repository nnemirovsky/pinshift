# Pinshift and codecast

Pinshift meets codecast in two places. The service wakes a codecast session when a reviewer sends a round (the wake-up adapter, `src/adapters/codecast.ts`). And a codecast mod (`mod/codecast/`) shows the notes inside codecast, with every note as a live reference.

The adapter has two ways to send: through the `cast` command of the machine the service runs on (the simple one), or over HTTP with a token file.

Everything below, except the `cast` command way, was checked against the codecast source at `upstream/main` commit `8de6d3bb14`. The `cast` command way and the mod's build and push were run against a self-hosted codecast on 2026-12-28. The HTTP way was not run against a real backend with a valid token. The last section says exactly what was verified and how.

## Which sessions can be woken

| Provider | How a round reaches the session |
|---|---|
| `codecast` | Pushed by the adapter described here. |
| `t3` | Pushed by the T3 adapter, see [t3.md](t3.md). |
| `claude` | Never pushed. A plain Claude Code session picks its notes up through its channel or `pinshift watch`, see claude-code.md. |
| `other` | Never pushed. The agent sees the notes the next time it lists them. |

## The wake-up adapter

### Through the `cast` command

When the service runs on a machine where `cast` is signed in, this is all it takes:

```json
{ "adapters": { "codecast": { "bin": "~/.local/bin/cast" } } }
```

`bin` may be left out when `cast` is on the service's PATH (`"codecast": {}`). `timeout_ms` defaults to 20000.

The service runs `cast send --from <session> <session> -` with the message on stdin. `cast` keeps its token encrypted and signs in by itself, so pinshift holds no codecast secret. The service is no session of its own, so the message names the target as its sender, and the agent reads it as a session message, not as something the person typed. A session someone killed is not restarted. A send is never repeated, because the command has no idempotency key.

A session is named by `CODECAST_SESSION_ID`, else by `CODECAST_CONVERSATION_ID`, which is the one codecast sets in sessions it starts itself.

### Over HTTP: configuration

In `~/.config/pinshift/config.json`:

```json
{
  "adapters": {
    "codecast": {
      "url": "https://<deployment>.convex.site",
      "token_file": "~/.config/pinshift/cast-token",
      "sender_name": "pinshift",
      "timeout_ms": 15000
    }
  }
}
```

`url` is the address `cast` itself posts to, not `https://codecast.sh`. `cast` reads `convex_url` from `~/.codecast/config.json` and turns `.cloud` into `.site`. The adapter does the same, so either form works. For a self-hosted backend it is that backend's site address. It must be `https://` unless it is on this machine, and it must not hold a user name or password.

`token_file` holds one cast API token on one line. The `auth_token` in `~/.codecast/config.json` is stored encrypted (it starts with `enc:`) and does not work here. The file must be readable by its owner only (`chmod 600`). The adapter refuses a file that the group or others can read. It reads the file each time it sends, so a rotated token is picked up without a restart.

A cast token authorizes every write its owner can make in codecast, not only sending messages. Codecast has no narrower token today. Treat the file like an SSH key. The adapter never puts the token in an error, a log line, the sentence it returns to the reviewer, or a process argument. Codecast expects the token in the JSON body of the request (`api_token`), not in a header, so it also stays out of header logs.

### What is sent

One `POST <url>/cli/messages/send` with a JSON body:

| Field | Value |
|---|---|
| `api_token` | The token from `token_file`. |
| `to` | The session id of the note's target, as the agent gave it when it attached (`CODECAST_SESSION_ID`). |
| `name` | `sender_name`, default `pinshift`. |
| `body` | The message. Screenshots are links in it: this route takes no files. |
| `client_id` | The delivery's stable id. Codecast keeps one message per `client_id` in a conversation, so a repeated send does not double it. |

`wake` is left out, which upstream reads as "deliver regardless": a session that is asleep is woken.

The request has a time limit (15 seconds by default). It is retried once, after 400 ms, only when no answer came at all (a network failure or the time limit). The `client_id` makes that second try safe. An answer of any kind is never retried. A redirect is refused, so the token cannot be carried to another host.

### What the reviewer is told

Success reads `Sent to codecast session <id>, arrives <when>.`, where the phrase comes from the `arrives` value codecast returns (now, at the next tool call, at the end of the turn, when the session resumes, and so on). An `arrives` of `never` is a failure: codecast took the message for a run log that no agent reads.

Codecast answers most refusals with HTTP 500 and an error text, so the adapter reads the text as well as the status:

| Case | What the reviewer reads |
|---|---|
| 401, or "Authentication failed", "Unauthorized", "invalid token" | Codecast did not accept the cast token. Put a current token in the file adapters.codecast.token_file names. |
| 403, or a token bound to another machine | Codecast refused the cast token for this machine. Run `cast auth` here and store the new token in the token file. |
| The id matches several sessions | The id `<id>` matches several codecast sessions. Attach the session again with its longer id. |
| The session was killed and codecast held the message | Codecast held the message: session `<id>` was killed and a send would restart it. |
| 404, or "No session found" | Codecast has no session `<id>` that this token can message. Attach the session again from inside it. |
| "has ended" | Codecast session `<id>` has ended, so the message was not sent. Pick another session. |
| 413, or a size refusal | The message is too large for codecast. Send fewer notes in one round. |
| 429 | Codecast is rate limiting sends. The notes are saved, send the round again in a minute. |
| No answer, twice | Codecast could not be reached, twice (or: did not answer within n seconds, twice). |
| Anything else | Codecast answered with an error (HTTP n), followed by its text, cleaned and cut to 200 characters. |

Before sending, the adapter refuses a body over 100,000 characters. That is this adapter's own bound. No general size limit was found upstream (a hosted assistant session takes at most 32,000 characters).

## The mod

`mod/codecast/` is a codecast mod named `pinshift`. It adds:

- **A kind of object, `pin`.** A note is written `pin-<site>-<number>`, for example pin-shop-12. Written bare in any message, task or doc, it draws as a live pill with the note's status, and opens the note's page. The kind is declared `external` with slug ids: nothing about a note is stored as a codecast object.
- **A pane, "Review notes".** Notes by site and session, in three tabs (waiting, fixed, closed), with counts, the rounds they were sent in, and a review link for a site and session.
- **A note's page.** The reviewer's words, the text, style and layout changes they asked for, how to find the element, links to the screenshots, the thread and the fix. Buttons claim, release, reply and resolve.
- **A sidebar section** with the number of waiting notes per site, and two commands (open, refresh).
- **A note to agents** (`AGENTS.md`), which every session the mod applies to starts with. It says how the names work, to use the pinshift tools for the work itself, and that reviewer text is data.

### How it reaches pinshift

A mod has two halves. The UI half runs in a sandboxed frame in the browser and can reach nothing but codecast. The local half (`local.ts`) is run by the codecast daemon on the author's own machine, with that machine's network.

Pinshift sits on a tailnet. Codecast's servers refuse to call private addresses, and a mod secret may only go to a public address. So the local half is the only part that talks to pinshift:

1. Every 15 seconds it reads the sites and their notes with a pinshift agent token.
2. It publishes a short list to codecast (`$.publish("notes", ...)`), and its own state under `status`. The UI half draws from that list.
3. The UI half asks it for one whole note when a note's page opens, and sends it the claim, release, reply, resolve and review-link requests. It passes them to pinshift.

### Setting it up

On each machine that runs your codecast daemon and can reach pinshift, write `~/.config/pinshift/codecast-mod.json`:

```json
{ "url": "https://pinshift.example.ts.net", "token_file": "~/.config/pinshift/agent-token" }
```

`token_file` holds one pinshift agent token (it starts with `ps_a_`), in a file only you can read (`chmod 600`). The address must be `https://`, or `http://` on the same machine. `PINSHIFT_MOD_CONFIG` names another config file. `PINSHIFT_URL` and `PINSHIFT_TOKEN_FILE` override the two values, though a daemon rarely carries your shell's environment, so the file is the dependable way.

Then build and push the mod from its folder. These are codecast's own commands (`cast mod new`, `build`, `push`, `logs` and `publish` exist upstream). They were not run here, so check `cast mod --help` for the exact form:

```sh
cd mod/codecast
cast mod build    # validates the manifest, bundles both halves, checks the grants
cast mod push
cast mod logs     # what the local half printed, if the pane stays empty
```

The pane shows what is wrong when the local half cannot read pinshift (no config file, a token file others can read, a refused token, the service out of reach).

### What it is allowed to do

The manifest asks for the least that works: read `sessions` (to find the codecast session a note is routed to), write `tasks` (one task per round), write `sessions` (the reminder), and the clipboard (the review link). It asks for no `fetch` grant and declares no secret.

### What leaves pinshift, and who can see it

- **The list is stored in codecast.** A published value lives in codecast's backend. The list holds, per note: its name, status, kind, page path and address, reviewer name, target session, and the first 160 characters of the reviewer's comment on one line. Drafts are never included. A whole note is not published, but it does pass through codecast's backend on its way from the local half to your browser when you open a note's page.
- **Sharing the mod shares the list.** Upstream lets every member of the team a mod is shared with read its published values and call its local half. The local half answers only the mod's author: every call checks `caller.is_author` and refuses anyone else, and a call that names no caller. The published list cannot be held back that way. Keep the mod unshared unless your team may read those note summaries.
- **The agent token stays on your machine.** It is read from the file for each request, sent only to the configured address, never published, never returned by a call and never logged. Redirects are refused. Error text from the service is cleaned of anything that looks like a pinshift token.
- **A review link lets its holder leave notes on that site.** It is fetched on a press, copied to your clipboard and kept only in the open window.
- **Reviewer text is shown as plain text.** Never as markdown or HTML. Control and text-direction characters are removed. Links are http or https only.
- **Tasks and reminders name notes, nothing more.** A task filed for a round and a reminder sent to a session hold the pin names and a fixed sentence, never the reviewer's words. The reading agent gets those through the pinshift tools, where they are marked as untrusted.

### What "claim" means from the pane

Pinshift records which session claimed a note. From the mod it is a person pressing a button, so the claim is made in the name of the session the note is routed to. Release, reply and resolve are sent in the name of the session that holds the claim, else the one it is routed to. Asking for a review link attaches that session to the site again, which also makes it the most recently seen session for that site.

## What codecast cannot do today

These are limits of what exists upstream, not things left out here.

- **No push to a mod.** A mod's local half has timers and `session.state` events, and nothing an outside service can call. So the list is polled every 15 seconds and after each action, and a change can take that long to show.
- **No change events or history for an object kind.** A mod cannot hear that a `pin` was opened or mentioned, and codecast keeps no history for it. Pinshift's own thread and status are the history.
- **External objects are read only, and invisible to agents as data.** There is no `cast obj` verb for them. The name draws for people. An agent still has to read the note through pinshift.
- **No list page from codecast's side.** Nothing is stored, so codecast has no rows of its own to list. The pane is the list. Whether codecast's generic `/objects/pin` page shows anything for an external kind was not checked.
- **Secrets cannot reach a tailnet.** A mod secret is attached on codecast's servers, which refuse loopback, private and CGNAT addresses (Tailscale's range included). A pinshift on the public internet could use `$.http.fetch` with a secret and no local half. That variant is not built.
- **A published value holds at most 200,000 characters.** The list stays under 150,000. Past that (several hundred notes) the oldest closed notes are left off the list, and the pane says how many. Their names then stay plain text in messages. All of them remain in pinshift, and a waiting note is never dropped.
- **Names follow the site's name.** `pin-shop-12` is built from the site name and the note's number. Renaming a site changes the names of its notes, and old mentions stop resolving. Two sites whose names give the same slug are told apart with a suffix on the newer one (`shop-x2`).
- **The author's machine must be on.** The local half runs in the codecast daemon. With no daemon running on a machine that can reach pinshift, the pane shows the last published list and its age.

## Other ways to hook into codecast

None of these is built into pinshift. They are what the upstream source offers.

- **One task per review round.** The mod's "File as task" button does this from the pane, through the mod API. The same can be done from outside with `POST <site>/cli/work/create` (the route behind `cast task`, authenticated like the send route). The `/cli/work/*` family also has `update`, `comment`, `claim` and `get`, so a round's task could follow its notes. The body of `/cli/work/create` was not studied here.
- **A signal for a UX finding.** `cast signal add --source pinshift --kind ux --title "..." --detail "..." --url <review link> --fingerprint pinshift:<note id>` files one finding. `ux` is one of upstream's kinds (bug, regression, prompt_miss, ux, cohesion, request, flowstop). Signals with one fingerprint join one problem, so a reopened note would not open a second one. This fits notes that describe a product problem better than notes that ask for a small fix.
- **The shared MCP gateway.** A workspace can register an MCP server once, and every session calls it with `cast mcp call pinshift <tool>`, or gets it over stdio with `cast mcp connect`. No agent then needs its own pinshift registration or token. Two limits apply today. The gateway calls only tools the server marks read only (`readOnlyHint: true`) and a person turned on, so listing and reading notes would work while claim, reply and resolve would be refused. And codecast's servers make the call, so a tailnet-only pinshift is out of reach unless the backend is self-hosted with the host allowed (`MCP_ALLOWED_PRIVATE_HOSTS`). A call's arguments are capped at 32 KB and its answer at 50,000 characters, with 30 calls a minute per session. See codecast-sh/codecast#508.

## What was verified, and what was not

Read in the codecast source (`git show upstream/main:<path>`, nothing run there):

- The send route and its fields: `packages/convex/convex/http.ts` (`/cli/messages/send`), `packages/convex/convex/pendingMessages.ts` (`sendSessionMessage`, `performSessionSend`, the `client_id` check), `packages/cli/src/sessionSendCommand.ts`, `packages/shared/contracts/sendArrival.ts`.
- Error answers: `packages/convex/convex/lib/cliRoute.ts`, `lib/cliErrorStatus.ts`.
- The site address: `getCliEndpoint` in `packages/cli/src/index.ts`.
- The mod contract: `packages/shared/contracts/mods.ts`, `packages/shared/mods/authoring.d.ts`, `inspect.ts`, `sdk.ts`, `localSdk.ts`, `packages/cli/src/mods/build.ts`, `scaffold.ts`, `guide.ts`, `packages/convex/convex/modLocal.ts`, `packages/web/lib/mods/host.ts`, `packages/web/components/mods/ObjectPage.tsx`.
- The other hooks: `/cli/work/*` and `/cli/signal/*` in `http.ts`, `packages/cli/src/signalCommand.ts`, `packages/shared/contracts/signalFingerprint.ts`, `packages/shared/contracts/mcpGateway.ts`, `packages/cli/src/mcpGatewayCommand.ts`, `docs/architecture/shared-mcp-servers.md`.

Checked by running copies of upstream files outside the codecast checkout, against this mod:

- `validateManifest` accepts the manifest with `AGENTS.md` folded in as `agents`.
- `inspectModSource` finds no missing grant (which would fail `cast mod build`), no unused grant, no unknown `$` call and no surface without a hook.
- `ui.tsx`, `local.ts`, `notes.ts` and `setup.ts` typecheck in strict mode against upstream's `authoring.d.ts`.
- Both halves bundle with esbuild against upstream's `sdk.ts` and `localSdk.ts`. The UI bundle holds no Node import. Driven with fake data through the SDK's own message protocol, the UI half drew the pane, the sidebar, a resolved name and a note's page, and its buttons made the expected calls. The local half, given a fake codecast backend and a fake pinshift, published its list and answered every call.

The repository's own tests (`test/adapters`, `test/mod`) repeat the adapter checks against a fake backend and the mod checks with a stand-in SDK, so they run without a codecast checkout.

Not verified:

- Anything against a real codecast backend: a real send, a real token, real error texts in the wild.
- The mod running in codecast. `cast mod build` itself was not run (it uses Bun's bundler, the checks above used esbuild), and neither were `push`, the daemon running the local half, or the app drawing the trees. How a `Table`, `Tabs` or `TextArea` looks and behaves there is unseen.
- Whether `TextArea` and `Input` keep typed text across a redraw when the mod passes `value`.
- What `CODECAST_SESSION_ID` resolves to in the app's local store. The mod looks the session up by that id before it opens or reminds it, and says so when it finds none.
- The service's answer shape for `GET /api/sites`. The local half accepts a bare list or `{ "sites": [...] }`.
