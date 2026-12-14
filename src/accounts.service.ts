import { Injectable } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access, atLeast } from './access';
import { Audit } from './audit';
import { Catalog, type CustomValues } from './catalog';
import { DriveClient } from './clients/drive';
import { Duplicates } from './duplicates';
import { Names } from './names';
import { Urns } from './urns';
import {
  After,
  asBody,
  type Body,
  bad,
  clampLimit,
  cleanVat,
  fail,
  forbidden,
  has,
  isEmail,
  isSiren,
  isVatNumber,
  missing,
  newId,
  nonEmpty,
  normalizeName,
  offsetOf,
  page,
  type Queryable,
  strings,
  Where,
  withinOneEdit,
} from './util';

export interface Address {
  line1?: string;
  line2?: string;
  postalCode?: string;
  city?: string;
  country?: string;
}

export interface AccountRow {
  id: string;
  name: string;
  siren: string | null;
  vat_number: string | null;
  sector: string | null;
  legal_form: string | null;
  address: Address;
  billing_address: Address;
  billing_email: string | null;
  phone: string | null;
  website: string | null;
  owner_id: string;
  team_id: string;
  tags: string[];
  custom: CustomValues;
  client_since: string | null;
  drive_folder_id: string | null;
  drive_folder_urn: string | null;
  invoicerr_customer_ref: string | null;
  unpaid: Record<string, unknown> | null;
  origin: 'manual' | 'import' | 'lead' | 'invoicerr';
  import_id: string | null;
  last_activity_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AccountInput {
  name: string;
  siren?: string | null;
  vatNumber?: string | null;
  sector?: string | null;
  legalForm?: string | null;
  address?: Address;
  billingAddress?: Address;
  billingEmail?: string | null;
  phone?: string | null;
  website?: string | null;
  ownerId?: string;
  teamId?: string;
  tags?: string[];
  customFields?: CustomValues;
  origin?: AccountRow['origin'];
  importId?: string | null;
}

const ADDRESS_KEYS = ['line1', 'line2', 'postalCode', 'city', 'country'] as const;

export function address(v: unknown, key = 'address'): Address {
  if (v === undefined || v === null) return {};
  const b = asBody(v);
  const out: Address = {};
  for (const k of ADDRESS_KEYS) {
    const x = b[k];
    if (x === undefined || x === null || x === '') continue;
    if (typeof x !== 'string') bad(`${key}.${k} must be a string`);
    out[k] = (x as string).trim();
  }
  return out;
}

export function checkTags(b: Body): string[] | undefined {
  const t = strings(b, 'tags');
  if (!t) return undefined;
  const clean = [...new Set(t.map((x) => x.trim()).filter(Boolean))];
  if (clean.some((x) => x.length > 60)) bad('a tag is 60 characters at most');
  return clean;
}

export function checkSiren(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !isSiren(v.replace(/\s/g, '')))
    bad('siren must be 9 digits that pass the check');
  return (v as string).replace(/\s/g, '');
}

export function checkVat(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !isVatNumber(v)) bad('vatNumber is malformed');
  return cleanVat(v as string);
}

export function checkEmail(v: unknown, key: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (!isEmail(v)) bad(`${key} must be an e-mail address`);
  return v as string;
}

/** The pieces of a list the screens filter on, from the query string or from a saved view. */
export interface AccountFilter {
  segment?: string;
  q?: string;
  tag?: string;
  ownerId?: string;
  teamId?: string;
  importId?: string;
  sort?: string;
  limit?: string;
  cursor?: string;
  viewId?: string;
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

@Injectable()
export class Accounts {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly duplicates: Duplicates,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly drive: DriveClient,
  ) {}

  async row(id: string): Promise<AccountRow> {
    const { rows } = await this.db.query<AccountRow>('SELECT * FROM accounts WHERE id = $1', [id]);
    return rows[0] ?? missing('account not found');
  }

