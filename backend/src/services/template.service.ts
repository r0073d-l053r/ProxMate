import crypto from 'node:crypto';
import type { Template, VirtualMachine } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { getConfig, setConfig } from './config.service.js';
import * as pve from './proxmox.service.js';
import { apiNodeSegment, apiGuestSegment } from '../lib/proxmox-path.js';
import { requireOurGuest, markTemplateGuest, templateGuestIdentity, nextVmId } from './vm.service.js';
import { notify } from './notify.service.js';

/** Published templates shown in the user-facing Template Store. */
export function listPublished(): Promise<Template[]> {
  return prisma.template.findMany({ where: { published: true }, orderBy: { createdAt: 'desc' } });
}

/** All registered templates (admin view). */
export function listAll(): Promise<Template[]> {
  return prisma.template.findMany({ orderBy: { createdAt: 'desc' } });
}

/** Proxmox templates that exist on the cluster but aren't registered in the store yet. */
export async function discover(): Promise<
  Array<{ vmid: number; node: string; name: string; diskGb: number; arch: pve.Arch }>
> {
  const [pveTemplates, registered, archMap] = await Promise.all([
    pve.getTemplates(),
    prisma.template.findMany(),
    pve.getNodeArchMap(),
  ]);
  const known = new Set(registered.map((t) => t.proxmoxVmId));
  return pveTemplates
    .filter((t) => !known.has(t.vmid))
    .map((t) => ({
      vmid: t.vmid,
      node: t.node,
      name: t.name,
      diskGb: t.maxdisk ? Math.round(t.maxdisk / 1024 / 1024 / 1024) : 0,
      // A template on an arm64 node is an arm64 template (cross-arch templates
      // aren't useful); fall back to amd64 when the node's arch is undetectable.
      arch: archMap.get(t.node) === 'arm64' ? 'arm64' : 'amd64',
    }));
}

export interface RegisterTemplateInput {
  proxmoxVmId: number;
  node: string;
  name: string;
  description?: string;
  os?: string;
  diskGb?: number;
  notes?: string;
  cloudInit?: boolean;
  arch?: pve.Arch;
  sourceUrl?: string; // cloud image URL, so the store can rebuild a fresh template
  /**
   * Whether `qemu-guest-agent` is baked into the image. Only the cloud-image builder
   * knows this, because it proves it by booting the image and waiting for a ping.
   * Left `undefined` by every other path (a hand-registered cluster template could
   * have it or not, and `agent: enabled=1` in the config proves only that the virtio
   * port exists, not that the package is installed) — undefined means "unknown", and
   * an update never overwrites a known value with it.
   */
  guestAgent?: boolean | null;
}

/** Register a Proxmox template into the store (or update an existing registration). */
export async function register(input: RegisterTemplateInput): Promise<Template> {
  // Trust the disk size from Proxmox if the caller didn't supply one.
  let diskGb = input.diskGb ?? 0;
  if (!diskGb) {
    const found = (await pve.getTemplates()).find((t) => t.vmid === input.proxmoxVmId);
    if (found?.maxdisk) diskGb = Math.round(found.maxdisk / 1024 / 1024 / 1024);
  }

  // Auto-detect cloud-init capability and guest arch when the caller didn't
  // assert them (host-made templates published via "Add from cluster"). A single
  // config read covers both.
  let cloudInit = input.cloudInit;
  let arch: pve.Arch | undefined = input.arch;
  if (cloudInit === undefined || arch === undefined) {
    try {
      const cfg = await pve.getVmConfig(input.node, input.proxmoxVmId);
      if (cloudInit === undefined) cloudInit = pve.isCloudInitTemplate(cfg);
      if (arch === undefined) arch = (cfg as { arch?: string }).arch === 'aarch64' ? 'arm64' : 'amd64';
    } catch {
      if (cloudInit === undefined) cloudInit = false;
      if (arch === undefined) arch = 'amd64';
    }
  }

  const template = await prisma.template.upsert({
    where: { proxmoxVmId: input.proxmoxVmId },
    update: {
      name: input.name,
      description: input.description ?? null,
      os: input.os ?? null,
      arch: arch ?? null,
      proxmoxNode: input.node,
      diskGb,
      cloudInit,
      published: true,
      // Only touch notes when the caller supplied them, so re-registering
      // doesn't silently wipe an admin's saved credentials.
      ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
      // Same rule: re-registering from a path that cannot know must not erase a
      // measurement the builder made.
      ...(input.guestAgent !== undefined ? { guestAgent: input.guestAgent } : {}),
    },
    create: {
      name: input.name,
      description: input.description ?? null,
      os: input.os ?? null,
      arch: arch ?? null,
      proxmoxVmId: input.proxmoxVmId,
      proxmoxNode: input.node,
      diskGb,
      cloudInit,
      notes: input.notes ?? null,
      sourceUrl: input.sourceUrl ?? null,
      guestAgent: input.guestAgent ?? null,
    },
  });
  // Tag the template's guest so it reads as no machine's (best-effort; the
  // scheduled backfill retries a tag that couldn't be written now).
  await markTemplateGuest(template).catch((err) =>
    console.warn(`[template] could not tag template ${template.proxmoxVmId}: ${pve.pveMessage(err)}`),
  );
  return template;
}

