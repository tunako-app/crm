import { Injectable } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access } from './access';
import { type Address, address, checkTags } from './accounts.service';
import { Audit } from './audit';
import { Catalog, type CustomValues } from './catalog';
import { MailClient } from './clients/mail';
import { Duplicates } from './duplicates';
import { Names } from './names';
import { Urns } from './urns';
import {
  After,
  asBody,
  type Body,
  bad,
  clampLimit,
  fail,
  has,
  isEmail,
  missing,
  newId,
  nonEmpty,
  offsetOf,
  page,
  Where,
} from './util';

const ROLES = ['decision_maker', 'prescriber', 'user', 'other'] as const;
export type ContactRole = (typeof ROLES)[number];
type Email = { address: string; label?: string };
type Phone = { number: string; label?: string };

export interface ContactRow {
  id: string;
  first_name: string | null;
  last_name: string;
  job_title: string | null;
  role: ContactRole | null;
  account_id: string | null;
  emails: Email[];
  phones: Phone[];
  address: Address;
  owner_id: string;
  team_id: string;
  tags: string[];
  custom: CustomValues;
  mail_book_synced: boolean;
  mail_contact_id: string | null;
  origin: string;
  last_activity_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ContactInput {
  firstName?: string | null;
  lastName: string;
  jobTitle?: string | null;
  role?: ContactRole | null;
  accountId?: string | null;
  emails?: Email[];
  phones?: Phone[];
  address?: Address;
  ownerId?: string;
  teamId?: string;
  tags?: string[];
  customFields?: CustomValues;
  origin?: string;
  importId?: string | null;
}

export const fullName = (c: { first_name: string | null; last_name: string }) =>
  [c.first_name, c.last_name].filter(Boolean).join(' ');

function emailList(v: unknown): Email[] {
  if (!Array.isArray(v)) return bad('emails must be a list');
  return v.map((x) => {
    const e = asBody(x);
    if (!isEmail(e.address)) bad('an e-mail address is malformed');
    if (e.label !== undefined && !['professional', 'secondary', 'personal'].includes(e.label as string))
      bad('unknown e-mail label');
    return { address: (e.address as string).trim(), ...(e.label ? { label: e.label as string } : {}) };
  });
}

function phoneList(v: unknown): Phone[] {
  if (!Array.isArray(v)) return bad('phones must be a list');
  return v.map((x) => {
    const p = asBody(x);
    if (typeof p.number !== 'string' || !p.number.trim()) bad('a phone number is empty');
    if (p.label !== undefined && !['landline', 'mobile', 'other'].includes(p.label as string))
      bad('unknown phone label');
    return { number: (p.number as string).trim(), ...(p.label ? { label: p.label as string } : {}) };
  });
}

export function parseRole(v: unknown): ContactRole | null {
  if (v === null || v === undefined) return null;
  if (!ROLES.includes(v as ContactRole)) bad(`role must be one of ${ROLES.join(', ')}`);
  return v as ContactRole;
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

@Injectable()
export class Contacts {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly duplicates: Duplicates,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly mail: MailClient,
  ) {}

  async row(id: string): Promise<ContactRow> {
    const { rows } = await this.db.query<ContactRow>('SELECT * FROM contacts WHERE id = $1', [id]);
    return rows[0] ?? missing('contact not found');
  }

  parse(b: Body, partial: boolean): Partial<ContactInput> {
    const out: Partial<ContactInput> = {};
    if (!partial || has(b, 'lastName')) {
      const n = typeof b.lastName === 'string' ? nonEmpty(b.lastName) : null;
      if (!n) bad('lastName is required');
      out.lastName = n as string;
    }
    if (has(b, 'firstName')) out.firstName = typeof b.firstName === 'string' ? nonEmpty(b.firstName) : null;
    if (has(b, 'jobTitle')) out.jobTitle = typeof b.jobTitle === 'string' ? nonEmpty(b.jobTitle) : null;
    if (has(b, 'role')) out.role = parseRole(b.role);
    if (has(b, 'accountId')) out.accountId = typeof b.accountId === 'string' ? b.accountId : null;
    if (b.emails !== undefined) out.emails = emailList(b.emails);
    if (b.phones !== undefined) out.phones = phoneList(b.phones);
    if (b.address !== undefined) out.address = address(b.address);
    const tags = checkTags(b);
    if (tags) out.tags = tags;
    if (typeof b.ownerId === 'string') out.ownerId = b.ownerId;
    if (typeof b.teamId === 'string') out.teamId = b.teamId;
    if (b.customFields !== undefined) out.customFields = asBody(b.customFields) as CustomValues;
    return out;
  }

  /** Inserts a contact in the caller's transaction. With an account it follows the account's team. */
  async insert(
    c: PoolClient,
    userId: string,
    input: ContactInput,
    after: After,
    resolveTeam: (ownerId: string, teamId?: string) => Promise<string>,
    accountTeam?: string,
  ): Promise<ContactRow> {
    const ownerId = input.ownerId ?? userId;
    const teamId = accountTeam ?? (await resolveTeam(ownerId, input.teamId));
    const custom = await this.catalog.checkCustom('contact', input.customFields);
    const { rows } = await c.query<ContactRow>(
      `INSERT INTO contacts (id, first_name, last_name, job_title, role, account_id, emails, phones, address, owner_id,
         team_id, tags, custom, origin, import_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [
        newId(),
        input.firstName ?? null,
        input.lastName,
        input.jobTitle ?? null,
        input.role ?? null,
        input.accountId ?? null,
        JSON.stringify(input.emails ?? []),
        JSON.stringify(input.phones ?? []),
        JSON.stringify(input.address ?? {}),
        ownerId,
        teamId,
        input.tags ?? [],
        JSON.stringify(custom),
        input.origin ?? 'manual',
        input.importId ?? null,
        userId,
      ],
    );
    const row = rows[0];
    after.add(() => this.access.write(this.access.tuples('contact', row)));
    return row;
  }

  /** Mirrors a contact with an address into Mail's CRM address book, and remembers Mail's id for it. */
  async mirror(auth: string, row: ContactRow, accountName: string | null): Promise<void> {
    if (row.emails.length === 0) return;
    const mailId = await this.mail.upsertContact(auth, {
      urn: this.urns.contact(row.id),
      name: fullName(row),
      emails: row.emails,
      phones: row.phones,
      jobTitle: row.job_title,
      organization: accountName,
    });
    await this.db.query(
      'UPDATE contacts SET mail_book_synced = $2, mail_contact_id = coalesce($3, mail_contact_id) WHERE id = $1',
      [row.id, mailId !== null, mailId],
    );
  }

  async create(userId: string, b: Body, resolveTeam: (o: string, t?: string) => Promise<string>) {
    await this.access.requireRole(userId, 'sales');
    const input = this.parse(b, false) as ContactInput;
    let accountTeam: string | undefined;
    if (input.accountId) {
      await this.access.requireEdit(userId, 'account', input.accountId);
      const { rows } = await this.db.query<{ team_id: string }>(
        'SELECT team_id FROM accounts WHERE id = $1',
        [input.accountId],
      );
      if (!rows[0]) bad('unknown account');
      accountTeam = rows[0].team_id;
    }
    if (b.ackDuplicates !== true) {
      const matches = await this.duplicates.forContact(userId, {
        emails: (input.emails ?? []).map((e) => e.address),
      });
      if (matches.length > 0) fail(409, 'duplicates', 'similar contacts exist', { matches });
    }
    const after = new After();
    const row = await this.db.tx((c) => this.insert(c, userId, input, after, resolveTeam, accountTeam));
    return { row, after };
  }

  async update(userId: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'contact', id);
    const old = await this.row(id);
    const p = this.parse(b, true);
    if (has(b, 'accountId') && p.accountId) await this.access.requireEdit(userId, 'account', p.accountId);
    if (p.emails && b.ackDuplicates !== true) {
      const matches = await this.duplicates.forContact(userId, {
        emails: p.emails.map((e) => e.address),
        excludeId: id,
      });
      if (matches.length > 0) fail(409, 'duplicates', 'similar contacts exist', { matches });
    }
    const custom = await this.catalog.checkCustom('contact', p.customFields, old.custom);
    const accountId = has(b, 'accountId') ? (p.accountId ?? null) : old.account_id;
    let teamId = old.team_id;
    if (accountId && accountId !== old.account_id) {
      const { rows } = await this.db.query<{ team_id: string }>(
        'SELECT team_id FROM accounts WHERE id = $1',
        [accountId],
      );
      if (!rows[0]) bad('unknown account');
      teamId = rows[0].team_id;
    }
    const ownerId = p.ownerId ?? old.owner_id;
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<ContactRow>(
        `UPDATE contacts SET first_name = $2, last_name = $3, job_title = $4, role = $5, account_id = $6, emails = $7,
           phones = $8, address = $9, owner_id = $10, team_id = $11, tags = $12, custom = $13, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          has(b, 'firstName') ? p.firstName : old.first_name,
          p.lastName ?? old.last_name,
          has(b, 'jobTitle') ? p.jobTitle : old.job_title,
          has(b, 'role') ? p.role : old.role,
          accountId,
          JSON.stringify(p.emails ?? old.emails),
          JSON.stringify(p.phones ?? old.phones),
          JSON.stringify(p.address ?? old.address),
          ownerId,
          teamId,
          p.tags ?? old.tags,
          JSON.stringify(custom),
        ],
      );
      if (accountId !== old.account_id)
        await this.audit.log(
          'contact.moved',
          userId,
          this.urns.contact(id),
          { from: old.account_id, to: accountId },
          c,
        );
      return rows[0];
    });
    if (old.account_id !== row.account_id || old.owner_id !== row.owner_id || old.team_id !== row.team_id) {
      await this.access.remove(this.access.tuples('contact', old));
      await this.access.write(this.access.tuples('contact', row));
    }
    return row;
  }

  async remove(userId: string, auth: string, id: string): Promise<void> {
    await this.access.requireRole(userId, 'manager');
    await this.access.requireEdit(userId, 'contact', id);
    const c = await this.row(id);
    await this.db.tx(async (tx) => {
      await tx.query('DELETE FROM contacts WHERE id = $1', [id]);
      await this.audit.log('record.deleted', userId, this.urns.contact(id), { name: fullName(c) }, tx);
      await this.outbox.addDeleted(tx, this.urns.contact(id), userId);
    });
    await this.access.remove(this.access.tuples('contact', c));
    if (c.mail_contact_id) await this.mail.removeContact(auth, c.mail_contact_id);
  }

  // ---- reads ----

  async toOut(userId: string, rows: ContactRow[]) {
    const names = await this.names.map(rows.map((r) => r.owner_id));
    const accountIds = [...new Set(rows.map((r) => r.account_id).filter((x): x is string => !!x))];
    const accounts = new Map<string, { name: string; unpaid: unknown }>();
    if (accountIds.length > 0) {
      const { rows: a } = await this.db.query<{ id: string; name: string; unpaid: unknown }>(
        'SELECT id, name, unpaid FROM accounts WHERE id = ANY($1)',
        [accountIds],
      );
      for (const x of a) accounts.set(x.id, x);
    }
    const { rows: counts } = await this.db.query<{ contact_id: string; n: string }>(
      `SELECT oc.contact_id, count(*) AS n FROM opportunity_contacts oc JOIN opportunities o ON o.id = oc.opportunity_id
       WHERE o.status = 'open' AND oc.contact_id = ANY($1) GROUP BY oc.contact_id`,
      [rows.map((r) => r.id)],
    );
    const open = new Map(counts.map((c) => [c.contact_id, Number(c.n)]));
    const fields = (await this.catalog.customFields('contact')).filter((f) => f.views.record || f.views.list);
    const canEdit = await Promise.all(rows.map((r) => this.access.may(userId, 'can_edit', 'contact', r.id)));
    return rows.map((r, i) => ({
      id: r.id,
      urn: this.urns.contact(r.id),
      name: fullName(r),
      firstName: r.first_name,
      lastName: r.last_name,
      jobTitle: r.job_title,
      role: r.role ?? undefined,
      accountId: r.account_id,
      accountName: r.account_id ? (accounts.get(r.account_id)?.name ?? null) : null,
      accountUnpaid: r.account_id ? (accounts.get(r.account_id)?.unpaid ?? null) : null,
      emails: r.emails,
      phones: r.phones,
      address: r.address,
      ownerId: r.owner_id,
      ownerName: names.get(r.owner_id),
      tags: r.tags,
      customFields: Object.fromEntries(
        fields.filter((f) => r.custom[f.key] !== undefined).map((f) => [f.key, r.custom[f.key]]),
      ),
      mailBookSynced: r.mail_book_synced,
      openOpportunityCount: open.get(r.id) ?? 0,
      lastActivityAt: r.last_activity_at,
      canEdit: canEdit[i],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async get(userId: string, id: string) {
    await this.access.requireView(userId, 'contact', id);
    return (await this.toOut(userId, [await this.row(id)]))[0];
  }

  private where(ids: string[], f: Record<string, string | undefined>): Where {
    const w = new Where().and('c.id = ANY(?)', ids);
    if (f.q) {
      const l = like(f.q);
      w.and(
        `((coalesce(c.first_name, '') || ' ' || c.last_name) ILIKE ? OR c.emails::text ILIKE ? OR c.phones::text ILIKE ?
          OR EXISTS (SELECT 1 FROM accounts a WHERE a.id = c.account_id AND a.name ILIKE ?))`,
        l,
        l,
        l,
        l,
      );
    }
    if (f.accountId) w.and('c.account_id = ?', f.accountId);
    if (f.tag) w.and('? = ANY(c.tags)', f.tag);
    if (f.ownerId) w.and('c.owner_id = ?', f.ownerId);
    if (f.role) {
      parseRole(f.role);
      w.and('c.role = ?', f.role);
    }
    return w;
  }

  async count(userId: string, f: Record<string, string | undefined>): Promise<number> {
    const w = this.where(await this.access.viewableIds(userId, 'contact'), f);
    const { rows } = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM contacts c ${w.sql}`,
      w.params,
    );
    return Number(rows[0].n);
  }

  async list(userId: string, f: Record<string, string | undefined>) {
    const limit = clampLimit(f.limit);
    const offset = offsetOf(f.cursor);
    const w = this.where(await this.access.viewableIds(userId, 'contact'), f);
    const { rows } = await this.db.query<ContactRow>(
      `SELECT c.* FROM contacts c ${w.sql} ORDER BY lower(c.last_name), lower(coalesce(c.first_name, '')), c.id LIMIT ${limit + 1} OFFSET ${offset}`,
      w.params,
    );
    const { items, nextCursor } = page(rows, offset, limit);
    return { items: await this.toOut(userId, items), nextCursor };
  }

  /** Everything the CRM holds on a person, for an access request (manager). */
  async exportData(userId: string, id: string) {
    await this.access.requireRole(userId, 'manager');
    await this.access.requireView(userId, 'contact', id);
    const c = await this.row(id);
    const { rows: activities } = await this.db.query(
      'SELECT id, kind, title, text, occurred_at, author_id FROM activities WHERE contact_id = $1 ORDER BY occurred_at',
      [id],
    );
    const { rows: opportunities } = await this.db.query(
      `SELECT o.id, o.name, o.status, o.amount, o.currency FROM opportunity_contacts oc JOIN opportunities o ON o.id = oc.opportunity_id WHERE oc.contact_id = $1`,
      [id],
    );
    await this.audit.log('export.person', userId, this.urns.contact(id), { name: fullName(c) });
    return {
      contact: (await this.toOut(userId, [c]))[0],
      customFields: c.custom,
      activities,
      opportunities,
      mailReferences: "read through Mail with the reader's own token: not stored by the CRM",
    };
  }
}
