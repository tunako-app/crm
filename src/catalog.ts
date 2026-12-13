import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Settings } from './settings';
import { bad, isDay, newId } from './util';

export interface Stage {
  id: string;
  name: string;
  probability: number;
  kind: 'open' | 'won' | 'lost';
  position: number;
  followUpTask: { title: string; dueInDays: number } | null;
  createDepositInvoice: boolean;
}
export interface Pipeline {
  id: string;
  name: string;
  position: number;
  stages: Stage[];
}
export interface Reason {
  id: string;
  name: string;
  active: boolean;
}
export interface CustomField {
  id: string;
  object: string;
  key: string;
  label: string;
  type: 'text' | 'number' | 'date' | 'list' | 'checkbox';
  options: string[];
  views: { record: boolean; list: boolean; mobile: boolean };
  position: number;
}
export type CustomValues = Record<string, string | number | boolean | null>;

interface StageRow {
  id: string;
  pipeline_id: string;
  name: string;
  probability: number;
  kind: Stage['kind'];
  position: number;
  task_title: string | null;
  task_due_days: number | null;
  create_deposit_invoice: boolean;
}

export const stageOut = (r: StageRow): Stage => ({
  id: r.id,
  name: r.name,
  probability: r.probability,
  kind: r.kind,
  position: r.position,
  followUpTask: r.task_title ? { title: r.task_title, dueInDays: r.task_due_days ?? 0 } : null,
  createDepositInvoice: r.create_deposit_invoice,
});

/** The configuration every screen reads: pipelines with their stages, close reasons, custom fields. */
@Injectable()
export class Catalog implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
  ) {}

  /** A fresh install has one pipeline and a few reasons, so the first salesperson can work at once. */
  async onModuleInit(): Promise<void> {
    await this.db.ready();
    const { rows } = await this.db.query('SELECT 1 FROM pipelines LIMIT 1');
    if (rows.length > 0) return;
    const pipeline = newId();
    await this.db.query("INSERT INTO pipelines (id, name, position) VALUES ($1, 'Ventes', 0)", [pipeline]);
    const stages: Array<[string, number, string, string | null, number | null, boolean]> = [
      ['Qualification', 10, 'open', 'Qualifier le besoin', 2, false],
      ['Proposition', 40, 'open', 'Relancer la proposition', 3, false],
      ['Négociation', 70, 'open', null, null, false],
      ['Gagnée', 100, 'won', null, null, true],
      ['Perdue', 0, 'lost', null, null, false],
    ];
    for (const [i, s] of stages.entries())
      await this.db.query(
        `INSERT INTO stages (id, pipeline_id, name, probability, kind, position, task_title, task_due_days, create_deposit_invoice)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [newId(), pipeline, s[0], s[1], s[2], i, s[3], s[4], s[5]],
      );
    const reasons: Array<[string, string]> = [
      ['win', 'Devis signé'],
      ['win', 'Prix'],
      ['win', 'Relation de confiance'],
      ['loss', 'Prix trop élevé'],
      ['loss', 'Concurrent retenu'],
      ['loss', 'Pas de budget'],
      ['loss', 'Pas de réponse'],
    ];
    for (const [i, r] of reasons.entries())
      await this.db.query('INSERT INTO reasons (id, kind, name, position) VALUES ($1, $2, $3, $4)', [
        newId(),
        r[0],
        r[1],
        i,
      ]);
  }

  async pipelines(): Promise<Pipeline[]> {
    const { rows: ps } = await this.db.query<{ id: string; name: string; position: number }>(
      'SELECT * FROM pipelines ORDER BY position, name',
    );
    const { rows: ss } = await this.db.query<StageRow>('SELECT * FROM stages ORDER BY pipeline_id, position');
    return ps.map((p) => ({ ...p, stages: ss.filter((s) => s.pipeline_id === p.id).map(stageOut) }));
  }

  async pipeline(id: string): Promise<Pipeline | null> {
    return (await this.pipelines()).find((p) => p.id === id) ?? null;
  }

  async stage(id: string): Promise<(Stage & { pipelineId: string }) | null> {
    const { rows } = await this.db.query<StageRow>('SELECT * FROM stages WHERE id = $1', [id]);
    return rows[0] ? { ...stageOut(rows[0]), pipelineId: rows[0].pipeline_id } : null;
  }

  async reasons(): Promise<{ win: Reason[]; loss: Reason[]; required: boolean }> {
    const { rows } = await this.db.query<{ id: string; kind: string; name: string; active: boolean }>(
      'SELECT * FROM reasons ORDER BY position, name',
    );
    const pick = (kind: string) =>
      rows.filter((r) => r.kind === kind).map((r) => ({ id: r.id, name: r.name, active: r.active }));
    return { win: pick('win'), loss: pick('loss'), required: await this.reasonRequired() };
  }

  reasonRequired = () => this.settings.raw<boolean>('reason-required', true);

  async customFields(object?: string): Promise<CustomField[]> {
    const { rows } = await this.db.query<any>(
      `SELECT * FROM custom_fields ${object ? 'WHERE object = $1' : ''} ORDER BY object, position, label`,
      object ? [object] : [],
    );
    return rows.map((r) => ({
      id: r.id,
      object: r.object,
      key: r.key,
      label: r.label,
      type: r.type,
      options: r.options,
      views: { record: r.view_record, list: r.view_list, mobile: r.view_mobile },
      position: r.position,
    }));
  }

  /**
   * Checks custom values against the fields of an object (an unknown key is a 400, the type must match) and
   * returns what to store. `null` clears a value.
   */
  async checkCustom(
    object: string,
    values: CustomValues | undefined,
    current: CustomValues = {},
  ): Promise<CustomValues> {
    if (!values) return current;
    const fields = new Map((await this.customFields(object)).map((f) => [f.key, f]));
    const out: CustomValues = { ...current };
    for (const [key, v] of Object.entries(values)) {
      const f = fields.get(key);
      if (!f) bad(`unknown custom field ${key}`);
      if (v === null) {
        delete out[key];
        continue;
      }
      const field = f as CustomField;
      const okType =
        (field.type === 'number' && typeof v === 'number') ||
        (field.type === 'checkbox' && typeof v === 'boolean') ||
        (field.type === 'text' && typeof v === 'string') ||
        (field.type === 'date' && typeof v === 'string' && isDay(v)) ||
        (field.type === 'list' && typeof v === 'string');
      if (!okType) bad(`custom field ${key} must be a ${field.type}`);
      out[key] = v;
    }
    return out;
  }
}
