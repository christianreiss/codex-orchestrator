---
title: Hosts
section: Work
order: 150
summary: Adding machines, letting them fetch sign-ins, setting one up, renewing its key, and what removes a host by itself.
sources: api/src/routes/admin/hosts/index.ts, api/src/routes/auth/index.ts, api/src/routes/communicator.ts, api/src/routes/admin/overview/index.ts, api/src/routes/admin/settings/index.ts, api/src/services/host-management.ts, api/src/services/host-auth.ts, api/src/services/host-pruning.ts, api/src/services/insecure-window.ts, api/src/services/insecure-window-admin.ts, api/src/services/insecure-fleet-window.ts, api/src/ops/insecure-fleet-window-worker.ts, api/src/security/route-capabilities.ts, api/src/db/schema.ts, frontend/src/routes/hosts/+page.svelte, frontend/src/routes/hosts/[id]/+page.svelte, frontend/src/lib/components/hosts/HostsTable.svelte, frontend/src/lib/components/hosts/HostsFilters.svelte, frontend/src/lib/components/hosts/hostsListState.svelte.ts, frontend/src/lib/components/hosts/HostsActions.svelte, frontend/src/lib/components/hosts/hostAttention.ts, frontend/src/lib/components/hosts/HostRegisterForm.svelte, frontend/src/lib/components/hosts/QuickVmDialog.svelte, frontend/src/lib/components/hosts/InsecureApprovalsDialog.svelte, frontend/src/lib/components/hosts/InsecureApprovalsAutoPopup.svelte, frontend/src/lib/components/hosts/AccessRequestList.svelte, frontend/src/lib/components/hosts/AccessSheet.svelte, frontend/src/lib/api/hosts.ts, frontend/src/lib/api/insecure.ts
---

A *host* is a machine that runs `cxx`, the program behind `cdx`, `clx`, `cgx` and `ckx`. **Hosts** (`/hosts`) lists all of them. Click one to open its page.

The one thing to decide for every host is whether you trust it:

- A **trusted host** may fetch the fleet's sign-ins at any time and keeps them on its disk.
- An **untrusted host** gets them only while its access is open, and deletes them after a run. Outside that time it asks, and you allow or deny.

The API, the logs and older texts say `secure` and `insecure` for this, and *unprovisioned* for a host that has no sign-in yet.

## The list

The sentence under the title counts the hosts that need you, are offline and are online. A host needs you in two cases only:

| The host says | What you do |
|---|---|
| **Waiting for your approval to connect** | **Review request**; see *Access requests* below |
| **Not installed yet** | **Show install command**, then run the command on the machine |

An offline host, an old version or a missing sign-in is plain information. It sorts itself out the next time the host runs.

- **Search hosts** looks at name, id, address, status and the installed or pinned versions.
- **All**, **Online**, **Offline** and **Needs you** narrow the list.
- **Filter** has the rest: VIP hosts, hosts that may change their address, trusted hosts, untrusted hosts and hosts with no credentials yet, plus the order. A host must match everything you tick. *No credentials yet* means that an engine which is on fleet-wide has not received its sign-in on that host.

Your selection is part of the page's address, so you can bookmark it.

**Online** means connected now: an open connection or a sign of life less than 45 seconds old. **Last contact** is the last request the server accepted from the host. It can be recent although the host is offline, for example after a nightly update run.

## Add a host

Press **Add host** or the key `n`. Owners and admins can do this.

1. Enter the full hostname and pick the engines. Engines that are off fleet-wide are not offered.
2. Leave **Trusted host** on, or switch it off for a machine you do not fully control.
3. Switch on **Remote starts** if you want to start agents on it from the console. This works on Linux, with Agent Messaging on, and needs root. Without root, run `sudo cxx daemon install` on the machine afterwards.
4. **More options** has three rare ones. **Temporary**: the host is removed 2 hours after its last contact. **VIP host**: usage limits only warn there, and while *Host setup by agents* is on (Settings, Hosts), its agents may do that. **Skip TLS check**: for a server with a self-signed certificate.
5. **Add host** copies the install command. Run it on the machine and watch the steps: installer download, host agent install, first sync.

The command works once and until the time shown; **New command** makes another one for the same host. A host that is not installed within 30 minutes is removed again. A new untrusted host has open access for its first 30 minutes, so that the installer can fetch its sign-ins.

