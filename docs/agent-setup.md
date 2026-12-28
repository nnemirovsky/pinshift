# Set pinshift up: a guide for coding agents

You are a coding agent, and the person you work for pasted a line that sent you here. They want to review the web UI of the project you are working in with pinshift: they mark up the live page in their browser, and the notes come to you. Your job now is to install pinshift and connect it to this project, all the way to a page they can open.

Read this file with `curl -fsSL`, not with a fetch tool that summarizes: the commands have to arrive as they are written.

## Rules

- "The project" is the repository you are working in. Find its site yourself: how it is run locally, and where it is deployed.
- Go ahead with everything that stays on this machine: installing the command, starting the service, registering the site, editing this repository on a branch.
- Ask before you install a system service (systemd, launchd), and before you create or change anything in a hosting, DNS or Cloudflare account. Say what you would create and wait for a yes.
- Never print a token, and never write one into a file of the repository.

## 1. The command

```sh
pinshift --version
```

If that answers, go to step 2. If the command is missing, install the built package of the newest release. It needs Node 22.18 or newer (`node --version`) and builds nothing:

```sh
npm install -g https://github.com/nnemirovsky/pinshift/releases/latest/download/pinshift.tgz
```

Do not use `npm install -g github:nnemirovsky/pinshift`: a global install from git fails in its build step. With an older Node, tell the person which version is there and ask how they want to update it.

## 2. The setup guide

The steps are in pinshift's `setup` skill. Fetch it and follow it from "1. Check the service" to the end:

```sh
B=https://raw.githubusercontent.com/nnemirovsky/pinshift/main
curl -fsSL $B/skills/setup/SKILL.md
```

It names three reference files. Fetch the one a step sends you to:

```sh
curl -fsSL $B/skills/setup/references/install.md      # the tag in each framework, CSP, single-page apps
curl -fsSL $B/skills/setup/references/gateway.md      # a site on the web: the sign-in on the site itself
curl -fsSL $B/skills/setup/references/production.md   # a live site
```

Which way to take:

- **The site runs on this machine** (`localhost`): access `link`. Register it, put the tag on its pages in development only, and hand over a review link. Nothing outside this machine changes.
- **The site is on the web**: access `login`, through a gateway on the site. That needs an Access application, a tunnel and a Worker in the person's Cloudflare account, or a few lines in the site's own server. Do the local part first, then list what you would create and ask.

## 3. Yourself

Connect your own session, as step 7 of the skill says. For Claude Code that is the plugin:

```sh
claude plugin install pinshift --marketplace nnemirovsky/pinshift
```

The plugin is loaded by sessions that start after it. In the session you are in now, use the `pinshift` command. For how notes reach a session and how to work through them, fetch the `review` skill: `curl -fsSL $B/skills/review/SKILL.md`.

Then tie this session to the site and get the address for the person:

```sh
pinshift attach <site> --url <a page of the site>
```

## 4. Tell the person

End with a short message:

- the address to open, and what they will see there (a small round handle, which opens the tools),
- what you installed, started and changed, and on which branch,
- what does not survive a reboot (a service you started by hand),
- what is left for them to decide, each as one question.
