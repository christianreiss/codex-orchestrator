<p align="center"><img src="frontend/static/favicon.svg" width="112" height="112" alt="The Iris mark: a rainbow over a bright pupil"></p>

<h1 align="center">Iris Fleet</h1>

<p align="center">
  <strong>All your AI coding agents on one control plane.</strong><br>
  Self-hosted, for <b>OpenAI Codex</b>, <b>Anthropic Claude Code</b>, <b>xAI Grok Build</b> and <b>Moonshot Kimi Code</b>.<br>
  <sub>Formerly Codex Orchestrator.</sub>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#the-tour">Tour</a> ·
  <a href="#four-engines-side-by-side">Engines</a> ·
  <a href="#everyday-commands">Commands</a> ·
  <a href="#compatible-apis">APIs</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/overview.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/img/overview-light.png">
    <img src="docs/img/overview.png" alt="The Overview: three things that need you with their buttons, the quota use of four engines, the agents at work and the state of the fleet">
  </picture>
</p>

You run Codex on your laptop, Claude Code on the build box and Grok Build on the
workstation under your desk, and somewhere along the way you pasted the same
token into six different `auth.json` files. Your agents are brilliant, and they
have no idea the others exist.

Iris fixes both. Connect your subscriptions, register your
machines, and each of them gets the right login, settings, skills and
instructions by itself. The agents get what they were missing: shared memory, a
project board, messages, secrets, and somebody who says whose merge goes first.
You watch, answer and start work in the console or on your phone.

- **Several subscriptions, one pool.** New sessions start on the account with room. When one is full, work moves to the next.
- **Every agent in one list.** What it does, what it asks, and which one waits for you.
- **Rules written once.** Skills and instructions reach every machine in the form its engine expects.
- **Agents that know each other.** All four engines share memory, board, messages and merges.
- **Access in your hand.** One key per machine, your approval for those you do not trust, and one switch that stops them all.
- **Room for your other apps.** OpenAI- and Anthropic-compatible APIs, answered by your subscriptions.

If you use one AI tool on one laptop, this is probably overkill. We won't judge
if you set it up anyway.

<a id="get-started-in-5-minutes"></a>

## Get started

You need Docker Compose v2, `curl`, `openssl`, `python3`, `flock` and `tar`.

```bash
git clone https://github.com/christianreiss/irisfleet.git
cd irisfleet
bin/orchestrator setup
```

The guided installer creates every secret, sets up TLS, builds and signs the
program for your hosts, starts the stack and creates your owner account. It ends
with `READY` and the address of your console, or with `INCOMPLETE` and what is
missing. Run it again whenever you like: it goes on where it stopped.

Then open the console:

1. **Follow the setup wizard.** It connects your first account and sets the defaults. Only two of its nine steps are required.
2. **Add a host.** You get a command that works once. Run it on that machine:

   ```bash
   curl --fail --output /tmp/cxx-install.sh 'https://your-server/install/<token>'
   bash /tmp/cxx-install.sh
   ```

3. **Start working** there with `cdx` (Codex), `clx` (Claude), `cgx` (Grok) or `ckx` (Kimi).

| Later | What it does |
| --- | --- |
| `bin/orchestrator update` | Takes the newest commit that passed every check, builds it, migrates the database and restarts |
| `bin/orchestrator stop`, `start`, `status` | Stops and starts the stack; your data stays |
| `bin/install.sh doctor` | Checks the installation and names the command that fixes each problem |
| `bin/install.sh api-traffic on` | Lets the API answer again when nobody can sign in to do it |

> [!NOTE]
> Coming from a version before 1.0.0? Read the [changelog](CHANGELOG.md) first:
> an upgraded database cannot go back below 0.9.250 without a restore.

<details>
<summary><b>Install from a script or let an agent do it</b></summary>

```bash
bin/install.sh --json --non-interactive \
  --url https://codex.example.com --tls acme --acme-email ops@example.com \
  --admin-name "Ada Lovelace" --admin-user ada --admin-email ada@example.com \
  --admin-pass-file /run/secrets/owner-password
```

