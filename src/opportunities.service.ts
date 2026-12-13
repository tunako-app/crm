import { Inject, Injectable } from '@nestjs/common';
import { formatUrn } from '@tunako/contracts';
import { Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access, atLeast } from './access';
import { Accounts } from './accounts.service';
import { Activities } from './activities.service';
import { Audit } from './audit';
import { Billing } from './billing.service';
import { Catalog, type CustomValues, type Stage } from './catalog';
import { DriveClient } from './clients/drive';
import { Peers } from './clients/http';
import { TasksClient } from './clients/tasks';
import { Clock } from './clock';
import { type ContactRole, fullName, parseRole } from './contacts.service';
import { Names } from './names';
import { Settings } from './settings';
import { Urns } from './urns';
import {
  After,
  addDays,
  asBody,
  type Body,
  bad,
  clampLimit,
  date,
  fail,
  forbidden,
  has,
  isDay,
  missing,
  money,
  newId,
  nonEmpty,
  offsetOf,
  page,
  unprocessable,
  Where,
} from './util';

export interface OppRow {
  id: string;
  name: string;
  account_id: string | null;
  pipeline_id: string;
  stage_id: string;
  status: 'open' | 'won' | 'lost';
  amount: string;
  currency: string;
  tax_rate: string | null;
  probability_override: number | null;
  expected_close_on: string;
  closed_on: string | null;
  owner_id: string;
  team_id: string;
  product: string | null;
  source: string | null;
  custom: CustomValues;
  reason_id: string | null;
  reason_note: string | null;
  drive_folder_id: string | null;
  drive_folder_urn: string | null;
  sign_request_urn: string | null;
  lead_id: string | null;
  follow_up: StoredFollowUp | null;
  last_activity_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface StoredFollowUp {
  dueOn: string;
  dueTime: string | null;
  action: 'call' | 'mail' | 'meeting' | 'other';
  title: string | null;
  assigneeId: string;
  taskId: string | null;
}

export interface OppInput {
  name: string;
  accountId?: string | null;
  pipelineId?: string;
  stageId?: string;
  amount: number;
  currency?: string;
  taxRatePercent?: number | null;
  probability?: number | null;
  expectedCloseOn: string;
  ownerId?: string;
  teamId?: string;
  product?: string | null;
  source?: string | null;
  contacts?: Array<{ contactId: string; role?: ContactRole | null }>;
  followUp?: Body;
  customFields?: CustomValues;
  leadId?: string | null;
}

const ACTIONS = ['call', 'mail', 'meeting', 'other'] as const;
const VERB: Record<string, string> = {
  call: 'Appeler',
  mail: 'Écrire à',
  meeting: 'Rendez-vous avec',
  other: 'Relancer',
};
const SORTS: Record<string, string> = {
  closeDate: 'o.expected_close_on, o.id',
  '-amount': 'o.amount DESC, o.id',
  followUp: `o.follow_up->>'dueOn' NULLS LAST, o.id`,
  '-updatedAt': 'o.updated_at DESC',
};

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The first open stage with a quote: by name when the admin kept the usual one, else the second open stage. */
export function quoteStageOf(stages: Stage[]): Stage | null {
  const open = stages.filter((s) => s.kind === 'open');
  return open.find((s) => /propos|devis|offre|quote/i.test(s.name)) ?? open[1] ?? null;
}

@Injectable()
export class Opportunities {
  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly accounts: Accounts,
    private readonly activities: Activities,
    private readonly tasks: TasksClient,
    private readonly drive: DriveClient,
    private readonly settings: Settings,
    private readonly clock: Clock,
    private readonly billing: Billing,
    private readonly peers: Peers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async row(id: string): Promise<OppRow> {
    const { rows } = await this.db.query<OppRow>('SELECT * FROM opportunities WHERE id = $1', [id]);
    return rows[0] ?? missing('opportunity not found');
  }

  // ---- input ----

