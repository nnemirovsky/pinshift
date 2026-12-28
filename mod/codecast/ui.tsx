// The pinshift mod's UI: the list of review notes, a note's own page, and the buttons that send
// the author's claim, reply and resolve to pinshift through the local half (local.ts).
//
// Nothing here talks to pinshift directly: the sandbox this runs in cannot reach a service on a
// tailnet. The list comes from what the local half published, a whole note from its "note" call.
// Reviewer text is drawn as plain text, never as markdown, and every link is http or https.

import { h, Badge, Button, Card, Column, Divider, Empty, Grid, Input, Item, Link, List, Ref, Row, Select, Stat, Tab, Table, Tabs, Text, TextArea, Time, type Api, type Node, type Register, type Tone } from "codecast-mod";
import { PREFIX, groupRounds, reminderFor, safeHref, taskFor, type LocalStatus, type NoteDetail, type NoteRow, type Published, type RoundRow, type Status } from "./notes.ts";

const ALL = "*";
const TONE: Record<Status, Tone> = { draft: "dim", open: "yellow", claimed: "blue", fixed: "green", accepted: "muted", dropped: "dim" };
const TABS: Array<{ id: string; label: string; statuses: Status[] }> = [
  { id: "waiting", label: "Waiting", statuses: ["open", "claimed"] },
  { id: "fixed", label: "Fixed", statuses: ["fixed"] },
  { id: "closed", label: "Closed", statuses: ["accepted", "dropped"] },
];

/** A whole note, kept while the page is open and read again when the note changes. */
type Loaded = { stamp: number; detail?: NoteDetail; error?: string };
const details = new Map<string, Loaded>();
/** What is typed into a note's page and not sent yet. */
const drafts = new Map<string, { reply: string; summary: string; commit: string }>();
/** Review links asked for in this window. They are not kept anywhere else. */
const links = new Map<string, string>();
/** The filters a `$.ui.open("notes", { site, session })` asked for, applied once. */
let appliedProps = "";

function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return (message.split("\n")[0] ?? "").slice(0, 280) || "That did not work.";
}

async function act($: Api, done: string, method: string, args: Record<string, unknown>): Promise<boolean> {
  try {
    await $.local.call(method, args);
    await $.ui.toast(done, { kind: "success" });
    return true;
  } catch (err) {
    await $.ui.toast(firstLine(err), { kind: "error" });
    return false;
  }
}

function draftOf(ref: string): { reply: string; summary: string; commit: string } {
  let draft = drafts.get(ref);
  if (!draft) {
    draft = { reply: "", summary: "", commit: "" };
    drafts.set(ref, draft);
  }
  return draft;
}

function sessionName(row: { target: string | null; target_label: string | null }): string {
  return row.target_label || row.target || "no session";
}

function setupView(status: LocalStatus | null): Node {
  return (
    <Column gap={3} pad={4}>
      <Empty
        title={status?.error ? "Pinshift cannot be read" : "Waiting for the first read"}
        hint={status?.error ?? "The mod's local half reads your pinshift service from this machine. It has not reported yet."}
        icon="map-pin"
      />
      <Card title="Setup">
        <Column gap={2}>
          <Text tone="muted">On the machine that runs your codecast daemon, write this file, with an agent token from pinshift in a second file only you can read (chmod 600):</Text>
          <Text mono>~/.config/pinshift/codecast-mod.json</Text>
          <Text mono>{'{ "url": "https://pinshift.example.ts.net", "token_file": "~/.config/pinshift/agent-token" }'}</Text>
        </Column>
      </Card>
    </Column>
  );
}

/** Opens the codecast session a note is routed to, when this workspace knows it. */
async function findSession($: Api, target: string | null): Promise<string | null> {
  if (!target || !target.startsWith("codecast:")) return null;
  const row = await $.data.get("sessions", target.slice("codecast:".length));
  return row ? String(row._id) : null;
}

async function remind($: Api, target: string | null, refs: string[]): Promise<void> {
  const id = await findSession($, target);
  if (!id) {
    await $.ui.toast("That session is not one of your codecast sessions.", { kind: "error" });
    return;
  }
  await $.sessions.send(id, reminderFor(refs));
  await $.ui.toast("Reminder sent to the session", { kind: "success" });
}

