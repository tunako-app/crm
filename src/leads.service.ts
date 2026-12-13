import { Injectable } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { Access } from './access';
import { Accounts, checkEmail } from './accounts.service';
import { Activities } from './activities.service';
import { Audit } from './audit';
import { Catalog, type CustomValues } from './catalog';
import { Clock } from './clock';
import { type ContactRow, Contacts } from './contacts.service';
import { Duplicates } from './duplicates';
import { Opportunities } from './opportunities.service';
import { Urns } from './urns';
import {
  After,
  addDays,
  asBody,
  type Body,
  bad,
  clampLimit,
  conflict,
  fail,
  forbidden,
  has,
  missing,
  newId,
  nonEmpty,
  offsetOf,
  page,
  type Queryable,
  Where,
} from './util';

const SOURCES = ['form', 'mail', 'booking', 'manual'] as const;
type Source = (typeof SOURCES)[number];
const LABELS: Record<Source, string> = {
  form: 'Site web via Forms',
  mail: 'Mail',
  booking: 'Réservation',
  manual: 'Saisie',
};

export interface LeadRow {
  id: string;
  status: 'open' | 'converted' | 'dismissed';
  source: Source;
  source_urn: string | null;
  source_label: string | null;
  name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
  appointment_at: Date | null;
  owner_id: string;
  team_id: string;
  custom: CustomValues;
  received_at: Date;
  converted: Record<string, string | null> | null;
  dismissed_reason: string | null;
}

export interface NewLead {
  source: Source;
  sourceUrn?: string | null;
  sourceLabel?: string | null;
  name?: string | null;
  company?: string | null;
  email?: string | null;
  phone?: string | null;
  message?: string | null;
  appointmentAt?: string | null;
  ownerId: string;
  teamId: string;
  custom?: CustomValues;
  idempotencyKey?: string | null;
}

