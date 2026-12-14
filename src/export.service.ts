import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Audit } from './audit';
import { Catalog } from './catalog';
import { Opportunities } from './opportunities.service';
import { Urns } from './urns';
import { bad, csvLine, Where } from './util';

/** CSV with stable identifiers (`id`, `urn` first), so that a later import updates and never duplicates (CRM-065). */
@Injectable()
export class Exports {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly urns: Urns,
    private readonly opportunities: Opportunities,
  ) {}

  async csv(userId: string, object: string, f: Record<string, string | undefined>): Promise<string> {
    await this.access.requireRole(userId, 'manager');
    if (!['accounts', 'contacts', 'opportunities'].includes(object))
      bad('object must be accounts, contacts or opportunities');
    const type = object === 'accounts' ? 'account' : object === 'contacts' ? 'contact' : 'opportunity';
    const fields = await this.catalog.customFields(type);
    let lines: string[];
    if (object === 'opportunities') {
      const w = await this.opportunities.filter(userId, {
        pipelineId: f.pipelineId,
        teamId: f.teamId,
        status: 'all',
      });
      const { rows } = await this.db.query<any>(
        `SELECT o.*, s.name AS stage_name, a.name AS account_name FROM opportunities o JOIN stages s ON s.id = o.stage_id LEFT JOIN accounts a ON a.id = o.account_id ${w.sql} ORDER BY o.created_at`,
        w.params,
      );
      lines = [
        csvLine([
          'id',
          'urn',
          'name',
          'account',
          'accountId',
          'stage',
          'status',
          'amount',
          'currency',
          'expectedCloseOn',
          'closedOn',
          'ownerId',
          'product',
          'source',
          ...fields.map((x) => `custom.${x.key}`),
        ]),
        ...rows.map((r) =>
          csvLine([
            r.id,
            this.urns.opportunity(r.id),
            r.name,
            r.account_name,
            r.account_id,
            r.stage_name,
            r.status,
            r.amount,
            r.currency,
            r.expected_close_on,
            r.closed_on,
            r.owner_id,
            r.product,
            r.source,
            ...fields.map((x) => r.custom[x.key] as string),
          ]),
        ),
      ];
    } else {
      const ids = await this.access.viewableIds(userId, type);
      const w = new Where().and('id = ANY(?)', ids);
      if (f.teamId) w.and('team_id = ?', f.teamId);
      const { rows } = await this.db.query<any>(
        `SELECT * FROM ${object} ${w.sql} ORDER BY created_at`,
        w.params,
      );
      lines =
        object === 'accounts'
          ? [
              csvLine([
                'id',
                'urn',
                'name',
                'siren',
                'vatNumber',
                'sector',
                'legalForm',
                'phone',
                'website',
                'billingEmail',
                'line1',
                'postalCode',
                'city',
                'country',
                'ownerId',
                'tags',
                ...fields.map((x) => `custom.${x.key}`),
              ]),
              ...rows.map((r) =>
                csvLine([
                  r.id,
                  this.urns.account(r.id),
                  r.name,
                  r.siren,
                  r.vat_number,
                  r.sector,
                  r.legal_form,
                  r.phone,
                  r.website,
                  r.billing_email,
                  r.address.line1,
                  r.address.postalCode,
                  r.address.city,
                  r.address.country,
                  r.owner_id,
                  r.tags.join(','),
                  ...fields.map((x) => r.custom[x.key] as string),
                ]),
              ),
            ]
          : [
              csvLine([
                'id',
                'urn',
                'firstName',
                'lastName',
                'jobTitle',
                'role',
                'accountId',
                'email',
                'phone',
                'ownerId',
                'tags',
                ...fields.map((x) => `custom.${x.key}`),
              ]),
              ...rows.map((r) =>
                csvLine([
                  r.id,
                  this.urns.contact(r.id),
                  r.first_name,
                  r.last_name,
                  r.job_title,
                  r.role,
                  r.account_id,
                  r.emails.map((e: { address: string }) => e.address).join(','),
                  r.phones.map((p: { number: string }) => p.number).join(','),
                  r.owner_id,
                  r.tags.join(','),
                  ...fields.map((x) => r.custom[x.key] as string),
                ]),
              ),
            ];
    }
    await this.audit.log('export.csv', userId, null, { object, lines: lines.length - 1 });
    return `﻿${lines.join('\n')}\n`;
  }
}
