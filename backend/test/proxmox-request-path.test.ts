import { describe, it, expect } from 'vitest';
import type { AxiosAdapter } from 'axios';
import { buildClient, isSafeApiPath, NODE_NAME_RE, STORAGE_ID_RE } from '../src/services/proxmox.service.js';

/**
 * Every Proxmox call builds its path from a node name, a guest ID or a storage ID.
 * The client refuses any path that isn't made of plain segments under the API root,
 * so which endpoint a call reaches never depends on what a value contains.
 */

describe('isSafeApiPath', () => {
  it('accepts the paths the services build', () => {
    for (const p of [
      '/nodes',
      '/storage',
      '/nodes/pve-1/qemu/101/config',
      '/nodes/pve.lab/lxc/200/status/current',
      '/nodes/pve1/network?type=any_bridge',
      '/nodes/pve1/storage/local-lvm/content?content=vztmpl',
      '/nodes/pve1/qemu/101/agent/exec-status?pid=42',
      // A volume ID goes out encoded, as one segment.
      '/nodes/pve1/storage/local/content/local%3Aiso%2Fdebian-12.iso',
      '/cluster/resources?type=vm',
    ]) {
      expect(isSafeApiPath(p), p).toBe(true);
    }
  });

  it('refuses a path that would leave the endpoint the caller meant', () => {
    for (const p of [
      '/nodes/../access/users',
      '/nodes/pve1/qemu/../../../access/ticket',
      '/nodes/./pve1',
      '/nodes//qemu/101',
      '/nodes/pve1/qemu/101/',
      '/nodes/%2e%2e/access',
      '/nodes/%2E%2E/access',
      '/nodes/pve1\\qemu',
      '/nodes/pve 1/qemu',
      '/nodes/pve1/qemu/101#frag',
      '/nodes/pve1\n/qemu',
      '',
      'nodes/pve1',
    ]) {
      expect(isSafeApiPath(p), JSON.stringify(p)).toBe(false);
    }
  });

  it('refuses a URL with its own host, which would bypass the configured server', () => {
    expect(isSafeApiPath('https://example.com/api2/json/nodes')).toBe(false);
    expect(isSafeApiPath('//example.com/nodes')).toBe(false);
  });
});

describe('the client', () => {
  const sent: string[] = [];
  const adapter: AxiosAdapter = async (config) => {
    sent.push(config.url ?? '');
    return { data: { data: [] }, status: 200, statusText: 'OK', headers: {}, config };
  };
  const client = buildClient('https://pve.example:8006', 'user@pve!id', 'secret', true);
  client.defaults.adapter = adapter;

  it('sends an ordinary request', async () => {
    await client.get('/nodes/pve1/qemu/101/config');
    expect(sent).toEqual(['/nodes/pve1/qemu/101/config']);
  });

  it('refuses an unexpected path before anything is sent', async () => {
    sent.length = 0;
    await expect(client.get('/nodes/../access/users')).rejects.toThrow(/unexpected path/);
    await expect(client.post('https://example.com/x')).rejects.toThrow(/unexpected path/);
    expect(sent).toEqual([]);
  });
});

describe('name patterns', () => {
  it('node names', () => {
    for (const ok of ['pve', 'pve-1', 'node.lab', '1node']) expect(NODE_NAME_RE.test(ok), ok).toBe(true);
    for (const bad of ['', '..', 'a/b', '../x', 'a b', '-pve']) expect(NODE_NAME_RE.test(bad), bad).toBe(false);
  });

  it('storage IDs', () => {
    for (const ok of ['local', 'local-lvm', 'pool_a', 'ceph.rbd']) expect(STORAGE_ID_RE.test(ok), ok).toBe(true);
    for (const bad of ['', '..', 'a/b', '1pool', 'a b', 'x?y']) expect(STORAGE_ID_RE.test(bad), bad).toBe(false);
  });
});
