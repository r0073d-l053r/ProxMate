import https from 'node:https';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { access, mkdir, writeFile, rename } from 'node:fs/promises';
import axios, { AxiosError, type AxiosInstance, type AxiosRequestConfig, type InternalAxiosRequestConfig } from 'axios';
import { getConfig } from './config.service.js';
import { proxmoxApiErrors } from '../lib/metrics.js';
import { envNumber } from '../lib/env-number.js';
import { apiNodeSegment, apiStorageSegment, apiGuestSegment } from '../lib/proxmox-path.js';
export { NODE_NAME_RE, STORAGE_ID_RE } from '../lib/proxmox-path.js';

// ─── Client builder ───────────────────────────────────────────

const TIMEOUT_MS = envNumber('PROXMOX_TIMEOUT_MS', 15_000, 0);
// How many times to retry a *transient* failure. Only idempotent reads are retried
// (see below) so this can never double-submit a VM create/delete.
const MAX_RETRIES = envNumber('PROXMOX_RETRIES', 2, 0);
const IDEMPOTENT = new Set(['get', 'head', 'options']);

type RetryConfig = InternalAxiosRequestConfig & { _retryCount?: number; _noRetry?: boolean };

function classifyError(err: AxiosError): 'timeout' | 'network' | 'http' | 'other' {
  if (err.code === 'ECONNABORTED' || /timeout/i.test(err.message)) return 'timeout';
  if (!err.response) return 'network';
  if (err.response) return 'http';
  return 'other';
}

/**
 * Retry transient Proxmox failures (timeouts, connection errors, 5xx, 429) with
 * exponential backoff. Mutations (POST/PUT/DELETE) are NOT retried — re-sending a
 * VM-create could provision a duplicate — only idempotent reads, which are the bulk
 * of traffic (status polling, resource listing). Genuine API failures are counted
 * for /metrics; expected 4xx client errors are not.
 */
function attachRetry(client: AxiosInstance): void {
  client.interceptors.response.use(undefined, async (error: AxiosError) => {
    const cfg = error.config as RetryConfig | undefined;
    const kind = classifyError(error);
    const status = error.response?.status;
    const transient = kind === 'timeout' || kind === 'network' || (status !== undefined && (status >= 500 || status === 429));
    if (transient) proxmoxApiErrors.inc({ kind });

    if (!cfg || cfg._noRetry || !transient || !IDEMPOTENT.has((cfg.method ?? 'get').toLowerCase())) throw error;
    const attempt = (cfg._retryCount ?? 0) + 1;
    if (attempt > MAX_RETRIES) throw error;
    cfg._retryCount = attempt;
    await new Promise((r) => setTimeout(r, Math.min(2_000, 250 * 2 ** (attempt - 1))));
    return client.request(cfg);
  });
}

export function buildClient(
  host: string,
  tokenId: string,
  tokenSecret: string,
  verifySsl: boolean,
  ca?: string,
): AxiosInstance {
  const client = axios.create({
    baseURL: `${host}/api2/json`,
    headers: { Authorization: `PVEAPIToken=${tokenId}=${tokenSecret}` },
    // When a custom CA is supplied we keep verification ON and trust that CA —
    // the enterprise-correct alternative to disabling verification for a private
    // Proxmox cert. `ca` is ignored when rejectUnauthorized is false.
    httpsAgent: new https.Agent({ rejectUnauthorized: verifySsl, ...(ca ? { ca } : {}) }),
    timeout: TIMEOUT_MS,
  });
  guardRequestPath(client);
  attachRetry(client);
  redactCredentials(client);
  return client;
}

/**
 * Whether `url` is a path this client may request: relative to the configured Proxmox
 * API root, made of plain segments. Every call builds its path from a node name, a
 * guest ID or a storage ID, and each caller checks its own values; this is the one
 * rule that holds for all of them, so a value that slipped through a caller can't
 * change which Proxmox endpoint a call lands on.
 *
 * Refused: a URL with its own scheme or host (axios would ignore `baseURL` for it),
 * an empty, `.` or `..` segment, a backslash, whitespace, a control character, a `#`,
 * and a percent-encoded dot. An encoded slash is allowed: volume IDs are sent encoded
 * as one segment (`local%3Aiso%2Fname.iso`).
 */
export function isSafeApiPath(url: string): boolean {
  if (!url.startsWith('/') || url.startsWith('//')) return false;
  const path = url.split('?', 1)[0]!;
  // Printable ASCII only (which rules out whitespace and control characters), and no
  // backslash, '#' or encoded dot.
  if (!/^[\x21-\x7e]+$/.test(path) || /[\\#]/.test(path) || /%2e/i.test(path)) return false;
  return path
    .slice(1)
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Refuse a request whose path fails {@link isSafeApiPath} before it leaves the process. */
function guardRequestPath(client: AxiosInstance): void {
  client.interceptors.request.use((config) => {
    if (!isSafeApiPath(config.url ?? '')) {
      throw new Error('Refusing a Proxmox request with an unexpected path');
    }
    return config;
  });
}

/**
 * Strip the Proxmox API token out of every failed request before anything can log it.
 *
 * An axios error carries the request that produced it, and that request carries the
 * `Authorization: PVEAPIToken=<user>!<id>=<secret>` header. So ANY code doing
 * `console.error('...', err)` — of which there are eighteen call sites, and there will
 * be more — could otherwise write the Authorization header into the log. Redacting
 * at the client keeps the credential out of any error object before a logger sees it.
 *
 * Fixed HERE, at the one place every client is built, rather than at each logger.
 * A rule that every future `catch` block must remember is a rule that will be
 * forgotten; scrubbing the object means the credential is not present to be logged.
 *
 * Two places hold it, and both are cleared:
 *   - `err.config.headers.Authorization` — what axios re-exposes on the error
 *   - `err.request._header` — Node's raw request line, which repeats the header verbatim
 *
 * `pveMessage()` remains the right thing to log; this makes the careless path safe too.
 */
interface Redactable {
  config?: Record<string, unknown>;
  request?: { _header?: string };
  response?: Redactable;
}

/**
 * Keep only the fields worth logging, and drop every reference that can reach the
 * credential.
 *
 * Replacing these objects wholesale is deliberate. The token is not in one place: it is
 * in `config.headers`, in Node's verbatim `request._header`, in follow-redirects'
 * `request._redirectable._options.headers`, and — reachable from `config.httpsAgent` —
 * in the live socket pool at `sockets[key][0]._pendingData`. Scrubbing known fields is
 * a race against the next property Node adds. Severing the references is not.
 */
function sanitize(target: Redactable): void {
  if (target.config) {
    const c = target.config;
    target.config = {
      method: c['method'],
      baseURL: c['baseURL'],
      url: c['url'],
      timeout: c['timeout'],
      headers: { Authorization: 'PVEAPIToken=[redacted]' },
    };
  }
  if (target.request) {
    // Kept as an object so `if (err.request)` — axios's "the request went out but no
    // response came back" signal — still means what it meant.
    const raw = target.request._header;
    target.request = {
      _header:
        typeof raw === 'string'
          ? raw.replace(/^(Authorization:).*$/im, '$1 PVEAPIToken=[redacted]')
          : undefined,
    };
  }
}

/**
 * Strip the Proxmox API token out of every failed request before anything can log it.
 *
 * An axios error carries the request that produced it, and that request carries the
 * `Authorization: PVEAPIToken=<user>!<id>=<secret>` header. So ANY code doing
 * `console.error('...', err)` — of which there are eighteen call sites, and there will
 * be more — could otherwise write the Authorization header into the log. Redacting
 * at the client keeps the credential out of any error object before a logger sees it.
 *
 * Fixed HERE, at the one place every client is built, rather than at each logger. A
 * rule that every future `catch` block must remember is a rule that will be forgotten;
 * scrubbing the object means the credential is not present to be logged.
 *
 * Both the error AND `err.response` are sanitised: the response holds its own copies of
 * config and request, which is the second place the header can be reached.
 * `pveMessage()` remains the right thing to log; this makes the careless path safe too.
 */
function redactCredentials(client: AxiosInstance): void {
  client.interceptors.response.use(undefined, (err: unknown) => {
    const e = err as Redactable;
    if (e && typeof e === 'object') {
      sanitize(e);
      if (e.response) sanitize(e.response);
    }
    return Promise.reject(err);
  });
}

/**
 * Optional custom CA (PEM) so admins can keep TLS verification ON against a
 * private Proxmox CA instead of turning verification off. Sourced from
 * `PROXMOX_CA_CERT` (inline PEM) or `PROXMOX_CA_CERT_FILE` (path to a mounted
 * PEM). Returns undefined when neither is set/readable.
 */
export function getProxmoxCa(): string | undefined {
  const inline = process.env.PROXMOX_CA_CERT;
  if (inline && inline.includes('BEGIN CERTIFICATE')) return inline;
  const file = process.env.PROXMOX_CA_CERT_FILE;
  if (file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      /* unreadable path → fall through to default trust store */
    }
  }
  return undefined;
}

export interface ProxmoxConnection {
  host: string;
  tokenId: string;
  tokenSecret: string;
  verifySsl: boolean;
  ca?: string;
}

/** Read the Proxmox connection config from SystemConfig. */
export async function getConnectionConfig(): Promise<ProxmoxConnection> {
  const [host, tokenId, tokenSecret, verifySslStr] = await Promise.all([
    getConfig('proxmox_host'),
    getConfig('proxmox_token_id'),
    getConfig('proxmox_token_secret'),
    getConfig('proxmox_verify_ssl'),
  ]);
  if (!host || !tokenId || !tokenSecret) throw new Error('Proxmox is not configured');
  return { host, tokenId, tokenSecret, verifySsl: verifySslStr === 'true', ca: getProxmoxCa() };
}

/** Build a client from the Proxmox connection config stored in SystemConfig. */
export async function getClient(): Promise<AxiosInstance> {
  const c = await getConnectionConfig();
  return buildClient(c.host, c.tokenId, c.tokenSecret, c.verifySsl, c.ca);
}

// ─── Resource pool ────────────────────────────────────────────
//
// Optional. With `proxmox_pool` set, every guest ProxMate creates, clones, restores
// or imports joins that Proxmox resource pool, so the token can be granted its guest
// privileges on /pool/<name> instead of on / and Proxmox itself refuses it every
// guest outside the pool. Empty = no pool parameter anywhere (the default).

/** Proxmox pool ids: letters, digits, '-' and '_' (nested pools are not supported here). */
export const POOL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The configured guest pool, or undefined when guests are not placed in one. */
export async function getGuestPool(): Promise<string | undefined> {
  const pool = (await getConfig('proxmox_pool'))?.trim();
  return pool ? pool : undefined;
}

/** The pools the token can see (Proxmox lists a pool only with Pool.Audit on /pool/<id>). */
export async function listPools(client?: AxiosInstance): Promise<string[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ poolid?: string }> }>('/pools');
  return (res.data.data ?? []).map((p) => p.poolid).filter((p): p is string => !!p);
}

/**
 * Add guests to a pool, moving them out of any other pool they are in. Needs
 * Pool.Allocate on /pool/<pool> and VM.Allocate on each guest. Proxmox VE 8.1 moved
 * this to `PUT /pools` (poolid in the body); 8.0 only has `PUT /pools/{poolid}`.
 */
export async function addGuestsToPool(pool: string, vmids: number[], client?: AxiosInstance): Promise<void> {
  if (vmids.length === 0) return;
  const c = client ?? (await getClient());
  const body = { vms: vmids.join(','), 'allow-move': '1' };
  try {
    await c.put('/pools', new URLSearchParams({ poolid: pool, ...body }));
  } catch (err) {
    const status = err instanceof AxiosError ? err.response?.status : undefined;
    if (status !== 501 && status !== 404) throw err;
    await c.put(`/pools/${encodeURIComponent(pool)}`, new URLSearchParams(body));
  }
}

/** Extract a human-readable message from a Proxmox/axios error. */
export function pveMessage(err: unknown): string {
  if (err instanceof AxiosError) {
    const data = err.response?.data as { errors?: Record<string, string>; message?: string } | undefined;
    if (data?.errors) return Object.values(data.errors).join('; ');
    if (data?.message) return data.message;
    if (err.response) return `Proxmox responded ${err.response.status}`;
    return err.message;
  }
  return err instanceof Error ? err.message : 'Unknown Proxmox error';
}

// ─── Cluster / connection info ────────────────────────────────

export async function getVersion(client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: { version: string } }>('/version');
  return res.data.data.version;
}

/** `{ '/': { 'VM.Audit': 1, … }, '/vms/100': { … } }` — path → privilege → 1. */
export type PvePermissions = Record<string, Record<string, number>>;

/**
 * The permissions the AUTHENTICATED entity actually holds, as Proxmox itself computes
 * them — privilege separation, the token∩user intersection and pool expansion already
 * collapsed into one answer.
 *
 * This is the only honest way to tell a token that legitimately sees an empty cluster
 * from one that is simply blind. Both of this project's historical token failures —
 * `--privsep` defaulting to 1, and a least-privilege role that omitted `VM.Audit` —
 * showed up as empty lists while `/version` and `/nodes` answered happily.
 */
export async function getEffectivePermissions(client?: AxiosInstance): Promise<PvePermissions> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PvePermissions }>('/access/permissions');
  return res.data.data ?? {};
}

/**
 * The caller's effective privileges on exactly one path (`/access/permissions?path=`),
 * as Proxmox computes them there: unlike the full listing, a path where an ACL takes
 * privileges away (NoAccess, or a grant above that doesn't propagate) answers for
 * itself instead of being left out. Throws when it can't be read.
 */
export async function getPathPermissions(path: string, client?: AxiosInstance): Promise<Record<string, number>> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PvePermissions }>('/access/permissions', { params: { path } });
  return res.data.data?.[path] ?? {};
}

/**
 * How many guests the token can actually SEE. Distinct from "how many exist": that gap
 * IS the diagnosis when a token holds a grant scoped to a path containing nothing.
 */
export async function getClusterVmCount(client?: AxiosInstance): Promise<number> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources?type=vm');
  return (res.data.data ?? []).filter((r) => r.type === 'qemu' || r.type === 'lxc').length;
}

/**
 * Every privilege held ANYWHERE in the permission tree. Deliberately path-agnostic:
 * a grant on `/pool/students` is a real grant, and refusing to see it would reject a
 * correctly scoped least-privilege token. Whether the grant covers the right objects
 * is what the functional checks alongside it are for.
 */
export function heldPrivileges(perms: PvePermissions): Set<string> {
  const out = new Set<string>();
  for (const privs of Object.values(perms ?? {})) {
    for (const [priv, on] of Object.entries(privs ?? {})) if (on) out.add(priv);
  }
  return out;
}

export interface PveNode {
  node: string;
  status: string;
  maxcpu?: number;
  maxmem?: number;
  cpu?: number;
  mem?: number;
}

export async function getNodes(client?: AxiosInstance): Promise<PveNode[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PveNode[] }>('/nodes');
  return res.data.data;
}

/** Returns the name of the first available node, or throws if none. */
export async function getDefaultNode(client?: AxiosInstance): Promise<string> {
  const nodes = await getNodes(client);
  const node = nodes[0]?.node;
  if (!node) throw new Error('No Proxmox nodes available');
  return node;
}

export type Arch = 'amd64' | 'arm64';

/** Normalize a `uname -m` machine string to our coarse arch buckets. */
export function normalizeArch(machine?: string): Arch | 'unknown' {
  const m = (machine ?? '').toLowerCase();
  if (m === 'x86_64' || m === 'amd64') return 'amd64';
  if (m === 'aarch64' || m === 'arm64') return 'arm64';
  return 'unknown';
}

interface NodeStatus {
  'current-kernel'?: { machine?: string };
  cpuinfo?: { flags?: string; model?: string };
}

const archCache = new Map<string, Arch | 'unknown'>();
let archCacheAt = 0;
const ARCH_TTL_MS = 5 * 60_000;

/**
 * Map of node → CPU architecture (amd64 / arm64 / unknown), from each online
 * node's `current-kernel.machine`. Node arch is static, so the production path
 * (no explicit client) caches it for a few minutes. Used to keep a guest off a
 * node of the wrong architecture — running an x86 image on an ARM host (or vice
 * versa) falls back to glacial TCG emulation, or simply won't boot.
 */
export async function getNodeArchMap(client?: AxiosInstance): Promise<Map<string, Arch | 'unknown'>> {
  const useCache = !client;
  if (useCache && archCache.size > 0 && Date.now() - archCacheAt < ARCH_TTL_MS) return new Map(archCache);

  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodes = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const map = new Map<string, Arch | 'unknown'>();
  await Promise.all(
    nodes.map(async (node) => {
      try {
        const st = await c.get<{ data: NodeStatus }>(`/nodes/${node}/status`);
        map.set(node, normalizeArch(st.data.data['current-kernel']?.machine));
      } catch {
        map.set(node, 'unknown'); // detection failure → don't block placement on it
      }
    }),
  );

  if (useCache) {
    archCache.clear();
    for (const [k, v] of map) archCache.set(k, v);
    archCacheAt = Date.now();
  }
  return map;
}

/** Does this node-status `cpuinfo.flags` string include AVX? Undefined flags → unknown. */
export function nodeHasAvx(flags?: string): boolean | 'unknown' {
  if (!flags) return 'unknown';
  return /(?:^|\s)avx(?:\s|$)/.test(flags.toLowerCase());
}

const avxCache = new Map<string, boolean | 'unknown'>();
let avxCacheAt = 0;

/**
 * Map of node → whether its PHYSICAL CPU exposes AVX (true / false / 'unknown'),
 * read from each online node's `/status` `cpuinfo.flags`. The ProxMate IDE's
 * agent runtime needs AVX, and a guest with `cpu: host` inherits the node's
 * flags — so this answers "which nodes can host an IDE VM". Mirrors
 * {@link getNodeArchMap}: static hardware fact, cached a few minutes, and a
 * detection failure yields 'unknown' rather than disqualifying the node.
 */
export async function getNodeAvxMap(client?: AxiosInstance): Promise<Map<string, boolean | 'unknown'>> {
  const useCache = !client;
  if (useCache && avxCache.size > 0 && Date.now() - avxCacheAt < ARCH_TTL_MS) return new Map(avxCache);

  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodes = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const map = new Map<string, boolean | 'unknown'>();
  await Promise.all(
    nodes.map(async (node) => {
      try {
        const st = await c.get<{ data: NodeStatus }>(`/nodes/${node}/status`);
        map.set(node, nodeHasAvx(st.data.data.cpuinfo?.flags));
      } catch {
        map.set(node, 'unknown');
      }
    }),
  );

  if (useCache) {
    avxCache.clear();
    for (const [k, v] of map) avxCache.set(k, v);
    avxCacheAt = Date.now();
  }
  return map;
}

export interface NodePlacement {
  node: string;
  score: number;
  freeCpu: number; // cores
  freeMemBytes: number;
  freeDiskBytes: number | null; // for the chosen pool on that node; null if unknown
  fits: boolean;
}

/**
 * Auto-schedule: pick the online node with the best available capacity for a
 * requested VM. Ranks by free RAM (weighted highest), free CPU, and — when the
 * target disk pool is node-local — free pool space. Nodes that can actually fit
 * the request get a large bonus so we prefer them, but we never hard-fail (so a
 * node is always returned even under memory overcommit). Used when the caller
 * doesn't pin a node (e.g. tenants, whose node dropdown is hidden).
 */
