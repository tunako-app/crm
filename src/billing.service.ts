import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Access, atLeast } from './access';
import { type AccountRow, Accounts } from './accounts.service';
import { Activities } from './activities.service';
import { Audit } from './audit';
import { DriveClient } from './clients/drive';
import { PeerError, Peers } from './clients/http';
import { IdClient } from './clients/id';
import { InvoicerrClient, type InvoicerrConn, type InvoicerrDoc } from './clients/invoicerr';
import { SignClient } from './clients/sign';
import { Clock } from './clock';
import { Settings } from './settings';
import { Urns } from './urns';
import {
  After,
  type Body,
  bad,
  fail,
  forbidden,
  missing,
  money,
  normalizeName,
  unprocessable,
  withinOneEdit,
} from './util';

interface StoredQuote {
  ref: string;
  number: string;
  version: number;
  status: 'draft' | 'validated' | 'sent' | 'signed' | 'refused' | 'expired';
  total: number;
  totalExclTax: number;
  currency: string;
  url: string;
  title: string;
  validUntil: string | null;
  frozenFileUrn: string | null;
}

interface StoredValidation {
  status: 'requested' | 'approved' | 'refused';
  requestedBy: string;
  requestedAt: string;
  note: string | null;
  approverId: string;
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string | null;
}

interface StoredSignature {
  requestUrn: string;
  requestId: string;
  status: 'draft' | 'sent' | 'in_progress' | 'signed' | 'refused' | 'expired' | 'cancelled';
}

interface StoredDeposit {
  ref: string;
  number: string | null;
  url: string;
  total?: number;
  currency?: string;
}

interface BillingRow {
  quote: StoredQuote | null;
  validation: StoredValidation | null;
  signature: StoredSignature | null;
  deposit: StoredDeposit | null;
}

type Line = {
  number: string;
  kind: 'quote' | 'invoice';
  title?: string;
  status: string;
  total: number;
  currency: string;
  date?: string;
  dueOn?: string | null;
  daysLate?: number | null;
  url?: string;
  opportunityUrn?: string | null;
  outstanding?: number;
  paid?: number;
};

const FIVE_MINUTES = 5 * 60_000;

/**
 * Everything the CRM asks Invoicerr, and the quote's life around it: the customer, the billing panel (cached five
 * minutes), the unpaid banner, a draft quote, its internal validation, its signature in Sign, the deposit invoice.
 * Nothing is priced here and nothing is copied: references and statuses only.
 */
