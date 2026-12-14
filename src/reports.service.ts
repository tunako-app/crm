import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { Catalog } from './catalog';
import { Clock } from './clock';
import { Names } from './names';
import { Opportunities, type OppRow } from './opportunities.service';
import { addMonths, bad, csvLine, lastDayOfMonth, money, monthOf, Where } from './util';

type Filters = Record<string, string | undefined>;

const WEIGHT = 'o.amount * coalesce(o.probability_override, s.probability) / 100.0';
const EXCL = `o.amount / (1 + coalesce(o.tax_rate, 0) / 100.0)`;
const FROM =
  'FROM opportunities o JOIN stages s ON s.id = o.stage_id LEFT JOIN accounts a ON a.id = o.account_id';

/** The sales dashboard and the reports (CRM-027, CRM-067): plain aggregates over what the caller may view. */
@Injectable()
export class Reports {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly catalog: Catalog,
    private readonly names: Names,
    private readonly clock: Clock,
    private readonly opportunities: Opportunities,
  ) {}

  private async pipelineId(f: Filters): Promise<string> {
    if (f.pipelineId) return f.pipelineId;
    return (await this.catalog.pipelines())[0]?.id ?? bad('no pipeline');
  }

  private async scope(userId: string, f: Filters, status = 'all'): Promise<Where> {
    return this.opportunities.filter(userId, {
      pipelineId: await this.pipelineId(f),
      teamId: f.teamId,
      ownerId: f.ownerId,
      status,
    });
  }

  private year(f: Filters): number {
    const y = f.year ? Number(f.year) : Number(this.clock.today().slice(0, 4));
    if (!Number.isInteger(y) || y < 2000) bad('year must be a year');
    return y;
  }

  // ---- the dashboard ----

  async dashboard(userId: string, f: Filters) {
    const today = this.clock.today();
    const month = monthOf(today);
    const pipelineId = await this.pipelineId(f);
    const teamId = f.teamId ?? (await this.access.mainTeam(userId)) ?? undefined;
    const until = f.upTo ?? lastDayOfMonth(addMonths(month, 3));
    const base = { pipelineId, teamId, ownerId: f.ownerId };
    const open = await this.opportunities.filter(userId, { ...base, status: 'open' });
    const t = await this.opportunities.totals(open);
    const wf = await this.db.query<{ w: string | null }>(
      `SELECT sum(${WEIGHT}) AS w ${FROM} ${open.sql} AND o.expected_close_on <= $${open.params.length + 1}`,
      [...open.params, until],
    );
    const won = await this.opportunities.filter(userId, { ...base, status: 'won' });
    const monthWon = await this.db.query<{ n: string; s: string | null }>(
      `SELECT count(*) AS n, sum(o.amount) AS s ${FROM} ${won.sql} AND o.closed_on >= $${won.params.length + 1}`,
      [...won.params, `${month}-01`],
    );
    const lost = await this.opportunities.filter(userId, { ...base, status: 'lost' });
    const monthLost = await this.db.query<{ n: string; s: string | null }>(
      `SELECT count(*) AS n, sum(o.amount) AS s ${FROM} ${lost.sql} AND o.closed_on >= $${lost.params.length + 1}`,
      [...lost.params, `${month}-01`],
    );
    const pipeline = await this.catalog.pipeline(pipelineId);
    const { rows: byStage } = await this.db.query<{
      stage_id: string;
      n: string;
      amount: string;
      weighted: string;
    }>(
      `SELECT o.stage_id, count(*) AS n, sum(o.amount) AS amount, sum(${WEIGHT}) AS weighted ${FROM} ${open.sql} GROUP BY o.stage_id`,
      open.params,
    );
    const { rows: due } = await this.db.query<any>(
      `SELECT o.*, s.name AS stage_name, s.probability AS stage_probability, a.name AS account_name ${FROM} ${open.sql}
       AND o.follow_up->>'dueOn' <= $${open.params.length + 1} ORDER BY o.follow_up->>'dueOn', o.id LIMIT 50`,
      [...open.params, today],
    );
    const late = due.filter((r) => r.follow_up.dueOn < today).length;
    const without = await this.opportunities.filter(userId, {
      ...base,
      status: 'open',
      withoutFollowUp: 'true',
    });
    const { rows: noAction } = await this.db.query<any>(
      `SELECT o.*, s.name AS stage_name, s.probability AS stage_probability, a.name AS account_name ${FROM} ${without.sql} ORDER BY o.amount DESC LIMIT 10`,
      without.params,
    );
    const noActionTotals = await this.opportunities.totals(without);
    const summaries = await this.opportunities.summaries(due);
    const contacts = await this.contactsOf(due);
    return {
      scope: {
        teamId: teamId ?? null,
        teamName: teamId ?? null,
        pipelineId,
        updatedAt: new Date().toISOString(),
      },
      figures: {
        openPipeline: { amount: t.amount, count: t.count },
        weightedForecast: { amount: money(wf.rows[0].w ?? 0), until },
        wonThisMonth: { amount: money(monthWon.rows[0].s ?? 0), count: Number(monthWon.rows[0].n) },
        followUps: { toDo: due.length, late },
        currency: 'EUR',
      },
      byStage: (pipeline?.stages ?? [])
        .filter((s) => s.kind === 'open')
        .map((s) => {
          const r = byStage.find((x) => x.stage_id === s.id);
          return {
            stageId: s.id,
            name: s.name,
            probability: s.probability,
            count: Number(r?.n ?? 0),
            amount: money(r?.amount ?? 0),
            weighted: money(r?.weighted ?? 0),
          };
        }),
      closedThisMonth: {
        won: { count: Number(monthWon.rows[0].n), amount: money(monthWon.rows[0].s ?? 0) },
        lost: { count: Number(monthLost.rows[0].n), amount: money(monthLost.rows[0].s ?? 0) },
      },
      forecastByMonth: await this.forecastRows(open, month, until, true),
      followUps: summaries.map((o, i) => ({
        opportunity: o,
        followUp: o.followUp,
        contactName: contacts.get(due[i].id)?.name ?? null,
        phone: contacts.get(due[i].id)?.phone ?? null,
        email: contacts.get(due[i].id)?.email ?? null,
      })),
      withoutFollowUp: {
        count: noActionTotals.count,
        amount: noActionTotals.amount,
        items: await this.opportunities.summaries(noAction),
      },
    };
  }

  private async contactsOf(
    rows: OppRow[],
  ): Promise<Map<string, { name: string; phone: string | null; email: string | null }>> {
    if (rows.length === 0) return new Map();
    const { rows: c } = await this.db.query<any>(
      `SELECT DISTINCT ON (oc.opportunity_id) oc.opportunity_id, c.first_name, c.last_name, c.phones, c.emails
       FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id WHERE oc.opportunity_id = ANY($1)
       ORDER BY oc.opportunity_id, (oc.role = 'decision_maker') DESC, oc.position`,
      [rows.map((r) => r.id)],
    );
    return new Map(
      c.map((x) => [
        x.opportunity_id,
        {
          name: [x.first_name, x.last_name].filter(Boolean).join(' '),
          phone: x.phones[0]?.number ?? null,
          email: x.emails[0]?.address ?? null,
        },
      ]),
    );
  }

  // ---- the forecast ----

  /** Amount and weighted amount by expected close month, from `from` to `until`, optionally per salesperson. */
  private async forecastRows(w: Where, from: string, until: string, byOwner: boolean) {
    const { rows } = await this.db.query<{
      month: string;
      owner_id: string;
      amount: string;
      weighted: string;
    }>(
      `SELECT to_char(o.expected_close_on, 'YYYY-MM') AS month, o.owner_id, sum(o.amount) AS amount, sum(${WEIGHT}) AS weighted
       ${FROM} ${w.sql} AND o.expected_close_on <= $${w.params.length + 1} GROUP BY 1, 2`,
      [...w.params, until],
    );
    const names = await this.names.map(rows.map((r) => r.owner_id));
    const months: string[] = [];
    for (let m = from; m <= monthOf(until); m = addMonths(m, 1)) months.push(m);
    return months.map((month) => {
      // Late deals still open count in the current month: they are what the team expects next.
      const mine = rows.filter((r) => (month === from ? r.month <= from : r.month === month));
      return {
        month,
        amount: money(mine.reduce((n, r) => n + Number(r.amount), 0)),
        weighted: money(mine.reduce((n, r) => n + Number(r.weighted), 0)),
        ...(byOwner
          ? {
              byOwner: [...new Set(mine.map((r) => r.owner_id))].map((id) => ({
                ownerId: id,
                name: names.get(id),
                amount: money(
                  mine.filter((r) => r.owner_id === id).reduce((n, r) => n + Number(r.amount), 0),
                ),
                weighted: money(
                  mine.filter((r) => r.owner_id === id).reduce((n, r) => n + Number(r.weighted), 0),
                ),
              })),
            }
          : {}),
      };
    });
  }

  async forecast(userId: string, f: Filters) {
    const months = Math.min(24, Math.max(1, Number(f.months ?? 6) || 6));
    const from = monthOf(this.clock.today());
    const until = lastDayOfMonth(addMonths(from, months - 1));
    const w = await this.scope(userId, f, 'open');
    if (f.by === 'owner') {
      const { rows } = await this.db.query<{
        month: string;
        owner_id: string;
        amount: string;
        weighted: string;
      }>(
        `SELECT greatest(to_char(o.expected_close_on, 'YYYY-MM'), $${w.params.length + 1}) AS month, o.owner_id, sum(o.amount) AS amount, sum(${WEIGHT}) AS weighted
         ${FROM} ${w.sql} AND o.expected_close_on <= $${w.params.length + 2} GROUP BY 1, 2 ORDER BY 1, 2`,
        [...w.params, from, until],
      );
      const names = await this.names.map(rows.map((r) => r.owner_id));
      return {
        months: rows.map((r) => ({
          month: r.month,
          amount: money(r.amount),
          weighted: money(r.weighted),
          ownerId: r.owner_id,
          ownerName: names.get(r.owner_id) ?? r.owner_id,
        })),
        totalWeighted: money(rows.reduce((n, r) => n + Number(r.weighted), 0)),
        currency: 'EUR',
      };
    }
    const rows = await this.forecastRows(w, from, until, false);
    return { months: rows, totalWeighted: money(rows.reduce((n, r) => n + r.weighted, 0)), currency: 'EUR' };
  }

  forecastCsv(r: Awaited<ReturnType<Reports['forecast']>>): string {
    return [
      csvLine(['month', 'owner', 'amount', 'weighted']),
      ...r.months.map((m) => csvLine([m.month, 'ownerName' in m ? m.ownerName : '', m.amount, m.weighted])),
    ].join('\n');
  }

  // ---- the other reports ----

  async summary(userId: string, f: Filters) {
    const year = this.year(f);
    const open = await this.scope(userId, f, 'open');
    const t = await this.opportunities.totals(open);
    const from = monthOf(this.clock.today());
    const wf = await this.db.query<{ w: string | null }>(
      `SELECT sum(${WEIGHT}) AS w ${FROM} ${open.sql} AND o.expected_close_on <= $${open.params.length + 1}`,
      [...open.params, lastDayOfMonth(addMonths(from, 5))],
    );
    const closed = await this.scope(userId, f, 'all');
    const { rows } = await this.db.query<{ status: string; n: string; s: string | null }>(
      `SELECT o.status, count(*) AS n, sum(${EXCL}) AS s ${FROM} ${closed.sql} AND o.status <> 'open' AND extract(year from o.closed_on) = $${closed.params.length + 1} GROUP BY o.status`,
      [...closed.params, year],
    );
    const won = rows.find((r) => r.status === 'won');
    const lost = rows.find((r) => r.status === 'lost');
    const nWon = Number(won?.n ?? 0);
    const nClosed = nWon + Number(lost?.n ?? 0);
    return {
      openPipeline: { amount: t.amount, count: t.count },
      weightedForecast: { amount: money(wf.rows[0].w ?? 0), months: 6 },
      wonThisYear: { amount: money(won?.s ?? 0), count: nWon },
      conversionRate: nClosed === 0 ? 0 : Math.round((nWon / nClosed) * 1000) / 1000,
      currency: 'EUR',
    };
  }

  summaryCsv(r: Awaited<ReturnType<Reports['summary']>>): string {
    return [
      csvLine([
        'openPipelineAmount',
        'openPipelineCount',
        'weightedForecast',
        'wonAmount',
        'wonCount',
        'conversionRate',
      ]),
      csvLine([
        r.openPipeline.amount,
        r.openPipeline.count,
        r.weightedForecast.amount,
        r.wonThisYear.amount,
        r.wonThisYear.count,
        r.conversionRate,
      ]),
    ].join('\n');
  }

  async sales(userId: string, f: Filters) {
    const year = this.year(f);
    const w = await this.scope(userId, f, 'won');
    const { rows } = await this.db.query<{ owner_id: string; n: string; s: string }>(
      `SELECT o.owner_id, count(*) AS n, sum(${EXCL}) AS s ${FROM} ${w.sql} AND extract(year from o.closed_on) = $${w.params.length + 1} GROUP BY o.owner_id ORDER BY 3 DESC`,
      [...w.params, year],
    );
    const names = await this.names.map(rows.map((r) => r.owner_id));
    return {
      items: rows.map((r) => ({
        ownerId: r.owner_id,
        name: names.get(r.owner_id) ?? r.owner_id,
        wonAmountExclTax: money(r.s),
        wonCount: Number(r.n),
      })),
      total: {
        wonAmountExclTax: money(rows.reduce((n, r) => n + Number(r.s), 0)),
        wonCount: rows.reduce((n, r) => n + Number(r.n), 0),
      },
      currency: 'EUR',
    };
  }

  salesCsv(r: Awaited<ReturnType<Reports['sales']>>): string {
    return [
      csvLine(['salesperson', 'wonAmountExclTax', 'wonCount']),
      ...r.items.map((i) => csvLine([i.name, i.wonAmountExclTax, i.wonCount])),
    ].join('\n');
  }

  async lossReasons(userId: string, f: Filters) {
    const year = this.year(f);
    const w = await this.scope(userId, f, 'lost');
    const { rows } = await this.db.query<{ reason: string | null; n: string }>(
      `SELECT r.name AS reason, count(*) AS n ${FROM} LEFT JOIN reasons r ON r.id = o.reason_id ${w.sql} AND extract(year from o.closed_on) = $${w.params.length + 1} GROUP BY r.name ORDER BY 2 DESC`,
      [...w.params, year],
    );
    const total = rows.reduce((n, r) => n + Number(r.n), 0);
    return {
      items: rows.map((r) => ({
        reason: r.reason ?? 'Sans motif',
        count: Number(r.n),
        share: total === 0 ? 0 : Math.round((Number(r.n) / total) * 1000) / 1000,
      })),
      lostCount: total,
    };
  }

  lossCsv(r: Awaited<ReturnType<Reports['lossReasons']>>): string {
    return [
      csvLine(['reason', 'count', 'share']),
      ...r.items.map((i) => csvLine([i.reason, i.count, i.share])),
    ].join('\n');
  }

  /** From each open stage to a later one: of the deals that entered it, how many went further (not to Perdue). */
  async conversion(userId: string, f: Filters) {
    const year = this.year(f);
    const pipelineId = await this.pipelineId(f);
    const pipeline = await this.catalog.pipeline(pipelineId);
    const w = await this.scope(userId, f, 'all');
    const { rows } = await this.db.query<{ opportunity_id: string; stage_id: string }>(
      `SELECT DISTINCT h.opportunity_id, h.stage_id FROM stage_history h JOIN opportunities o ON o.id = h.opportunity_id
       JOIN stages s ON s.id = o.stage_id LEFT JOIN accounts a ON a.id = o.account_id ${w.sql} AND extract(year from o.created_at) = $${w.params.length + 1}`,
      [...w.params, year],
    );
    const stages = pipeline?.stages ?? [];
    const position = new Map(stages.map((s) => [s.id, s.position]));
    const kind = new Map(stages.map((s) => [s.id, s.kind]));
    const reached = new Map<string, string[]>();
    for (const r of rows)
      reached.set(r.opportunity_id, [...(reached.get(r.opportunity_id) ?? []), r.stage_id]);
    return {
      stages: stages
        .filter((s) => s.kind === 'open')
        .map((s) => {
          const who = [...reached.entries()].filter(([, st]) => st.includes(s.id));
          const passed = who.filter(([, st]) =>
            st.some((x) => (position.get(x) ?? 0) > s.position && kind.get(x) !== 'lost'),
          ).length;
          return {
            stageId: s.id,
            name: s.name,
            entered: who.length,
            passed,
            rate: who.length === 0 ? 0 : Math.round((passed / who.length) * 1000) / 1000,
          };
        }),
    };
  }

  conversionCsv(r: Awaited<ReturnType<Reports['conversion']>>): string {
    return [
      csvLine(['stage', 'entered', 'passed', 'rate']),
      ...r.stages.map((s) => csvLine([s.name, s.entered, s.passed, s.rate])),
    ].join('\n');
  }
}