  /** The team a new record goes to: the one asked for (one of the caller's), else the owner's main team. */
  async resolveTeam(userId: string, ownerId: string, teamId?: string): Promise<string> {
    if (teamId) {
      const role = await this.access.roleOf(userId);
      const mine = (await this.access.teamsOf(userId)).some(
        (t) => t.id === teamId && atLeast(t.role, 'sales'),
      );
      if (!mine && role !== 'admin') forbidden('not a team of the caller');
      return teamId;
    }
    return (await this.access.mainTeam(ownerId)) ?? forbidden('the owner belongs to no CRM team');
  }

  /** Reads and checks an account body. `partial` is a PATCH: only the keys present are returned. */
  async parse(
    b: Body,
    partial: boolean,
  ): Promise<Partial<AccountInput> & { custom?: CustomValues | undefined }> {
    const out: Partial<AccountInput> = {};
    if (!partial || has(b, 'name')) {
      const n = nonEmpty(b.name as string);
      if (!n || typeof b.name !== 'string' || n.length > 200)
        bad('name is required (200 characters at most)');
      out.name = n as string;
    }
    if (has(b, 'siren')) out.siren = checkSiren(b.siren);
    if (has(b, 'vatNumber')) out.vatNumber = checkVat(b.vatNumber);
    for (const k of ['sector', 'legalForm', 'phone', 'website'] as const)
      if (has(b, k)) out[k] = typeof b[k] === 'string' ? nonEmpty(b[k] as string) : null;
    if (has(b, 'billingEmail')) out.billingEmail = checkEmail(b.billingEmail, 'billingEmail');
    if (has(b, 'address')) out.address = address(b.address);
    if (has(b, 'billingAddress')) out.billingAddress = address(b.billingAddress, 'billingAddress');
    const tags = checkTags(b);
    if (tags) out.tags = tags;
    if (typeof b.ownerId === 'string') out.ownerId = b.ownerId;
    if (typeof b.teamId === 'string') out.teamId = b.teamId;
    if (b.customFields !== undefined) out.customFields = asBody(b.customFields) as CustomValues;
    return out;
  }

  /**
   * Tells the hub what its search needs of an account (name, SIREN, city), in the same transaction as the change.
   * Who may find it is the hub's question to OpenFGA, so nothing about rights goes in the event.
   */
  async announce(
    c: PoolClient,
    type: 'created' | 'updated',
    row: Pick<AccountRow, 'id' | 'name' | 'siren' | 'owner_id' | 'address'>,
    actor: string,
  ): Promise<void> {
    const urn = this.urns.account(row.id);
    await this.outbox.add(
      c,
      `app.tunako.crm.account.${type}`,
      urn,
      {
        accountUrn: urn,
        name: row.name,
        ownerId: row.owner_id,
        siren: row.siren,
        city: row.address?.city ?? null,
        refs: [],
      },
      actor,
    );
  }