export async function pickBestNode(
  want: { cpu: number; ramMb: number; storageGb: number },
  storagePool?: string,
  client?: AxiosInstance,
  candidateNodes?: string[],
  arch?: Arch,
  /**
   * Guests already placed on a node but not yet there (a bulk deploy placing its
   * copies one after another): counted as used, so the copies spread out.
   */
  pending?: Map<string, { cpu: number; ramMb: number; storageGb: number }>,
): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const items = res.data.data;

  let nodes = items.filter((i) => i.type === 'node' && i.status === 'online' && i.node);
  if (nodes.length === 0) throw new Error('No online Proxmox nodes available');

  const wantMem = want.ramMb * 1024 * 1024;
  const wantDisk = want.storageGb * 1024 * 1024 * 1024;

  // Per-node free space for the chosen pool (node-local pools like local-lvm).
  const poolByNode = new Map<string, { free: number; total: number }>();
  if (storagePool) {
    for (const s of items.filter((i) => i.type === 'storage' && i.storage === storagePool && i.node)) {
      if (s.status && s.status !== 'available') continue;
      poolByNode.set(s.node!, { free: Math.max(0, (s.maxdisk ?? 0) - (s.disk ?? 0)), total: s.maxdisk ?? 0 });
    }
  }

  // Only place where the VM can actually be built: the node must be in the
  // caller's candidate set (e.g. nodes that physically hold the install ISO) AND,
  // when a node-local disk pool is requested, must actually have that pool. (If
  // the pool isn't reported on any node we don't filter on it — better to try
  // than to block creation outright.)
  if (candidateNodes) nodes = nodes.filter((n) => candidateNodes.includes(n.node!));
  if (storagePool && poolByNode.size > 0) nodes = nodes.filter((n) => poolByNode.has(n.node!));
  if (nodes.length === 0) {
    throw new Error('No eligible node has both the install ISO and the configured disk pool');
  }

  // Architecture guardrail: never place a guest on a node of the wrong CPU arch.
  // Nodes whose arch can't be detected are left in (fail-open); we only error
  // when every remaining candidate is a *known* mismatch.
  if (arch) {
    const archMap = await getNodeArchMap(c);
    const matching = nodes.filter((n) => {
      const a = archMap.get(n.node!);
      return a === arch || a === 'unknown' || a === undefined;
    });
    if (matching.length === 0) {
      const detail = nodes.map((n) => `${n.node}=${archMap.get(n.node!) ?? 'unknown'}`).join(', ');
      throw new Error(`No ${arch} node is available to run this image (candidates: ${detail}).`);
    }
    nodes = matching;
  }

  const scored: NodePlacement[] = nodes.map((n) => {
    const maxcpu = n.maxcpu ?? 0;
    const queued = n.node ? pending?.get(n.node) : undefined;
    const freeCpu = Math.max(0, maxcpu - (n.cpu ?? 0) * maxcpu - (queued?.cpu ?? 0));
    const freeMem = Math.max(0, (n.maxmem ?? 0) - (n.mem ?? 0) - (queued?.ramMb ?? 0) * 1024 * 1024);
    const pool = n.node ? poolByNode.get(n.node) : undefined;
    const hasDisk = !!pool && pool.total > 0;
    const freeDisk = pool ? Math.max(0, pool.free - (queued?.storageGb ?? 0) * 1024 * 1024 * 1024) : null;

    const memFrac = n.maxmem ? freeMem / n.maxmem : 0;
    const cpuFrac = maxcpu ? freeCpu / maxcpu : 0;
    const diskFrac = hasDisk ? freeDisk! / pool!.total : 0;

    let score = hasDisk
      ? memFrac * 0.5 + cpuFrac * 0.35 + diskFrac * 0.15
      : memFrac * 0.6 + cpuFrac * 0.4;

    const fits = freeMem >= wantMem && freeCpu >= want.cpu && (freeDisk === null || freeDisk >= wantDisk);
    if (fits) score += 1; // strongly prefer nodes that can actually hold the VM

    return { node: n.node!, score, freeCpu, freeMemBytes: freeMem, freeDiskBytes: freeDisk, fits };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  console.log(
    `[scheduler] placed VM (cpu=${want.cpu}, ram=${want.ramMb}MB, disk=${want.storageGb}GB) on ${best.node} ` +
      `(fits=${best.fits}, freeCpu=${best.freeCpu.toFixed(1)}, freeMem=${Math.round(best.freeMemBytes / 1024 / 1024)}MB)`,
  );
  return best.node;
}

// ─── Placement diagnostics ────────────────────────────────────

export interface PlacementConstraint {
  /** The thing being checked, e.g. "ISO storage 'local'". */
  subject: string;
  /** Nodes that actually have it — the candidate set placement gets. */
  nodes: string[];
  shared: boolean;
  /** Set when this constraint is what's pinning placement. */
  problem?: string;
  remedy?: string;
}

export interface PlacementDiagnostics {
  onlineNodes: string[];
  constraints: PlacementConstraint[];
  /** Nodes auto-placement can actually choose between, after every constraint. */
  effectiveCandidates: string[];
  /** True when scoring never gets a real choice. */
  pinned: boolean;
}

/**
 * Explain why auto-placement lands where it does.
 *
 * `pickBestNode` scores nodes by FREE capacity, so a busy node should lose. When
 * every new guest keeps landing on the same loaded node anyway, the cause is
 * almost always upstream of scoring: the candidate set handed to it contains only
 * that one node, because the ISO (or the disk pool) physically lives there.
 *
 * `local` is Proxmox's default ISO storage and it is NODE-LOCAL — an ISO uploaded
 * through the web UI exists only on the node that received it. That silently pins
 * every install to that node with no error and no scoring.
 */
export async function getPlacementDiagnostics(
  isoStorage: string | undefined,
  diskStorage: string | undefined,
  client?: AxiosInstance,
): Promise<PlacementDiagnostics> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const items = res.data.data;

  const onlineNodes = items
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const constraints: PlacementConstraint[] = [];

  const examine = (storage: string, label: string, contentHint: string) => {
    const entries = items.filter(
      (i) => i.type === 'storage' && i.storage === storage && i.node && (!i.status || i.status === 'available'),
    );
    const nodes = [...new Set(entries.map((e) => e.node!))];
    const shared = entries.some((e) => e.shared === 1);
    const cons: PlacementConstraint = { subject: `${label} "${storage}"`, nodes, shared };
    if (nodes.length > 0 && nodes.length < onlineNodes.length) {
      cons.problem =
        `only ${nodes.length} of ${onlineNodes.length} online nodes have it (${nodes.join(', ')}), ` +
        `so auto-placement can never choose the others`;
      cons.remedy = shared
        ? `check why it isn't active on every node`
        : `put ${contentHint} on shared storage (Ceph/CephFS, NFS) and point ProxMate at it, ` +
          `or replicate it to every node`;
    }
    constraints.push(cons);
  };

  if (isoStorage) examine(isoStorage, 'ISO storage', 'your ISOs');
  if (diskStorage) examine(diskStorage, 'Disk storage', 'VM disks');

  // Placement intersects every constraint that reported any node at all.
  let effective = onlineNodes;
  for (const cons of constraints) {
    if (cons.nodes.length > 0) effective = effective.filter((n) => cons.nodes.includes(n));
  }

  return {
    onlineNodes,
    constraints,
    effectiveCandidates: effective,
    pinned: effective.length <= 1 && onlineNodes.length > 1,
  };
}

// ─── Storage / network / ISO listing ──────────────────────────

export interface PveStorage {
  storage: string;
  type: string;
  content?: string;
}

/**
 * Whether a storage can hold guest disks. Proxmox names that content type `images`,
 * and some nodes report it as `vm-vol`; either one makes the storage a valid disk pool.
 */
export function storageHoldsVmDisks(s: Pick<PveStorage, 'content'>): boolean {
  const content = (s.content ?? '').split(',').map((c) => c.trim());
  return content.includes('images') || content.includes('vm-vol');
}

export async function getStorages(client?: AxiosInstance): Promise<PveStorage[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PveStorage[] }>('/storage');
  return res.data.data;
}

/**
 * What a guest NIC's `bridge=` may name. A netN value is comma-separated `key=value`
 * pairs, so a name containing a comma, an equals sign or whitespace would corrupt the
 * line rather than move the NIC. Covers Linux bridges (vmbr0), OVS bridges and SDN
 * VNets (whose IDs are at most 8 lowercase alphanumerics, so always a subset).
 */
export const NETWORK_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/;

export type GuestNetworkKind = 'bridge' | 'ovs' | 'vnet';

/** Something a guest NIC can be attached to, as the network pickers present it. */
export interface GuestNetwork {
  name: string;
  kind: GuestNetworkKind;
  /** SDN zone, for a VNet. */
  zone?: string;
  /** VNet alias or interface comment, when Proxmox has one. */
  comment?: string;
  /**
   * Nodes it is known to exist on. A local bridge is per node, so one defined on a
   * single node of a cluster makes every guest placed elsewhere fail to start.
   */
  nodes: string[];
}

interface PveNetworkIface {
  iface: string;
  type: string;
  comments?: string;
}

interface PveSdnVnet {
  vnet: string;
  zone?: string;
  alias?: string;
}

interface PveSdnZone {
  zone: string;
  /** Comma-separated node restriction; absent means every node. */
  nodes?: string;
}

/**
 * Every network a guest NIC can be attached to, across the whole cluster: Linux and
 * OVS bridges from each online node, plus SDN VNets.
 *
 * This used to ask only the first node for `?type=bridge`, which returns Linux
 * bridges and nothing else. An SDN-only cluster (VXLAN/EVPN zones, no vmbrN for
 * guests) therefore got an empty picker and could not finish setup (issue #126), an
 * OVS cluster got the same, and a bridge missing from some nodes looked fine.
 *
 * `any_bridge` covers both bridge types and, on Proxmox VE 8+, also lists applied
 * VNets; `/cluster/sdn/vnets` is asked as well so VNets appear on older releases and
 * carry their zone. Either half failing (an offline node, no SDN package, no
 * SDN.Audit) only drops what it would have added: this feeds a picker, and a partial
 * list beats none.
 */
export async function getGuestNetworks(client?: AxiosInstance): Promise<GuestNetwork[]> {
  const c = client ?? (await getClient());
  const nodes = (await getNodes(c)).filter((n) => n.status === 'online').map((n) => n.node);

  const [perNode, vnetsRes, zonesRes] = await Promise.all([
    Promise.allSettled(
      nodes.map((node) =>
        c
          .get<{ data: PveNetworkIface[] }>(`/nodes/${node}/network?type=any_bridge`)
          // A release that rejects the filter must not lose the bridges it always had:
          // the unfiltered list carries them too, filtered by type below.
          .catch(() => c.get<{ data: PveNetworkIface[] }>(`/nodes/${node}/network`)),
      ),
    ),
    c.get<{ data: PveSdnVnet[] }>('/cluster/sdn/vnets').catch(() => null),
    c.get<{ data: PveSdnZone[] }>('/cluster/sdn/zones').catch(() => null),
  ]);

  const byName = new Map<string, GuestNetwork>();

  const zoneNodes = new Map<string, string[]>();
  for (const z of zonesRes?.data.data ?? []) {
    const restricted = (z.nodes ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    zoneNodes.set(z.zone, restricted.length > 0 ? restricted.filter((n) => nodes.includes(n)) : nodes);
  }
  for (const v of vnetsRes?.data.data ?? []) {
    if (!v.vnet) continue;
    byName.set(v.vnet, {
      name: v.vnet,
      kind: 'vnet',
      ...(v.zone ? { zone: v.zone } : {}),
      ...(v.alias ? { comment: v.alias } : {}),
      nodes: (v.zone && zoneNodes.get(v.zone)) || nodes,
    });
  }

  perNode.forEach((result, i) => {
    if (result.status !== 'fulfilled') return;
    const node = nodes[i]!;
    for (const iface of result.value.data.data ?? []) {
      const kind: GuestNetworkKind | null =
        iface.type === 'bridge' ? 'bridge'
        : iface.type === 'OVSBridge' ? 'ovs'
        : iface.type === 'vnet' ? 'vnet'
        : null;
      if (!kind || !iface.iface) continue;
      const existing = byName.get(iface.iface);
      if (existing) {
        // Seen on another node already, or a VNet /cluster/sdn listed: a node that
        // reports it locally definitely has it.
        if (!existing.nodes.includes(node)) existing.nodes.push(node);
        continue;
      }
      byName.set(iface.iface, {
        name: iface.iface,
        kind,
        ...(iface.comments?.trim() ? { comment: iface.comments.trim() } : {}),
        nodes: [node],
      });
    }
  });

  const order: Record<GuestNetworkKind, number> = { bridge: 0, ovs: 1, vnet: 2 };
  return [...byName.values()]
    .filter((n) => NETWORK_NAME_RE.test(n.name))
    .map((n) => ({ ...n, nodes: [...n.nodes].sort() }))
    .sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export interface PveIso {
  volid: string;
  name: string;
  size?: number;
}

/**
 * List ISO images on the given storage across all nodes, deduped by volid
 * (shared storage reports the same volids on every node).
 */
export async function getIsos(storage?: string, client?: AxiosInstance): Promise<PveIso[]> {
  const c = client ?? (await getClient());
  const isoStorage = storage ?? (await getConfig('iso_storage'));
  if (!isoStorage) throw new Error('No ISO storage configured');

  const nodes = await getNodes(c);
  const seen = new Map<string, PveIso>();

  for (const { node } of nodes) {
    try {
      const res = await c.get<{ data: Array<{ volid: string; size?: number }> }>(
        `/nodes/${node}/storage/${isoStorage}/content?content=iso`,
      );
      for (const item of res.data.data) {
        if (!seen.has(item.volid)) {
          seen.set(item.volid, {
            volid: item.volid,
            name: item.volid.split('/').pop() ?? item.volid,
            size: item.size,
          });
        }
      }
    } catch {
      // Storage may not exist on this node (node-local storage); skip it.
    }
  }

  return [...seen.values()];
}

/**
 * Which online nodes can actually serve a given ISO volume. Node-local ISO
 * storage (e.g. `local`) only holds the file on the node it was uploaded to, so
 * a VM referencing `<storage>:iso/<name>` can only be built where that file
 * physically exists; shared ISO storage returns every node. Used to constrain
 * auto-placement so a VM is never scheduled onto a node missing its install
 * media (which Proxmox rejects asynchronously).
 */
export async function getIsoNodes(
  isoStorage: string,
  iso: string,
  client?: AxiosInstance,
): Promise<string[]> {
  const c = client ?? (await getClient());
  const volid = `${isoStorage}:iso/${iso}`;
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodeNames = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const result: string[] = [];
  for (const node of nodeNames) {
    try {
      const content = await c.get<{ data: Array<{ volid: string }> }>(
        `/nodes/${node}/storage/${isoStorage}/content?content=iso`,
      );
      if (content.data.data?.some((i) => i.volid === volid)) result.push(node);
    } catch {
      // ISO storage not present/readable on this node → not a candidate.
    }
  }
  return result;
}

/** Storages on a node that accept disk images for `import-from` (content includes `import`). */
export async function getImportStorages(node: string, client?: AxiosInstance): Promise<string[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ storage: string; content?: string; active?: number }> }>(
    `/nodes/${apiNodeSegment(node)}/storage`,
  );
  return res.data.data
    .filter((s) => s.active !== 0 && (s.content ?? '').split(',').includes('import'))
    .map((s) => s.storage);
}

/**
 * Download a file (e.g. a cloud image) from a URL into a storage. Returns the
 * Proxmox task UPID. Cloud images must be stored with `content=import` and a
 * disk-image extension (`.qcow2`) so they can later be used with `import-from`.
 */
export async function downloadUrlToStorage(
  node: string,
  storage: string,
  opts: { url: string; filename: string; content?: string; checksum?: string; checksumAlgorithm?: string },
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    content: opts.content ?? 'import',
    url: opts.url,
    filename: opts.filename,
  });
  if (opts.checksum) {
    params.set('checksum', opts.checksum);
    params.set('checksum-algorithm', opts.checksumAlgorithm ?? 'sha256');
  }
  const res = await c.post<{ data: string }>(`/nodes/${apiNodeSegment(node)}/storage/${apiStorageSegment(storage)}/download-url`, params);
  return res.data.data;
}

/** Delete a storage volume by volid (e.g. a downloaded import image after it's imported). */
export async function deleteStorageVolume(node: string, volid: string, client?: AxiosInstance): Promise<void> {
  const c = client ?? (await getClient());
  const storage = volid.split(':')[0];
  await c.delete(`/nodes/${apiNodeSegment(node)}/storage/${apiStorageSegment(storage)}/content/${encodeURIComponent(volid)}`);
}

// ─── Guest kind (QEMU VM vs LXC container) ────────────────────
//
// Almost every per-guest Proxmox endpoint is /nodes/{node}/{qemu|lxc}/{vmid}/…
// The shared lifecycle helpers below take an optional trailing `kind` (default
// 'qemu', so existing QEMU callers are unchanged). The GuestKind values are
// exactly the path segments, so they're interpolated directly.
export type GuestKind = 'qemu' | 'lxc';

// ─── VM lifecycle ─────────────────────────────────────────────

export async function getNextVmId(client?: AxiosInstance): Promise<number> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: string }>('/cluster/nextid');
  return parseInt(res.data.data, 10);
}

/**
 * Whether no guest uses `vmid`: Proxmox answers `/cluster/nextid?vmid=N` with N
 * when it is free and refuses it (400) when it is taken.
 */
export async function isVmIdFree(vmid: number, client?: AxiosInstance): Promise<boolean> {
  const c = client ?? (await getClient());
  try {
    const res = await c.get<{ data: string }>('/cluster/nextid', { params: { vmid } });
    return parseInt(String(res.data.data), 10) === vmid;
  } catch (err) {
    if (err instanceof AxiosError && err.response?.status === 400) return false;
    throw err;
  }
}

export interface CreateVmConfig {
  node: string;
  vmid: number;
  name: string;
  cores: number;
  memory: number; // MB
  diskGb: number;
  storage: string; // storage pool name
  bridge: string;
  isoStorage: string;
  iso: string; // ISO filename
  /** Proxmox tags (`;`-separated) — carries ProxMate's ownership marker. */
  tags?: string;
  /** Resource pool the new guest joins (the `proxmox_pool` setting); see getGuestPool. */
  pool?: string;
}

/** Create a QEMU VM. Returns the Proxmox task UPID. */
export async function createVm(config: CreateVmConfig, client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    vmid: String(config.vmid),
    name: config.name,
    cores: String(config.cores),
    sockets: '1',
    memory: String(config.memory),
    scsihw: 'virtio-scsi-pci',
    scsi0: `${config.storage}:${config.diskGb}`,
    // firewall=1 enables the per-VM Proxmox firewall on this NIC (tenant isolation).
    net0: `virtio,bridge=${config.bridge},firewall=1`,
    ide2: `${config.isoStorage}:iso/${config.iso},media=cdrom`,
    boot: 'order=scsi0;ide2',
    ostype: 'l26',
    agent: '1',
  });
  if (config.tags) params.set('tags', config.tags);
  if (config.pool) params.set('pool', config.pool);
  const res = await c.post<{ data: string }>(`/nodes/${config.node}/qemu`, params);
  return res.data.data;
}

// ─── LXC containers ───────────────────────────────────────────

export interface CreateLxcConfig {
  node: string;
  vmid: number;
  hostname: string;
  cores: number;
  memory: number; // MB
  swap?: number; // MB (default 512)
  diskGb: number;
  storage: string; // rootfs storage pool
  bridge: string;
  ostemplate: string; // full volid, e.g. "local:vztmpl/debian-12-standard_….tar.zst"
  password?: string;
  sshPublicKeys?: string; // OpenSSH public key(s)
  unprivileged?: boolean; // default true
  /** Proxmox tags (`;`-separated) — carries ProxMate's ownership marker. */
  tags?: string;
  /** Resource pool the new container joins; see getGuestPool. */
  pool?: string;
}

/**
 * Create an LXC container. Returns the Proxmox task UPID. The NIC carries
 * `firewall=1` so tenant isolation (configureVmIsolation) applies before it ever
 * boots — same model as QEMU VMs. Started separately (start=0) so isolation can
 * be locked down first.
 */