  parse(b: Body, partial: boolean): Partial<OppInput> {
    const out: Partial<OppInput> = {};
    if (!partial || has(b, 'name')) {
      const n = typeof b.name === 'string' ? nonEmpty(b.name) : null;
      if (!n || n.length > 200) bad('name is required (200 characters at most)');
      out.name = n as string;
    }
    if (!partial || has(b, 'amount')) {
      if (typeof b.amount !== 'number' || !(b.amount >= 0)) bad('amount must be a number, zero or more');
      out.amount = b.amount as number;
    }
    if (!partial || has(b, 'expectedCloseOn')) out.expectedCloseOn = date(b, 'expectedCloseOn', true);
    if (b.currency !== undefined) {
      if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency))
        bad('currency must be an ISO 4217 code');
      out.currency = b.currency;
    }
    if (has(b, 'taxRatePercent')) {
      if (
        b.taxRatePercent !== null &&
        (typeof b.taxRatePercent !== 'number' || b.taxRatePercent < 0 || b.taxRatePercent > 100)
      )
        bad('taxRatePercent must be between 0 and 100');
      out.taxRatePercent = b.taxRatePercent as number | null;
    }
    if (has(b, 'probability')) {
      if (
        b.probability !== null &&
        (!Number.isInteger(b.probability) || (b.probability as number) < 0 || (b.probability as number) > 100)
      )
        bad('probability must be an integer between 0 and 100');
      out.probability = b.probability as number | null;
    }
    for (const k of ['product', 'source'] as const) {
      if (has(b, k)) {
        if (typeof b[k] === 'string' && (b[k] as string).length > 200) bad(`${k} is 200 characters at most`);
        out[k] = typeof b[k] === 'string' ? nonEmpty(b[k] as string) : null;
      }
    }
    for (const k of ['accountId', 'pipelineId', 'stageId', 'ownerId', 'teamId', 'leadId'] as const)
      if (typeof b[k] === 'string') out[k] = b[k] as string;
    if (has(b, 'accountId') && b.accountId === null) out.accountId = null;
    if (b.customFields !== undefined) out.customFields = asBody(b.customFields) as CustomValues;
    if (Array.isArray(b.contacts))
      out.contacts = b.contacts.map((x) => {
        const c = asBody(x);
        if (typeof c.contactId !== 'string') bad('each contact needs a contactId');
        return { contactId: c.contactId as string, role: parseRole(c.role) };
      });
    if (b.followUp !== undefined) out.followUp = asBody(b.followUp);
    return out;
  }

  private checkFollowUp(b: Body, defaultAssignee: string): StoredFollowUp {
    const dueOn = date(b, 'dueOn', true) as string;
    const dueTime = b.dueTime === undefined || b.dueTime === null ? null : String(b.dueTime);
    if (dueTime !== null && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(dueTime)) bad('dueTime must be HH:MM');
    if (!ACTIONS.includes(b.action as (typeof ACTIONS)[number]))
      bad(`action must be one of ${ACTIONS.join(', ')}`);
    if (b.title !== undefined && (typeof b.title !== 'string' || b.title.length > 200))
      bad('title is 200 characters at most');
    return {
      dueOn,
      dueTime,
      action: b.action as StoredFollowUp['action'],
      title: typeof b.title === 'string' ? nonEmpty(b.title) : null,
      assigneeId: typeof b.assigneeId === 'string' ? b.assigneeId : defaultAssignee,
      taskId: null,
    };
  }

  // ---- create ----

  /** Inserts an opportunity in the caller's transaction; the Drive folder, the tuples and the tasks follow the commit. */
  async insert(c: PoolClient, userId: string, auth: string, input: OppInput, after: After): Promise<OppRow> {
    const ownerId = input.ownerId ?? userId;
    const account = input.accountId ? await this.accounts.check(c, input.accountId) : null;
    if (input.accountId && !account) bad('unknown account');
    const teamId = account ? account.team_id : await this.accounts.resolveTeam(userId, ownerId, input.teamId);
    const pipelines = await this.catalog.pipelines();
    const pipeline = input.pipelineId ? pipelines.find((p) => p.id === input.pipelineId) : pipelines[0];
    if (!pipeline) bad('unknown pipeline');
    const stages = (pipeline as { stages: Stage[] }).stages;
    const stage = input.stageId
      ? stages.find((s) => s.id === input.stageId)
      : stages.find((s) => s.kind === 'open');
    if (!stage) bad('unknown stage');
    const st = stage as Stage;
    const settings = await this.settings.admin();
    if (settings.requireFollowUp && !input.followUp && st.kind === 'open')
      bad('a follow-up (followUp) is required on an open opportunity');
    const follow = input.followUp ? this.checkFollowUp(input.followUp, ownerId) : null;
    const custom = await this.catalog.checkCustom('opportunity', input.customFields);
    const id = newId();
    const closed = st.kind !== 'open';
    const { rows } = await c.query<OppRow>(
      `INSERT INTO opportunities (id, name, account_id, pipeline_id, stage_id, status, amount, currency, tax_rate,
         probability_override, expected_close_on, closed_on, owner_id, team_id, product, source, custom, lead_id,
         follow_up, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [
        id,
        input.name,
        input.accountId ?? null,
        (pipeline as { id: string }).id,
        st.id,
        st.kind,
        input.amount,
        input.currency ?? 'EUR',
        input.taxRatePercent ?? null,
        input.probability ?? null,
        input.expectedCloseOn,
        closed ? this.clock.today() : null,
        ownerId,
        teamId,
        input.product ?? null,
        input.source ?? null,
        JSON.stringify(custom),
        input.leadId ?? null,
        follow ? JSON.stringify(follow) : null,
        userId,
      ],
    );
    const row = rows[0];
    await c.query('INSERT INTO stage_history (opportunity_id, stage_id) VALUES ($1, $2)', [id, st.id]);
    for (const [i, k] of (input.contacts ?? []).entries())
      await c.query(
        'INSERT INTO opportunity_contacts (opportunity_id, contact_id, role, position) VALUES ($1,$2,$3,$4)',
        [id, k.contactId, k.role ?? null, i],
      );
    await this.activities.add(c, {
      kind: 'system',
      title: 'Opportunité créée',
      authorId: userId,
      opportunityId: id,
      accountId: row.account_id,
    });
    after.add(async () => {
      await this.access.write(this.access.tuples('opportunity', row));
      if (account?.drive_folder_id) {
        const folder = await this.drive.subFolder(account.drive_folder_id, row.name);
        if (folder)
          await this.db.query(
            'UPDATE opportunities SET drive_folder_id = $2, drive_folder_urn = $3 WHERE id = $1',
            [id, folder.id, folder.urn],
          );
      }
      if (follow) await this.syncFollowUp(auth, row, follow);
      await this.stageTask(auth, row, st);
    });
    return row;
  }

  async create(userId: string, auth: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    const input = this.parse(b, false) as OppInput;
    if (input.accountId) await this.access.requireEdit(userId, 'account', input.accountId);
    await this.checkContacts(input.contacts, input.accountId ?? null);
    const after = new After();
    const row = await this.db.tx((c) => this.insert(c, userId, auth, input, after));
    return { row, after };
  }

  /** A contact of an opportunity belongs to its account (or, with no account, to the same team). */
  private async checkContacts(
    list: Array<{ contactId: string }> | undefined,
    accountId: string | null,
    teamId?: string,
  ) {
    if (!list || list.length === 0) return;
    const { rows } = await this.db.query<{ id: string; account_id: string | null; team_id: string }>(
      'SELECT id, account_id, team_id FROM contacts WHERE id = ANY($1)',
      [list.map((l) => l.contactId)],
    );
    if (rows.length !== new Set(list.map((l) => l.contactId)).size) bad('unknown contact');
    for (const r of rows) {
      const ok = accountId ? r.account_id === accountId : teamId ? r.team_id === teamId : true;
      if (!ok) bad('a contact that is not of the account');
    }
  }

  // ---- follow-up and stage tasks ----

  private taskUrn = (id: string) => formatUrn({ org: this.cfg.org, app: 'tasks', type: 'task', id });

  /** Creates or moves the Tasks task of a follow-up and remembers its id; without Tasks the CRM keeps it alone. */
  private async syncFollowUp(auth: string, row: OppRow, f: StoredFollowUp): Promise<StoredFollowUp> {
    const contact = await this.mainContactName(row.id);
    const title = f.title ?? `${VERB[f.action]} ${contact ?? row.name}`.trim();
    const taskId = await this.tasks.upsert(
      auth,
      {
        title,
        assigneeId: f.assigneeId,
        dueOn: f.dueOn,
        dueTime: f.dueTime,
        sourceUrn: this.urns.opportunity(row.id),
        sourceLabel: row.name,
        externalKey: `crm-followup-${row.id}`,
      },
      f.taskId,
    );
    const saved = { ...f, title, taskId: taskId ?? f.taskId };
    await this.db.query('UPDATE opportunities SET follow_up = $2 WHERE id = $1', [
      row.id,
      JSON.stringify(saved),
    ]);
    return saved;
  }

  /** Entering a stage that carries a follow-up task makes it (CRM-031). Returns how many tasks were made. */
  private async stageTask(auth: string, row: OppRow, stage: Stage): Promise<number> {
    if (!stage.followUpTask || stage.kind !== 'open') return 0;
    const id = await this.tasks.upsert(auth, {
      title: `${stage.followUpTask.title} (${row.name})`,
      assigneeId: row.owner_id,
      dueOn: addDays(this.clock.today(), stage.followUpTask.dueInDays),
      sourceUrn: this.urns.opportunity(row.id),
      sourceLabel: row.name,
      externalKey: `crm-stage-${row.id}-${stage.id}`,
    });
    return id ? 1 : 0;
  }

  async setFollowUp(userId: string, auth: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', id);
    const row = await this.row(id);
    if (row.status !== 'open') fail(409, 'closed', 'the opportunity is won or lost');
    const next = this.checkFollowUp(b, row.owner_id);
    next.taskId = row.follow_up?.taskId ?? null;
    const saved = await this.syncFollowUp(auth, row, next);
    await this.activities.touch(this.db, { opportunityId: id, accountId: row.account_id });
    return this.followUpOut(saved);
  }

  async clearFollowUp(userId: string, auth: string, id: string): Promise<void> {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', id);
    const row = await this.row(id);
    if (row.follow_up?.taskId) await this.tasks.remove(auth, row.follow_up.taskId);
    await this.db.query('UPDATE opportunities SET follow_up = NULL, updated_at = now() WHERE id = $1', [id]);
  }

  followUpOut(f: StoredFollowUp | null) {
    if (!f) return null;
    const days = Math.round((Date.parse(this.clock.today()) - Date.parse(f.dueOn)) / 86_400_000);
    return {
      dueOn: f.dueOn,
      dueTime: f.dueTime,
      action: f.action,
      title: f.title,
      assigneeId: f.assigneeId,
      overdueDays: Math.max(0, days),
      taskUrn: f.taskId ? this.taskUrn(f.taskId) : null,
      inCalendar: !!f.taskId && this.peers.on('mail'),
    };
  }

  private async mainContactName(oppId: string): Promise<string | null> {
    return (await this.mainContacts([oppId])).get(oppId) ?? null;
  }

  /** The name shown on a card: the decision maker first, else the first contact. */
  private async mainContacts(ids: string[]): Promise<Map<string, string>> {
    const { rows } = await this.db.query<{
      opportunity_id: string;
      first_name: string | null;
      last_name: string;
    }>(
      `SELECT DISTINCT ON (oc.opportunity_id) oc.opportunity_id, c.first_name, c.last_name
       FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id WHERE oc.opportunity_id = ANY($1)
       ORDER BY oc.opportunity_id, (oc.role = 'decision_maker') DESC, oc.position`,
      [ids],
    );
    return new Map(rows.map((r) => [r.opportunity_id, fullName(r)]));
  }

  // ---- change ----

  async update(userId: string, auth: string, id: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', id);
    const old = await this.row(id);
    if (old.status !== 'open' && !atLeast(await this.access.roleOf(userId), 'manager'))
      forbidden('only a manager changes a won or lost opportunity');
    const p = this.parse(b, true);
    if (has(b, 'accountId') && p.accountId) await this.access.requireEdit(userId, 'account', p.accountId);
    const custom = await this.catalog.checkCustom('opportunity', p.customFields, old.custom);
    const accountId = has(b, 'accountId') ? (p.accountId ?? null) : old.account_id;
    let teamId = old.team_id;
    if (accountId && accountId !== old.account_id) teamId = (await this.accounts.row(accountId)).team_id;
    const ownerId = p.ownerId ?? old.owner_id;
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<OppRow>(
        `UPDATE opportunities SET name = $2, amount = $3, currency = $4, tax_rate = $5, probability_override = $6,
           expected_close_on = $7, owner_id = $8, account_id = $9, team_id = $10, product = $11, source = $12,
           custom = $13, updated_at = now() WHERE id = $1 RETURNING *`,
        [
          id,
          p.name ?? old.name,
          p.amount ?? old.amount,
          p.currency ?? old.currency,
          has(b, 'taxRatePercent') ? p.taxRatePercent : old.tax_rate,
          has(b, 'probability') ? p.probability : old.probability_override,
          p.expectedCloseOn ?? old.expected_close_on,
          ownerId,
          accountId,
          teamId,
          has(b, 'product') ? p.product : old.product,
          has(b, 'source') ? p.source : old.source,
          JSON.stringify(custom),
        ],
      );
      if (ownerId !== old.owner_id)
        await this.audit.log(
          'owner.changed',
          userId,
          this.urns.opportunity(id),
          { from: old.owner_id, to: ownerId, name: old.name },
          c,
        );
      return rows[0];
    });
    if (old.owner_id !== row.owner_id || old.account_id !== row.account_id || old.team_id !== row.team_id) {
      await this.access.remove(this.access.tuples('opportunity', old));
      await this.access.write(this.access.tuples('opportunity', row));
    }
    if (old.owner_id !== row.owner_id && row.follow_up && row.status === 'open')
      await this.syncFollowUp(auth, row, { ...row.follow_up, assigneeId: row.owner_id });
    return row;
  }

  async remove(userId: string, auth: string, id: string): Promise<void> {
    await this.access.requireRole(userId, 'manager');
    await this.access.requireEdit(userId, 'opportunity', id);
    const o = await this.row(id);
    const { rows: billing } = await this.db.query<{ deposit: unknown }>(
      'SELECT deposit FROM opportunity_billing WHERE opportunity_id = $1',
      [id],
    );
    if (o.status === 'won' && billing[0]?.deposit)
      fail(409, 'in-use', 'the opportunity was won and has a deposit invoice');
    if (o.follow_up?.taskId) await this.tasks.remove(auth, o.follow_up.taskId);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM opportunities WHERE id = $1', [id]);
      await this.audit.log('record.deleted', userId, this.urns.opportunity(id), { name: o.name }, c);
      await this.outbox.addDeleted(c, this.urns.opportunity(id), userId);
    });
    await this.access.remove(this.access.tuples('opportunity', o));
  }

  async setContacts(userId: string, id: string, list: unknown) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', id);
    if (!Array.isArray(list) || list.length > 50) bad('a list of at most 50 contacts is expected');
    const contacts = list.map((x) => {
      const c = asBody(x);
      if (typeof c.contactId !== 'string') bad('each contact needs a contactId');
      return { contactId: c.contactId as string, role: parseRole(c.role) };
    });
    const o = await this.row(id);
    await this.checkContacts(contacts, o.account_id, o.team_id);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM opportunity_contacts WHERE opportunity_id = $1', [id]);
      for (const [i, k] of contacts.entries())
        await c.query(
          'INSERT INTO opportunity_contacts (opportunity_id, contact_id, role, position) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, k.contactId, k.role, i],
        );
    });
  }

  // ---- stage ----

  /**
   * Moves an opportunity to another stage (the Kanban drag). A final stage asks for a reason unless the admin turned
   * it off; reopening is a manager's; a win may make the deposit invoice, and a failure of that never undoes the win.
   */
  async move(userId: string, auth: string, id: string, b: Body): Promise<string[]> {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', id);
    if (typeof b.stageId !== 'string') bad('stageId is required');
    const old = await this.row(id);
    const stage = await this.catalog.stage(b.stageId as string);
    if (!stage || stage.pipelineId !== old.pipeline_id) bad('a stage of another pipeline');
    const to = stage as Stage & { pipelineId: string };
    if (to.id === old.stage_id) return [];
    if (old.status !== 'open' && !atLeast(await this.access.roleOf(userId), 'manager'))
      forbidden('only a manager moves an opportunity out of a final stage');
    const from = (await this.catalog.stage(old.stage_id)) as Stage;
    const final = to.kind !== 'open';
    let reasonId: string | null = null;
    if (final) {
      reasonId = typeof b.reasonId === 'string' ? b.reasonId : null;
      if (!reasonId && (await this.catalog.reasonRequired()))
        unprocessable('reason-required', 'a reason is required to close an opportunity');
      if (reasonId) {
        const { rows } = await this.db.query<{ kind: string }>('SELECT kind FROM reasons WHERE id = $1', [
          reasonId,
        ]);
        if (!rows[0] || rows[0].kind !== (to.kind === 'won' ? 'win' : 'loss'))
          bad('unknown reason for this outcome');
      }
    }
    const note = typeof b.note === 'string' ? b.note.slice(0, 2000) : null;
    const title = `${from.name} vers ${to.name}`;
    let activityId = '';
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<OppRow>(
        `UPDATE opportunities SET stage_id = $2, status = $3, closed_on = $4, reason_id = $5, reason_note = $6,
           updated_at = now() WHERE id = $1 RETURNING *`,
        [id, to.id, to.kind, final ? this.clock.today() : null, reasonId, final ? note : null],
      );
      await c.query('INSERT INTO stage_history (opportunity_id, stage_id) VALUES ($1, $2)', [id, to.id]);
      activityId = await this.activities.add(c, {
        kind: 'stage',
        title,
        text: note,
        authorId: userId,
        opportunityId: id,
        accountId: old.account_id,
      });
      if (final) await this.publishClosed(c, rows[0], to, reasonId, userId);
      return rows[0];
    });
    const warnings: string[] = [];
    if (row.follow_up && final) {
      if (row.follow_up.taskId) await this.tasks.remove(auth, row.follow_up.taskId);
      await this.db.query('UPDATE opportunities SET follow_up = NULL WHERE id = $1', [id]);
    }
    const made = await this.stageTask(auth, row, to);
    if (made > 0)
      await this.db.query('UPDATE activities SET title = $2 WHERE id = $1', [
        activityId,
        `${title}, ${made} tâche de suivi créée`,
      ]);
    await this.billingHooks(userId, auth, row, to, warnings);
    return warnings;
  }

  /**
   * The signed quote wins the opportunity (CRM-052): it moves to the pipeline's won stage on its own, with the
   * "Devis signé" reason when the admin kept one, and the deposit invoice follows when the stage says so.
   */
  async winFromSignature(oppId: string, requestUrn: string): Promise<void> {
    const old = await this.db
      .query<OppRow>('SELECT * FROM opportunities WHERE id = $1', [oppId])
      .then((r) => r.rows[0]);
    if (!old || old.status === 'won') return;
    const stages = (await this.catalog.pipeline(old.pipeline_id))?.stages ?? [];
    const won = stages.find((x) => x.kind === 'won');
    if (!won) return;
    const { rows: reasons } = await this.db.query<{ id: string; name: string }>(
      "SELECT id, name FROM reasons WHERE kind = 'win' AND active ORDER BY position",
    );
    const reasonId = (reasons.find((r) => /sign/i.test(r.name)) ?? reasons[0])?.id ?? null;
    const from = stages.find((x) => x.id === old.stage_id);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<OppRow>(
        `UPDATE opportunities SET stage_id = $2, status = 'won', closed_on = $3, reason_id = $4, sign_request_urn = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [oppId, won.id, this.clock.today(), reasonId, requestUrn],
      );
      await c.query('INSERT INTO stage_history (opportunity_id, stage_id) VALUES ($1, $2)', [oppId, won.id]);
      await this.activities.add(c, {
        kind: 'stage',
        title: `${from?.name ?? '?'} vers ${won.name}`,
        text: 'Devis signé',
        subjectUrn: requestUrn,
        opportunityId: oppId,
        accountId: old.account_id,
      });
      await this.publishClosed(c, rows[0], won, reasonId, 'system');
      return rows[0];
    });
    if (row.follow_up?.taskId) {
      const auth = this.peers.serviceAuth;
      if (auth) await this.tasks.remove(auth, row.follow_up.taskId);
      await this.db.query('UPDATE opportunities SET follow_up = NULL WHERE id = $1', [oppId]);
    }
    if (won.createDepositInvoice) await this.billing.createDeposit(row.owner_id, '', oppId, { silent: true });
  }

  /** Customer in Invoicerr when the setting says so, and the deposit invoice on a win. Never throws: it warns. */
  private async billingHooks(userId: string, auth: string, row: OppRow, to: Stage, warnings: string[]) {
    if (!row.account_id) return;
    const settings = await this.settings.admin();
    const pipeline = await this.catalog.pipeline(row.pipeline_id);
    const quoteStage = pipeline ? quoteStageOf(pipeline.stages) : null;
    const wants =
      (settings.invoicerr.createCustomer === 'on-proposal' && quoteStage?.id === to.id) ||
      (settings.invoicerr.createCustomer === 'on-win' && to.kind === 'won');
    if (wants) {
      const r = await this.billing.ensureCustomer(auth, row.account_id).catch(() => null);
      if (r === 'failed') warnings.push('invoicerr-customer');
    }
    if (to.kind === 'won' && to.createDepositInvoice) {
      const r = await this.billing.createDeposit(userId, auth, row.id, { silent: true });
      if (r === 'failed') warnings.push('deposit-invoice');
    }
  }

  async publishClosed(
    c: PoolClient,
    row: OppRow,
    stage: Stage,
    reasonId: string | null,
    actor: string,
  ): Promise<void> {
    const account = row.account_id
      ? await c.query<{ name: string }>('SELECT name FROM accounts WHERE id = $1', [row.account_id])
      : null;
    const pipeline = await c.query<{ name: string }>('SELECT name FROM pipelines WHERE id = $1', [
      row.pipeline_id,
    ]);
    const reason = reasonId
      ? await c.query<{ name: string }>('SELECT name FROM reasons WHERE id = $1', [reasonId])
      : null;
    const accountUrn = row.account_id ? this.urns.account(row.account_id) : null;
    await this.outbox.add(
      c,
      stage.kind === 'won' ? 'app.tunako.crm.opportunity.won' : 'app.tunako.crm.opportunity.lost',
      this.urns.opportunity(row.id),
      {
        opportunityUrn: this.urns.opportunity(row.id),
        accountUrn,
        name: row.name,
        accountName: account?.rows[0]?.name ?? null,
        outcome: stage.kind as 'won' | 'lost',
        amount: Number(row.amount),
        currency: row.currency,
        ownerId: row.owner_id,
        pipeline: pipeline.rows[0]?.name,
        reason: reason?.rows[0]?.name ?? null,
        closedOn: row.closed_on ?? this.clock.today(),
        signRequestUrn: row.sign_request_urn,
        refs: accountUrn ? [{ urn: accountUrn, rel: 'mentions' as const }] : [],
      },
      actor,
    );
  }

  // ---- reads ----

  private static readonly SELECT =
    `SELECT o.*, s.name AS stage_name, s.probability AS stage_probability, a.name AS account_name
    FROM opportunities o JOIN stages s ON s.id = o.stage_id LEFT JOIN accounts a ON a.id = o.account_id`;

  async summaries(
    rows: Array<OppRow & { stage_name: string; stage_probability: number; account_name: string | null }>,
  ) {
    const ids = rows.map((r) => r.id);
    const [names, mains] = await Promise.all([
      this.names.map(rows.map((r) => r.owner_id)),
      this.mainContacts(ids),
    ]);
    const fields = (await this.catalog.customFields('opportunity')).filter(
      (f) => f.views.record || f.views.list,
    );
    return rows.map((r) => {
      const probability = r.probability_override ?? r.stage_probability;
      return {
        id: r.id,
        urn: this.urns.opportunity(r.id),
        name: r.name,
        accountId: r.account_id,
        accountName: r.account_name,
        mainContactName: mains.get(r.id) ?? null,
        pipelineId: r.pipeline_id,
        stageId: r.stage_id,
        stageName: r.stage_name,
        status: r.status,
        amount: Number(r.amount),
        currency: r.currency,
        probability,
        weighted: money((Number(r.amount) * probability) / 100),
        expectedCloseOn: r.expected_close_on,
        closedOn: r.closed_on,
        ownerId: r.owner_id,
        ownerName: names.get(r.owner_id),
        followUp: this.followUpOut(r.follow_up),
        lastActivityAt: r.last_activity_at,
        customFields: Object.fromEntries(
          fields.filter((f) => r.custom[f.key] !== undefined).map((f) => [f.key, r.custom[f.key]]),
        ),
      };
    });
  }

  async get(userId: string, id: string, warnings?: string[]) {
    await this.access.requireView(userId, 'opportunity', id);
    const { rows } = await this.db.query<any>(`${Opportunities.SELECT} WHERE o.id = $1`, [id]);
    if (!rows[0]) missing('opportunity not found');
    const r = rows[0];
    const [summary] = await this.summaries([r]);
    const pipeline = await this.catalog.pipeline(r.pipeline_id);
    const { rows: history } = await this.db.query<{ stage_id: string; entered: string }>(
      'SELECT stage_id, min(entered_at)::date::text AS entered FROM stage_history WHERE opportunity_id = $1 GROUP BY stage_id',
      [id],
    );
    const entered = new Map(history.map((h) => [h.stage_id, h.entered]));
    const { rows: links } = await this.db.query<any>(
      `SELECT oc.role AS link_role, c.* FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id
       WHERE oc.opportunity_id = $1 ORDER BY oc.position`,
      [id],
    );
    const { rows: counts } = await this.db.query<{ kind: string; n: string }>(
      'SELECT kind, count(*) AS n FROM activities WHERE opportunity_id = $1 GROUP BY kind',
      [id],
    );
    const amount = Number(r.amount);
    return {
      ...summary,
      amountExclTax: r.tax_rate === null ? null : money(amount / (1 + Number(r.tax_rate) / 100)),
      taxRatePercent: r.tax_rate === null ? null : Number(r.tax_rate),
      teamId: r.team_id,
      product: r.product,
      source: r.source,
      stages: (pipeline?.stages ?? []).map((s) => ({
        stageId: s.id,
        name: s.name,
        probability: s.probability,
        state: s.id === r.stage_id ? 'current' : entered.has(s.id) ? 'done' : 'upcoming',
        enteredOn: entered.get(s.id) ?? null,
      })),
      contacts: links.map((c) => this.contactLink(c, c.link_role)),
      counts: Object.fromEntries([
        ['all', counts.reduce((a, c) => a + Number(c.n), 0)],
        ...counts.map((c) => [c.kind, Number(c.n)]),
      ]),
      reason: r.reason_id
        ? ((await this.db.query<{ name: string }>('SELECT name FROM reasons WHERE id = $1', [r.reason_id]))
            .rows[0]?.name ?? null)
        : null,
      reasonNote: r.reason_note,
      driveFolderUrn: r.drive_folder_urn,
      quote: await this.billing.quoteSummary(id),
      signRequestUrn: r.sign_request_urn,
      leadUrn: r.lead_id ? this.urns.lead(r.lead_id) : null,
      canEdit: await this.access.may(userId, 'can_edit', 'opportunity', id),
      ...(warnings ? { warnings } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  contactLink(c: any, role: string | null) {
    return {
      contactId: c.id,
      contactUrn: this.urns.contact(c.id),
      name: fullName(c),
      jobTitle: c.job_title,
      role: role ?? undefined,
      email: c.emails?.[0]?.address ?? null,
      phone: c.phones?.[0]?.number ?? null,
    };
  }

  /** The WHERE of every opportunity list (list, board, dashboard, reports), from the query-string names. */
  async filter(
    userId: string,
    f: Record<string, string | undefined>,
    opts: { status?: boolean } = { status: true },
  ): Promise<Where> {
    const ids = await this.access.viewableIds(userId, 'opportunity');
    const w = new Where().and('o.id = ANY(?)', ids);
    if (f.pipelineId) w.and('o.pipeline_id = ?', f.pipelineId);
    if (f.stageId) w.and('o.stage_id = ?', f.stageId);
    if (opts.status) {
      const status = f.status ?? 'open';
      if (!['open', 'won', 'lost', 'all'].includes(status)) bad('status must be open, won, lost or all');
      if (status !== 'all') w.and('o.status = ?', status);
    }
    if (f.ownerId) w.and('o.owner_id = ?', f.ownerId);
    if (f.teamId) w.and('o.team_id = ?', f.teamId);
    if (f.accountId) w.and('o.account_id = ?', f.accountId);
    if (f.contactId)
      w.and(
        'EXISTS (SELECT 1 FROM opportunity_contacts oc WHERE oc.opportunity_id = o.id AND oc.contact_id = ?)',
        f.contactId,
      );
    if (f.closeFrom) w.and('o.expected_close_on >= ?', this.day(f.closeFrom));
    if (f.closeTo) w.and('o.expected_close_on <= ?', this.day(f.closeTo));
    if (f.withoutFollowUp === 'true') w.and(`o.status = 'open' AND o.follow_up IS NULL`);
    if (f.followUpBy) w.and(`o.status = 'open' AND o.follow_up->>'dueOn' <= ?`, this.day(f.followUpBy));
    if (f.inactiveDays)
      w.and(
        `o.status = 'open' AND coalesce(o.last_activity_at, o.updated_at) < now() - (?::int * interval '1 day')`,
        Number(f.inactiveDays),
      );
    if (f.q) w.and('(o.name ILIKE ? OR a.name ILIKE ?)', like(f.q), like(f.q));
    return w;
  }

  private day(v: string): string {
    if (!isDay(v)) bad('a date (YYYY-MM-DD) is expected');
    return v;
  }

  async list(userId: string, f: Record<string, string | undefined>) {
    const w = await this.filter(userId, f);
    const limit = clampLimit(f.limit);
    const offset = offsetOf(f.cursor);
    const order = SORTS[f.sort ?? 'closeDate'] ?? SORTS.closeDate;
    const { rows } = await this.db.query<any>(
      `${Opportunities.SELECT} ${w.sql} ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${offset}`,
      w.params,
    );
    const { items, nextCursor } = page(rows, offset, limit);
    return { items: await this.summaries(items), totals: await this.totals(w), nextCursor };
  }

  async totals(w: Where) {
    const { rows } = await this.db.query<{ n: string; amount: string | null; weighted: string | null }>(
      `SELECT count(*) AS n, sum(o.amount) AS amount,
         sum(o.amount * coalesce(o.probability_override, s.probability) / 100.0) AS weighted
       FROM opportunities o JOIN stages s ON s.id = o.stage_id LEFT JOIN accounts a ON a.id = o.account_id ${w.sql}`,
      w.params,
    );
    return {
      count: Number(rows[0].n),
      amount: money(rows[0].amount ?? 0),
      weighted: money(rows[0].weighted ?? 0),
      currency: 'EUR',
    };
  }

  async board(userId: string, pipelineId: string, f: Record<string, string | undefined>) {
    const pipeline = await this.catalog.pipeline(pipelineId);
    if (!pipeline) missing('unknown pipeline');
    const per = Math.min(50, Math.max(1, Number(f.perColumn ?? 10) || 10));
    const since = f.closedSince ?? `${this.clock.today().slice(0, 7)}-01`;
    const columns = [];
    let open = 0;
    let amount = 0;
    let weighted = 0;
    for (const stage of (pipeline as { stages: Stage[] }).stages) {
      const w = await this.filter(userId, {
        ...f,
        pipelineId,
        stageId: stage.id,
        status: 'all',
        closedSince: undefined,
      });
      if (stage.kind !== 'open') w.and('o.closed_on >= ?', this.day(since));
      const { rows } = await this.db.query<any>(
        `${Opportunities.SELECT} ${w.sql} ORDER BY o.expected_close_on, o.id LIMIT ${per + 1}`,
        w.params,
      );
      const t = await this.totals(w);
      if (stage.kind === 'open') {
        open += t.count;
        amount += t.amount;
        weighted += t.weighted;
      }
      columns.push({
        stage,
        count: t.count,
        amount: t.amount,
        weighted: t.weighted,
        items: await this.summaries(rows.slice(0, per)),
        hasMore: rows.length > per,
      });
    }
    return {
      pipelineId,
      columns,
      totals: { open, amount: money(amount), weighted: money(weighted), currency: 'EUR' },
    };
  }

  /** `GET /opportunities/{id}/merge-data`: what a Docs template can be filled with. */
  async mergeData(userId: string, id: string) {
    await this.access.requireView(userId, 'opportunity', id);
    const o = await this.get(userId, id);
    const fields: Record<string, string> = {
      'opportunity.name': o.name,
      'opportunity.amount': String(o.amount),
      'opportunity.currency': o.currency,
      'opportunity.expectedCloseOn': o.expectedCloseOn,
      'opportunity.owner': o.ownerName ?? o.ownerId,
      ...(o.amountExclTax === null ? {} : { 'opportunity.amountExclTax': String(o.amountExclTax) }),
    };
    if (o.accountId && (await this.access.may(userId, 'viewer', 'account', o.accountId))) {
      const a = await this.accounts.row(o.accountId);
      fields['account.name'] = a.name;
      fields['account.address'] = [
        a.address.line1,
        a.address.line2,
        [a.address.postalCode, a.address.city].filter(Boolean).join(' '),
      ]
        .filter(Boolean)
        .join(', ');
      if (a.siren) fields['account.siren'] = a.siren;
      if (a.vat_number) fields['account.vatNumber'] = a.vat_number;
    }
    const main = o.contacts.find((c) => c.role === 'decision_maker') ?? o.contacts[0];
    if (main) {
      fields['contact.fullName'] = main.name;
      if (main.email) fields['contact.email'] = main.email;
      if (main.phone) fields['contact.phone'] = main.phone;
      if (main.jobTitle) fields['contact.jobTitle'] = main.jobTitle;
    }
    return { fields, contacts: o.contacts, lines: [] };
  }
}
