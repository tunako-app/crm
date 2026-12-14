import { Injectable, Logger, PayloadTooLargeException } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from './access';
import { type AccountInput, Accounts, checkSiren, checkVat } from './accounts.service';
import { Audit } from './audit';
import { Catalog, type CustomField, type CustomValues } from './catalog';
import { Clock } from './clock';
import { type ContactInput, Contacts } from './contacts.service';
import { decode, detectDelimiter, parseCsv } from './csv';
import { Duplicates } from './duplicates';
import { Names } from './names';
import { Opportunities } from './opportunities.service';
import { Settings } from './settings';
import { Urns } from './urns';
import {
  After,
  addDays,
  asBody,
  type Body,
  bad,
  conflict,
  csvLine,
  forbidden,
  isEmail,
  missing,
  newId,
  nonEmpty,
  normalizeName,
  withinOneEdit,
} from './util';

const TYPES = ['accounts-contacts', 'accounts', 'contacts', 'opportunities'] as const;
type ImportType = (typeof TYPES)[number];
const DECISIONS = ['keep-existing', 'update-existing', 'import-anyway'] as const;
type Decision = (typeof DECISIONS)[number];
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 10_000;

const STANDARD = [
  'account.name',
  'account.siren',
  'account.vatNumber',
  'account.sector',
  'account.legalForm',
  'account.phone',
  'account.website',
  'account.billingEmail',
  'account.owner',
  'account.tags',
  'account.address.line1',
  'account.address.line2',
  'account.address.postalCode',
  'account.address.city',
  'account.address.country',
  'contact.name',
  'contact.firstName',
  'contact.lastName',
  'contact.jobTitle',
  'contact.role',
  'contact.email',
  'contact.phone',
  'opportunity.name',
  'opportunity.amount',
  'opportunity.expectedCloseOn',
  'opportunity.stage',
  'opportunity.owner',
];

/** Header names a French sales team really uses, to the CRM field they mean (compared without accents or case). */
const SUGGEST: Record<string, string> = {
  'raison sociale': 'account.name',
  societe: 'account.name',
  entreprise: 'account.name',
  company: 'account.name',
  'nom de la societe': 'account.name',
  'nom entreprise': 'account.name',
  siren: 'account.siren',
  siret: 'account.siren',
  tva: 'account.vatNumber',
  'n tva': 'account.vatNumber',
  'numero de tva': 'account.vatNumber',
  vat: 'account.vatNumber',
  'n de tva': 'account.vatNumber',
  secteur: 'account.sector',
  ville: 'account.address.city',
  city: 'account.address.city',
  adresse: 'account.address.line1',
  'code postal': 'account.address.postalCode',
  cp: 'account.address.postalCode',
  pays: 'account.address.country',
  country: 'account.address.country',
  site: 'account.website',
  'site web': 'account.website',
  proprietaire: 'account.owner',
  owner: 'account.owner',
  etiquettes: 'account.tags',
  tags: 'account.tags',
  prenom: 'contact.firstName',
  'first name': 'contact.firstName',
  nom: 'contact.lastName',
  'last name': 'contact.lastName',
  contact: 'contact.name',
  email: 'contact.email',
  'e mail': 'contact.email',
  mail: 'contact.email',
  courriel: 'contact.email',
  telephone: 'contact.phone',
  tel: 'contact.phone',
  mobile: 'contact.phone',
  phone: 'contact.phone',
  poste: 'contact.jobTitle',
  fonction: 'contact.jobTitle',
  'job title': 'contact.jobTitle',
  montant: 'opportunity.amount',
  amount: 'opportunity.amount',
  opportunite: 'opportunity.name',
  affaire: 'opportunity.name',
  etape: 'opportunity.stage',
  stage: 'opportunity.stage',
  'date de cloture': 'opportunity.expectedCloseOn',
};

