import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { Queryable } from './util';

/** The CRM journal: appended, timestamped, never edited. Pass the transaction's client to commit with the change. */
@Injectable()
export class Audit {
  constructor(private readonly db: Db) {}

  async log(
    type: string,
    actorId: string,
    subject: string | null,
    detail: Record<string, unknown> = {},
    tx?: Queryable,
  ): Promise<void> {
    await (tx ?? this.db).query(
      'INSERT INTO audit (type, actor_id, subject, detail) VALUES ($1, $2, $3, $4)',
      [type, actorId, subject, JSON.stringify(detail)],
    );
  }
}
