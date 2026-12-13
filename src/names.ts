import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';

/** The people the CRM has met, by id: a name for the screens. An unknown id shows as itself. */
@Injectable()
export class Names {
  constructor(private readonly db: Db) {}

  async ensure(userId: string, name?: string | null): Promise<void> {
    await this.db.query(
      `INSERT INTO profiles (user_id, name) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET name = CASE WHEN $3::boolean THEN EXCLUDED.name ELSE profiles.name END`,
      [userId, name || userId, !!name],
    );
  }

  async map(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((x): x is string => !!x))];
    const out = new Map<string, string>(wanted.map((i) => [i, i]));
    if (wanted.length === 0) return out;
    const { rows } = await this.db.query<{ user_id: string; name: string }>(
      'SELECT user_id, name FROM profiles WHERE user_id = ANY($1)',
      [wanted],
    );
    for (const r of rows) out.set(r.user_id, r.name);
    return out;
  }

  async one(id: string): Promise<string> {
    return (await this.map([id])).get(id) ?? id;
  }

  async setActive(userId: string, active: boolean): Promise<void> {
    await this.db.query('UPDATE profiles SET active = $2 WHERE user_id = $1', [userId, active]);
  }

  async isActive(userId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ active: boolean }>(
      'SELECT active FROM profiles WHERE user_id = $1',
      [userId],
    );
    return rows[0]?.active ?? true;
  }
}