@Injectable()
export class Billing implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Billing');
  private nightly?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly accounts: Accounts,
    private readonly activities: Activities,
    private readonly audit: Audit,
    private readonly invoicerr: InvoicerrClient,
    private readonly settings: Settings,
    private readonly urns: Urns,
    private readonly clock: Clock,
    private readonly drive: DriveClient,
    private readonly sign: SignClient,
    private readonly id: IdClient,
    private readonly peers: Peers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  /** The unpaid banner is also refreshed every night, since nothing is pushed from Invoicerr. */
  onModuleInit(): void {
    if (process.env.CRM_JOBS === 'off') return;
    this.nightly = setInterval(() => void this.refreshAllUnpaid(), 24 * 3_600_000);
    this.nightly.unref();
  }

  onModuleDestroy(): void {
    if (this.nightly) clearInterval(this.nightly);
  }

  // ---- the customer ----

  /** Makes the customer in Invoicerr when the account has none. Never throws: the caller warns on 'failed'. */
  async ensureCustomer(
    _auth: string,
    accountId: string,
  ): Promise<'created' | 'exists' | 'skipped' | 'failed'> {
    const conn = await this.invoicerr.conn();
    if (!conn) return 'skipped';
    const a = await this.accounts.row(accountId);
    if (a.invoicerr_customer_ref) return 'exists';
    try {
      await this.makeCustomer(conn, a);
      return 'created';
    } catch (err) {
      this.log.warn(`customer not created: ${(err as Error).message}`);
      return 'failed';
    }
  }

  private async makeCustomer(
    conn: InvoicerrConn,
    a: AccountRow,
  ): Promise<{ customerRef: string; url: string }> {
    const addr = a.billing_address.line1 ? a.billing_address : a.address;
    const made = await this.invoicerr.createCustomer(conn, {
      name: a.name,
      country: addr.country ?? 'FR',
      address: [addr.line1, addr.line2].filter(Boolean).join(', ') || null,
      postalCode: addr.postalCode,
      city: addr.city,
      email: a.billing_email,
      siren: a.siren,
      vatNumber: a.vat_number,
    });
    const url = this.invoicerr.customerUrl(conn, made.id);
    await this.db.query(
      'UPDATE accounts SET invoicerr_customer_ref = $2, invoicerr_customer_url = $3 WHERE id = $1',
      [a.id, made.id, url],
    );
    return { customerRef: made.id, url };
  }

  /** `POST /accounts/{id}/invoicerr-customer`: create the customer, or link an existing one. Idempotent. */
  async customerFor(userId: string, accountId: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'account', accountId);
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    const a = await this.accounts.row(accountId);
    if (a.invoicerr_customer_ref) {
      const { rows } = await this.db.query<{ invoicerr_customer_url: string }>(
        'SELECT invoicerr_customer_url FROM accounts WHERE id = $1',
        [accountId],
      );
      return { customerRef: a.invoicerr_customer_ref, url: rows[0].invoicerr_customer_url, created: false };
    }
    const ref = typeof b.customerRef === 'string' ? b.customerRef : null;
    if (ref) {
      const { rows } = await this.db.query('SELECT 1 FROM accounts WHERE invoicerr_customer_ref = $1', [ref]);
      if (rows.length > 0) fail(409, 'already-linked', 'that customer is linked to another account');
      const url = this.invoicerr.customerUrl(conn, ref);
      await this.db.query(
        'UPDATE accounts SET invoicerr_customer_ref = $2, invoicerr_customer_url = $3 WHERE id = $1',
        [accountId, ref, url],
      );
      return { customerRef: ref, url, created: false };
    }
    if (!a.billing_address.line1 && !a.address.line1)
      unprocessable('no-billing-address', 'the account has no billing address');
    const made = await this.makeCustomer(conn, a);
    await this.activities.add(this.db, {
      kind: 'system',
      title: 'Client créé dans Invoicerr',
      authorId: userId,
      accountId,
    });
    return { ...made, created: true };
  }

  // ---- the billing panel ----

  private statusOfQuote(d: InvoicerrDoc): string {
    const s = d.status;
    if (s === 'signed' || s === 'accepted') return 'signed';
    if (s === 'refused') return 'refused';
    if (s === 'sent' || s === 'sending') {
      const due = d.data.dueDate;
      return typeof due === 'string' && due < this.clock.today() ? 'expired' : 'sent';
    }
    return 'draft';
  }

  private async lines(conn: InvoicerrConn, docs: InvoicerrDoc[], kind: 'quote' | 'invoice'): Promise<Line[]> {
    const today = this.clock.today();
    const out: Line[] = [];
    const recent = [...docs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 25);
    for (let i = 0; i < recent.length; i += 6)
      out.push(
        ...(await Promise.all(
          recent.slice(i, i + 6).map(async (d): Promise<Line> => {
            const currency = typeof d.data.currency === 'string' ? d.data.currency : 'EUR';
            const url = this.invoicerr.documentUrl(conn, kind, d.id);
            const date = typeof d.data.issueDate === 'string' ? d.data.issueDate : d.createdAt.slice(0, 10);
            const number = d.number ?? 'Brouillon';
            if (kind === 'quote') {
              const t = await this.invoicerr.totals(conn, 'quote', d.id).catch(() => null);
              const ref = d.data.clientReference;
              return {
                number,
                kind,
                title: typeof d.data.title === 'string' ? d.data.title : undefined,
                status: this.statusOfQuote(d),
                total: t ? t.grossMinor / 100 : 0,
                currency,
                date,
                url,
                opportunityUrn: typeof ref === 'string' && ref.startsWith('urn:tunako:') ? ref : null,
              };
            }
            const dueOn = typeof d.data.dueDate === 'string' ? d.data.dueDate : null;
            const issued = d.status === 'sent' || d.status === 'imported';
            const s = issued ? await this.invoicerr.settlement(conn, d.id).catch(() => null) : null;
            const outstanding = s ? s.outstandingMinor / 100 : 0;
            const late =
              dueOn && outstanding > 0 ? Math.round((Date.parse(today) - Date.parse(dueOn)) / 86_400_000) : 0;
            const status = !issued
              ? 'draft'
              : s && outstanding === 0 && s.totalGrossMinor > 0
                ? 'paid'
                : late > 0
                  ? 'overdue'
                  : 'issued';
            return {
              number,
              kind,
              status,
              total: s ? s.totalGrossMinor / 100 : 0,
              currency,
              date,
              dueOn,
              daysLate: late > 0 ? late : null,
              url,
              outstanding,
              paid: s ? s.paidMinor / 100 : 0,
            };
          }),
        )),
      );
    return out;
  }

  /** What the panel shows, read from Invoicerr (or the five minute cache): null when not connected. */
  private async read(accountId: string, refresh: boolean) {
    const conn = await this.invoicerr.conn();
    if (!conn) return { connected: false as const };
    const a = await this.accounts.row(accountId);
    if (!a.invoicerr_customer_ref) return { connected: true as const, error: null, empty: true as const };
    const { rows } = await this.db.query<{ fetched_at: Date; data: any }>(
      'SELECT * FROM billing_cache WHERE account_id = $1',
      [accountId],
    );
    if (!refresh && rows[0] && Date.now() - rows[0].fetched_at.getTime() < FIVE_MINUTES)
      return {
        connected: true as const,
        error: null,
        ...rows[0].data,
        fetchedAt: rows[0].fetched_at.toISOString(),
      };
    try {
      const [quotes, invoices] = await Promise.all([
        this.invoicerr.documents(conn, 'quote', a.invoicerr_customer_ref),
        this.invoicerr.documents(conn, 'invoice', a.invoicerr_customer_ref),
      ]);
      const data = {
        quotes: await this.lines(conn, quotes, 'quote'),
        invoices: await this.lines(conn, invoices, 'invoice'),
      };
      const fetchedAt = new Date();
      await this.db.query(
        `INSERT INTO billing_cache (account_id, fetched_at, data) VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET fetched_at = $2, data = $3`,
        [accountId, fetchedAt, JSON.stringify(data)],
      );
      return { connected: true as const, error: null, ...data, fetchedAt: fetchedAt.toISOString() };
    } catch (err) {
      return {
        connected: false as const,
        error: err instanceof PeerError ? `invoicerr-${err.status}` : 'invoicerr-error',
      };
    }
  }

  /** The oldest overdue invoice past the admin's threshold makes the banner (CRM-057). */
  private unpaidOf(invoices: Line[], afterDays: number, enabled: boolean) {
    const late = invoices.filter((i) => i.status === 'overdue' && (i.daysLate ?? 0) > 0);
    const past = late.filter((i) => (i.daysLate ?? 0) > afterDays);
    if (!enabled || past.length === 0) return null;
    const oldest = past.reduce((a, b) => ((b.daysLate ?? 0) > (a.daysLate ?? 0) ? b : a));
    return {
      days: oldest.daysLate as number,
      amount: money(late.reduce((n, i) => n + (i.outstanding ?? 0), 0)),
      currency: oldest.currency,
      invoiceNumber: oldest.number,
      dueOn: oldest.dueOn ?? undefined,
      url: oldest.url,
    };
  }

  async panel(userId: string, accountId: string, refresh: boolean) {
    await this.access.requireView(userId, 'account', accountId);
    const r: any = await this.read(accountId, refresh);
    if (!r.connected) return { connected: false, error: r.error ?? null, fetchedAt: null };
    const customerUrl =
      (
        await this.db.query<{ u: string | null }>(
          'SELECT invoicerr_customer_url AS u FROM accounts WHERE id = $1',
          [accountId],
        )
      ).rows[0]?.u ?? null;
    if (r.empty)
      return {
        connected: true,
        error: null,
        fetchedAt: null,
        quotes: [],
        invoices: [],
        quotesBlocked: false,
        unpaid: null,
        customerUrl,
      };
    const s = await this.settings.admin();
    const unpaid = this.unpaidOf(
      r.invoices,
      s.invoicerr.unpaidBanner.afterDays,
      s.invoicerr.unpaidBanner.enabled,
    );
    await this.db.query('UPDATE accounts SET unpaid = $2 WHERE id = $1', [
      accountId,
      unpaid ? JSON.stringify(unpaid) : null,
    ]);
    const year = this.clock.today().slice(0, 4);
    const issued = (r.invoices as Line[]).filter(
      (i) => i.status !== 'draft' && (i.date ?? '').startsWith(year),
    );
    return {
      connected: true,
      error: null,
      fetchedAt: r.fetchedAt,
      currency: r.invoices[0]?.currency ?? r.quotes[0]?.currency ?? 'EUR',
      year: Number(year),
      invoiced: money(issued.reduce((n, i) => n + i.total, 0)),
      collected: money(issued.reduce((n, i) => n + (i.paid ?? 0), 0)),
      balanceDue: money((r.invoices as Line[]).reduce((n, i) => n + (i.outstanding ?? 0), 0)),
      unpaid,
      quotesBlocked: !!unpaid && s.invoicerr.blockQuotesWhenUnpaid,
      quotes: r.quotes.map(({ outstanding: _o, paid: _p, ...q }: Line) => q),
      invoices: r.invoices.map(({ outstanding: _o, paid: _p, ...q }: Line) => q),
      customerUrl,
    };
  }

  /** Does the account have invoices in Invoicerr? A deletion is refused when it does (or when that cannot be told). */
  async hasInvoices(a: AccountRow): Promise<boolean> {
    if (!a.invoicerr_customer_ref) return false;
    const conn = await this.invoicerr.conn();
    if (!conn) return false;
    try {
      return (await this.invoicerr.documents(conn, 'invoice', a.invoicerr_customer_ref)).length > 0;
    } catch {
      return true;
    }
  }

  async refreshAllUnpaid(): Promise<void> {
    const { rows } = await this.db.query<{ id: string }>(
      'SELECT id FROM accounts WHERE invoicerr_customer_ref IS NOT NULL',
    );
    for (const r of rows) await this.panelUnpaid(r.id).catch(() => undefined);
  }

  private async panelUnpaid(accountId: string) {
    const r: any = await this.read(accountId, true);
    if (!r.connected || r.empty) return;
    const s = await this.settings.admin();
    const unpaid = this.unpaidOf(
      r.invoices,
      s.invoicerr.unpaidBanner.afterDays,
      s.invoicerr.unpaidBanner.enabled,
    );
    await this.db.query('UPDATE accounts SET unpaid = $2 WHERE id = $1', [
      accountId,
      unpaid ? JSON.stringify(unpaid) : null,
    ]);
  }

  /** The invoices of an account as timeline entries (issued, due), from the same read. */
  async timelineEntries(
    accountId: string,
  ): Promise<Array<{ id: string; at: string; title: string; url?: string }> | null> {
    const r: any = await this.read(accountId, false);
    if (!r.connected) return r.error ? null : [];
    if (r.empty) return [];
    return (r.invoices as Line[])
      .filter((i) => i.status !== 'draft')
      .flatMap((i) => [
        {
          id: `invoice:${i.number}:issued`,
          at: `${i.date}T08:00:00.000Z`,
          title: `Facture ${i.number} émise`,
          url: i.url,
        },
        ...(i.dueOn
          ? [
              {
                id: `invoice:${i.number}:due`,
                at: `${i.dueOn}T08:00:00.000Z`,
                title: `Facture ${i.number} ${i.status === 'paid' ? 'payée' : 'à échéance'}`,
                url: i.url,
              },
            ]
          : []),
      ]);
  }

  // ---- the quote of an opportunity ----

  private async stored(oppId: string): Promise<BillingRow> {
    const { rows } = await this.db.query<BillingRow>(
      'SELECT quote, validation, signature, deposit FROM opportunity_billing WHERE opportunity_id = $1',
      [oppId],
    );
    return rows[0] ?? { quote: null, validation: null, signature: null, deposit: null };
  }

  private async save(oppId: string, part: Partial<BillingRow>): Promise<void> {
    const cur = await this.stored(oppId);
    const next = { ...cur, ...part };
    await this.db.query(
      `INSERT INTO opportunity_billing (opportunity_id, quote, validation, signature, deposit) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (opportunity_id) DO UPDATE SET quote = $2, validation = $3, signature = $4, deposit = $5`,
      [
        oppId,
        ...(['quote', 'validation', 'signature', 'deposit'] as const).map((k) =>
          next[k] ? JSON.stringify(next[k]) : null,
        ),
      ],
    );
  }

  private quoteStatus(b: BillingRow): StoredQuote['status'] | null {
    if (!b.quote) return null;
    const sig = b.signature?.status;
    if (sig === 'signed') return 'signed';
    if (sig === 'refused' || sig === 'cancelled') return 'refused';
    if (sig === 'expired') return 'expired';
    if (sig === 'sent' || sig === 'in_progress') return 'sent';
    if (b.quote.status === 'signed' || b.quote.status === 'sent') return b.quote.status;
    return b.validation?.status === 'approved' ? 'validated' : 'draft';
  }

  async quoteSummary(oppId: string) {
    const b = await this.stored(oppId);
    if (!b.quote) return null;
    return {
      number: b.quote.number,
      version: b.quote.version,
      status: this.quoteStatus(b),
      total: b.quote.total,
      currency: b.quote.currency,
    };
  }

  private async opp(id: string) {
    const { rows } = await this.db.query<any>(
      `SELECT o.*, s.kind AS stage_kind FROM opportunities o JOIN stages s ON s.id = o.stage_id WHERE o.id = $1`,
      [id],
    );
    return rows[0] ?? missing('opportunity not found');
  }

  async quotePanel(userId: string, oppId: string) {
    await this.access.requireView(userId, 'opportunity', oppId);
    const o = await this.opp(oppId);
    const conn = await this.invoicerr.conn();
    const b = await this.stored(oppId);
    if (!conn)
      return {
        connected: false,
        canCreate: false,
        blocked: null,
        quote: null,
        validation: null,
        signature: null,
        depositInvoice: null,
      };
    await this.refreshQuote(conn, oppId, b);
    const quote = (await this.stored(oppId)).quote;
    const blocked = await this.blockOf(userId, o, quote);
    const editable = await this.access.may(userId, 'can_edit', 'opportunity', oppId);
    return {
      connected: true,
      canCreate: editable && !blocked && o.stage_kind === 'open' && !!o.account_id,
      blocked,
      quote: quote ? { ...quote, status: this.quoteStatus({ ...b, quote }) } : null,
      validation: b.validation,
      signature: b.signature ? { requestUrn: b.signature.requestUrn, status: b.signature.status } : null,
      depositInvoice: b.deposit ? { ...b.deposit } : null,
    };
  }

  /** Keeps the stored quote in step with Invoicerr (number, total, status) on every read of the panel. */
  private async refreshQuote(conn: InvoicerrConn, oppId: string, b: BillingRow): Promise<void> {
    if (!b.quote) return;
    try {
      const d = await this.invoicerr.document(conn, 'quote', b.quote.ref);
      const t = await this.invoicerr.totals(conn, 'quote', b.quote.ref);
      const status = this.statusOfQuote(d);
      await this.save(oppId, {
        quote: {
          ...b.quote,
          number: d.number ?? b.quote.number,
          total: t.grossMinor / 100,
          totalExclTax: t.netMinor / 100,
          status: status === 'draft' ? b.quote.status : (status as StoredQuote['status']),
        },
      });
    } catch (err) {
      this.log.warn(`quote not refreshed: ${(err as Error).message}`);
    }
  }

  private async blockOf(userId: string, o: any, quote: StoredQuote | null) {
    if (
      quote &&
      !['refused', 'expired'].includes(
        this.quoteStatus({
          quote,
          validation: null,
          signature: (await this.stored(o.id)).signature,
          deposit: null,
        }) ?? '',
      )
    ) {
      return {
        reason: 'in-progress' as const,
        message: 'Un devis est déjà en cours pour cette opportunité.',
      };
    }
    if (o.account_id) {
      const a = await this.accounts.row(o.account_id);
      const s = await this.settings.admin();
      if (a.unpaid && s.invoicerr.blockQuotesWhenUnpaid)
        return { reason: 'unpaid' as const, message: 'Compte avec des factures impayées : devis bloqués.' };
    }
    return null;
  }

  async createQuote(userId: string, auth: string, oppId: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', oppId);
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    const o = await this.opp(oppId);
    if (!o.account_id) unprocessable('no-account', 'the opportunity has no account');
    const stored = await this.stored(oppId);
    if (stored.quote && !['refused', 'expired'].includes(this.quoteStatus(stored) ?? ''))
      fail(409, 'in-progress', 'a quote is already in progress for this opportunity');
    const override = b.overrideBlock === true;
    const a = await this.accounts.row(o.account_id);
    await this.panelUnpaid(a.id);
    const fresh = await this.accounts.row(a.id);
    const s = await this.settings.admin();
    if (fresh.unpaid && s.invoicerr.blockQuotesWhenUnpaid) {
      if (!override) fail(409, 'quotes-blocked', 'the account has unpaid invoices');
      if (!atLeast(await this.access.roleOf(userId), 'manager'))
        forbidden('only a manager overrides the block');
      await this.audit.log('quote.override', userId, this.urns.opportunity(oppId), { unpaid: fresh.unpaid });
    }
    const customerRef = fresh.invoicerr_customer_ref ?? (await this.createCustomerOrFail(conn, fresh));
    const oppUrn = this.urns.opportunity(oppId);
    const net =
      o.tax_rate === null ? Number(o.amount) : money(Number(o.amount) / (1 + Number(o.tax_rate) / 100));
    let doc: InvoicerrDoc & { displayNumber?: string | null };
    try {
      const r = await this.invoicerr.action(conn, 'quote', 'save-draft', {
        data: {
          client: customerRef,
          issueDate: this.clock.today(),
          currency: o.currency,
          clientReference: oppUrn,
          lines: [
            {
              description: o.name,
              quantity: 1,
              unitPrice: net,
              ...(o.tax_rate === null ? {} : { vatRate: Number(o.tax_rate) }),
            },
          ],
        },
      });
      doc = r.document as typeof doc;
      if (!doc) throw new PeerError('invoicerr', 502, 'Invoicerr answered no document');
    } catch (err) {
      throw this.upstream(err);
    }
    const t = await this.invoicerr.totals(conn, 'quote', doc.id).catch(() => null);
    const quote: StoredQuote = {
      ref: doc.id,
      number: doc.displayNumber ?? doc.number ?? 'Brouillon',
      version: 1,
      status: 'draft',
      total: t ? t.grossMinor / 100 : Number(o.amount),
      totalExclTax: t ? t.netMinor / 100 : net,
      currency: o.currency,
      url: this.invoicerr.documentUrl(conn, 'quote', doc.id),
      title: o.name,
      validUntil: null,
      frozenFileUrn: null,
    };
    await this.save(oppId, { quote, validation: null, signature: null });
    await this.activities.add(this.db, {
      kind: 'quote',
      title: 'Devis créé dans Invoicerr',
      authorId: userId,
      opportunityId: oppId,
      accountId: o.account_id,
    });
    return { ...quote };
  }

  private async createCustomerOrFail(conn: InvoicerrConn, a: AccountRow): Promise<string> {
    try {
      return (await this.makeCustomer(conn, a)).customerRef;
    } catch (err) {
      throw this.upstream(err);
    }
  }

  /** An Invoicerr or Sign failure is a 502 with the other side's status in the body, never its text. */
  private upstream(err: unknown): Error {
    return err as Error;
  }

  // ---- internal validation ----

  async requestValidation(userId: string, oppId: string, b: Body) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', oppId);
    const cur = await this.stored(oppId);
    if (!cur.quote) fail(409, 'no-quote', 'the opportunity has no quote');
    if (cur.validation?.status === 'requested') fail(409, 'pending', 'a validation is already pending');
    const o = await this.opp(oppId);
    let approverId = typeof b.approverId === 'string' ? b.approverId : null;
    if (!approverId) approverId = await this.defaultApprover(userId, o.team_id);
    if (!approverId) bad('approverId is required: no manager of the team could be found');
    const role = await this.access.roleOf(approverId as string);
    const may = await this.access.may(approverId as string, 'can_edit', 'opportunity', oppId);
    if (!atLeast(role, 'manager') || !may)
      unprocessable('not-a-manager', 'the approver is not a manager of the team');
    const note = typeof b.note === 'string' ? b.note.slice(0, 1000) : null;
    const validation: StoredValidation = {
      status: 'requested',
      requestedBy: userId,
      requestedAt: new Date().toISOString(),
      note,
      approverId: approverId as string,
      decidedBy: null,
      decidedAt: null,
      comment: null,
    };
    await this.save(oppId, { validation });
    await this.activities.add(this.db, {
      kind: 'quote',
      title: 'Validation du devis demandée',
      text: note,
      authorId: userId,
      opportunityId: oppId,
      accountId: o.account_id,
    });
    return validation;
  }

  private async defaultApprover(userId: string, teamId: string): Promise<string | null> {
    const auth = this.peers.serviceAuth;
    if (!auth || !this.peers.on('id')) return null;
    try {
      for (const m of await this.id.members(auth, teamId))
        if (m.userId !== userId && atLeast(await this.access.roleOf(m.userId), 'manager')) return m.userId;
    } catch {
      return null;
    }
    return null;
  }

  async decide(userId: string, oppId: string, b: Body) {
    await this.access.requireView(userId, 'opportunity', oppId);
    const cur = await this.stored(oppId);
    if (cur.validation?.status !== 'requested') fail(409, 'none-pending', 'no validation is pending');
    const v = cur.validation as StoredValidation;
    if (v.approverId !== userId && (await this.access.roleOf(userId)) !== 'admin')
      forbidden('not the requested approver');
    if (b.decision !== 'approved' && b.decision !== 'refused') bad('decision must be approved or refused');
    const comment = typeof b.comment === 'string' ? b.comment.slice(0, 1000) : null;
    if (b.decision === 'refused' && !comment) bad('a refusal needs a comment');
    const next: StoredValidation = {
      ...v,
      status: b.decision,
      decidedBy: userId,
      decidedAt: new Date().toISOString(),
      comment,
    };
    await this.save(oppId, { validation: next });
    const o = await this.opp(oppId);
    await this.activities.add(this.db, {
      kind: 'quote',
      title: b.decision === 'approved' ? 'Devis validé' : 'Devis refusé en interne',
      text: comment,
      authorId: userId,
      opportunityId: oppId,
      accountId: o.account_id,
    });
    return next;
  }

  // ---- signature ----

  async sendForSignature(userId: string, auth: string, oppId: string) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', oppId);
    if (!this.sign.enabled()) unprocessable('sign-off', 'Sign is not enabled');
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    const cur = await this.stored(oppId);
    if (!cur.quote) fail(409, 'no-quote', 'the opportunity has no quote');
    if (cur.validation && cur.validation.status !== 'approved')
      fail(409, 'validation', 'the quote validation is pending or refused');
    if (cur.signature && ['draft', 'sent', 'in_progress'].includes(cur.signature.status))
      fail(409, 'in-progress', 'a signature request is in progress');
    const o = await this.opp(oppId);
    if (!o.drive_folder_id) unprocessable('no-folder', 'the opportunity has no Drive folder');
    let pdf: Buffer;
    try {
      pdf = await this.invoicerr.pdf(conn, 'quote', cur.quote.ref);
    } catch (err) {
      throw this.upstream(err);
    }
    const version = (cur.quote.version ?? 1) + (cur.quote.frozenFileUrn ? 1 : 0);
    const file = await this.drive.upload(
      auth,
      o.drive_folder_id,
      `Devis ${cur.quote.number} v${version}.pdf`,
      'application/pdf',
      pdf,
    );
    const { rows: links } = await this.db.query<any>(
      `SELECT c.*, oc.role FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id
       WHERE oc.opportunity_id = $1 ORDER BY (oc.role = 'decision_maker') DESC, oc.position`,
      [oppId],
    );
    const draft = await this.sign.createRequest(auth, {
      fileUrn: file.urn,
      title: `Devis ${cur.quote.number}`,
      originUrn: this.urns.opportunity(oppId),
      originLabel: o.name,
      amount: { amount: cur.quote.total, currency: cur.quote.currency },
      signers: links.map((c, i) => ({
        name: [c.first_name, c.last_name].filter(Boolean).join(' '),
        email: c.emails?.[0]?.address,
        role: 'signer' as const,
        step: i + 1,
        sourceUrn: this.urns.contact(c.id),
      })),
      idempotencyKey: `crm-quote-${oppId}-${version}`,
    });
    await this.save(oppId, {
      quote: { ...cur.quote, frozenFileUrn: file.urn, version },
      signature: { requestUrn: draft.urn, requestId: draft.id, status: 'draft' },
    });
    await this.db.query('UPDATE opportunities SET sign_request_urn = $2 WHERE id = $1', [oppId, draft.urn]);
    await this.activities.add(this.db, {
      kind: 'signature',
      title: 'Demande de signature préparée dans Sign',
      authorId: userId,
      subjectUrn: draft.urn,
      opportunityId: oppId,
      accountId: o.account_id,
    });
    return {
      requestUrn: draft.urn,
      requestId: draft.id,
      pdfFileUrn: file.urn,
      signUrl: `${this.cfg.appUrls.sign.replace(/\/$/, '')}/requests/${draft.id}`,
    };
  }

  /** What Sign told us about the request (an event): the status, and the timeline entry. */
  async signatureChanged(
    oppId: string,
    status: StoredSignature['status'],
    title: string,
    subjectUrn: string,
    text?: string | null,
  ): Promise<void> {
    const cur = await this.stored(oppId);
    const o = await this.opp(oppId);
    if (cur.signature) await this.save(oppId, { signature: { ...cur.signature, status } });
    await this.activities.add(this.db, {
      kind: 'signature',
      title,
      text,
      subjectUrn,
      opportunityId: oppId,
      accountId: o.account_id,
    });
  }

  // ---- deposit invoice ----

  /** Creates the deposit invoice, or returns the one that exists. Throws a 4xx/502 the controller shows. */
  async deposit(userId: string, oppId: string) {
    await this.access.requireRole(userId, 'sales');
    await this.access.requireEdit(userId, 'opportunity', oppId);
    const o = await this.opp(oppId);
    if (o.status !== 'won') fail(409, 'not-won', 'the opportunity is not won');
    const cur = await this.stored(oppId);
    if (cur.deposit) return cur.deposit;
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    if (!cur.quote) unprocessable('no-quote', 'the opportunity has no quote');
    const percent = (await this.settings.admin()).invoicerr.depositSharePercent;
    try {
      const r = await this.invoicerr.action(conn, 'quote', 'request-deposit', {
        documentId: (cur.quote as StoredQuote).ref,
        data: {},
        params: { percent },
      });
      const d = r.document as (InvoicerrDoc & { displayNumber?: string | null }) | undefined;
      if (!d) throw new PeerError('invoicerr', 502, 'Invoicerr answered no invoice');
      const t = await this.invoicerr.totals(conn, 'invoice', d.id).catch(() => null);
      const deposit: StoredDeposit = {
        ref: d.id,
        number: d.displayNumber ?? d.number ?? null,
        url: this.invoicerr.documentUrl(conn, 'invoice', d.id),
        total: t ? t.grossMinor / 100 : undefined,
        currency: (cur.quote as StoredQuote).currency,
      };
      await this.save(oppId, { deposit });
      await this.activities.add(this.db, {
        kind: 'invoice',
        title: "Facture d'acompte créée dans Invoicerr",
        authorId: userId,
        opportunityId: oppId,
        accountId: o.account_id,
      });
      return deposit;
    } catch (err) {
      throw this.upstream(err);
    }
  }

  /** The stage change's deposit: a failure is a warning, never an undone win. */
  async createDeposit(
    userId: string,
    _auth: string,
    oppId: string,
    _o: { silent: true },
  ): Promise<'ok' | 'skipped' | 'failed'> {
    if (!(await this.invoicerr.conn())) return 'skipped';
    if (!(await this.stored(oppId)).quote) return 'skipped';
    try {
      await this.deposit(userId, oppId);
      return 'ok';
    } catch (err) {
      this.log.warn(`deposit not created: ${(err as Error).message}`);
      return 'failed';
    }
  }

  // ---- reconciliation of customers (CRM-058) ----

  async customerMatches(userId: string) {
    await this.access.requireRole(userId, 'manager');
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    let customers: Awaited<ReturnType<InvoicerrClient['customers']>>;
    try {
      customers = await this.invoicerr.customers(conn);
    } catch (err) {
      throw this.upstream(err);
    }
    const { rows: linked } = await this.db.query<{ invoicerr_customer_ref: string }>(
      'SELECT invoicerr_customer_ref FROM accounts WHERE invoicerr_customer_ref IS NOT NULL',
    );
    const taken = new Set(linked.map((l) => l.invoicerr_customer_ref));
    const { rows: accounts } = await this.db.query<{ id: string; name: string; siren: string | null }>(
      'SELECT id, name, siren FROM accounts WHERE invoicerr_customer_ref IS NULL',
    );
    return customers
      .filter((c) => !taken.has(c.id))
      .map((c) => {
        const siren = c.identifiers?.find((i) => i.scheme === 'LEGAL_ID')?.value ?? null;
        const candidates = accounts.flatMap(
          (
            a,
          ): Array<{
            accountId: string;
            accountUrn: string;
            name: string;
            reason: 'same-siren' | 'similar-name';
          }> => {
            if (siren && a.siren === siren)
              return [
                {
                  accountId: a.id,
                  accountUrn: this.urns.account(a.id),
                  name: a.name,
                  reason: 'same-siren' as const,
                },
              ];
            if (withinOneEdit(normalizeName(c.name), normalizeName(a.name)))
              return [
                {
                  accountId: a.id,
                  accountUrn: this.urns.account(a.id),
                  name: a.name,
                  reason: 'similar-name' as const,
                },
              ];
            return [];
          },
        );
        return {
          customerRef: c.id,
          name: c.name,
          siren,
          url: this.invoicerr.customerUrl(conn, c.id),
          candidates,
        };
      });
  }

  async linkCustomer(userId: string, customerRef: string, b: Body) {
    await this.access.requireRole(userId, 'manager');
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    const hasAccount = typeof b.accountId === 'string';
    if (hasAccount === (b.createAccount === true)) bad('give either accountId or createAccount');
    const { rows: taken } = await this.db.query('SELECT 1 FROM accounts WHERE invoicerr_customer_ref = $1', [
      customerRef,
    ]);
    if (taken.length > 0) fail(409, 'already-linked', 'the customer is already linked');
    const url = this.invoicerr.customerUrl(conn, customerRef);
    if (hasAccount) {
      await this.access.requireEdit(userId, 'account', b.accountId as string);
      const a = await this.accounts.row(b.accountId as string);
      if (a.invoicerr_customer_ref) fail(409, 'already-linked', 'the account is already linked');
      await this.db.query(
        'UPDATE accounts SET invoicerr_customer_ref = $2, invoicerr_customer_url = $3 WHERE id = $1',
        [a.id, customerRef, url],
      );
      return a.id;
    }
    const customers = await this.invoicerr.customers(conn).catch((e) => {
      throw this.upstream(e);
    });
    const c = customers.find((x) => x.id === customerRef) ?? missing('unknown Invoicerr customer');
    const after = new After();
    const row = await this.db.tx(async (tx) => {
      const made = await this.accounts.insert(
        tx,
        userId,
        {
          name: c.name,
          siren: c.identifiers?.find((i) => i.scheme === 'LEGAL_ID')?.value ?? null,
          origin: 'invoicerr',
        },
        after,
      );
      await tx.query(
        'UPDATE accounts SET invoicerr_customer_ref = $2, invoicerr_customer_url = $3 WHERE id = $1',
        [made.id, customerRef, url],
      );
      return made;
    });
    await after.run();
    return row.id;
  }

  /** The admin's "test" of the connector. */
  async testConnector(): Promise<{ ok: boolean; status?: number; message?: string }> {
    const conn =
      (await this.invoicerr.conn()) ?? unprocessable('no-connector', 'the Invoicerr connector is not set');
    try {
      await this.invoicerr.test(conn);
      return { ok: true, status: 200 };
    } catch (err) {
      return {
        ok: false,
        status: err instanceof PeerError ? err.status : 503,
        message: err instanceof Error ? err.message : 'failed',
      };
    }
  }
}
