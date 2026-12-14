import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { unprocessable } from './util';

export interface AdminSettings {
  alerts: { announceWon: boolean; announceLost: boolean; channelUrn: string | null };
  requireFollowUp: boolean;
  invoicerr: {
    createCustomer: 'on-proposal' | 'on-win' | 'manual';
    reconcile: boolean;
    unpaidBanner: { enabled: boolean; afterDays: number };
    blockQuotesWhenUnpaid: boolean;
    depositSharePercent: number;
  };
  inactiveReviewYears: number | null;
}

export const DEFAULT_SETTINGS: AdminSettings = {
  alerts: { announceWon: true, announceLost: true, channelUrn: null },
  requireFollowUp: true,
  invoicerr: {
    createCustomer: 'on-proposal',
    reconcile: true,
    unpaidBanner: { enabled: true, afterDays: 30 },
    blockQuotesWhenUnpaid: true,
    depositSharePercent: 30,
  },
  inactiveReviewYears: 3,
};

/** What is stored of a connector: the key only ever as ciphertext. */
export interface StoredConnector {
  enabled: boolean;
  baseUrl: string | null;
  secretRef: string | null;
  apiKeyEnc: string | null;
  provider?: string;
}

/** AES-256-GCM with a key from the app's environment (`CRM_SECRET_KEY`): Vault holds secrets from phase 4. */
export function encryptSecret(plain: string): string {
  const raw = process.env.CRM_SECRET_KEY;
  if (!raw) return unprocessable('no-secret-key', 'CRM_SECRET_KEY is not set: a key cannot be stored');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', createHash('sha256').update(raw).digest(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(stored: string): string | null {
  const raw = process.env.CRM_SECRET_KEY;
  if (!raw) return null;
  try {
    const [iv, tag, body] = stored.split('.').map((p) => Buffer.from(p, 'base64'));
    const d = createDecipheriv('aes-256-gcm', createHash('sha256').update(raw).digest(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Admin settings kept as one JSON value per key; a key never saved reads as its default. */
@Injectable()
export class Settings {
  constructor(private readonly db: Db) {}

  async raw<T>(key: string, fallback: T): Promise<T> {
    const { rows } = await this.db.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : fallback;
  }

  async save(key: string, value: unknown): Promise<void> {
    await this.db.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(value)],
    );
  }

  async admin(): Promise<AdminSettings> {
    const s = await this.raw<Partial<AdminSettings>>('admin', {});
    return {
      ...DEFAULT_SETTINGS,
      ...s,
      alerts: { ...DEFAULT_SETTINGS.alerts, ...s.alerts },
      invoicerr: {
        ...DEFAULT_SETTINGS.invoicerr,
        ...s.invoicerr,
        unpaidBanner: { ...DEFAULT_SETTINGS.invoicerr.unpaidBanner, ...s.invoicerr?.unpaidBanner },
      },
    };
  }

  connector = (name: 'invoicerr' | 'company-register') =>
    this.raw<StoredConnector | null>(`connector:${name}`, null);
}
