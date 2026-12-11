import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

// IDE_ORIGIN moves the guest-served IDE off the ProxMate origin, so a script the
// guest serves can no longer use the viewer's ProxMate session.

vi.mock('../src/services/auth.service.js', () => ({
  verifyToken: vi.fn(async (t: string) => (t === 'main-session' ? { id: 'u1', role: 'user' } : null)),
}));
vi.mock('../src/services/vm.service.js', () => ({
  getVmWithCap: vi.fn(async (id: string) => (id === 'vm1' ? { id: 'vm1', userId: 'u1', status: 'running', holdReason: null } : null)),
}));
vi.mock('../src/services/ide.service.js', () => ({
  getIdeCapability: vi.fn(async () => ({ available: true })),
  isIdeOwner: (vm: { userId: string }, user: { id: string }) => vm.userId === user.id,
  IDE_OWNER_ONLY_MESSAGE: 'owner only',
}));
let upstreamUrl = '';
vi.mock('../src/services/ide-guest-auth.service.js', () => ({
  IDE_GUEST_COOKIE: 'code-server-session',
  ideGuestCookieValue: () => 'guestcookie',
  loadIdeGuestSecret: async () => 'secret',
  proveIdeGuestTarget: async () => upstreamUrl,
  resolveIdeTargetUrl: async () => upstreamUrl,
}));
vi.mock('../src/lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { mountIdeProxy } = await import('../src/services/ide-proxy.service.js');
const svc = await import('../src/services/ide-origin.service.js');

let upstream: http.Server;
let app: http.Server;
let port = 0;
const seen: { url?: string; cookie?: string }[] = [];

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie });
    res.writeHead(200, { 'content-type': 'text/plain' }).end('guest page');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const a = express();
  mountIdeProxy(a);
  a.get('/api/vms', (_req, res) => res.json({ api: true }));
  app = http.createServer(a);
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  port = (app.address() as AddressInfo).port;
});
afterAll(async () => {
  app.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => upstream.close(r));
});

beforeEach(() => {
  process.env['IDE_ORIGIN'] = 'https://ide.example.net';
  process.env['FRONTEND_URL'] = 'https://proxmate.example.com';
  svc._resetIdeOriginStores();
  seen.length = 0;
});
afterEach(() => {
  delete process.env['IDE_ORIGIN'];
  delete process.env['FRONTEND_URL'];
});

function get(path: string, host: string, cookie?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('ideOrigin', () => {
  it.each([
    ['', null],
    ['not a url', null],
    ['ftp://ide.example.net', null],
    ['https://ide.example.net/path', null],
    ['https://proxmate.example.com', null], // same host as the dashboard
    ['https://ide.example.net', 'https://ide.example.net'],
    ['https://ide.example.net/', 'https://ide.example.net'],
  ])('%j → %j', (value, expected) => {
    const u = svc.ideOrigin({ IDE_ORIGIN: value, FRONTEND_URL: 'https://proxmate.example.com' });
    expect(u?.origin ?? null).toBe(expected);
  });

  it('matches Host with or without the default port', () => {
    const o = new URL('https://ide.example.net');
    expect(svc.isIdeHost('ide.example.net', o)).toBe(true);
    expect(svc.isIdeHost('IDE.example.net:443', o)).toBe(true);
    expect(svc.isIdeHost('proxmate.example.com', o)).toBe(false);
    expect(svc.isIdeHost('ide.example.net.evil.com', o)).toBe(false);
  });
});

describe('tickets', () => {
  it('are single use, short lived and bound to one VM', () => {
    const t = svc.mintIdeTicket('main-session', 'vm1', 1000);
    expect(svc.redeemIdeTicket(t, 'vm2', 1000)).toBeNull(); // wrong VM burns it
    expect(svc.redeemIdeTicket(t, 'vm1', 1000)).toBeNull();
    const t2 = svc.mintIdeTicket('main-session', 'vm1', 1000);
    expect(svc.redeemIdeTicket(t2, 'vm1', 1000 + 61_000)).toBeNull(); // expired
    const t3 = svc.mintIdeTicket('main-session', 'vm1', 1000);
    const ide = svc.redeemIdeTicket(t3, 'vm1', 1000)!;
    expect(ide).toBeTruthy();
    expect(svc.redeemIdeTicket(t3, 'vm1', 1000)).toBeNull(); // used
    expect(svc.ideSessionFor(ide, 'vm1', 2000)).toBe('main-session');
    expect(svc.ideSessionFor(ide, 'vm2', 2000)).toBeNull();
    expect(svc.ideSessionFor(ide, 'vm1', 1000 + 13 * 3600_000)).toBeNull();
  });
});

describe('the proxy with IDE_ORIGIN set', () => {
  it('refuses the IDE on the ProxMate host, even with a valid session', async () => {
    const r = await get('/api/ide/vm1/proxy/', 'proxmate.example.com', 'proxmate_session=main-session');
    expect(r.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('serves nothing but the IDE on the IDE host', async () => {
    const r = await get('/api/vms', 'ide.example.net', 'proxmate_session=main-session');
    expect(r.status).toBe(404);
    expect(r.body).not.toContain('api');
  });

  it('ignores the ProxMate session cookie on the IDE host', async () => {
    const r = await get('/api/ide/vm1/proxy/', 'ide.example.net', 'proxmate_session=main-session');
    expect(r.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('trades a ticket for a path-scoped cookie, then relays with it', async () => {
    const ticket = svc.mintIdeTicket('main-session', 'vm1');
    const r = await get(`/api/ide/vm1/proxy/?folder=/home&pm_ide_ticket=${ticket}`, 'ide.example.net');
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/api/ide/vm1/proxy/?folder=%2Fhome');
    const setCookie = String(r.headers['set-cookie']);
    expect(setCookie).toMatch(/^proxmate_ide=[\w-]+; Path=\/api\/ide\/vm1\/proxy\/; .*HttpOnly; SameSite=Lax; Secure$/);
    const cookie = setCookie.split(';')[0]!;

    const page = await get('/api/ide/vm1/proxy/?folder=%2Fhome', 'ide.example.net', cookie);
    expect(page.status).toBe(200);
    expect(page.body).toBe('guest page');
    // The IDE cookie never reaches the guest.
    expect(seen[0]!.cookie).toBe('code-server-session=guestcookie');

    // A replayed ticket is refused.
    const again = await get(`/api/ide/vm1/proxy/?pm_ide_ticket=${ticket}`, 'ide.example.net');
    expect(again.status).toBe(401);
  });

  it("refuses one VM's IDE cookie on another VM's path", async () => {
    const ide = svc.redeemIdeTicket(svc.mintIdeTicket('main-session', 'vm1'), 'vm1')!;
    const r = await get('/api/ide/vm9/proxy/', 'ide.example.net', `proxmate_ide=${ide}`);
    expect(r.status).toBe(401);
  });

  it('stops working once the ProxMate session behind it is gone', async () => {
    const ide = svc.redeemIdeTicket(svc.mintIdeTicket('logged-out-session', 'vm1'), 'vm1')!;
    const r = await get('/api/ide/vm1/proxy/', 'ide.example.net', `proxmate_ide=${ide}`);
    expect(r.status).toBe(401);
  });
});

describe('the proxy without IDE_ORIGIN', () => {
  it('keeps serving the IDE on the ProxMate origin with the session cookie', async () => {
    delete process.env['IDE_ORIGIN'];
    const r = await get('/api/ide/vm1/proxy/', 'proxmate.example.com', 'proxmate_session=main-session');
    expect(r.status).toBe(200);
    expect(r.body).toBe('guest page');
  });
});
