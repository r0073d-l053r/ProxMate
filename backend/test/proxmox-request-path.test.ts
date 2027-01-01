import { describe, it, expect } from 'vitest';
import type { AxiosAdapter } from 'axios';
import { apiNodeSegment, apiStorageSegment, apiGuestSegment } from '../src/lib/proxmox-path.js';
import { buildClient, isSafeApiPath, NODE_NAME_RE, STORAGE_ID_RE, getVmConfig, downloadUrlToStorage } from '../src/services/proxmox.service.js';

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

describe('validated API path identifiers', () => {
  it('preserves legitimate node, storage and numeric guest IDs', () => {
    expect(apiNodeSegment('pve.lab-1')).toBe('pve.lab-1');
    expect(apiStorageSegment('local-lvm')).toBe('local-lvm');
    expect(apiGuestSegment(101)).toBe('101');
  });

  it('refuses non-identifiers before encoding', () => {
    for (const bad of ['', '.', '..', 'node/other', 'node?extra', 'node#section', 'pve\n', 'x%2f']) {
      expect(() => apiNodeSegment(bad)).toThrow(/Invalid Proxmox node/);
      expect(() => apiStorageSegment(bad)).toThrow(/Invalid Proxmox storage/);
    }
    for (const bad of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => apiGuestSegment(bad)).toThrow(/Invalid Proxmox guest ID/);
    }
  });

  it('uses the intended path for valid service calls and refuses invalid identifiers before the adapter', async () => {
    const sent: string[] = [];
    const c = buildClient('https://pve.example:8006', 'id', 'test', true);
    c.defaults.adapter = async (config) => {
      sent.push(config.url ?? '');
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config };
    };
    await getVmConfig('pve.lab-1', 101, c, 'lxc');
    expect(sent).toEqual(['/nodes/pve.lab-1/lxc/101/config']);
    sent.length = 0;
    await expect(getVmConfig('node/other', 101, c)).rejects.toThrow(/Invalid Proxmox node/);
    await expect(getVmConfig('pve', 0, c)).rejects.toThrow(/Invalid Proxmox guest ID/);
    await expect(downloadUrlToStorage('pve', 'local/other', { url: 'https://example.invalid/test.qcow2', filename: 'test.qcow2' }, c))
      .rejects.toThrow(/Invalid Proxmox storage/);
    expect(sent).toEqual([]);
  });
});