  /** Inserts an account inside the caller's transaction; what must wait for the commit goes in `after`. */
  async insert(c: PoolClient, userId: string, input: AccountInput, after: After): Promise<AccountRow> {
    const ownerId = input.ownerId ?? userId;
    const teamId = await this.resolveTeam(userId, ownerId, input.teamId);
    const custom = await this.catalog.checkCustom('account', input.customFields);
    const id = newId();
    const { rows } = await c.query<AccountRow>(
      `INSERT INTO accounts (id, name, siren, vat_number, sector, legal_form, address, billing_address, billing_email,
         phone, website, owner_id, team_id, tags, custom, origin, import_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [
        id,
        input.name,
        input.siren ?? null,
        input.vatNumber ?? null,
        input.sector ?? null,
        input.legalForm ?? null,
        JSON.stringify(input.address ?? {}),
        JSON.stringify(input.billingAddress ?? {}),
        input.billingEmail ?? null,
        input.phone ?? null,
        input.website ?? null,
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
    await this.announce(c, 'created', row, userId);
    after.add(async () => {
      await this.access.write(this.access.tuples('account', row));
      const folder = await this.drive.accountFolder(row.name, row.team_id);
      if (folder)
        await this.db.query('UPDATE accounts SET drive_folder_id = $2, drive_folder_urn = $3 WHERE id = $1', [
          row.id,
          folder.id,
          folder.urn,
        ]);
    });
    return row;
  }

  async create(userId: string, b: Body): Promise<{ row: AccountRow; after: After }> {
    await this.access.requireRole(userId, 'sales');
    const input = (await this.parse(b, false)) as AccountInput;
    input.customFields = input.customFields ?? undefined;
    if (b.ackDuplicates !== true) {
      const matches = await this.duplicates.forAccount(userId, input);
      if (matches.length > 0) fail(409, 'duplicates', 'similar accounts exist', { matches });
    }
    const after = new After();
    const row = await this.db.tx((c) => this.insert(c, userId, input, after));
    return { row, after };
  }

  async update(userId: string, id: string, b: Body): Promise<AccountRow> {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'account', id);
    const old = await this.row(id);
    const p = await this.parse(b, true);
    if ((has(b, 'siren') || has(b, 'vatNumber')) && b.ackDuplicates !== true) {
      const matches = await this.duplicates.forAccount(userId, {
        name: old.name,
        siren: p.siren ?? old.siren,
        vatNumber: p.vatNumber ?? old.vat_number,
        excludeId: id,
      });
      const same = matches.filter((m) => m.reason === 'same-siren' || m.reason === 'same-vat');
      if (same.length > 0) fail(409, 'duplicates', 'similar accounts exist', { matches: same });
    }
    const custom = await this.catalog.checkCustom('account', p.customFields, old.custom);
    let ownerId = old.owner_id;
    let teamId = old.team_id;
    if (p.ownerId && p.ownerId !== old.owner_id) {
      await this.requireManagerOrOwner(userId, old);
      ownerId = p.ownerId;
    }
    if (p.teamId && p.teamId !== old.team_id) teamId = await this.resolveTeam(userId, ownerId, p.teamId);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<AccountRow>(
        `UPDATE accounts SET name = $2, siren = $3, vat_number = $4, sector = $5, legal_form = $6, address = $7,
           billing_address = $8, billing_email = $9, phone = $10, website = $11, owner_id = $12, team_id = $13,
           tags = $14, custom = $15, updated_at = now() WHERE id = $1 RETURNING *`,
        [
          id,
          p.name ?? old.name,
          has(b, 'siren') ? p.siren : old.siren,
          has(b, 'vatNumber') ? p.vatNumber : old.vat_number,
          has(b, 'sector') ? p.sector : old.sector,
          has(b, 'legalForm') ? p.legalForm : old.legal_form,
          JSON.stringify(p.address ?? old.address),
          JSON.stringify(p.billingAddress ?? old.billing_address),
          has(b, 'billingEmail') ? p.billingEmail : old.billing_email,
          has(b, 'phone') ? p.phone : old.phone,
          has(b, 'website') ? p.website : old.website,
          ownerId,
          teamId,
          p.tags ?? old.tags,
          JSON.stringify(custom),
        ],
      );
      if (ownerId !== old.owner_id)
        await this.audit.log(
          'owner.changed',
          userId,
          this.urns.account(id),
          { from: old.owner_id, to: ownerId, name: old.name },
          c,
        );
      await this.announce(c, 'updated', rows[0], userId);
      return rows[0];
    });
    await this.retuple(old, row);
    return row;
  }

  /** The owner changed or the team moved: the OpenFGA tuples and the Drive shares follow. */
  async retuple(old: AccountRow, row: AccountRow): Promise<void> {
    if (old.owner_id !== row.owner_id || old.team_id !== row.team_id) {
      await this.access.remove(
        this.access.tuples('account', old).filter((t) => t.relation === 'owner' || t.relation === 'team'),
      );
      await this.access.write(this.access.tuples('account', row));
    }
    if (old.team_id !== row.team_id && row.drive_folder_id)
      await this.drive.share(row.drive_folder_id, { teamId: row.team_id, role: 'editor' });
  }

  async requireManagerOrOwner(userId: string, a: { owner_id: string }): Promise<void> {
    if (a.owner_id === userId) return;
    if (!atLeast(await this.access.roleOf(userId), 'manager')) forbidden('only the owner or a manager');
  }

  async remove(
    userId: string,
    id: string,
    invoicesExist: (a: AccountRow) => Promise<boolean>,
  ): Promise<void> {
    await this.access.requireRole(userId, 'manager');
    await this.access.requireEdit(userId, 'account', id);
    const a = await this.row(id);
    const { rows: open } = await this.db.query(
      "SELECT 1 FROM opportunities WHERE account_id = $1 AND status = 'open' LIMIT 1",
      [id],
    );
    if (open.length > 0) fail(409, 'in-use', 'the account has an open opportunity');
    if (await invoicesExist(a)) fail(409, 'in-use', 'the account has invoices in Invoicerr');
    const { rows: contacts } = await this.db.query<{ id: string; owner_id: string; team_id: string }>(
      'SELECT id, owner_id, team_id FROM contacts WHERE account_id = $1',
      [id],
    );
    const { rows: opps } = await this.db.query<{ id: string; owner_id: string; team_id: string }>(
      'SELECT id, owner_id, team_id FROM opportunities WHERE account_id = $1',
      [id],
    );
    const { rows: shares } = await this.db.query<{ kind: string; subject_id: string; role: string }>(
      'SELECT * FROM account_shares WHERE account_id = $1',
      [id],
    );
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM accounts WHERE id = $1', [id]);
      await this.audit.log('record.deleted', userId, this.urns.account(id), { name: a.name }, c);
      await this.outbox.addDeleted(c, this.urns.account(id), userId);
    });
    await this.access.remove([
      ...this.access.tuples('account', a),
      ...this.access.shareTuples(id, shares),
      ...contacts.flatMap((x) =>
        this.access.tuples('contact', { ...x, account_id: id }).filter((t) => t.relation === 'account'),
      ),
      ...opps.flatMap((x) =>
        this.access.tuples('opportunity', { ...x, account_id: id }).filter((t) => t.relation === 'account'),
      ),
    ]);
  }

  // ---- reads ----

  async toOut(
    userId: string,
    rows: Array<AccountRow & { contact_count?: string; open_count?: string; closed_count?: string }>,
    detail: boolean,
  ) {
    const names = await this.names.map(rows.map((r) => r.owner_id));
    const fields = (await this.catalog.customFields('account')).filter((f) => f.views.record || f.views.list);
    const hints = detail ? new Map() : await this.hints(userId, rows);
    const canEdit = detail
      ? await Promise.all(rows.map((r) => this.access.may(userId, 'can_edit', 'account', r.id)))
      : [];
    return rows.map((r, i) => ({
      id: r.id,
      urn: this.urns.account(r.id),
      name: r.name,
      siren: r.siren,
      city: r.address.city ?? null,
      ownerId: r.owner_id,
      ownerName: names.get(r.owner_id),
      teamId: r.team_id,
      tags: r.tags,
      contactCount: Number(r.contact_count ?? 0),
      openOpportunityCount: Number(r.open_count ?? 0),
      lastActivityAt: r.last_activity_at,
      unpaid: r.unpaid,
      customFields: Object.fromEntries(
        fields.filter((f) => r.custom[f.key] !== undefined).map((f) => [f.key, r.custom[f.key]]),
      ),
      origin: r.origin,
      importId: r.import_id,
      duplicateHint: hints.get(r.id) ?? null,
      ...(detail
        ? {
            vatNumber: r.vat_number,
            sector: r.sector,
            legalForm: r.legal_form,
            address: r.address,
            billingAddress: r.billing_address,
            billingEmail: r.billing_email,
            phone: r.phone,
            website: r.website,
            clientSince: r.client_since,
            closedOpportunityCount: Number(r.closed_count ?? 0),
            driveFolderUrn: r.drive_folder_urn,
            invoicerrCustomerRef: r.invoicerr_customer_ref,
            canEdit: canEdit[i],
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          }
        : {}),
    }));
  }

  /** "Doublon possible": another visible account with the same SIREN or a name a letter apart, not dismissed. */
  private async hints(userId: string, rows: AccountRow[]) {
    const out = new Map<string, { otherId: string; otherName: string; reason: string }>();
    if (rows.length === 0) return out;
    const all = await this.duplicates.visibleAccounts(userId);
    const { rows: dismissed } = await this.db.query<{ a: string; b: string }>(
      'SELECT a, b FROM duplicate_dismissals',
    );
    const skip = new Set(dismissed.map((d) => `${d.a}|${d.b}`));
    for (const r of rows)
      for (const o of all) {
        if (o.id === r.id || skip.has([r.id, o.id].sort().join('|'))) continue;
        const reason =
          r.siren && o.siren === r.siren
            ? 'same-siren'
            : withinOneEdit(normalizeName(r.name), normalizeName(o.name))
              ? 'similar-name'
              : null;
        if (reason) {
          out.set(r.id, { otherId: o.id, otherName: o.name, reason });
          break;
        }
      }
    return out;
  }

  private static readonly SELECT = `SELECT a.*,
    (SELECT count(*) FROM contacts c WHERE c.account_id = a.id) AS contact_count,
    (SELECT count(*) FROM opportunities o WHERE o.account_id = a.id AND o.status = 'open') AS open_count,
    (SELECT count(*) FROM opportunities o WHERE o.account_id = a.id AND o.status <> 'open') AS closed_count
    FROM accounts a`;

  async get(userId: string, id: string) {
    await this.access.requireView(userId, 'account', id);
    const { rows } = await this.db.query<any>(`${Accounts.SELECT} WHERE a.id = $1`, [id]);
    if (!rows[0]) missing('account not found');
    return (await this.toOut(userId, rows, true))[0];
  }

  private where(userId: string, ids: string[], f: AccountFilter): Where {
    const w = new Where().and('a.id = ANY(?)', ids);
    const segment = f.segment ?? 'all';
    if (segment === 'mine') w.and('a.owner_id = ?', userId);
    if (segment === 'active-clients')
      w.and(`'client' = ANY(a.tags) AND (coalesce(a.last_activity_at, a.created_at) > now() - interval '12 months'
        OR EXISTS (SELECT 1 FROM opportunities o WHERE o.account_id = a.id AND o.created_at > now() - interval '12 months'))`);
    if (segment === 'unpaid') w.and('a.unpaid IS NOT NULL');
    if (segment === 'inactive-90')
      w.and(`coalesce(a.last_activity_at, a.created_at) < now() - interval '90 days'`);
    if (f.q) {
      const l = like(f.q);
      w.and(
        `(a.name ILIKE ? OR a.siren LIKE ? OR a.address->>'city' ILIKE ? OR EXISTS (SELECT 1 FROM contacts c
          WHERE c.account_id = a.id AND (coalesce(c.first_name, '') || ' ' || c.last_name) ILIKE ?))`,
        l,
        l,
        l,
        l,
      );
    }
    if (f.tag) w.and('? = ANY(a.tags)', f.tag);
    if (f.ownerId) w.and('a.owner_id = ?', f.ownerId);
    if (f.teamId) w.and('a.team_id = ?', f.teamId);
    if (f.importId) w.and('a.import_id = ?', f.importId);
    return w;
  }

  /** How many accounts a filter matches for this person: the number on a saved view. */
  async count(userId: string, f: AccountFilter): Promise<number> {
    const w = this.where(userId, await this.access.viewableIds(userId, 'account'), f);
    const { rows } = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM accounts a ${w.sql}`,
      w.params,
    );
    return Number(rows[0].n);
  }

