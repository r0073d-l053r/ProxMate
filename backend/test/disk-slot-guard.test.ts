import { describe, it, expect, vi, beforeEach } from 'vitest';

// Removing or resizing a "disk" must only ever touch a real data disk. A CD-ROM
// (install or rescue ISO) shares the ide2/ide3 slot pattern and carries a size=,
// but was never charged to quota, so it must not be creditable back.
vi.mock('../src/services/proxmox.service.js', () => ({
  getVmConfig: vi.fn(),
  removeDisk: vi.fn().mockResolvedValue(undefined),
  getClient: vi.fn().mockResolvedValue({}),
  resizeDisk: vi.fn().mockResolvedValue(undefined),
  findPrimaryDisk: (config: Record<string, string>) =>
    Object.keys(config)
      .filter((k) => /^(scsi|virtio|sata|ide)\d+$/.test(k))
      .find((k) => !config[k]!.includes('media=cdrom')),
}));
vi.mock('../src/services/vm.service.js', () => ({
  QuotaError: class QuotaError extends Error {},
  withQuotaLock: (_id: string, fn: () => unknown) => fn(),
  requireOurGuest: async (row: unknown) => row,
  ourGuestOrNull: async (row: unknown) => row,
  liftQuotaHoldIfFits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/services/auto-snapshot.service.js', () => ({
  autoSnapshotBefore: vi.fn().mockResolvedValue({ taken: false }),
}));
vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    virtualMachine: {
      findUnique: vi.fn().mockResolvedValue({ storage: 30 }),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
    },
    user: { findUnique: vi.fn().mockResolvedValue({ id: 'u1', role: 'user', maxStorage: 1000 }) },
  },
}));

import * as pve from '../src/services/proxmox.service.js';
import { prisma } from '../src/lib/prisma.js';
import { removeDataDisk, resizeDataDisk } from '../src/services/disk.service.js';

const vm = { id: 'vm1', userId: 'u1', proxmoxNode: 'pve1', proxmoxVmId: 100, storage: 30 } as never;
const config = {
  scsi0: 'local-lvm:vm-100-disk-0,size=20G',
  scsi1: 'local-lvm:vm-100-disk-1,size=10G',
  ide2: 'local:iso/debian-12.iso,media=cdrom,size=6291456K',
  ide3: 'local:iso/rescue.iso,media=cdrom,size=2097152K',
  ide0: 'local-lvm:vm-100-cloudinit,media=cdrom',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(pve.getVmConfig).mockResolvedValue({ ...config } as never);
});

describe('removeDataDisk', () => {
  it.each(['ide2', 'ide3', 'ide0'])('refuses the CD-ROM / cloud-init slot %s and frees nothing', async (slot) => {
    await expect(removeDataDisk(vm, slot)).rejects.toThrow(/not found/i);
    expect(pve.removeDisk).not.toHaveBeenCalled();
    expect(prisma.virtualMachine.update).not.toHaveBeenCalled();
  });

  it('refuses the root disk', async () => {
    await expect(removeDataDisk(vm, 'scsi0')).rejects.toThrow(/root/i);
    expect(pve.removeDisk).not.toHaveBeenCalled();
  });

  it('removes a real data disk and frees exactly its size', async () => {
    await removeDataDisk(vm, 'scsi1');
    expect(pve.removeDisk).toHaveBeenCalledWith('pve1', 100, 'scsi1');
    expect(prisma.virtualMachine.update).toHaveBeenCalledWith({ where: { id: 'vm1' }, data: { storage: 20 } });
  });
});

describe('resizeDataDisk', () => {
  it.each(['ide2', 'ide3'])('refuses to resize the CD-ROM slot %s', async (slot) => {
    await expect(resizeDataDisk(vm, slot, 50)).rejects.toThrow(/not found/i);
    expect(pve.resizeDisk).not.toHaveBeenCalled();
  });

  it('grows a real data disk', async () => {
    await resizeDataDisk(vm, 'scsi1', 15);
    expect(pve.resizeDisk).toHaveBeenCalledWith('pve1', 100, 'scsi1', 15);
  });
});
