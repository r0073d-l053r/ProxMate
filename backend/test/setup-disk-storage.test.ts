import { describe, it, expect, vi, beforeEach } from 'vitest';

const pveMock = vi.hoisted(() => ({ storages: [] as Array<{ storage: string; type: string; content?: string }> }));

vi.mock('../src/lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../src/services/config.service.js', () => ({
  isSetupComplete: vi.fn(async () => false),
  getConfig: vi.fn(async () => null),
  setConfig: vi.fn(),
}));
vi.mock('../src/services/auth.service.js', () => ({ createSession: vi.fn() }));
vi.mock('../src/services/proxmox.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/proxmox.service.js')>()),
  getClient: vi.fn(async () => ({})),
  getStorages: vi.fn(async () => pveMock.storages),
  getGuestNetworks: vi.fn(async () => []),
  getNodes: vi.fn(async () => [{ node: 'pve1', status: 'online' }]),
}));

import { getProxmoxResources } from '../src/services/setup.service.js';
import { storageHoldsVmDisks } from '../src/services/proxmox.service.js';

/**
 * Issue #161: on a node whose LVM-thin pools report their content as `vm-vol`, the
 * setup wizard's "Default storage pool" picker was empty, and since the field is
 * required, setup could not be finished. The picker kept only storages reporting
 * `images`.
 */

describe('storageHoldsVmDisks', () => {
  it('accepts images and vm-vol, alone or in a list', () => {
    expect(storageHoldsVmDisks({ content: 'images' })).toBe(true);
    expect(storageHoldsVmDisks({ content: 'vm-vol' })).toBe(true);
    expect(storageHoldsVmDisks({ content: 'rootdir,images' })).toBe(true);
    expect(storageHoldsVmDisks({ content: 'vm-vol, rootdir' })).toBe(true);
  });

  it('rejects storages that hold no guest disks', () => {
    expect(storageHoldsVmDisks({ content: 'iso,vztmpl,snippets' })).toBe(false);
    expect(storageHoldsVmDisks({ content: 'backup' })).toBe(false);
    expect(storageHoldsVmDisks({ content: '' })).toBe(false);
    expect(storageHoldsVmDisks({})).toBe(false);
  });
});

describe('getProxmoxResources disk pools', () => {
  beforeEach(() => {
    pveMock.storages = [];
  });

  it('lists pools that report vm-vol (the #161 node)', async () => {
    pveMock.storages = [
      { storage: 'pool-a', type: 'lvmthin', content: 'vm-vol' },
      { storage: 'pool-b', type: 'lvmthin', content: 'vm-vol' },
      { storage: 'local', type: 'dir', content: 'iso,vztmpl,snippets' },
    ];
    const res = await getProxmoxResources();
    expect(res.storages).toEqual([
      { name: 'pool-a', type: 'lvmthin' },
      { name: 'pool-b', type: 'lvmthin' },
    ]);
    expect(res.isoStorages).toEqual([{ name: 'local', type: 'dir' }]);
  });

  it('still lists pools that report images, and leaves out ISO and backup storage', async () => {
    pveMock.storages = [
      { storage: 'local-lvm', type: 'lvmthin', content: 'rootdir,images' },
      { storage: 'local', type: 'dir', content: 'iso,vztmpl,backup' },
    ];
    const res = await getProxmoxResources();
    expect(res.storages).toEqual([{ name: 'local-lvm', type: 'lvmthin' }]);
    expect(res.backupStorages).toEqual([{ name: 'local', type: 'dir' }]);
  });
});
