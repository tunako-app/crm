import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access, atLeast } from './access';
import { Audit } from './audit';
import { Names } from './names';
import { Urns } from './urns';
import { type Body, bad, forbidden, missing, newId, type Queryable } from './util';

export type StoredKind =
  | 'note'
  | 'call'
  | 'visit'
  | 'task'
  | 'document'
  | 'quote'
  | 'signature'
  | 'invoice'
  | 'stage'
  | 'system';

export interface NewActivity {
  kind: StoredKind;
  title: string;
  text?: string | null;
  occurredAt?: Date | string;
  authorId?: string | null;
  attachments?: string[];
  subjectUrn?: string | null;
  accountId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
}

const WRITTEN = ['note', 'call', 'visit'];
const TITLES: Record<string, string> = {
  note: 'Note',
  call: "Compte rendu d'appel",
  visit: 'Compte rendu de visite',
};

/** The write side of the timeline: notes written by people, and the facts the CRM and other apps recorded. */
@Injectable()
export class Activities {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly urns: Urns,
    private readonly names: Names,
  ) {}

  /** Records an entry and moves the "last activity" of everything it shows on. */
  async add(q: Queryable, a: NewActivity): Promise<string> {
    const id = newId();
    const at = a.occurredAt ?? new Date();
    await q.query(
      `INSERT INTO activities (id, kind, title, text, occurred_at, author_id, attachments, subject_urn, account_id, contact_id, opportunity_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        a.kind,
        a.title,
        a.text ?? null,
        at,
        a.authorId ?? null,
        JSON.stringify(a.attachments ?? []),
        a.subjectUrn ?? null,
        a.accountId ?? null,
        a.contactId ?? null,
        a.opportunityId ?? null,
      ],
    );
    await this.touch(q, a, at);
    return id;
  }

  async touch(
    q: Queryable,
    r: { accountId?: string | null; contactId?: string | null; opportunityId?: string | null },
    at: Date | string = new Date(),
  ): Promise<void> {
    const bump = (table: string, id: string) =>
      q.query(
        `UPDATE ${table} SET last_activity_at = greatest(coalesce(last_activity_at, $2), $2) WHERE id = $1`,
        [id, at],
      );
    if (r.accountId) await bump('accounts', r.accountId);
    if (r.contactId) await bump('contacts', r.contactId);
    if (r.opportunityId) await bump('opportunities', r.opportunityId);
  }

  /** `POST /api/activities`: a note, a call or a visit on an account, a contact or an opportunity. */
  async create(userId: string, b: Body): Promise<string> {
    await this.access.requireRole(userId, 'sales');
    const rec = this.urns.mine(typeof b.recordUrn === 'string' ? b.recordUrn : null);
    if (!rec || rec.type === 'lead')
      return bad('recordUrn must name an account, a contact or an opportunity');
    if (!WRITTEN.includes(b.kind as string)) bad('kind must be note, call or visit');
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    const attachments = Array.isArray(b.attachments) ? (b.attachments as string[]) : [];
    if (!text && attachments.length === 0) bad('a note needs a text or an attachment');
    if (text.length > 10000 || attachments.length > 10)
      bad('a note is 10 000 characters and 10 attachments at most');
    const at = typeof b.occurredAt === 'string' ? new Date(b.occurredAt) : new Date();
    if (Number.isNaN(at.getTime())) bad('occurredAt must be a date and time');
    await this.access.requireEdit(userId, rec.type, rec.id);
    const ref = await this.refs(rec);
    return this.db.tx((c) =>
      this.add(c, {
        kind: b.kind as StoredKind,
        title: TITLES[b.kind as string],
        text,
        occurredAt: at,
        authorId: userId,
        attachments,
        ...ref,
      }),
    );
  }

  /** Which account, contact and opportunity an entry about this record shows on. */
  async refs(rec: { type: string; id: string }) {
    if (rec.type === 'account') return { accountId: rec.id };
    if (rec.type === 'contact') {
      const { rows } = await this.db.query<{ account_id: string | null }>(
        'SELECT account_id FROM contacts WHERE id = $1',
        [rec.id],
      );
      if (!rows[0]) missing('contact not found');
      return { contactId: rec.id, accountId: rows[0].account_id };
    }
    const { rows } = await this.db.query<{ account_id: string | null }>(
      'SELECT account_id FROM opportunities WHERE id = $1',
      [rec.id],
    );
    if (!rows[0]) missing('opportunity not found');
    return { opportunityId: rec.id, accountId: rows[0].account_id };
  }

  /** The author may change or delete their note for a day; a manager always may. Only the three written kinds. */
  private async mayChange(userId: string, id: string) {
    const { rows } = await this.db.query<{
      kind: string;
      author_id: string | null;
      created_at: Date;
      account_id: string | null;
      opportunity_id: string | null;
      contact_id: string | null;
    }>('SELECT * FROM activities WHERE id = $1', [id]);
    const a = rows[0] ?? missing('entry not found');
    if (!WRITTEN.includes(a.kind)) forbidden('only notes, calls and visits can be changed');
    const manager = atLeast(await this.access.roleOf(userId), 'manager');
    const fresh = Date.now() - a.created_at.getTime() < 86_400_000;
    if (!manager && !(a.author_id === userId && fresh))
      forbidden('only the author within a day, or a manager');
    return a;
  }

  async update(userId: string, id: string, b: Body): Promise<void> {
    await this.mayChange(userId, id);
    const sets: string[] = [];
    const params: unknown[] = [id];
    if (b.text !== undefined) {
      if (typeof b.text !== 'string' || b.text.length > 10000)
        bad('text must be a string of 10 000 characters at most');
      params.push(b.text);
      sets.push(`text = $${params.length}`);
    }
    if (b.kind !== undefined) {
      if (!WRITTEN.includes(b.kind as string)) bad('kind must be note, call or visit');
      params.push(b.kind, TITLES[b.kind as string]);
      sets.push(`kind = $${params.length - 1}`, `title = $${params.length}`);
    }
    if (b.occurredAt !== undefined) {
      const d = new Date(String(b.occurredAt));
      if (Number.isNaN(d.getTime())) bad('occurredAt must be a date and time');
      params.push(d);
      sets.push(`occurred_at = $${params.length}`);
    }
    if (sets.length > 0)
      await this.db.query(`UPDATE activities SET ${sets.join(', ')} WHERE id = $1`, params);
  }

  async remove(userId: string, id: string): Promise<void> {
    const a = await this.mayChange(userId, id);
    await this.db.query('DELETE FROM activities WHERE id = $1', [id]);
    const subject = a.opportunity_id
      ? this.urns.opportunity(a.opportunity_id)
      : a.account_id
        ? this.urns.account(a.account_id)
        : null;
    await this.audit.log('note.deleted', userId, subject, { kind: a.kind });
  }

  /** One stored entry as the timeline shows it. */
  async entry(userId: string, id: string) {
    const { rows } = await this.db.query<any>('SELECT * FROM activities WHERE id = $1', [id]);
    const r = rows[0] ?? missing('entry not found');
    const manager = atLeast(await this.access.roleOf(userId), 'manager');
    return {
      id: r.id,
      kind: r.kind,
      at: r.occurred_at,
      title: r.title,
      excerpt: r.text,
      actor: r.author_id ? { userId: r.author_id, name: await this.names.one(r.author_id) } : null,
      subjectUrn: r.subject_urn,
      recordUrns: [
        ...(r.account_id ? [this.urns.account(r.account_id)] : []),
        ...(r.contact_id ? [this.urns.contact(r.contact_id)] : []),
        ...(r.opportunity_id ? [this.urns.opportunity(r.opportunity_id)] : []),
      ],
      readThrough: false,
      matchedBy: null,
      attachments: r.attachments,
      editable: ['note', 'call', 'visit'].includes(r.kind) && (manager || r.author_id === userId),
    };
  }
}
