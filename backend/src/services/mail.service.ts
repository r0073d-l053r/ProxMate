import nodemailer from 'nodemailer';
import { ConfigInputError, getConfig, getConfigGroup, updateConfigGroup, type ConfigWrite } from './config.service.js';

const MAIL_KEYS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'smtp_from'] as const;

export interface MailConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

/** Read SMTP config from SystemConfig, or null if not configured. */
export async function getMailConfig(): Promise<MailConfig | null> {
  const [host, port, secure, user, pass, from] = await getConfigGroup(MAIL_KEYS);
  if (!host) return null;
  return {
    host,
    port: Number(port) || 587,
    secure: secure === 'true',
    user: user || undefined,
    pass: pass || undefined,
    from: from || user || `proxmate@${host}`,
  };
}

export async function isMailConfigured(): Promise<boolean> {
  return !!(await getConfig('smtp_host'));
}

/** Persist SMTP config; the password is stored encrypted and only updated when supplied. */
export async function saveMailConfig(data: {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from?: string;
}): Promise<void> {
  await updateConfigGroup(MAIL_KEYS, ([host, port, secure, user, pass]) => {
    const nextUser = data.user ?? '';
    const supplied = !!data.pass?.trim();
    const destinationChanged = data.host !== host || data.port !== (Number(port) || 587) ||
      data.secure !== (secure === 'true') || nextUser !== (user ?? '');
    if (pass && nextUser && destinationChanged && !supplied) {
      throw new ConfigInputError('Re-enter the SMTP password when changing the server, port, TLS mode or username.');
    }
    const writes: ConfigWrite[] = [
      ['smtp_host', data.host], ['smtp_port', String(data.port)],
      ['smtp_secure', String(data.secure)], ['smtp_user', nextUser], ['smtp_from', data.from ?? ''],
    ];
    if (!nextUser) writes.push(['smtp_pass', '', false]);
    else if (supplied) writes.push(['smtp_pass', data.pass!, true]);
    return writes;
  });
}

function buildTransport(cfg: MailConfig) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
  });
}

export async function sendMail(msg: { to: string; subject: string; text: string; html?: string }): Promise<void> {
  const cfg = await getMailConfig();
  if (!cfg) throw new Error('SMTP is not configured');
  await buildTransport(cfg).sendMail({ from: cfg.from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
}

/** Verify the SMTP connection/credentials (used by the admin "Test" button). */
export async function verifyMailConfig(): Promise<{ ok: true }> {
  const cfg = await getMailConfig();
  if (!cfg) throw new Error('SMTP is not configured');
  await buildTransport(cfg).verify();
  return { ok: true };
}
