import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Peers } from './clients/http';
import { Clock } from './clock';
import { Urns } from './urns';

const VERB: Record<string, string> = {
  call: 'Appeler',
  mail: 'Écrire à',
  meeting: 'Rendez-vous avec',
  other: 'Relancer',
};

/**
 * `GET /api/todo` for Home (CRM-035): the follow-ups due today or late on the caller's opportunities, and the quote
 * validations waiting for them. When Tasks is on, the follow-up is a Tasks task that Tasks's own list already
 * carries: it is left out here, or Home would show it twice.
 */
@Injectable()
export class Todo {
  constructor(
    private readonly db: Db,
    private readonly urns: Urns,
    private readonly clock: Clock,
    private readonly peers: Peers,
  ) {}

  async list(userId: string, limit: number) {
    const items: Array<{ urn: string; title: string; due: string | null; actions: unknown[] }> = [];
    if (!this.peers.on('tasks')) {
      const { rows } = await this.db.query<any>(
        `SELECT o.id, o.name, o.follow_up, (SELECT c.first_name || ' ' || c.last_name FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id
           WHERE oc.opportunity_id = o.id ORDER BY (oc.role = 'decision_maker') DESC, oc.position LIMIT 1) AS contact
         FROM opportunities o WHERE o.status = 'open' AND o.owner_id = $1 AND o.follow_up->>'dueOn' <= $2 ORDER BY o.follow_up->>'dueOn' LIMIT $3`,
        [userId, this.clock.today(), limit],
      );
      for (const r of rows) {
        const f = r.follow_up;
        items.push({
          urn: this.urns.opportunity(r.id),
          title: f.title ?? `${VERB[f.action]} ${r.contact ?? r.name}`.replace(/ null$/, ''),
          due: `${f.dueOn}T${f.dueTime ?? '00:00'}:00.000Z`,
          actions: [],
        });
      }
    }
    const { rows: waiting } = await this.db.query<any>(
      `SELECT b.opportunity_id, o.name, b.quote->>'number' AS number, b.validation->>'requestedAt' AS at
       FROM opportunity_billing b JOIN opportunities o ON o.id = b.opportunity_id
       WHERE b.validation->>'status' = 'requested' AND b.validation->>'approverId' = $1`,
      [userId],
    );
    for (const w of waiting)
      items.push({
        urn: this.urns.opportunity(w.opportunity_id),
        title: `Valider le devis ${w.number ?? ''} (${w.name})`.replace('  ', ' '),
        due: w.at ? new Date(w.at).toISOString() : null,
        actions: [
          {
            id: 'approve',
            label: 'Valider',
            method: 'POST',
            path: `/api/opportunities/${w.opportunity_id}/quote/validation/decision`,
            body: { decision: 'approved' },
            style: 'primary',
          },
        ],
      });
    return { count: items.length, items: items.slice(0, limit) };
  }
}
