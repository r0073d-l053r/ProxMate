/** A Proxmox node name: letters, digits, '.', '_' and '-', starting with a letter or digit. */
export const NODE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** A Proxmox storage ID: starts with a letter, then letters, digits, '.', '_' or '-'. */
export const STORAGE_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/;

/** Validate typed API identifiers before encoding them as individual URL segments.
 * Keep the client-wide path guard as an independent second layer. */
export function apiNodeSegment(node: string): string {
  if (typeof node !== 'string' || NODE_NAME_RE.exec(node)?.[0] !== node) throw new Error('Invalid Proxmox node name');
  return encodeURIComponent(node);
}

export function apiStorageSegment(storage: string): string {
  if (typeof storage !== 'string' || STORAGE_ID_RE.exec(storage)?.[0] !== storage) throw new Error('Invalid Proxmox storage ID');
  return encodeURIComponent(storage);
}

export function apiGuestSegment(vmid: number): string {
  if (!Number.isSafeInteger(vmid) || vmid <= 0) throw new Error('Invalid Proxmox guest ID');
  return encodeURIComponent(vmid);
}
