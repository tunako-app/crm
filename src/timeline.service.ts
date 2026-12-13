import { Injectable, Logger } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Billing } from './billing.service';
import { MailClient } from './clients/mail';
import { Names } from './names';
import { Urns } from './urns';
import { bad, clampLimit, offsetOf, page } from './util';

const KINDS = [
  'mail',
  'meeting',
  'call',
  'note',
  'visit',
  'task',
  'document',
  'quote',
  'signature',
  'invoice',
  'stage',
  'system',
];

interface Entry {
  id: string;
  kind: string;
  at: string;
  title: string;
  excerpt: string | null;
  actor: { userId: string | null; name: string } | null;
  subjectUrn: string | null;
  recordUrns: string[];
  readThrough: boolean;
  matchedBy: string | null;
  attachments: string[];
  editable: boolean;
}

/**
 * The timeline of an account, a contact or an opportunity (CRM-008): what the CRM stores, plus what it READS through
 * Mail and Invoicerr with the caller's token and never copies. A source that does not answer is named in
 * `unavailable`; the other entries are still returned.
 */
@Injectable()
export class Timeline {
  private readonly log = new Logger('Timeline');

  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly mail: MailClient,
    private readonly billing: Billing,
  ) {}

  async get(userId: string, auth: string, q: Record<string, string | undefined>) {
    const rec = this.urns.mine(q.recordUrn);
    if (!rec || rec.type === 'lead')
      return bad('recordUrn must name an account, a contact or an opportunity');
    await this.access.requireView(userId, rec.type, rec.id);
    const kinds = q.kinds ? q.kinds.split(',') : null;
    if (kinds?.some((k) => !KINDS.includes(k))) bad('unknown kind');
    const limit = clampLimit(q.limit, 25);
    const offset = offsetOf(q.cursor);
    const entries = await this.stored(userId, rec);
    const unavailable: Array<'mail' | 'invoicerr'> = [];
    const wantsMail = !kinds || kinds.includes('mail') || kinds.includes('meeting');
    if (wantsMail && this.mail.enabled()) {
      const read = await this.readMail(auth, rec);
      if (read === null) unavailable.push('mail');
      else entries.push(...read);
    }
    if ((!kinds || kinds.includes('invoice')) && rec.type === 'account') {
      const inv = await this.billing.timelineEntries(rec.id).catch(() => null);
      if (inv === null) unavailable.push('invoicerr');
      else
        entries.push(
          ...inv.map((i) => ({
            id: i.id,
            kind: 'invoice',
            at: i.at,
            title: i.title,
            excerpt: null,
            actor: null,
            subjectUrn: null,
            recordUrns: [this.urns.account(rec.id)],
            readThrough: true,
            matchedBy: null,
            attachments: [],
            editable: false,
          })),
        );
    }
    entries.sort((a, b) => b.at.localeCompare(a.at));
    const counts: Record<string, number> = { all: entries.length };
    for (const e of entries) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    const shown = kinds ? entries.filter((e) => kinds.includes(e.kind)) : entries;
    const { items, nextCursor } = page(shown.slice(offset, offset + limit + 1), offset, limit);
    return {
      items,
      counts,
      nextCursor,
      ...(unavailable.length > 0 ? { unavailable } : {}),
    };
  }

  private async stored(userId: string, rec: { type: string; id: string }): Promise<Entry[]> {
    const col =
      rec.type === 'account' ? 'account_id' : rec.type === 'contact' ? 'contact_id' : 'opportunity_id';
    const { rows } = await this.db.query<any>(
      `SELECT * FROM activities WHERE ${col} = $1 ORDER BY occurred_at DESC LIMIT 500`,
      [rec.id],
    );
    const names = await this.names.map(rows.map((r) => r.author_id));
    const manager = (await this.access.roleOf(userId)) === 'admin';
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      at: r.occurred_at.toISOString(),
      title: r.title,
      excerpt: r.text ? String(r.text).slice(0, 500) : null,
      actor: r.author_id ? { userId: r.author_id, name: names.get(r.author_id) ?? r.author_id } : null,
      subjectUrn: r.subject_urn,
      recordUrns: [
        ...(r.account_id ? [this.urns.account(r.account_id)] : []),
        ...(r.contact_id ? [this.urns.contact(r.contact_id)] : []),
        ...(r.opportunity_id ? [this.urns.opportunity(r.opportunity_id)] : []),
      ],
      readThrough: false,
      matchedBy: null,
      attachments: r.attachments,
      editable:
        ['note', 'call', 'visit'].includes(r.kind) &&
        (manager || (r.author_id === userId && Date.now() - r.created_at.getTime() < 86_400_000)),
    }));
  }

  /** The addresses of the contacts a record shows: an account's, a contact's own, an opportunity's. At most ten. */
  private async addresses(rec: {
    type: string;
    id: string;
  }): Promise<Array<{ address: string; contactId: string }>> {
    const where =
      rec.type === 'account'
        ? 'c.account_id = $1'
        : rec.type === 'contact'
          ? 'c.id = $1'
          : 'c.id IN (SELECT contact_id FROM opportunity_contacts WHERE opportunity_id = $1)';
    const { rows } = await this.db.query<{ id: string; emails: Array<{ address: string }> }>(
      `SELECT c.id, c.emails FROM contacts c WHERE ${where}`,
      [rec.id],
    );
    const seen = new Set<string>();
    const out: Array<{ address: string; contactId: string }> = [];
    for (const r of rows)
      for (const e of r.emails) {
        const a = e.address.toLowerCase();
        if (!seen.has(a) && out.length < 10) {
          seen.add(a);
          out.push({ address: a, contactId: r.id });
        }
      }
    return out;
  }

  /** Mail and meetings with the contact addresses, with the caller's own rights. Null when Mail did not answer. */
  private async readMail(auth: string, rec: { type: string; id: string }): Promise<Entry[] | null> {
    const addrs = await this.addresses(rec);
    if (addrs.length === 0) return [];
    try {
      const out = new Map<string, Entry>();
      await Promise.all(
        addrs.map(async ({ address, contactId }) => {
          const [threads, meetings] = await Promise.all([
            this.mail.threads(auth, address),
            this.mail.meetings(auth, address),
          ]);
          for (const t of threads)
            out.set(`mail:${t.id}`, {
              id: `mail:${t.id}`,
              kind: 'mail',
              at: t.lastMessageAt,
              title: t.subject || '(sans objet)',
              excerpt: t.snippet?.slice(0, 500) ?? null,
              actor: t.from?.[0] ? { userId: null, name: t.from[0].name || t.from[0].address } : null,
              subjectUrn: t.urn ?? null,
              recordUrns: [this.urns.contact(contactId)],
              readThrough: true,
              matchedBy: address,
              attachments: [],
              editable: false,
            });
          for (const m of meetings)
            out.set(`meeting:${m.id}`, {
              id: `meeting:${m.id}`,
              kind: 'meeting',
              at: m.start,
              title: m.title,
              excerpt: null,
              actor: null,
              subjectUrn: m.urn ?? null,
              recordUrns: [this.urns.contact(contactId)],
              readThrough: true,
              matchedBy: address,
              attachments: [],
              editable: false,
            });
        }),
      );
      return [...out.values()];
    } catch (err) {
      this.log.warn(`Mail did not answer: ${(err as Error).message}`);
      return null;
    }
  }
}
