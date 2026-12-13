import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Accounts } from './accounts.service';
import { Contacts } from './contacts.service';
import { Opportunities } from './opportunities.service';
import { asBody, type Body, bad, forbidden, missing, newId, nonEmpty } from './util';

const OBJECTS = ['account', 'contact', 'opportunity'];

interface ViewRow {
  id: string;
  owner_id: string;
  name: string;
  object: string;
  filters: Record<string, string>;
  columns: string[];
  sort: string | null;
  shared_team_id: string | null;
}

/** Saved lists (CRM-007, CRM-022): a name, an object, the query parameters of the matching list call, the columns. */
@Injectable()
export class Views {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly accounts: Accounts,
    private readonly contacts: Contacts,
    private readonly opportunities: Opportunities,
  ) {}

  private async count(userId: string, v: ViewRow): Promise<number> {
    const f = { ...v.filters, ...(v.sort ? { sort: v.sort } : {}) };
    if (v.object === 'account') return this.accounts.count(userId, f);
    if (v.object === 'contact') return this.contacts.count(userId, f);
    return (await this.opportunities.totals(await this.opportunities.filter(userId, f))).count;
  }

  private async out(userId: string, v: ViewRow) {
    return {
      id: v.id,
      ownerId: v.owner_id,
      name: v.name,
      object: v.object,
      filters: v.filters,
      columns: v.columns,
      ...(v.sort ? { sort: v.sort } : {}),
      sharedWithTeamId: v.shared_team_id,
      count: await this.count(userId, v).catch(() => 0),
    };
  }

  async list(userId: string, object?: string) {
    if (object && !OBJECTS.includes(object)) bad('object must be account, contact or opportunity');
    const teams = (await this.access.teamsOf(userId)).map((t) => t.id);
    const { rows } = await this.db.query<ViewRow>(
      `SELECT * FROM views WHERE ($1::text IS NULL OR object = $1) AND (owner_id = $2 OR shared_team_id = ANY($3)) ORDER BY lower(name)`,
      [object ?? null, userId, teams],
    );
    return Promise.all(rows.map((v) => this.out(userId, v)));
  }

  private async parse(userId: string, b: Body) {
    const name = typeof b.name === 'string' ? nonEmpty(b.name) : null;
    if (!name || name.length > 80) bad('name is required (80 characters at most)');
    if (!OBJECTS.includes(b.object as string)) bad('object must be account, contact or opportunity');
    const filters = b.filters === undefined ? {} : asBody(b.filters);
    for (const [k, v] of Object.entries(filters))
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
        bad(`filter ${k} must be a value`);
    const columns = Array.isArray(b.columns) ? (b.columns as unknown[]) : [];
    if (columns.some((c) => typeof c !== 'string')) bad('columns must be strings');
    const shared = typeof b.sharedWithTeamId === 'string' ? b.sharedWithTeamId : null;
    if (
      shared &&
      !(await this.access.teamsOf(userId)).some((t) => t.id === shared) &&
      (await this.access.roleOf(userId)) !== 'admin'
    )
      forbidden('not a team of the caller');
    return {
      name: name as string,
      object: b.object as string,
      filters: Object.fromEntries(Object.entries(filters).map(([k, v]) => [k, String(v)])),
      columns: columns as string[],
      sort: typeof b.sort === 'string' ? b.sort : null,
      shared,
    };
  }

  async create(userId: string, b: Body) {
    const v = await this.parse(userId, b);
    const { rows } = await this.db.query<ViewRow>(
      'INSERT INTO views (id, owner_id, name, object, filters, columns, sort, shared_team_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [
        newId(),
        userId,
        v.name,
        v.object,
        JSON.stringify(v.filters),
        JSON.stringify(v.columns),
        v.sort,
        v.shared,
      ],
    );
    return this.out(userId, rows[0]);
  }

  private async owned(userId: string, id: string): Promise<ViewRow> {
    const { rows } = await this.db.query<ViewRow>('SELECT * FROM views WHERE id = $1', [id]);
    const v = rows[0] ?? missing('view not found');
    if (v.owner_id !== userId) forbidden('not the owner of the view');
    return v;
  }

  async update(userId: string, id: string, b: Body) {
    await this.owned(userId, id);
    const v = await this.parse(userId, b);
    const { rows } = await this.db.query<ViewRow>(
      'UPDATE views SET name = $2, object = $3, filters = $4, columns = $5, sort = $6, shared_team_id = $7 WHERE id = $1 RETURNING *',
      [id, v.name, v.object, JSON.stringify(v.filters), JSON.stringify(v.columns), v.sort, v.shared],
    );
    return this.out(userId, rows[0]);
  }

  async remove(userId: string, id: string): Promise<void> {
    await this.owned(userId, id);
    await this.db.query('DELETE FROM views WHERE id = $1', [id]);
  }

  /** A list asked with `viewId`: the saved filters first, what the caller typed on top. */
  async merge<T extends Record<string, string | undefined>>(userId: string, f: T): Promise<T> {
    if (!f.viewId) return f;
    const teams = (await this.access.teamsOf(userId)).map((t) => t.id);
    const { rows } = await this.db.query<ViewRow>(
      'SELECT * FROM views WHERE id = $1 AND (owner_id = $2 OR shared_team_id = ANY($3))',
      [f.viewId, userId, teams],
    );
    if (!rows[0]) missing('view not found');
    return {
      ...rows[0].filters,
      ...(rows[0].sort ? { sort: rows[0].sort } : {}),
      ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)),
    } as T;
  }
}
