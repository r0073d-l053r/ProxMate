import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  isSetupComplete,
  createAdmin,
  saveProxmoxConfig,
  testProxmoxConnection,
  getProxmoxResources,
  saveDefaults,
  completeSetup,
  hasAdmin,
} from '../services/setup.service.js';
import { NETWORK_NAME_RE, STORAGE_ID_RE, POOL_ID_RE } from '../services/proxmox.service.js';
import { setAuthCookies } from '../lib/cookies.js';
import { authLimiter } from '../middleware/rate-limit.js';
import { requireAuth, requireSession } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import type { AuthRequest } from '../types/index.js';

const router = Router();

// Setup is open only until setup_complete is set, but while it is open it is a
// high-value unauthenticated surface. Throttle the *mutating* steps — but never
// GET /status, which the frontend auth-guard polls (and behind a shared egress
// IP, e.g. a tunnel, every client would otherwise share one 429 bucket).
router.use((req, res, next) =>
  req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS'
    ? next()
    : authLimiter(req, res, next),
);

// ─── Always-accessible: setup status ─────────────────────────

router.get('/status', async (_req: Request, res: Response) => {
  const [setupComplete, adminExists] = await Promise.all([
    isSetupComplete(),
    hasAdmin(),
  ]);
  res.json({ setupComplete, adminExists });
});

// ─── Guard: block all routes below once setup is done ────────

router.use(async (_req: Request, res: Response, next) => {
  const complete = await isSetupComplete();
  if (complete) {
    res.status(403).json({ error: 'Setup already completed' });
    return;
  }
  next();
});

// ─── Step 1: Create admin account ────────────────────────────

const AdminSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  displayName: z.string().min(1).max(100),
});

router.post('/admin', async (req: Request, res: Response) => {
  const parsed = AdminSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    const result = await createAdmin(parsed.data);
    setAuthCookies(res, result.token, result.csrfToken, result.expiresAt);
    res.json({ success: true, user: result.user });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    res.status(400).json({ error: msg });
  }
});

// ─── Guard: every later step needs the admin's session ───────

// Step 1 is the only step open to an anonymous caller: it creates the single
// admin and gives that browser a session. Everything after it (cluster
// credentials, defaults, finishing) is admin configuration, so it requires that
// session (cookie + CSRF header) like any other admin write. An operator who
// lost the step-1 session signs in normally and the wizard picks up again.
router.use(requireAuth, requireAdmin, requireSession);

// ─── Step 2: Save Proxmox connection config ───────────────────

const ProxmoxConfigSchema = z.object({
  host: z.string().url('Must be a valid URL, e.g. https://192.168.1.100:8006'),
  tokenId: z.string().min(1),
  tokenSecret: z.string().min(1),
  verifySsl: z.boolean().default(true),
  // Optional: the Proxmox resource pool every guest ProxMate creates is placed in.
  pool: z
    .string()
    .trim()
    .refine((v) => v === '' || POOL_ID_RE.test(v), "Pool names use only letters, digits, '-' and '_'.")
    .optional(),
});

router.post('/proxmox', async (req: Request, res: Response) => {
  const parsed = ProxmoxConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    await saveProxmoxConfig(parsed.data);
    res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: msg });
  }
});

// ─── Step 2b: Test saved Proxmox connection ───────────────────

router.post('/proxmox/test', async (_req: Request, res: Response) => {
  try {
    const result = await testProxmoxConnection();
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Connection failed';
    res.status(502).json({ connected: false, error: msg });
  }
});

// ─── Step 3: Fetch available Proxmox resources ────────────────

router.get('/proxmox/resources', async (_req: Request, res: Response) => {
  try {
    const resources = await getProxmoxResources();
    res.json(resources);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch resources';
    res.status(502).json({ error: msg });
  }
});

// ─── Step 3b: Save default VM settings ───────────────────────

const DefaultsSchema = z.object({
  storage: z.string().regex(STORAGE_ID_RE, "Storage IDs start with a letter and use only letters, digits, '.', '_' or '-'."),
  // May be typed by hand when discovery can't list it, so it gets the same check the
  // NIC writer applies rather than failing later on every deploy.
  bridge: z.string().trim().regex(NETWORK_NAME_RE, "Network names start with a letter and use only letters, digits, '.', '_' or '-' (max 32), e.g. vmbr0 or a VNet ID."),
  isoStorage: z.string().regex(STORAGE_ID_RE, "Storage IDs start with a letter and use only letters, digits, '.', '_' or '-'."),
});

router.post('/defaults', async (req: Request, res: Response) => {
  const parsed = DefaultsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
    return;
  }
  try {
    await saveDefaults(parsed.data);
    res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: msg });
  }
});

// ─── Step 4: Finalize setup ───────────────────────────────────

router.post('/complete', async (req: Request, res: Response) => {
  try {
    await completeSetup();
    res.json({ user: (req as AuthRequest).user, redirectTo: '/' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Setup completion failed';
    res.status(500).json({ error: msg });
  }
});

export default router;
