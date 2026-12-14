import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import type { CrmType } from './urns';
import { forbidden } from './util';

export type Role = 'admin' | 'manager' | 'sales' | 'reader' | 'none';
const RANK: Record<Role, number> = { none: 0, reader: 1, sales: 2, manager: 3, admin: 4 };
export const atLeast = (role: Role, min: Role) => RANK[role] >= RANK[min];
export const bestRole = (roles: Role[]): Role => roles.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'none');

/** The columns the OpenFGA tuples of a record are made from. */
export interface Owned {
  id: string;
  owner_id: string;
  team_id: string;
  account_id?: string | null;
}

/**
 * Who may do what. Seeing and editing a record is OpenFGA's answer (`account`, `contact`, `opportunity`, `lead`,
 * `crmteam`); what a person may do BEYOND that (create, delete, export, change the settings) is their CRM role:
 * the best role among the ID groups they belong to, each group's role being a row of `crm_teams`. An organization
 * admin is a CRM admin.
 */
@Injectable()
export class Access implements OnModuleInit {
  private readonly log = new Logger('Access');
  readonly org: string;

  constructor(
    private readonly fga: Fga,
    private readonly db: Db,
    @Inject(TUNAKO_CONFIG) cfg: TunakoConfig,
  ) {
    this.org = `organization:${cfg.org}`;
  }

  /** Boot heals a tuple a crash lost between a commit and its write to OpenFGA. */
  async onModuleInit(): Promise<void> {
    await this.db.ready();
    await this.reconcile().catch((err) => this.log.error(`reconcile failed: ${(err as Error).message}`));
  }

  /** The user's groups that have a CRM role, with that role. */
  async teamsOf(userId: string): Promise<Array<{ id: string; role: Role }>> {
    const ids = await this.fga.listObjects(`user:${userId}`, 'member', 'team');
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<{ team_id: string; role: Role }>(
      "SELECT team_id, role FROM crm_teams WHERE team_id = ANY($1) AND role <> 'none' ORDER BY team_id",
      [ids],
    );
    return rows.map((r) => ({ id: r.team_id, role: r.role }));
  }

  async roleOf(userId: string): Promise<Role> {
    const [admin, crmAdmin, teams] = await Promise.all([
      this.fga.check(`user:${userId}`, 'admin', this.org),
      this.fga.check(`user:${userId}`, 'crm_admin', this.org),
      this.teamsOf(userId),
    ]);
    return admin || crmAdmin ? 'admin' : bestRole(teams.map((t) => t.role));
  }

  async requireRole(userId: string, min: Role): Promise<Role> {
    const role = await this.roleOf(userId);
    if (!atLeast(role, min)) forbidden(`the CRM role ${min} is required`);
    return role;
  }

  /** The team a new record of this person goes to: their first group that may write, else their first one. */
  async mainTeam(userId: string): Promise<string | null> {
    const teams = await this.teamsOf(userId);
    return (teams.find((t) => atLeast(t.role, 'sales')) ?? teams[0])?.id ?? null;
  }

  may = (userId: string, relation: 'viewer' | 'can_edit', type: CrmType, id: string) =>
    this.fga.check(`user:${userId}`, relation, `${type}:${id}`);

  async requireView(userId: string, type: CrmType, id: string): Promise<void> {
    if (!(await this.may(userId, 'viewer', type, id))) forbidden();
  }

  async requireEdit(userId: string, type: CrmType, id: string): Promise<void> {
    if (!(await this.may(userId, 'can_edit', type, id))) forbidden();
  }

  /** Every record of a type the user may view: the base of each list. */
  viewableIds = (userId: string, type: CrmType) => this.fga.listObjects(`user:${userId}`, 'viewer', type);

  /** The tuples that say who owns a record, which team it belongs to and, for a contact or a deal, its account. */
  tuples(type: CrmType, r: Owned): Tuple[] {
    const object = `${type}:${r.id}`;
    const out: Tuple[] = [
      { user: this.org, relation: 'org', object },
      { user: `user:${r.owner_id}`, relation: 'owner', object },
      { user: `crmteam:${r.team_id}`, relation: 'team', object },
    ];
    if (type !== 'lead' && type !== 'account' && r.account_id)
      out.push({ user: `account:${r.account_id}`, relation: 'account', object });
    return out;
  }

  shareTuples(accountId: string, shares: Array<{ kind: string; subject_id: string; role: string }>): Tuple[] {
    return shares.map((s) => ({
      user: s.kind === 'team' ? `team:${s.subject_id}#member` : `user:${s.subject_id}`,
      relation: s.role,
      object: `account:${accountId}`,
    }));
  }

  /** The tuples of a group's CRM role: what its members may do on every record that names it as team. */
  teamTuples(teamId: string, role: Role, visibility: 'team' | 'organization'): Tuple[] {
    const object = `crmteam:${teamId}`;
    const out: Tuple[] = [];
    if (role === 'reader') out.push({ user: `team:${teamId}#member`, relation: 'reader', object });
    if (role === 'sales' || role === 'manager' || role === 'admin')
      out.push({ user: `team:${teamId}#member`, relation: 'editor', object });
    if (role !== 'none' && visibility === 'organization')
      out.push({ user: `${this.org}#member`, relation: 'reader', object });
    return out;
  }

  /** Written AFTER the transaction commits (OpenFGA is not in it); `reconcile` heals a failure at boot. */
  async write(tuples: Tuple[]): Promise<void> {
    try {
      await this.fga.write(tuples);
    } catch (err) {
      this.log.error(`could not write ${tuples.length} tuples: ${(err as Error).message}`);
    }
  }

  async remove(tuples: Tuple[]): Promise<void> {
    try {
      await this.fga.delete(tuples);
    } catch (err) {
      this.log.error(`could not delete ${tuples.length} tuples: ${(err as Error).message}`);
    }
  }

  /** Rewrites every tuple from the tables. Idempotent; run at boot so a lost write heals itself. */
  async reconcile(): Promise<number> {
    const tuples: Tuple[] = [];
    const q = async <R>(sql: string) => (await this.db.query(sql)).rows as R[];
    for (const t of await q<{ team_id: string; role: Role; account_visibility: 'team' | 'organization' }>(
      'SELECT * FROM crm_teams',
    ))
      tuples.push(...this.teamTuples(t.team_id, t.role, t.account_visibility));
    for (const type of ['account', 'contact', 'opportunity', 'lead'] as const)
      for (const r of await q<Owned>(
        `SELECT * FROM ${type === 'opportunity' ? 'opportunities' : `${type}s`}`,
      ))
        tuples.push(...this.tuples(type, r));
    for (const s of await q<{ account_id: string; kind: string; subject_id: string; role: string }>(
      'SELECT * FROM account_shares',
    ))
      tuples.push(...this.shareTuples(s.account_id, [s]));
    for (let i = 0; i < tuples.length; i += 50) await this.fga.write(tuples.slice(i, i + 50));
    return tuples.length;
  }
}
