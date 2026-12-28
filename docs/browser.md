# The built-in browser

One real browser for the whole fleet. Agents on every host and engine drive it through the fleet
MCP, and an operator watches it, signs in to websites and takes a tab over in the console under
**Browser**. No host needs an address, a token or a browser of its own.

The browser is [BrowserOS Neo](https://github.com/browseros-ai/BrowserOS) (AGPL-3.0-or-later), run
unchanged from its published image. The console shows its screen with
[noVNC](https://github.com/novnc/noVNC) (MPL-2.0).

It is off by default, and stays invisible to agents until an operator turns it on.

## Install it

On the server:

```bash
bin/install.sh browser on       # load the image, test the sandbox, start it
bin/install.sh browser status   # absent | starting | healthy | unhealthy | stopped
bin/install.sh browser off      # stop it; the profile with its logins stays
```

The image is about 1.6 GB. The browser needs about 1 GB of memory; `BROWSER_MEMORY` (default `4g`)
and `BROWSER_CPUS` (default `2`) limit it. Then open **Browser** in the console, sign in to the sites
your agents should work with, and turn it on for them.

`browser on` first starts a throwaway container to prove that Chromium can build its own sandbox
from user namespaces. Where the system forbids that (Ubuntu 24.04 and newer by default, through
`kernel.apparmor_restrict_unprivileged_userns`), it stops and says so. It never falls back to a
browser without a sandbox. Allow user namespaces for containers, or use a machine of its own.

An update of Iris keeps the browser running. Only a new image or changed settings recreate the
container, which ends open tasks; logins stay. A browser that does not start never fails a release.

### On a machine of its own

The browser opens foreign websites with real logins. Whoever wants more distance between it and the
server that holds the fleet's credentials runs BrowserOS Neo elsewhere and enters its address, its
token and, for a private certificate authority, the CA certificate under **Browser → Where the
browser runs**.

That address must be HTTPS and serve two paths, both behind the same bearer token:

| Path | What it is |
| --- | --- |
| `/mcp` | Neo's agent port (9010). It has no login of its own, so the proxy must check the token, remove the `Authorization` header and send `Host: 127.0.0.1:9010` |
| `/v1/*` | Neo's host API on its Unix socket (`CLAW_HOST_TOKEN_FILE` holds the same token, `NEO_HOST_GID` the proxy's group), including the WebSocket `/v1/display` |

Publish nothing else of Neo. Changing the address asks for the token again: a stored token is never
sent to a new address.

By default Neo records what scripts type, return and show for a week. Iris switches that off, and the
separation of tasks on, before the first script and again every few minutes. Put
`browser/settings.json` of this repository at `/etc/neo/settings.json` as well: otherwise a Neo that
starts with other settings records until Iris next looks.

## What agents get

Five tools, listed only while the browser is on and the calling host may use it, and the managed
Skill `fleet-browser`:

| Tool | What it does |
| --- | --- |
| `browser_run` | Runs a Playwright script. Without `task` it opens a new task |
| `browser_result` | Waits for a script that took longer than the call |
| `browser_fill` | Types secrets from the fleet store into fields, so they stay out of the conversation |
| `browser_download` | Puts a downloaded file into the transfer pool |
| `browser_close` | Closes a task and its tabs |

- **Tasks separate agents.** A run sees only the tabs of its own task. A task belongs to the agent
  that opened it, or to the host when the call names no agent. The profile and its logins are shared
  by all.
- **Long scripts.** A script may run for 15 minutes, a tool call waits at most 25 seconds. The API
  keeps the run and its result in memory for ten minutes after it ends. After a restart of the API a
  run is `unknown`: it may have acted.
- **Repeated calls.** A call repeated with its `request_id` runs once, also after a restart of the API,
  as long as Neo remembers the request.
- **Files to the browser.** `files` takes transfer ids. The bundled browser reads them from a folder
  the API shares with it, whatever their size. A browser on its own machine gets them inside the
  script, at most 2.5 MB per call, because Neo accepts 4 MiB per request.
- **Files from the browser.** A large download goes on after the tool call; the same call again picks
  it up.
- **Pictures** up to 1.5 MB come back as MCP images, four per run. Larger ones and other files go to
  the transfer pool.
- **Limits.** One script per task at a time, twelve in all. Finished results share 96 MB of the API's
  memory; the oldest go first.

On the page of a host, **Browser** withdraws the tools from that host.

## Watching and taking over

The console page needs the capability `browser.control`, which only Owner and Admin hold: whoever
has the screen has every login in it. It shows the tasks, their agents and sites, and the live
screen, which takes all the room the page has. **Full screen** gives it the whole monitor. **Open in
its own window** moves it into a window without the console (`/admin/browser/window`), for a second
monitor; the list in the console still chooses what that window shows.

**Take over** gives the operator keyboard and pointer. With a task selected it brings that tab to the
front and locks the agent out of it; its scripts there fail with `owner_has_control` until **Give back**. Without one it only
gives control, for example to sign in somewhere. A takeover ends by itself after 20 minutes, and
half a minute after the page was closed (after a restart of the API meanwhile, only by the 20 minutes).
`Shift Esc` leaves the screen by keyboard.

Agents ask for this with `agent_portal_ask` when they meet a CAPTCHA, a passkey or a code only the
operator receives. The first answer of a task carries the link to it (`console_url`).

## Security

- **The network is the lock.** Neo's agent port has no login. The bundled container publishes no port
  and shares its network (`172.31.251.0/24`, `BROWSER_SUBNET`) with no other container than the API.
  MySQL and the runners are not on it. Processes on the server itself can still reach it, as Docker
  routes them to every container: where others have a shell on that server, use a machine of its own.
  The API never takes forwarded headers from that network, even when `TRUSTED_PROXY_CIDRS` covers it.
  A browser on a machine of its own must not be on that list.
- **The browser reaches what the server reaches.** Websites on your internal network work, which is
  often wanted. An agent, or a hostile page, can also reach unprotected internal services from there.
  Use a machine of its own to draw that line yourself.
- **One profile for all.** Do not sign it in to anything not every agent may use, such as banking,
  your main mailbox or a password manager.
- **Passwords stay out of conversations, not out of reach.** `browser_fill` returns no value, and a
  password field shows dots in a picture. A code or card number in an ordinary field can be seen in
  one, and a script can read what a page holds. An agent that may use a secret may also read it with
  `secret_get`; limit that with the host's secret scope.
- **Files are separated by unguessable paths.** An agent cannot list what others upload. The browser's
  own download folder is shared by all, like the profile.
- **Nothing private is recorded.** Neo's trace keeps no script text, values or pictures
  (`browser/settings.json`). Iris stores who opened a task, when it ran and how it ended, never a
  script or a result. Settings, takeovers and control are in Activity.
- **CAPTCHA solvers are off.** The image ships its publisher's keys for two paid services; the
  compose service empties both paths.
- **Saved tabs are dropped** at every start of the browser, because they hold typed values. Logins
  survive a restart when the site was told to remember them.
- `DATA_ROOT/browser` holds the profile, `DATA_ROOT/store/browser` the token and files on their way
  to the browser. Both belong in your backup rules: the profile is as sensitive as the logins in it.

## Development

`api/src/services/browser.ts` is the facade; the slices lie in `api/src/services/browser/`. Tests:
`api/test/unit/browser`, `api/test/integration/browser` (a fake Neo on a real socket and MySQL) and
`frontend/e2e/admin-browser.spec.ts`. Move the image tag and digest in `docker-compose.yml` together,
and check `/v1` against `neo-sdk-api/openapi.yaml` of that release.