/** Admin: edit a template's notes, description, and/or custom icon. */
export async function updateTemplate(
  id: string,
  data: { notes?: string | null; description?: string | null; icon?: string | null },
): Promise<Template> {
  return prisma.template.update({
    where: { id },
    data: {
      ...(data.notes !== undefined ? { notes: data.notes || null } : {}),
      ...(data.description !== undefined ? { description: data.description || null } : {}),
      ...(data.icon !== undefined ? { icon: data.icon || null } : {}),
    },
  });
}

/**
 * Remove a template from the store AND delete the underlying Proxmox template VM.
 * Tolerates the Proxmox template already being gone (still cleans up the row).
 * Re-throws other Proxmox errors — notably "still has linked clones": ProxMate
 * deploys are linked clones, so a template can't be deleted while VMs cloned from
 * it exist. In that case the store row is kept so the store stays in sync.
 */
export async function unregister(id: string): Promise<void> {
  const template = await prisma.template.findUnique({ where: { id } });
  if (!template) return;

  const client = await pve.getClient();
  // Only a guest that still carries this template's tag is deleted. When the
  // guest can't be checked the row is kept, so the delete can be retried.
  const identity = await templateGuestIdentity(template, client);
  if (identity === 'ours') {
    try {
      await pve.deleteVm(template.proxmoxNode, template.proxmoxVmId, client);
    } catch (err) {
      const msg = pve.pveMessage(err);
      if (!/does not exist|not found|no such/i.test(msg)) throw err;
    }
  } else if (identity === 'other') {
    await reportTemplateGuestLeft(template, 'removed from the store');
  }

  await prisma.template.delete({ where: { id } });
}

/**
 * The guest at a template's old VMID doesn't carry that template's tag (an
 * untagged template from before ownership tags, or a VMID Proxmox has since given
 * to another guest), so it was left alone. Tell the admins, who can check it and
 * delete it in Proxmox if it is the old template.
 */
async function reportTemplateGuestLeft(
  template: { id: string; name?: string; proxmoxNode: string; proxmoxVmId: number },
  what: string,
): Promise<void> {
  const label = template.name ? `"${template.name}"` : template.id;
  console.warn(
    `[template] ${label} ${what}: guest ${template.proxmoxVmId} on ${template.proxmoxNode} is not tagged as this template — left in place`,
  );
  await notify({
    event: 'vm.error',
    title: `Template ${label}: Proxmox guest left in place`,
    message:
      `Template ${label} was ${what}, but the Proxmox guest at VMID ${template.proxmoxVmId} on ${template.proxmoxNode} ` +
      `isn't tagged as this template, so ProxMate didn't delete it. Check it in Proxmox and delete it there if it is the old template.`,
  }).catch(() => undefined);
}

/**
 * Convert an existing ProxMate VM into a template and register it in the store.
 * The VM is stopped, converted on Proxmox, removed from the VM list, and added
 * as a template.
 */
export async function convertVmToTemplate(
  vm: VirtualMachine,
  meta: { name: string; description?: string; os?: string },
): Promise<Template> {
  const client = await pve.getClient();
  // The guest at the VMID becomes a shared template — only ever this row's own.
  vm = await requireOurGuest(vm, { client });
  // A template's clones would each inherit its `hostpciN` lines, i.e. passthrough
  // that was approved for this one VM only.
  const cfg = await pve.getVmConfig(vm.proxmoxNode, vm.proxmoxVmId, client);
  if (vm.hasPassthrough || Object.keys(cfg).some((k) => /^hostpci\d+$/.test(k))) {
    throw new Error('A VM with PCI/GPU passthrough can’t be converted to a template. Detach the device first.');
  }

  // Templates must be stopped before conversion.
  try {
    const status = await pve.getVmStatus(vm.proxmoxNode, vm.proxmoxVmId, client);
    if (status.status !== 'stopped') {
      const upid = await pve.stopVm(vm.proxmoxNode, vm.proxmoxVmId, client);
      await pve.waitForTask(vm.proxmoxNode, upid, client);
    }
  } catch {
    /* best effort — proceed to convert */
  }

  await pve.convertToTemplate(vm.proxmoxNode, vm.proxmoxVmId, client);

  // It's no longer a usable VM — move the record into the template store.
  // Its IDE credential rows (keyed by VM id, no relation) go with it.
  await prisma.$transaction([
    prisma.virtualMachine.delete({ where: { id: vm.id } }),
    prisma.ideGuestSecret.deleteMany({ where: { vmId: vm.id } }),
    prisma.ideGatewayToken.deleteMany({ where: { vmId: vm.id } }),
  ]);
  return register({
    proxmoxVmId: vm.proxmoxVmId,
    node: vm.proxmoxNode,
    name: meta.name,
    description: meta.description,
    os: meta.os ?? vm.os,
    diskGb: vm.storage,
  });
}

// ─── Cloud-init images ────────────────────────────────────────

export interface CuratedImage {
  id: string;
  label: string;
  url: string;
  os: string;
  defaultUser: string;
}

