# ProxMate IDE (in-guest code-server + AI agent)

The ProxMate IDE gives each tenant a **full VS Code editor in the browser**, running
**inside their own VM**, with an **OpenCode AI agent** wired to models the admin controls.
No SSH, no separate login — one click on a VM opens the editor at that machine's root, with
a terminal that *is* the VM.

- **For tenants:** a browser IDE + AI coding agent for the VM you already own.
- **For admins:** you choose whether it's available, which AI models it can use, and the
  IDE reuses the same tenant-isolation firewall as everything else.

---

## What it is

```mermaid
flowchart LR
  browser([Tenant browser])
  subgraph host [ProxMate host]
    proxy["IDE reverse proxy<br/>/api/ide/:id/proxy/*<br/>(owner-gated)"]
    gw["LLM gateway<br/>/api/ide/:id/llm/v1/*<br/>(per-VM token)"]
  end
  subgraph guest [Tenant VM]
    cs["code-server :8080<br/>(opened at /)"]
    oc["OpenCode agent"]
  end
  models[("Admin-shared models<br/>/ tenant BYO keys")]

  browser -- "HTTPS + session cookie" --> proxy
  proxy -- "guest LAN ip:8080" --> cs
  cs --- oc
  oc -- "Bearer per-VM token" --> gw
  gw -- "allow-list + forward" --> models
```

- **Editor transport:** the browser talks to ProxMate over your one HTTPS origin; ProxMate
  reverse-proxies to the guest's own `code-server` on `:8080` (`IDE_GUEST_PORT` changes it).
  Auth is the ProxMate session cookie + VM ownership: only the VM's owner can open it (admins
  and sharees can't). Before relaying, ProxMate checks that the `code-server` it reaches proves
  this VM's own per-install secret, and ProxMate's cookies are never passed to the guest.
- **AI transport:** the in-guest OpenCode agent calls ProxMate's OpenAI-compatible **LLM
  gateway** with a **per-VM bearer token**. The gateway enforces the admin's model allow-list
  and forwards to the real upstream. The tenant never sees the upstream endpoint or key.

The IDE is installed **lazily** — the first time it's opened, ProxMate installs code-server +
OpenCode into the VM through the QEMU guest agent and opens the editor when it's ready. The VM
is locked (no stop/delete/console) during the install.

Installs are **version-pinned**: the bootstrap installs the exact code-server and OpenCode
releases this ProxMate build was verified against (a new upstream release can't silently break
provisioning). Operators can override per-deploy with the `IDE_CODE_SERVER_VERSION` and
`IDE_OPENCODE_VERSION` backend env vars; existing guests keep whatever they already run until
the IDE is reinstalled.

An IDE installed by ProxMate 1.0.x has no per-install secret, so it is **reinstalled once**
before it opens. This happens automatically the first time its owner opens it after the
upgrade, and takes about a minute.

---

## For tenants (using it)

1. Open one of your VMs → **Console ▸ ProxMate IDE** (the entry says *install & open* until the
   IDE is installed, then *code + AI*; desktop only, the IDE is a pop-out editor).
2. First time on a VM: it installs for ~a minute (you can navigate away and come back).
3. You get VS Code in the browser, opened at the VM's root, with a terminal on the VM and the
   **OpenCode** AI agent already running.
4. **Models:** the model picker shows what your admin shared. If your admin allows it, add your
   **own** API key under **Security ▸ AI keys** (it's used only through ProxMate, never exposed).
   Tenants pick from the offered providers (OpenAI, OpenRouter, Groq); a **custom endpoint URL is
   admin-only** — ask your admin to share the model instead.

**Requirements for a VM to run the IDE:** the QEMU guest agent must be running, the VM needs
**at least 8 GB RAM** (the editor + AI agent are heavy), and a CPU with AVX. ProxMate handles the
CPU automatically; if it asks you to **reboot and reopen**, that's it enabling AVX (the AI agent
needs it). If the node's own hardware can't do AVX, ProxMate offers a **one-click move** to a
capable node instead — the VM shuts down, moves, starts again, and the IDE opens automatically.

The IDE opens only on VMs **you own**. On a VM that's been shared with you (or, as an admin, on someone else's VM) use the console instead.

**Install log.** While the IDE is installing, or after an install failed, the VM page shows
**View install log**. It reads the end of `/var/log/pmide-provision.log` inside the VM through
the guest agent (the last 64 KB, at most 500 lines) and shows it as plain text, with colour codes
and other terminal control characters removed. **Refresh** reads it again; **Download** saves
what is shown as a `.log` file. The VM's owner and admins can read it (admins, to help the owner);
people the VM is shared with can't. The VM must be running with its guest agent up.