export async function createLxc(config: CreateLxcConfig, client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    vmid: String(config.vmid),
    hostname: config.hostname,
    cores: String(config.cores),
    memory: String(config.memory),
    swap: String(config.swap ?? 512),
    rootfs: `${config.storage}:${config.diskGb}`,
    // firewall=1 enables the per-NIC Proxmox firewall (tenant isolation).
    net0: `name=eth0,bridge=${config.bridge},firewall=1,ip=dhcp`,
    ostemplate: config.ostemplate,
    unprivileged: config.unprivileged === false ? '0' : '1',
    start: '0',
  });
  if (config.password) params.set('password', config.password);
  if (config.sshPublicKeys) params.set('ssh-public-keys', config.sshPublicKeys);
  if (config.tags) params.set('tags', config.tags);
  if (config.pool) params.set('pool', config.pool);
  const res = await c.post<{ data: string }>(`/nodes/${config.node}/lxc`, params);
  return res.data.data;
}

export interface PveLxcTemplate {
  volid: string; // e.g. "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst"
  name: string; // filename portion
  storage: string;
  size?: number;
}

/**
 * List LXC OS templates (vztmpl content) across the cluster, deduped by volid.
 * Admins add these via Proxmox `pveam` / the UI, just like ISOs. Scans every
 * storage that advertises `vztmpl` content on each node.
 */
export async function listLxcTemplates(client?: AxiosInstance): Promise<PveLxcTemplate[]> {
  const c = client ?? (await getClient());
  const [nodes, storages] = await Promise.all([getNodes(c), getStorages(c)]);
  const tmplStorages = storages.filter((s) => (s.content ?? '').split(',').includes('vztmpl')).map((s) => s.storage);
  const seen = new Map<string, PveLxcTemplate>();

  for (const { node } of nodes) {
    for (const storage of tmplStorages) {
      try {
        const res = await c.get<{ data: Array<{ volid: string; size?: number }> }>(
          `/nodes/${node}/storage/${storage}/content?content=vztmpl`,
        );
        for (const item of res.data.data) {
          if (!seen.has(item.volid)) {
            seen.set(item.volid, {
              volid: item.volid,
              name: item.volid.split('/').pop() ?? item.volid,
              storage,
              size: item.size,
            });
          }
        }
      } catch {
        // Storage not present/readable on this node (node-local storage) — skip.
      }
    }
  }
  return [...seen.values()];
}

/**
 * Which online nodes physically hold a given LXC template volume. Mirrors
 * getIsoNodes: node-local template storage (e.g. `local`) only holds the file on
 * the node it was downloaded to, so an LXC referencing it can only be built
 * there; shared storage returns every node. Constrains auto-placement.
 */
export async function getTemplateNodes(volid: string, client?: AxiosInstance): Promise<string[]> {
  const c = client ?? (await getClient());
  const storage = volid.split(':')[0];
  if (!storage) return [];
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodeNames = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const result: string[] = [];
  for (const node of nodeNames) {
    try {
      const content = await c.get<{ data: Array<{ volid: string }> }>(
        `/nodes/${apiNodeSegment(node)}/storage/${apiStorageSegment(storage)}/content?content=vztmpl`,
      );
      if (content.data.data?.some((i) => i.volid === volid)) result.push(node);
    } catch {
      // template storage not present/readable on this node → not a candidate.
    }
  }
  return result;
}

/** Both addresses we surface for a guest: the LAN IP and (if present) Tailscale's. */
export interface GuestIps {
  ip: string | null;
  tailscaleIp: string | null;
}

/**
 * True for addresses in Tailscale's CGNAT range, 100.64.0.0/10 (second octet
 * 64–127). Used to keep a guest's tailnet address out of the "IP address" field
 * and surface it separately — otherwise a running Tailscale can shadow the LAN IP.
 */
export function isTailscaleIp(ip: string): boolean {
  const m = ip.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

const isTailscaleIface = (name?: string) => (name ?? '').toLowerCase().startsWith('tailscale');

/**
 * Best-effort LXC container IPs (no guest agent needed — Proxmox reads them from
 * the container's network namespace). Returns the first non-loopback IPv4 as the
 * LAN address, plus the Tailscale address (by interface name or CGNAT range).
 */
export async function getLxcIps(node: string, vmid: number, client?: AxiosInstance): Promise<GuestIps> {
  const c = client ?? (await getClient());
  try {
    const res = await c.get<{ data: Array<{ name?: string; inet?: string }> }>(
      `/nodes/${node}/lxc/${vmid}/interfaces`,
      { timeout: 2000 },
    );
    let lan: string | null = null;
    let ts: string | null = null;
    for (const iface of res.data.data ?? []) {
      if (iface.name === 'lo') continue;
      // `inet` is a CIDR like "192.168.1.40/24"; strip the prefix.
      const ip = iface.inet?.split('/')[0];
      if (!ip || ip.startsWith('127.')) continue;
      if (isTailscaleIface(iface.name) || isTailscaleIp(ip)) {
        if (!ts) ts = ip;
      } else if (!lan) {
        lan = ip;
      }
    }
    return { ip: lan, tailscaleIp: ts };
  } catch {
    return { ip: null, tailscaleIp: null }; // container stopped, or interfaces unavailable
  }
}

export interface CloudInitVmConfig {
  node: string;
  vmid: number;
  name: string;
  importFrom: string; // e.g. "local:import/debian-12.qcow2"
  diskStorage: string; // where the imported disk + cloudinit drive live
  bridge: string;
  cores?: number;
  memory?: number; // MB
  /** Proxmox tags (`;`-separated), e.g. a build tag that marks the guest as this build's. */
  tags?: string;
  /** Resource pool the new VM joins; see getGuestPool. */
  pool?: string;
}

/**
 * Create a cloud-init-ready VM by importing a downloaded cloud image as the boot
 * disk and attaching a cloud-init drive + serial console. Meant to be converted
 * to a template afterwards. Returns the Proxmox task UPID.
 */
export async function createCloudInitVm(config: CloudInitVmConfig, client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    vmid: String(config.vmid),
    name: config.name,
    cores: String(config.cores ?? 1),
    sockets: '1',
    memory: String(config.memory ?? 1024),
    scsihw: 'virtio-scsi-pci',
    // import-from converts the cloud image into the VM's primary disk.
    scsi0: `${config.diskStorage}:0,import-from=${config.importFrom}`,
    ide2: `${config.diskStorage}:cloudinit`,
    net0: `virtio,bridge=${config.bridge},firewall=1`,
    // Keep a serial port available (boot logs / `qm terminal`), but use a normal
    // VGA display so ProxMate's noVNC console shows a usable login terminal
    // instead of the "starting serial terminal" placeholder.
    serial0: 'socket',
    vga: 'std',
    boot: 'order=scsi0',
    ostype: 'l26',
    agent: '1',
  });
  if (config.tags) params.set('tags', config.tags);
  if (config.pool) params.set('pool', config.pool);
  const res = await c.post<{ data: string }>(`/nodes/${apiNodeSegment(config.node)}/qemu`, params);
  return res.data.data;
}

/** True if a VM config carries a cloud-init drive (so it's cloud-init capable). */
export function isCloudInitTemplate(config: Record<string, string>): boolean {
  return Object.values(config).some((v) => v.includes('cloudinit'));
}

/**
 * Set per-VM cloud-init parameters (applied on next boot). NOTE: Proxmox expects
 * `sshkeys` to be URL-encoded by the caller (it un-escapes it when generating the
 * cloud-init config), so we encode it explicitly on top of normal form-encoding.
 *
 * `cipassword` IS DELIBERATELY NOT ACCEPTED HERE, and must not be added back.
 * Proxmox writes it as a crypt hash into the cloud-init seed drive (`/dev/sr0`,
 * label `cidata`) AND cloud-init caches the same user-data at
 * `/var/lib/cloud/instances/<id>/user-data.txt` on the guest's own root disk. Both
 * are readable by any tenant with root in their own VM, for the life of the guest.
 * The seed copy is the 2026-07-18 pentest finding; the on-disk cache was confirmed
 * live on 2026-08-11, and it is why "eject the seed drive" is NOT a sufficient fix.
 *
 * Login passwords are instead applied after boot through the guest agent's
 * set-user-password, which writes only to /etc/shadow — see
 * `applyPendingCiPassword` in deploy-lock.service.ts. Keeping the parameter out of
 * this signature is what makes the insecure path unrepresentable rather than merely
 * untested.
 */
export async function setCloudInitConfig(
  node: string,
  vmid: number,
  opts: { ciuser?: string; sshKeys?: string; ipConfig?: string; vendorSnippet?: string },
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  if (opts.ciuser) params.set('ciuser', opts.ciuser);
  if (opts.sshKeys) params.set('sshkeys', encodeURIComponent(opts.sshKeys));
  // vendor-data MERGES with the generated user-data (ciuser/sshkeys still apply),
  // unlike a `user=` snippet which would replace it — that's why we use vendor.
  if (opts.vendorSnippet) params.set('cicustom', `vendor=${opts.vendorSnippet}`);
  params.set('ipconfig0', opts.ipConfig ?? 'ip=dhcp');
  await c.put(`/nodes/${node}/qemu/${vmid}/config`, params);
}

// ─── Cloud-init "extras" snippets (install Docker / Tailscale on boot) ───
//
// Each optional install is a cloud-init VENDOR-data snippet (merges with the
// SSH-key/user ProxMate injects, unlike a `user=` snippet which replaces it).
// Proxmox allows only ONE vendor snippet per VM, so a multi-feature deploy uses
// a *combined* snippet whose filename is the sorted feature ids joined by "-".
// The Proxmox API can't create snippet files, so admins place them once.

export interface CloudInitFeature {
  id: string;
  label: string;
  hint: string; // shown next to the toggle
  packages: string[];
  runcmd: string[];
}

export const CLOUD_INIT_FEATURES: CloudInitFeature[] = [
  {
    id: 'docker',
    label: 'Install Docker',
    hint: 'Installs Docker Engine on first boot and adds your user to the docker group.',
    packages: ['curl'],
    runcmd: [
      'curl -fsSL https://get.docker.com | sh',
      'systemctl enable --now docker 2>/dev/null || true',
      'usermod -aG docker $(id -nu 1000) 2>/dev/null || true',
    ],
  },
  {
    id: 'tailscale',
    label: 'Install Tailscale',
    hint: 'Installs Tailscale on first boot. SSH in and run `sudo tailscale up --ssh` to connect.',
    packages: ['curl'],
    runcmd: [
      'curl -fsSL https://tailscale.com/install.sh | sh',
      'systemctl enable --now tailscaled 2>/dev/null || true',
    ],
  },
  {
    id: 'guest-agent',
    label: 'Install QEMU guest agent',
    hint: "Lets ProxMate show the VM's IP address and shut it down cleanly. Recommended.",
    packages: ['qemu-guest-agent'],
    runcmd: ['systemctl enable --now qemu-guest-agent 2>/dev/null || true'],
  },
  {
    // superfile (spf) is a TUI file manager (github.com/yorukot/superfile) — it
    // runs in the terminal, so it works on headless VMs (unlike a GUI app).
    // Installed from a pinned GitHub release binary: there is no version-less
    // "latest" asset URL, so the version is pinned here and bumped in code when
    // updating. The command uses only double quotes → the generated YAML runcmd
    // stays valid with standard escaping.
    id: 'superfile',
    label: 'Install Superfile',
    hint: 'Installs superfile (spf), a terminal file manager (github.com/yorukot/superfile). Launch it by typing `spf`.',
    packages: ['curl', 'ca-certificates', 'tar'],
    runcmd: [
      'ARCH=$(dpkg --print-architecture) && curl -fsSL "https://github.com/yorukot/superfile/releases/download/v1.6.0/superfile-linux-v1.6.0-$ARCH.tar.gz" -o /tmp/superfile.tar.gz && mkdir -p /tmp/superfile && tar -xzf /tmp/superfile.tar.gz -C /tmp/superfile && install -m 0755 "$(find /tmp/superfile -type f -name spf | head -1)" /usr/local/bin/spf && rm -rf /tmp/superfile /tmp/superfile.tar.gz',
    ],
  },
  {
    id: 'cockpit',
    label: 'Install Cockpit',
    hint: 'Web admin console (services, logs, terminal, updates) on port 9090. Reach it over Tailscale.',
    packages: ['cockpit'],
    runcmd: ['systemctl enable --now cockpit.socket 2>/dev/null || true'],
  },
  {
    id: 'netdata',
    label: 'Install Netdata',
    hint: 'Real-time monitoring dashboard on port 19999. Reach it over Tailscale.',
    packages: ['netdata'],
    runcmd: ['systemctl enable --now netdata 2>/dev/null || true'],
  },
  {
    // Official Caddy APT repo (cloudsmith) — sets up the caddy service + user +
    // /etc/caddy/Caddyfile. The curls only fetch data (key + sources.list), no
    // remote script execution.
    id: 'caddy',
    label: 'Install Caddy',
    hint: 'Caddy web server with automatic HTTPS (caddyserver.com). Runs as a service; edit /etc/caddy/Caddyfile.',
    packages: ['debian-keyring', 'debian-archive-keyring', 'apt-transport-https', 'curl', 'gnupg'],
    runcmd: [
      "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg",
      "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list",
      'apt-get update && apt-get install -y caddy',
      'systemctl enable --now caddy 2>/dev/null || true',
    ],
  },
  {
    // VS Code in the browser, from the project's pinned GitHub .deb (bump the
    // version to update). Enabled for the cloud-init tenant user (uid 1000).
    id: 'code-server',
    label: 'Install code-server',
    hint: 'VS Code in the browser on port 8080 (github.com/coder/code-server). Binds localhost — reach it via an SSH tunnel, or set bind-addr and pair with Tailscale. Password is in ~/.config/code-server/config.yaml.',
    packages: ['curl', 'ca-certificates'],
    runcmd: [
      'ARCH=$(dpkg --print-architecture) && curl -fsSL "https://github.com/coder/code-server/releases/download/v4.127.0/code-server_4.127.0_$ARCH.deb" -o /tmp/code-server.deb && apt-get install -y /tmp/code-server.deb && rm -f /tmp/code-server.deb',
      'systemctl enable --now code-server@$(id -nu 1000) 2>/dev/null || true',
    ],
  },
];

/**
 * Always-on base: installed on EVERY cloud-init VM (not shown as checkboxes),
 * folded into the generated vendor snippet. Only applied when on-demand snippet
 * writing is configured (see `ensureCloudInitSnippet`) — that's what makes a
 * mandatory base practical without exponential manual placement.
 */
export const CLOUD_INIT_BASE: CloudInitFeature[] = [
  {
    id: 'unattended-upgrades',
    label: 'Automatic security updates',
    hint: 'Installs + enables unattended-upgrades so security patches apply automatically.',
    packages: ['unattended-upgrades'],
    runcmd: [
      "{ echo 'APT::Periodic::Update-Package-Lists \"1\";'; echo 'APT::Periodic::Unattended-Upgrade \"1\";'; } > /etc/apt/apt.conf.d/20auto-upgrades",
      'systemctl enable --now unattended-upgrades 2>/dev/null || true',
    ],
  },
  {
    id: 'fail2ban',
    label: 'SSH brute-force protection (fail2ban)',
    hint: 'Installs fail2ban to ban IPs after repeated failed SSH logins.',
    packages: ['fail2ban'],
    runcmd: ['systemctl enable --now fail2ban 2>/dev/null || true'],
  },
  {
    id: 'btop',
    label: 'Resource monitor (btop)',
    hint: 'Installs btop, a terminal resource monitor. Launch it by typing `btop`.',
    packages: ['btop'],
    runcmd: [],
  },
];

// ── The catalog + defaults ──
// The two lists above are just source data. Everything resolves against the
// combined CATALOG; which features are OFFERED to tenants (checkboxes) and which
// are ALWAYS-ON (installed on every VM) are ADMIN choices stored in config — see
// template.service (getOfferedFeatureIds / getBaseFeatureIds). The constants
// below are only the defaults for a fresh install.
export const CLOUD_INIT_CATALOG: CloudInitFeature[] = [...CLOUD_INIT_FEATURES, ...CLOUD_INIT_BASE];

/** Default tenant-offered options for a fresh install (admin overrides in the Template Store). */
export const DEFAULT_OFFERED_IDS = CLOUD_INIT_FEATURES.map((f) => f.id);

/** Suggested always-on base the setup wizard pre-selects (admin confirms or changes). */
export const RECOMMENDED_BASE_IDS = CLOUD_INIT_BASE.map((f) => f.id);

/** Snippet filename for a feature combo, e.g. ['tailscale','docker'] → proxmate-docker-tailscale.yaml */
export function cloudInitSnippetFile(featureIds: string[]): string {
  return `proxmate-${[...featureIds].sort().join('-')}.yaml`;
}

/** The cloud-config vendor-data body for a feature combo (packages deduped, runcmd concatenated). */
export function cloudInitSnippetContent(featureIds: string[]): string {
  const ids = [...featureIds].sort();
  // Resolve ids against the whole catalog (offered + base tools are one pool).
  const feats = CLOUD_INIT_CATALOG.filter((f) => ids.includes(f.id));
  const packages = [...new Set(feats.flatMap((f) => f.packages))];
  const runcmd = feats.flatMap((f) => f.runcmd);
  return [
    '#cloud-config',
    `# Managed by ProxMate — cloud-init vendor-data (${ids.join(', ')}).`,
    'package_update: true',
    'packages:',
    ...packages.map((p) => `  - ${p}`),
    'runcmd:',
    ...runcmd.map((c) => `  - [ sh, -c, ${JSON.stringify(c)} ]`),
    '',
  ].join('\n');
}

// Kept so the original Docker snippet filename is unchanged (already placed by admins).
export const DOCKER_SNIPPET_FILE = cloudInitSnippetFile(['docker']);

/**
 * On-demand snippet writing. The Proxmox API has no endpoint to create a snippet
 * file, so the historical model is "admin hand-places one file per feature combo
 * on every node" — which is 2ⁿ−1 files and doesn't scale. Instead, point ProxMate
 * at a **shared** storage whose `snippets/` directory is bind-mounted (writable)
 * into this container, and it writes the exact combo a deploy needs, when it needs
 * it. Configured via env (deployment infra, like `BACKUP_DOWNLOAD_DIR`):
 *   SNIPPET_DIR     — the writable container path (the storage's snippets/ dir)
 *   SNIPPET_STORAGE — the Proxmox storage id, for the cicustom volid
 * Unset ⇒ the feature is off and callers fall back to the pre-placed-file path.
 */
export function snippetWriteConfig(): { dir: string; storage: string } | null {
  const dir = process.env['SNIPPET_DIR'];
  const storage = process.env['SNIPPET_STORAGE'];
  return dir && storage ? { dir, storage } : null;
}

/**
 * Ensure the vendor-data snippet for a feature combo exists on the writable
 * snippet storage, writing it on demand (atomic via temp+rename, idempotent since
 * a combo's content is deterministic). Returns the cicustom volid
 * (`<storage>:snippets/<file>`), or null when on-demand writing isn't configured.
 * The content comes only from the fixed feature list — never tenant input — so
 * there is no injection surface in what gets written.
 */
export async function ensureCloudInitSnippet(featureIds: string[]): Promise<string | null> {
  const cfg = snippetWriteConfig();
  if (!cfg) return null;
  const file = cloudInitSnippetFile(featureIds);
  const target = path.join(cfg.dir, file);
  try {
    await access(target); // already present → reuse
  } catch {
    await mkdir(cfg.dir, { recursive: true }).catch(() => undefined);
    const tmp = path.join(cfg.dir, `.${file}.${process.pid}.${Date.now()}.tmp`);
    await writeFile(tmp, cloudInitSnippetContent(featureIds), { mode: 0o644 });
    await rename(tmp, target); // atomic — Proxmox never reads a half-written file
  }
  return `${cfg.storage}:snippets/${file}`;
}

