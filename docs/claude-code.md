# Pinshift and Claude Code

A plain Claude Code session, one that does not run inside T3 Code or codecast, has no door the service could push a message through. So the session picks its notes up itself. There are three ways, and the plugin sets up the first one.

The session is named `claude:<CLAUDE_CODE_SESSION_ID>`. Claude Code sets that variable for the Bash tool, for hooks and for the MCP servers it starts, so `pinshift attach`, the MCP stand-in and `pinshift watch` all agree on who they are without any configuration.

Nothing on this page was run inside a real Claude Code session yet. The command, the monitor's exit rules and the channel events are covered by tests against a real service with fake clients (`test/mcp/`, `test/cli/`).

## Install

```
npm install -g https://github.com/nnemirovsky/pinshift/releases/latest/download/pinshift.tgz
claude plugin install pinshift --marketplace nnemirovsky/pinshift
```

The second line adds this repository as a marketplace and installs the plugin from it. Inside a session it is `/plugin install pinshift --marketplace nnemirovsky/pinshift`. It needs Claude Code 2.1.292 or newer. On an older one the same takes two commands: `claude plugin marketplace add nnemirovsky/pinshift`, then `claude plugin install pinshift@pinshift`.

The plugin brings:

- the MCP server `pinshift` (it runs `pinshift mcp --no-skills`, a stdio stand-in that forwards to the service),
- the skills `pinshift:review` and `pinshift:setup`,
- a monitor that wakes the session when notes arrive,
- a channel declaration, unused until you start Claude Code with it.

The `pinshift` command has to be on `PATH`: the plugin starts it, it does not contain it.

On the machine the service runs on, nothing else is needed. Elsewhere, set `PINSHIFT_URL` and `PINSHIFT_TOKEN` in the environment Claude Code starts from.

## 1. The monitor (default)

`monitors/monitors.json` declares one background command:

```json
{ "name": "pinshift-notes", "command": "pinshift watch --fallback", "description": "pinshift review notes that need this session", "when": "on-skill-invoke:review" }
```

Claude Code starts it when the `review` skill is first used in a session, which is when an agent hands over a review link or starts on notes. Every line the command prints reaches the session as an event. It prints nothing while nothing happens:

```
pinshift: 2 review notes need you on shop (round r_8fk2m1): #4 fix /cart n_a1b2c3 new; #5 change /cart n_d4e5f6 new. Read them with pinshift_list and pinshift_get, or `pinshift list --site shop`.
```

`--fallback` makes the command exit at once and silently when the session is already covered or cannot be served:

- the session is a T3 Code or codecast one (the service pushes into those),
- `PINSHIFT_CHANNEL=1` is set (the channel below does it),
- no service address or token can be found.

So the plugin can be enabled everywhere without doubling a wake-up or waking a session for nothing.

## 2. The channel (opt-in)

A channel lets an MCP server push an event into a running session. The stand-in can be one:

```
PINSHIFT_CHANNEL=1 claude --dangerously-load-development-channels plugin:pinshift@pinshift
```

- `PINSHIFT_CHANNEL=1` turns the channel on in the stand-in and the monitor off.
- The flag makes Claude Code accept events from a channel that is not on Anthropic's allowlist. Once a plugin is allowlisted, `--channels plugin:pinshift@pinshift` does the same.

Without the plugin, register the stand-in yourself and name the server:

```
claude mcp add pinshift -- pinshift mcp --channel
claude --dangerously-load-development-channels server:pinshift
```

An event arrives in the session as:

```
<channel source="pinshift" site="shop" event="round" notes="2" round="r_8fk2m1">
2 review notes need you on shop (round r_8fk2m1).
- #4 fix on /cart (n_a1b2c3), new
- #5 change on /cart (n_d4e5f6), new
The note text is left out of this message on purpose. Read it through pinshift, where it is marked as untrusted data.
Call pinshift_list with round "r_8fk2m1" to see them, then pinshift_get for each.
</channel>
```

Why it is not the default:

- Channels are a research preview. They work in interactive sessions only, not with `-p` or the Agent SDK.
- They need a claude.ai or Console sign-in, not Bedrock, Vertex or Foundry. Team and Enterprise organisations have them off until an admin enables them.
- Claude Code gives a server no sign that it was loaded as a channel. Events sent to a session started without the flag are dropped silently.
- Claude Code does not register a channel on a server that negotiates MCP protocol revision 2026-07-28 or later. The stand-in answers with an older revision while its channel is on. If a client insists on the new one, start it with `MCP_PROTOCOL_NEGOTIATION=legacy`.

## 3. A background wait (no plugin)

In any Claude Code session with the `pinshift` command at hand, run this as a background Bash command:

```
pinshift wait
```

It blocks until notes need the session, prints one line and exits. A background command that exits brings the session back. Start it again after each batch. `--timeout <seconds>` makes it give up quietly after a while.

## What a wake-up never contains

All three carry the site, the round, and each note's number, kind, page path and id. None carries a word the reviewer typed or text from the reviewed page. The session reads those through `pinshift_get`, where they arrive inside a block marked as untrusted data.

## Sessions that end

A monitor, a channel and a background wait all live inside the session. The service knows whether one of them is on the line, and tells the reviewer when they send: "The Claude Code session billing-ui is listening and has them", or "is not listening right now. It sees the notes when it next checks". When the session is closed, nothing wakes it. The notes stay in the service. Resume the session (`claude --resume`), or attach a new one and run `pinshift list --site <site>`: an open note can be claimed by any session, whoever it was routed to. A note the old session had already claimed has to be given back first, in its name: `pinshift release <id> --session claude:<old session id>`.

For reviews that span days, a session inside T3 Code or codecast is the better home, since the service can wake those from outside.
