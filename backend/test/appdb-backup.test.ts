import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// In-memory SystemConfig + a captured prisma raw-SQL call — the real fs is used
// for prune tests (temp dirs), since the retention logic IS filesystem behavior.
const store = new Map<string, string>();
vi.mock('../src/services/config.service.js', () => ({
  getConfig: vi.fn(async (k: string) => (store.has(k) ? store.get(k)! : null)),
  setConfig: vi.fn(async (k: string, v: string) => {
    store.set(k, v);
  }),
}));
vi.mock('../src/lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $executeRawUnsafe: vi.fn().mockResolvedValue(0) },
}));

import { prisma } from '../src/lib/prisma.js';
import {
  appDbBackupFileName,
  assertWritableBackupDir,
  APPDB_BACKUP_FILE_RE,
  getAppDbBackupConfig,
  saveAppDbBackupConfig,
  isValidBackupDir,
  pruneAppDbBackups,
  runAppDbBackup,
} from '../src/services/appdb-backup.service.js';

const rawExec = vi.mocked(prisma.$executeRawUnsafe);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APPDB_BACKUP_DIR', '');
  rawExec.mockResolvedValue(0 as never);
  store.clear();
});

afterEach(() => vi.unstubAllEnvs());

async function tmpDir(): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pm-appdb-'));
  vi.stubEnv('APPDB_BACKUP_DIR', root);
  return root;
}