/** Ensure a (directory/file) storage has the `snippets` content type enabled. */
export async function ensureSnippetsEnabled(storage: string, client?: AxiosInstance): Promise<void> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ storage: string; content?: string }> }>('/storage');
  const s = res.data.data.find((x) => x.storage === storage);
  if (!s) throw new Error(`Storage "${storage}" not found`);
  const content = (s.content ?? '').split(',').filter(Boolean);
  if (content.includes('snippets')) return;
  await c.put(`/storage/${storage}`, new URLSearchParams({ content: [...content, 'snippets'].join(',') }));
}

/** Filesystem path of a storage (for showing the admin where to drop a snippet). */
export async function getStoragePath(storage: string, client?: AxiosInstance): Promise<string | undefined> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ storage: string; path?: string }> }>('/storage');
  return res.data.data.find((x) => x.storage === storage)?.path ?? undefined;
}

/** Online nodes that physically have a given snippet file on a storage. */
export async function nodesWithSnippet(
  storage: string,
  filename: string,
  client?: AxiosInstance,
): Promise<string[]> {
  const c = client ?? (await getClient());
  const volid = `${storage}:snippets/${filename}`;
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodeNames = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);
  const out: string[] = [];
  for (const node of nodeNames) {
    try {
      const r = await c.get<{ data: Array<{ volid: string }> }>(
        `/nodes/${node}/storage/${storage}/content?content=snippets`,
      );
      if (r.data.data?.some((x) => x.volid === volid)) out.push(node);
    } catch {
      // snippets not enabled / not present on this node
    }
  }
  return out;
}

// ─── Templates & cloning ──────────────────────────────────────

export interface PveTemplate {
  vmid: number;
  node: string;
  name: string;
  maxdisk?: number; // bytes
}

/** List all Proxmox VM templates (template=1) across the cluster. */
export async function getTemplates(client?: AxiosInstance): Promise<PveTemplate[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<ClusterResource & { template?: number; vmid?: number; name?: string }> }>(
    '/cluster/resources?type=vm',
  );
  return res.data.data
    .filter((r) => r.type === 'qemu' && r.template === 1 && r.vmid && r.node)
    .map((r) => ({ vmid: r.vmid!, node: r.node!, name: r.name ?? `vm-${r.vmid}`, maxdisk: r.maxdisk }));
}

