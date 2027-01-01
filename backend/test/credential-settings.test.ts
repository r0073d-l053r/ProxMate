import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';

// A disposable on-disk database exercises the real Prisma transaction and encrypted
// rows; no real settings, network calls, tokens or credentials are used.
const db = vi.hoisted(() => ({ dir: '' }));
vi.mock('../src/lib/prisma.js', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  db.dir = await mkdtemp(join(tmpdir(), 'proxmate-credential-test-'));
  return { prisma: new PrismaClient({ datasources: { db: { url: `file:${join(db.dir, 'test.db')}` } } }) };
});
import { prisma } from '../src/lib/prisma.js';
import { getConfigGroup, updateConfigGroup } from '../src/services/config.service.js';
import { saveMailConfig, getMailConfig } from '../src/services/mail.service.js';
import { saveProxmoxConfig } from '../src/services/setup.service.js';
import { getConnectionConfig } from '../src/services/proxmox.service.js';
import { getNotifyConfig, saveNotifyConfig } from '../src/services/notify.service.js';
import { getIdeConfig, saveIdeConfig } from '../src/services/ide.service.js';
import { hasClientSecret, getSsoConfig, saveSsoConfig } from '../src/services/sso.service.js';

beforeAll(async () => {
  vi.stubEnv('ENCRYPTION_KEY', '11'.repeat(32));
  await prisma.$executeRawUnsafe('CREATE TABLE "SystemConfig" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL, "sensitive" BOOLEAN NOT NULL DEFAULT false, "updatedAt" DATETIME NOT NULL)');
});
beforeEach(async () => { await prisma.systemConfig.deleteMany(); });
afterAll(async () => {
  await prisma.$disconnect();
  vi.unstubAllEnvs();
  if (db.dir) await rm(db.dir, { recursive: true, force: true });
});

const smtp = { host: 'mail.example.test', port: 587, secure: false, user: 'mailer', pass: 'smtp-fixture' };
const pve = { host: 'https://pve.example.test:8006', tokenId: 'user@pam!test', tokenSecret: 'pve-fixture', verifySsl: true };
const notify = { ntfyUrl: 'https://notify.example.test/topic', ntfyToken: 'ntfy-fixture', emailEnabled: false, events: [] };
const ide = { enabled: 'admin' as const, allowByoKeys: false, gatewayUrl: 'https://models.example.test/v1', gatewayKey: 'ide-fixture' };
const sso = { enabled: true, issuer: 'https://idp.example.test', clientId: 'client', clientSecret: 'sso-fixture' };

