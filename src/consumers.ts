import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventData, TunakoEvent } from '@tunako/contracts';
import { Db, Events, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access, type Role } from './access';
import { Activities } from './activities.service';
import { AdminService } from './admin.service';
import { Billing } from './billing.service';
import { Peers } from './clients/http';
import { Leads } from './leads.service';
import { Names } from './names';
import { Opportunities } from './opportunities.service';
import { idOfUrn, Urns } from './urns';

export const INBOUND_DURABLE = 'crm-inbound';

const ROLES = ['admin', 'manager', 'sales', 'reader'];

/**
 * What the other apps tell the CRM. A new salesperson gets a profile; a departure hands the portfolio to the
 * successor; ID's group roles become `crmteam` tuples; a booking becomes a lead; a finished task, a file in the
 * account folder and the five Sign events land on the timeline; a signed quote wins its opportunity. Every handler
 * is idempotent anyway: the kit's inbox runs it once per event, a redelivery changes nothing.
 */
@Injectable()
export class InboundConsumers implements OnModuleInit {
  private readonly log = new Logger('InboundConsumers');

  constructor(
    private readonly events: Events,
    private readonly outbox: Outbox,
    private readonly db: Db,
    private readonly names: Names,
    private readonly access: Access,
    private readonly admin: AdminService,
    private readonly leads: Leads,
    private readonly activities: Activities,
    private readonly billing: Billing,
    private readonly opportunities: Opportunities,
    private readonly urns: Urns,
    private readonly peers: Peers,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: INBOUND_DURABLE,
      subjects: [
        'app.tunako.people.employee.joined',
        'app.tunako.people.employee.left',
        'app.tunako.id.team.approles.changed',
        'app.tunako.id.user.created',
        'app.tunako.id.user.disabled',
        'app.tunako.id.user.enabled',
        'app.tunako.mail.booking.created',
        'app.tunako.tasks.task.completed',
        'app.tunako.sign.request.sent',
        'app.tunako.sign.request.completed',
        'app.tunako.sign.request.refused',
        'app.tunako.sign.request.cancelled',
        'app.tunako.sign.request.expired',
        'app.tunako.drive.file.created',
      ],
      handler: (e, tx) => this.handle(e, tx),
    });
  }

  async handle(event: TunakoEvent, tx: PoolClient): Promise<void> {
    switch (event.type) {
      case 'app.tunako.people.employee.joined': {
        const d = event.data as EventData<'app.tunako.people.employee.joined'>;
        if (d.userId) await this.names.ensure(d.userId, d.name);
        await this.lifecycle(tx, d.employeeUrn, 'arrival', 'done', null);
        return;
      }
      case 'app.tunako.people.employee.left':
        return this.left(event.data as EventData<'app.tunako.people.employee.left'>, tx);
      case 'app.tunako.id.team.approles.changed': {
        const d = event.data as EventData<'app.tunako.id.team.approles.changed'>;
        const raw = d.appRoles.find((r) => r.app === 'crm')?.role.replace(/^crm:/, '') ?? 'none';
        const role: Role = ROLES.includes(raw) ? (raw as Role) : 'none';
        const teamId = idOfUrn(d.teamUrn);
        const { rows } = await this.db.query<{ account_visibility: 'team' | 'organization' }>(
          'SELECT account_visibility FROM crm_teams WHERE team_id = $1',
          [teamId],
        );
        await this.admin.applyTeam(
          teamId,
          role,
          rows[0]?.account_visibility ?? 'team',
          this.peers.serviceAuth ?? undefined,
        );
        return;
      }
      case 'app.tunako.id.user.created': {
        const d = event.data as EventData<'app.tunako.id.user.created'>;
        await this.names.ensure(d.userId, d.name);
        return;
      }
      case 'app.tunako.id.user.disabled':
        await this.names.setActive((event.data as EventData<'app.tunako.id.user.disabled'>).userId, false);
        return;
      case 'app.tunako.id.user.enabled':
        await this.names.setActive((event.data as EventData<'app.tunako.id.user.enabled'>).userId, true);
        return;
      case 'app.tunako.mail.booking.created':
        return this.booked(event.data as EventData<'app.tunako.mail.booking.created'>);
      case 'app.tunako.tasks.task.completed':
        return this.taskDone(event.data as EventData<'app.tunako.tasks.task.completed'>);
      case 'app.tunako.sign.request.sent': {
        const d = event.data as EventData<'app.tunako.sign.request.sent'>;
        return this.signed(
          d.originUrn,
          d.requestUrn,
          'in_progress',
          'Demande de signature envoyée',
          null,
          false,
        );
      }
      case 'app.tunako.sign.request.completed': {
        const d = event.data as EventData<'app.tunako.sign.request.completed'>;
        return this.signed(d.originUrn, d.requestUrn, 'signed', 'Devis signé', null, true);
      }
      case 'app.tunako.sign.request.refused':
      case 'app.tunako.sign.request.cancelled':
      case 'app.tunako.sign.request.expired': {
        const d = event.data as EventData<'app.tunako.sign.request.refused'>;
        const title = {
          refused: 'Signature refusée',
          cancelled: 'Signature annulée',
          expired: 'Signature expirée',
        }[d.outcome];
        return this.signed(d.originUrn, d.requestUrn, d.outcome, title, d.reason ?? null, false);
      }
      case 'app.tunako.drive.file.created':
        return this.fileAdded(event.data as EventData<'app.tunako.drive.file.created'>);
      default:
        return;
    }
  }

  private lifecycle(
    tx: PoolClient,
    employeeUrn: string,
    phase: 'arrival' | 'departure',
    status: 'done' | 'failed',
    reason: string | null,
  ) {
    return this.outbox.add(
      tx,
      'app.tunako.crm.lifecycle.reported',
      employeeUrn,
      { employeeUrn, phase, status, reason, refs: [] },
      'system',
    );
  }

  /** A salesperson leaves: their portfolio goes to the successor People named, else a manager does it by hand. */
  private async left(d: EventData<'app.tunako.people.employee.left'>, tx: PoolClient): Promise<void> {
    if (!d.userId) return void (await this.lifecycle(tx, d.employeeUrn, 'departure', 'done', null));
    const to = d.successors?.crm;
    const owned = await this.db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM accounts WHERE owner_id = $1) + (SELECT count(*) FROM opportunities WHERE owner_id = $1 AND status = 'open')
         + (SELECT count(*) FROM contacts WHERE owner_id = $1) + (SELECT count(*) FROM leads WHERE owner_id = $1 AND status = 'open') AS n`,
      [d.userId],
    );
    if (Number(owned.rows[0].n) === 0)
      return void (await this.lifecycle(tx, d.employeeUrn, 'departure', 'done', null));
    if (!to)
      return void (await this.lifecycle(
        tx,
        d.employeeUrn,
        'departure',
        'failed',
        'no successor for the CRM: a manager must reassign the portfolio',
      ));
    try {
      await this.admin.reassign(
        'system',
        this.peers.serviceAuth ?? '',
        { fromUserId: d.userId, toUserId: to },
        'departure',
      );
      await this.lifecycle(tx, d.employeeUrn, 'departure', 'done', null);
    } catch (err) {
      this.log.warn(`portfolio of ${d.userId} not handed over: ${(err as Error).message}`);
      await this.lifecycle(tx, d.employeeUrn, 'departure', 'failed', (err as Error).message.slice(0, 200));
    }
  }

  /** A booking page was used: a lead, or a note on the contact when the guest is already one (CRM-017). */
  private async booked(d: EventData<'app.tunako.mail.booking.created'>): Promise<void> {
    const { rows } = await this.db.query<{ id: string; account_id: string | null }>(
      `SELECT c.id, c.account_id FROM contacts c WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(c.emails) e WHERE lower(e->>'address') = $1) LIMIT 1`,
      [d.guestEmail.toLowerCase()],
    );
    if (rows[0]) {
      await this.activities.add(this.db, {
        kind: 'system',
        title: `Rendez-vous réservé : ${d.bookingPageName}`,
        subjectUrn: d.eventUrn,
        contactId: rows[0].id,
        accountId: rows[0].account_id,
        occurredAt: d.start,
      });
      return;
    }
    const key = `booking-${d.eventUrn}`;
    const dup = await this.db.query('SELECT 1 FROM leads WHERE idempotency_key = $1', [key]);
    if (dup.rows.length > 0) return;
    const teamId = await this.leads.defaultTeam(d.hostId).catch(() => null);
    if (!teamId) return void this.log.warn(`booking ${d.eventUrn}: no CRM team can receive the lead`);
    const lead = await this.leads.insert(this.db, {
      source: 'booking',
      sourceUrn: d.eventUrn,
      sourceLabel: `Réservation : ${d.bookingPageName}`,
      name: d.guestName,
      email: d.guestEmail,
      message: d.bookingPageName,
      appointmentAt: d.start,
      ownerId: d.hostId,
      teamId,
      idempotencyKey: key,
    });
    await this.access.write(this.access.tuples('lead', lead));
  }

  /** A task made from the CRM is done: the record's last activity moves and the timeline says so (T-110, O-017). */
  private async taskDone(d: EventData<'app.tunako.tasks.task.completed'>): Promise<void> {
    const rec = this.urns.mine(d.sourceUrn);
    if (!rec || rec.type === 'lead') return;
    const ref = await this.activities.refs(rec).catch(() => null);
    if (!ref) return;
    await this.activities.add(this.db, {
      kind: 'task',
      title: 'Tâche terminée',
      text: d.title,
      subjectUrn: d.taskUrn,
      authorId: d.completedBy,
      ...ref,
    });
  }

  private async signed(
    originUrn: string | null | undefined,
    requestUrn: string,
    status: string,
    title: string,
    reason: string | null,
    win: boolean,
  ): Promise<void> {
    const rec = this.urns.mine(originUrn);
    if (!rec || rec.type !== 'opportunity') return;
    const { rows } = await this.db.query('SELECT 1 FROM opportunities WHERE id = $1', [rec.id]);
    if (rows.length === 0) return;
    await this.billing.signatureChanged(rec.id, status as 'sent', title, requestUrn, reason);
    if (win) await this.opportunities.winFromSignature(rec.id, requestUrn);
  }

  /** A file landed in the folder of an account or an opportunity: it shows on the timeline (C-082). */
  private async fileAdded(d: EventData<'app.tunako.drive.file.created'>): Promise<void> {
    if (!d.folderUrn) return;
    const opp = await this.db.query<{ id: string; account_id: string | null }>(
      'SELECT id, account_id FROM opportunities WHERE drive_folder_urn = $1',
      [d.folderUrn],
    );
    const acc = opp.rows[0]
      ? null
      : await this.db.query<{ id: string }>('SELECT id FROM accounts WHERE drive_folder_urn = $1', [
          d.folderUrn,
        ]);
    const target = opp.rows[0]
      ? { opportunityId: opp.rows[0].id, accountId: opp.rows[0].account_id }
      : acc?.rows[0]
        ? { accountId: acc.rows[0].id }
        : null;
    if (!target) return;
    await this.activities.add(this.db, {
      kind: 'document',
      title: `Fichier ajouté : ${d.name}`,
      subjectUrn: d.fileUrn,
      authorId: d.ownerId,
      ...target,
    });
  }
}
