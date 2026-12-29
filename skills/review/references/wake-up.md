# How a session gets woken

A reviewer sends a round minutes or hours after getting the link. Something has to bring the session back when that happens. Which thing depends on where the session runs.

## Which case applies

pinshift names a session as `<provider>:<id>` and reads it from the environment, first match wins:

| Variable | Session | Who wakes it |
|---|---|---|
| `PINSHIFT_SESSION` | whatever it says | depends on the provider in it |
| `T3CODE_THREAD_ID` | `t3:<thread id>` | the service, through the T3 command line |
| `CODECAST_SESSION_ID`, else `CODECAST_CONVERSATION_ID` | `codecast:<session id>` | the service, through codecast |
| `CLAUDE_CODE_SESSION_ID` | `claude:<session id>` | the session itself: monitor, channel or `pinshift wait` |

The apps come before Claude Code because they run Claude Code inside, where its variable is set too. `pinshift status` ends with the session it sees.

Whatever the case, the wake-up text holds only the site, the round, and each note's number, kind, page path and id. The reviewer's words stay in the service until `pinshift_get` asks for them.

## T3 Code and codecast

The service pushes a message into the session when a round is sent, a note is sent back, or the reviewer writes in a thread. Nothing has to run in the session. End the turn after handing over the link.

A site can be set to start a new T3 Code thread for each round. If your thread began with a pinshift message, it is one of those: the notes in it are yours, and what the reviewer says about them later comes to this thread.

If the reviewer's panel says the round could not be delivered, the adapter is not configured on the machine the service runs on. The notes are not lost: `pinshift_list` shows them.

## Claude Code with the plugin: the monitor

The plugin ships a monitor that runs `pinshift watch --fallback`. Claude Code starts it when this skill is invoked and feeds each line it prints to the session as an event. The command prints nothing while nothing happens, so an idle review costs nothing.

`--fallback` makes the command exit at once, silently, when another path already covers the session: a T3 Code or codecast session, `PINSHIFT_CHANNEL=1`, or no pinshift service configured at all. So the monitor never doubles a wake-up.

A line looks like this:

```
pinshift: 3 review notes need you on shop (round r_8fk2m1): #4 fix /cart n_a1b2c3 new; #5 change /cart n_d4e5f6 new; #6 question /checkout n_g7h8i9 new. Read them with pinshift_list and pinshift_get, or `pinshift list --site shop`.
```

## Claude Code with the channel

A channel pushes an event into a running session without a tool call. The pinshift MCP stand-in can act as one. It needs two things at start:

```
PINSHIFT_CHANNEL=1 claude --dangerously-load-development-channels plugin:pinshift@pinshift
```

`PINSHIFT_CHANNEL=1` turns the channel on in the stand-in and the monitor off. The flag tells Claude Code to accept events from it. Without the flag the events are dropped without a word, which is why the monitor is the default.

Limits, as of Claude Code 2.1:

- Channels are a research preview and work in interactive sessions only, not with `-p` or the Agent SDK.
- They need a claude.ai or Console sign-in, not Bedrock, Vertex or Foundry.
- Team and Enterprise organisations have them off until an admin enables `channelsEnabled`.
- A server that negotiates MCP protocol revision 2026-07-28 or later is not registered as a channel. The stand-in answers with an older revision when its channel is on. If the client insists on the new one, start it with `MCP_PROTOCOL_NEGOTIATION=legacy`.

An event arrives as:

```
<channel source="pinshift" site="shop" event="round" notes="3" round="r_8fk2m1">
3 review notes need you on shop (round r_8fk2m1).
- #4 fix on /cart (n_a1b2c3), new
...
</channel>
```

## Claude Code without the plugin: a background wait

Run this as a background command (the Bash tool with `run_in_background`):

```
pinshift wait
```

It blocks until something needs the session, prints the same one line as the monitor, and exits. The exit is what brings the session back. After working through the batch, start it again if the review is still going on. Add `--site <name>` to also catch notes on that site that were routed to no session.

Do not wrap it in a loop with `sleep`, and do not run it in the foreground: a foreground call holds the turn open and hits the command timeout.

## Any other agent

`pinshift_wait` blocks for at most 50 seconds per call and returns the notes or a cursor to continue from. Calling it in a loop keeps the turn alive and spends tokens on every empty answer, so do it only when the user asked this session to stay and wait, and stop after a time agreed with them. Otherwise end the turn and list the notes when the user says they have sent.

## When nothing arrives

- `pinshift status` says whether the service is reachable and what waits.
- `pinshift_list` with `mine: true` shows what is routed to this session. An empty list with notes on the site means they were routed elsewhere: the reviewer's panel has a "Deliver to" choice, and a link made with `pinshift link` is tied to no session at all.
- On a site set to `deliver t3` (`pinshift site ls` shows it), a round goes to a new T3 Code thread unless the reviewer picks a session.
- The reviewer is offered only sessions that attached to the site and called the service in the last 14 days. A session that was away longer drops out of "Deliver to" until its next call, so attach again (or list the notes) when coming back to an old review. A site with `t3-threads on` also offers the open T3 Code threads of its project, attached or not.
- On a site in production mode a round waits until the reviewer confirms it on the service's own page. Until then nothing is routed.
