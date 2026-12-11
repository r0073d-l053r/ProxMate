import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

// The gateway streams the provider's SSE answer straight to the guest. A reset
// on either side mid-stream must end that one request, not crash the backend
// (an unhandled stream 'error' kills the Node process; there is no
// uncaughtException handler).

let upstreamUrl = '';
let upstreamMode: 'reset' | 'slow' = 'reset';
let upstreamClosed: Promise<void> = Promise.resolve();

vi.mock('../src/services/ide-gateway.service.js', () => ({
  verifyGatewayToken: vi.fn(async () => ({ user: { id: 'u1', role: 'user' }, vmId: 'vm1' })),
  listGatewayModels: vi.fn(async () => []),
  resolveModelRoute: vi.fn(async () => ({ kind: 'shared', url: upstreamUrl, model: 'm', apiKey: null })),
}));
vi.mock('../src/middleware/rate-limit.js', () => ({
  gatewayAuthLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { default: router } = await import('../src/routes/ide-gateway.routes.js');

let upstream: http.Server;
let app: http.Server;
let appUrl = '';

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    upstreamClosed = new Promise((resolve) => res.on('close', () => resolve()));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    if (upstreamMode === 'reset') {
      setTimeout(() => req.socket.destroy(), 20);
    } else {
      const t = setInterval(() => res.write('data: {"choices":[]}\n\n'), 10);
      res.on('close', () => clearInterval(t));
    }
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const a = express();
  a.use(express.json());
  a.use('/api/ide', router);
  app = http.createServer(a);
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

afterAll(async () => {
  app.closeAllConnections();
  upstream.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => upstream.close(r));
});

function streamRequest(onFirstChunk?: (req: http.ClientRequest) => void): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    const req = http.request(
      `${appUrl}/api/ide/vm1/llm/v1/chat/completions`,
      { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer t' } },
      (res) => {
        res.on('data', (c: Buffer) => {
          body += c.toString();
          onFirstChunk?.(req);
          onFirstChunk = undefined;
        });
        res.on('end', () => resolve(body));
        res.on('error', () => resolve(body));
        res.on('close', () => resolve(body));
      },
    );
    req.on('error', () => resolve(body));
    req.end(JSON.stringify({ model: 'shared:m', stream: true, messages: [] }));
  });
}

describe('IDE gateway streaming', () => {
  it('survives the provider dropping the connection mid-stream', async () => {
    upstreamMode = 'reset';
    const body = await streamRequest();
    expect(body).toContain('"hi"');
    // The server is still up and answering.
    upstreamMode = 'slow';
    const again = await streamRequest((req) => req.destroy());
    expect(again).toContain('"hi"');
  });

  it('stops the provider request when the guest disconnects', async () => {
    upstreamMode = 'slow';
    await streamRequest((req) => req.destroy());
    // Resolves only if the gateway closed its upstream request; otherwise the
    // test times out while the provider keeps streaming.
    await upstreamClosed;
  });
});
