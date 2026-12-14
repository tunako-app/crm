import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { type AccountRow, Accounts } from './accounts.service';
import { Audit } from './audit';
import { PeerError } from './clients/http';
import { frVatOfSiren, RegisterClient, type RegisterCompany } from './clients/register';
import { Urns } from './urns';
import { type Body, bad, fail, missing, unprocessable } from './util';

type Field = {
  field: 'name' | 'legalForm' | 'address' | 'sector' | 'vatNumber';
  current: unknown;
  proposed: unknown;
};

/**
 * CRM-012: ask the public company register for what it knows of the account's SIREN, ON DEMAND and only for the
 * SIREN. It answers values field by field; nothing is written until a person ticks fields and applies them. No
 * automatic enrichment, no paid provider.
 */
@Injectable()
export class Enrichment {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly accounts: Accounts,
    private readonly register: RegisterClient,
    private readonly audit: Audit,
    private readonly urns: Urns,
  ) {}

  private fieldsOf(a: AccountRow, c: RegisterCompany): Field[] {
    const out: Field[] = [];
    if (c.name && c.name !== a.name) out.push({ field: 'name', current: a.name, proposed: c.name });
    if (c.legalForm && c.legalForm !== a.legal_form)
      out.push({ field: 'legalForm', current: a.legal_form, proposed: c.legalForm });
    const addr = Object.fromEntries(Object.entries(c.address).filter(([, v]) => v));
    const same = Object.entries(addr).every(([k, v]) => (a.address as Record<string, string>)[k] === v);
    if (Object.keys(addr).length > 0 && !same)
      out.push({
        field: 'address',
        current: Object.keys(a.address).length ? a.address : null,
        proposed: addr,
      });
    if (c.sector && c.sector !== a.sector)
      out.push({ field: 'sector', current: a.sector, proposed: c.sector });
    const vat = frVatOfSiren(c.siren);
    if (!a.vat_number || a.vat_number.replace(/\s/g, '') !== vat)
      out.push({ field: 'vatNumber', current: a.vat_number, proposed: vat });
    return out;
  }

  private async ask(a: AccountRow): Promise<RegisterCompany> {
    if (!a.siren) unprocessable('no-siren', 'the account has no SIREN');
    try {
      const c = await this.register.lookup(a.siren as string);
      return c ?? missing('the register does not know that SIREN');
    } catch (err) {
      if (err instanceof PeerError && err.status === 422)
        unprocessable('no-connector', 'no company register is set');
      throw err;
    }
  }

  async propose(userId: string, id: string) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'account', id);
    if (!(await this.register.configured())) unprocessable('no-connector', 'no company register is set');
    const a = await this.accounts.row(id);
    const c = await this.ask(a);
    const fields = this.fieldsOf(a, c);
    const proposal = {
      source: { name: 'Annuaire des entreprises (registre public)', url: c.sourceUrl },
      retrievedAt: new Date().toISOString(),
      fields,
    };
    await this.db.query(
      `INSERT INTO enrichment_proposals (account_id, proposal, created_at) VALUES ($1, $2, now())
       ON CONFLICT (account_id) DO UPDATE SET proposal = $2, created_at = now()`,
      [id, JSON.stringify(proposal)],
    );
    return proposal;
  }

  async apply(userId: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'account', id);
    if (!Array.isArray(b.fields) || b.fields.length === 0) bad('fields must list at least one field');
    const { rows } = await this.db.query<{ proposal: { fields: Field[] }; created_at: Date }>(
      'SELECT * FROM enrichment_proposals WHERE account_id = $1',
      [id],
    );
    if (!rows[0] || Date.now() - rows[0].created_at.getTime() > 3_600_000)
      fail(409, 'expired', 'ask the register again');
    const a = await this.accounts.row(id);
    const fresh = this.fieldsOf(a, await this.ask(a));
    const chosen = (b.fields as string[]).map((name) => {
      const asked = rows[0].proposal.fields.find((f) => f.field === name) ?? bad(`${name} was not proposed`);
      const now = fresh.find((f) => f.field === name);
      if (!now || JSON.stringify(now.proposed) !== JSON.stringify((asked as Field).proposed))
        fail(409, 'changed', 'the proposal changed: ask again');
      return asked as Field;
    });
    const set = {
      name: a.name,
      legal_form: a.legal_form,
      address: a.address,
      sector: a.sector,
      vat_number: a.vat_number,
    } as Record<string, unknown>;
    const old: Record<string, unknown> = {};
    for (const f of chosen) {
      const col = {
        name: 'name',
        legalForm: 'legal_form',
        address: 'address',
        sector: 'sector',
        vatNumber: 'vat_number',
      }[f.field] as string;
      old[f.field] = set[col];
      set[col] = f.field === 'address' ? { ...a.address, ...(f.proposed as object) } : f.proposed;
    }
    await this.db.tx(async (c) => {
      await c.query(
        'UPDATE accounts SET name = $2, legal_form = $3, address = $4, sector = $5, vat_number = $6, updated_at = now() WHERE id = $1',
        [id, set.name, set.legal_form, JSON.stringify(set.address), set.sector, set.vat_number],
      );
      await this.audit.log(
        'enrichment.applied',
        userId,
        this.urns.account(id),
        {
          fields: chosen.map((f) => f.field),
          old,
          new: Object.fromEntries(chosen.map((f) => [f.field, f.proposed])),
        },
        c,
      );
      await this.accounts.announce(
        c,
        'updated',
        { ...a, name: set.name as string, address: set.address as AccountRow['address'] },
        userId,
      );
      await c.query('DELETE FROM enrichment_proposals WHERE account_id = $1', [id]);
    });
    return this.accounts.get(userId, id);
  }
}
