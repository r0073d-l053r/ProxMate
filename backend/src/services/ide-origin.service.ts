import { createHash, randomBytes } from 'node:crypto';
import { logger } from '../lib/logger.js';

/**
 * Optional separate origin for the ProxMate IDE (`IDE_ORIGIN`).
 *
 * Everything the IDE proxy relays is served by the guest's root user. On the
 * ProxMate origin that content is same-origin with the dashboard: a script the
 * guest serves can call the ProxMate API with the viewer's session cookie and
 * read the CSRF cookie, so a compromised guest becomes a compromised ProxMate
 * account. Setting `IDE_ORIGIN` to an address of its own (another hostname,
 * ideally on another registrable domain, e.g. `https://ide.example.net`) moves
 * the IDE there:
 *
 *   - the proxy is served ONLY on that host, and that host serves nothing else;
 *   - ProxMate's session cookie is host-only, so it is never sent there;
 *   - the dashboard mints a one-use, 60-second ticket (POST /api/ide/:id/launch),
 *     the IDE host trades it for its own httpOnly cookie scoped to that VM's
 *     proxy path, and every request is still checked against the live ProxMate
 *     session behind it (log out, and the IDE stops working).
 *
 * Unset, the IDE stays on the ProxMate origin as before.
 */

export const IDE_SESSION_COOKIE = 'proxmate_ide';
export const IDE_TICKET_PARAM = 'pm_ide_ticket';

const TICKET_TTL_MS = 60_000;
const SESSION_TTL_MS = 12 * 60 * 60_000;
/** Bounds the in-memory stores so a flood of launches can't grow them without limit. */
const MAX_ENTRIES = 5_000;

interface Grant {
  /** The ProxMate session JWT the grant was minted from (never sent to the IDE host). */
  sessionToken: string;
  vmId: string;
  exp: number;
}

const tickets = new Map<string, Grant>();
const sessions = new Map<string, Grant>();

const hash = (raw: string): string => createHash('sha256').update(raw).digest('hex');

let warned = '';
function warnOnce(msg: string, value: string): void {
  if (warned === value) return;
  warned = value;
  logger.warn({ IDE_ORIGIN: value }, msg);
}

/**
 * The configured IDE origin, or null when unset or unusable (an unusable value
 * is logged and ignored, so the IDE keeps working on the ProxMate origin).
 */
export function ideOrigin(env: NodeJS.ProcessEnv = process.env): URL | null {
  const raw = env['IDE_ORIGIN']?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    warnOnce('IDE_ORIGIN is not a valid URL; serving the IDE on the ProxMate origin', raw);
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    warnOnce('IDE_ORIGIN must be a bare http(s) origin such as https://ide.example.net; serving the IDE on the ProxMate origin', raw);
    return null;
  }
  const frontend = env['FRONTEND_URL'] || 'http://localhost:3000';
  let frontendHost = '';
  try {
    frontendHost = new URL(frontend).host;
  } catch {
    /* compare against nothing */
  }
  if (url.host === frontendHost) {
    warnOnce('IDE_ORIGIN must be a different host from FRONTEND_URL; serving the IDE on the ProxMate origin', raw);
    return null;
  }
  return url;
}

/** Whether a request's Host header names the IDE origin. */
export function isIdeHost(hostHeader: string | undefined, origin: URL | null): boolean {
  if (!origin || !hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  if (host === origin.host) return true;
  // A default port may or may not be spelled out in Host.
  const defaultPort = origin.protocol === 'https:' ? '443' : '80';
  return !origin.port && host === `${origin.hostname}:${defaultPort}`;
}

function prune(store: Map<string, Grant>, now: number): void {
  for (const [k, g] of store) if (g.exp <= now) store.delete(k);
  // Maps iterate in insertion order, so this drops the oldest first.
  for (const k of store.keys()) {
    if (store.size < MAX_ENTRIES) break;
    store.delete(k);
  }
}

/** A one-use ticket that lets the IDE host open `vmId` for this session. */
export function mintIdeTicket(sessionToken: string, vmId: string, now = Date.now()): string {
  prune(tickets, now);
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(hash(ticket), { sessionToken, vmId, exp: now + TICKET_TTL_MS });
  return ticket;
}

/** Trade a ticket for an IDE-host session token. Null if unknown, used, expired or for another VM. */
export function redeemIdeTicket(ticket: string, vmId: string, now = Date.now()): string | null {
  const key = hash(ticket);
  const grant = tickets.get(key);
  if (!grant) return null;
  tickets.delete(key); // one use, even when it fails below
  if (grant.exp <= now || grant.vmId !== vmId) return null;
  prune(sessions, now);
  const token = randomBytes(32).toString('base64url');
  sessions.set(hash(token), { sessionToken: grant.sessionToken, vmId, exp: now + SESSION_TTL_MS });
  return token;
}

/** The ProxMate session behind an IDE-host cookie for `vmId`, or null. */
export function ideSessionFor(cookieValue: string | undefined, vmId: string, now = Date.now()): string | null {
  if (!cookieValue) return null;
  const grant = sessions.get(hash(cookieValue));
  if (!grant || grant.vmId !== vmId) return null;
  if (grant.exp <= now) {
    sessions.delete(hash(cookieValue));
    return null;
  }
  return grant.sessionToken;
}

/** The Set-Cookie value for an IDE-host session, scoped to one VM's proxy path. */
export function ideSessionCookie(token: string, vmId: string, origin: URL): string {
  const parts = [
    `${IDE_SESSION_COOKIE}=${token}`,
    `Path=/api/ide/${encodeURIComponent(vmId)}/proxy/`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (origin.protocol === 'https:') parts.push('Secure');
  return parts.join('; ');
}

/** Test hook. */
export function _resetIdeOriginStores(): void {
  tickets.clear();
  sessions.clear();
  warned = '';
}