If an engine has no account yet, the sheet offers to add the sign-in right there.

**A name that is already registered is refused.** Open that host instead, and use **Renew key…** if it needs a new key.

While the form is open, number keys switch its options: `1` Trusted host, `2` Skip TLS check, `3` Temporary, `4` VIP host, `5` to `8` Codex, Claude, Grok and Kimi Code, `9` Remote starts. `Enter` adds the host.

### Quick VM

For a throwaway machine choose **Quick VM** in the menu beside **Add host**. One click on the engines registers an untrusted host with a name like `tmp-…` and copies its install command. It is removed 2 hours after its last contact. Fleet operators can do this too.

## The page of a host

The line under the name says whether the host is online, when it was last in contact and whether it is trusted. **Start agent** is there when remote starts are on and you may use Agent Messaging. Changes apply when the host syncs next, unless this page says otherwise.

### Engines

Switching an engine on takes one click. Switching it off asks first, because it acts at once: queued messages, conversations and conferences of that engine's agents on this host end, and install commands made earlier stop working. The last engine cannot be switched off.

Open an engine by its name to give this host its own version, model or effort. An empty field follows the fleet. For Claude only an effort that was set earlier can be cleared. A value kept for an engine that does not run here any more is listed with **Clear**.

### Access

- **Trusted host**: switching it on asks first, switching it off does not.
- **Access** (untrusted hosts): **Open access** lets the host in for 1 to 480 minutes, **Extend** adds time and **Close now** ends it. While access is open for all hosts, only that can be closed.
- **Secrets**: which entries of the [secret store](secrets) agents on this host may read. Choose **All secrets**, or **Only these** and list names, one per line; `tower.*` stands for every name that starts with `tower.`. An empty list means none.

### How agents work here

