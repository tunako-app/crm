import { Injectable, Logger } from '@nestjs/common';
import { Peers } from './http';

export interface MailThread {
  id: string;
  urn?: string | null;
  subject: string;
  snippet: string;
  lastMessageAt: string;
  from: Array<{ name?: string | null; address: string }>;
}

export interface MailEvent {
  id: string;
  urn: string;
  title: string;
  start: string;
}

/** Mail: the shared address book of kind `crm` (T-106), and the reads that make the timeline (T-064). */
@Injectable()
export class MailClient {
  private readonly log = new Logger('MailClient');

  constructor(private readonly peers: Peers) {}

  enabled = () => this.peers.on('mail');

  /**
   * Mail's CRM address book is written by the CRM's service account only (Mail answers 403 to a person, even the
   * owner of the contact): the person's own token is the fallback for an install with no service account, where the
   * mirror then fails and is only logged.
   */
  private bookAuth = (auth: string) => this.peers.serviceAuth ?? auth;

  /** Mirrors a contact into Mail's CRM address book; `source` makes it idempotent per contact. */
  async upsertContact(
    auth: string,
    c: {
      urn: string;
      name: string;
      emails: Array<{ address: string; label?: string }>;
      phones: Array<{ number: string }>;
      jobTitle?: string | null;
      organization?: string | null;
    },
  ): Promise<string | null> {
    if (!this.enabled()) return null;
    try {
      const made = await this.peers.call<{ id: string }>(
        'mail',
        this.bookAuth(auth),
        'POST',
        '/api/contacts',
        {
          name: c.name,
          emails: c.emails,
          phones: c.phones,
          ...(c.jobTitle ? { jobTitle: c.jobTitle } : {}),
          ...(c.organization ? { organization: c.organization } : {}),
          source: { app: 'crm', urn: c.urn },
        },
      );
      return made.id;
    } catch (err) {
      this.log.warn(`contact not mirrored: ${(err as Error).message}`);
      return null;
    }
  }

  async removeContact(auth: string, mailContactId: string): Promise<void> {
    if (!this.enabled()) return;
    try {
      await this.peers.call(
        'mail',
        this.bookAuth(auth),
        'DELETE',
        `/api/contacts/${encodeURIComponent(mailContactId)}`,
      );
    } catch (err) {
      this.log.warn(`contact not removed from Mail: ${(err as Error).message}`);
    }
  }

  /** The caller's own threads with an address, from every mailbox they may view. Throws when Mail fails. */
  async threads(auth: string, address: string): Promise<MailThread[]> {
    const boxes = await this.peers.call<Array<{ id: string }>>('mail', auth, 'GET', '/api/mailboxes');
    const lists = await Promise.all(
      boxes
        .slice(0, 5)
        .map((b) =>
          this.peers.call<{ items: MailThread[] }>(
            'mail',
            auth,
            'GET',
            `/api/mailboxes/${encodeURIComponent(b.id)}/threads?participant=${encodeURIComponent(address)}&limit=20`,
          ),
        ),
    );
    return lists.flatMap((l) => l.items);
  }

  async meetings(auth: string, address: string): Promise<MailEvent[]> {
    const from = new Date(Date.now() - 2 * 365 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const events = await this.peers.call<Array<MailEvent & { kind?: string }>>(
      'mail',
      auth,
      'GET',
      `/api/events?attendee=${encodeURIComponent(address)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=50`,
    );
    return events.filter((e) => !e.kind || e.kind === 'event' || e.kind === 'booking');
  }
}