/** Convert an existing (stopped) VM into a template. */
export async function convertToTemplate(node: string, vmid: number, client?: AxiosInstance): Promise<void> {
  const c = client ?? (await getClient());
  await c.post(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/template`);
}

/** Clone a template into a new VM. Returns the Proxmox task UPID. */
export async function cloneVm(
  opts: {
    node: string;
    templateVmid: number;
    newVmid: number;
    name: string;
    full?: boolean;
    storage?: string;
    /** Node the clone lands on, when not the source's. Proxmox allows it only for shared storage. */
    target?: string;
    /** Resource pool the clone joins; see getGuestPool. */
    pool?: string;
    /** The clone's description (ProxMate writes its row nonce here; see cloneNonce). */
    description?: string;
  },
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    newid: String(opts.newVmid),
    name: opts.name,
    full: opts.full ? '1' : '0',
  });
  if (opts.full && opts.storage) params.set('storage', opts.storage);
  if (opts.target && opts.target !== opts.node) params.set('target', opts.target);
  if (opts.pool) params.set('pool', opts.pool);
  if (opts.description) params.set('description', opts.description);
  const res = await c.post<{ data: string }>(
    `/nodes/${opts.node}/qemu/${opts.templateVmid}/clone`,
    params,
  );
  return res.data.data;
}

/** A task's current status (`running` / `stopped`, with `exitstatus` once stopped). */
export async function getTaskStatus(
  node: string,
  upid: string,
  client?: AxiosInstance,
): Promise<{ status: string; exitstatus?: string; starttime?: number }> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: { status: string; exitstatus?: string; starttime?: number } }>(
    `/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`,
  );
  return res.data.data;
}

/** Thrown by waitForTask when Proxmox reports the task itself as failed. */
export class TaskFailedError extends Error {
  constructor(public readonly exitstatus: string) {
    super(`Proxmox task failed: ${exitstatus}`);
    this.name = 'TaskFailedError';
  }
}

/** One page of the task lists `listVmidTasks` reads. */
export const VMID_TASK_PAGE = 500;
/** Pages read before a VMID's task list counts as too long to be complete. */
const VMID_TASK_MAX_PAGES = 20;

/**
 * Every task a node lists for one VMID since `since` (epoch seconds), finished and
 * running alike, read page by page until a short page. Null when the list is
 * longer than VMID_TASK_MAX_PAGES pages (it can't be shown complete). Throws when
 * the node's task list can't be read. Without Sys.Audit on the node Proxmox lists
 * only the caller's own tasks, so callers check that privilege first.
 */
export async function listVmidTasks(
  node: string,
  vmid: number,
  since: number,
  client?: AxiosInstance,
): Promise<Array<{ upid: string; type: string; starttime?: number }> | null> {
  const c = client ?? (await getClient());
  const out: Array<{ upid: string; type: string; starttime?: number }> = [];
  let total: number | undefined;
  for (let page = 0; page < VMID_TASK_MAX_PAGES; page += 1) {
    const res = await c.get<{ data: Array<{ upid: string; type: string; starttime?: number }>; total?: number }>(
      `/nodes/${node}/tasks`,
      { params: { vmid, since, source: 'all', start: page * VMID_TASK_PAGE, limit: VMID_TASK_PAGE } },
    );
    // The list changing length between pages means entries may have shifted past a page edge.
    if (typeof res.data.total === 'number') {
      if (total !== undefined && res.data.total !== total) return null;
      total = res.data.total;
    }
    const rows = res.data.data ?? [];
    out.push(...rows);
    if (rows.length < VMID_TASK_PAGE) return out;
  }
  return null;
}

/**
 * Whether a node's task log still holds a task (any VMID, any user) that started at
 * or before `until` (epoch seconds), i.e. the log reaches back at least that far.
 * Throws when the node's task list can't be read.
 */
export async function taskLogReaches(node: string, until: number, client?: AxiosInstance): Promise<boolean> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ starttime?: number }> }>(`/nodes/${node}/tasks`, {
    params: { source: 'all', until, limit: 1 },
  });
  return (res.data.data ?? []).some((t) => typeof t.starttime === 'number' && t.starttime <= until);
}

/** Poll a Proxmox task (UPID) until it finishes; throws if it failed. */
export async function waitForTask(
  node: string,
  upid: string,
  client?: AxiosInstance,
  timeoutMs = 180_000,
): Promise<void> {
  const c = client ?? (await getClient());
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await c.get<{ data: { status: string; exitstatus?: string } }>(
      `/nodes/${apiNodeSegment(node)}/tasks/${encodeURIComponent(upid)}/status`,
    );
    const { status, exitstatus } = res.data.data;
    if (status === 'stopped') {
      // Proxmox marks a fully-successful task "OK" and a task that completed with
      // non-fatal warnings "WARNINGS: N" — the latter is a success (common for LXC
      // creates and vzdump backups). Anything else is a genuine failure.
      if (exitstatus && exitstatus !== 'OK' && !exitstatus.startsWith('WARNINGS')) {
        throw new TaskFailedError(exitstatus);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('Proxmox task timed out');
}

/** Update a guest's CPU cores and memory (MB). Works for both QEMU and LXC. */
export async function setVmResources(
  node: string,
  vmid: number,
  cores: number,
  memory: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  // A QEMU guest runs sockets × cores vCPUs (or `vcpus` of them). ProxMate's `cpu`
  // is the total, so it is always written as one socket of that many cores —
  // otherwise a restored config's `sockets: 4` would multiply every later resize.
  const params: Record<string, string> =
    kind === 'qemu'
      ? { sockets: '1', cores: String(cores), memory: String(memory), delete: 'vcpus' }
      : { cores: String(cores), memory: String(memory) };
  await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams(params));
}

/** Set a VM's display name (the Proxmox `name`/hostname config field). */
export async function setVmName(
  node: string,
  vmid: number,
  name: string,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  // QEMU calls it `name`; LXC calls it `hostname`.
  const key = kind === 'lxc' ? 'hostname' : 'name';
  await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [key]: name }));
}

/** Grow a guest disk to an absolute size in GB (Proxmox only supports growing).
 *  For LXC the disk is `rootfs`; for QEMU a slot like `scsi0`. */
export async function resizeDisk(
  node: string,
  vmid: number,
  disk: string,
  sizeGb: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(
    `/nodes/${node}/${kind}/${vmid}/resize`,
    new URLSearchParams({ disk, size: `${sizeGb}G` }),
  );
}

/** Allocate + attach a new disk at `slot` (e.g. "scsi1"), `sizeGb` GB, on `storage`. */
export async function attachDisk(
  node: string,
  vmid: number,
  slot: string,
  storage: string,
  sizeGb: number,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(
    `/nodes/${node}/qemu/${vmid}/config`,
    new URLSearchParams({ [slot]: `${storage}:${sizeGb}` }),
  );
}

/**
 * Detach a disk slot and destroy the volume it freed. Proxmox detach moves the
 * volume to an `unusedN` entry; we delete only the entry that *this* detach
 * created (captured by diffing the unused keys) so a pre-existing unused volume
 * is never touched.
 */
export async function removeDisk(node: string, vmid: number, slot: string, client?: AxiosInstance): Promise<void> {
  const c = client ?? (await getClient());
  const before = new Set(
    Object.keys(await getVmConfig(node, vmid, c)).filter((k) => /^unused\d+$/.test(k)),
  );
  await c.put(`/nodes/${node}/qemu/${vmid}/config`, new URLSearchParams({ delete: slot }));
  const after = await getVmConfig(node, vmid, c);
  const freed = Object.keys(after).find((k) => /^unused\d+$/.test(k) && !before.has(k));
  if (freed) {
    await c.put(`/nodes/${node}/qemu/${vmid}/config`, new URLSearchParams({ delete: freed }));
  }
}

const cpuModelCache = new Map<string, string>();
let cpuModelCacheAt = 0;

/**
 * Map of node → physical CPU model string (e.g. "Intel(R) Xeon(R) CPU E5-1650 v3").
 *
 * Needed because a guest configured `cpu: host` is handed the host's CPUID
 * verbatim. Live-migrating such a guest onto a node with a *different* CPU model
 * pulls features out from under a kernel that is already running on them, and the
 * next instruction needing a missing feature takes a fatal exception. Mirrors
 * {@link getNodeArchMap}: a static hardware fact, cached briefly, and a detection
 * failure yields no entry rather than disqualifying the node.
 */
export async function getNodeCpuModelMap(client?: AxiosInstance): Promise<Map<string, string>> {
  const useCache = !client;
  if (useCache && cpuModelCache.size > 0 && Date.now() - cpuModelCacheAt < ARCH_TTL_MS) {
    return new Map(cpuModelCache);
  }

  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodes = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const map = new Map<string, string>();
  await Promise.all(
    nodes.map(async (node) => {
      try {
        const st = await c.get<{ data: { cpuinfo?: { model?: string } } }>(`/nodes/${node}/status`);
        const model = st.data.data?.cpuinfo?.model?.trim();
        if (model) map.set(node, model);
      } catch {
        // Undetectable → leave absent, so the guardrail below fails open.
      }
    }),
  );

  if (useCache) {
    cpuModelCache.clear();
    for (const [k, v] of map) cpuModelCache.set(k, v);
    cpuModelCacheAt = Date.now();
  }
  return map;
}

/**
 * Storage ids a guest config depends on that are NOT disks — today that means the
 * cloud-init `cicustom` snippets (`vendor=`, `user=`, `network=`, `meta=`), each
 * written as `storage:snippets/file.yaml`.
 *
 * Proxmox's own migrate preflight does not consider these. A running guest never
 * re-reads them, so a live migration onto a node without that storage *succeeds* —
 * and the guest then fails to start there, forever, with
 * `storage 'X' is not available on node 'Y'`. That turns a routine migration into
 * a guest that cannot be powered back on.
 */
export function cicustomStorages(cfg: Record<string, unknown>): string[] {
  const raw = cfg['cicustom'];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const value = part.includes('=') ? part.slice(part.indexOf('=') + 1) : part;
    const storage = value.trim().split(':')[0];
    if (storage) out.add(storage);
  }
  return [...out];
}

/** Nodes each storage id is usable on. Absent from the map → unknown, so fail open. */
async function storageNodeMap(client: AxiosInstance): Promise<Map<string, Set<string>>> {
  const res = await client.get<{ data: ClusterResource[] }>('/cluster/resources?type=storage');
  const map = new Map<string, Set<string>>();
  for (const s of res.data.data) {
    if (!s.storage || !s.node) continue;
    if (s.status && s.status !== 'available') continue;
    if (!map.has(s.storage)) map.set(s.storage, new Set());
    map.get(s.storage)!.add(s.node);
  }
  return map;
}

/**
 * Nodes a running VM may be live-migrated to, per Proxmox's own migrate preflight
 * (`GET .../migrate` → `allowed_nodes`). An empty array means nowhere — e.g. the
 * guest's disks live on a node-local storage no other node has (a local ZFS pool
 * like `tank`), which Proxmox refuses to migrate. Returns `null` when the preflight
 * can't be read, so callers fail *open* (treat the VM as movable) rather than
 * wrongly pinning it.
 */
export async function migratableTargets(
  node: string,
  vmid: number,
  client?: AxiosInstance,
): Promise<string[] | null> {
  const pre = await migratePreflight(node, vmid, client);
  return pre ? pre.allowed : null;
}

/** Why Proxmox refused a particular node, in its own words. */
export interface MigrateBlocker {
  node: string;
  reason: string;
}

export interface MigratePreflight {
  allowed: string[];
  /**
   * Proxmox's per-node refusals. Reading these is the difference between telling
   * an admin "no eligible nodes" and telling them "pve-1: local storage 'local-lvm'
   * not available on node" — which is the actual, fixable problem.
   */
  blocked: MigrateBlocker[];
  /** Volumes on node-local storage; these are what usually pin a guest. */
  localDisks: Array<{ volid: string; size?: number }>;
}

/**
 * Proxmox's own migration preflight, reasons included.
 *
 * `not_allowed_nodes` is a map of node → refusal, where the value may be a plain
 * string, or an object carrying `unavailable_storages` (the common case) and/or a
 * list of blocking local resources. Normalise all of that into one sentence per
 * node so callers can just print it.
 */
export async function migratePreflight(
  node: string,
  vmid: number,
  client?: AxiosInstance,
): Promise<MigratePreflight | null> {
  const c = client ?? (await getClient());
  try {
    const r = await c.get<{
      data: {
        allowed_nodes?: string[];
        not_allowed_nodes?: Record<string, unknown>;
        local_disks?: Array<{ volid?: string; size?: number }>;
      };
    }>(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/migrate`);
    const d = r.data.data ?? {};

    let allowed = d.allowed_nodes ?? [];

    // Proxmox returns BOTH an allow list and a map that mentions every OTHER node,
    // filling in a cause only where there is one — so `{'pve-3': {}}` arriving
    // alongside `allowed_nodes: ['pve-3']` is not a refusal, just a node being
    // listed. Pushing those anyway reported every possible destination as forbidden
    // while the very same nodes were being offered as targets.
    const allowedNodes = new Set(allowed);
    const blocked: MigrateBlocker[] = [];
    for (const [name, raw] of Object.entries(d.not_allowed_nodes ?? {})) {
      const reason = describeMigrateRefusal(raw);
      if (reason === MIGRATE_REFUSAL_UNSPECIFIED && allowedNodes.has(name)) continue;
      blocked.push({ node: name, reason });
    }

    // ── ProxMate's own guardrails, on top of Proxmox's ────────────────────────
    // Proxmox permits both of the migrations below. Both break the guest.
    // Every check fails OPEN: anything we cannot read leaves the node allowed,
    // because wrongly pinning a guest is worse than a warning we didn't give.
    try {
      const cfg = (await c.get<{ data: Record<string, unknown> }>(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/config`))
        .data.data;

      // 1. cpu: host cannot survive a LIVE migration across differing CPU models.
      //    Only applies while the guest is running — a stopped guest boots fresh
      //    on the target and is perfectly happy there.
      const cpu = typeof cfg['cpu'] === 'string' ? (cfg['cpu'] as string) : '';
      if (/^host\b/.test(cpu)) {
        let running = false;
        try {
          const st = await c.get<{ data: { status?: string } }>(
            `/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/status/current`,
          );
          running = st.data.data?.status === 'running';
        } catch {
          running = false;
        }
        if (running) {
          const cpuMap = await getNodeCpuModelMap(c);
          const sourceCpu = cpuMap.get(node);
          if (sourceCpu) {
            allowed = allowed.filter((target) => {
              const targetCpu = cpuMap.get(target);
              if (!targetCpu || targetCpu === sourceCpu) return true;
              blocked.push({
                node: target,
                reason:
                  `different CPU model (${targetCpu} vs ${sourceCpu}) and this guest uses ` +
                  `cpu=host — a live migration would crash it. Stop the guest first, ` +
                  `then it can move here safely.`,
              });
              return false;
            });
          }
        }
      }

      // 2. cicustom snippets. Proxmox ignores these when deciding migratability,
      //    so the guest migrates fine and then cannot be started on the target.
      const snippetStores = cicustomStorages(cfg);
      if (snippetStores.length > 0) {
        const storeNodes = await storageNodeMap(c);
        allowed = allowed.filter((target) => {
          const missing = snippetStores.filter((s) => {
            const nodes = storeNodes.get(s);
            return nodes ? !nodes.has(target) : false; // unknown storage → fail open
          });
          if (missing.length === 0) return true;
          blocked.push({
            node: target,
            reason:
              `cloud-init snippet storage not available there: ${missing.join(', ')} — ` +
              `it would migrate, but then fail to start on that node.`,
          });
          return false;
        });
      }
    } catch {
      // Config unreadable → keep Proxmox's answer untouched.
    }

    return {
      allowed,
      blocked,
      localDisks: (d.local_disks ?? [])
        .filter((v): v is { volid: string; size?: number } => typeof v.volid === 'string')
        .map((v) => ({ volid: v.volid, ...(v.size !== undefined ? { size: v.size } : {}) })),
    };
  } catch {
    return null;
  }
}

/**
 * Reason text used when Proxmox refuses a node without naming a cause. It doubles
 * as the "no cause given" marker for {@link migratePreflight}, which must not treat
 * such an entry as a refusal while the node sits in `allowed_nodes`.
 */
export const MIGRATE_REFUSAL_UNSPECIFIED = 'not permitted by Proxmox';

/** Turn one `not_allowed_nodes` entry into a human sentence. */
export function describeMigrateRefusal(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const parts: string[] = [];
    const storages = o['unavailable_storages'];
    if (Array.isArray(storages) && storages.length > 0) {
      parts.push(`storage not available there: ${storages.join(', ')}`);
    }
    for (const key of ['local_resources', 'unavailable_resources', 'blocking_resources']) {
      const v = o[key];
      if (Array.isArray(v) && v.length > 0) parts.push(`local resources: ${v.join(', ')}`);
    }
    if (parts.length > 0) return parts.join('; ');
  }
  return MIGRATE_REFUSAL_UNSPECIFIED;
}

/**
 * Migrate a VM to another node; `online` for a live migration of a running
 * guest. `opts.targetstorage` (offline migration) relocates every local disk
 * onto that storage on the target node — required when the source disks live on
 * storage the target doesn't have (e.g. a node-local ZFS pool). Returns the
 * task UPID.
 */
export async function migrateVm(
  node: string,
  vmid: number,
  target: string,
  online: boolean,
  client?: AxiosInstance,
  opts: { targetstorage?: string } = {},
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({ target });
  if (online) {
    params.set('online', '1');
    // Allow live migration even when the guest sits on node-local storage
    // (local-lvm, local ZFS, …): Proxmox copies the disk during the move instead
    // of refusing. A no-op for VMs already on shared storage (Ceph/NFS), where
    // only RAM transfers. Same-named storage on the target is assumed.
    params.set('with-local-disks', '1');
  }
  // Storage relocation. Live migration mirrors disks over NBD, which works
  // across storage TYPES (zfs → nfs, lvm → dir, …); offline migration instead
  // needs a common export/import format between the two storage types, so
  // offline callers should prefer a same-type target storage.
  if (opts.targetstorage) params.set('targetstorage', opts.targetstorage);
  const res = await c.post<{ data: string }>(`/nodes/${node}/qemu/${vmid}/migrate`, params);
  return res.data.data;
}

// ─── Migration progress (for an admin-facing loading bar) ────

export interface MigrationProgress {
  /** 0-100, aggregated across every disk the migration is transferring. */
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  /** Longest elapsed time reported across the migration's disk transfers. */
  elapsedSeconds: number;
  /** Estimated remaining seconds, or null until there's enough data to project. */
  etaSeconds: number | null;
}

const LOG_SIZE_UNITS: Record<string, number> = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

/** Parse a Proxmox log size like "512.0 GiB" / "309.0 MiB" into bytes. */
function parseLogSize(value: string, unit: string): number {
  return Number(value) * (LOG_SIZE_UNITS[unit.toLowerCase()] ?? 1);
}

/** Parse a Proxmox log elapsed-time like "1h 2m 3s" / "3m 4s" / "12s" into seconds. */
function parseLogElapsed(text: string): number {
  const m = /(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/.exec(text.trim());
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

// A leading "YYYY-MM-DD HH:MM:SS " timestamp precedes some (not all) log lines.
const LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+/;

// Matches Proxmox's per-disk migration progress lines, one per drive, e.g.:
//   "drive-scsi0: transferred 1.0 GiB of 8.0 GiB (12.88%) in 12s"
//   "mirror-scsi0: transferred 309.0 MiB of 512.0 GiB (0.06%) in 8s"
const PROGRESS_LINE_RE =
  /^(drive-\S+|mirror-\S+):\s*transferred\s+([\d.]+)\s*(\w+)\s+of\s+([\d.]+)\s*(\w+)\s+\(([\d.]+)%\)\s+in\s+(.+)$/;

/**
 * Parse a migration task's log tail into an aggregate transfer progress across
 * every disk it's copying in parallel (a multi-disk VM logs one line per
 * drive; later lines for the same drive supersede earlier ones). Returns null
 * when the log has no progress lines yet — a task just starting, or a
 * migration path (e.g. an offline storage move) that doesn't report per-disk
 * transfer percentages the same way.
 */
export function parseMigrationProgress(logLines: string[]): MigrationProgress | null {
  const perDrive = new Map<string, { transferred: number; total: number; elapsed: number }>();
  for (const raw of logLines) {
    const m = PROGRESS_LINE_RE.exec(raw.replace(LOG_TIMESTAMP_RE, '').trim());
    if (!m) continue;
    const [, drive, tVal, tUnit, totVal, totUnit, , elapsed] = m;
    perDrive.set(drive!, {
      transferred: parseLogSize(tVal!, tUnit!),
      total: parseLogSize(totVal!, totUnit!),
      elapsed: parseLogElapsed(elapsed!),
    });
  }
  if (perDrive.size === 0) return null;

  let transferredBytes = 0;
  let totalBytes = 0;
  let elapsedSeconds = 0;
  for (const d of perDrive.values()) {
    transferredBytes += d.transferred;
    totalBytes += d.total;
    elapsedSeconds = Math.max(elapsedSeconds, d.elapsed);
  }
  const percent = totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 0;
  // Projected from elapsed/percent so far — needs a little progress before it's
  // meaningful (avoids a wild estimate off the very first sampled line).
  const etaSeconds =
    percent > 0.5 && elapsedSeconds > 0 ? Math.round((elapsedSeconds / percent) * (100 - percent)) : null;
  return {
    percent: Math.round(percent * 10) / 10,
    transferredBytes,
    totalBytes,
    elapsedSeconds,
    etaSeconds,
  };
}

/**
 * The currently-running migration task for a guest, if any. `/cluster/tasks`
 * lists tasks cluster-wide with no `endtime` while still running — generic
 * across nodes, no topology assumptions.
 */
async function getActiveMigrationTask(
  vmid: number,
  client: AxiosInstance,
): Promise<{ node: string; upid: string } | null> {
  const res = await client.get<{
    data: Array<{ id?: string; type?: string; node?: string; upid?: string; endtime?: number }>;
  }>('/cluster/tasks');
  const task = (res.data.data ?? []).find(
    (t) => t.type === 'qmigrate' && t.id === String(vmid) && !t.endtime && t.node && t.upid,
  );
  return task ? { node: task.node!, upid: task.upid! } : null;
}

/**
 * Live progress of a guest's in-flight migration, for an admin-facing progress
 * bar. Returns null when there's no migration currently running for this VM
 * (not started yet, already finished, or between other apply steps). When a
 * migration IS running but hasn't logged a transfer percentage yet, returns a
 * zeroed placeholder rather than null, so the caller can still show "started,
 * still measuring" instead of nothing.
 */
export async function getMigrationProgress(vmid: number, client?: AxiosInstance): Promise<MigrationProgress | null> {
  const c = client ?? (await getClient());
  const active = await getActiveMigrationTask(vmid, c);
  if (!active) return null;
  // Proxmox's task-log endpoint pages from the START (`start`/`limit` are an
  // offset/count from line 1, not "last N lines" — a negative `start` errors,
  // and there's no total-count field to page backward from), so a small
  // `limit` here would keep re-reading the OLDEST lines and never see fresh
  // progress once a migration outlives it. `limit: 0` is Proxmox's documented
  // "no limit" — the response is one line of text per second of migration, so
  // even an hours-long transfer stays a trivial payload for an occasional poll.
  const res = await c.get<{ data: Array<{ t: string }> }>(
    `/nodes/${active.node}/tasks/${encodeURIComponent(active.upid)}/log`,
    { params: { limit: 0 } },
  );
  const lines = (res.data.data ?? []).map((l) => l.t);
  return (
    parseMigrationProgress(lines) ?? {
      percent: 0,
      transferredBytes: 0,
      totalBytes: 0,
      elapsedSeconds: 0,
      etaSeconds: null,
    }
  );
}

/** A storage on a specific node that can hold VM disk images. */
export interface NodeImagesStorage {
  storage: string;
  type: string;
  shared: boolean;
  availBytes: number | null; // free space, when the node reports it
}

/**
 * Storages on `node` that are enabled, active, and can hold disk images —
 * the candidates for relocating a VM's disks during an offline migration.
 */
export async function getNodeImagesStorages(
  node: string,
  client?: AxiosInstance,
): Promise<NodeImagesStorage[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{
    data: Array<{ storage: string; type: string; content?: string; shared?: number; active?: number; enabled?: number; avail?: number }>;
  }>(`/nodes/${node}/storage`, { params: { enabled: 1, content: 'images' } });
  return (res.data.data ?? [])
    .filter((s) => s.active !== 0)
    .map((s) => ({
      storage: s.storage,
      type: s.type,
      shared: s.shared === 1,
      availBytes: typeof s.avail === 'number' ? s.avail : null,
    }));
}

// Config keys whose values reference a disk volume (storage:volid,…). cdroms and
// detached "none" drives are filtered by value, not key.
const VOLUME_KEY_RE = /^(scsi|virtio|sata|ide|efidisk|tpmstate)\d+$/;

/**
 * The distinct storage names a VM's volumes live on (from its config). Includes
 * the EFI/TPM state disks and generated cloud-init drives — those migrate as
 * volumes even though cloud-init presents as a cdrom. Only ISO cdroms and empty
 * drives are skipped (Proxmox doesn't storage-migrate ISO content).
 */
export function getVolumeStorages(config: Record<string, string>): string[] {
  const storages = new Set<string>();
  for (const [k, v] of Object.entries(config)) {
    if (!VOLUME_KEY_RE.test(k)) continue;
    const raw = String(v);
    if (raw === 'none' || raw.includes(':iso/')) continue;
    const m = /^([A-Za-z0-9_.-]+):/.exec(raw);
    if (m) storages.add(m[1]!);
  }
  return [...storages];
}

/** A generated cloud-init drive in a VM config (its content is derived from
 *  config keys — ciuser/sshkeys/ipconfig/cicustom — so it can be dropped and
 *  regenerated on another storage; Proxmox can't storage-migrate it across
 *  storage types, even live). */
export interface CloudInitDrive {
  slot: string; // e.g. "ide2"
  storage: string;
}

/** Find generated cloud-init drives (volid contains "cloudinit"). */
export function getCloudInitDrives(config: Record<string, string>): CloudInitDrive[] {
  const out: CloudInitDrive[] = [];
  for (const [k, v] of Object.entries(config)) {
    if (!/^(ide|scsi|sata)\d+$/.test(k)) continue;
    const m = /^([A-Za-z0-9_.-]+):[^,]*cloudinit/.exec(String(v));
    if (m) out.push({ slot: k, storage: m[1]! });
  }
  return out;
}

/** Delete config keys (e.g. drop a cloud-init drive before a cross-type move). */
export async function deleteVmConfigKeys(
  node: string,
  vmid: number,
  keys: string[],
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/config`, new URLSearchParams({ delete: keys.join(',') }));
}

/** (Re)create a generated cloud-init drive at `slot` on `storage`. */
export async function addCloudInitDrive(
  node: string,
  vmid: number,
  slot: string,
  storage: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(`/nodes/${node}/qemu/${vmid}/config`, new URLSearchParams({ [slot]: `${storage}:cloudinit` }));
}

/**
 * Boot-readiness check for PCI/GPU passthrough. Passthrough (GPUs especially)
 * generally wants machine=q35 + bios=ovmf + an EFI disk. We only WARN — never
 * rewrite an existing guest's firmware/machine type: switching an installed
 * guest from SeaBIOS to OVMF typically makes it unbootable, which is strictly
 * worse than a GPU that needs manual host-side attention.
 */
export function passthroughBootReadiness(config: Record<string, string>): {
  q35: boolean;
  ovmf: boolean;
  efidisk: boolean;
  warnings: string[];
} {
  const q35 = /q35/i.test(config['machine'] ?? '');
  const ovmf = /^ovmf$/i.test((config['bios'] ?? '').trim());
  const efidisk = 'efidisk0' in config;
  const warnings: string[] = [];
  if (!q35) {
    warnings.push(
      'Machine type is not q35 — the device will be attached as legacy PCI (no pcie=1). GPUs usually need q35.',
    );
  }
  if (!ovmf) warnings.push('BIOS is not OVMF (UEFI) — GPU passthrough usually needs OVMF. Changing firmware on an installed guest can break its boot, so ProxMate will not change it automatically.');
  if (ovmf && !efidisk) warnings.push('OVMF is set but the VM has no EFI disk (efidisk0) — add one in Proxmox or boot settings will not persist.');
  return { q35, ovmf, efidisk, warnings };
}

/** Read a guest's config as a string map. Works for both QEMU and LXC. */
export async function getVmConfig(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<Record<string, string>> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Record<string, unknown> }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}/config`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.data.data)) out[k] = String(v);
  return out;
}

/** Find the primary (bootable, non-cdrom) disk key in a VM config, e.g. "scsi0". */
export function findPrimaryDisk(config: Record<string, string>): string | undefined {
  return Object.keys(config)
    .filter((k) => /^(scsi|virtio|sata|ide)\d+$/.test(k))
    .find((k) => !config[k]!.includes('media=cdrom'));
}

/**
 * The storage pool holding a guest's primary disk (`tank`, for
 * `scsi0: tank:vm-104-disk-0,size=5G`), or null when it has no disk or the volume
 * isn't storage-backed. Used to tell whether a template already lives on the
 * admin's configured pool — see `planTemplateClone` in vm.service.
 */
export function diskStorageOf(config: Record<string, string>): string | null {
  const key = findPrimaryDisk(config);
  if (!key) return null;
  const m = /^([^:,\s]+):/.exec(config[key]!);
  return m ? m[1]! : null;
}

/**
 * Every storage a guest's drives live on (`tank` and `ceph-vm` for
 * `scsi0: tank:…` + `ide2: ceph-vm:vm-104-cloudinit,media=cdrom`), deduplicated.
 * Drives with no volume (`none`, a bare `cdrom`) are skipped.
 */
export function volumeStoragesOf(config: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const [key, value] of Object.entries(config)) {
    if (!VOLUME_KEY_RE.test(key)) continue;
    const m = /^([^:,\s]+):/.exec(value);
    if (m) out.add(m[1]!);
  }
  return [...out];
}

/**
 * Whether `storage` is enabled, active and image-capable on `node`.
 *
 * Checked before redirecting a clone onto the admin's default pool: a clone runs on
 * the node that already holds the source, so naming a pool that node cannot see
 * turns a working deploy into a hard failure. A probe that tells us nothing (empty
 * list, no permission, transport error) returns true — letting Proxmox be the judge
 * beats having a failed probe silently re-ignore the admin's setting.
 */
export async function storageAvailableOn(
  node: string,
  storage: string,
  client?: AxiosInstance,
): Promise<boolean> {
  try {
    const list = await getNodeImagesStorages(node, client);
    if (list.length === 0) return true;
    return list.some((s) => s.storage === storage);
  } catch {
    return true;
  }
}

/**
 * The nodes a storage is actually available on, or null when that can't be told —
 * callers then fail open rather than refusing to place a guest.
 *
 * Read from `/cluster/resources`, not `/storage/<id>`: the storage *configuration*
 * endpoint needs `Datastore.Allocate` (a least-privilege token without it gets
 * `Permission check failed (/storage/<id>, Datastore.Allocate)`), while the resource
 * list needs only `Datastore.Audit`, which ProxMate already treats as mandatory. It
 * also reports real per-node availability rather than just the configured `nodes`
 * restriction.
 */
export async function storageNodes(storage: string, client?: AxiosInstance): Promise<string[] | null> {
  const c = client ?? (await getClient());
  try {
    const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources', { params: { type: 'storage' } });
    const nodes = [
      ...new Set(
        res.data.data
          .filter((s) => s.storage === storage && s.node && (!s.status || s.status === 'available'))
          .map((s) => s.node!),
      ),
    ];
    return nodes.length > 0 ? nodes : null;
  } catch {
    return null;
  }
}

/**
 * The nodes a storage is available on (from `/cluster/resources`, which needs only
 * Datastore.Audit), and whether it is shared storage every node sees the same.
 */
export async function storagePlacement(
  storage: string,
  client?: AxiosInstance,
): Promise<{ nodes: string[]; shared: boolean }> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources', { params: { type: 'storage' } });
  const entries = (res.data.data ?? []).filter(
    (s) => s.storage === storage && s.node && (!s.status || s.status === 'available'),
  );
  return { nodes: [...new Set(entries.map((s) => s.node!))], shared: entries.some((s) => s.shared === 1) };
}

/**
 * Whether a VM config exposes a serial port (e.g. `serial0`), which is required
 * for the xterm.js text console (Proxmox `termproxy`). ProxMate's cloud-init VMs
 * are built with `serial0: 'socket'`; ISO VMs typically have none.
 */
export function hasSerialConsole(config: Record<string, string>): boolean {
  return Object.keys(config).some((k) => /^serial\d+$/.test(k));
}

/** Primary disk size in whole GB (rounded up), from a VM config. 0 if not found. */
export function primaryDiskSizeGb(config: Record<string, string>): number {
  const key = findPrimaryDisk(config);
  if (!key) return 0;
  const m = /\bsize=(\d+(?:\.\d+)?)([KMGT])?/i.exec(config[key]!);
  if (!m) return 0;
  const n = parseFloat(m[1]!);
  const unit = (m[2] ?? 'G').toUpperCase();
  const gb = unit === 'T' ? n * 1024 : unit === 'G' ? n : unit === 'M' ? n / 1024 : n / 1024 / 1024;
  return Math.max(1, Math.ceil(gb));
}

// ─── PCI / GPU passthrough ────────────────────────────────────
//
// ProxMate never picks raw PCI addresses. An admin defines named **resource
// mappings** in Proxmox (Datacenter → Resource Mappings → PCI), each pinning a
// device to specific nodes; ProxMate only lists those and attaches one to a VM
// as `hostpciN: mapping=<name>`. Host VFIO/IOMMU setup + defining the mapping
// stays the admin's job (not doable over the API). Attaching requires the VM
// stopped, and such a VM can't be live-migrated.

export interface PciMapping {
  id: string; // the mapping name (what we attach)
  description?: string;
  nodes: string[]; // nodes this mapping has a device path for
}

/** Extract node names from a mapping's `map` (entries are node-scoped strings or objects). */
function pciMappingNodes(map: unknown): string[] {
  if (!Array.isArray(map)) return [];
  const nodes = new Set<string>();
  for (const e of map) {
    if (typeof e === 'string') {
      const m = /(?:^|,)node=([^,]+)/.exec(e);
      if (m) nodes.add(m[1]!);
    } else if (e && typeof e === 'object' && typeof (e as { node?: unknown }).node === 'string') {
      nodes.add((e as { node: string }).node);
    }
  }
  return [...nodes];
}

/** Admin-defined PCI resource mappings on the cluster (`/cluster/mapping/pci`). */
export async function listPciMappings(client?: AxiosInstance): Promise<PciMapping[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ id: string; description?: string; map?: unknown }> }>(
    '/cluster/mapping/pci',
  );
  return (res.data.data ?? []).map((m) => ({
    id: m.id,
    description: m.description,
    nodes: pciMappingNodes(m.map),
  }));
}

/**
 * Attach a PCI resource mapping to a VM at `hostpci{index}`. `pcie=1` selects a
 * PCIe slot — valid only on machine=q35 (Proxmox refuses to START a non-q35
 * guest with pcie=1), so callers pass `opts.pcie=false` for i440fx guests and
 * the device lands in a legacy PCI slot instead. The VM must be stopped. The
 * admin remains responsible for host VFIO/IOMMU setup.
 */
export async function attachPci(
  node: string,
  vmid: number,
  index: number,
  mapping: string,
  client?: AxiosInstance,
  opts: { pcie?: boolean } = {},
): Promise<void> {
  const c = client ?? (await getClient());
  const value = opts.pcie === false ? `mapping=${mapping}` : `mapping=${mapping},pcie=1`;
  await c.put(
    `/nodes/${node}/qemu/${vmid}/config`,
    new URLSearchParams({ [`hostpci${index}`]: value }),
  );
}

/** Remove a PCI passthrough device (`hostpci{index}`) from a VM. */
export async function detachPci(
  node: string,
  vmid: number,
  index: number,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(`/nodes/${node}/qemu/${vmid}/config`, new URLSearchParams({ delete: `hostpci${index}` }));
}

export interface PassthroughDevice {
  index: number; // N in hostpciN
  slot: string; // e.g. "hostpci0"
  mapping?: string; // the resource-mapping name, when attached via a mapping
  raw: string; // the full config value
}

/** Parse a VM config's attached PCI devices (its `hostpciN` keys). */
export function getPassthroughDevices(config: Record<string, string>): PassthroughDevice[] {
  const out: PassthroughDevice[] = [];
  for (const [k, v] of Object.entries(config)) {
    const m = /^hostpci(\d+)$/.exec(k);
    if (!m) continue;
    const raw = String(v);
    const mapping = /(?:^|,)mapping=([^,]+)/.exec(raw)?.[1];
    out.push({ index: Number(m[1]), slot: k, mapping, raw });
  }
  return out.sort((a, b) => a.index - b.index);
}

// ─── PCI passthrough host-readiness (pre-flight) ──────────────
//
// Before an approval STOPS/MIGRATES/ATTACHES a device, verify what the API can
// actually see about the target node: the device is present, its identity still
// matches the mapping, and its IOMMU group is active (group -1 ⇒ IOMMU disabled
// ⇒ passthrough is guaranteed to fail). The one thing the Proxmox API does NOT
// expose is a device's current kernel driver, so vfio-pci binding — the classic
// "the VM's start hangs and takes the node offline" cause (see the pve-4 GTX1650
// incident) — can only be WARNED on, never confirmed. Consistent with
// passthroughBootReadiness: hard-block only the certain failures; surface the
// rest so the admin gives informed consent BEFORE a long migration.

export interface PciMappingEntry {
  node: string;
  path: string; // e.g. "0000:01:00" (Proxmox stores the function-less slot)
  id?: string; // vendor:device, e.g. "10de:1f82"
  iommugroup?: number; // recorded when the mapping was created
  subsystemId?: string;
}

/** Parse one `/cluster/mapping/pci` map entry (a "k=v,k=v" string or an object). */
export function parsePciMappingEntry(raw: unknown): PciMappingEntry | null {
  const kv = new Map<string, string>();
  if (typeof raw === 'string') {
    for (const part of raw.split(',')) {
      const i = part.indexOf('=');
      if (i > 0) kv.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) kv.set(k, String(v));
  } else {
    return null;
  }
  const node = kv.get('node');
  const path = kv.get('path');
  if (!node || !path) return null;
  const grp = kv.get('iommugroup');
  return {
    node,
    path,
    id: kv.get('id') || undefined,
    iommugroup: grp !== undefined && grp !== '' ? Number(grp) : undefined,
    subsystemId: kv.get('subsystem-id') || undefined,
  };
}

/** All per-node entries (path/id/iommugroup) for a named PCI resource mapping. */
export async function getPciMappingEntries(mappingId: string, client?: AxiosInstance): Promise<PciMappingEntry[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ id: string; map?: unknown }> }>('/cluster/mapping/pci');
  const m = (res.data.data ?? []).find((x) => x.id === mappingId);
  if (!m || !Array.isArray(m.map)) return [];
  return m.map.map(parsePciMappingEntry).filter((e): e is PciMappingEntry => e !== null);
}

export interface NodePciDevice {
  id: string; // "0000:01:00.0"
  class?: string; // "0x030000"
  className?: string;
  vendor?: string; // "0x10de"
  device?: string; // "0x1f82"
  vendorName?: string;
  deviceName?: string;
  iommugroup: number | null; // null when the field is absent; -1 ⇒ no IOMMU group
}

/** Live PCI devices on a node (`/nodes/{node}/hardware/pci`). */
export async function getNodePciDevices(node: string, client?: AxiosInstance): Promise<NodePciDevice[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<Record<string, unknown>> }>(`/nodes/${node}/hardware/pci`);
  return (res.data.data ?? []).map((d) => ({
    id: String(d['id']),
    class: d['class'] != null ? String(d['class']) : undefined,
    className: d['class_name'] != null ? String(d['class_name']) : undefined,
    vendor: d['vendor'] != null ? String(d['vendor']) : undefined,
    device: d['device'] != null ? String(d['device']) : undefined,
    vendorName: d['vendor_name'] != null ? String(d['vendor_name']) : undefined,
    deviceName: d['device_name'] != null ? String(d['device_name']) : undefined,
    iommugroup: d['iommugroup'] != null ? Number(d['iommugroup']) : null,
  }));
}

export interface PassthroughReadiness {
  device: {
    path: string;
    expectedId?: string;
    liveId?: string;
    iommugroup: number | null;
    className?: string;
    deviceName?: string;
  } | null;
  isGpu: boolean;
  /** No certain failure — the destructive apply may proceed. */
  ok: boolean;
  /** Certain failures — the apply MUST be refused before any stop/migrate. */
  blockers: string[];
  /** Advisory / API-unverifiable (vfio-pci binding, q35/OVMF, IOMMU-group sharing). */
  warnings: string[];
  /**
   * False for the observed node-crash combo (a GPU attached to a guest that
   * isn't BOTH q35 and OVMF): attach the device but do NOT auto-start — a GPU
   * without OVMF frequently hangs the host. Live-confirmed twice on pve-4: an
   * NVIDIA GTX 1650 wedged the node under i440fx/SeaBIOS AND under q35/SeaBIOS;
   * OVMF (UEFI) is the missing piece. The admin starts it manually once the VM
   * is q35 + OVMF and the device is confirmed bound to vfio-pci.
   */
  safeToAutoStart: boolean;
}

const isGpuClass = (cls?: string) => /^0x03/.test(cls ?? '');
const normId = (s?: string) => (s ?? '').replace(/^0x/i, '').toLowerCase();

/**
 * Pure host-readiness evaluation (unit-tested). Given the mapping's entry for the
 * target node, the node's live PCI devices, and the VM's boot readiness, decide
 * what would CERTAINLY fail (blockers) versus what the admin must confirm
 * (warnings). Deliberately side-effect-free so the security-critical decision is
 * easy to test — the async wrapper below just feeds it live data.
 */
export function evaluatePassthroughReadiness(
  targetNode: string,
  entry: PciMappingEntry | undefined,
  devices: NodePciDevice[],
  boot: { q35: boolean; ovmf: boolean; efidisk: boolean; warnings: string[] },
): PassthroughReadiness {
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (!entry) {
    return {
      device: null,
      isGpu: false,
      ok: false,
      blockers: [`The PCI mapping has no device entry for node ${targetNode}.`],
      warnings: [],
      safeToAutoStart: false,
    };
  }

  const own = (d: NodePciDevice) => d.id === entry.path || d.id.startsWith(`${entry.path}.`);
  const matched = devices.filter(own);
  const primary =
    matched.find((d) => entry.id && `${normId(d.vendor)}:${normId(d.device)}` === normId(entry.id)) ?? matched[0];

  if (!primary) {
    blockers.push(
      `PCI device ${entry.path} is not present on ${targetNode} (removed, disabled, or re-enumerated) — passthrough would fail to start.`,
    );
    return {
      device: { path: entry.path, expectedId: entry.id, iommugroup: null },
      isGpu: false,
      ok: false,
      blockers,
      warnings,
      safeToAutoStart: false,
    };
  }

  const liveId = `${normId(primary.vendor)}:${normId(primary.device)}`;
  if (entry.id && liveId !== normId(entry.id)) {
    blockers.push(
      `The device at ${entry.path} on ${targetNode} is now ${liveId} but the mapping expects ${normId(entry.id)}. Re-verify the resource mapping in Proxmox.`,
    );
  }

  const group = primary.iommugroup;
  if (group == null || group < 0) {
    blockers.push(
      `IOMMU is not active for ${entry.path} on ${targetNode} (no IOMMU group). Enable IOMMU on the node (intel_iommu=on / amd_iommu=on), reboot, then retry.`,
    );
  } else {
    if (entry.iommugroup != null && entry.iommugroup !== group) {
      warnings.push(
        `IOMMU group for ${entry.path} changed since the mapping was created (was ${entry.iommugroup}, now ${group}) — verify the host hasn't been reconfigured.`,
      );
    }
    const others = devices.filter((d) => d.iommugroup === group && !own(d));
    if (others.length > 0) {
      warnings.push(
        `IOMMU group ${group} on ${targetNode} also contains ${others
          .map((d) => d.id)
          .join(', ')} — passing this device also removes those from the host. Confirm none are host-critical (or enable ACS override).`,
      );
    }
  }

  // The Proxmox API never exposes a device's current kernel driver, so vfio-pci
  // binding — the usual "start hangs and takes the node down" cause — cannot be
  // confirmed here. Always surface it so the admin verifies before proceeding.
  warnings.push(
    `ProxMate can't confirm over the API that ${entry.path} on ${targetNode} is bound to vfio-pci. ` +
      `If a host driver still holds it, the VM's start can hang the node. On ${targetNode} run ` +
      `"lspci -nnks ${entry.path}" and confirm it shows "Kernel driver in use: vfio-pci".`,
  );

  warnings.push(...boot.warnings);

  const isGpu = isGpuClass(primary.class);
  // A GPU is only safe to auto-start on q35 AND OVMF — live-confirmed twice that
  // this NVIDIA card hangs the host without OVMF (even on q35). Non-GPU devices
  // aren't gated on firmware.
  const safeToAutoStart = blockers.length === 0 && !(isGpu && !(boot.q35 && boot.ovmf));

  return {
    device: {
      path: entry.path,
      expectedId: entry.id,
      liveId,
      iommugroup: group,
      className: primary.className,
      deviceName: primary.deviceName,
    },
    isGpu,
    ok: blockers.length === 0,
    blockers,
    warnings,
    safeToAutoStart,
  };
}