  async list(userId: string, f: AccountFilter) {
    const ids = await this.access.viewableIds(userId, 'account');
    const limit = clampLimit(f.limit);
    const offset = offsetOf(f.cursor);
    const w = this.where(userId, ids, f);
    const order =
      f.sort === '-lastActivityAt'
        ? 'a.last_activity_at DESC NULLS LAST, a.name'
        : f.sort === '-createdAt'
          ? 'a.created_at DESC'
          : 'lower(a.name), a.id';
    const { rows } = await this.db.query<any>(
      `${Accounts.SELECT} ${w.sql} ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${offset}`,
      w.params,
    );
    const { items, nextCursor } = page(rows, offset, limit);
    return {
      items: await this.toOut(userId, items, false),
      counts: await this.counts(userId, ids),
      nextCursor,
    };
  }

  private async counts(userId: string, ids: string[]) {
    const n = async (segment: string) => {
      const w = new Where().and('a.id = ANY(?)', ids);
      if (segment === 'mine') w.and('a.owner_id = ?', userId);
      if (segment === 'active-clients')
        w.and(
          `'client' = ANY(a.tags) AND coalesce(a.last_activity_at, a.created_at) > now() - interval '12 months'`,
        );
      if (segment === 'unpaid') w.and('a.unpaid IS NOT NULL');
      if (segment === 'inactive-90')
        w.and(`coalesce(a.last_activity_at, a.created_at) < now() - interval '90 days'`);
      const { rows } = await this.db.query<{ n: string }>(
        `SELECT count(*) AS n FROM accounts a ${w.sql}`,
        w.params,
      );
      return Number(rows[0].n);
    };
    const [all, mine, activeClients, unpaid, inactive90] = await Promise.all(
      ['all', 'mine', 'active-clients', 'unpaid', 'inactive-90'].map(n),
    );
    return { all, mine, activeClients, unpaid, inactive90 };
  }