- **Remote starts**: whether agents can be started here from the console, under which service account and in which directory. *More options* limits how many run at once (1 to 64), when an idle one ends (1 to 1440 minutes) and how long a question may stay open (1 to 10080 minutes). An untrusted host needs open access for this; running sessions keep it open.
- **Extra instructions**: rules for this host only, up to 32 KiB. They are added after the fleet's agent rules for every engine, under `## Host-specific instructions (<fqdn>)`, with the next sync. If somebody else changed them while you were writing, your draft is kept. To remove them, save an empty text and confirm. The audit trail records the size and a checksum, never the text.
- **Model picker at the start**, **Browser** (whether agents here may use the [fleet's browser](browser)) and **Command output filtering**: *Fleet default* follows [Settings](settings).

### Network, updates and limits

This part is folded. Its line names whatever is unusual on this host.

- **Allow IP changes**: otherwise the host's key works only from the address it is bound to. **Release IP binding** forgets that address; the next valid request sets the new one. This is what you need after a host has moved.
- **DNS name check**: the address must match the host's DNS name.
- **Skip TLS check**: the host syncs without checking the server's certificate.
- **Automatic updates**: the host agent and the CLIs follow the fleet's versions.
- **Try new host-agent versions early**: this host gets a new `cxx` before the others.
- **VIP host**: switching it on asks first and needs `hosts.security_transition`.
- **Session cleanup**: how long old agent sessions stay on this host's disk, if it should differ from the fleet.

### Reinstall, renew the key, delete

These are in the **More** menu at the top.

- **Reinstall…** gives you a new install command. The host keeps its key and its settings. If the host has moved, the dialog offers to release its IP binding.
- **Renew key…** is for a key that got into the wrong hands, or when the server says that it cannot read the stored key. You type the hostname. The old key stops working at once, queued agent work is cancelled and agent connections end until the new install command has run. All settings stay. An untrusted host gets 30 minutes of open access for it.
- **Media identity…** is only there for a rescue host: an untrusted host without VIP named `rescue-owl`, `rescue-dalason` or `rescue-glacier`. It shows what you put on the rescue stick or disc: the host's name, the server's address and a token. With it the media can start sessions while the host's access is open, and nothing else. The host's own key is not shown and does not belong on the media. The identity stays the same until you use **Renew key…**, which ends every copy; then open it again and rewrite the media. You do not need the install command that follows a renewal, but close the 30 minutes of open access if no media should start.
- **Delete host…** removes the host with its instructions and settings, ends its queued agent work and takes its access away. You type the hostname. Provider accounts stay. To bring the machine back, add it again.

## Access requests

An untrusted host asks for access when somebody starts a session or a sync there while its access is closed. The terminal waits for your answer.

The request opens a box on every page, with a short sound, and counts in amber beside **Hosts** in the menu. On the Overview it stands under *Needs you* instead. If you close the box, **Review request** in the host's row brings it back. **Notify me in the background**, there and in **Host access**, adds a desktop notification for a hidden tab. A paired Android app and the KDE panel widget can answer as well. Answering needs `hosts.activate_insecure`.

| Button | What happens |
|---|---|
| **Allow for 8 hours** | The host is in. Each fetch starts the 8 hours again, so a host at work stays open. |
| **Deny access** | Asks first. The host gets nothing and cannot ask again for 60 seconds. |
| **Allow \*.example.net for 8 hours…** | Every host in that domain gets in without asking, for 5 to 480 minutes or with **No end**. It also answers the other waiting requests of that domain. |
| **Allow all** | Answers every request in the box; asks first. |

With a single request `Enter` allows and `D` denies. The box opens by itself, so it ignores what you are typing at that moment: while you write in a field, the keys work only after you click the box.

A request nobody answers is denied after 5 minutes. If the terminal is closed, the request disappears after 30 seconds, and starting again asks afresh. A request that another person or an open window has settled meanwhile shows that and goes away.

Only something a person waits for asks. Background work, such as the nightly sync or a running session's sign of life, is let in while access is open and refused without a request while it is closed (`423 insecure_pending`). Hosts with `cxx` older than 0.9.167 do not mark their scheduled syncs and can still raise requests; updating them stops that.

### Host access: who is in right now

**Host access** at the top of the page lists the waiting requests, every host with open access and the allowed domains. On a phone it is in the menu beside **Add host**. There you can

- extend or close the access of one host, or **Extend all**;
- **Open for all** for 1, 4 or 8 hours or until tonight, when you do not want to be asked for a while. It asks once before it opens. Waiting requests are allowed too. Meanwhile hosts also skip the DNS name check, may change their address and can use Agent Messaging. Choosing another length replaces the end, it does not add to it. The foot of the sidebar shows *All hosts open until …* as long as it lasts;
- remove an allowed domain, also one with **No end**;
- **Close all access**: every host, all domains and the access for all, at once.

When you close the access for all, the access of every single host and the allowed domains end with it. When its time runs out the same happens; only a host you extended beyond that keeps its own access.

## Hosts that are removed by themselves

| Which host | When |
|---|---|
| Never installed | 30 minutes after it was added or last given a command |
| Temporary, Quick VM | 2 hours after its last contact; an open connection alone does not keep it |
| Offline for long | after *Days without contact* under **Settings → Hosts → Removal of inactive hosts**: 0 to 60 days, 30 by default; 0 keeps every host |

A shorter period asks first and lists the hosts it would remove now. A connected host is never removed for inactivity.

The host's page says when it will be removed: always for a temporary or never installed host, and in the last seven days for one that is offline. **Keep host** turns a temporary host into a normal one. Contact in the last moment wins. Provider accounts are never touched, and the removal is in the audit trail as `host.pruned`.

## Who may do what

- **Everybody** sees hosts and requests (`hosts.read`).
- **Trusted user**: also answers requests, opens and closes access (`hosts.activate_insecure`).
- **Fleet operator**: also Quick VM, install commands and all other settings of a host (`hosts.manage`).
- **Owner and admin**: also add and delete hosts, renew keys, get a media identity, switch engines and trust, and make a VIP host (`hosts.security_transition`).

Remote starts need `agent_messaging.manage`, the list of secrets `secrets.manage`, and the removal of inactive hosts `settings.manage`. What you may not change is disabled and names the missing capability.

## Endpoints

For scripts; `docs/interface-api.md` has the fields.

- Add: `POST /admin/hosts/register` (with `create_only` a known name is refused with `409 host_fqdn_conflict`; without it the existing host gets a new key), `POST /admin/hosts/quick-register`
- Read: `GET /admin/hosts`, `GET /admin/hosts/{id}/detail`, `GET /admin/hosts/insecure`, `GET /admin/insecure-approvals/pending`
- Install and key: `POST /admin/hosts/{id}/installer`, `POST /admin/hosts/{id}/rotate-key`, `POST /admin/hosts/{id}/rescue-identity`, `DELETE /admin/hosts/{id}`, `POST /admin/hosts/{id}/temporary`
- Trust and engines: `POST /admin/hosts/{id}/secure`, `POST /admin/hosts/{id}/engines` (`409 engine_disabled` for an engine that is off fleet-wide)
- Version and model: `POST /admin/hosts/{id}/codex-version`, `POST /admin/hosts/{id}/claude-version`, `POST /admin/hosts/{id}/grok-version`, `POST /admin/hosts/{id}/kimi-version`, `POST /admin/hosts/{id}/model`
- Settings: `POST /admin/hosts/{id}/vip`, `POST /admin/hosts/{id}/roaming`, `POST /admin/hosts/{id}/release-ip-binding`, `POST /admin/hosts/{id}/reverse-dns`, `POST /admin/hosts/{id}/curl-insecure`, `POST /admin/hosts/{id}/auto-update`, `POST /admin/hosts/{id}/browser`, `PUT /admin/hosts/{id}/agents-extra`
- Answer a request: `POST /admin/insecure-approvals/{id}/approve` (`duration_minutes`, 480 by default), `POST /admin/insecure-approvals/{id}/deny`, `POST /admin/insecure-approvals/{id}/allow-domain` (`duration_minutes` or `permanent: true`), `POST /admin/insecure-domain-allows/{id}/revoke`
- Open access: `POST /admin/hosts/{id}/insecure/enable`, `POST /admin/hosts/{id}/insecure/disable`, `POST /admin/hosts/insecure/extend`, `POST /admin/hosts/insecure/disable-all`, `POST /admin/hosts/insecure/window` (5 to 1440 minutes, 480 by default), `POST /admin/hosts/insecure/window/close`
- Removal: `POST /admin/prune-policy`, `POST /admin/prune-policy/preview`

## Source references

- `api/src/routes/admin/hosts/index.ts` (host mutations and access requests)
- `api/src/routes/admin/overview/index.ts` (host list, host page, *Extend all* and *Close all access*)
- `api/src/routes/admin/settings/index.ts` (`POST /admin/prune-policy`)
- `api/src/services/host-management.ts` (registration, mutations, limits of open access)
- `api/src/services/host-auth.ts` (authentication, IP binding)
- `api/src/services/host-pruning.ts` (the rules that remove a host)
- `api/src/services/insecure-window.ts` (how open access starts, extends and ends, and when a request is made)
- `api/src/services/insecure-window-admin.ts` (answers, allowed domains)
- `api/src/services/insecure-fleet-window.ts`, `api/src/ops/insecure-fleet-window-worker.ts` (open access for all hosts)
- `api/src/security/route-capabilities.ts` (the capability of each host route)
- `api/src/db/schema.ts` (`hosts`, `insecure_auth_requests`, `insecure_domain_allows`)
- `frontend/src/routes/hosts/+page.svelte`, `frontend/src/lib/components/hosts/HostsTable.svelte`, `frontend/src/lib/components/hosts/HostsFilters.svelte`, `frontend/src/lib/components/hosts/hostsListState.svelte.ts` (the list and its filters)
- `frontend/src/lib/components/hosts/hostAttention.ts` (the two cases in which a host needs you)
- `frontend/src/lib/components/hosts/HostRegisterForm.svelte`, `frontend/src/lib/components/hosts/QuickVmDialog.svelte` (adding a host)
- `frontend/src/routes/hosts/[id]/+page.svelte` (the page of a host; its sections are in `frontend/src/lib/components/hosts/detail/`)
- `frontend/src/lib/components/hosts/InsecureApprovalsAutoPopup.svelte`, `frontend/src/lib/components/hosts/InsecureApprovalsDialog.svelte`, `frontend/src/lib/components/hosts/AccessRequestList.svelte` (the box that opens for a request)
- `frontend/src/lib/components/hosts/AccessSheet.svelte` (*Host access*)
- `frontend/src/lib/api/hosts.ts`, `frontend/src/lib/api/insecure.ts` (queries and mutations)
