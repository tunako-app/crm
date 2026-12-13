import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access, atLeast, type Role } from './access';
import { Audit } from './audit';
import { Billing } from './billing.service';
import { Catalog, type Pipeline } from './catalog';
import { ChatClient } from './clients/chat';
import { IdClient } from './clients/id';
import { RegisterClient } from './clients/register';
import { TasksClient } from './clients/tasks';
import { Names } from './names';
import {
  type AdminSettings,
  DEFAULT_SETTINGS,
  encryptSecret,
  Settings,
  type StoredConnector,
} from './settings';
import { Urns } from './urns';
import {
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
  unprocessable,
} from './util';

const slug = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

const ROLES: Role[] = ['admin', 'manager', 'sales', 'reader', 'none'];

/** Everything under `/api/admin`: settings, pipelines, reasons, fields, groups, hand-overs, connectors, the journal. */
@Injectable()
export class AdminService {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly settings: Settings,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly chat: ChatClient,
    private readonly id: IdClient,
    private readonly tasks: TasksClient,
    private readonly billing: Billing,
    private readonly register: RegisterClient,
  ) {}

  // ---- settings ----

  async getSettings(): Promise<AdminSettings> {
    return this.settings.admin();
  }

  async setSettings(userId: string, auth: string, b: Body): Promise<AdminSettings> {
    const old = await this.settings.admin();
    const alerts = asBody(b.alerts ?? bad('alerts is required'));
    const inv = asBody(b.invoicerr ?? bad('invoicerr is required'));
    const banner = asBody(inv.unpaidBanner ?? bad('invoicerr.unpaidBanner is required'));
    const days = banner.afterDays;
    if (!Number.isInteger(days) || (days as number) < 1) bad('the unpaid threshold is 1 day at least');
    const share = inv.depositSharePercent ?? DEFAULT_SETTINGS.invoicerr.depositSharePercent;
    if (!Number.isInteger(share) || (share as number) < 1 || (share as number) > 100)
      bad('the deposit share is 1 to 100');
    if (!['on-proposal', 'on-win', 'manual'].includes(inv.createCustomer as string))
      bad('createCustomer must be on-proposal, on-win or manual');
    const channelUrn = typeof alerts.channelUrn === 'string' ? alerts.channelUrn : null;
    if (channelUrn && !(await this.chat.channelExists(auth, channelUrn)))
      unprocessable('unknown-channel', 'the Chat channel does not exist');
    const next: AdminSettings = {
      alerts: {
        announceWon: alerts.announceWon !== false,
        announceLost: alerts.announceLost !== false,
        channelUrn,
      },
      requireFollowUp: b.requireFollowUp !== false,
      invoicerr: {
        createCustomer: inv.createCustomer as AdminSettings['invoicerr']['createCustomer'],
        reconcile: inv.reconcile !== false,
        unpaidBanner: { enabled: banner.enabled !== false, afterDays: days as number },
        blockQuotesWhenUnpaid: inv.blockQuotesWhenUnpaid !== false,
        depositSharePercent: share as number,
      },
      inactiveReviewYears:
        b.inactiveReviewYears === null
          ? null
          : Number.isInteger(b.inactiveReviewYears)
            ? (b.inactiveReviewYears as number)
            : old.inactiveReviewYears,
    };
    await this.settings.save('admin', next);
    await this.audit.log('settings.changed', userId, null, { old, new: next });
    return next;
  }

  // ---- pipelines ----

  private checkPipeline(b: Body) {
    const name = typeof b.name === 'string' ? nonEmpty(b.name) : null;
    if (!name || name.length > 80) bad('name is required (80 characters at most)');
    if (!Array.isArray(b.stages) || b.stages.length === 0 || b.stages.length > 20)
      bad('1 to 20 stages are expected');
    const stages = (b.stages as unknown[]).map((x) => {
      const s = asBody(x);
      const stageName = typeof s.name === 'string' ? nonEmpty(s.name) : null;
      if (!stageName || stageName.length > 60) bad('a stage needs a name (60 characters at most)');
      if (!['open', 'won', 'lost'].includes(s.kind as string)) bad('a stage kind is open, won or lost');
      const kind = s.kind as 'open' | 'won' | 'lost';
      const probability = kind === 'won' ? 100 : kind === 'lost' ? 0 : (s.probability as number);
      if (!Number.isInteger(probability) || probability < 0 || probability > 100)
        bad('a probability is 0 to 100');
      const task = s.followUpTask ? asBody(s.followUpTask) : null;
      if (
        task &&
        (typeof task.title !== 'string' ||
          !task.title ||
          !Number.isInteger(task.dueInDays) ||
          (task.dueInDays as number) < 0 ||
          (task.dueInDays as number) > 365)
      )
        bad('a follow-up task needs a title and a delay of 0 to 365 days');
      return {
        id: typeof s.id === 'string' ? s.id : null,
        name: stageName as string,
        kind,
        probability,
        task,
        deposit: s.createDepositInvoice === true,
      };
    });
    if (!stages.some((s) => s.kind === 'open')) bad('a pipeline needs an open stage');
    const names = stages.map((s) => s.name.toLowerCase());
    if (new Set(names).size !== names.length) bad('two stages have the same name');
    return { name: name as string, stages };
  }

  /** Open stages as given, then the one Gagnée, then the one Perdue (added when missing). */
  private ordered(
    stages: ReturnType<AdminService['checkPipeline']>['stages'],
    keep: { won?: string; lost?: string } = {},
  ) {
    const open = stages.filter((s) => s.kind === 'open');
    const won = stages.find((s) => s.kind === 'won') ?? {
      id: keep.won ?? null,
      name: 'Gagnée',
      kind: 'won' as const,
      probability: 100,
      task: null,
      deposit: false,
    };
    const lost = stages.find((s) => s.kind === 'lost') ?? {
      id: keep.lost ?? null,
      name: 'Perdue',
      kind: 'lost' as const,
      probability: 0,
      task: null,
      deposit: false,
    };
    return [...open, won, lost];
  }

  private async writeStage(
    c: { query: Db['query'] },
    pipelineId: string,
    s: ReturnType<AdminService['checkPipeline']>['stages'][number],
    position: number,
  ): Promise<void> {
    const id = s.id ?? newId();
    await c.query(
      `INSERT INTO stages (id, pipeline_id, name, probability, kind, position, task_title, task_due_days, create_deposit_invoice)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO UPDATE SET name = $3, probability = $4, kind = $5, position = $6, task_title = $7, task_due_days = $8, create_deposit_invoice = $9`,
      [
        id,
        pipelineId,
        s.name,
        s.probability,
        s.kind,
        position,
        s.task ? s.task.title : null,
        s.task ? s.task.dueInDays : null,
        s.kind === 'won' && s.deposit,
      ],
    );
  }

  async createPipeline(userId: string, b: Body): Promise<Pipeline> {
    const p = this.checkPipeline(b);
    const id = newId();
    await this.db.tx(async (c) => {
      await c.query(
        'INSERT INTO pipelines (id, name, position) VALUES ($1, $2, (SELECT coalesce(max(position) + 1, 0) FROM pipelines))',
        [id, p.name],
      );
      for (const [i, s] of this.ordered(p.stages).entries())
        await this.writeStage(c, id, { ...s, id: null }, i);
      await this.audit.log('pipeline.created', userId, null, { name: p.name }, c);
    });
    return (await this.catalog.pipeline(id)) as Pipeline;
  }

  async replacePipeline(userId: string, id: string, moveTo: string | undefined, b: Body): Promise<Pipeline> {
    const current = await this.catalog.pipeline(id);
    if (!current) missing('unknown pipeline');
    const p = this.checkPipeline(b);
    const cur = current as Pipeline;
    const finals = {
      won: cur.stages.find((s) => s.kind === 'won')?.id,
      lost: cur.stages.find((s) => s.kind === 'lost')?.id,
    };
    const list = this.ordered(p.stages, finals);
    const kept = new Set(list.map((s) => s.id).filter(Boolean));
    for (const s of list)
      if (s.id && !cur.stages.some((x) => x.id === s.id)) bad('a stage id that is not of this pipeline');
    const removed = cur.stages.filter((s) => !kept.has(s.id));
    for (const s of removed) {
      const { rows } = await this.db.query('SELECT 1 FROM opportunities WHERE stage_id = $1 LIMIT 1', [s.id]);
      if (rows.length > 0) {
        if (!moveTo) fail(409, 'stage-in-use', `the stage ${s.name} still holds opportunities`);
        const target = cur.stages.find((x) => x.id === moveTo && kept.has(x.id));
        if (!target || target.kind !== s.kind) bad('moveTo must be a kept stage of the same kind');
      }
    }
    await this.db.tx(async (c) => {
      await c.query('UPDATE pipelines SET name = $2 WHERE id = $1', [id, p.name]);
      for (const s of removed) {
        await c.query('UPDATE opportunities SET stage_id = $2 WHERE stage_id = $1', [s.id, moveTo ?? s.id]);
        await c.query('UPDATE stage_history SET stage_id = $2 WHERE stage_id = $1', [s.id, moveTo ?? s.id]);
        await c.query('DELETE FROM stages WHERE id = $1', [s.id]);
      }
      for (const [i, s] of list.entries()) await this.writeStage(c, id, s, i);
      await this.audit.log('pipeline.changed', userId, null, { name: p.name, stages: list.length }, c);
    });
    return (await this.catalog.pipeline(id)) as Pipeline;
  }

  async deletePipeline(userId: string, id: string): Promise<void> {
    const all = await this.catalog.pipelines();
    const p = all.find((x) => x.id === id) ?? missing('unknown pipeline');
    if (all.length === 1) conflict('it is the last pipeline');
    const { rows } = await this.db.query('SELECT 1 FROM opportunities WHERE pipeline_id = $1 LIMIT 1', [id]);
    if (rows.length > 0) conflict('opportunities remain in this pipeline');
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM pipelines WHERE id = $1', [id]);
      await this.audit.log('pipeline.deleted', userId, null, { name: p.name }, c);
    });
  }

  // ---- reasons ----

  async setReasons(userId: string, b: Body) {
    const lists = { win: b.win, loss: b.loss };
    if (!Array.isArray(lists.win) || !Array.isArray(lists.loss) || typeof b.required !== 'boolean')
      bad('win, loss and required are expected');
    if ((lists.loss as unknown[]).length === 0) bad('the loss list needs a reason');
    await this.db.tx(async (c) => {
      for (const kind of ['win', 'loss'] as const) {
        const items = (lists[kind] as unknown[]).map((x) => {
          const r = asBody(x);
          const name = typeof r.name === 'string' ? nonEmpty(r.name) : null;
          if (!name || name.length > 80) bad('a reason needs a name (80 characters at most)');
          return { id: typeof r.id === 'string' ? r.id : null, name: name as string };
        });
        if (new Set(items.map((i) => i.name.toLowerCase())).size !== items.length)
          bad('two reasons have the same name');
        const keep = items.map((i) => i.id).filter((x): x is string => !!x);
        const { rows: old } = await c.query<{ id: string }>('SELECT id FROM reasons WHERE kind = $1', [kind]);
        for (const o of old.filter((x) => !keep.includes(x.id))) {
          const { rows: used } = await c.query('SELECT 1 FROM opportunities WHERE reason_id = $1 LIMIT 1', [
            o.id,
          ]);
          if (used.length > 0) await c.query('UPDATE reasons SET active = false WHERE id = $1', [o.id]);
          else await c.query('DELETE FROM reasons WHERE id = $1', [o.id]);
        }
        for (const [i, r] of items.entries()) {
          if (r.id)
            await c.query(
              'UPDATE reasons SET name = $2, active = true, position = $3 WHERE id = $1 AND kind = $4',
              [r.id, r.name, i, kind],
            );
          else
            await c.query('INSERT INTO reasons (id, kind, name, position) VALUES ($1,$2,$3,$4)', [
              newId(),
              kind,
              r.name,
              i,
            ]);
        }
      }
      await this.audit.log('reasons.changed', userId, null, { required: b.required }, c);
    });
    await this.settings.save('reason-required', b.required);
    return this.catalog.reasons();
  }

  // ---- custom fields ----

  private views(v: unknown, base = { record: true, list: false, mobile: false }) {
    if (v === undefined) return base;
    const o = asBody(v);
    return {
      record: o.record === undefined ? base.record : o.record === true,
      list: o.list === undefined ? base.list : o.list === true,
      mobile: o.mobile === undefined ? base.mobile : o.mobile === true,
    };
  }

  async createField(userId: string, b: Body) {
    if (!['account', 'contact', 'opportunity', 'lead'].includes(b.object as string))
      bad('object must be account, contact, opportunity or lead');
    const label = typeof b.label === 'string' ? nonEmpty(b.label) : null;
    if (!label || label.length > 80) bad('label is required (80 characters at most)');
    if (!['text', 'number', 'date', 'list', 'checkbox'].includes(b.type as string)) bad('unknown type');
    const options = Array.isArray(b.options)
      ? (b.options as unknown[]).filter((o): o is string => typeof o === 'string' && o.trim() !== '')
      : [];
    if (b.type === 'list' && options.length === 0) bad('a list needs an option');
    const key = slug(label as string)
      .replace(/^[^a-z]+/, '')
      .slice(0, 41);
    if (!key) bad('the label gives no usable key');
    const { rows } = await this.db.query('SELECT 1 FROM custom_fields WHERE object = $1 AND key = $2', [
      b.object,
      key,
    ]);
    if (rows.length > 0) fail(409, 'exists', 'a field with that key exists on the object');
    const id = newId();
    const v = this.views(b.views);
    await this.db.query(
      `INSERT INTO custom_fields (id, object, key, label, type, options, view_record, view_list, view_mobile, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,(SELECT coalesce(max(position) + 1, 0) FROM custom_fields WHERE object = $2))`,
      [id, b.object, key, label, b.type, JSON.stringify(options), v.record, v.list, v.mobile],
    );
    await this.audit.log('field.created', userId, null, { object: b.object, key });
    return (await this.catalog.customFields()).find((f) => f.id === id);
  }

  async updateField(userId: string, id: string, b: Body) {
    const f = (await this.catalog.customFields()).find((x) => x.id === id) ?? missing('unknown field');
    const field = f as NonNullable<typeof f>;
    const label = has(b, 'label') ? nonEmpty(String(b.label)) : field.label;
    if (!label) bad('label cannot be empty');
    const options = Array.isArray(b.options) ? (b.options as string[]) : field.options;
    if (field.type === 'list' && options.length === 0) bad('a list needs an option');
    const v = this.views(b.views, field.views);
    await this.db.query(
      'UPDATE custom_fields SET label = $2, options = $3, view_record = $4, view_list = $5, view_mobile = $6, position = $7 WHERE id = $1',
      [
        id,
        label,
        JSON.stringify(options),
        v.record,
        v.list,
        v.mobile,
        Number.isInteger(b.position) ? b.position : field.position,
      ],
    );
    await this.audit.log('field.changed', userId, null, { object: field.object, key: field.key });
    return (await this.catalog.customFields()).find((x) => x.id === id);
  }

  async deleteField(userId: string, id: string): Promise<void> {
    const f = (await this.catalog.customFields()).find((x) => x.id === id) ?? missing('unknown field');
    const field = f as NonNullable<typeof f>;
    const table = { account: 'accounts', contact: 'contacts', opportunity: 'opportunities', lead: 'leads' }[
      field.object
    ] as string;
    await this.db.tx(async (c) => {
      const r = await c.query(`UPDATE ${table} SET custom = custom - $1 WHERE custom ? $1`, [field.key]);
      await c.query('DELETE FROM custom_fields WHERE id = $1', [id]);
      await this.audit.log(
        'field.deleted',
        userId,
        null,
        { label: field.label, object: field.object, valuesDropped: r.rowCount },
        c,
      );
    });
  }

  // ---- groups ----

  async listTeams(auth: string) {
    const teams = await this.id.teams(auth);
    const { rows } = await this.db.query<{
      team_id: string;
      role: Role;
      account_visibility: 'team' | 'organization';
    }>('SELECT * FROM crm_teams');
    const out = [];
    for (const t of teams) {
      const row = rows.find((r) => r.team_id === t.id);
      const members = await this.id.members(auth, t.id).catch(() => []);
      out.push({
        id: t.id,
        name: t.name,
        role: row?.role ?? 'none',
        accountVisibility: row?.account_visibility ?? 'team',
        members: members.map((m) => ({ userId: m.userId, name: m.name })),
      });
    }
    return out;
  }

  /** The role of a group and who sees its accounts: the `crmteam` tuples change, so it applies at once. */
  async setTeam(userId: string, auth: string, teamId: string, b: Body) {
    if (!ROLES.includes(b.role as Role)) bad(`role must be one of ${ROLES.join(', ')}`);
    if (!['team', 'organization'].includes(b.accountVisibility as string))
      bad('accountVisibility must be team or organization');
    const team = await this.id.team(auth, teamId).catch(() => null);
    if (!team) missing('unknown group');
    await this.applyTeam(teamId, b.role as Role, b.accountVisibility as 'team' | 'organization', auth);
    await this.id.setAppRole(auth, teamId, b.role as string);
    await this.audit.log('team.role.changed', userId, `team:${teamId}`, {
      role: b.role,
      accountVisibility: b.accountVisibility,
    });
    return (await this.listTeams(auth)).find((t) => t.id === teamId);
  }

  /** Stores the row, rewrites the group's `crmteam` tuples and the `crm_admin` tuples of its members. */
  async applyTeam(
    teamId: string,
    role: Role,
    visibility: 'team' | 'organization',
    auth?: string,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO crm_teams (team_id, role, account_visibility) VALUES ($1,$2,$3)
       ON CONFLICT (team_id) DO UPDATE SET role = $2, account_visibility = $3, updated_at = now()`,
      [teamId, role, visibility],
    );
    const object = `crmteam:${teamId}`;
    await this.access.remove([
      { user: `team:${teamId}#member`, relation: 'reader', object },
      { user: `team:${teamId}#member`, relation: 'editor', object },
      { user: `${this.access.org}#member`, relation: 'reader', object },
    ]);
    await this.access.write(this.access.teamTuples(teamId, role, visibility));
    const members = auth ? await this.id.members(auth, teamId).catch(() => []) : [];
    const adminTuple = (u: string) => ({ user: `user:${u}`, relation: 'crm_admin', object: this.access.org });
    if (role === 'admin') await this.access.write(members.map((m) => adminTuple(m.userId)));
    else await this.access.remove(members.map((m) => adminTuple(m.userId)));
  }

  // ---- hand-overs ----

  /**
   * Hands everything a person owns to somebody else (CRM-061): accounts, contacts, open opportunities, leads, and the
   * open follow-up tasks with them. A closed opportunity keeps its owner for the reports. `dryRun` only counts.
   */
  async reassign(by: string, auth: string, b: Body, reason: 'departure' | 'disabled' | 'manual' = 'manual') {
    const role = by === 'system' ? 'admin' : await this.access.roleOf(by);
    if (!atLeast(role, 'manager')) forbidden('only a manager hands a portfolio over');
    const from = typeof b.fromUserId === 'string' ? b.fromUserId : bad('fromUserId is required');
    const to = typeof b.toUserId === 'string' ? b.toUserId : bad('toUserId is required');
    if (from === to) bad('the same person');
    if (!(await this.names.isActive(to)) || (await this.access.roleOf(to)) === 'none')
      bad('the target is disabled or has no CRM role');
    const include = Array.isArray(b.include)
      ? (b.include as string[])
      : ['accounts', 'contacts', 'opportunities', 'leads'];
    const dry = b.dryRun === true;
    const managed =
      by === 'system' || role === 'admin' ? null : (await this.access.teamsOf(by)).map((t) => t.id);
    const scope = (alias: string) => (managed ? `AND ${alias}.team_id = ANY($2)` : '');
    const args = (...rest: unknown[]) => (managed ? [from, managed, ...rest] : [from, ...rest]);
    const counts = { accounts: 0, contacts: 0, opportunities: 0, leads: 0, tasks: 0 };
    const tables = {
      accounts: ['accounts', 'account', ''],
      contacts: ['contacts', 'contact', ''],
      opportunities: ['opportunities', 'opportunity', "AND status = 'open'"],
      leads: ['leads', 'lead', "AND status = 'open'"],
    } as const;
    const moves: Array<{
      type: 'account' | 'contact' | 'opportunity' | 'lead';
      row: {
        id: string;
        name?: string;
        owner_id: string;
        team_id: string;
        account_id?: string | null;
        follow_up?: any;
      };
    }> = [];
    for (const key of include as Array<keyof typeof tables>) {
      const [table, type, extra] = tables[key] ?? bad('unknown include');
      const { rows } = await this.db.query<any>(
        `SELECT * FROM ${table} WHERE owner_id = $1 ${extra} ${scope(table)}`,
        args(),
      );
      counts[key] = rows.length;
      for (const row of rows) moves.push({ type, row });
    }
    if (!dry) {
      const toTeam = typeof b.toTeamId === 'string' ? b.toTeamId : null;
      for (const m of moves) {
        const table =
          tables[`${m.type === 'opportunity' ? 'opportunities' : `${m.type}s`}` as keyof typeof tables][0];
        await this.db.tx(async (c) => {
          await c.query(
            `UPDATE ${table} SET owner_id = $2${toTeam ? ', team_id = $3' : ''} WHERE id = $1`,
            toTeam ? [m.row.id, to, toTeam] : [m.row.id, to],
          );
          await this.audit.log('owner.changed', by, this.urns.of(m.type, m.row.id), { from, to, reason }, c);
        });
        await this.access.remove(
          this.access
            .tuples(m.type, m.row)
            .filter((t) => t.relation === 'owner' || (toTeam && t.relation === 'team')),
        );
        await this.access.write(
          this.access.tuples(m.type, { ...m.row, owner_id: to, team_id: toTeam ?? m.row.team_id }),
        );
        if (m.type === 'opportunity' && m.row.follow_up?.taskId) {
          const f = m.row.follow_up;
          await this.tasks.upsert(
            auth,
            {
              title: f.title ?? m.row.name ?? '',
              assigneeId: to,
              dueOn: f.dueOn,
              dueTime: f.dueTime,
              sourceUrn: this.urns.opportunity(m.row.id),
              sourceLabel: m.row.name ?? '',
              externalKey: `crm-followup-${m.row.id}`,
            },
            f.taskId,
          );
          await this.db.query('UPDATE opportunities SET follow_up = $2 WHERE id = $1', [
            m.row.id,
            JSON.stringify({ ...f, assigneeId: to }),
          ]);
          counts.tasks++;
        }
      }
    }
    const id = newId();
    await this.db.query(
      'INSERT INTO reassignments (id, from_user_id, to_user_id, reason, counts, by, dry_run) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, from, to, reason, JSON.stringify(counts), by, dry],
    );
    return this.reassignment(id);
  }

  private async reassignment(id: string) {
    const { rows } = await this.db.query<any>('SELECT * FROM reassignments WHERE id = $1', [id]);
    return this.reassignmentOut(rows[0]);
  }

  private reassignmentOut(r: any) {
    return {
      id: r.id,
      fromUserId: r.from_user_id,
      toUserId: r.to_user_id,
      reason: r.reason,
      counts: r.counts,
      at: r.at,
      by: r.by,
      dryRun: r.dry_run,
    };
  }

  async listReassignments(f: Record<string, string | undefined>) {
    const limit = clampLimit(f.limit);
    const before = f.cursor ? Buffer.from(f.cursor, 'base64url').toString() : null;
    const { rows } = await this.db.query<any>(
      `SELECT * FROM reassignments WHERE ($1::timestamptz IS NULL OR at < $1) ORDER BY at DESC LIMIT ${limit + 1}`,
      [before],
    );
    const items = rows.slice(0, limit).map((r) => this.reassignmentOut(r));
    return {
      items,
      nextCursor:
        rows.length > limit ? Buffer.from(rows[limit - 1].at.toISOString()).toString('base64url') : null,
    };
  }

  // ---- connectors ----

  private checkUrl(v: unknown): string {
    if (typeof v !== 'string') return bad('baseUrl is required');
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return bad('baseUrl is not a URL');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
      bad('baseUrl must be https (http only for localhost)');
    return v.replace(/\/$/, '');
  }

  private connectorOut(c: StoredConnector | null, extra: Record<string, unknown> = {}) {
    return {
      enabled: c?.enabled ?? false,
      baseUrl: c?.baseUrl ?? '',
      secretRef: c?.secretRef ?? null,
      apiKeySet: !!c?.apiKeyEnc,
      ...extra,
    };
  }

  async getInvoicerr() {
    return this.connectorOut(await this.settings.connector('invoicerr'));
  }

  async setInvoicerr(userId: string, b: Body) {
    const cur = await this.settings.connector('invoicerr');
    const baseUrl = this.checkUrl(b.baseUrl);
    if (typeof b.secretRef === 'string' && b.secretRef)
      unprocessable(
        'vault-unavailable',
        'the secret does not exist in Vault (Vault is not available yet): send the key in apiKey',
      );
    const apiKeyEnc =
      typeof b.apiKey === 'string' && b.apiKey ? encryptSecret(b.apiKey) : (cur?.apiKeyEnc ?? null);
    const next: StoredConnector = { enabled: b.enabled === true, baseUrl, secretRef: null, apiKeyEnc };
    await this.settings.save('connector:invoicerr', next);
    await this.audit.log('connector.changed', userId, null, {
      connector: 'invoicerr',
      enabled: next.enabled,
      baseUrl,
      keyChanged: apiKeyEnc !== (cur?.apiKeyEnc ?? null),
    });
    return this.connectorOut(next);
  }

  testInvoicerr() {
    return this.billing.testConnector();
  }

  async getRegister() {
    const c = await this.settings.connector('company-register');
    return this.connectorOut(c, {
      provider: c?.provider ?? 'fr-recherche-entreprises',
      baseUrl: c?.baseUrl ?? null,
    });
  }

  async setRegister(userId: string, b: Body) {
    const cur = await this.settings.connector('company-register');
    if (!['fr-recherche-entreprises', 'custom'].includes(b.provider as string))
      bad('provider must be fr-recherche-entreprises or custom');
    const baseUrl = b.provider === 'custom' || b.baseUrl ? this.checkUrl(b.baseUrl) : null;
    if (typeof b.secretRef === 'string' && b.secretRef)
      unprocessable(
        'vault-unavailable',
        'the secret does not exist in Vault (Vault is not available yet): send the key in apiKey',
      );
    const apiKeyEnc =
      typeof b.apiKey === 'string' && b.apiKey ? encryptSecret(b.apiKey) : (cur?.apiKeyEnc ?? null);
    const next: StoredConnector = {
      enabled: b.enabled === true,
      baseUrl,
      secretRef: null,
      apiKeyEnc,
      provider: b.provider as string,
    };
    await this.settings.save('connector:company-register', next);
    await this.audit.log('connector.changed', userId, null, {
      connector: 'company-register',
      enabled: next.enabled,
      provider: next.provider,
    });
    return this.getRegister();
  }

  async testRegister() {
    if (!(await this.register.configured())) unprocessable('no-connector', 'no company register is set');
    try {
      const hit = await this.register.lookup('356000000');
      return hit
        ? { ok: true, status: 200 }
        : { ok: false, status: 404, message: 'the register does not know the test SIREN' };
    } catch (err) {
      return {
        ok: false,
        status: (err as { status?: number }).status ?? 503,
        message: (err as Error).message,
      };
    }
  }

  // ---- the journal ----

  async listAudit(f: Record<string, string | undefined>) {
    const limit = clampLimit(f.limit);
    const w: string[] = [];
    const p: unknown[] = [];
    const add = (clause: string, v: unknown) => {
      p.push(v);
      w.push(clause.replace('?', `$${p.length}`));
    };
    if (f.type) add('type = ?', f.type);
    if (f.actorId) add('actor_id = ?', f.actorId);
    if (f.subject) add('subject = ?', f.subject);
    if (f.from) add('at >= ?', f.from);
    if (f.to) add('at <= ?', f.to);
    if (f.cursor) add('id < ?', Number(Buffer.from(f.cursor, 'base64url').toString()));
    const { rows } = await this.db.query<any>(
      `SELECT * FROM audit ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit + 1}`,
      p,
    );
    const items = rows.slice(0, limit).map((r) => ({
      id: String(r.id),
      at: r.at,
      type: r.type,
      actorId: r.actor_id,
      subject: r.subject,
      detail: r.detail,
    }));
    return {
      items,
      nextCursor: rows.length > limit ? Buffer.from(String(rows[limit - 1].id)).toString('base64url') : null,
    };
  }
}