  // ---- shares and duplicates ----

  async dismiss(userId: string, id: string, otherId: unknown): Promise<void> {
    if (typeof otherId !== 'string') bad('otherId is required');
    await this.access.requireEdit(userId, 'account', id);
    await this.access.requireEdit(userId, 'account', otherId as string);
    const [a, b] = [id, otherId as string].sort();
    await this.db.query(
      'INSERT INTO duplicate_dismissals (a, b, by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [a, b, userId],
    );
  }

  async shares(userId: string, id: string) {
    await this.access.requireView(userId, 'account', id);
    const { rows } = await this.db.query<{ kind: 'user' | 'team'; subject_id: string; role: string }>(
      'SELECT * FROM account_shares WHERE account_id = $1 ORDER BY kind, subject_id',
      [id],
    );
    const names = await this.names.map(rows.filter((r) => r.kind === 'user').map((r) => r.subject_id));
    return rows.map((r) => ({
      kind: r.kind,
      id: r.subject_id,
      role: r.role,
      name: r.kind === 'user' ? names.get(r.subject_id) : r.subject_id,
    }));
  }

  async setShares(
    userId: string,
    id: string,
    list: unknown,
    known: (kind: string, id: string) => Promise<boolean>,
  ) {
    await this.access.requireView(userId, 'account', id);
    const a = await this.row(id);
    await this.requireManagerOrOwner(userId, a);
    if (!Array.isArray(list) || list.length > 100) bad('a list of at most 100 shares is expected');
    const shares = list.map((x) => {
      const s = asBody(x);
      if (
        !['user', 'team'].includes(s.kind as string) ||
        typeof s.id !== 'string' ||
        !['reader', 'editor'].includes(s.role as string)
      )
        bad('each share needs kind (user or team), id and role (reader or editor)');
      return { kind: s.kind as 'user' | 'team', subject_id: s.id as string, role: s.role as string };
    });
    for (const s of shares)
      if (!(await known(s.kind, s.subject_id))) bad(`unknown ${s.kind} ${s.subject_id}`);
    const { rows: old } = await this.db.query<{ kind: string; subject_id: string; role: string }>(
      'SELECT * FROM account_shares WHERE account_id = $1',
      [id],
    );
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM account_shares WHERE account_id = $1', [id]);
      for (const s of shares)
        await c.query(
          'INSERT INTO account_shares (account_id, kind, subject_id, role) VALUES ($1,$2,$3,$4)',
          [id, s.kind, s.subject_id, s.role],
        );
      await this.audit.log(
        'share.changed',
        userId,
        this.urns.account(id),
        { name: a.name, shares: shares.length },
        c,
      );
    });
    await this.access.remove(this.access.shareTuples(id, old));
    await this.access.write(this.access.shareTuples(id, shares));
    if (a.drive_folder_id)
      for (const s of shares)
        await this.drive.share(
          a.drive_folder_id,
          s.kind === 'team' ? { teamId: s.subject_id, role: s.role } : { userId: s.subject_id, role: s.role },
        );
    return this.shares(userId, id);
  }

  /** Accounts' ids the user may view that satisfy a plain SQL condition: the base of the other services' lookups. */
  async check(q: Queryable, id: string | null | undefined): Promise<AccountRow | null> {
    if (!id) return null;
    const { rows } = await q.query<AccountRow>('SELECT * FROM accounts WHERE id = $1', [id]);
    return rows[0] ?? null;
  }
}
