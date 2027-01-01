import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { encrypt, decrypt } from '../lib/crypto.js';

export async function isSetupComplete(): Promise<boolean> {
  try {
    const row = await prisma.systemConfig.findUnique({ where: { key: 'setup_complete' } });
    return row?.value === 'true';
  } catch {
    return false;
  }
}

export async function getConfig(key: string): Promise<string | null> {
  const row = await prisma.systemConfig.findUnique({ where: { key } });
  if (!row) return null;
  return row.sensitive ? decrypt(row.value) : row.value;
}

export async function setConfig(key: string, value: string, sensitive = false): Promise<void> {
  const stored = sensitive ? encrypt(value) : value;
  await prisma.systemConfig.upsert({
    where: { key },
    update: { value: stored, sensitive },
    create: { key, value: stored, sensitive },
  });
}

type ConfigValues<K extends readonly string[]> = { [I in keyof K]: string | null };
export type ConfigWrite = [key: string, value: string, sensitive?: boolean];

export class ConfigInputError extends Error {}

/** Read a destination and its credentials from one database snapshot. */
export async function getConfigGroup<const K extends readonly string[]>(
  keys: K,
  client: Pick<Prisma.TransactionClient, 'systemConfig'> = prisma,
): Promise<ConfigValues<K>> {
  const rows = await client.systemConfig.findMany({ where: { key: { in: [...keys] } } });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return keys.map((key) => {
    const row = byKey.get(key);
    return row ? (row.sensitive ? decrypt(row.value) : row.value) : null;
  }) as ConfigValues<K>;
}

/** Validate against the current values and commit related changes together. */
export async function updateConfigGroup<const K extends readonly string[]>(
  keys: K,
  build: (current: ConfigValues<K>) => ConfigWrite[],
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const writes = build(await getConfigGroup(keys, tx));
    for (const [key, value, sensitive = false] of writes) {
      const stored = sensitive ? encrypt(value) : value;
      await tx.systemConfig.upsert({
        where: { key },
        update: { value: stored, sensitive },
        create: { key, value: stored, sensitive },
      });
    }
  });
}
