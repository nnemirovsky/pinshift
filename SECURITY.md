# Security policy

## Reporting a vulnerability

Report privately through GitHub, not in a public issue:

**[Open a private security advisory](https://github.com/nnemirovsky/pinshift/security/advisories/new)**

The report is visible only to the maintainer ([@nnemirovsky](https://github.com/nnemirovsky)) until an advisory is published, so nothing sensitive is exposed while a fix is prepared. Expect an acknowledgement within a week.

If the form is unavailable, open a normal issue that says only "I would like a private channel for a security report", with no details, and a private advisory will be opened for you.

Never attach real credentials, tokens, personal data or private files to a report. Describe the shape of the problem instead.

## Supported versions

Only the latest release gets security fixes.

## Scope

pinshift puts a script on other people's pages and carries text from a browser to a coding agent, so these count as vulnerabilities:

- Anyone who is not signed in as a reviewer getting the overlay, a note or a file through a gateway, or getting anything delivered to an agent through one. That includes a forged, expired or foreign login, and a page of another origin.
- A gateway passing on a call the overlay does not make, a visitor's cookie, or its own token.
- On a site in production mode that uses review links: a script on a reviewed page, or anyone without the reviewer's cookie, getting a round, a message or a reopen delivered to an agent.
- Reviewer text or page text reaching an agent outside the marked block of untrusted data, or appearing in a wake-up message at all.
- One token reading or changing what its kind or its site should not reach: a gateway or reviewer token on another site or on an agent's or admin's route, an agent seeing drafts, anyone reading an admin, agent or adapter secret.
- A reviewer or a page reading T3 thread titles, or sending notes to a T3 thread that never attached, on a site where `--t3-threads` is off. Or a round starting a T3 thread on a site that is not set to `--deliver t3`.
- The overlay changing a page for a visitor who is not a reviewer, or leaking a review token to another origin.
- The service writing outside its data directory, or running a command with text that came from a note, a page or a request.
- The proxy forwarding to a host other than its target, or the adapters sending a token anywhere but the configured service.
- A screenshot containing what the page did not show, such as typed input values.

Out of scope:

- An attacker who already controls the machine the service runs on, or the reviewer's browser profile.
- A script on the reviewed page acting as a reviewer who is signed in through a gateway and has that page open. It shares the page's origin. The setup skill says so, and offers review links with confirmation where that matters. On a site set to `--deliver t3` such a script can also start threads, one for each round it sends.
- A service deliberately exposed to the internet with its admin token published.
- What a coding agent does with a note once it has read it. pinshift marks the text as untrusted, and the agent's own rules decide the rest.
- Denial of service by someone who holds a valid token.
