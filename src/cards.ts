import { Inject, Injectable } from '@nestjs/common';
import { parseUrn, urnToUrl } from '@tunako/contracts';
import {
  type AuthUser,
  type Card,
  type CardProvider,
  Db,
  Fga,
  ForbiddenRefError,
  MissingRefError,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';

const UUID = /^[0-9a-f-]{36}$/;

/**
 * The cards of `crm:account`, `crm:contact`, `crm:opportunity` and `crm:lead`. OpenFGA answers first: a person who
 * may not view a record gets a restricted card and learns nothing, not even whether it exists. The kit builds this
 * class inside its own module, so it asks for kit providers only.
 */
@Injectable()
export class CrmCards implements CardProvider {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async describe(urn: string, user: AuthUser): Promise<Card> {
    const p = parseUrn(urn);
    if (!p) throw new MissingRefError();
    if (!(await this.fga.check(`user:${user.id}`, 'viewer', `${p.type}:${p.id}`)))
      throw new ForbiddenRefError();
    const url = urnToUrl(urn, this.cfg.appUrls.crm);
    const row = async <T>(sql: string): Promise<T> => {
      const { rows } = UUID.test(p.id) ? await this.db.query<any>(sql, [p.id]) : { rows: [] };
      if (!rows[0]) throw new MissingRefError();
      return rows[0] as T;
    };
    switch (p.type) {
      case 'account': {
        const a = await row<any>(
          `SELECT a.name, a.siren, a.unpaid, (SELECT name FROM profiles WHERE user_id = a.owner_id) AS owner FROM accounts a WHERE a.id = $1`,
        );
        return {
          urn,
          app: 'crm',
          type: 'account',
          title: a.name,
          subtitle: [a.siren && `SIREN ${a.siren}`, a.owner].filter(Boolean).join(' · '),
          state: a.unpaid ? 'Impayé' : undefined,
          url,
        };
      }
      case 'contact': {
        const c = await row<any>(
          `SELECT c.first_name, c.last_name, c.job_title, a.name AS account FROM contacts c LEFT JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`,
        );
        return {
          urn,
          app: 'crm',
          type: 'contact',
          title: [c.first_name, c.last_name].filter(Boolean).join(' '),
          subtitle: [c.job_title, c.account].filter(Boolean).join(' · '),
          url,
        };
      }
      case 'opportunity': {
        const o = await row<any>(
          `SELECT o.name, o.amount, o.currency, o.status, s.name AS stage, a.name AS account FROM opportunities o JOIN stages s ON s.id = o.stage_id
           LEFT JOIN accounts a ON a.id = o.account_id WHERE o.id = $1`,
        );
        return {
          urn,
          app: 'crm',
          type: 'opportunity',
          title: o.name,
          subtitle: [o.account, `${Number(o.amount).toLocaleString('fr-FR')} ${o.currency}`]
            .filter(Boolean)
            .join(' · '),
          state: o.stage,
          url,
        };
      }
      case 'lead': {
        const l = await row<any>('SELECT name, email, source_label, status FROM leads WHERE id = $1');
        return {
          urn,
          app: 'crm',
          type: 'lead',
          title: l.name ?? l.email,
          subtitle: l.source_label ?? undefined,
          state: l.status,
          url,
        };
      }
      default:
        throw new MissingRefError();
    }
  }
}