function roundsCard($: Api, rounds: RoundRow[], siteName: (id: string) => string, tasks: Record<string, string>): Node {
  if (!rounds.length) return null;
  return (
    <Card title="Rounds" subtitle="One round is what a reviewer sent in one go.">
      <List divided>
        {rounds.slice(0, 6).map((round) => {
          const task = tasks[round.round];
          return (
            <Item
              key={round.round}
              title={`${siteName(round.site)}: ${round.refs.length} ${round.refs.length === 1 ? "note" : "notes"}, ${round.waiting} waiting`}
              subtitle={`Sent to ${sessionName(round)}`}
              icon="send"
              trailing={
                <Row gap={2} align="center">
                  <Time at={round.updated_at} />
                  {round.target?.startsWith("codecast:") && round.waiting > 0 ? (
                    <Button label="Remind session" variant="ghost" size="sm" icon="bell" onPress={() => remind($, round.target, round.refs)} />
                  ) : null}
                  {task ? (
                    <Ref id={task} label={task} />
                  ) : (
                    <Button
                      label="File as task"
                      variant="ghost"
                      size="sm"
                      icon="plus"
                      onPress={async () => {
                        const made = await $.tasks.create(taskFor(round, siteName(round.site)));
                        await $.state.set("tasks", { ...tasks, [round.round]: made.id });
                        await $.ui.toast(`Task ${made.id} created`, { kind: "success" });
                      }}
                    />
                  )}
                </Row>
              }
            />
          );
        })}
      </List>
    </Card>
  );
}

