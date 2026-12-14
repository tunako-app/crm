import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Urns } from './urns';
import { bad, clampLimit } from './util';

/** Home's federated search (T-124): names, SIREN, e-mail, phone, tags, with the rights of the caller on every hit. */
@Injectable()
export class Search {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly urns: Urns,
  ) {}

  async find(userId: string, q: string | undefined, limitRaw?: string) {
    const text = q?.trim();
    if (!text) bad('q is required');
    const limit = clampLimit(limitRaw, 20);
    const like = `%${(text as string).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const [a, c, o, l] = await Promise.all(
      (['account', 'contact', 'opportunity', 'lead'] as const).map((t) => this.access.viewableIds(userId, t)),
    );
    const hits: Array<{
      urn: string;
      type: string;
      title: string;
      excerpt?: string;
      accountName: string | null;
      stage: string | null;
    }> = [];
    const accounts = await this.db.query<any>(
      `SELECT id, name, siren, address->>'city' AS city FROM accounts WHERE id = ANY($1)
       AND (name ILIKE $2 OR siren LIKE $2 OR vat_number ILIKE $2 OR array_to_string(tags, ' ') ILIKE $2) ORDER BY lower(name) LIMIT ${limit}`,
      [a, like],
    );
    for (const r of accounts.rows)
      hits.push({
        urn: this.urns.account(r.id),
        type: 'account',
        title: r.name,
        excerpt: [r.siren && `SIREN ${r.siren}`, r.city].filter(Boolean).join(' · '),
        accountName: r.name,
        stage: null,
      });
    const contacts = await this.db.query<any>(
      `SELECT c.id, c.first_name, c.last_name, c.job_title, a.name AS account FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id
       WHERE c.id = ANY($1) AND ((coalesce(c.first_name, '') || ' ' || c.last_name) ILIKE $2 OR c.emails::text ILIKE $2 OR c.phones::text ILIKE $2 OR array_to_string(c.tags, ' ') ILIKE $2 OR a.name ILIKE $2)
       ORDER BY lower(c.last_name) LIMIT ${limit}`,
      [c, like],
    );
    for (const r of contacts.rows)
      hits.push({
        urn: this.urns.contact(r.id),
        type: 'contact',
        title: [r.first_name, r.last_name].filter(Boolean).join(' '),
        excerpt: [r.job_title, r.account].filter(Boolean).join(' · '),
        accountName: r.account,
        stage: null,
      });
    const opps = await this.db.query<any>(
      `SELECT o.id, o.name, o.amount, o.currency, s.name AS stage, a.name AS account FROM opportunities o JOIN stages s ON s.id = o.stage_id
       LEFT JOIN accounts a ON a.id = o.account_id WHERE o.id = ANY($1) AND (o.name ILIKE $2 OR a.name ILIKE $2) ORDER BY o.updated_at DESC LIMIT ${limit}`,
      [o, like],
    );
    for (const r of opps.rows)
      hits.push({
        urn: this.urns.opportunity(r.id),
        type: 'opportunity',
        title: r.name,
        excerpt: `${Number(r.amount)} ${r.currency}`,
        accountName: r.account,
        stage: r.stage,
      });
    const leads = await this.db.query<any>(
      `SELECT id, name, email, company, source_label FROM leads WHERE id = ANY($1) AND status = 'open' AND (name ILIKE $2 OR email ILIKE $2 OR company ILIKE $2) ORDER BY received_at DESC LIMIT ${limit}`,
      [l, like],
    );
    for (const r of leads.rows)
      hits.push({
        urn: this.urns.lead(r.id),
        type: 'lead',
        title: r.name ?? r.email,
        excerpt: [r.company, r.source_label].filter(Boolean).join(' · '),
        accountName: null,
        stage: null,
      });
    return hits
      .slice(0, limit)
      .map((h) => ({ ...h, ...(h.excerpt ? { excerpt: h.excerpt.slice(0, 280) } : {}) }));
  }
}