@Injectable()
export class Leads {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly urns: Urns,
    private readonly accounts: Accounts,
    private readonly contacts: Contacts,
    private readonly opportunities: Opportunities,
    private readonly activities: Activities,
    private readonly duplicates: Duplicates,
    private readonly clock: Clock,
  ) {}

  async row(id: string): Promise<LeadRow> {
    const { rows } = await this.db.query<LeadRow>('SELECT * FROM leads WHERE id = $1', [id]);
    return rows[0] ?? missing('lead not found');
  }

  out(r: LeadRow) {
    return {
      id: r.id,
      urn: this.urns.lead(r.id),
      status: r.status,
      source: r.source,
      sourceUrn: r.source_urn,
      sourceLabel: r.source_label,
      name: r.name,
      company: r.company,
      email: r.email,
      phone: r.phone,
      message: r.message,
      appointmentAt: r.appointment_at,
      ownerId: r.owner_id,
      customFields: r.custom,
      receivedAt: r.received_at,
      convertedTo: r.converted,
      dismissedReason: r.dismissed_reason,
    };
  }

  /** Writes a lead and its tuples. Used by the endpoint and by the booking event. */
  async insert(q: Queryable, l: NewLead): Promise<LeadRow> {
    const { rows } = await q.query<LeadRow>(
      `INSERT INTO leads (id, source, source_urn, source_label, name, company, email, phone, message, appointment_at,
         owner_id, team_id, custom, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [
        newId(),
        l.source,
        l.sourceUrn ?? null,
        l.sourceLabel ?? LABELS[l.source],
        l.name ?? null,
        l.company ?? null,
        l.email ?? null,
        l.phone ?? null,
        l.message ?? null,
        l.appointmentAt ?? null,
        l.ownerId,
        l.teamId,
        JSON.stringify(l.custom ?? {}),
        l.idempotencyKey ?? null,
      ],
    );
    return rows[0];
  }

  /** The team of a lead nobody chose: the owner's, else the first group that sells. */
  async defaultTeam(ownerId: string, teamId?: string): Promise<string> {
    if (teamId) return teamId;
    const own = await this.access.mainTeam(ownerId);
    if (own) return own;
    const { rows } = await this.db.query<{ team_id: string }>(
      "SELECT team_id FROM crm_teams WHERE role IN ('sales', 'manager', 'admin') ORDER BY team_id LIMIT 1",
    );
    return rows[0]?.team_id ?? forbidden('no CRM team can receive the lead');
  }

  /** `POST /api/leads`. Returns `existing` when an address is already a contact the caller sees, or a key was reused. */
  async create(
    userId: string,
    intake: boolean,
    b: Body,
  ): Promise<{ lead?: LeadRow; existing?: LeadRow | ContactRow; contact?: boolean }> {
    if (!intake) await this.access.requireRole(userId, 'sales');
    if (!SOURCES.includes(b.source as Source)) bad(`source must be one of ${SOURCES.join(', ')}`);
    const name = typeof b.name === 'string' ? nonEmpty(b.name) : null;
    const email = checkEmail(b.email, 'email');
    if (!name && !email) bad('a lead needs a name or an e-mail address');
    const key = typeof b.idempotencyKey === 'string' ? b.idempotencyKey.slice(0, 128) : null;
    if (key) {
      const { rows } = await this.db.query<LeadRow>('SELECT * FROM leads WHERE idempotency_key = $1', [key]);
      if (rows[0]) return { existing: rows[0] };
    }
    if (email) {
      const { rows } = await this.db.query<ContactRow>(
        `SELECT * FROM contacts c WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(c.emails) e WHERE lower(e->>'address') = $1) LIMIT 5`,
        [email.toLowerCase()],
      );
      for (const c of rows)
        if (await this.access.may(userId, 'viewer', 'contact', c.id)) return { existing: c, contact: true };
    }
    const ownerId = typeof b.ownerId === 'string' ? b.ownerId : userId;
    const teamId = await this.defaultTeam(ownerId, typeof b.teamId === 'string' ? b.teamId : undefined);
    const custom = await this.mapFields(b.fields);
    const message = typeof b.message === 'string' ? b.message.slice(0, 4000) : null;
    const row = await this.insert(this.db, {
      source: b.source as Source,
      sourceUrn: typeof b.sourceUrn === 'string' ? b.sourceUrn : null,
      sourceLabel: typeof b.sourceLabel === 'string' ? b.sourceLabel : null,
      name,
      company: typeof b.company === 'string' ? nonEmpty(b.company) : null,
      email,
      phone: typeof b.phone === 'string' ? nonEmpty(b.phone) : null,
      message,
      ownerId,
      teamId,
      custom,
      idempotencyKey: key,
    });
    await this.access.write(this.access.tuples('lead', row));
    return { lead: row };
  }

  /** A form's other answers, kept where the admin made a lead custom field with the same key. */
  private async mapFields(fields: unknown): Promise<CustomValues> {
    if (!fields || typeof fields !== 'object') return {};
    const known = new Map((await this.catalog.customFields('lead')).map((f) => [f.key, f]));
    const out: CustomValues = {};
    for (const [k, v] of Object.entries(fields as Record<string, unknown>))
      if (known.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
        out[k] = v;
    return out;
  }

  async update(userId: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'lead', id);
    const old = await this.row(id);
    if (old.status !== 'open') conflict('the lead is converted or dismissed');
    const custom = await this.catalog.checkCustom(
      'lead',
      b.customFields as CustomValues | undefined,
      old.custom,
    );
    const text = (k: string, cur: string | null) =>
      has(b, k) ? (typeof b[k] === 'string' ? nonEmpty(b[k] as string) : null) : cur;
    const email = has(b, 'email') ? checkEmail(b.email, 'email') : old.email;
    const ownerId = typeof b.ownerId === 'string' ? b.ownerId : old.owner_id;
    const { rows } = await this.db.query<LeadRow>(
      `UPDATE leads SET name = $2, company = $3, email = $4, phone = $5, message = $6, owner_id = $7, custom = $8 WHERE id = $1 RETURNING *`,
      [
        id,
        text('name', old.name) ?? old.name,
        text('company', old.company),
        email,
        text('phone', old.phone),
        text('message', old.message),
        ownerId,
        JSON.stringify(custom),
      ],
    );
    if (ownerId !== old.owner_id) {
      await this.access.remove(this.access.tuples('lead', old));
      await this.access.write(this.access.tuples('lead', rows[0]));
      await this.audit.log('owner.changed', userId, this.urns.lead(id), { from: old.owner_id, to: ownerId });
    }
    return rows[0];
  }

  async get(userId: string, id: string) {
    await this.access.requireView(userId, 'lead', id);
    return this.out(await this.row(id));
  }

  async list(userId: string, f: Record<string, string | undefined>) {
    const ids = await this.access.viewableIds(userId, 'lead');
    const status = f.status ?? 'open';
    if (!['open', 'converted', 'dismissed'].includes(status))
      bad('status must be open, converted or dismissed');
    const w = new Where().and('id = ANY(?)', ids).and('status = ?', status);
    if (f.source) {
      if (!SOURCES.includes(f.source as Source)) bad('unknown source');
      w.and('source = ?', f.source);
    }
    if (f.ownerId) w.and('owner_id = ?', f.ownerId);
    if (f.q) {
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      w.and('(name ILIKE ? OR email ILIKE ? OR company ILIKE ? OR message ILIKE ?)', like, like, like, like);
    }
    const limit = clampLimit(f.limit);
    const offset = offsetOf(f.cursor);
    const { rows } = await this.db.query<LeadRow>(
      `SELECT * FROM leads ${w.sql} ORDER BY received_at DESC, id LIMIT ${limit + 1} OFFSET ${offset}`,
      w.params,
    );
    const { rows: c } = await this.db.query<{ source: string; n: string }>(
      `SELECT source, count(*) AS n FROM leads WHERE id = ANY($1) AND status = 'open' GROUP BY source`,
      [ids],
    );
    const counts: Record<string, number> = { all: 0, form: 0, mail: 0, booking: 0, manual: 0 };
    for (const x of c) {
      counts[x.source] = Number(x.n);
      counts.all += Number(x.n);
    }
    const { items, nextCursor } = page(rows, offset, limit);
    return { items: items.map((r) => this.out(r)), counts, nextCursor };
  }

  async dismiss(userId: string, id: string, reason: unknown) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'lead', id);
    const l = await this.row(id);
    if (l.status === 'converted') conflict('the lead is converted');
    if (l.status === 'dismissed') return this.out(l);
    const why = typeof reason === 'string' ? reason.slice(0, 500) : null;
    const { rows } = await this.db.query<LeadRow>(
      "UPDATE leads SET status = 'dismissed', dismissed_reason = $2 WHERE id = $1 RETURNING *",
      [id, why],
    );
    return this.out(rows[0]);
  }

  /**
   * Turns a lead into an account, a contact and an opportunity in ONE transaction (CRM-014): either all of it exists
   * or nothing. The duplicate check runs on a new account like on any creation.
   */
  async qualify(userId: string, auth: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'lead', id);
    const lead = await this.row(id);
    if (lead.status !== 'open') conflict('the lead is converted or dismissed');
    const acc = asBody(b.account ?? bad('account is required'));
    const existingId = typeof acc.accountId === 'string' ? acc.accountId : null;
    const newName = typeof acc.name === 'string' ? nonEmpty(acc.name) : null;
    if (!existingId && !newName) bad('give an existing account (accountId) or a name for a new one');
    if (existingId) await this.access.requireEdit(userId, 'account', existingId);
    const siren =
      acc.siren === undefined
        ? null
        : ((await this.accounts.parse({ siren: acc.siren }, true)).siren ?? null);
    if (!existingId && b.ackDuplicates !== true) {
      const matches = await this.duplicates.forAccount(userId, { name: newName as string, siren });
      if (matches.length > 0) fail(409, 'duplicates', 'similar accounts exist', { matches });
    }
    const after = new After();
    const made = await this.db.tx(async (c) => {
      const account = existingId
        ? await this.accounts.row(existingId)
        : await this.accounts.insert(c, userId, { name: newName as string, siren, origin: 'lead' }, after);
      let contact: ContactRow | null = null;
      if (b.createContact !== false) {
        const [first, ...rest] = (lead.name ?? lead.email ?? 'Contact').split(/\s+/);
        const last = rest.length > 0 ? rest.join(' ') : first;
        contact = await this.contacts.insert(
          c,
          userId,
          {
            firstName: rest.length > 0 ? first : null,
            lastName: last,
            accountId: account.id,
            emails: lead.email ? [{ address: lead.email }] : [],
            phones: lead.phone ? [{ number: lead.phone }] : [],
            origin: 'lead',
          },
          after,
          (o, t) => this.accounts.resolveTeam(userId, o, t),
          account.team_id,
        );
      }
      let opportunity = null;
      if (b.opportunity) {
        const o = asBody(b.opportunity);
        const parsed = this.opportunities.parse(
          {
            ...o,
            accountId: account.id,
            amount: o.amount ?? 0,
            expectedCloseOn: o.expectedCloseOn ?? addDays(this.clock.today(), 30),
          },
          false,
        );
        opportunity = await this.opportunities.insert(
          c,
          userId,
          auth,
          {
            ...(parsed as { name: string; amount: number; expectedCloseOn: string }),
            accountId: account.id,
            leadId: id,
            source: lead.source_label,
            contacts: contact ? [{ contactId: contact.id, role: 'decision_maker' }] : [],
            followUp: { dueOn: addDays(this.clock.today(), 2), action: 'call' },
          },
          after,
        );
      }
      const converted = {
        accountUrn: this.urns.account(account.id),
        contactUrn: contact ? this.urns.contact(contact.id) : null,
        opportunityUrn: opportunity ? this.urns.opportunity(opportunity.id) : null,
      };
      await c.query("UPDATE leads SET status = 'converted', converted = $2 WHERE id = $1", [
        id,
        JSON.stringify(converted),
      ]);
      await this.activities.add(c, {
        kind: 'system',
        title: `Lead qualifié (${lead.source_label ?? lead.source})`,
        text: lead.message,
        authorId: userId,
        accountId: account.id,
        contactId: contact?.id ?? null,
      });
      return { account, contact, opportunity };
    });
    await after.run();
    return made;
  }
}