---

## For admins (enabling + controlling it)

Admin **Settings ▸ IDE ▸ ProxMate IDE**:

- **Availability:** **Off**, **Admins only**, or **Admins + tenants**.
- **Model source:** save an **OpenAI-compatible endpoint** (a local Ollama, vLLM, OpenRouter, …)
  under your own **Security ▸ AI keys**; it then appears as a source under **Local models** on the
  IDE card. Admins may point a source at a **LAN address** (e.g. `http://192.168.x:11434/v1`) —
  use **Test** to confirm it reaches the endpoint and lists models.
- **Shared models + visibility:** pick which of the source's models tenants see (**Shared with
  tenants**), which only admins see (**Admin only**), or neither (**None (hidden)**).
- **Bring-your-own keys:** toggle whether tenants may add their own provider keys. Tenant keys are
  **held to public endpoints** (an SSRF guard blocks private/loopback/metadata addresses) and to the
  **fixed preset providers** — a free-form custom base URL is admin-only; admin keys are exempt so
  LAN sources work.
- **IDE ingress source (CIDR)** (`ide_ingress_cidr`): the address ProxMate's traffic reaches the
  guest from (see Networking). **Test reachability** dials a running VM's IDE port from the backend,
  the same path the IDE proxy uses.

### A separate IDE origin (recommended)

The IDE page is served by code-server **inside the guest**, and whoever has root in that guest
controls what it serves. On the ProxMate origin that page is same-origin with the dashboard, so a
script planted in a compromised guest could call the ProxMate API as the signed-in owner.

Set **`IDE_ORIGIN`** to an address of its own to close that off, for example
`IDE_ORIGIN=https://ide.example.net`:

1. Point DNS for that name at the ProxMate host. A **different registrable domain** from ProxMate
   is best; a sibling subdomain still separates the session but shares the parent domain's cookies.
2. Add the IDE block from `deploy/Caddyfile` (it forwards only `/api/ide/*/proxy*` to the backend).
3. Set `IDE_ORIGIN` in `.env` and restart the backend.

With it set, the IDE is served only on that host and that host serves nothing else. The dashboard
hands the IDE window a one-use ticket that expires in a minute; the IDE host trades it for its own
cookie, scoped to that VM's IDE, and every request is still checked against your ProxMate session
(signing out of ProxMate closes the IDE too). The ProxMate session cookie is never sent to the IDE
host. Left unset, the IDE keeps working on the ProxMate origin as before.

### Networking requirement (the one thing to get right)

The IDE is the only feature that reaches a guest **over the network** (`guest-ip:8080`, or
`IDE_GUEST_PORT`) rather
than out-of-band via the Proxmox API. So:

- **The ProxMate host must be able to reach tenant VM IPs on TCP :8080** (or `IDE_GUEST_PORT`).
- On a **flat network** (ProxMate on the same LAN as the guests) this just works.
- On a **non-flat network** (ProxMate can't reach the guest VLAN directly), you provide the
  routing — a **Tailscale subnet route**, a VPN, a static route. ProxMate can't create that for you.
- With tenant isolation on, ProxMate opens a **managed, infra-scoped** firewall pinhole for that port on
  each IDE VM (via the Proxmox firewall API, exactly like the isolation rules). It's scoped to
  **`ide_ingress_cidr`** — the address ProxMate's traffic *arrives from* (the backend host on a flat
  LAN; the **subnet-router node's LAN IP** when routed, because subnet routes SNAT to the router).
  Set `ide_ingress_cidr` to that address; it must be specific (`0.0.0.0/0` is rejected).

### Tailscale subnet router on a Proxmox node

If the subnet router is **one of your Proxmox nodes**, guests **on that node** need one more step.
Tailscale marks the traffic it forwards, and that mark is still on the packet when it crosses the
guest's firewall bridge. There, Tailscale's own rules run before the Proxmox firewall and:

- **skip the guest's firewall.** Every port of every guest on that node is reachable from your
  tailnet, whatever the isolation rules say. Guests on other nodes are not affected.
- **masquerade the packet a second time**, to the node's tailnet address, so the guest's reply is
  lost. The IDE installs, but ProxMate can't reach it, and the VM page says so.

Copy `deploy/proxmox-tailscale-guard.sh` to the subnet-router node (each one, if you have several)
and run it once as root. It installs a small service that clears the mark on bridged traffic, at
boot, whenever `tailscaled` restarts, and every 2 minutes:

```bash
bash proxmox-tailscale-guard.sh            # install and apply now
bash proxmox-tailscale-guard.sh --check    # does this node need it, and is it in place?
```

Afterwards, tailnet devices reach guests on that node only through ports the guest's firewall
allows, as they already do on every other node. `--uninstall` removes it.

---

## Security model

- **Isolation preserved.** The `:8080` pinhole is a single inbound ACCEPT scoped to the ProxMate
  infrastructure address only — the guest keeps `policy_in=DROP`, so **tenants remain isolated
  from each other**. The IDE reuses your isolation firewall; it doesn't open the guest to the LAN.
- **Ownership-gated transport.** The reverse proxy resolves each request (HTTP *and* WebSocket)
  through the per-VM capability gate, serves the VM's **owner only**, and refuses
  loopback/link-local targets, so a spoofed guest-reported IP can't point the proxy at the host.
  ProxMate's cookies and `Authorization` header are stripped from every proxied request, and
  the guest can't set ProxMate cookies in its responses.
- **Guest proof.** Every install gets its own random secret; the guest holds only its hash, and
  `code-server` runs with password auth keyed to it. Only running VMs are proxied. Before
  relaying, the proxy reads the guest's current address from the guest agent and requires the
  `code-server` there to prove the secret, so another VM's editor or another service at that
  address isn't relayed to. The browser never sees the secret.
- **Gateway-enforced model access.** A per-VM token, issued only to the VM's owner, maps to `(user, VM)` and is re-checked live on
  every request (ownership + policy). `resolveModelRoute` is the single allow-list choke point: a
  tenant can reach only admin-shared models or — when enabled — their own BYO keys, and nothing else,
  even if they edit their in-guest config. Admin upstream endpoints and keys never leave ProxMate.
- **SSRF-guarded BYO.** Tenant key endpoints are validated to public addresses at save and again at
  forward time; admins are exempt for LAN sources.
- **Rate + size limits.** The gateway is body-capped (large chat contexts allowed, bounded) and
  rate-limited per VM so a stolen/runaway token can't hammer the upstream.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| **"Only this VM's owner can open its ProxMate IDE"** | The IDE is owner-only. Admins and people the VM is shared with use the console instead. |
| **"couldn't verify this VM's IDE"** | The `code-server` at the guest's address didn't prove this VM's secret. Wait a moment if the IDE was just reinstalled; otherwise reinstall it. |
| IDE opens on the **wrong VM** / every VM shows the same box | A stale `IDE_TARGET_OVERRIDE` (a rig-only escape hatch) is set — unset it; routing is per-VM by the guest's own IP. |
| Editor loads but the connection **drops / "extension host unresponsive"** | The path to the guest is unstable (e.g. a relayed/flaky link). Use a *stable* route to the guest LAN (direct LAN, or a subnet route through a well-connected node), not a best-effort peer link. |
| **"Unauthorized — missing session"** when the AI agent runs | The gateway base URL is `http://` and the edge 301-redirects to https, downgrading the POST to a GET. Ensure `TRUST_PROXY=1` and `BACKEND_PUBLIC_URL`/the origin are **https**. |
| OpenCode crashes: **"CPU lacks AVX" / illegal instruction** | The VM's CPU masks AVX. ProxMate sets `cpu: host` at IDE-enable; **reboot the VM** and reopen so it takes effect. If the node's own silicon lacks AVX, ProxMate offers a **one-click move** to a capable node (stop → move → start → IDE opens). |
| VM becomes **unresponsive right after Open IDE** | Undersized VM — the install OOMs. Give the VM **>= 8 GB RAM** (the `ide_min_ram_mb` floor) and retry. |
| **"the IDE installed, but ProxMate can't reach it over the network"** | The install finished in the guest, but the backend never reached code-server on `:8080`. Use **Test reachability** on the IDE settings card (admin). If only VMs on the node that is your Tailscale subnet router are affected, install the guard on that node (see *Tailscale subnet router on a Proxmox node*). Otherwise check `ide_ingress_cidr` and the route to the guest. Then open the IDE again. |
| **The install failed** ("The IDE install didn't finish", or "the last install didn't finish" on the VM page) | Open **View install log** on the VM page: the last lines usually name the step (a download that failed, a full disk, no network). Fix it and open the IDE again; the install re-runs. |
| **"The QEMU guest agent is not responding"** | Install + start `qemu-guest-agent` in the VM (the IDE installs through it). |
| AI agent can't reach a model / 403 | The model isn't shared to that tenant (check visibility), or BYO is disabled, or a BYO endpoint was blocked as private. |

---

*See also: [`../DEPLOYMENT.md`](../DEPLOYMENT.md), [`../DEPLOY_WITH_CLAUDE.md`](../DEPLOY_WITH_CLAUDE.md)
(agent-guided deploy), [`../SECURITY.md`](../SECURITY.md), and [`admin-guide.md`](admin-guide.md).*