interface ImportRow {
  id: string;
  type: ImportType;
  status: string;
  file_name: string;
  size_bytes: number;
  delimiter: string;
  encoding: string;
  headers: string[];
  data: string[][];
  mapping: Array<{ index: number; target: string; suggested?: boolean }> | null;
  duplicates: DupEntry[];
  default_decision: Decision;
  decisions: Record<string, Decision>;
  report: Report | null;
  progress: number | null;
  created_by: string;
  created_at: Date;
  finished_at: Date | null;
}

interface DupEntry {
  row: number;
  object: 'account' | 'contact';
  reason: 'same-siren' | 'same-email' | 'similar-name';
  rowLabel: string;
  existing: { id: string; urn: string; name: string; detail?: string };
  decision: Decision;
}

interface Report {
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  rows: Array<{
    row: number;
    object: 'account' | 'contact' | 'opportunity';
    result: 'created' | 'updated' | 'skipped' | 'error';
    detail?: string;
  }>;
}

const flat = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** The primary object of an import type: where a bare `custom.<key>` is looked up first. */
const primary = (t: ImportType) =>
  t === 'contacts' ? 'contact' : t === 'opportunities' ? 'opportunity' : 'account';

/** What already exists, searched by SIREN, e-mail and a name a letter apart; grows as the import creates records. */
class DupIndex {
  private bySiren = new Map<string, { id: string; name: string }>();
  private byName: Array<{ id: string; name: string; norm: string }> = [];
  private byEmail = new Map<string, { id: string; name: string }>();

  addAccount(a: { id: string; name: string; siren: string | null }) {
    if (a.siren) this.bySiren.set(a.siren, a);
    this.byName.push({ id: a.id, name: a.name, norm: normalizeName(a.name) });
  }

  addContact(c: { id: string; name: string; emails: string[] }) {
    for (const e of c.emails) this.byEmail.set(e.toLowerCase(), c);
  }

  account(name: string, siren: string | null) {
    if (siren && this.bySiren.has(siren))
      return {
        reason: 'same-siren' as const,
        existing: this.bySiren.get(siren) as { id: string; name: string },
      };
    const norm = normalizeName(name);
    const hit = this.byName.find((x) => withinOneEdit(norm, x.norm));
    return hit ? { reason: 'similar-name' as const, existing: hit } : null;
  }

  contact(emails: string[]) {
    for (const e of emails) {
      const hit = this.byEmail.get(e.toLowerCase());
      if (hit) return { reason: 'same-email' as const, existing: hit };
    }
    return null;
  }
}

