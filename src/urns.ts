import { Inject, Injectable } from '@nestjs/common';
import { formatUrn, parseUrn } from '@tunako/contracts';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export type CrmType = 'account' | 'contact' | 'opportunity' | 'lead';

/** `urn:tunako:<org>:crm:<type>:<id>` for the objects of this app, and the other apps' for the ones it cites. */
@Injectable()
export class Urns {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  of = (type: CrmType, id: string) => formatUrn({ org: this.cfg.org, app: 'crm', type, id });
  account = (id: string) => this.of('account', id);
  contact = (id: string) => this.of('contact', id);
  opportunity = (id: string) => this.of('opportunity', id);
  lead = (id: string) => this.of('lead', id);
  user = (id: string) => formatUrn({ org: this.cfg.org, app: 'id', type: 'user', id });

  /** The CRM object a URN names, or null for anything else (another app, another type). */
  mine(urn: string | null | undefined): { type: CrmType; id: string } | null {
    const p = urn ? parseUrn(urn) : null;
    if (p?.app !== 'crm' || p.org !== this.cfg.org) return null;
    return ['account', 'contact', 'opportunity', 'lead'].includes(p.type)
      ? { type: p.type as CrmType, id: p.id }
      : null;
  }
}

/** The id at the end of a URN, whatever its type. */
export const idOfUrn = (urn: string): string => urn.split(':').slice(-1)[0];