/**
 * Vetted cloud images (genericcloud/cloudimg, all qcow2 format) the admin can
 * one-click add. Every URL was confirmed to resolve. Most use a stable
 * `latest`/`current` path; Fedora and Oracle pin a specific build (their
 * projects publish no "latest" symlink), so those two may need a version bump
 * over time — the custom-URL field covers anything not listed here.
 */
export const CURATED_IMAGES: CuratedImage[] = [
  // ─── Debian ───
  {
    id: 'debian-13',
    label: 'Debian 13 (Trixie)',
    url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2',
    os: 'Debian 13',
    defaultUser: 'debian',
  },
  {
    id: 'debian-12',
    label: 'Debian 12 (Bookworm)',
    url: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2',
    os: 'Debian 12',
    defaultUser: 'debian',
  },
  {
    id: 'debian-11',
    label: 'Debian 11 (Bullseye)',
    url: 'https://cloud.debian.org/images/cloud/bullseye/latest/debian-11-genericcloud-amd64.qcow2',
    os: 'Debian 11',
    defaultUser: 'debian',
  },
  // ─── Ubuntu ───
  {
    id: 'ubuntu-24.04',
    label: 'Ubuntu 24.04 LTS (Noble)',
    url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img',
    os: 'Ubuntu 24.04',
    defaultUser: 'ubuntu',
  },
  {
    id: 'ubuntu-22.04',
    label: 'Ubuntu 22.04 LTS (Jammy)',
    url: 'https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img',
    os: 'Ubuntu 22.04',
    defaultUser: 'ubuntu',
  },
  {
    id: 'ubuntu-20.04',
    label: 'Ubuntu 20.04 LTS (Focal)',
    url: 'https://cloud-images.ubuntu.com/focal/current/focal-server-cloudimg-amd64.img',
    os: 'Ubuntu 20.04',
    defaultUser: 'ubuntu',
  },
  // ─── Fedora ───
  {
    id: 'fedora-42',
    label: 'Fedora 42',
    url: 'https://download.fedoraproject.org/pub/fedora/linux/releases/42/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-42-1.1.x86_64.qcow2',
    os: 'Fedora 42',
    defaultUser: 'fedora',
  },
  // ─── RHEL family (AlmaLinux / Rocky / CentOS Stream / Oracle) ───
  {
    id: 'almalinux-9',
    label: 'AlmaLinux 9',
    url: 'https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2',
    os: 'AlmaLinux 9',
    defaultUser: 'almalinux',
  },
  {
    id: 'almalinux-8',
    label: 'AlmaLinux 8',
    url: 'https://repo.almalinux.org/almalinux/8/cloud/x86_64/images/AlmaLinux-8-GenericCloud-latest.x86_64.qcow2',
    os: 'AlmaLinux 8',
    defaultUser: 'almalinux',
  },
  {
    id: 'rocky-9',
    label: 'Rocky Linux 9',
    url: 'https://download.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud-Base.latest.x86_64.qcow2',
    os: 'Rocky Linux 9',
    defaultUser: 'rocky',
  },
  {
    id: 'rocky-8',
    label: 'Rocky Linux 8',
    url: 'https://download.rockylinux.org/pub/rocky/8/images/x86_64/Rocky-8-GenericCloud-Base.latest.x86_64.qcow2',
    os: 'Rocky Linux 8',
    defaultUser: 'rocky',
  },
  {
    id: 'centos-stream-10',
    label: 'CentOS Stream 10',
    url: 'https://cloud.centos.org/centos/10-stream/x86_64/images/CentOS-Stream-GenericCloud-10-latest.x86_64.qcow2',
    os: 'CentOS Stream 10',
    defaultUser: 'cloud-user',
  },
  {
    id: 'centos-stream-9',
    label: 'CentOS Stream 9',
    url: 'https://cloud.centos.org/centos/9-stream/x86_64/images/CentOS-Stream-GenericCloud-9-latest.x86_64.qcow2',
    os: 'CentOS Stream 9',
    defaultUser: 'cloud-user',
  },
  {
    id: 'oracle-9',
    label: 'Oracle Linux 9',
    url: 'https://yum.oracle.com/templates/OracleLinux/OL9/u5/x86_64/OL9U5_x86_64-kvm-b259.qcow2',
    os: 'Oracle Linux 9',
    defaultUser: 'cloud-user',
  },
  // ─── Others ───
  {
    id: 'opensuse-leap-15.6',
    label: 'openSUSE Leap 15.6',
    url: 'https://download.opensuse.org/distribution/leap/15.6/appliances/openSUSE-Leap-15.6-Minimal-VM.x86_64-Cloud.qcow2',
    os: 'openSUSE Leap 15.6',
    defaultUser: 'opensuse',
  },
  {
    id: 'arch',
    label: 'Arch Linux',
    url: 'https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2',
    os: 'Arch Linux',
    defaultUser: 'arch',
  },
  // ─── ARM64 (aarch64) — for ARM nodes (e.g. Raspberry Pi running the Proxmox ARM port) ───
  {
    id: 'debian-13-arm64',
    label: 'Debian 13 (Trixie) · ARM64',
    url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-arm64.qcow2',
    os: 'Debian 13',
    defaultUser: 'debian',
  },
  {
    id: 'debian-12-arm64',
    label: 'Debian 12 (Bookworm) · ARM64',
    url: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-arm64.qcow2',
    os: 'Debian 12',
    defaultUser: 'debian',
  },
  {
    id: 'ubuntu-24.04-arm64',
    label: 'Ubuntu 24.04 LTS (Noble) · ARM64',
    url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-arm64.img',
    os: 'Ubuntu 24.04',
    defaultUser: 'ubuntu',
  },
  {
    id: 'ubuntu-22.04-arm64',
    label: 'Ubuntu 22.04 LTS (Jammy) · ARM64',
    url: 'https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-arm64.img',
    os: 'Ubuntu 22.04',
    defaultUser: 'ubuntu',
  },
];