@Injectable()
export class Imports {
  private readonly log = new Logger('Imports');

  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly catalog: Catalog,
    private readonly settings: Settings,
    private readonly names: Names,
    private readonly urns: Urns,
    private readonly accounts: Accounts,
    private readonly contacts: Contacts,
    private readonly opportunities: Opportunities,
    private readonly duplicates: Duplicates,
    private readonly clock: Clock,
  ) {}

  private async row(id: string): Promise<ImportRow> {
    const { rows } = await this.db.query<ImportRow>('SELECT * FROM imports WHERE id = $1', [id]);
    return rows[0] ?? missing('import not found');
  }

  private async mine(userId: string, id: string): Promise<ImportRow> {
    await this.access.requireRole(userId, 'manager');
    return this.row(id);
  }

  async out(r: ImportRow) {
    const mapping = new Map((r.mapping ?? []).map((m) => [m.index, m]));
    const columns = r.headers.map((header, index) => {
      const m = mapping.get(index);
      const target = m?.target ?? 'ignore';
      return {
        index,
        header,
        example: r.data[0]?.[index] ?? null,
        target,
        state: !m
          ? 'unknown'
          : target === 'ignore'
            ? 'ignored'
            : target === 'new-custom-field'
              ? 'new-custom-field'
              : 'recognized',
        suggested: m?.suggested === true,
      };
    });
    return {
      id: r.id,
      type: r.type,
      status: r.status,
      fileName: r.file_name,
      sizeBytes: r.size_bytes,
      rows: r.data.length,
      delimiter: r.delimiter,
      encoding: r.encoding,
      columns,
      preview:
        r.mapping && r.status !== 'uploaded'
          ? r.data.slice(0, 4).map((row) => this.fields(row, r.mapping ?? []))
          : [],
      duplicates: r.duplicates.map((d) => ({
        ...d,
        decision: r.decisions[String(d.row)] ?? r.default_decision,
      })),
      report: r.report,
      progress: r.progress,
      createdBy: r.created_by,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    };
  }

  async list(userId: string) {
    await this.access.requireRole(userId, 'manager');
    const { rows } = await this.db.query<ImportRow>(
      'SELECT * FROM imports ORDER BY created_at DESC LIMIT 50',
    );
    return Promise.all(rows.map((r) => this.out(r)));
  }

  async get(userId: string, id: string) {
    return this.out(await this.mine(userId, id));
  }

  /** Step 1: read the file, detect the separator, the encoding and the header, suggest a mapping. */
  async start(
    userId: string,
    file: { originalname: string; buffer: Buffer; size: number } | undefined,
    type: unknown,
  ) {
    await this.access.requireRole(userId, 'manager');
    if (!TYPES.includes(type as ImportType)) bad(`type must be one of ${TYPES.join(', ')}`);
    if (!file) bad('a CSV file is required');
    const f = file as { originalname: string; buffer: Buffer; size: number };
    if (f.size > MAX_BYTES) throw new PayloadTooLargeException('the file is over 10 MB');
    const { text, encoding } = decode(f.buffer);
    const delimiter = detectDelimiter(text);
    const all = parseCsv(text, delimiter);
    if (all.length === 0 || all[0].every((h) => !h.trim())) bad('the file has no header');
    if (all.length - 1 > MAX_ROWS) throw new PayloadTooLargeException('the file has more than 10 000 rows');
    if (text.slice(0, 2000).includes('\0')) bad('this is not a CSV file');
    const headers = all[0].map((h) => h.trim());
    const remembered = await this.settings.raw<Record<string, string>>(`import-mapping:${type}`, {});
    const mapping = headers.map((h, index) => {
      const target = remembered[h] ?? SUGGEST[flat(h)];
      return target ? { index, target, suggested: true } : null;
    });
    const id = newId();
    await this.db.query(
      `INSERT INTO imports (id, type, file_name, size_bytes, delimiter, encoding, headers, data, mapping, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        type,
        f.originalname,
        f.size,
        delimiter,
        encoding,
        JSON.stringify(headers),
        JSON.stringify(all.slice(1)),
        JSON.stringify(mapping.filter(Boolean)),
        userId,
      ],
    );
    return this.get(userId, id);
  }

  async cancel(userId: string, id: string): Promise<void> {
    const r = await this.mine(userId, id);
    if (['running', 'done', 'failed'].includes(r.status)) conflict('the import was run: its report stays');
    await this.db.query('DELETE FROM imports WHERE id = $1', [id]);
  }

  private async customFieldFor(key: string, type: ImportType, object?: string): Promise<CustomField | null> {
    const fields = await this.catalog.customFields();
    const order = object ? [object] : type === 'accounts-contacts' ? ['account', 'contact'] : [primary(type)];
    for (const o of order) {
      const f = fields.find((x) => x.object === o && x.key === key);
      if (f) return f;
    }
    return null;
  }

  /** Step 2: say where each column goes. */
  async setMapping(userId: string, id: string, b: Body) {
    const role = await this.access.requireRole(userId, 'manager');
    const r = await this.mine(userId, id);
    if (['running', 'done', 'failed'].includes(r.status)) conflict('the import was run');
    if (!Array.isArray(b.columns)) bad('columns is required');
    const out: Array<{ index: number; target: string }> = [];
    const seen = new Set<string>();
    for (const x of b.columns as unknown[]) {
      const c = asBody(x);
      if (!Number.isInteger(c.index) || (c.index as number) < 0 || (c.index as number) >= r.headers.length)
        bad('a column index is out of range');
      let target = String(c.target ?? '');
      if (target === 'new-custom-field') {
        if (role !== 'admin') forbidden('only an admin creates a custom field');
        const nf = asBody(c.newField ?? bad('newField is required for a new custom field'));
        const label = nonEmpty(String(nf.label ?? ''));
        if (!label || !['text', 'number', 'date', 'list', 'checkbox'].includes(String(nf.type)))
          bad('newField needs a label and a type');
        const object = (nf.object as string) ?? primary(r.type);
        const key =
          flat(label as string)
            .replace(/ /g, '_')
            .replace(/^[^a-z]+/, 'f_')
            .slice(0, 41) || 'champ';
        const exists = await this.customFieldFor(key, r.type, object);
        if (!exists)
          await this.db.query(
            `INSERT INTO custom_fields (id, object, key, label, type, position) VALUES ($1,$2,$3,$4,$5,
             (SELECT coalesce(max(position), 0) + 1 FROM custom_fields WHERE object = $2))`,
            [newId(), object, key, label, nf.type],
          );
        target = `custom.${key}`;
      } else if (target.startsWith('custom.')) {
        if (!(await this.customFieldFor(target.slice(7), r.type))) bad(`unknown custom field ${target}`);
      } else if (target !== 'ignore' && !STANDARD.includes(target)) bad(`unknown field ${target}`);
      if (target !== 'ignore' && seen.has(target)) bad(`two columns go to ${target}`);
      seen.add(target);
      out.push({ index: c.index as number, target });
    }
    const has = (t: string) => seen.has(t);
    const named = has('contact.name') || has('contact.lastName');
    if (r.type === 'contacts' && !named) bad('a contact needs a name column');
    if ((r.type === 'accounts' || r.type === 'accounts-contacts') && !has('account.name'))
      bad('an account needs a name column');
    if (r.type === 'opportunities' && !has('opportunity.name')) bad('an opportunity needs a name column');
    await this.db.query(
      "UPDATE imports SET mapping = $2, status = 'mapped', duplicates = '[]', decisions = '{}' WHERE id = $1",
      [id, JSON.stringify(out)],
    );
    if (b.remember === true)
      await this.settings.save(
        `import-mapping:${r.type}`,
        Object.fromEntries(
          out.filter((m) => m.target !== 'ignore').map((m) => [r.headers[m.index], m.target]),
        ),
      );
    return this.get(userId, id);
  }

  /** The target-keyed values of one row. */
  private fields(row: string[], mapping: Array<{ index: number; target: string }>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of mapping) {
      const v = (row[m.index] ?? '').trim();
      if (m.target !== 'ignore' && v !== '') out[m.target] = v;
    }
    return out;
  }

  private async index(userId: string): Promise<DupIndex> {
    const idx = new DupIndex();
    for (const a of await this.duplicates.visibleAccounts(userId)) idx.addAccount(a);
    const ids = await this.access.viewableIds(userId, 'contact');
    if (ids.length > 0) {
      const { rows } = await this.db.query<{
        id: string;
        first_name: string | null;
        last_name: string;
        emails: Array<{ address: string }>;
      }>('SELECT id, first_name, last_name, emails FROM contacts WHERE id = ANY($1)', [ids]);
      for (const c of rows)
        idx.addContact({
          id: c.id,
          name: [c.first_name, c.last_name].filter(Boolean).join(' '),
          emails: c.emails.map((e) => e.address),
        });
    }
    return idx;
  }

  private splitName(name: string): { firstName: string | null; lastName: string } {
    const parts = name.trim().split(/\s+/);
    return parts.length === 1
      ? { firstName: null, lastName: parts[0] }
      : { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
  }

  private contactParts(d: Record<string, string>) {
    const fromName = d['contact.name'] ? this.splitName(d['contact.name']) : null;
    const lastName = d['contact.lastName'] ?? fromName?.lastName ?? null;
    const firstName = d['contact.firstName'] ?? fromName?.firstName ?? null;
    return { firstName, lastName, email: d['contact.email'] ?? null };
  }

  /** Step 3: which rows already exist. */
  async findDuplicates(userId: string, id: string) {
    const r = await this.mine(userId, id);
    if (!r.mapping) conflict('map the columns first');
    if (['running', 'done', 'failed'].includes(r.status)) conflict('the import was run');
    const idx = await this.index(userId);
    const dups: DupEntry[] = [];
    r.data.forEach((row, i) => {
      const d = this.fields(row, r.mapping ?? []);
      const n = i + 1;
      if (r.type !== 'contacts' && r.type !== 'opportunities' && d['account.name']) {
        const siren = this.safeSiren(d['account.siren']);
        const hit = idx.account(d['account.name'], siren);
        if (hit)
          dups.push({
            row: n,
            object: 'account',
            reason: hit.reason,
            rowLabel: d['account.name'],
            existing: {
              id: hit.existing.id,
              urn: this.urns.account(hit.existing.id),
              name: hit.existing.name,
            },
            decision: 'keep-existing',
          });
      }
      const c = this.contactParts(d);
      if (r.type !== 'accounts' && r.type !== 'opportunities' && c.email && isEmail(c.email)) {
        const hit = idx.contact([c.email]);
        if (hit)
          dups.push({
            row: n,
            object: 'contact',
            reason: hit.reason,
            rowLabel: [c.firstName, c.lastName].filter(Boolean).join(' '),
            existing: {
              id: hit.existing.id,
              urn: this.urns.contact(hit.existing.id),
              name: hit.existing.name,
            },
            decision: 'keep-existing',
          });
      }
    });
    await this.db.query("UPDATE imports SET duplicates = $2, status = 'checked' WHERE id = $1", [
      id,
      JSON.stringify(dups),
    ]);
    return this.get(userId, id);
  }

  private safeSiren(v: string | undefined): string | null {
    if (!v) return null;
    const digits = v.replace(/\s/g, '');
    const nine = digits.length === 14 ? digits.slice(0, 9) : digits;
    try {
      return checkSiren(nine);
    } catch {
      return null;
    }
  }

  async setDecisions(userId: string, id: string, b: Body) {
    const r = await this.mine(userId, id);
    if (['running', 'done', 'failed'].includes(r.status)) conflict('the import was run');
    const check = (v: unknown): Decision =>
      DECISIONS.includes(v as Decision)
        ? (v as Decision)
        : bad(`decision must be one of ${DECISIONS.join(', ')}`);
    const decisions = { ...r.decisions };
    if (Array.isArray(b.decisions))
      for (const x of b.decisions) {
        const d = asBody(x);
        if (!Number.isInteger(d.row) || (d.row as number) < 1) bad('row must be a row number');
        decisions[String(d.row)] = check(d.decision);
      }
    const def = b.defaultDecision === undefined ? r.default_decision : check(b.defaultDecision);
    await this.db.query('UPDATE imports SET decisions = $2, default_decision = $3 WHERE id = $1', [
      id,
      JSON.stringify(decisions),
      def,
    ]);
    return this.get(userId, id);
  }

  /** Step 4: run, in the background. Running a run import answers with it. */
  async run(
    userId: string,
    auth: string,
    id: string,
  ): Promise<{ import: Awaited<ReturnType<Imports['out']>>; started: boolean }> {
    const r = await this.mine(userId, id);
    if (r.status === 'done' || r.status === 'running' || r.status === 'failed')
      return { import: await this.out(r), started: false };
    if (!r.mapping || r.status === 'uploaded') conflict('map the columns first');
    if (r.status !== 'checked') conflict('look for the duplicates first');
    await this.db.query("UPDATE imports SET status = 'running', progress = 0 WHERE id = $1", [id]);
    setImmediate(() => {
      this.execute(userId, auth, id).catch(async (err) => {
        this.log.error(`import ${id} failed: ${(err as Error).message}`);
        await this.db
          .query("UPDATE imports SET status = 'failed', finished_at = now() WHERE id = $1", [id])
          .catch(() => undefined);
      });
    });
    return { import: await this.out({ ...r, status: 'running', progress: 0 }), started: true };
  }

  private async execute(userId: string, auth: string, id: string): Promise<void> {
    const r = await this.row(id);
    const mapping = r.mapping ?? [];
    const idx = await this.index(userId);
    const report: Report = { created: 0, updated: 0, skipped: 0, errors: 0, rows: [] };
    const stages = (await this.catalog.pipelines())[0]?.stages ?? [];
    const customFields = await this.catalog.customFields();
    for (const [i, row] of r.data.entries()) {
      const n = i + 1;
      const d = this.fields(row, mapping);
      const decision = r.decisions[String(n)] ?? r.default_decision;
      const after = new After();
      try {
        const results = await this.db.tx((c) =>
          this.processRow(c, { userId, auth, r, d, decision, idx, after, stages, customFields }),
        );
        await after.run();
        for (const x of results) {
          report.rows.push({ row: n, ...x });
          if (x.result === 'created') report.created++;
          else if (x.result === 'updated') report.updated++;
          else report.skipped++;
        }
      } catch (err) {
        report.errors++;
        report.rows.push({
          row: n,
          object: primary(r.type) as 'account',
          result: 'error',
          detail: this.messageOf(err),
        });
      }
      if (n % 25 === 0) await this.db.query('UPDATE imports SET progress = $2 WHERE id = $1', [id, n]);
    }
    await this.db.query(
      "UPDATE imports SET status = 'done', report = $2, progress = $3, finished_at = now() WHERE id = $1",
      [id, JSON.stringify(report), r.data.length],
    );
    await this.audit.log('import.run', userId, null, {
      importId: id,
      type: r.type,
      file: r.file_name,
      created: report.created,
      updated: report.updated,
      skipped: report.skipped,
      errors: report.errors,
    });
  }

  private messageOf(err: unknown): string {
    const resp = (err as { getResponse?: () => unknown }).getResponse?.();
    const m =
      typeof resp === 'string'
        ? resp
        : ((resp as { message?: string | string[] } | undefined)?.message ?? (err as Error).message);
    return Array.isArray(m) ? m.join('; ') : String(m);
  }

  private async custom(
    object: string,
    d: Record<string, string>,
    fields: CustomField[],
  ): Promise<CustomValues | undefined> {
    const out: CustomValues = {};
    for (const [target, raw] of Object.entries(d)) {
      if (!target.startsWith('custom.')) continue;
      const f = fields.find((x) => x.key === target.slice(7) && x.object === object);
      if (!f) continue;
      if (f.type === 'number') {
        const num = Number(raw.replace(/\s/g, '').replace(',', '.'));
        if (!Number.isFinite(num)) bad(`${f.label} must be a number`);
        out[f.key] = num;
      } else if (f.type === 'checkbox') out[f.key] = /^(1|oui|yes|true|x|vrai)$/i.test(raw);
      else if (f.type === 'date') out[f.key] = this.day(raw);
      else out[f.key] = raw;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private day(raw: string): string {
    const m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(raw.trim());
    const iso = m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(iso))) bad(`${raw} is not a date`);
    return iso;
  }

  private async owner(d: Record<string, string>, key: string): Promise<string | undefined> {
    const v = d[key];
    if (!v) return undefined;
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM profiles WHERE user_id = $1 OR lower(name) = lower($1) LIMIT 1',
      [v],
    );
    if (!rows[0]) bad(`unknown owner ${v}`);
    return rows[0].user_id;
  }

  private async processRow(
    c: import('pg').PoolClient,
    x: {
      userId: string;
      auth: string;
      r: ImportRow;
      d: Record<string, string>;
      decision: Decision;
      idx: DupIndex;
      after: After;
      stages: Array<{ id: string; name: string; kind: string }>;
      customFields: CustomField[];
    },
  ): Promise<
    Array<{
      object: 'account' | 'contact' | 'opportunity';
      result: 'created' | 'updated' | 'skipped';
      detail?: string;
    }>
  > {
    const { userId, r, d, decision, idx, after } = x;
    const out: Array<{
      object: 'account' | 'contact' | 'opportunity';
      result: 'created' | 'updated' | 'skipped';
      detail?: string;
    }> = [];
    let accountId: string | null = null;
    let accountTeam: string | undefined;
    const wantsAccount = r.type !== 'contacts' || d['account.name'];
    if (wantsAccount && d['account.name']) {
      const siren = this.safeSiren(d['account.siren']);
      if (d['account.siren'] && !siren && !/^\d{14}$/.test(d['account.siren'].replace(/\s/g, '')))
        bad('SIREN must be 9 digits that pass the check');
      const dup =
        r.type === 'contacts' || r.type === 'opportunities' ? null : idx.account(d['account.name'], siren);
      const input = await this.accountInput(userId, d, x.customFields, siren);
      if (r.type === 'contacts' || r.type === 'opportunities') {
        // The row only names an account: link to the one that exists, make a small one when there is none.
        const hit = idx.account(d['account.name'], siren);
        if (hit) accountId = hit.existing.id;
        else {
          const made = await this.accounts.insert(
            c,
            userId,
            { ...input, origin: 'import', importId: r.id },
            after,
          );
          idx.addAccount({ id: made.id, name: made.name, siren: made.siren });
          accountId = made.id;
          accountTeam = made.team_id;
          out.push({ object: 'account', result: 'created' });
        }
      } else if (dup && decision === 'keep-existing') {
        out.push({ object: 'account', result: 'skipped', detail: dup.existing.name });
        return out;
      } else if (dup && decision === 'update-existing') {
        await this.fill(c, dup.existing.id, input);
        accountId = dup.existing.id;
        out.push({ object: 'account', result: 'updated', detail: dup.existing.name });
      } else {
        const made = await this.accounts.insert(
          c,
          userId,
          { ...input, origin: 'import', importId: r.id },
          after,
        );
        idx.addAccount({ id: made.id, name: made.name, siren: made.siren });
        accountId = made.id;
        accountTeam = made.team_id;
        out.push({ object: 'account', result: 'created' });
      }
      if (accountId && !accountTeam) accountTeam = (await this.accounts.check(c, accountId))?.team_id;
    }
    const k = this.contactParts(d);
    if (r.type !== 'accounts' && r.type !== 'opportunities' && k.lastName) {
      if (k.email && !isEmail(k.email)) bad(`${k.email} is not an e-mail address`);
      const dup = k.email ? idx.contact([k.email]) : null;
      if (dup && decision === 'keep-existing')
        out.push({ object: 'contact', result: 'skipped', detail: dup.existing.name });
      else if (dup && decision === 'update-existing') {
        await c.query(
          `UPDATE contacts SET job_title = coalesce(job_title, $2), account_id = coalesce(account_id, $3) WHERE id = $1`,
          [dup.existing.id, d['contact.jobTitle'] ?? null, accountId],
        );
        out.push({ object: 'contact', result: 'updated', detail: dup.existing.name });
      } else {
        const input: ContactInput = {
          firstName: k.firstName,
          lastName: k.lastName,
          jobTitle: d['contact.jobTitle'] ?? null,
          accountId,
          emails: k.email ? [{ address: k.email }] : [],
          phones: d['contact.phone'] ? [{ number: d['contact.phone'] }] : [],
          customFields: await this.custom('contact', d, x.customFields),
          origin: 'import',
          importId: r.id,
        };
        const made = await this.contacts.insert(
          c,
          userId,
          input,
          after,
          (o, t) => this.accounts.resolveTeam(userId, o, t),
          accountTeam,
        );
        idx.addContact({
          id: made.id,
          name: [k.firstName, k.lastName].filter(Boolean).join(' '),
          emails: k.email ? [k.email] : [],
        });
        out.push({ object: 'contact', result: 'created' });
        if (made.emails.length > 0)
          after.add(() =>
            this.contacts.mirror(x.auth, made, d['account.name'] ?? null).catch(() => undefined),
          );
      }
    }
    if (r.type === 'opportunities') {
      const amount = Number((d['opportunity.amount'] ?? '0').replace(/\s/g, '').replace(',', '.'));
      if (!Number.isFinite(amount) || amount < 0) bad('the amount must be a number');
      const stage = d['opportunity.stage']
        ? x.stages.find((s) => normalizeName(s.name) === normalizeName(d['opportunity.stage']))
        : undefined;
      if (d['opportunity.stage'] && !stage) bad(`unknown stage ${d['opportunity.stage']}`);
      const ownerId = (await this.owner(d, 'opportunity.owner')) ?? userId;
      await this.opportunities.insert(
        c,
        userId,
        x.auth,
        {
          name: d['opportunity.name'],
          accountId,
          amount,
          expectedCloseOn: d['opportunity.expectedCloseOn']
            ? this.day(d['opportunity.expectedCloseOn'])
            : addDays(this.clock.today(), 30),
          ownerId,
          stageId: stage?.id,
          customFields: await this.custom('opportunity', d, x.customFields),
          followUp: { dueOn: addDays(this.clock.today(), 7), action: 'call' },
        },
        after,
      );
      out.push({ object: 'opportunity', result: 'created' });
    }
    if (out.length === 0) bad('the row has nothing to import');
    return out;
  }

  private async accountInput(
    userId: string,
    d: Record<string, string>,
    fields: CustomField[],
    siren: string | null,
  ): Promise<AccountInput> {
    const parsed = await this.accounts.parse(
      {
        name: d['account.name'],
        ...(d['account.vatNumber'] ? { vatNumber: d['account.vatNumber'] } : {}),
        sector: d['account.sector'],
        legalForm: d['account.legalForm'],
        phone: d['account.phone'],
        website: d['account.website'],
        billingEmail: d['account.billingEmail'],
        tags: d['account.tags']
          ? d['account.tags']
              .split(/[,;|]/)
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined,
        address: {
          line1: d['account.address.line1'],
          line2: d['account.address.line2'],
          postalCode: d['account.address.postalCode'],
          city: d['account.address.city'],
          country: d['account.address.country'],
        },
      },
      false,
    );
    if (d['account.vatNumber']) checkVat(d['account.vatNumber']);
    const ownerId = await this.owner(d, 'account.owner');
    return {
      ...(parsed as AccountInput),
      siren,
      ownerId,
      customFields: await this.custom('account', d, fields),
    };
  }

  /** "update-existing" fills the empty fields only. */
  private async fill(c: import('pg').PoolClient, id: string, i: AccountInput): Promise<void> {
    await c.query(
      `UPDATE accounts SET siren = coalesce(siren, $2), vat_number = coalesce(vat_number, $3), sector = coalesce(sector, $4),
         legal_form = coalesce(legal_form, $5), phone = coalesce(phone, $6), website = coalesce(website, $7),
         billing_email = coalesce(billing_email, $8), address = $9::jsonb || address, updated_at = now() WHERE id = $1`,
      [
        id,
        i.siren ?? null,
        i.vatNumber ?? null,
        i.sector ?? null,
        i.legalForm ?? null,
        i.phone ?? null,
        i.website ?? null,
        i.billingEmail ?? null,
        JSON.stringify(i.address ?? {}),
      ],
    );
  }

  /** The rows that failed, as the original CSV plus an `error` column. */
  async errors(userId: string, id: string): Promise<string> {
    const r = await this.mine(userId, id);
    if (r.status !== 'done' || !r.report) conflict('the import was not run yet');
    const failed = new Map(
      r.report.rows.filter((x) => x.result === 'error').map((x) => [x.row, x.detail ?? 'error']),
    );
    const lines = [csvLine([...r.headers, 'error'])];
    r.data.forEach((row, i) => {
      const e = failed.get(i + 1);
      if (e) lines.push(csvLine([...row, e]));
    });
    return `${lines.join('\n')}\n`;
  }
}
