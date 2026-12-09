import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { query } from '../db.js';

export interface PlatformRepresentative {
  id: string;
  email: string;
  password_hash: string | null;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export const REPRESENTATIVE_SETUP_TTL_MS = 24 * 60 * 60 * 1000;

export function hashRepresentativeToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function findRepresentativeByEmail(email: string): Promise<PlatformRepresentative | null> {
  const { rows } = await query<PlatformRepresentative>(
    `SELECT id, email, password_hash, is_active, last_login_at, created_at
       FROM platform_representatives
      WHERE lower(email) = lower($1)
      LIMIT 1`,
    [email.trim()]
  );
  return rows[0] || null;
}

export async function findRepresentativeById(id: string): Promise<PlatformRepresentative | null> {
  const { rows } = await query<PlatformRepresentative>(
    `SELECT id, email, password_hash, is_active, last_login_at, created_at
       FROM platform_representatives
      WHERE id = $1
      LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function createRepresentativeSetupToken(
  representativeId: string,
  purpose: 'setup' | 'reset' = 'setup',
  ttlMs = REPRESENTATIVE_SETUP_TTL_MS
): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlMs);
  // A newly generated link supersedes every unused earlier link.
  await query(
    `UPDATE platform_representative_tokens
        SET used_at = now()
      WHERE representative_id = $1 AND used_at IS NULL`,
    [representativeId]
  );
  await query(
    `INSERT INTO platform_representative_tokens
       (id, representative_id, token_hash, purpose, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), representativeId, hashRepresentativeToken(token), purpose, expiresAt.toISOString()]
  );
  return { token, expiresAt };
}

export async function requirePlatformRepresentative(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const representativeId = req.session?.representativeId;
    if (!representativeId || req.session?.userId || req.session?.companyId) {
      res.status(403).json({ error: 'Only the Quick Scheduling representative can do this.' });
      return;
    }
    const representative = await findRepresentativeById(representativeId);
    if (!representative || !representative.is_active || !representative.password_hash) {
      res.status(403).json({ error: 'Only the Quick Scheduling representative can do this.' });
      return;
    }
    (req as any).platformRepresentative = representative;
    next();
  } catch (err) {
    console.error('[representative] authorization check failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

export function representativeActor(req: Request): { id: string; email: string } {
  const representative = (req as any).platformRepresentative as PlatformRepresentative | undefined;
  return {
    id: representative?.id || req.session.representativeId!,
    email: representative?.email || req.session.representativeEmail || '',
  };
}