/** Infer guest arch from a cloud-image filename (they encode amd64/arm64/aarch64). */
export function archFromImageUrl(url: string): pve.Arch {
  return /(?:arm64|aarch64)/i.test(url) ? 'arm64' : 'amd64';
}

/** Curated images with their arch resolved from the URL (for the admin picker). */
export function curatedImagesWithArch(): Array<CuratedImage & { arch: pve.Arch }> {
  return CURATED_IMAGES.map((i) => ({ ...i, arch: archFromImageUrl(i.url) }));
}

export interface AddCloudImageInput {
  name: string;
  imageUrl: string;
  os?: string;
  description?: string;
  node?: string;
  arch?: pve.Arch;
}

/** How long to wait for the guest agent to answer during a bake before giving up. */
const BAKE_AGENT_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * Install `qemu-guest-agent` INTO a freshly-imported cloud image, by booting it once.
 *
 * Why this has to exist: ProxMate applies a cloud-init login password in-guest through
 * the agent, never as `cipassword` — which would leave the crypt hash on the seed drive
 * and in `/var/lib/cloud`, both readable by the tenant for the life of the VM. So a
 * template without the agent cannot serve a password-only deploy. And the importer
 * converts a downloaded image straight to a template **without ever booting it**, so
 * there was no point at which a package could be installed: every template built
 * through the UI shipped agentless.
 *
 * Returns `true` when the agent answered (proof it installed AND runs), `false` when
 * the bake ran and it never did, `null` when the bake could not be attempted at all.
 *
 * **It never throws, and never fails the build.** A cluster with no egress cannot
 * install anything on first boot, and that is precisely the deployment most likely to
 * need a working template. Refusing to build one would repeat, one layer down, the
 * mistake of letting an optional extra kill a working operation. The outcome is
 * recorded on the template instead, so an admin can see which of their templates will
 * support password deploys before a tenant discovers it the hard way.
 */
async function bakeGuestAgent(
  node: string,
  vmid: number,
  client: Awaited<ReturnType<typeof pve.getClient>>,
): Promise<boolean | null> {
  // The bake needs to run a command in the guest, which means cloud-init user-data,
  // which means a writable snippet storage. Without one there is nothing to attempt.
  const snippet = await pve.ensureCloudInitSnippet(['guest-agent']).catch(() => null);
  if (!snippet) {
    console.warn(
      `[template] no writable snippet storage (SNIPPET_DIR / SNIPPET_STORAGE) — cannot bake ` +
        `qemu-guest-agent into template ${vmid}. Password-only deploys from it will not work ` +
        'unless the image already ships the agent.',
    );
    return null;
  }

  let answered = false;
  try {
    // DHCP on the admin's configured bridge, deliberately: baking on some other network
    // would make the template's provenance a lie and could cross an isolation boundary.
    // If that bridge has no egress the bake fails, which is the honest answer.
    await client.put(
      `/nodes/${apiNodeSegment(node)}/qemu/${apiGuestSegment(vmid)}/config`,
      new URLSearchParams({ cicustom: `user=${snippet}`, ipconfig0: 'ip=dhcp', agent: 'enabled=1' }),
    );
    await pve.waitForTask(node, await pve.startVm(node, vmid, client), client);

    const deadline = Date.now() + BAKE_AGENT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10_000));
      if (await pve.guestAgentPing(node, vmid, client).catch(() => false)) {
        answered = true;
        break;
      }
    }

    if (answered) {
      // Non-optional. Without it the image carries THIS boot's cached user-data and
      // instance state into every clone ever made from it.
      await pve
        .guestExecOutput(node, vmid, ['/usr/bin/cloud-init', 'clean', '--logs', '--seed'], client)
        .catch(() => undefined);
      // ...and `cloud-init clean` does NOT touch the systemd journal, so without this the
      // image also carries THIS boot's journal — the build VM's DHCP lease, hostname and
      // package installs — into every clone. Observed live on 2026-08-11: a freshly deployed
      // guest's journal held the bake VM's address from two hours earlier. Nothing secret is
      // in it today (the bake runs with no password and no SSH key), so this is hygiene
      // rather than a security fix — done because build detail should not reach tenants, and
      // because the bake may later do more than install one package.
      //
      // machine-id is truncated rather than deleted: systemd regenerates a truncated one on
      // next boot, whereas a MISSING /etc/machine-id makes some images fail early boot. A
      // shared machine-id across clones also breaks DHCP on networks that key leases off it.
      await pve
        .guestExecOutput(
          node,
          vmid,
          [
            '/bin/sh',
            '-c',
            'journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-time=1s >/dev/null 2>&1; ' +
              'rm -rf /var/log/journal/* /run/log/journal/* 2>/dev/null; ' +
              'find /var/log -type f -name "*.log" -exec truncate -s 0 {} + 2>/dev/null; ' +
              ': > /var/log/wtmp 2>/dev/null; : > /var/log/btmp 2>/dev/null; ' +
              ': > /etc/machine-id 2>/dev/null; ' +
              'sync',
          ],
          client,
        )
        .catch(() => undefined);
    } else {
      console.warn(
        `[template] the guest agent never answered while baking template ${vmid} — the image ` +
          'could not install it (usually no egress from the configured bridge). The template is ' +
          'still usable, but a password-only deploy from it will leave the tenant unable to log in.',
      );
    }
  } catch (err) {
    console.warn(`[template] guest-agent bake for ${vmid} failed: ${pve.pveMessage(err)}`);
  } finally {
    // Always leave a clean, stopped VM behind, whatever happened above — this runs
    // immediately before convertToTemplate, so anything left here is permanent.
    await pve.shutdownVm(node, vmid, client).catch(() => undefined);
    if (!(await waitForStopped(node, vmid, client))) {
      await pve.stopVm(node, vmid, client).catch(() => undefined);
      await waitForStopped(node, vmid, client);
    }
    // Strip the bake-only config so clones are configured by the deploy path alone.
    await pve.deleteVmConfigKeys(node, vmid, ['cicustom', 'ipconfig0'], client).catch(() => undefined);
  }
  return answered;
}