/** Fetch live cluster state and evaluate host readiness for `mappingId` on `targetNode`. */
export async function checkPassthroughHostReadiness(
  targetNode: string,
  mappingId: string,
  vmConfig: Record<string, string>,
  client?: AxiosInstance,
): Promise<PassthroughReadiness> {
  const c = client ?? (await getClient());
  const [entries, devices] = await Promise.all([
    getPciMappingEntries(mappingId, c),
    getNodePciDevices(targetNode, c),
  ]);
  const entry = entries.find((e) => e.node === targetNode);
  return evaluatePassthroughReadiness(targetNode, entry, devices, passthroughBootReadiness(vmConfig));
}

// ─── Backups (vzdump / restore / list / delete) ──────────────

/** Kick off a vzdump backup. Returns the Proxmox task UPID. */
export async function startBackup(
  opts: { node: string; vmid: number; storage: string; mode?: 'snapshot' | 'suspend' | 'stop'; notes?: string },
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    vmid: String(opts.vmid),
    storage: opts.storage,
    mode: opts.mode ?? 'snapshot',
    compress: 'zstd',
    remove: '0', // never let Proxmox's own retention prune — ProxMate manages it
  });
  if (opts.notes) params.set('notes-template', opts.notes);
  const res = await c.post<{ data: string }>(`/nodes/${opts.node}/vzdump`, params);
  return res.data.data;
}

/** A task's log lines (all of them — `limit: 0` is Proxmox's "no limit"). */
export async function getTaskLog(node: string, upid: string, client?: AxiosInstance): Promise<string[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ t: string }> }>(
    `/nodes/${node}/tasks/${encodeURIComponent(upid)}/log`,
    { params: { limit: 0 } },
  );
  return (res.data.data ?? []).map((l) => l.t);
}

/** Stop a running Proxmox task. */
export async function stopTask(node: string, upid: string, client?: AxiosInstance): Promise<void> {
  const c = client ?? (await getClient());
  await c.delete(`/nodes/${node}/tasks/${encodeURIComponent(upid)}`);
}

/**
 * The backup volid a vzdump task wrote, read from its own log ("creating vzdump
 * archive '<path>'", or "creating Proxmox Backup Server archive '<name>'"), or
 * null when the log doesn't name one.
 */
export function backupVolidFromLog(lines: string[], storage: string): string | null {
  for (const line of lines) {
    const m = /creating (?:vzdump|Proxmox Backup Server) archive '([^']+)'/.exec(line);
    if (!m) continue;
    const archive = m[1]!;
    // A directory storage logs a file path; its volid names only the file.
    return `${storage}:backup/${archive.startsWith('/') ? archive.slice(archive.lastIndexOf('/') + 1) : archive}`;
  }
  return null;
}

/**
 * Every volume Proxmox lists for `vmid` on the storages active on `node` (shared
 * ones included) — e.g. disks a deleted guest with the same VMID left behind.
 * Throws when the node's storage list can't be read; a storage whose content
 * can't be listed is skipped (nothing can be restored onto it either).
 */
export async function listGuestVolumes(node: string, vmid: number, client?: AxiosInstance): Promise<Set<string>> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Array<{ storage: string }> }>(`/nodes/${node}/storage`, { params: { enabled: 1 } });
  const out = new Set<string>();
  for (const { storage } of res.data.data ?? []) {
    try {
      const content = await c.get<{ data: Array<{ volid: string }> }>(`/nodes/${node}/storage/${storage}/content`, {
        params: { vmid },
      });
      for (const v of content.data.data ?? []) if (v.volid) out.add(v.volid);
    } catch {
      /* not listable here */
    }
  }
  return out;
}

export interface PveBackup {
  volid: string;
  storage: string;
  node: string;
  size: number;
  ctime: number;
  vmid?: number;
}

/** List all backup volumes on a storage. Searches every node where the storage exists. */
export async function listBackups(
  storage: string,
  client?: AxiosInstance,
): Promise<PveBackup[]> {
  const c = client ?? (await getClient());
  const nodes = await getNodes(c);
  const seen = new Map<string, PveBackup>();
  for (const { node } of nodes) {
    try {
      const res = await c.get<{ data: Array<{ volid: string; size: number; ctime: number; vmid?: number }> }>(
        `/nodes/${node}/storage/${storage}/content?content=backup`,
      );
      for (const b of res.data.data) {
        // Shared storage reports the same volid on every node — dedupe.
        if (!seen.has(b.volid)) {
          seen.set(b.volid, { volid: b.volid, storage, node, size: b.size, ctime: b.ctime, vmid: b.vmid });
        }
      }
    } catch {
      /* storage not on this node */
    }
  }
  return [...seen.values()];
}

/** Delete a backup volume. */
export async function deleteBackup(
  node: string,
  storage: string,
  volid: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  // The volid is "<storage>:backup/<filename>" — the path needs the encoded volid.
  await c.delete(`/nodes/${node}/storage/${storage}/content/${encodeURIComponent(volid)}`);
}

/**
 * Restore a backup into an EXISTING VMID (overwrites the guest in place). The
 * guest must be stopped first. Returns the Proxmox task UPID. QEMU and LXC use
 * different restore shapes: QEMU takes `archive=<volid>` on POST /qemu; LXC takes
 * `ostemplate=<volid>` + `restore=1` on POST /lxc. `pool`, when given, also adds the
 * guest to that pool; an in-place restore keeps the membership it had without it.
 */
export async function restoreBackup(
  opts: { node: string; vmid: number; volid: string; storage?: string; pool?: string },
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<string> {
  const c = client ?? (await getClient());
  if (kind === 'lxc') {
    const params = new URLSearchParams({
      vmid: String(opts.vmid),
      ostemplate: opts.volid,
      restore: '1',
      force: '1', // overwrite the existing container
    });
    if (opts.storage) params.set('storage', opts.storage);
    if (opts.pool) params.set('pool', opts.pool);
    const res = await c.post<{ data: string }>(`/nodes/${opts.node}/lxc`, params);
    return res.data.data;
  }
  const params = new URLSearchParams({
    vmid: String(opts.vmid),
    archive: opts.volid,
    force: '1', // overwrite the existing VM
  });
  if (opts.storage) params.set('storage', opts.storage);
  if (opts.pool) params.set('pool', opts.pool);
  const res = await c.post<{ data: string }>(`/nodes/${opts.node}/qemu`, params);
  return res.data.data;
}

/**
 * Restore a backup as a brand-NEW guest (fresh VMID — no force/overwrite).
 * `unique=1` regenerates the NIC MAC addresses so a guest migrated from another
 * cluster/instance can't collide with (or spoof) the original. `storage` remaps
 * every restored volume onto that pool — essential cross-cluster, where the
 * storage names inside the archive's config may not exist here.
 */
export async function restoreNewGuest(
  opts: { node: string; vmid: number; volid: string; storage?: string; pool?: string },
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({
    vmid: String(opts.vmid),
    unique: '1',
  });
  if (opts.storage) params.set('storage', opts.storage);
  if (opts.pool) params.set('pool', opts.pool);
  if (kind === 'lxc') {
    params.set('ostemplate', opts.volid);
    params.set('restore', '1');
    // Same as createContainer: a tenant's container is always unprivileged,
    // whatever the archive's own config says.
    params.set('unprivileged', '1');
  } else {
    params.set('archive', opts.volid);
  }
  const res = await c.post<{ data: string }>(`/nodes/${opts.node}/${kind}`, params);
  return res.data.data;
}

/**
 * Read the guest config embedded in a vzdump archive (no restore needed).
 * Returns the raw `key: value` config text — used to quota-check an uploaded
 * backup before committing to restore it.
 */
export async function extractBackupConfig(
  node: string,
  volid: string,
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: string }>(
    `/nodes/${node}/vzdump/extractconfig?volume=${encodeURIComponent(volid)}`,
  );
  return res.data.data;
}

/**
 * Online nodes whose `storage` listing actually contains the backup `volid`.
 * Mirrors getIsoNodes: with node-local backup storage a file written via the
 * mounted share only exists on one node — restoring anywhere else would fail
 * asynchronously in Proxmox.
 */
export async function getBackupNodes(
  storage: string,
  volid: string,
  client?: AxiosInstance,
): Promise<string[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const nodeNames = res.data.data
    .filter((i) => i.type === 'node' && i.status === 'online' && i.node)
    .map((i) => i.node!);

  const result: string[] = [];
  for (const node of nodeNames) {
    try {
      const content = await c.get<{ data: Array<{ volid: string }> }>(
        `/nodes/${node}/storage/${storage}/content?content=backup`,
      );
      if (content.data.data?.some((i) => i.volid === volid)) result.push(node);
    } catch {
      // backup storage not present/readable on this node → not a candidate
    }
  }
  return result;
}

// ─── Snapshots (live, in-place point-in-time — distinct from vzdump backups) ──

export interface PveSnapshot {
  name: string;
  description?: string;
  snaptime?: number; // epoch seconds
  vmstate?: number; // 1 if the RAM state was captured too
  parent?: string;
}

/**
 * A VM's snapshots, newest first. Proxmox includes a synthetic `current`
 * pseudo-entry representing the live (un-snapshotted) state — we drop it.
 */
export async function listSnapshots(
  node: string,
  vmid: number,
  client?: AxiosInstance,
): Promise<PveSnapshot[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PveSnapshot[] }>(`/nodes/${node}/qemu/${vmid}/snapshot`);
  return (res.data.data ?? [])
    .filter((s) => s.name !== 'current')
    .sort((a, b) => (b.snaptime ?? 0) - (a.snaptime ?? 0));
}

/**
 * Whether Proxmox can snapshot this VM as it is configured now — false when one
 * of its disks sits on storage without snapshot support (plain LVM, raw files).
 */
export async function canSnapshot(node: string, vmid: number, client?: AxiosInstance): Promise<boolean> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: { hasFeature?: number | boolean } }>(
    `/nodes/${node}/qemu/${vmid}/feature?feature=snapshot`,
  );
  return !!res.data.data?.hasFeature;
}

/** Create a snapshot (optionally capturing RAM state). Returns the task UPID. */
export async function createSnapshot(
  node: string,
  vmid: number,
  snapname: string,
  opts: { description?: string; vmstate?: boolean } = {},
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams({ snapname });
  if (opts.description) params.set('description', opts.description);
  if (opts.vmstate) params.set('vmstate', '1');
  const res = await c.post<{ data: string }>(`/nodes/${node}/qemu/${vmid}/snapshot`, params);
  return res.data.data;
}

/** Delete a snapshot by name. Returns the task UPID. */
export async function deleteSnapshot(
  node: string,
  vmid: number,
  snapname: string,
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.delete<{ data: string }>(
    `/nodes/${node}/qemu/${vmid}/snapshot/${encodeURIComponent(snapname)}`,
  );
  return res.data.data;
}

/** The guest config a snapshot holds (what a rollback to it brings back). */
export async function getSnapshotConfig(
  node: string,
  vmid: number,
  snapname: string,
  client?: AxiosInstance,
): Promise<Record<string, string>> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: Record<string, unknown> }>(
    `/nodes/${node}/qemu/${vmid}/snapshot/${encodeURIComponent(snapname)}/config`,
  );
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.data.data ?? {})) out[k] = String(v);
  return out;
}

/** Roll the VM back to a snapshot (reverts disk + RAM if captured). Task UPID. */
export async function rollbackSnapshot(
  node: string,
  vmid: number,
  snapname: string,
  client?: AxiosInstance,
): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(
    `/nodes/${node}/qemu/${vmid}/snapshot/${encodeURIComponent(snapname)}/rollback`,
  );
  return res.data.data;
}

/** Ensure every NIC on a guest has the per-NIC firewall flag set (for cloned VMs
 *  and restores). Works for both QEMU and LXC (both use `netN` keys). */
