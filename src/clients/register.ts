import { Injectable } from '@nestjs/common';
import { decryptSecret, Settings } from '../settings';
import { PeerError } from './http';

export interface RegisterCompany {
  siren: string;
  name: string;
  legalForm: string | null;
  sector: string | null;
  address: { line1: string | null; postalCode: string | null; city: string | null; country: string };
  sourceUrl: string;
}

const FR_DEFAULT = 'https://recherche-entreprises.api.gouv.fr';

/** The French intra-community VAT number of a SIREN: two check digits, then the nine digits. */
export const frVatOfSiren = (siren: string): string =>
  `FR${String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, '0')}${siren}`;

/**
 * The public company register, asked for one SIREN at a time and only when a person clicks (CRM-012): the open
 * "recherche d'entreprises" service of the French state, or a `custom` base URL that answers the same JSON.
 */
@Injectable()
export class RegisterClient {
  constructor(private readonly settings: Settings) {}

  private async target(): Promise<{ base: string; key: string | null } | null> {
    const c = await this.settings.connector('company-register');
    if (!c?.enabled) return null;
    const base = c.provider === 'custom' ? c.baseUrl : (c.baseUrl ?? FR_DEFAULT);
    if (!base) return null;
    return { base: base.replace(/\/$/, ''), key: c.apiKeyEnc ? decryptSecret(c.apiKeyEnc) : null };
  }

  configured = async () => (await this.target()) !== null;

  /** The company of a SIREN, null when the register does not know it. Throws PeerError when it does not answer. */
  async lookup(siren: string): Promise<RegisterCompany | null> {
    const t = await this.target();
    if (!t) throw new PeerError('register', 422, 'no company register connector');
    const url = `${t.base}/search?q=${encodeURIComponent(siren)}&page=1&per_page=1`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: t.key ? { Authorization: `Bearer ${t.key}` } : {},
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new PeerError('register', 503, 'the company register is not reachable');
    }
    if (!res.ok) throw new PeerError('register', res.status, `the company register answered ${res.status}`);
    const body = (await res.json()) as { results?: Array<Record<string, any>> };
    const hit = body.results?.find((r) => String(r.siren) === siren);
    if (!hit) return null;
    const s = (hit.siege ?? {}) as Record<string, string | null>;
    const line = [s.numero_voie, s.indice_repetition, s.type_voie, s.libelle_voie].filter(Boolean).join(' ');
    return {
      siren,
      name: String(hit.nom_complet ?? hit.nom_raison_sociale ?? ''),
      legalForm: hit.nature_juridique ? String(hit.nature_juridique) : null,
      sector: hit.activite_principale ? String(hit.activite_principale) : null,
      address: {
        line1: line || s.adresse || null,
        postalCode: s.code_postal ?? null,
        city: s.libelle_commune ?? null,
        country: 'FR',
      },
      sourceUrl: url,
    };
  }
}
