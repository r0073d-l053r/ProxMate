---
type: Backend Service
title: IDE-origin service (separate IDE address and launch tickets)
description: Optional `IDE_ORIGIN` support that serves the guest-controlled IDE on its own host, with one-use launch tickets traded for a per-VM, path-scoped IDE cookie that is checked against the live ProxMate session.
resource: https://github.com/r0073d-l053r/ProxMate/blob/main/backend/src/services/ide-origin.service.ts
tags: [proxmate, ide, proxy, security, cookies]
generated: { by: okf-bootstrap/0.1, at: 2026-12-11T18:00:00Z }
sources:
  - id: origin
    resource: https://github.com/r0073d-l053r/ProxMate/blob/main/backend/src/services/ide-origin.service.ts
    title: backend/src/services/ide-origin.service.ts
  - id: proxy
    resource: https://github.com/r0073d-l053r/ProxMate/blob/main/backend/src/services/ide-proxy.service.ts
    title: backend/src/services/ide-proxy.service.ts
---

# Purpose

Everything the [IDE proxy](/services/ide-proxy.md) relays is served by the guest's root user. On the ProxMate origin that page is same-origin with the dashboard, so a script planted in the guest could call the API with the viewer's session cookie. With `IDE_ORIGIN` set, the IDE is served only on that host, the host serves nothing else, and the ProxMate session cookie (host-only) is never sent there.[^origin]

# Key functions

| Function | Signature summary | What it does |
|---|---|---|
| `ideOrigin` | `(env?) => URL \| null` | Parses `IDE_ORIGIN`; null (logged once) unless it is a bare http(s) origin on a different host from `FRONTEND_URL`. |
| `isIdeHost` | `(hostHeader, origin) => boolean` | Whether a request's Host names the IDE origin (default port optional). |
| `mintIdeTicket` | `(sessionToken, vmId) => string` | One-use ticket, 60 seconds, bound to one VM and the ProxMate session it came from. Only its sha256 is stored. |
| `redeemIdeTicket` | `(ticket, vmId) => string \| null` | Burns the ticket and returns an IDE-host session token (12 hours) when it is fresh and for the same VM. |
| `ideSessionFor` | `(cookieValue, vmId) => string \| null` | The ProxMate session behind an IDE cookie for that VM; the proxy then runs `verifyToken` on it, so signing out closes the IDE. |
| `ideSessionCookie` | `(token, vmId, origin) => string` | `proxmate_ide`, HttpOnly, SameSite=Lax, Secure on https, `Path=/api/ide/<vmId>/proxy/`. |

# Gotchas

- Tickets and IDE sessions live in memory (capped at 5,000 each): a backend restart means opening the IDE again from the VM page.[^origin]
- The ticket is minted by `POST /api/ide/:id/launch` (see the [ide router](/api/ide.md)) and removed from the address by a 302 that sets the cookie, with `Referrer-Policy: no-referrer`.[^proxy]
- All of one owner's IDEs share the IDE origin; the cookie is path-scoped per VM and the proxy re-checks VM ownership on every request.[^proxy]
- A sibling subdomain still shares parent-domain cookies; a different registrable domain is the stronger choice.[^origin]

# Related

- Used by [ide-proxy](/services/ide-proxy.md) (HTTP and WebSocket) and the [ide router](/api/ide.md).