export async function ensureNicFirewall(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  for (const k of Object.keys(cfg).filter((key) => /^net\d+$/.test(key))) {
    const val = withoutTrunks(cfg[k]!);
    const updated = /\bfirewall=1\b/.test(val)
      ? val
      : /\bfirewall=0\b/.test(val)
        ? val.replace(/\bfirewall=0\b/, 'firewall=1')
        : `${val},firewall=1`;
    if (updated === cfg[k]) continue;
    await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [k]: updated }));
  }
}

/**
 * A NIC line without `trunks=`. Trunks let a guest's NIC carry several VLANs, i.e.
 * reach segments other than the one tenant isolation puts it on — a tenant guest
 * never gets them, whatever its config (a restored archive or snapshot) says.
 */
export function withoutTrunks(nic: string): string {
  return nic.replace(/,?\btrunks=[^,]*/g, '').replace(/^,/, '');
}

/**
 * Put a guest's NICs on a VLAN, or take them off one.
 *
 * The per-VM firewall works at L3 and above, so it cannot stop a guest poisoning ARP,
 * answering DHCP or spoofing IPv6 routers for anything sharing its broadcast domain —
 * an authorized pentest (2026-07-18) confirmed that live. The only real fix is to stop
 * the domain being shared: give each trust group its own VLAN (or SDN VNet), so the
 * frames never reach a neighbour to begin with. That makes this the load-bearing half
 * of tenant isolation, with the firewall as the layer above it.
 *
 * Why it lives here rather than at create time: a guest deployed from a template is a
 * CLONE, so its `net0` is inherited verbatim from the template and none of the
 * `createVm` / `createLxc` paths that build a netN string ever run for it. This
 * read-modify-write, beside {@link ensureNicFirewall} on the post-clone path, is the
 * single point every guest actually passes through.
 *
 * Idempotent, and safe on a running guest — Proxmox applies a NIC change live where it
 * can and stages it for next boot otherwise. Pass `null` to strip the tag.
 */
export async function setVmVlanTag(
  node: string,
  vmid: number,
  tag: number | null,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  if (tag !== null && (!Number.isInteger(tag) || tag < 1 || tag > 4094)) {
    // 0 and 4095 are reserved; anything outside 1..4094 is not a VLAN id. Refusing
    // beats silently writing a config Proxmox will reject at start time.
    throw new Error(`Invalid VLAN tag ${tag} — must be an integer between 1 and 4094.`);
  }
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  for (const k of Object.keys(cfg).filter((key) => /^net\d+$/.test(key))) {
    // Never leave trunks on a tenant NIC (see withoutTrunks).
    const val = withoutTrunks(cfg[k]!);
    const current = /\btag=(\d+)\b/.exec(val);
    if (tag === null) {
      if (!current && val === cfg[k]) continue;
      await c.put(
        `/nodes/${node}/${kind}/${vmid}/config`,
        new URLSearchParams({ [k]: val.replace(/,?\btag=\d+\b/, '') }),
      );
      continue;
    }
    if (current && Number(current[1]) === tag) {
      if (val !== cfg[k]) await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [k]: val }));
      continue;
    }
    const updated = current ? val.replace(/\btag=\d+\b/, `tag=${tag}`) : `${val},tag=${tag}`;
    await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [k]: updated }));
  }
}

/** The VLAN tag currently on a guest's first NIC, or null when it is untagged. */
export async function getVmVlanTag(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<number | null> {
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  const first = Object.keys(cfg)
    .filter((key) => /^net\d+$/.test(key))
    .sort()[0];
  if (!first) return null;
  const m = /\btag=(\d+)\b/.exec(cfg[first]!);
  return m ? Number(m[1]) : null;
}

/**
 * Put a guest's NICs on a bridge, leaving everything else on the NIC line alone —
 * MAC, model, `firewall=1`, VLAN tag, MTU, rate limit.
 *
 * Here for the same reason as {@link setVmVlanTag}: a guest deployed from a template
 * is a CLONE, so its `net0` — bridge included — is inherited verbatim from the
 * template, and none of the `createVm` / `createLxc` paths that assemble a netN
 * string ever run for it. The admin's "Default network bridge" was therefore
 * accepted, saved, and then silently ignored on every template deploy, duplicate and
 * restore; the only guests that honoured it were the ones built from an ISO.
 *
 * Idempotent: a NIC already on `bridge` is skipped, so re-running writes nothing and
 * never re-plugs a live NIC.
 */
export async function setVmBridge(
  node: string,
  vmid: number,
  bridge: string,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  if (!NETWORK_NAME_RE.test(bridge)) {
    throw new Error(`Invalid bridge name "${bridge}" — expected something like "vmbr0".`);
  }
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  for (const k of Object.keys(cfg).filter((key) => /^net\d+$/.test(key))) {
    const val = cfg[k]!;
    const current = /\bbridge=([^,]+)/.exec(val);
    if (current && current[1] === bridge) continue;
    const updated = current
      ? val.replace(/\bbridge=[^,]+/, `bridge=${bridge}`)
      : `${val},bridge=${bridge}`;
    await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [k]: updated }));
  }
}

/** The bridge on a guest's first NIC, or null when it has no NIC / names no bridge. */
export async function getVmBridge(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<string | null> {
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  const first = Object.keys(cfg)
    .filter((key) => /^net\d+$/.test(key))
    .sort()[0];
  if (!first) return null;
  const m = /\bbridge=([^,]+)/.exec(cfg[first]!);
  return m ? m[1]! : null;
}

/**
 * Apply the admin's "Default network bridge" to a guest that came into existence by
 * cloning or restoring rather than through `createVm`. No-op when no default is set.
 *
 * Kept beside {@link readIsolationOptions} so every post-clone path reads the setting
 * the same way instead of each re-deriving it — that drift is what produced one
 * unsegmented guest in a fleet the last time (see readIsolationOptions' note).
 *
 * This deliberately OVERRIDES whatever the source had, on duplicates and restores as
 * well as template deploys. Network placement is the load-bearing half of tenant
 * isolation ({@link setVmVlanTag}), and a copy that inherits its way onto a different
 * bridge is a guest outside the segment the admin configured. It matches what the
 * VLAN tag already does on these same paths.
 */
export async function applyDefaultBridge(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const bridge = await getConfig('default_bridge');
  if (!bridge) return;
  await setVmBridge(node, vmid, bridge, client, kind);
}

// ─── Firewall / tenant isolation ──────────────────────────────

/** Get the configured gateway IP for a bridge, if any. */
export async function getBridgeGateway(
  bridge: string,
  node: string,
  client?: AxiosInstance,
): Promise<string | undefined> {
  const c = client ?? (await getClient());
  try {
    const res = await c.get<{ data: { gateway?: string } }>(`/nodes/${node}/network/${bridge}`);
    return res.data.data.gateway;
  } catch {
    return undefined;
  }
}

/** Whether the cluster-wide firewall is enabled (required for guest firewalls to take effect). */
export async function isClusterFirewallEnabled(client?: AxiosInstance): Promise<boolean> {
  const c = client ?? (await getClient());
  // Errors propagate: a caller must be able to tell "the firewall is off" apart
  // from "Proxmox could not be asked" (the isolation page shows them differently).
  const res = await c.get<{ data: { enable?: number } }>('/cluster/firewall/options');
  return res.data.data.enable === 1;
}

/** Get a bridge's gateway and CIDR (e.g. for deriving the management subnet). */
export async function getBridgeNetwork(
  bridge: string,
  node: string,
  client?: AxiosInstance,
): Promise<{ gateway?: string; cidr?: string }> {
  const c = client ?? (await getClient());
  try {
    const res = await c.get<{ data: { gateway?: string; cidr?: string } }>(
      `/nodes/${node}/network/${bridge}`,
    );
    return { gateway: res.data.data.gateway, cidr: res.data.data.cidr };
  } catch {
    return {};
  }
}

/** Compute the network address (e.g. 192.168.1.122/24 → 192.168.1.0/24) for an IPv4 CIDR. */
export function ipv4NetworkCidr(cidr: string): string | undefined {
  const [ip, prefixStr] = cidr.split('/');
  if (!ip || !prefixStr) return undefined;
  const prefix = parseInt(prefixStr, 10);
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return undefined;
  const ipNum = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const net = (ipNum & mask) >>> 0;
  return `${net >>> 24 & 255}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}/${prefix}`;
}

/**
 * Enable or disable the cluster-wide firewall. When enabling, first ensure
 * management (web UI + SSH) allow-rules exist for the given source CIDRs so the
 * admin doesn't get locked out. Proxmox auto-permits cluster/corosync traffic.
 */
export async function setClusterFirewall(
  enabled: boolean,
  mgmtCidrs: string[] = [],
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());

  if (enabled) {
    // Fetch existing rules so we don't add duplicate management rules.
    let existing: Array<{ comment?: string }> = [];
    try {
      const res = await c.get<{ data: Array<{ comment?: string }> }>('/cluster/firewall/rules');
      existing = res.data.data;
    } catch {
      /* none yet */
    }
    const hasMgmt = existing.some((r) => r.comment?.includes('ProxMate: management access'));
    if (!hasMgmt) {
      for (const source of mgmtCidrs) {
        for (const dport of ['8006', '22']) {
          await c.post(
            '/cluster/firewall/rules',
            new URLSearchParams({
              type: 'in',
              action: 'ACCEPT',
              source,
              dport,
              proto: 'tcp',
              enable: '1',
              pos: '0',
              comment: 'ProxMate: management access',
            }),
          );
        }
      }
    }
    await c.put('/cluster/firewall/options', new URLSearchParams({ enable: '1' }));
  } else {
    await c.put('/cluster/firewall/options', new URLSearchParams({ enable: '0' }));
  }
}

export interface ClusterStats {
  nodes: number;
  cpu: { total: number; used: number }; // cores
  memory: { total: number; used: number }; // bytes
  storage: { total: number; used: number }; // bytes (the given disk pool)
  vmCount: number;
}

interface ClusterResource {
  type: string;
  status?: string;
  node?: string;
  storage?: string;
  shared?: number;
  maxcpu?: number;
  cpu?: number;
  maxmem?: number;
  mem?: number;
  maxdisk?: number;
  disk?: number;
  uptime?: number;
}

/** An entry from /cluster/status (either the cluster summary or a node). */
interface ClusterStatusEntry {
  type: string; // 'cluster' | 'node'
  name?: string;
  quorate?: number; // cluster entry only: 1 = quorate
  nodes?: number; // cluster entry only: configured node count
  online?: number; // node entry only: 1 = online
}

/** Live cluster-wide capacity + usage, aggregated from /cluster/resources. */
export async function getClusterStats(
  diskPool?: string,
  client?: AxiosInstance,
): Promise<ClusterStats> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: ClusterResource[] }>('/cluster/resources');
  const items = res.data.data;

  const nodes = items.filter((i) => i.type === 'node' && i.status === 'online');
  const cpuTotal = nodes.reduce((s, n) => s + (n.maxcpu ?? 0), 0);
  const cpuUsed = nodes.reduce((s, n) => s + (n.cpu ?? 0) * (n.maxcpu ?? 0), 0);
  const memTotal = nodes.reduce((s, n) => s + (n.maxmem ?? 0), 0);
  const memUsed = nodes.reduce((s, n) => s + (n.mem ?? 0), 0);
  const vmCount = items.filter((i) => i.type === 'qemu' || i.type === 'lxc').length;

  // Disk pool capacity — dedupe shared storages, sum node-local ones.
  let stTotal = 0;
  let stUsed = 0;
  if (diskPool) {
    const seen = new Set<string>();
    for (const s of items.filter((i) => i.type === 'storage' && i.storage === diskPool)) {
      const key = s.shared ? s.storage! : `${s.node}:${s.storage}`;
      if (seen.has(key)) continue;
      seen.add(key);
      stTotal += s.maxdisk ?? 0;
      stUsed += s.disk ?? 0;
    }
  }

  return {
    nodes: nodes.length,
    cpu: { total: cpuTotal, used: Math.round(cpuUsed * 10) / 10 },
    memory: { total: memTotal, used: memUsed },
    storage: { total: stTotal, used: stUsed },
    vmCount,
  };
}

export interface NodeHealth {
  name: string;
  online: boolean;
  cpu: number; // 0..1 load fraction
  mem: { used: number; total: number };
  uptime: number; // seconds
}

export interface ClusterHealth {
  quorate: boolean;
  expected: number; // configured node count
  online: number;
  nodes: NodeHealth[];
}

/**
 * Per-node health + cluster quorum for the kiosk command center. Merges
 * /cluster/status (authoritative quorum + online flags) with /cluster/resources
 * (per-node CPU/mem/uptime). On a standalone (non-clustered) node, /cluster/status
 * has no `cluster` entry, so quorum falls back to "any node online".
 */
export async function getNodesHealth(client?: AxiosInstance): Promise<ClusterHealth> {
  const c = client ?? (await getClient());
  const [statusRes, resourceRes] = await Promise.all([
    c.get<{ data: ClusterStatusEntry[] }>('/cluster/status'),
    c.get<{ data: ClusterResource[] }>('/cluster/resources?type=node'),
  ]);

  const status = statusRes.data.data;
  const cluster = status.find((s) => s.type === 'cluster');
  const nodeEntries = status.filter((s) => s.type === 'node');
  const byName = new Map(
    resourceRes.data.data.filter((r) => r.type === 'node' && r.node).map((r) => [r.node!, r]),
  );

  const nodes: NodeHealth[] = nodeEntries
    .map((n) => {
      const r = n.name ? byName.get(n.name) : undefined;
      return {
        name: n.name ?? 'unknown',
        online: n.online === 1,
        cpu: r?.cpu ?? 0,
        mem: { used: r?.mem ?? 0, total: r?.maxmem ?? 0 },
        uptime: r?.uptime ?? 0,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const online = nodes.filter((n) => n.online).length;
  return {
    quorate: cluster ? cluster.quorate === 1 : online > 0,
    expected: cluster?.nodes ?? nodes.length,
    online,
    nodes,
  };
}

/**
 * Lock a VM down for tenant isolation: enable its firewall with a default-deny
 * inbound policy and outbound rules that block all RFC1918 ranges (the owner's
 * LAN, other VMs, and the Proxmox host) while still allowing the internet and
 * DNS. DNS is permitted to the admin-configured resolver(s) when set (tightest),
 * otherwise to any destination — so a tenant VM can always resolve names no
 * matter where its DNS server lives (gateway, Pi-hole, a separate subnet, …).
 * Idempotent enough to re-run.
 *
 * NOTE: guest firewalls only take effect once the cluster firewall is enabled.
 */
/**
 * Read the admin's isolation settings once, so every call site configures a guest the
 * same way. This exists because the settings used to be re-read inline at each of the
 * six `configureVmIsolation` callers, and a seventh (`duplicateVm`) quietly drifted out
 * of step — the exact failure mode that produces one unsegmented guest in a fleet.
 */
export async function readIsolationOptions(): Promise<{ dnsServers: string[]; vlanTag?: number }> {
  const dnsServers = ((await getConfig('isolation_dns_servers')) ?? '').split(/[,\s]+/).filter(Boolean);
  const raw = (await getConfig('isolation_vlan_tag')) ?? '';
  const parsed = Number(raw);
  // Deliberately `undefined`, not `null`, when unconfigured: undefined means "do not
  // touch the NIC", whereas null is an explicit instruction to STRIP an existing tag.
  // Returning null here would have every deploy rewrite NICs on installs that use no
  // VLAN at all.
  const vlanTag = raw && Number.isInteger(parsed) && parsed >= 1 && parsed <= 4094 ? parsed : undefined;
  return { dnsServers, ...(vlanTag !== undefined ? { vlanTag } : {}) };
}

/**
 * Clear the guest-level firewall a restore brought back from the archive's
 * `qemu-server.fw` / `pct.fw` — every rule, IP set and alias, and the options
 * isolation does not set itself — so what applies afterwards is only what ProxMate
 * writes (configureVmIsolation, the IDE pinhole). Rules go highest position first,
 * since removing one renumbers those above it.
 */
export async function resetRestoredFirewall(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  const base = `/nodes/${node}/${kind}/${vmid}/firewall`;
  const rules = (await c.get<{ data: Array<{ pos: number }> }>(`${base}/rules`)).data.data ?? [];
  for (const pos of rules.map((r) => r.pos).sort((a, b) => b - a)) await c.delete(`${base}/rules/${pos}`);
  const ipsets = (await c.get<{ data: Array<{ name: string }> }>(`${base}/ipset`)).data.data ?? [];
  for (const { name } of ipsets) {
    const set = `${base}/ipset/${encodeURIComponent(name)}`;
    const members = (await c.get<{ data: Array<{ cidr: string }> }>(set)).data.data ?? [];
    for (const { cidr } of members) await c.delete(`${set}/${encodeURIComponent(cidr)}`);
    await c.delete(set);
  }
  const aliases = (await c.get<{ data: Array<{ name: string }> }>(`${base}/aliases`)).data.data ?? [];
  for (const { name } of aliases) await c.delete(`${base}/aliases/${encodeURIComponent(name)}`);
  // With isolation on, configureVmIsolation sets enable and the policies next; with it
  // off nothing would, so the archive's are removed too.
  const isolate = (await getConfig('isolation_enabled')) !== 'false';
  const stray = isolate ? 'radv,log_level_in,log_level_out' : 'radv,log_level_in,log_level_out,enable,policy_in,policy_out';
  await c.put(`${base}/options`, new URLSearchParams({ delete: stray }));
}

/** Bring back up every NIC a hold set to `link_down=1`. */
export async function clearLinkDown(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  for (const [key, value] of Object.entries(cfg)) {
    if (!/^net\d+$/.test(key) || !/(^|,)link_down=1(,|$)/.test(String(value))) continue;
    const up = String(value).split(',').filter((p) => !/^link_down=/.test(p)).join(',');
    await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ [key]: up }));
  }
}

