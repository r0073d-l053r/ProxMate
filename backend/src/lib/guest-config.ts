import { diskSizeGb } from '../services/disk.service.js';

/**
 * Pure helpers for reading the resources a Proxmox guest config describes — the
 * live config, a snapshot's config, or the one embedded in a vzdump archive.
 * Restores and rollbacks bring back a whole earlier config, so these are what
 * ProxMate re-derives the row's cpu/ram/storage from afterwards.
 */

/**
 * Parse `key: value` config text (as `vzdump/extractconfig` returns it) into a
 * record. Only the live section counts: a `[snapshot]` header ends it.
 */
export function parseGuestConfigText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) break;
    const m = line.match(/^([a-z][a-z0-9_.-]*):\s*(.*)$/i);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

/** Memory in MB from a `memory` value: a bare number or a property string (`current=N`). */
export function parseMemoryMb(value: string | undefined): number | null {
  if (value === undefined) return null;
  const m = /(?:^|,)(?:current=)?(\d+)(?:,|$)/.exec(value.trim());
  return m ? parseInt(m[1]!, 10) : null;
}

export interface GuestConfigSizes {
  /** vCPUs the guest gets; null for a container with no `cores` line (it may use every host core). */
  cpu: number | null;
  ram: number; // MB
  storage: number; // GB, root + data disks, as the row counts them
  /** A disk line with no `size=` — its real size can't be read from the config. */
  unsizedDisk: boolean;
}

const QEMU_DISK = /^(scsi|virtio|sata|ide)\d+$/;
const LXC_DISK = /^(rootfs|mp\d+)$/;

/** The CPU/RAM/disk a guest config describes, in the units a VirtualMachine row uses. */
export function guestConfigSizes(cfg: Record<string, string>, kind: 'qemu' | 'lxc'): GuestConfigSizes {
  const int = (v: string | undefined) => (v === undefined ? NaN : parseInt(v, 10));
  let cpu: number | null;
  if (kind === 'lxc') {
    const cores = int(cfg['cores']);
    cpu = Number.isFinite(cores) && cores > 0 ? cores : null;
  } else {
    // QEMU runs sockets × cores vCPUs, unless `vcpus` caps how many are online.
    const sockets = Math.max(1, int(cfg['sockets']) || 1);
    const cores = Math.max(1, int(cfg['cores']) || 1);
    const vcpus = int(cfg['vcpus']);
    cpu = Number.isFinite(vcpus) && vcpus > 0 ? vcpus : sockets * cores;
  }
  const ram = parseMemoryMb(cfg['memory']) ?? 512;

  let storage = 0;
  let unsizedDisk = false;
  for (const [key, raw] of Object.entries(cfg)) {
    const val = String(raw);
    if (kind === 'lxc' ? !LXC_DISK.test(key) : !QEMU_DISK.test(key)) continue;
    if (val.includes('media=cdrom') || val.includes('cloudinit')) continue;
    if (!/\bsize=/.test(val)) {
      unsizedDisk = true;
      continue;
    }
    storage += diskSizeGb(val);
  }
  return { cpu, ram, storage, unsizedDisk };
}

/** The `hostpciN` lines of a config, as raw values. */
export function pciLines(cfg: Record<string, string>): Array<{ key: string; value: string }> {
  return Object.entries(cfg)
    .filter(([k]) => /^hostpci\d+$/.test(k))
    .map(([key, value]) => ({ key, value: String(value) }));
}

/**
 * Config lines a tenant's guest must never carry: host devices (PCI, USB,
 * serial/parallel ports, container device nodes), host directories and shared
 * host memory (`virtiofsN`, `ivshmem`), raw host-level options (QEMU `args`, LXC
 * `lxc.*`), hook scripts (run on the host), and a privileged container.
 * ProxMate's passthrough model only knows PCI devices an admin attached through
 * an approved request — callers that allow those filter `hostpciN` out themselves.
 */
export function hostLevelKeys(cfg: Record<string, string>, kind: 'qemu' | 'lxc'): string[] {
  const out: string[] = [];
  for (const [key, raw] of Object.entries(cfg)) {
    const value = String(raw);
    if (key === 'hookscript') out.push(key);
    else if (kind === 'qemu') {
      if (/^hostpci\d+$/.test(key) || /^virtiofs\d+$/.test(key) || key === 'args' || key === 'ivshmem') out.push(key);
      else if (/^usb\d+$/.test(key) && !/^spice\b/.test(value)) out.push(key);
      else if (/^(serial|parallel)\d+$/.test(key) && value !== 'socket') out.push(key);
    } else if (/^dev\d+$/.test(key) || key.startsWith('lxc')) out.push(key);
  }
  if (kind === 'lxc' && cfg['unprivileged'] !== '1') out.push('unprivileged');
  return out;
}

// `vmstate` (a snapshot's saved RAM) is a volume too, named vm-<vmid>-state-<snapshot>.
const VOLUME_KEY = /^((ide|sata|scsi|virtio)\d+|efidisk0|tpmstate0|rootfs|mp\d+|unused\d+|vmstate)$/;

/**
 * The volume keys of a config whose volume is not this VMID's own. A volume is
 * owned when the last path component of its name is `vm-`, `subvol-` or
 * `base-<vmid>-…` (that covers every storage type's naming, and a linked clone's
 * `base-<template>/vm-<vmid>-…`). An empty cdrom (`none`) and a cdrom ISO
 * (`<storage>:iso/…`) are not volumes of any guest. Anything else — another
 * guest's volume, a host path — is foreign.
 */
export function foreignVolumeKeys(cfg: Record<string, string>, vmid: number): string[] {
  const ownedPrefixes = ['vm', 'subvol', 'base'].map((kind) => `${kind}-${vmid}-`);
  const out: string[] = [];
  for (const [key, raw] of Object.entries(cfg)) {
    if (!VOLUME_KEY.test(key)) continue;
    const value = String(raw);
    const volume = (value.split(',')[0] ?? '').replace(/^file=/, '');
    if (volume === 'none') continue;
    if (/media=cdrom/.test(value) && /^[^/:]+:iso\//.test(volume)) continue;
    const colon = volume.indexOf(':');
    const name = colon > 0 && !volume.startsWith('/') ? volume.slice(colon + 1) : '';
    const parts = name.split('/');
    const last = parts.pop() ?? '';
    // Directory-type storages (dir, NFS, CIFS, Gluster) file a volume under
    // `<vmid>/` — that directory, not just the file name, decides whose it is. (A
    // linked clone there is `<base>/<base file>/<vmid>/<file>`: the directory right
    // above the file is still the owner's.)
    const dir = parts.pop();
    const dirForeign = dir !== undefined && /^\d+$/.test(dir) && Number(dir) !== vmid;
    if (!ownedPrefixes.some((prefix) => last.startsWith(prefix)) || dirForeign) out.push(key);
  }
  return out;
}