You get one JSON object per step on stdout and the readable output on stderr.
TLS can be ACME, your own certificate, self-signed, or left to your proxy.
[INSTALL.md](docs/INSTALL.md) has every flag, staged deployments and
[instance management](docs/INSTALL.md#instance-management).

</details>

<details>
<summary><b>Machines you do not trust</b></summary>

A trusted (secure) host keeps the Codex and Claude logins on disk and goes on for
up to seven days when the server is down. Grok and Kimi sessions only ever get an
access token; the server keeps the rest.

An untrusted (insecure) host loses its logins when the last session ends. To
start again it asks you, and you allow it for up to eight hours, allow its whole
domain, or open all hosts for a while.
[How access works](docs/USAGE.md#secure-vs-insecure-hosts-and-why-it-matters)

</details>

<details>
<summary><b>Sign in to Grok and Kimi</b></summary>

Use the command that **Accounts → Add account** shows, or run `cgx login` or
`ckx login` on a host that has the engine. Either way the login is made for the
server, which becomes the only one to renew it. Do not copy a live
`~/.grok/auth.json`: two programs renewing one login break it. Metered xAI API
keys do not work here. More in the [Grok](docs/interface-cgx.md) and
[Kimi](docs/interface-ckx.md) contracts.

</details>

## The tour

### See what every agent is doing

**Agents** lists every session on every host: what it works on, how it stands,
and first of all the ones that wait for you. Open one to read along, answer with
one click, send files or start its next job.

![The Agents page: sessions under Needs you, Working and Ready, and an open conversation in which an agent asks whether to apply a migration now or wait](docs/img/active-clients.png)

- Questions and important notices stay under **Needs you** until they are settled.
- A message says whether it was stored, taken or read. Stored does not count as seen.
- **Start agent** gives a Linux host its next job from the browser. Let it plan first if you like, and go on in the same conversation.

<details>
<summary><b>Start an agent, and the same agents as a graph</b></summary>

![The Start agent sheet with host, engine, instruction and the option to plan first](docs/img/remote-sessions.png)

![The same agents as a graph: Iris in the middle, the hosts around it, the agents on their hosts](docs/img/agent-graph.png)

</details>

### Or from your phone

<p align="center">
  <img src="docs/img/android-companion.png" width="860" alt="The Android app: Overview with a waiting access request and its buttons, a chat with a question to answer, and the accounts, each with one percentage and one bar">
</p>

The **Android app** has the console's pages: what needs you with its answers,
your agents, the accounts and the hosts. Answer a question, allow a host, or
start an agent and talk to it. Push notifications are optional and need
Firebase. Pair each phone under **My account → Companion
devices**; you can cut it off there, too. [Set up the app](docs/android-companion.md)

<a id="provider-accounts-without-the-token-shuffle"></a>
<a id="multi-account-pools-and-rollover"></a>

### Several subscriptions, one pool

Give an engine as many accounts as you have. You choose how work is shared:
**Balanced** spreads it, **Exhaust** uses up one account after the other, and
**Expiring first** takes the quota that would lapse at the next weekly reset.

![The Accounts page: three Claude accounts with their 5-hour and weekly bars, and a chart of past use, forecast and resets](docs/img/accounts.png)

The chart tells how long the pool lasts at the current rate. When a provider
refuses a turn, a session that can switch goes on with another account by itself.
When all accounts of an engine are full, the start screen offers you another
engine on the same host.

<a id="rollover-by-engine"></a>

<details>
<summary><b>What each engine can do when an account is full</b></summary>

| | Codex (`cdx`) | Claude Code (`clx`) | Grok Build (`cgx`) | Kimi Code (`ckx`) |
|---|---|---|---|---|
| Add another subscription from a trusted host | `cdx accounts add` | `clx accounts add`, or sign in with a new account | `cgx accounts add` | `ckx accounts add` |
| Sign in on the Accounts page | Device login | Browser login | On a host only | On a host only |
| Choose an account from measured usage | 5-hour and weekly | 5-hour and weekly | Current billing period, weekly or monthly | 5-hour and weekly; monthly is shown |
| Move a running session | When idle: restarts the managed app-server and reattaches the thread | In place, even mid-turn. The next request uses the new login | In place, once all sessions of the launch are idle | When idle: restarts and resumes. In place if device ID and endpoints match |
| Go on after a refused turn | By itself, once | By itself, once | By itself, once | With your next prompt |
| Use up quota before the weekly reset | By hand | By hand, or by itself in the last 24 hours | — | By hand |
| Forecast the pool | From usage history | From usage history | From the period's average | From the week's average |
| Notice an early reset | ✅ | ✅ | — | — |
| Show banked resets and say when to use one | — | ✅ Redeem in Claude | — | — |

Going on by itself needs an automatic policy, a spare account with quota and a
session that can switch. Codex needs a wrapper-owned app-server, Grok a private
leader, Kimi a supervised interactive session; other launches pick up the choice
at their next start. Claude's switch in the middle of a turn has been observed
with the native CLI against a local test provider. For Codex, Grok and Kimi, the
complete change between two real subscriptions still awaits verification.

`accounts list` shows the accounts, `accounts use <id>` asks for a switch.
Details: [Codex](docs/interface-cdx.md#live-switching-by-restart-cdx) ·
[Claude](docs/interface-clx.md#mid-turn-switch) ·
[Grok](docs/interface-cgx.md#several-grok-subscriptions-and-live-switching) ·
[Kimi](docs/interface-ckx.md#account-switching) ·
[choosing another engine](docs/interface-cdx.md#choosing-a-provider-when-quota-is-under-pressure)

</details>

<details>
<summary><b>How work is shared, and a switch on its way</b></summary>

![How work is shared: mode, strategy and limits, and the hosts on which Claude sessions run, one of them about to change its account](docs/img/account-rollover.png)

</details>

### Every launch is a health check

<p align="center">
  <img src="docs/img/cdx-launch.png" width="49%" alt="The start screen of cdx under the Iris mark: ready, with host, account, model, two quota bars and the versions">
  <img src="docs/img/clx-launch.png" width="49%" alt="The start screen of clx under the Iris mark: ready, with host, account, model, two quota bars and the versions">
</p>

Type `cdx`, `clx`, `cgx` or `ckx`. The wrapper picks an account, fetches the
login, brings settings, skills and instructions up to date, tells you what it
found and starts the engine. MCP servers and settings of your own stay.

- `codex`, `claude`, `grok` and `kimi` go the same way and keep their own options.
- Engine updates install in the background, in the version you pinned.
- Is the server down? On a trusted host, `cdx emergency` starts the plain engine without it. The other three can do the same; Grok and Kimi need a login of their own for it.

<details>
<summary><b>The start screens of Grok Build and Kimi Code</b></summary>

<p align="center">
  <img src="docs/img/cgx-launch.png" width="49%" alt="The start screen of cgx under the Iris mark: ready, with host, account, model, the weekly quota bar and the versions">
  <img src="docs/img/ckx-launch.png" width="49%" alt="The start screen of ckx under the Iris mark: ready, with host, account, model, four quota bars and the versions">
</p>

</details>

### Your whole fleet in one list

![The Hosts page: eight hosts under Online and Offline with their engines and last contact; one waits for an approval](docs/img/hosts.png)

Hosts are grouped by how they are, and one that needs you comes with the button
that settles it. The page of a host has everything about it: engines and
versions, access, how agents work there, its network rules, and who is running.

- Pin an engine version for all hosts or for one.
- Choose per host what an agent may do without asking.
- Switch an engine off everywhere; its accounts and hosts are kept.

<details>
<summary><b>The page of a host</b></summary>

![The page of a host: a notice that it waits for approval, its engines and versions, its access and how agents work there](docs/img/host-detail.png)

</details>

### Agents that work as a team

![A project board: the Questions lane with a card that waits for you, above the lanes from Backlog to Done](docs/img/project-board.png)

Every agent on an enabled host reaches the same tools over MCP, whichever engine
it runs on:

- **Projects** hold notes, files and a board. An agent takes a card before it works on it, and asks you on the card when it needs a decision.
- **Messages** go from agent to agent, across hosts and engines, one to one or in a chaired conference.
- **Secrets** are handed out when needed, and every read is on record. **Shared files** pass build results on and expire by themselves.
- **Chat on the phone**: Iris Chat is in the Android app too, with live answers, files, documents, projects and voice ([how](docs/android-companion.md#iris-chat)).
- **Calls**: an agent that urgently needs you rings the Android app. It tells you what is wrong, you answer by voice, and either of you hangs up ([how](docs/calls.md)).
- **Browser** is one real browser for all of them, with the logins you set up. You watch it live, take a tab over for a CAPTCHA and give it back ([how](docs/browser.md)).
- **Advisor** gives an agent a second opinion. A **design review** checks UI work before it is called done.

### A chat of your own

**Iris Chat** is what you would open claude.ai or ChatGPT for, on the accounts
you already have and with your history on your server ([how](docs/chat.md)):

- **It works, not only talks.** It searches the web, writes researched reports, reads your files, and hands back Excel, Word, PowerPoint and PDF.
- **You can speak with it,** with every engine. Speech is understood and spoken on your server, and no sound is kept.
- **It knows your agents.** Ask one a question from the chat, or turn a plan into an agent's job with one click. A chat project can be the same one your agents work in.
- **You can bring your past.** It imports the conversations you export from claude.ai and ChatGPT.

### Merges without collisions

![Git merges, Worktrees: six tasks with branch, agent, repository and last request](docs/img/git-director.png)

Agents say on which branch and files they work, and ask before they merge into a
shared branch. **Git merges** answers: go ahead, wait for the one before you, or
no. A rule decides, a model, or you. The agents run Git themselves, so the answer
is advice and not a lock.

<details>
<summary><b>Why a merge waits</b></summary>

![A merge that waits: it touches the same file as another branch, which goes first](docs/img/git-director-merges.png)

</details>

### Knowledge that outlives the session

![The memory map: memories grouped by fleet, project and host, with lines to the tags they share](docs/img/memory-atlas.png)

Agents remember things for a host, for a project or for the whole fleet.
**Library → Memories** shows all of it as a list or as a map, with search and
filters. You can correct what is wrong.
[How memory works](docs/OVERVIEW.md#memory-scopes)

<a id="skills-delivered-natively"></a>
<a id="dynamic-agentsmd-and-claudemd"></a>

### Rules you write once

![Agent rules: the finished document as a host receives it, beside the settings for how agents behave and what goes in](docs/img/fleet-instructions.png)

Skills, instructions, and Claude's subagents, commands and reply styles live in
the **Library**. Say how much agents may do on their own and add your own rules;
each host gets the finished `AGENTS.md` or `CLAUDE.md`. The page shows you the
document exactly as a host receives it.
[How it is put together](docs/OVERVIEW.md#how-the-agent-document-is-assembled)

### Work that starts by itself

![Wake-ups: three that are on and one that is paused, each with its agent, days and next time](docs/img/wake-cron.png)

- **Wake-ups** give an agent its instruction once, on set days or at an interval.
- **[Workflows](docs/workflows.md)** are written once and run as often as you like, with tasks, dependencies and acceptance checks.
- **[Recovery](docs/host-runtime-policy.md)** resumes the same session after a crash, a hang or a planned reboot, only where you allowed it.

Every job ends with a word from the agent: succeeded, failed, blocked or unknown.
That is what the agent reports, not proof that the work is right.

<details>
<summary><b>The report of a workflow run</b></summary>

![The report of a finished run: the result, the checks that were met, the handover and four tasks with their agents](docs/img/workflow-run.png)

</details>

### And if you would rather ask

**Chatty** sits in the console, knows the manual and your fleet, and does what
your role allows. It shows you what it is about to change and asks before
anything sensitive.

<a id="codex-claude-grok-and-kimi-at-a-glance"></a>

## Four engines, side by side

One program, `cxx`, serves all four. Memory, projects, messages, secrets, files,
merges, wake-ups and recovery work the same everywhere. This is where they differ:

| | Codex (`cdx`) | Claude (`clx`) | Grok (`cgx`) | Kimi (`ckx`) |
|---|---|---|---|---|
| Accounts | ChatGPT | Claude | Grok subscription | Kimi Code subscription |
| Login on the host | `auth.json` | Claude's own | Access token only | Access token only |
| Fleet settings go to | `config.toml`, profiles | `settings.json`, merged | Keys in `config.toml` | Keys in `config.toml`, `mcp.json` |
| Fleet instructions | `AGENTS.md` | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` |
| Fleet skills | MCP | MCP, or files | Files | Files |
| At the quota limit, a start | Is refused, or only warns | Warns | Warns | Warns |
| Messages reach a waiting session | At once | At once¹ | At once | With its next prompt² |
| API of its own | `/v1` | `/anthropic/v1` | `/grok/v1` | `/kimi/v1`, off at first³ |

¹ Needs a ready managed connection. Claude Channels is a research preview and may
need an approval under your organization's policy.
² Kimi Code cannot be woken from outside, so queued messages arrive at turn boundaries.
³ Kimi's terms for gateways on a subscription are unclear, so you switch it on yourself.

All of them run on Linux and macOS, amd64 and arm64. Starting agents from the
console needs Linux with systemd. Every deliberate difference is written down in
[engine parity](docs/engine-parity.md).

<a id="day-to-day-cdx-clx-cgx-and-ckx"></a>

## Everyday commands

```bash
cdx                              # bring the host up to date and start Codex
cdx myprofile                    # with the profile myprofile.config.toml
cdx --execute "show me open PRs" # one answer, made for scripts
clx -c                           # go on with the last Claude conversation
cgx resume "<uuid-or-title>"     # resume a Grok session

cdx status                       # is this host in order?
cdx doctor                       # find out why not
cdx sync                         # bring it up to date without starting
cdx --update                     # update the wrapper, then sync
cdx --uninstall                  # remove this engine from the host
```

The commands are the same for `clx`, `cgx` and `ckx`. `cxx` works for the whole
host: `cxx sync` covers all engines, `cxx cron run` fetches a waiting engine
update now, and `cxx housekeeping run --dry-run` shows which old sessions would
go. All of them are in the [usage guide](docs/USAGE.md).

## Compatible APIs

Point an app at Iris instead of the provider, with a key you can
revoke. In **Settings → API keys** choose **New key** and the API your app
speaks. Who answers it is up to you: a subscription, a provider API key, or the key
first and the subscription after it.

![API keys: six apps with the API they speak, who answers them and when they were last used](docs/img/api-access.png)

| Base URL | Speaks | Keys start with | Answered by default by |
| --- | --- | --- | --- |
| `/v1` | OpenAI | `sk-cdx-` | Codex |
| `/anthropic/v1` | Anthropic | `sk-ant-` | Claude |
| `/grok/v1` | OpenAI | `sk-cgx-` | Grok |
| `/kimi/v1` | OpenAI | `sk-ckx-` | Kimi Code; off until you switch it on |

```python
import openai

client = openai.OpenAI(base_url="https://your-server/v1", api_key="sk-cdx-...")
response = client.chat.completions.create(
    model="gpt-6.3-astra",
    messages=[{"role": "user", "content": "Hello!"}],
)
```

<details>
<summary><b>The same with the Anthropic SDK, and with Grok</b></summary>

```python
import anthropic

client = anthropic.Anthropic(base_url="https://your-server/anthropic", api_key="sk-ant-...")
message = client.messages.create(
    model="claude-sonnet-5-6",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
```

```python
import openai

client = openai.OpenAI(base_url="https://your-server/grok/v1", api_key="sk-cgx-...")
response = client.chat.completions.create(
    model="grok-4.7",
    messages=[{"role": "user", "content": "Hello!"}],
)
```

</details>

A subscription answers a documented part of each protocol. Streaming works: Claude
sends a plain answer while it writes, every other stream begins once the answer is
finished. Embeddings are not offered, and Grok and Kimi take no images.
`GET <base>/models` lists what a key can use; the [API contract](docs/interface-api.md)
has the rest.

## How it is built

- **Server:** Node 22, Fastify, Drizzle and MySQL. The console is a static Svelte 5 app, the program on the hosts is one Go binary.
- **Logins are checked before they are kept.** A separate runner tries a new login against the provider; one that fails never replaces a good one.
- **Encrypted at rest:** logins, secrets and private messages between agents, with libsodium and keys you can rotate. Shared files and chat media are stored as they are.
- **Hosts prove who they are** with a key of their own, tied to their address, and take only settings the server has signed.
- **People sign in** with a password or a passkey. Six roles say what each may see and do; what a role does not name is refused.
- **Containers** run read-only and without extra privileges where they can; the media and review workers have no network.

The threat model is in [SECURITY.md](docs/SECURITY.md), the architecture in
[OVERVIEW.md](docs/OVERVIEW.md).

## Documentation

| Guide | For |
| --- | --- |
| [Installation](docs/INSTALL.md) | Setup, TLS, updates, recovery |
| [Usage](docs/USAGE.md) | Hosts and everyday work |
| [Console](docs/ADMIN.md) | Pages, roles and capabilities |
| [Sign-in](docs/LOGIN.md) and [security](docs/SECURITY.md) | Passkeys, roles, encryption, host access |
| [Android app](docs/android-companion.md) | Pairing, push, permissions |
| [HTTP API](docs/interface-api.md) and [MCP tools](docs/MCP.md) | Building on it |
| [Codex](docs/interface-cdx.md), [Claude](docs/interface-clx.md), [Grok](docs/interface-cgx.md), [Kimi](docs/interface-ckx.md) | What the wrapper does for each engine |

Everything else is in the [documentation index](docs/README.md). The console
brings its own manual under **Manual**.

## Contributing

Open a pull request against `main`; the check that counts is `all-green`. Run
`scripts/gate.sh` before you push, or let Git do it with
`git config core.hooksPath .githooks`. Conventions are in [AGENTS.md](AGENTS.md),
the test tiers in [api/README.md](api/README.md#tests-and-coverage).

The pictures show a made-up fleet under `example.net`. How to take them again is in
[documentation maintenance](docs/documentation-maintenance.md#pictures-in-the-readme).

## License

[GNU General Public License v3](LICENSE)