describe('credential destinations are bound to fresh authorization', () => {
  it.each([
    { host: 'other.example.test' }, { port: 2525 }, { secure: true }, { user: 'another' },
  ])('SMTP requires re-entry for %j before any changes are written', async (change) => {
    await saveMailConfig(smtp);
    await expect(saveMailConfig({ ...smtp, ...change, pass: '  ' })).rejects.toThrow(/Re-enter the SMTP password/);
    expect(await getMailConfig()).toMatchObject(smtp);
    await saveMailConfig({ ...smtp, ...change, pass: 'smtp-new' });
    expect(await getMailConfig()).toMatchObject({ ...smtp, ...change, pass: 'smtp-new' });
  });
  it('SMTP supports unchanged keep, anonymous clear and later reconfiguration', async () => {
    await saveMailConfig(smtp);
    await saveMailConfig({ ...smtp, pass: undefined, from: 'ops@example.test' });
    expect(await getMailConfig()).toMatchObject({ pass: smtp.pass, from: 'ops@example.test' });
    await saveMailConfig({ ...smtp, user: '', pass: undefined });
    expect(await getMailConfig()).toMatchObject({ user: undefined, pass: undefined });
    await saveMailConfig({ ...smtp, host: 'relay.example.test', pass: undefined });
    expect((await getMailConfig())?.pass).toBeUndefined();
  });
  it.each([
    { host: 'https://other.example.test:8006' }, { host: 'https://pve.example.test:8007' },
    { host: 'http://pve.example.test:8006' }, { tokenId: 'another@pam!token' }, { verifySsl: false },
  ])('Proxmox requires re-entry for %j and keeps a coherent old pair', async (change) => {
    await saveProxmoxConfig(pve);
    await expect(saveProxmoxConfig({ ...pve, ...change, tokenSecret: undefined })).rejects.toThrow(/Re-enter the Proxmox token secret/);
    expect(await getConnectionConfig()).toMatchObject(pve);
    await saveProxmoxConfig({ ...pve, ...change, tokenSecret: 'pve-new' });
    expect(await getConnectionConfig()).toMatchObject({ ...pve, ...change, tokenSecret: 'pve-new' });
  });
  it('allows Proxmox unchanged credential and pool settings, requires secret at first setup', async () => {
    await expect(saveProxmoxConfig({ ...pve, tokenSecret: '' })).rejects.toThrow(/Re-enter/);
    await saveProxmoxConfig(pve);
    await saveProxmoxConfig({ ...pve, tokenSecret: '', pool: 'lab' });
    expect(await getConnectionConfig()).toMatchObject(pve);
    expect(await getConfigGroup(['proxmox_pool'])).toEqual(['lab']);
  });
  it('protects ntfy on changed topic, while allowing explicit clear and same-topic keep', async () => {
    await saveNotifyConfig(notify);
    await expect(saveNotifyConfig({ ...notify, ntfyUrl: 'https://other.example.test/topic', ntfyToken: undefined })).rejects.toThrow(/Re-enter or explicitly remove/);
    expect(await getNotifyConfig()).toMatchObject(notify);
    await saveNotifyConfig({ ...notify, ntfyToken: undefined, emailEnabled: true });
    expect(await getNotifyConfig()).toMatchObject({ ...notify, emailEnabled: true });
    await saveNotifyConfig({ ...notify, ntfyUrl: 'https://other.example.test/topic', ntfyToken: undefined, clearNtfyToken: true });
    expect(await getNotifyConfig()).toMatchObject({ ntfyUrl: 'https://other.example.test/topic', ntfyToken: '' });
  });
  it('preserves the old IDE key with its destination; clears it when disabling the URL', async () => {
    await saveIdeConfig(ide);
    await expect(saveIdeConfig({ ...ide, gatewayUrl: 'https://other.example.test/v1', gatewayKey: undefined })).rejects.toThrow(/Re-enter the IDE gateway key/);
    expect(await getConfigGroup(['ide_gateway_url', 'ide_gateway_key'])).toEqual([ide.gatewayUrl, ide.gatewayKey]);
    await saveIdeConfig({ ...ide, gatewayKey: undefined });
    expect((await getIdeConfig()).hasGatewayKey).toBe(true);
    await saveIdeConfig({ ...ide, gatewayUrl: '', gatewayKey: undefined });
    expect(await getConfigGroup(['ide_gateway_url', 'ide_gateway_key'])).toEqual(['', '']);
  });
  it('requires SSO secret to change issuer or client; unchanged stays usable', async () => {
    await saveSsoConfig(sso);
    for (const change of [{ issuer: 'https://new-idp.example.test' }, { clientId: 'other' }]) {
      await expect(saveSsoConfig({ ...sso, ...change, clientSecret: undefined })).rejects.toThrow(/Re-enter the SSO client secret/);
      expect(await getSsoConfig()).toMatchObject({ issuer: sso.issuer, clientId: sso.clientId });
      expect(await getConfigGroup(['sso_client_secret'])).toEqual([sso.clientSecret]);
    }
    await saveSsoConfig({ ...sso, clientSecret: undefined, buttonLabel: 'SSO' });
    expect(await hasClientSecret()).toBe(true);
  });
});

describe('atomic encrypted configuration updates', () => {
  it('keeps all fields unchanged if encryption fails part way through a write', async () => {
    await saveProxmoxConfig(pve);
    vi.stubEnv('ENCRYPTION_KEY', 'invalid');
    await expect(updateConfigGroup(['unrelated'], () => [
      ['proxmox_host', 'https://change.example.test'],
      ['proxmox_token_secret', 'new', true],
    ])).rejects.toThrow(/ENCRYPTION_KEY/);
    vi.stubEnv('ENCRYPTION_KEY', '11'.repeat(32));
    expect(await getConnectionConfig()).toMatchObject(pve);
    const stored = await prisma.systemConfig.findUnique({ where: { key: 'proxmox_token_secret' } });
    expect(stored?.sensitive).toBe(true);
    expect(stored?.value).not.toContain(pve.tokenSecret);
  });
});