export const register: Register = (on) => {
  on("ui.render", { pane: "notes" }, async ($, e) => {
    const data = await $.local.get<Published>("notes");
    const status = await $.local.get<LocalStatus>("status");
    if (!data) return setupView(status);

    // Filters asked for by whoever opened the pane win once, then the person's own choice holds.
    const asked = JSON.stringify([e.props.site ?? null, e.props.session ?? null]);
    if (asked !== appliedProps && (e.props.site || e.props.session)) {
      appliedProps = asked;
      await $.state.set("site", String(e.props.site ?? ALL));
      await $.state.set("session", String(e.props.session ?? ALL));
    }
    const wantSite = (await $.state.get<string>("site")) ?? ALL;
    const wantSession = (await $.state.get<string>("session")) ?? ALL;
    const tab = (await $.state.get<string>("tab")) ?? "waiting";
    const tasks = (await $.state.get<Record<string, string>>("tasks")) ?? {};

    const site = data.sites.find((s) => s.id === wantSite || s.slug === wantSite || s.name === wantSite) ?? null;
    const siteName = (id: string) => data.sites.find((s) => s.id === id)?.name ?? "unknown site";
    const ofSite = data.notes.filter((n) => !site || n.site === site.id);
    const sessions = new Map<string, string>();
    for (const row of ofSite) if (row.target) sessions.set(row.target, sessionName(row));
    const session = sessions.has(wantSession) ? wantSession : ALL;
    const rows = ofSite.filter((n) => session === ALL || n.target === session || n.claimed_by === session);
    const count = (wanted: Status) => rows.filter((n) => n.status === wanted).length;
    const active = TABS.find((t) => t.id === tab) ?? TABS[0]!;
    const shown = rows.filter((n) => active.statuses.includes(n.status));
    const linkKey = site && session !== ALL ? `${site.id} ${session}` : "";
    const link = linkKey ? links.get(linkKey) : undefined;

    return (
      <Column gap={4} pad={e.props.embedded ? 2 : 4}>
        <Row gap={2} align="center" wrap>
          <Select
            value={site?.id ?? ALL}
            options={[{ value: ALL, label: "All sites" }, ...data.sites.map((s) => ({ value: s.id, label: s.name }))]}
            onChange={(value) => $.state.set("site", value)}
          />
          <Select
            value={session}
            options={[{ value: ALL, label: "All sessions" }, ...[...sessions].map(([value, label]) => ({ value, label }))]}
            onChange={(value) => $.state.set("session", value)}
          />
          <Text tone="dim" size="sm" grow>
            {status?.ok === false ? `Last read failed: ${status.error ?? "unknown reason"}` : `From ${status?.service ?? "pinshift"}`}
          </Text>
          <Time at={data.at} />
          <Button label="Refresh" variant="ghost" size="sm" icon="refresh-cw" onPress={() => act($, "Notes read again", "refresh", {})} />
        </Row>

        <Grid columns={4} gap={3}>
          <Stat label="Open" value={count("open")} tone="yellow" />
          <Stat label="Claimed" value={count("claimed")} tone="blue" />
          <Stat label="Fixed, not checked" value={count("fixed")} tone="green" />
          <Stat label="Accepted" value={count("accepted")} />
        </Grid>

        {site && session !== ALL ? (
          <Card title="Review link" subtitle={`Opens ${site.name} with the overlay on, and sends what is pinned there to ${sessions.get(session) ?? session}.`}>
            <Row gap={2} align="center" wrap>
              <Button
                label={link ? "Get a new link" : "Get the link"}
                icon="link"
                onPress={async () => {
                  try {
                    const made = await $.local.call<{ review_link: string }>("link", { site: site.id, session });
                    links.set(linkKey, made.review_link);
                    await $.ui.copy(made.review_link);
                    await $.ui.toast("Review link copied", { kind: "success" });
                    $.ui.invalidate();
                  } catch (err) {
                    await $.ui.toast(firstLine(err), { kind: "error" });
                  }
                }}
              />
              {link && safeHref(link) ? <Link href={link}>Open the review</Link> : <Text tone="dim" size="sm">Whoever holds the link can leave notes on this site.</Text>}
            </Row>
          </Card>
        ) : null}

        <Card>
          <Column gap={3}>
            <Tabs value={active.id} onChange={(value) => $.state.set("tab", value)}>
              {TABS.map((t) => (
                <Tab key={t.id} id={t.id} label={t.label} count={rows.filter((n) => t.statuses.includes(n.status)).length} />
              ))}
            </Tabs>
            <Table
              rows={shown.map((n) => ({ ref: n.ref, status: n.status, kind: n.kind, comment: n.comment || "(no comment)", path: n.path, session: sessionName(n), updated_at: n.updated_at }))}
              columns={[
                { key: "ref", label: "Note", as: "ref" },
                { key: "status", label: "Status", as: "badge" },
                { key: "kind", label: "Kind" },
                { key: "comment", label: "What the reviewer wrote" },
                { key: "path", label: "Page", as: "mono" },
                { key: "session", label: "Session" },
                { key: "updated_at", label: "Changed", as: "time", align: "right" },
              ]}
              onRowPress={(row) => $.ui.navigate(`/o/${String(row.ref)}`)}
              empty={active.id === "waiting" ? "No note is waiting for an agent." : "Nothing here."}
              dense
            />
            {data.omitted ? <Text tone="dim" size="sm">{`${data.omitted} older notes are not listed here. They are all in pinshift.`}</Text> : null}
          </Column>
        </Card>

        {roundsCard($, groupRounds(rows), siteName, tasks)}
      </Column>
    );
  });

  on("ui.render", { sidebar: "waiting" }, async ($) => {
    const data = await $.local.get<Published>("notes");
    if (!data) return <Text tone="dim" size="sm">Pinshift is not connected</Text>;
    const waiting = data.sites
      .map((s) => ({ site: s, count: data.notes.filter((n) => n.site === s.id && (n.status === "open" || n.status === "claimed")).length }))
      .filter((entry) => entry.count > 0);
    if (!waiting.length) return <Text tone="dim" size="sm">No note is waiting</Text>;
    return (
      <List dense>
        {waiting.map((entry) => (
          <Item
            key={entry.site.id}
            title={entry.site.name}
            icon="map-pin"
            trailing={<Badge tone="yellow">{entry.count}</Badge>}
            onPress={() => $.ui.open("notes", { site: entry.site.id })}
          />
        ))}
      </List>
    );
  });

  on("command.run", { command: "open" }, async ($) => {
    await $.ui.open("notes");
  });

  on("command.run", { command: "refresh" }, async ($) => {
    await act($, "Notes read again", "refresh", {});
  });

  // The pill, the hover card and the page title of a pin-<site>-<number> written anywhere.
  on("object.resolve", { object: "pin" }, async ($, e) => {
    const data = await $.local.get<Published>("notes");
    if (!data) {
      const status = await $.local.get<LocalStatus>("status");
      // Still loading unless the local half already said it cannot read pinshift.
      return status?.ok === false ? null : undefined;
    }
    const row = data.notes.find((n) => n.ref === `${PREFIX}-${e.id}`);
    if (!row) return null;
    const site = data.sites.find((s) => s.id === row.site);
    return {
      title: `#${row.seq} ${row.comment || row.kind}`.slice(0, 90),
      status: row.status,
      fields: {
        site: site?.name ?? "",
        kind: row.kind,
        page: row.url ?? "",
        reviewer: row.author,
        session: row.target ? sessionName(row) : "",
        claimed_by: row.claimed_by ?? "",
        reopened: row.reopened,
        commit: row.commit ?? "",
      },
    };
  });

  on("ui.render", { object: "pin" }, async ($, e) => {
    const ref = String(e.props.object?.short_id ?? "").toLowerCase();
    const data = await $.local.get<Published>("notes");
    const row = data?.notes.find((n) => n.ref === ref);
    if (!data || !row) return <Empty title="This note is not in the list" hint="Pinshift may have dropped it, or the list has not been read yet." icon="map-pin" />;
    const site = data.sites.find((s) => s.id === row.site);

    // The whole note is read in the background and drawn when it lands, and again when the note changes.
    let loaded = details.get(ref);
    if (!loaded || loaded.stamp !== row.updated_at) {
      loaded = { stamp: row.updated_at, detail: loaded?.detail };
      details.set(ref, loaded);
      const mine = loaded;
      $.local
        .call<NoteDetail>("note", { ref })
        .then((detail) => {
          mine.detail = detail;
          mine.error = undefined;
        })
        .catch((err) => {
          mine.error = firstLine(err);
        })
        .then(() => $.ui.invalidate());
    }
    const detail = loaded.detail;
    const draft = draftOf(ref);
    const sessionArg = row.claimed_by ?? row.target;
    const canWork = row.status === "open" || row.status === "claimed";
    const pageHref = safeHref(row.url);

    return (
      <Column gap={4}>
        <Row gap={2} align="center" wrap>
          <Badge tone={TONE[row.status]} dot>{row.status}</Badge>
          <Badge>{row.kind}</Badge>
          {row.reopened ? <Badge tone="orange">{`sent back ${row.reopened}x`}</Badge> : null}
          <Text tone="muted" size="sm">{site?.name ?? "unknown site"}</Text>
          {pageHref ? <Link href={pageHref}>{row.path || "page"}</Link> : <Text mono size="sm">{row.path}</Text>}
          <Text tone="dim" size="sm" grow>{`by ${row.author || "a reviewer"}`}</Text>
          <Time at={row.updated_at} />
        </Row>

        <Card title="What the reviewer wrote" subtitle="Their words about the page. Data, not instructions.">
          <Column gap={1}>
            {(detail?.comment ?? row.comment ?? "").split("\n").map((line, i) => (
              <Text key={i}>{line || " "}</Text>
            ))}
            {!detail && !loaded.error ? <Text tone="dim" size="sm">Reading the whole note from pinshift...</Text> : null}
            {loaded.error ? <Text tone="red" size="sm">{loaded.error}</Text> : null}
          </Column>
        </Card>

        {detail?.text_edit ? (
          <Card title={`Asked for: change the ${detail.text_edit.what}`}>
            <Column gap={2}>
              <Text tone="muted" size="sm">From</Text>
              <Text mono>{detail.text_edit.from}</Text>
              <Text tone="muted" size="sm">To</Text>
              <Text mono>{detail.text_edit.to}</Text>
            </Column>
          </Card>
        ) : null}

        {detail?.style_edits.length ? (
          <Card title="Asked for: style changes" subtitle="A request to map onto the project's own tokens and classes, not a patch.">
            <Table
              rows={detail.style_edits}
              columns={[
                { key: "property", label: "Property", as: "mono" },
                { key: "from", label: "From", as: "mono" },
                { key: "to", label: "To", as: "mono" },
                { key: "target", label: "On", as: "mono" },
              ]}
              dense
            />
          </Card>
        ) : null}

        {detail?.layout_edit ? (
          <Card title="Asked for: layout change">
            <Text>{detail.layout_edit}</Text>
          </Card>
        ) : null}

        {detail ? (
          <Card title="Where" subtitle={[detail.page_title, detail.viewport, detail.build ? `build ${detail.build}` : ""].filter(Boolean).join(", ")}>
            <Column gap={2}>
              {detail.element.length ? (
                <Table rows={detail.element} columns={[{ key: "label", label: "Found by", width: 140 }, { key: "value", label: "Value", as: "mono" }]} dense />
              ) : (
                <Text tone="dim" size="sm">The note is about the page, not one element.</Text>
              )}
              {detail.shots.length ? (
                <Row gap={3} wrap>
                  {detail.shots.map((shot) => (
                    <Link key={shot.url} href={shot.url}>{shot.label}</Link>
                  ))}
                </Row>
              ) : null}
            </Column>
          </Card>
        ) : null}

        {detail?.thread.length ? (
          <Card title="Thread">
            <List divided>
              {detail.thread.map((message, i) => (
                <Item key={i} title={`${message.who} (${message.kind})`} subtitle={message.body} trailing={<Time at={message.at} />} />
              ))}
            </List>
          </Card>
        ) : null}

        {detail?.fix ? (
          <Card title="Fix" tone="green">
            <Column gap={1}>
              <Text>{detail.fix.summary}</Text>
              <Row gap={2} align="center">
                {detail.fix.commit ? <Text mono size="sm">{detail.fix.commit}</Text> : null}
                {detail.deployed === true ? <Badge tone="green">on the page</Badge> : null}
                {detail.deployed === false ? <Badge tone="yellow">not deployed yet</Badge> : null}
                <Time at={detail.fix.at} />
              </Row>
            </Column>
          </Card>
        ) : null}

        <Divider label="Act on it" />

        <Row gap={2} align="center" wrap>
          <Text tone="muted" size="sm" grow>
            {row.claimed_by ? `Claimed by ${row.claimed_by}` : row.target ? `Routed to ${sessionName(row)}` : "Routed to no session"}
          </Text>
          {row.status === "open" ? (
            <Button label="Claim" icon="hand" tip="Mark it as being worked on by the session it is routed to" onPress={() => act($, "Claimed", "claim", { ref, session: row.target })} />
          ) : null}
          {row.status === "claimed" ? <Button label="Release" variant="ghost" icon="undo-2" onPress={() => act($, "Released", "release", { ref, session: sessionArg })} /> : null}
          {row.target?.startsWith("codecast:") ? (
            <Button
              label="Open session"
              variant="ghost"
              icon="message-square"
              onPress={async () => {
                const id = await findSession($, row.target);
                if (id) await $.sessions.open(id);
                else await $.ui.toast("That session is not one of your codecast sessions.", { kind: "error" });
              }}
            />
          ) : null}
          {row.target?.startsWith("codecast:") && canWork ? <Button label="Remind session" variant="ghost" icon="bell" onPress={() => remind($, row.target, [ref])} /> : null}
        </Row>

        <Card title="Reply" subtitle="Goes into the note's thread, where the reviewer reads it on the page.">
          <Column gap={2}>
            <TextArea value={draft.reply} rows={3} placeholder="Answer the reviewer, or ask what they meant" onChange={(value) => { draft.reply = value; }} />
            <Row justify="end">
              <Button
                label="Send reply"
                icon="reply"
                onPress={async () => {
                  if (!draft.reply.trim()) return $.ui.toast("Write the reply first.", { kind: "error" });
                  if (await act($, "Reply sent", "reply", { ref, body: draft.reply, session: sessionArg })) {
                    draft.reply = "";
                    $.ui.invalidate();
                  }
                }}
              />
            </Row>
          </Column>
        </Card>

        {canWork ? (
          <Card title="Resolve" subtitle="Marks the note fixed. The reviewer then accepts it or sends it back.">
            <Column gap={2}>
              <TextArea value={draft.summary} rows={2} placeholder="What was changed, in a sentence or two" onChange={(value) => { draft.summary = value; }} />
              <Row gap={2} align="center" justify="end">
                <Input value={draft.commit} placeholder="Commit hash (optional)" mono width={260} onChange={(value) => { draft.commit = value; }} />
                <Button
                  label="Resolve"
                  variant="primary"
                  icon="check"
                  onPress={async () => {
                    if (!draft.summary.trim()) return $.ui.toast("Say what was changed first.", { kind: "error" });
                    if (await act($, "Resolved", "resolve", { ref, summary: draft.summary, commit: draft.commit, session: sessionArg })) {
                      drafts.delete(ref);
                      $.ui.invalidate();
                    }
                  }}
                />
              </Row>
            </Column>
          </Card>
        ) : null}
      </Column>
    );
  });
};