describe('backup directory write probe', () => {
  it('accepts the configured root and creates real nested folders inside it', async () => {
    const root = await tmpDir();
    try {
      expect(await assertWritableBackupDir(root)).toBe(await fsp.realpath(root));
      const nested = path.join(root, 'daily', 'db');
      expect(await assertWritableBackupDir(nested)).toBe(await fsp.realpath(nested));
      expect(await fsp.readdir(nested)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects missing root configuration, sibling prefixes, traversal, and symlinks before writing', async () => {
    const root = await tmpDir();
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'pm-appdb-outside-'));
    const sibling = root + '-sibling';
    try {
      vi.stubEnv('APPDB_BACKUP_DIR', '');
      await expect(assertWritableBackupDir(root)).rejects.toThrow(/APPDB_BACKUP_DIR/);
      vi.stubEnv('APPDB_BACKUP_DIR', root);
      await expect(assertWritableBackupDir(sibling)).rejects.toThrow(/inside/);
      await expect(assertWritableBackupDir(path.join(root, '..', path.basename(outside)))).rejects.toThrow(/inside/);
      await expect(fsp.stat(sibling)).rejects.toMatchObject({ code: 'ENOENT' });
      await fsp.symlink(outside, path.join(root, 'link'), 'dir');
      await expect(assertWritableBackupDir(path.join(root, 'link', 'nested'))).rejects.toThrow(/symbolic links/);
      expect(await fsp.readdir(outside)).toEqual([]);
      store.set('appdb_backup_dir', outside);
      const result = await runAppDbBackup();
      expect(result.ran).toBe(false);
      expect(result.reason).toMatch(/inside/);
      expect(rawExec).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it('does not overwrite pre-existing files and leaves no temporary probes', async () => {
    const dir = await tmpDir();
    const sentinel = `.proxmate-write-test-${process.pid}`;
    try {
      await fsp.writeFile(path.join(dir, sentinel), 'keep me');
      await Promise.all([assertWritableBackupDir(dir), assertWritableBackupDir(dir)]);
      expect(await fsp.readFile(path.join(dir, sentinel), 'utf8')).toBe('keep me');
      expect(await fsp.readdir(dir)).toEqual([sentinel]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('appdb-backup — filenames + config', () => {
  it('filenames are UTC-stamped and sort chronologically', () => {
    const a = appDbBackupFileName(new Date('2026-07-12T02:30:00Z'));
    const b = appDbBackupFileName(new Date('2026-07-13T02:30:00Z'));
    expect(a).toBe('proxmate-appdb-20260712-023000.db');
    expect(APPDB_BACKUP_FILE_RE.test(a)).toBe(true);
    expect([b, a].sort()).toEqual([a, b]);
  });

  it('config defaults: disabled, keep 7; round-trips through save', async () => {
    expect(await getAppDbBackupConfig()).toEqual({ dir: '', keep: 7 });
    await saveAppDbBackupConfig({ dir: ' /backups/proxmate ', keep: 14 });
    expect(await getAppDbBackupConfig()).toEqual({ dir: '/backups/proxmate', keep: 14 });
  });

  it('garbage keep values fall back to 7', async () => {
    store.set('appdb_backup_keep', 'lots');
    expect((await getAppDbBackupConfig()).keep).toBe(7);
    store.set('appdb_backup_keep', '0');
    expect((await getAppDbBackupConfig()).keep).toBe(7);
    store.set('appdb_backup_keep', '9999');
    expect((await getAppDbBackupConfig()).keep).toBe(7);
  });

  it('isValidBackupDir: empty or absolute only', () => {
    expect(isValidBackupDir('')).toBe(true);
    expect(isValidBackupDir('  ')).toBe(true);
    expect(isValidBackupDir('/backups/proxmate')).toBe(true);
    expect(isValidBackupDir('relative/path')).toBe(false);
    expect(isValidBackupDir('./sneaky')).toBe(false);
    expect(isValidBackupDir('../parent')).toBe(false);
  });
});

describe('appdb-backup — retention pruning', () => {
  it('keeps the newest N of OUR files and never touches foreign files', async () => {
    const dir = await tmpDir();
    const mine = [
      'proxmate-appdb-20260701-020000.db',
      'proxmate-appdb-20260702-020000.db',
      'proxmate-appdb-20260703-020000.db',
      'proxmate-appdb-20260704-020000.db',
    ];
    const foreign = ['notes.txt', 'proxmate-db-pre-v0.8.tgz', 'appdb-manual-copy.db'];
    for (const f of [...mine, ...foreign]) await fsp.writeFile(path.join(dir, f), 'x');

    const pruned = await pruneAppDbBackups(dir, 2);
    expect(pruned).toBe(2);
    const left = (await fsp.readdir(dir)).sort();
    expect(left).toEqual([...foreign, mine[2], mine[3]].sort());
  });

  it('prunes nothing when at or under the cap', async () => {
    const dir = await tmpDir();
    await fsp.writeFile(path.join(dir, 'proxmate-appdb-20260701-020000.db'), 'x');
    expect(await pruneAppDbBackups(dir, 2)).toBe(0);
  });
});

describe('appdb-backup — runAppDbBackup', () => {
  it('is a described no-op while unconfigured (the nightly tick is free to fire)', async () => {
    const r = await runAppDbBackup();
    expect(r.ran).toBe(false);
    expect(r.reason).toMatch(/no backup directory/i);
    expect(rawExec).not.toHaveBeenCalled();
  });

  it('refuses a non-absolute configured dir', async () => {
    store.set('appdb_backup_dir', 'relative/dir');
    const r = await runAppDbBackup();
    expect(r.ran).toBe(false);
    expect(r.reason).toMatch(/absolute/i);
    expect(rawExec).not.toHaveBeenCalled();
  });

  it('VACUUMs INTO a timestamped file in the configured dir and prunes to keep', async () => {
    const dir = await tmpDir();
    store.set('appdb_backup_dir', dir);
    store.set('appdb_backup_keep', '1');
    // Pre-existing old snapshots — the new run should prune down to keep=1.
    await fsp.writeFile(path.join(dir, 'proxmate-appdb-20260101-000000.db'), 'x');
    await fsp.writeFile(path.join(dir, 'proxmate-appdb-20260102-000000.db'), 'x');

    const now = new Date('2026-07-12T02:30:00Z');
    const r = await runAppDbBackup(now);
    expect(r.ran).toBe(true);
    expect(r.file).toBe(path.join(dir, 'proxmate-appdb-20260712-023000.db'));
    expect(rawExec).toHaveBeenCalledTimes(1);
    const sql = String(rawExec.mock.calls[0]?.[0]);
    expect(sql.startsWith('VACUUM INTO ')).toBe(true);
    expect(sql).toContain('proxmate-appdb-20260712-023000.db');
    // The new snapshot's file is created before the VACUUM fills it, so 3
    // snapshots exist on disk; keep=1 prunes the two older ones.
    expect(r.pruned).toBe(2);
    expect(await fsp.readdir(dir)).toEqual(['proxmate-appdb-20260712-023000.db']);
  });

  it('writes the snapshot owner-only (0600), already before the VACUUM fills it', async () => {
    const dir = await tmpDir();
    store.set('appdb_backup_dir', dir);
    const file = path.join(dir, 'proxmate-appdb-20260712-023000.db');
    let modeDuringVacuum: number | null = null;
    rawExec.mockImplementation((async () => {
      modeDuringVacuum = (await fsp.stat(file)).mode & 0o777;
      return 0;
    }) as never);
    const oldMask = process.umask(0o022);
    try {
      const r = await runAppDbBackup(new Date('2026-07-12T02:30:00Z'));
      expect(r.ran).toBe(true);
    } finally {
      process.umask(oldMask);
    }
    expect(modeDuringVacuum).toBe(0o600);
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('removes the placeholder when the VACUUM fails, so no empty snapshot is kept', async () => {
    const dir = await tmpDir();
    store.set('appdb_backup_dir', dir);
    rawExec.mockRejectedValueOnce(new Error('disk I/O error'));
    await expect(runAppDbBackup(new Date('2026-07-12T02:30:00Z'))).rejects.toThrow(/disk I\/O/);
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it("escapes single quotes in the path so the SQL literal can't break", async () => {
    const base = await tmpDir();
    const dir = path.join(base, "o'brien");
    store.set('appdb_backup_dir', dir);
    const r = await runAppDbBackup(new Date('2026-07-12T02:30:00Z'));
    expect(r.ran).toBe(true);
    const sql = String(rawExec.mock.calls[0]?.[0]);
    expect(sql).toContain("o''brien");
  });
});