export async function configureVmIsolation(
  node: string,
  vmid: number,
  opts: { dnsServers?: string[]; vlanTag?: number | null } = {},
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  const base = `/nodes/${node}/${kind}/${vmid}/firewall`;

  // Segmentation first: it is the layer that actually contains L2 attacks, and it is
  // applied here — inside the one function every isolation path already calls — rather
  // than at each call site, so a new path cannot forget it. `undefined` means "leave the
  // NIC alone" (nothing configured); an explicit null strips a tag.
  if (opts.vlanTag !== undefined) {
    await setVmVlanTag(node, vmid, opts.vlanTag, c, kind);
  }

  // Default-deny inbound, allow outbound (further restricted by rules below),
  // permit DHCP, and block MAC/IP spoofing.
  await c.put(
    `${base}/options`,
    new URLSearchParams({
      enable: '1',
      dhcp: '1',
      ndp: '1',
      macfilter: '1',
      // ipfilter would require registering each tenant VM's (DHCP-assigned) IP in an
      // `ipfilter-net*` ipset; without that, Proxmox drops ALL of the VM's traffic once
      // the cluster firewall is on (no internet, no DNS). Isolation is enforced by the
      // destination RFC1918 DROP rules below + macfilter, so keep ipfilter off.
      ipfilter: '0',
      policy_in: 'DROP',
      policy_out: 'ACCEPT',
    }),
  );

  // Reconcile rather than blind-append. Every rule we own carries ISOLATION_TAG in
  // its comment; those are deleted and the full set re-posted. Without this, any path
  // that re-runs isolation on an already-isolated guest — `duplicateVm` and the backup
  // restore both do, because Proxmox copies a guest's firewall config on clone — stacks
  // a second complete set of rules, and the list grows every time. Deletion descends by
  // position because removing one renumbers those above it.
  let existing: Array<{ pos: number; comment?: string }> = [];
  try {
    const res = await c.get<{ data: Array<{ pos: number; comment?: string }> }>(`${base}/rules`);
    existing = res.data.data ?? [];
  } catch {
    // Couldn't read the current rules. Fall through and write ours anyway: a possible
    // duplicate is far better than leaving the guest unisolated.
  }
  const ourPositions = existing
    .filter((r) => r.comment?.includes(ISOLATION_TAG))
    .map((r) => r.pos)
    .sort((a, b) => b - a);
  for (const pos of ourPositions) await c.delete(`${base}/rules/${pos}`);

  // Rules are evaluated top-to-bottom; first match wins, else the default policy.
  // The DNS allow must sit above the broad RFC1918 drops, so we POST the drops
  // first and the DNS allow(s) last (each insert prepends at pos=0).
  const post = (params: Record<string, string>) =>
    c.post(`${base}/rules`, new URLSearchParams({ enable: '1', pos: '0', ...params }));

  // Stop the guest SERVING DHCP to its neighbours. A DHCP server answers from port 67
  // *to* port 68, so blocking outbound dport 68 is what silences a rogue server.
  // Blocking dport 67 — the naive reading of "block DHCP" — would instead block the
  // guest's own client REQUESTS and cost it its lease and its network.
  await post({
    type: 'out',
    action: 'DROP',
    proto: 'udp',
    dport: '68',
    comment: `${ISOLATION_TAG}: block rogue DHCP server replies`,
  });
  // Same idea for IPv6: a guest advertising itself as a router redirects its
  // neighbours' traffic. Router Advertisement is ICMPv6 type 134. Only the OUTBOUND
  // direction is dropped — the guest must still RECEIVE RAs to autoconfigure itself.
  await post({
    type: 'out',
    action: 'DROP',
    proto: 'icmpv6',
    'icmp-type': 'router-advertisement',
    comment: `${ISOLATION_TAG}: block IPv6 router advertisement`,
  });

  for (const dest of ['192.168.0.0/16', '172.16.0.0/12', '10.0.0.0/8']) {
    await post({
      type: 'out',
      action: 'DROP',
      dest,
      comment: `${ISOLATION_TAG}: block local/private networks`,
    });
  }
  // DNS must keep working for the tenant to reach the internet. Allow it to the
  // admin-configured resolver(s) when set (tightest), else to ANY destination so
  // resolution works no matter where the DNS server lives. The rest of RFC1918
  // stays blocked, so the tenant still can't reach any other internal service.
  const dnsServers = (opts.dnsServers ?? []).filter(Boolean);
  const dnsTargets: (string | undefined)[] = dnsServers.length > 0 ? dnsServers : [undefined];
  for (const dest of dnsTargets) {
    for (const proto of ['udp', 'tcp'] as const) {
      await post({
        type: 'out',
        action: 'ACCEPT',
        proto,
        dport: '53',
        ...(dest ? { dest } : {}),
        comment: dest ? `${ISOLATION_TAG}: DNS to ${dest}` : `${ISOLATION_TAG}: DNS (any resolver)`,
      });
    }
  }
}

/**
 * Marker every isolation rule carries in its comment, so `configureVmIsolation` can
 * find and replace exactly its own rules on a re-run without touching an operator's
 * hand-written ones. Changing this string orphans the rules already deployed under
 * the old value — they would be left in place and a fresh set added alongside.
 */
const ISOLATION_TAG = 'ProxMate isolation';

/** Marker comment identifying the managed ProxMate IDE firewall pinhole. */
const IDE_PINHOLE_COMMENT = 'ProxMate IDE: reverse-proxy pinhole';

/**
 * Punch ONE inbound hole in a guest's tenant-isolation firewall so the ProxMate
 * reverse proxy can reach the in-guest code-server on `port`. This is the IDE's
 * managed counterpart to {@link configureVmIsolation}: the guest keeps
 * `policy_in: DROP` (isolated from every other tenant), and we add a single
 * `IN ACCEPT` scoped to `source` — the ProxMate INFRASTRUCTURE only (the node /
 * subnet-router / backend host that fronts the proxy), NEVER another tenant — so
 * tenant-to-tenant isolation is untouched. Conntrack lets the replies back out,
 * so no outbound rule is needed. Idempotent: keyed on the rule comment.
 */
export async function ensureIdePinhole(
  node: string,
  vmid: number,
  opts: { port: number; source: string },
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  // Never open the guest's :8080 to the world — the source MUST be the specific
  // ProxMate infrastructure address, or tenant isolation is meaningless.
  const src = opts.source.trim();
  if (!src || src === '0.0.0.0/0' || src === '0.0.0.0' || src === '::/0' || src === '*') {
    throw new Error('IDE ingress source must be a specific ProxMate address, not a wildcard (0.0.0.0/0).');
  }
  const base = `/nodes/${node}/${kind}/${vmid}/firewall`;
  const existing = await c.get<{ data: Array<{ comment?: string }> }>(`${base}/rules`);
  if (existing.data.data.some((r) => r.comment === IDE_PINHOLE_COMMENT)) return;
  await c.post(
    `${base}/rules`,
    new URLSearchParams({
      enable: '1',
      type: 'in',
      action: 'ACCEPT',
      proto: 'tcp',
      dport: String(opts.port),
      source: opts.source,
      comment: IDE_PINHOLE_COMMENT,
    }),
  );
}

/** Remove the managed IDE pinhole(s) from a guest (best-effort; highest pos first). */
export async function removeIdePinhole(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<void> {
  const c = client ?? (await getClient());
  const base = `/nodes/${node}/${kind}/${vmid}/firewall`;
  const existing = await c.get<{ data: Array<{ pos: number; comment?: string }> }>(`${base}/rules`);
  const positions = existing.data.data
    .filter((r) => r.comment === IDE_PINHOLE_COMMENT)
    .map((r) => r.pos)
    .sort((a, b) => b - a); // delete from the bottom up so positions don't shift
  for (const pos of positions) await c.delete(`${base}/rules/${pos}`);
}

/**
 * Ensure a QEMU VM uses the host CPU model (`cpu: host`) so guest software that
 * needs modern instruction sets — notably AVX, which the OpenCode agent's Bun
 * runtime requires — actually sees them. The default `kvm64` masks AVX and makes
 * OpenCode crash with an illegal instruction. Idempotent; returns true if it
 * changed the config. NOTE: a CPU-model change only takes effect on the next VM
 * boot, so callers must have the guest rebooted before relying on it.
 */
export async function ensureHostCpu(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<boolean> {
  const c = client ?? (await getClient());
  const cfg = await getVmConfig(node, vmid, c, kind);
  const current = String((cfg as Record<string, unknown>)['cpu'] ?? '');
  if (current.split(',')[0] === 'host') return false;
  await c.put(`/nodes/${node}/${kind}/${vmid}/config`, new URLSearchParams({ cpu: 'host' }));
  return true;
}

export async function deleteVm(node: string, vmid: number, client?: AxiosInstance, kind: GuestKind = 'qemu'): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.delete<{ data: string }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}`);
  return res.data.data;
}

export async function startVm(node: string, vmid: number, client?: AxiosInstance, kind: GuestKind = 'qemu'): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}/status/start`);
  return res.data.data;
}

/** Graceful ACPI shutdown. */
export async function shutdownVm(node: string, vmid: number, client?: AxiosInstance, kind: GuestKind = 'qemu'): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}/status/shutdown`);
  return res.data.data;
}

/** Hard power-off. */
export async function stopVm(node: string, vmid: number, client?: AxiosInstance, kind: GuestKind = 'qemu'): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}/status/stop`);
  return res.data.data;
}

export async function rebootVm(node: string, vmid: number, client?: AxiosInstance, kind: GuestKind = 'qemu'): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${node}/${kind}/${vmid}/status/reboot`);
  return res.data.data;
}

/**
 * Pause a running VM (QEMU suspend: execution freezes, RAM stays resident, the
 * console shows the frozen frame). QEMU-only — LXC suspend is experimental in
 * Proxmox and not exposed here.
 */
export async function suspendVm(node: string, vmid: number, client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${node}/qemu/${vmid}/status/suspend`);
  return res.data.data;
}

/** Resume a paused (suspended) VM. QEMU-only, the counterpart of {@link suspendVm}. */
export async function resumeVm(node: string, vmid: number, client?: AxiosInstance): Promise<string> {
  const c = client ?? (await getClient());
  const res = await c.post<{ data: string }>(`/nodes/${node}/qemu/${vmid}/status/resume`);
  return res.data.data;
}

/**
 * Set a user's password inside the guest via the QEMU guest agent's dedicated
 * `set-user-password` call (no arbitrary command execution involved). Requires
 * the agent to be installed and running; Proxmox errors clearly when it isn't.
 */
export async function setGuestUserPassword(
  node: string,
  vmid: number,
  username: string,
  password: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.post(
    `/nodes/${node}/qemu/${vmid}/agent/set-user-password`,
    new URLSearchParams({ username, password }),
  );
}

/** Exec-status shape while polling a guest-agent exec pid. */
interface AgentExecStatus {
  exited: 0 | 1 | boolean;
  exitcode?: number;
  'out-data'?: string;
  'err-data'?: string;
}

/**
 * The fixed authorized_keys-append script run inside the guest. The username and
 * key arrive as $1/$2 (argv positionals via `sh -c script sh u k`) — they are
 * NEVER interpolated into the script text, so validated inputs cannot change
 * what runs. Idempotent (exact-line match), guards a missing trailing newline,
 * and sets the ownership/permissions sshd's StrictModes demands (700 / 600).
 * Exit 3 = the user does not exist (mapped to a clear error below).
 */
const APPEND_KEY_SCRIPT = [
  'u="$1"; k="$2"',
  'h=$(getent passwd "$u" | cut -d: -f6)',
  '[ -n "$h" ] || exit 3',
  'f="$h/.ssh/authorized_keys"',
  'mkdir -p "$h/.ssh"',
  'touch "$f"',
  // If the file exists without a trailing newline, a plain >> would glue the new
  // key onto the last line — pad it first.
  '[ -s "$f" ] && [ -n "$(tail -c1 "$f")" ] && echo >> "$f"',
  `grep -qxF "$k" "$f" || printf '%s\\n' "$k" >> "$f"`,
  'chown -R "$u:$(id -gn "$u")" "$h/.ssh"',
  'chmod 700 "$h/.ssh"',
  'chmod 600 "$f"',
].join('\n');

/**
 * Append an SSH public key to a guest user's ~/.ssh/authorized_keys via the
 * QEMU guest agent (`agent/exec` + `exec-status` polling). The post-create
 * counterpart of the deploy wizard's key injection — cloud-init only applies
 * `sshkeys` on first boot. Requires the agent, like set-user-password; Proxmox
 * errors clearly when it isn't running.
 */
export async function injectGuestSshKey(
  node: string,
  vmid: number,
  username: string,
  publicKey: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  // `command` is an array param — repeated keys; $0 is 'sh', then $1/$2.
  for (const part of ['/bin/sh', '-c', APPEND_KEY_SCRIPT, 'sh', username, publicKey]) {
    params.append('command', part);
  }
  const res = await c.post<{ data: { pid: number } }>(`/nodes/${node}/qemu/${vmid}/agent/exec`, params);
  const pid = res.data.data.pid;

  // The append is near-instant — poll briefly for completion.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const st = await c.get<{ data: AgentExecStatus }>(`/nodes/${node}/qemu/${vmid}/agent/exec-status?pid=${pid}`);
    const s = st.data.data;
    if (s.exited) {
      if (s.exitcode === 3) throw new Error(`User "${username}" does not exist in the guest`);
      if (s.exitcode !== 0) {
        const detail = (s['err-data'] ?? '').trim();
        throw new Error(`Adding the key failed inside the guest${detail ? `: ${detail}` : ` (exit ${s.exitcode})`}`);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Timed out waiting for the guest agent to finish adding the key');
}

/** True if the QEMU guest agent answers a ping (fail-fast, no retry). */
export async function guestAgentPing(node: string, vmid: number, client?: AxiosInstance): Promise<boolean> {
  const c = client ?? (await getClient());
  try {
    await c.post(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/agent/ping`, undefined, {
      timeout: 3000,
      _noRetry: true,
    } as AxiosRequestConfig & { _noRetry: boolean });
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a file inside the guest via the agent. `encode=1` tells PROXMATE-side to
 * base64 the content for the QEMU agent channel (the guest decodes it), so we pass
 * the RAW content here — do NOT pre-encode it (double-encoding writes the base64
 * text verbatim). Content up to ~60 KiB.
 */
export async function guestFileWrite(
  node: string,
  vmid: number,
  file: string,
  content: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  params.append('file', file);
  params.append('content', content);
  params.append('encode', '1');
  await c.post(`/nodes/${node}/qemu/${vmid}/agent/file-write`, params);
}

/** Fire a command in the guest and return its pid — does NOT wait for it to finish. */
export async function guestExec(
  node: string,
  vmid: number,
  argv: string[],
  client?: AxiosInstance,
): Promise<number> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  for (const part of argv) params.append('command', part);
  const res = await c.post<{ data: { pid: number } }>(`/nodes/${node}/qemu/${vmid}/agent/exec`, params);
  return res.data.data.pid;
}

/** Result of a short-lived guest-agent exec that we wait on. */
export interface GuestExecResult {
  exitcode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a short command in the guest via the agent and WAIT for its output
 * (`agent/exec` then poll `exec-status`). For quick, near-instant probes only —
 * e.g. reading `cloud-init status`. Times out (default 10s) rather than hanging
 * the caller; a timeout throws so callers can treat it as "couldn't determine".
 * Output is trimmed unless `trim` is false (callers that measure it, e.g. a log tail).
 */
export async function guestExecOutput(
  node: string,
  vmid: number,
  argv: string[],
  client?: AxiosInstance,
  timeoutMs = 10_000,
  trim = true,
): Promise<GuestExecResult> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  for (const part of argv) params.append('command', part);
  const res = await c.post<{ data: { pid: number } }>(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/agent/exec`, params);
  const pid = res.data.data.pid;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await c.get<{ data: AgentExecStatus }>(`/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/agent/exec-status?pid=${encodeURIComponent(pid)}`);
    const s = st.data.data;
    if (s.exited) {
      const out = s['out-data'] ?? '';
      return {
        exitcode: s.exitcode ?? 0,
        stdout: trim ? out.trim() : out,
        stderr: (s['err-data'] ?? '').trim(),
      };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Timed out waiting for the guest agent to finish the command');
}

// ─── Rescue mode ──────────────────────────────────────────────
// Boot a VM from an admin-designated rescue ISO: the ISO goes on the ide3 slot
// (ide2 belongs to the cloud-init drive / install ISO) and the boot order is
// pinned to it. The prior boot config is snapshotted so exit can restore it.

export interface RescueSnapshot {
  boot: string | null; // previous `boot` line (null = Proxmox default order)
  ide3: string | null; // previous ide3 device, if any
}

/** Attach the rescue ISO on ide3 and make it the sole boot device. */
export async function applyRescueConfig(
  node: string,
  vmid: number,
  isoVolid: string,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  await c.put(
    `/nodes/${node}/qemu/${vmid}/config`,
    new URLSearchParams({ ide3: `${isoVolid},media=cdrom`, boot: 'order=ide3' }),
  );
}

/** Restore the pre-rescue boot config (and ide3 slot) from its snapshot. */
export async function restoreBootConfig(
  node: string,
  vmid: number,
  snap: RescueSnapshot,
  client?: AxiosInstance,
): Promise<void> {
  const c = client ?? (await getClient());
  const params = new URLSearchParams();
  const del: string[] = [];
  if (snap.boot) params.set('boot', snap.boot);
  else del.push('boot');
  if (snap.ide3) params.set('ide3', snap.ide3);
  else del.push('ide3');
  if (del.length > 0) params.set('delete', del.join(','));
  await c.put(`/nodes/${node}/qemu/${vmid}/config`, params);
}

export interface PveVmStatus {
  status: string; // running | stopped
  qmpstatus?: string;
  cpu?: number;
  mem?: number;
  maxmem?: number;
  uptime?: number;
}

export async function getVmStatus(
  node: string,
  vmid: number,
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<PveVmStatus> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: PveVmStatus }>(`/nodes/${apiNodeSegment(node)}/${encodeURIComponent(kind)}/${apiGuestSegment(vmid)}/status/current`);
  return res.data.data;
}

export type RrdTimeframe = 'hour' | 'day' | 'week' | 'month' | 'year';

/** One sample from Proxmox's per-VM RRD store. cpu is a 0..1 fraction; mem/maxmem
 *  are bytes; netin/netout/disk* are per-second rates. Fields are absent when the
 *  VM wasn't running for that bucket. */
export interface RrdPoint {
  time: number; // epoch seconds (bucket start)
  cpu?: number;
  mem?: number;
  maxmem?: number;
  netin?: number;
  netout?: number;
  diskread?: number;
  diskwrite?: number;
}

/**
 * Historical resource usage for a VM from Proxmox's built-in RRD store — the same
 * data the Proxmox UI graphs. No agent or polling needed; Proxmox keeps hour/day/
 * week/month/year rollups for every guest. `cf=AVERAGE` is the averaged series.
 */
export async function getVmRrdData(
  node: string,
  vmid: number,
  timeframe: RrdTimeframe = 'hour',
  client?: AxiosInstance,
  kind: GuestKind = 'qemu',
): Promise<RrdPoint[]> {
  const c = client ?? (await getClient());
  const res = await c.get<{ data: RrdPoint[] }>(`/nodes/${node}/${kind}/${vmid}/rrddata`, {
    params: { timeframe, cf: 'AVERAGE' },
  });
  return res.data.data ?? [];
}

interface AgentNetworkInterface {
  name?: string;
  'ip-addresses'?: Array<{ 'ip-address-type'?: string; 'ip-address'?: string }>;
}

/**
 * Best-effort guest IPs via the QEMU guest agent. The LAN address is the first
 * non-loopback IPv4 (preferred) or global IPv6; a Tailscale address (interface
 * named tailscale* or an IPv4 in 100.64.0.0/10) is reported separately so it
 * never shadows the LAN IP. Null fields when the agent isn't installed/running
 * (VM off, or the guest has no `qemu-guest-agent` daemon). Fail-fast (short
 * timeout) so it never hangs a VM list.
 */
export async function getVmIps(
  node: string,
  vmid: number,
  client?: AxiosInstance,
): Promise<GuestIps> {
  const c = client ?? (await getClient());
  try {
    // Best-effort + fail-fast: a short timeout AND no retries. For a VM whose
    // guest agent is enabled-in-config but not actually running (installing, mid
    // boot, or never installed), this call hangs until timeout — retrying it just
    // multiplies the wait and drags every VM-list / detail load. One quick attempt.
    const res = await c.get<{ data: { result?: AgentNetworkInterface[] } }>(
      `/nodes/${node}/qemu/${vmid}/agent/network-get-interfaces`,
      { timeout: 1500, _noRetry: true } as AxiosRequestConfig & { _noRetry: boolean },
    );
    let v4: string | null = null;
    let v6: string | null = null;
    let ts: string | null = null;
    for (const iface of res.data.data?.result ?? []) {
      if (iface.name === 'lo') continue;
      const tsIface = isTailscaleIface(iface.name);
      for (const addr of iface['ip-addresses'] ?? []) {
        // The agent's answer comes from inside the guest, so its root user controls
        // it: keep only bare IP literals of the declared family, never a hostname,
        // port or other text that could later be used as a URL host.
        const ip = addr['ip-address']?.trim();
        if (!ip) continue;
        const family = isIP(ip);
        if (addr['ip-address-type'] === 'ipv4' ? family !== 4 : family !== 6) continue;
        if (addr['ip-address-type'] === 'ipv4' && !ip.startsWith('127.')) {
          if (tsIface || isTailscaleIp(ip)) {
            if (!ts) ts = ip;
          } else if (!v4) {
            v4 = ip;
          }
        } else if (addr['ip-address-type'] === 'ipv6' && !tsIface && !v6 && !ip.startsWith('::1') && !ip.toLowerCase().startsWith('fe80')) {
          v6 = ip;
        }
      }
    }
    return { ip: v4 ?? v6, tailscaleIp: ts };
  } catch {
    return { ip: null, tailscaleIp: null }; // agent absent/not running, or VM stopped
  }
}