/** Poll until the guest reports stopped. False if it hasn't within ~2 minutes. */
async function waitForStopped(
  node: string,
  vmid: number,
  client: Awaited<ReturnType<typeof pve.getClient>>,
): Promise<boolean> {
  for (let i = 0; i < 24; i++) {
    const st = await pve.getVmStatus(node, vmid, client).catch(() => null);
    if (st?.status === 'stopped') return true;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return false;
}

/**
 * Core cloud-image import, shared by {@link addCloudImage} and
 * {@link refreshTemplate}: download the image → import it as a VM disk + attach a
 * cloud-init drive → convert to a template. Returns the new template VMID, its
 * node, disk size and arch. Does NOT register a store row (callers decide whether
 * to create one or repoint an existing one). Cleans up its own artifacts on
 * failure. Long-running (the image download is hundreds of MB).
 */
async function buildCloudTemplateVm(opts: {
  name: string;
  imageUrl: string;
  node?: string;
  arch?: pve.Arch;
}): Promise<{ node: string; vmid: number; diskGb: number; arch: pve.Arch; guestAgent: boolean | null }> {
  const client = await pve.getClient();
  const diskStorage = await getConfig('default_storage');
  const bridge = await getConfig('default_bridge');
  if (!diskStorage || !bridge) {
    throw new Error('Server defaults are not configured — finish setup first');
  }

  // Arch comes from the image filename unless pinned; the build node (where the
  // template — and its full clones — live) must match it.
  const arch = opts.arch ?? archFromImageUrl(opts.imageUrl);
  const node =
    opts.node ?? (await pve.pickBestNode({ cpu: 1, ramMb: 1024, storageGb: 4 }, diskStorage, client, undefined, arch));

  const importStorages = await pve.getImportStorages(node, client);
  if (importStorages.length === 0) {
    throw new Error(`No storage on "${node}" accepts disk images (enable the "import" content type on a directory storage).`);
  }
  const isoStorage = (await getConfig('iso_storage')) ?? '';
  const importStorage = importStorages.includes(isoStorage) ? isoStorage : importStorages[0]!;

  const safeName = opts.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').replace(/-$/, '').slice(0, 40) || 'cloud-image';
  const filename = `${safeName}-${Date.now()}.qcow2`;
  const importFrom = `${importStorage}:import/${filename}`;

  const dlUpid = await pve.downloadUrlToStorage(node, importStorage, { url: opts.imageUrl, filename }, client);
  await pve.waitForTask(node, dlUpid, client, 900_000);

  // Take the VMID only now: nothing occupies it until the create below, so taking
  // it before a download of up to 15 minutes would leave it free for any other
  // provision to claim in the meantime.
  let vmid = 0;
  // Set once Proxmox has accepted OUR create for this VMID. Only then may whatever
  // sits at the VMID be ours to clean up — if the create itself was refused (e.g. the
  // id was taken after all), that guest belongs to someone else. Even then the
  // guest is only deleted when it carries this build's tag (see buildGuestIsOurs).
  let created = false;
  const buildTag = `proxmate-build-${crypto.randomUUID().slice(0, 8)}`;
  try {
    vmid = await nextVmId(client);
    const createUpid = await pve.createCloudInitVm(
      { node, vmid, name: safeName, importFrom, diskStorage, bridge, tags: buildTag, pool: await pve.getGuestPool() },
      client,
    );
    created = true;
    await pve.waitForTask(node, createUpid, client, 600_000);
    const diskGb = pve.primaryDiskSizeGb(await pve.getVmConfig(node, vmid, client));
    // Bake the agent in BEFORE converting: a template cannot be booted, and the Proxmox
    // API offers no other way to get a package inside an image.
    const guestAgent = await bakeGuestAgent(node, vmid, client);
    await pve.convertToTemplate(node, vmid, client);
    await pve.deleteStorageVolume(node, importFrom, client).catch(() => {}); // image no longer needed
    return { node, vmid, diskGb, arch, guestAgent };
  } catch (err) {
    await pve.deleteStorageVolume(node, importFrom, client).catch(() => {});
    if (created && (await buildGuestIsOurs(node, vmid, buildTag, client))) {
      await pve.deleteVm(node, vmid, client).catch(() => {});
    }
    throw err;
  }
}

/** Whether the guest at `vmid` is the one this build created (it carries the build's tag). */
async function buildGuestIsOurs(
  node: string,
  vmid: number,
  buildTag: string,
  client: Awaited<ReturnType<typeof pve.getClient>>,
): Promise<boolean> {
  try {
    const cfg = await pve.getVmConfig(node, vmid, client);
    return (cfg['tags'] ?? '').split(/[;,\s]+/).includes(buildTag);
  } catch {
    return false; // gone, or can't be read: nothing of ours to remove
  }
}

/**
 * Build a cloud-init template from a cloud image and register it in the store
 * (flagged `cloudInit`), remembering the source URL so it can be refreshed later.
 */
export async function addCloudImage(input: AddCloudImageInput): Promise<Template> {
  const built = await buildCloudTemplateVm({ name: input.name, imageUrl: input.imageUrl, node: input.node, arch: input.arch });
  return register({
    proxmoxVmId: built.vmid,
    node: built.node,
    name: input.name,
    description: input.description,
    os: input.os,
    diskGb: built.diskGb,
    cloudInit: true,
    arch: built.arch,
    sourceUrl: input.imageUrl,
    guestAgent: built.guestAgent,
  });
}

/**
 * Rebuild a cloud-image template from its remembered source URL so new deploys
 * start from a freshly-downloaded (patched) base. Builds a NEW template VM, then
 * repoints the SAME store row at it (keeping its id/name/notes/icon so deploy
 * links and admin edits survive), and deletes the old Proxmox template VM. Safe
 * because cloud-init templates are FULL-cloned on deploy — the old template has
 * no linked clones depending on it. Admin-only.
 */
export async function refreshTemplate(id: string): Promise<Template> {
  const tpl = await prisma.template.findUnique({ where: { id } });
  if (!tpl) throw new Error('Template not found');
  if (!tpl.cloudInit || !tpl.sourceUrl) {
    throw new Error('Only cloud-image templates built from a URL can be refreshed');
  }

  const built = await buildCloudTemplateVm({
    name: tpl.name,
    imageUrl: tpl.sourceUrl,
    arch: (tpl.arch as pve.Arch | null) ?? undefined,
  });

  const oldVmid = tpl.proxmoxVmId;
  const oldNode = tpl.proxmoxNode;

  // Repoint the store row at the new template VM (same id → deploy links hold).
  const updated = await prisma.template.update({
    where: { id },
    data: {
      proxmoxVmId: built.vmid,
      proxmoxNode: built.node,
      diskGb: built.diskGb,
      arch: built.arch,
      // Re-measured on every refresh: a rebuild from a newer image can gain or lose it.
      guestAgent: built.guestAgent,
      refreshedAt: new Date(),
    },
  });

  // Tag the new template guest (best-effort; the scheduled backfill retries).
  const client = await pve.getClient();
  await markTemplateGuest(updated, client).catch((err) =>
    console.warn(`[template] could not tag template ${updated.proxmoxVmId}: ${pve.pveMessage(err)}`),
  );

  // The old template VM is now unreferenced (cloud images are full-cloned) — remove
  // it, but only while the guest at that VMID is still this template.
  const old = { id: tpl.id, name: tpl.name, proxmoxNode: oldNode, proxmoxVmId: oldVmid };
  const oldIdentity = await templateGuestIdentity(old, client).catch((e) => {
    console.warn('[template] could not check the old template guest:', pve.pveMessage(e));
    return null;
  });
  if (oldIdentity === 'ours') {
    await pve.deleteVm(oldNode, oldVmid, client).catch((e) => console.warn('[template] old template cleanup failed:', e));
  } else if (oldIdentity === 'other') {
    await reportTemplateGuestLeft(old, 'refreshed');
  }

  return updated;
}

/** Refresh every refreshable cloud-image template (scheduled monthly job). Best-effort. */
export async function refreshAllTemplates(): Promise<{ refreshed: number; failed: number }> {
  const templates = await prisma.template.findMany({ where: { cloudInit: true, NOT: { sourceUrl: null } } });
  let refreshed = 0;
  let failed = 0;
  for (const t of templates) {
    try {
      await refreshTemplate(t.id);
      refreshed += 1;
    } catch (e) {
      failed += 1;
      console.warn(`[template] refresh of "${t.name}" failed:`, e);
    }
  }
  return { refreshed, failed };
}

// ─── Cloud-init "extras" support (install Docker / Tailscale snippets) ─

/** The storage we use for snippets (the ISO storage is a directory). */
export async function getSnippetStorage(): Promise<string> {
  return (await getConfig('iso_storage')) ?? 'local';
}

// ── Admin-configurable cloud-init feature selection ──
// Which catalog features are OFFERED to tenants (checkboxes) and which are
// ALWAYS-ON (installed on every VM) are admin choices, not hardcoded — so any
// deployment can shape its own defaults.

const catalogIds = () => new Set(pve.CLOUD_INIT_CATALOG.map((f) => f.id));

/** Feature ids offered to tenants as checkboxes (config; default = the app features). */
export async function getOfferedFeatureIds(): Promise<string[]> {
  const known = catalogIds();
  const raw = await getConfig('cloudinit_offered');
  if (raw) {
    try {
      return (JSON.parse(raw) as string[]).filter((id) => known.has(id));
    } catch {
      /* fall back to default */
    }
  }
  return pve.DEFAULT_OFFERED_IDS.filter((id) => known.has(id));
}

/** Feature ids installed on EVERY cloud-init VM (config; default = none). */
export async function getBaseFeatureIds(): Promise<string[]> {
  const raw = await getConfig('cloudinit_base');
  if (!raw) return [];
  const known = catalogIds();
  try {
    return (JSON.parse(raw) as string[]).filter((id) => known.has(id));
  } catch {
    return [];
  }
}

/** Save the admin's offered + always-on-base selections (validated to the catalog). */
export async function setCloudInitConfig(offered: string[], base: string[]): Promise<void> {
  const known = catalogIds();
  const clean = (ids: string[]) => [...new Set(ids.filter((id) => known.has(id)))];
  await setConfig('cloudinit_offered', JSON.stringify(clean(offered)));
  await setConfig('cloudinit_base', JSON.stringify(clean(base)));
}

/** The full catalog (id/label/hint) + the admin's current offered/base selection + the recommended base. */
export async function getCloudInitConfig(): Promise<{
  catalog: Array<{ id: string; label: string; hint: string }>;
  offered: string[];
  base: string[];
  recommendedBase: string[];
}> {
  return {
    catalog: pve.CLOUD_INIT_CATALOG.map((f) => ({ id: f.id, label: f.label, hint: f.hint })),
    offered: await getOfferedFeatureIds(),
    base: await getBaseFeatureIds(),
    recommendedBase: pve.RECOMMENDED_BASE_IDS,
  };
}

/** Non-empty combinations of the given feature ids (all combos ≤8 ids, else singles). */
function featureCombos(ids: string[]): string[][] {
  if (ids.length > 8) return ids.map((id) => [id]); // 2ⁿ blows up past this — singles only
  const out: string[][] = [];
  for (let mask = 1; mask < 1 << ids.length; mask++) {
    out.push(ids.filter((_, i) => mask & (1 << i)));
  }
  return out;
}

export interface CloudInitBundle {
  features: string[];
  label: string; // e.g. "Docker + Tailscale"
  file: string;
  volid: string;
  content: string;
  command: string; // one-liner the admin runs on each node
  nodesReady: string[];
}

export interface CloudInitExtras {
  storage: string;
  snippetsEnabled: boolean;
  /** Automatic on-demand snippet writing is active — nothing to hand-place. */
  onDemand: boolean;
  /** The tenant-offered options (checkboxes), i.e. the catalog filtered to `offered`. */
  features: Array<{ id: string; label: string; hint: string }>;
  /** Always-on base installed on every VM (the catalog filtered to `baseSelected`). */
  base: Array<{ id: string; label: string }>;
  /** The full catalog + the admin's current selections, for the offered/base toggles. */
  catalog: Array<{ id: string; label: string; hint: string }>;
  offered: string[];
  baseSelected: string[];
  recommendedBase: string[];
  bundles: CloudInitBundle[]; // combos of the OFFERED features (searchable picker)
}

/**
 * Admin view of cloud-init snippets. The snippet picker (bundles) is available in
 * BOTH modes — for manual placement in the fallback, and as reference/override in
 * on-demand mode. Performance: bundle *content* is pure/cheap, and node readiness
 * is computed with ONE snippet listing per node (matched in-memory), not a Proxmox
 * call per combo — and only in manual mode.
 */
export async function getCloudInitExtras(): Promise<CloudInitExtras> {
  const onDemandCfg = pve.snippetWriteConfig();
  const onDemand = !!onDemandCfg;
  const offeredIds = await getOfferedFeatureIds();
  const baseIds = await getBaseFeatureIds();
  const catalog = pve.CLOUD_INIT_CATALOG.map((f) => ({ id: f.id, label: f.label, hint: f.hint }));
  const features = catalog.filter((f) => offeredIds.includes(f.id));
  const base = pve.CLOUD_INIT_CATALOG.filter((f) => baseIds.includes(f.id)).map((f) => ({ id: f.id, label: f.label }));

  const client = await pve.getClient();
  const storage = onDemand ? onDemandCfg!.storage : await getSnippetStorage();
  const sres = await client.get<{ data: Array<{ storage: string; content?: string; path?: string }> }>('/storage');
  const s = sres.data.data.find((x) => x.storage === storage);
  const snippetsEnabled = onDemand || (s?.content ?? '').split(',').includes('snippets');
  const dir = `${s?.path ?? '/var/lib/vz'}/snippets`;

  // Node readiness matters only for manual placement — compute it (one listing per
  // node, matched in-memory) only in the fallback; on-demand writes on the fly.
  const placed: Record<string, Set<string>> = {};
  if (!onDemand && snippetsEnabled) {
    const cr = await client.get<{ data: Array<{ type: string; status?: string; node?: string }> }>('/cluster/resources');
    const nodeNames = cr.data.data.filter((i) => i.type === 'node' && i.status === 'online' && i.node).map((i) => i.node!);
    await Promise.all(
      nodeNames.map(async (node) => {
        try {
          const r = await client.get<{ data: Array<{ volid: string }> }>(
            `/nodes/${node}/storage/${storage}/content?content=snippets`,
          );
          placed[node] = new Set(r.data.data.map((x) => x.volid.split('/').pop()!));
        } catch {
          placed[node] = new Set();
        }
      }),
    );
  }

  const featLabel = (id: string) =>
    (pve.CLOUD_INIT_CATALOG.find((f) => f.id === id)?.label ?? id).replace(/^Install /, '');

  const bundles: CloudInitBundle[] = featureCombos(offeredIds).map((combo) => {
    const file = pve.cloudInitSnippetFile(combo);
    const content = pve.cloudInitSnippetContent(combo);
    return {
      features: [...combo].sort(),
      label: [...combo].sort().map(featLabel).join(' + '),
      file,
      volid: `${storage}:snippets/${file}`,
      content,
      command: `mkdir -p ${dir} && cat > ${dir}/${file} <<'EOF'\n${content}EOF`,
      nodesReady: onDemand ? [] : Object.keys(placed).filter((node) => placed[node]!.has(file)),
    };
  });

  return {
    storage,
    snippetsEnabled,
    onDemand,
    features,
    base,
    catalog,
    offered: offeredIds,
    baseSelected: baseIds,
    recommendedBase: pve.RECOMMENDED_BASE_IDS,
    bundles,
  };
}

export interface CloudInitStatus {
  snippetsEnabled: boolean;
  /** Automatic on-demand snippet writing is active — every offered feature is
   *  available on every node (ProxMate writes the combo at deploy), so the wizard
   *  must NOT gate on `nodes`. */
  onDemand: boolean;
  features: Array<{ id: string; label: string; hint: string }>;
  nodes: Record<string, string[]>; // node → present ProxMate snippet filenames (manual mode only)
  /** Always-on base installed on every cloud-init VM (empty unless on-demand writing is configured). */
  base: Array<{ id: string; label: string }>;
}

/** Lightweight (wizard): the features + which ProxMate snippet files are present on each node. */
export async function cloudInitStatus(): Promise<CloudInitStatus> {
  const onDemand = !!pve.snippetWriteConfig();
  const offeredIds = await getOfferedFeatureIds();
  const features = pve.CLOUD_INIT_CATALOG
    .filter((f) => offeredIds.includes(f.id))
    .map((f) => ({ id: f.id, label: f.label, hint: f.hint }));
  // The always-on base only applies when on-demand snippet writing is configured.
  const baseIds = onDemand ? await getBaseFeatureIds() : [];
  const base = pve.CLOUD_INIT_CATALOG.filter((f) => baseIds.includes(f.id)).map((f) => ({ id: f.id, label: f.label }));

  // On-demand: ProxMate writes the exact combo snippet at deploy time, so every
  // offered feature is deployable on every node — there is no per-node readiness to
  // compute (and nothing is pre-placed to list). Short-circuit before any storage/
  // node listing.
  if (onDemand) return { snippetsEnabled: true, onDemand: true, features, nodes: {}, base };

  const client = await pve.getClient();
  const storage = await getSnippetStorage();
  const sres = await client.get<{ data: Array<{ storage: string; content?: string }> }>('/storage');
  const snippetsEnabled = (sres.data.data.find((x) => x.storage === storage)?.content ?? '').split(',').includes('snippets');
  if (!snippetsEnabled) return { snippetsEnabled: false, onDemand: false, features, nodes: {}, base };

  const cr = await client.get<{ data: Array<{ type: string; status?: string; node?: string }> }>('/cluster/resources');
  const nodeNames = cr.data.data.filter((i) => i.type === 'node' && i.status === 'online' && i.node).map((i) => i.node!);
  // Snippet listing is an independent READ per node — fetch them concurrently.
  // The per-node try/catch is kept inside the mapped fn so one node's failure
  // never rejects the batch (it just yields an empty list for that node).
  const nodes: Record<string, string[]> = {};
  await Promise.all(
    nodeNames.map(async (node) => {
      try {
        const r = await client.get<{ data: Array<{ volid: string }> }>(
          `/nodes/${node}/storage/${storage}/content?content=snippets`,
        );
        nodes[node] = r.data.data.map((x) => x.volid.split('/').pop()!).filter((f) => f.startsWith('proxmate-'));
      } catch {
        nodes[node] = [];
      }
    }),
  );
  return { snippetsEnabled, onDemand: false, features, nodes, base };
}

/** Admin: enable the `snippets` content type on the snippet storage (API-doable). */
export async function enableCloudInitSnippets(): Promise<CloudInitExtras> {
  await pve.ensureSnippetsEnabled(await getSnippetStorage(), await pve.getClient());
  return getCloudInitExtras();
}
