import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Urns } from './urns';
import { cleanVat, normalizeName, withinOneEdit } from './util';

export type DuplicateReason = 'same-siren' | 'same-vat' | 'same-email' | 'similar-name';

export interface DuplicateMatch {
  id: string;
  urn: string;
  name: string;
  reason: DuplicateReason;
  detail?: string;
}

interface AccountLite {
  id: string;
  name: string;
  siren: string | null;
  vat_number: string | null;
  city: string | null;
  tags: string[];
}

/**
 * "2 comptes ressemblent à celui-ci" (CRM-005): same SIREN, same VAT number, same e-mail address, or a name that
 * differs by one letter or by case. Only records the person may view are candidates, so a duplicate never leaks
 * an account of another team. Done in memory over the visible records: a small company has thousands, not millions.
 */
@Injectable()
export class Duplicates {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly urns: Urns,
  ) {}

  async visibleAccounts(userId: string): Promise<AccountLite[]> {
    const ids = await this.access.viewableIds(userId, 'account');
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<AccountLite>(
      `SELECT id, name, siren, vat_number, address->>'city' AS city, tags FROM accounts WHERE id = ANY($1)`,
      [ids],
    );
    return rows;
  }

  /** How one account looks like another, or null. The reasons are in order of certainty. */
  static accountReason(
    a: { name: string; siren?: string | null; vatNumber?: string | null },
    b: AccountLite,
  ): DuplicateReason | null {
    if (a.siren && b.siren && a.siren === b.siren) return 'same-siren';
    if (a.vatNumber && b.vat_number && cleanVat(a.vatNumber) === cleanVat(b.vat_number)) return 'same-vat';
    if (a.name && withinOneEdit(normalizeName(a.name), normalizeName(b.name))) return 'similar-name';
    return null;
  }

  private describe(b: AccountLite, reason: DuplicateReason, typedName: string): string {
    const same = normalizeName(typedName) === normalizeName(b.name);
    return [
      b.city,
      b.tags.includes('client') ? 'client' : null,
      reason === 'similar-name' ? (same ? 'même nom' : 'même nom à une lettre près') : null,
      reason === 'same-siren' ? 'même SIREN' : null,
      reason === 'same-vat' ? 'même numéro de TVA' : null,
    ]
      .filter(Boolean)
      .join(', ');
  }

  async forAccount(
    userId: string,
    a: { name?: string; siren?: string | null; vatNumber?: string | null; excludeId?: string },
  ): Promise<DuplicateMatch[]> {
    const out: DuplicateMatch[] = [];
    for (const b of await this.visibleAccounts(userId)) {
      if (b.id === a.excludeId) continue;
      const reason = Duplicates.accountReason(
        { name: a.name ?? '', siren: a.siren, vatNumber: a.vatNumber },
        b,
      );
      if (reason)
        out.push({
          id: b.id,
          urn: this.urns.account(b.id),
          name: b.name,
          reason,
          detail: this.describe(b, reason, a.name ?? ''),
        });
    }
    const rank = { 'same-siren': 0, 'same-vat': 1, 'same-email': 2, 'similar-name': 3 };
    return out.sort((x, y) => rank[x.reason] - rank[y.reason]);
  }

  /** A contact is a duplicate when it shares an e-mail address with another contact the person may view. */
  async forContact(userId: string, c: { emails?: string[]; excludeId?: string }): Promise<DuplicateMatch[]> {
    const emails = (c.emails ?? []).map((e) => e.toLowerCase());
    if (emails.length === 0) return [];
    const ids = await this.access.viewableIds(userId, 'contact');
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<{
      id: string;
      first_name: string | null;
      last_name: string;
      account: string | null;
    }>(
      `SELECT c.id, c.first_name, c.last_name, a.name AS account FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id
       WHERE c.id = ANY($1) AND c.id <> coalesce($3, '') AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(c.emails) e WHERE lower(e->>'address') = ANY($2))`,
      [ids, emails, c.excludeId ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      urn: this.urns.contact(r.id),
      name: [r.first_name, r.last_name].filter(Boolean).join(' '),
      reason: 'same-email' as const,
      detail: ['même adresse', r.account].filter(Boolean).join(', '),
    }));
  }
}
