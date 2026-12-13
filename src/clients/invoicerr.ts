import { Injectable, Logger } from '@nestjs/common';
import { decryptSecret, Settings } from '../settings';
import { PeerError } from './http';

/** A connection ready to call: where Invoicerr is and the key to send. */
export interface InvoicerrConn {
  baseUrl: string;
  key: string;
}

export interface InvoicerrDoc {
  id: string;
  status: string;
  number: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerInput {
  name: string;
  country: string;
  address?: string | null;
  postalCode?: string | null;
  city?: string | null;
  email?: string | null;
  siren?: string | null;
  vatNumber?: string | null;
}

/**
 * Invoicerr's REST API (`/api/...`, key in `x-api-key`), as the real routes are: `POST /clients`, `GET /clients`,
 * `GET /documents?typeId=&clientId=`, `POST /documents/types/<type>/actions/<action>` and `GET /documents/<id>/pdf`.
 * Nothing here knows a price: the CRM asks Invoicerr for a draft and a deposit and keeps their references.
 */
@Injectable()
export class InvoicerrClient {
  private readonly log = new Logger('InvoicerrClient');

  constructor(private readonly settings: Settings) {}

  /** The connection, or null when there is no enabled connector with a key the app can read. */
  async conn(): Promise<InvoicerrConn | null> {
    const c = await this.settings.connector('invoicerr');
    if (!c?.enabled || !c.baseUrl) return null;
    const key = c.apiKeyEnc ? decryptSecret(c.apiKeyEnc) : null;
    return key ? { baseUrl: c.baseUrl.replace(/\/$/, ''), key } : null;
  }

  private async req<T>(
    conn: InvoicerrConn,
    method: string,
    path: string,
    body?: unknown,
    raw = false,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${conn.baseUrl}/api${path}`, {
        method,
        headers: {
          'x-api-key': conn.key,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.log.warn(`Invoicerr is not reachable: ${(err as Error).message}`);
      throw new PeerError('invoicerr', 503, 'Invoicerr is not reachable');
    }
    if (!res.ok)
      throw new PeerError('invoicerr', res.status, `Invoicerr answered ${res.status} on ${method} ${path}`);
    if (raw) return Buffer.from(await res.arrayBuffer()) as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /** A cheap authenticated read: the key is accepted and Invoicerr answers. */
  async test(conn: InvoicerrConn): Promise<void> {
    await this.req(conn, 'GET', '/clients?page=1');
  }

  createCustomer(conn: InvoicerrConn, c: CustomerInput): Promise<{ id: string; name: string }> {
    return this.req(conn, 'POST', '/clients', {
      name: c.name,
      country: c.country,
      countryCode: c.country,
      currency: 'EUR',
      isActive: true,
      type: 'COMPANY',
      address: c.address ?? null,
      postalCode: c.postalCode ?? null,
      city: c.city ?? null,
      contactEmail: c.email ?? undefined,
      identifiers: [
        ...(c.siren ? [{ scheme: 'LEGAL_ID', value: c.siren }] : []),
        ...(c.vatNumber ? [{ scheme: 'VAT', value: c.vatNumber }] : []),
      ],
    });
  }

  /** Every customer, page by page (Invoicerr pages by ten). */
  async customers(
    conn: InvoicerrConn,
  ): Promise<Array<{ id: string; name: string; identifiers?: Array<{ scheme: string; value: string }> }>> {
    const out: Array<{ id: string; name: string; identifiers?: Array<{ scheme: string; value: string }> }> =
      [];
    for (let page = 1; page <= 100; page++) {
      const r = await this.req<{ pageCount: number; clients: typeof out }>(
        conn,
        'GET',
        `/clients?page=${page}`,
      );
      out.push(...r.clients);
      if (page >= r.pageCount) break;
    }
    return out;
  }

  async documents(
    conn: InvoicerrConn,
    typeId: 'quote' | 'invoice',
    clientRef: string,
  ): Promise<InvoicerrDoc[]> {
    const r = await this.req<{ items: Array<InvoicerrDoc & { displayNumber?: string | null }> }>(
      conn,
      'GET',
      `/documents?typeId=${typeId}&clientId=${encodeURIComponent(clientRef)}&pageSize=100`,
    );
    return r.items.map((d) => ({ ...d, number: d.displayNumber ?? d.number ?? null }));
  }

  async document(conn: InvoicerrConn, typeId: string, id: string): Promise<InvoicerrDoc> {
    const r = await this.req<InvoicerrDoc & { displayNumber?: string | null }>(
      conn,
      'GET',
      `/documents/${encodeURIComponent(id)}?typeId=${typeId}`,
    );
    return { ...r, number: r.displayNumber ?? r.number ?? null };
  }

  totals(
    conn: InvoicerrConn,
    typeId: string,
    id: string,
  ): Promise<{ currency: string | null; netMinor: number; grossMinor: number }> {
    return this.req(conn, 'GET', `/documents/${encodeURIComponent(id)}/totals?typeId=${typeId}`);
  }

  settlement(
    conn: InvoicerrConn,
    id: string,
  ): Promise<{ totalGrossMinor: number; paidMinor: number; outstandingMinor: number }> {
    return this.req(conn, 'GET', `/documents/${encodeURIComponent(id)}/settlement?typeId=invoice`);
  }

  async action(
    conn: InvoicerrConn,
    typeId: string,
    actionId: string,
    body: { documentId?: string; data: Record<string, unknown>; params?: Record<string, unknown> },
  ): Promise<{ document?: InvoicerrDoc & { displayNumber?: string | null }; message?: string }> {
    return this.req(conn, 'POST', `/documents/types/${typeId}/actions/${actionId}`, body);
  }

  pdf(conn: InvoicerrConn, typeId: string, id: string): Promise<Buffer> {
    return this.req(
      conn,
      'GET',
      `/documents/${encodeURIComponent(id)}/pdf?typeId=${typeId}`,
      undefined,
      true,
    );
  }

  /** Where a document opens in Invoicerr's own web app. */
  documentUrl = (conn: InvoicerrConn, typeId: string, id: string) => `${conn.baseUrl}/${typeId}s/${id}`;
  customerUrl = (conn: InvoicerrConn, id: string) => `${conn.baseUrl}/clients/${id}`;
}
