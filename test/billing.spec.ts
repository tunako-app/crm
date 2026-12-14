import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Fake, salesTeam, sirenOf, startCrm, type TestCrm } from './helpers';

const KEY = 'inv-key-123';

/** A small Invoicerr: clients, quotes and invoices with the routes of its REST API, key in `x-api-key`. */
function invoicerr(f: Fake) {
  const state = { clients: [] as any[], docs: [] as any[], seq: 0, refuseDeposit: false };
  const doc = (typeId: string, data: any, status = 'draft', number: string | null = null) => {
    const d = {
      id: `d${++state.seq}`,
      typeId,
      status,
      data,
      displayNumber: number,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    state.docs.push(d);
    return d;
  };
  f.handler = ({ method, path, query, body, headers }) => {
    if (headers['x-api-key'] !== KEY) return { status: 401 };
    let m: RegExpExecArray | null;
    if (path === '/api/clients' && method === 'GET')
      return { status: 200, body: { pageCount: 1, clients: state.clients } };
    if (path === '/api/clients' && method === 'POST') {
      const c = {
        id: `c${state.clients.length + 1}`,
        name: body.name,
        identifiers: body.identifiers,
        country: body.country,
      };
      state.clients.push(c);
      return { status: 201, body: c };
    }
    if (path === '/api/documents' && method === 'GET')
      return {
        status: 200,
        body: {
          items: state.docs.filter(
            (d) => d.typeId === query.get('typeId') && d.data.client === query.get('clientId'),
          ),
          total: 0,
        },
      };
    if ((m = /^\/api\/documents\/([^/]+)\/totals$/.exec(path))) {
      const d = state.docs.find((x) => x.id === m?.[1]);
      const net = (d?.data.lines ?? []).reduce((n: number, l: any) => n + l.quantity * l.unitPrice * 100, 0);
      return {
        status: 200,
        body: { currency: 'EUR', netMinor: net, vatMinor: net * 0.2, grossMinor: Math.round(net * 1.2) },
      };
    }
    if ((m = /^\/api\/documents\/([^/]+)\/settlement$/.exec(path))) {
      const d = state.docs.find((x) => x.id === m?.[1]);
      return {
        status: 200,
        body: {
          totalGrossMinor: d.data.totalMinor,
          paidMinor: d.data.paidMinor ?? 0,
          outstandingMinor: d.data.totalMinor - (d.data.paidMinor ?? 0),
        },
      };
    }
    if ((m = /^\/api\/documents\/([^/]+)\/pdf$/.exec(path)))
      return { status: 200, raw: Buffer.from('%PDF-1.4 fake'), type: 'application/pdf' };
    if ((m = /^\/api\/documents\/([^/]+)$/.exec(path))) {
      const d = state.docs.find((x) => x.id === m?.[1]);
      return d ? { status: 200, body: d } : { status: 404 };
    }
    if (path === '/api/documents/types/quote/actions/save-draft') {
      const d = doc('quote', body.data);
      return { status: 200, body: { document: d } };
    }
    if (path === '/api/documents/types/quote/actions/request-deposit') {
      if (state.refuseDeposit) return { status: 409 };
      const q = state.docs.find((x) => x.id === body.documentId);
      const d = doc('invoice', { client: q.data.client, currency: 'EUR', totalMinor: 100 }, 'draft');
      return { status: 200, body: { document: d, message: `${body.params.percent}%` } };
    }
    return undefined;
  };
  return state;
}

describe('Invoicerr connector, quotes, signature and deposit', () => {
  let t: TestCrm;
  let inv: ReturnType<typeof invoicerr>;
  let account: any;
  let opp: any;
  const plus = (n: number) =>
    new Date(Date.parse(t.clock.today()) + n * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
    inv = invoicerr(t.fakes.invoicerr);
    account = (
      await t.post('alice', '/api/accounts', {
        name: 'Verdier Menuiseries',
        siren: sirenOf(7),
        vatNumber: 'FR12345678901',
        billingAddress: { line1: '4 rue du Bois', postalCode: '69100', city: 'Villeurbanne', country: 'FR' },
        billingEmail: 'compta@verdier.example',
      })
    ).body;
  });
  afterAll(() => t.stop());

  it('sets the connector write-only, encrypted, https only, no Vault yet', async () => {
    expect((await t.get('root', '/api/admin/connectors/invoicerr')).body).toMatchObject({
      enabled: false,
      apiKeySet: false,
    });
    expect((await t.get('alice', '/api/admin/connectors/invoicerr')).status).toBe(403);
    expect(
      (
        await t.put('root', '/api/admin/connectors/invoicerr', {
          enabled: true,
          baseUrl: 'http://invoicerr.example',
        })
      ).status,
    ).toBe(400);
    const vault = await t.put('root', '/api/admin/connectors/invoicerr', {
      enabled: true,
      baseUrl: t.fakes.invoicerr.url,
      secretRef: 'urn:tunako:acme:vault:secret:k1',
    });
    expect(vault.status).toBe(422);
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).status).toBe(422);
    const ok = await t.put('root', '/api/admin/connectors/invoicerr', {
      enabled: true,
      baseUrl: t.fakes.invoicerr.url,
      apiKey: 'wrong',
    });
    expect(ok.body).toEqual({
      enabled: true,
      baseUrl: t.fakes.invoicerr.url,
      secretRef: null,
      apiKeySet: true,
    });
    expect(JSON.stringify(ok.body)).not.toContain('wrong');
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).body).toMatchObject({
      ok: false,
      status: 401,
    });
    await t.put('root', '/api/admin/connectors/invoicerr', {
      enabled: true,
      baseUrl: t.fakes.invoicerr.url,
      apiKey: KEY,
    });
    expect((await t.post('root', '/api/admin/connectors/invoicerr/test')).body).toEqual({
      ok: true,
      status: 200,
    });
    const { rows } = await t.db.query<{ value: any }>(
      "SELECT value FROM settings WHERE key = 'connector:invoicerr'",
    );
    expect(JSON.stringify(rows[0].value)).not.toContain(KEY);
    const audit = await t.get('root', '/api/admin/audit?type=connector.changed');
    expect(JSON.stringify(audit.body)).not.toContain(KEY);
  });

  it('without a connector the billing panel says so and the rest still works', async () => {
    const other = await startCrm();
    try {
      await salesTeam(other);
      const a = (await other.post('alice', '/api/accounts', { name: 'Sans Invoicerr' })).body;
      expect((await other.get('alice', `/api/accounts/${a.id}/billing`)).body).toMatchObject({
        connected: false,
      });
      expect((await other.post('alice', `/api/accounts/${a.id}/invoicerr-customer`)).body.code).toBe(
        'no-connector',
      );
      expect((await other.get('alice', `/api/accounts/${a.id}/billing`)).status).toBe(200);
      expect((await other.get('alice', '/api/config')).body.connectors.invoicerr).toBe(false);
    } finally {
      await other.stop();
    }
  });

  it('creates the customer in Invoicerr, keeps its reference, and is idempotent', async () => {
    const noAddr = (await t.post('alice', '/api/accounts', { name: 'Sans adresse' })).body;
    expect((await t.post('alice', `/api/accounts/${noAddr.id}/invoicerr-customer`)).body.code).toBe(
      'no-billing-address',
    );
    const r = await t.post('alice', `/api/accounts/${account.id}/invoicerr-customer`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ customerRef: 'c1', created: true });
    expect(inv.clients[0]).toMatchObject({
      name: 'Verdier Menuiseries',
      country: 'FR',
      identifiers: [
        { scheme: 'LEGAL_ID', value: sirenOf(7) },
        { scheme: 'VAT', value: 'FR12345678901' },
      ],
    });
    const again = await t.post('alice', `/api/accounts/${account.id}/invoicerr-customer`);
    expect(again.body).toMatchObject({ customerRef: 'c1', created: false });
    expect(inv.clients).toHaveLength(1);
    expect((await t.get('alice', `/api/accounts/${account.id}`)).body.invoicerrCustomerRef).toBe('c1');
    t.fakes.invoicerr.offline = true;
    const down = await t.post('alice', `/api/accounts/${noAddr.id}/invoicerr-customer`, {
      customerRef: 'zz',
    });
    expect(down.status).toBe(200);
    t.fakes.invoicerr.offline = false;
  });

  it('reads the billing panel, caches it five minutes, and raises the unpaid banner past the threshold', async () => {
    inv.docs.push({
      id: 'q0',
      typeId: 'quote',
      status: 'sent',
      data: {
        client: 'c1',
        issueDate: plus(-10),
        currency: 'EUR',
        lines: [{ quantity: 1, unitPrice: 1000 }],
      },
      displayNumber: 'D-2026-0001',
      createdAt: plus(-10),
      updatedAt: plus(-10),
    });
    inv.docs.push({
      id: 'i1',
      typeId: 'invoice',
      status: 'sent',
      data: {
        client: 'c1',
        issueDate: plus(-70),
        dueDate: plus(-45),
        currency: 'EUR',
        totalMinor: 240000,
        paidMinor: 0,
      },
      displayNumber: 'F-2026-0007',
      createdAt: plus(-70),
      updatedAt: plus(-70),
    });
    inv.docs.push({
      id: 'i2',
      typeId: 'invoice',
      status: 'sent',
      data: {
        client: 'c1',
        issueDate: plus(-20),
        dueDate: plus(-5),
        currency: 'EUR',
        totalMinor: 100000,
        paidMinor: 100000,
      },
      displayNumber: 'F-2026-0009',
      createdAt: plus(-20),
      updatedAt: plus(-20),
    });
    const p = await t.get('alice', `/api/accounts/${account.id}/billing`);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      connected: true,
      balanceDue: 2400,
      collected: 1000,
      invoiced: 3400,
      quotesBlocked: true,
    });
    expect(p.body.unpaid).toMatchObject({ days: 45, amount: 2400, invoiceNumber: 'F-2026-0007' });
    expect(p.body.invoices.map((i: any) => [i.number, i.status])).toEqual(
      expect.arrayContaining([
        ['F-2026-0007', 'overdue'],
        ['F-2026-0009', 'paid'],
      ]),
    );
    expect(p.body.quotes[0]).toMatchObject({ number: 'D-2026-0001', status: 'sent', total: 1200 });
    const before = t.fakes.invoicerr.calls.length;
    await t.get('alice', `/api/accounts/${account.id}/billing`);
    expect(t.fakes.invoicerr.calls.length).toBe(before);
    await t.get('alice', `/api/accounts/${account.id}/billing?refresh=true`);
    expect(t.fakes.invoicerr.calls.length).toBeGreaterThan(before);
    const acc = await t.get('alice', `/api/accounts/${account.id}`);
    expect(acc.body.unpaid).toMatchObject({ days: 45 });
    expect((await t.get('alice', '/api/accounts?segment=unpaid')).body.items.map((x: any) => x.id)).toContain(
      account.id,
    );
    expect((await t.get('dan', `/api/accounts/${account.id}/billing`)).status).toBe(403);
    const tl = await t.get(
      'alice',
      `/api/timeline?recordUrn=${encodeURIComponent(account.urn)}&kinds=invoice`,
    );
    expect(tl.body.items.map((i: any) => i.title)).toContain('Facture F-2026-0007 émise');
    const contact = (await t.post('alice', '/api/contacts', { lastName: 'Verdier', accountId: account.id }))
      .body;
    expect(contact.accountUnpaid).toMatchObject({ days: 45 });
  });

  it('blocks a quote while unpaid, lets a manager override with a journal entry, then creates a draft', async () => {
    opp = (
      await t.post('alice', '/api/opportunities', {
        name: 'Cuisine atelier',
        accountId: account.id,
        amount: 12000,
        taxRatePercent: 20,
        expectedCloseOn: plus(30),
        followUp: { dueOn: plus(2), action: 'call' },
      })
    ).body;
    const panel = await t.get('alice', `/api/opportunities/${opp.id}/quote`);
    expect(panel.body).toMatchObject({
      connected: true,
      canCreate: false,
      blocked: { reason: 'unpaid' },
      quote: null,
    });
    const blocked = await t.post('alice', `/api/opportunities/${opp.id}/quote`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('quotes-blocked');
    expect(
      (await t.post('alice', `/api/opportunities/${opp.id}/quote`, { overrideBlock: true })).status,
    ).toBe(403);
    const q = await t.post('carla', `/api/opportunities/${opp.id}/quote`, { overrideBlock: true });
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({
      number: 'Brouillon',
      version: 1,
      status: 'draft',
      currency: 'EUR',
      total: 12000,
      totalExclTax: 10000,
    });
    expect(q.body.url).toContain(`/quotes/${q.body.ref}`);
    const sent = inv.docs.find((d) => d.id === q.body.ref);
    expect(sent.data).toMatchObject({
      client: 'c1',
      currency: 'EUR',
      clientReference: opp.urn,
      lines: [{ description: 'Cuisine atelier', quantity: 1, unitPrice: 10000, vatRate: 20 }],
    });
    const audit = await t.get('root', '/api/admin/audit?type=quote.override');
    expect(audit.body.items[0].subject).toBe(opp.urn);
    expect(
      (await t.post('carla', `/api/opportunities/${opp.id}/quote`, { overrideBlock: true })).status,
    ).toBe(409);
    expect((await t.get('alice', `/api/opportunities/${opp.id}`)).body.quote).toMatchObject({
      number: 'Brouillon',
      status: 'draft',
    });
  });

  it('asks the direction to validate, then decides', async () => {
    expect(
      (await t.post('alice', `/api/opportunities/${opp.id}/quote/validation`, { approverId: 'bob' })).status,
    ).toBe(422);
    const v = await t.post('alice', `/api/opportunities/${opp.id}/quote/validation`, {
      approverId: 'carla',
      note: 'remise de 4 % à valider',
    });
    expect(v.body).toMatchObject({
      status: 'requested',
      approverId: 'carla',
      requestedBy: 'alice',
      note: 'remise de 4 % à valider',
    });
    expect(
      (await t.post('alice', `/api/opportunities/${opp.id}/quote/validation`, { approverId: 'carla' }))
        .status,
    ).toBe(409);
    const todo = await t.get('carla', '/api/todo');
    expect(todo.body.items[0]).toMatchObject({
      urn: opp.urn,
      actions: [
        {
          id: 'approve',
          method: 'POST',
          path: `/api/opportunities/${opp.id}/quote/validation/decision`,
          body: { decision: 'approved' },
        },
      ],
    });
    expect((await t.get('alice', '/api/todo')).body.items.some((i: any) => i.actions.length > 0)).toBe(false);
    expect((await t.post('alice', `/api/opportunities/${opp.id}/quote/signature`)).status).toBe(409);
    expect(
      (
        await t.post('bob', `/api/opportunities/${opp.id}/quote/validation/decision`, {
          decision: 'approved',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await t.post('carla', `/api/opportunities/${opp.id}/quote/validation/decision`, {
          decision: 'refused',
        })
      ).status,
    ).toBe(400);
    const refused = await t.post('carla', `/api/opportunities/${opp.id}/quote/validation/decision`, {
      decision: 'refused',
      comment: 'Trop de remise',
    });
    expect(refused.body).toMatchObject({ status: 'refused', decidedBy: 'carla', comment: 'Trop de remise' });
    expect(
      (
        await t.post('carla', `/api/opportunities/${opp.id}/quote/validation/decision`, {
          decision: 'approved',
        })
      ).status,
    ).toBe(409);
    expect((await t.post('alice', `/api/opportunities/${opp.id}/quote/signature`)).status).toBe(409);
    await t.post('alice', `/api/opportunities/${opp.id}/quote/validation`, { approverId: 'carla' });
    const ok = await t.post('carla', `/api/opportunities/${opp.id}/quote/validation/decision`, {
      decision: 'approved',
      comment: 'OK',
    });
    expect(ok.body.status).toBe('approved');
    expect((await t.get('alice', `/api/opportunities/${opp.id}`)).body.quote.status).toBe('validated');
    expect((await t.get('carla', '/api/todo')).body.items).toHaveLength(0);
  });

  it('freezes the quote into the Drive folder and starts a Sign request with the contacts as signers', async () => {
    const c1 = (
      await t.post('alice', '/api/contacts', {
        firstName: 'Nicolas',
        lastName: 'Verdier',
        accountId: account.id,
        emails: [{ address: 'n@verdier.example' }],
      })
    ).body;
    const c2 = (
      await t.post('alice', '/api/contacts', {
        firstName: 'Anne',
        lastName: 'Prescrit',
        accountId: account.id,
        emails: [{ address: 'a@verdier.example' }],
      })
    ).body;
    await t.put('alice', `/api/opportunities/${opp.id}/contacts`, [
      { contactId: c2.id, role: 'prescriber' },
      { contactId: c1.id, role: 'decision_maker' },
    ]);
    const r = await t.post('alice', `/api/opportunities/${opp.id}/quote/signature`);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      requestId: 'sr1',
      requestUrn: expect.stringContaining('sign:signrequest:sr1'),
    });
    expect(r.body.signUrl).toBe(`${t.cfg.appUrls.sign}/requests/sr1`);
    expect(t.world.uploads[0].name).toMatch(/^Devis Brouillon v1\.pdf$/);
    const sign = t.world.signRequests[0];
    expect(sign).toMatchObject({
      originUrn: opp.urn,
      amount: { amount: 12000, currency: 'EUR' },
      defaultSignaturePlacement: true,
    });
    expect(sign.signers.map((s: any) => s.name)).toEqual(['Nicolas Verdier', 'Anne Prescrit']);
    expect(sign.signers[0]).toMatchObject({ role: 'signer', email: 'n@verdier.example', sourceUrn: c1.urn });
    expect((await t.post('alice', `/api/opportunities/${opp.id}/quote/signature`)).status).toBe(409);
    const panel = await t.get('alice', `/api/opportunities/${opp.id}/quote`);
    expect(panel.body.signature).toMatchObject({ requestUrn: r.body.requestUrn, status: 'draft' });
  });

  it('wins the opportunity when Sign says the request is signed, and makes the deposit invoice', async () => {
    const requestUrn = `urn:tunako:acme:sign:signrequest:sr1`;
    const base = {
      requestUrn,
      title: 'Devis',
      senderId: 'alice',
      fileUrn: 'urn:tunako:acme:drive:file:file1',
      originUrn: opp.urn,
      refs: [],
    };
    await t.publish('app.tunako.sign.request.sent', requestUrn, {
      ...base,
      fileVersion: 1,
      level: 'simple',
      signers: [{ name: 'Nicolas Verdier', internal: false, role: 'signer', step: 1 }],
    });
    await t.drained();
    expect((await t.get('alice', `/api/opportunities/${opp.id}/quote`)).body.signature.status).toBe(
      'in_progress',
    );
    await t.publish('app.tunako.sign.request.completed', requestUrn, {
      ...base,
      signedFileUrn: 'urn:tunako:acme:drive:file:signed',
      proofFileUrn: 'urn:tunako:acme:drive:file:proof',
      completedAt: new Date().toISOString(),
      signers: [{ name: 'Nicolas Verdier', signedAt: new Date().toISOString() }],
    });
    await t.drained();
    const won = (await t.get('alice', `/api/opportunities/${opp.id}`)).body;
    expect(won).toMatchObject({
      status: 'won',
      stageName: 'Gagnée',
      signRequestUrn: requestUrn,
      reason: 'Devis signé',
      followUp: null,
    });
    const ev = (await t.outbox('app.tunako.crm.opportunity.won')).find((e) => e.subject === opp.urn);
    expect(ev?.data).toMatchObject({ outcome: 'won', signRequestUrn: requestUrn, amount: 12000 });
    const panel = await t.get('alice', `/api/opportunities/${opp.id}/quote`);
    expect(panel.body.signature.status).toBe('signed');
    expect(panel.body.depositInvoice).toMatchObject({ ref: expect.any(String), number: null });
    const dep = inv.docs.filter((d) => d.typeId === 'invoice' && d.status === 'draft');
    expect(dep).toHaveLength(1);
    const tl = await t.get(
      'alice',
      `/api/timeline?recordUrn=${encodeURIComponent(opp.urn)}&kinds=signature,invoice`,
    );
    expect(tl.body.items.map((i: any) => i.title)).toEqual(
      expect.arrayContaining(['Devis signé', "Facture d'acompte créée dans Invoicerr"]),
    );
    const again = await t.post('alice', `/api/opportunities/${opp.id}/deposit-invoice`);
    expect(again.status).toBe(200);
    expect(again.body.ref).toBe(panel.body.depositInvoice.ref);
    expect(inv.docs.filter((d) => d.typeId === 'invoice' && d.status === 'draft')).toHaveLength(1);
    expect((await t.del('carla', `/api/opportunities/${opp.id}`)).status).toBe(409);
  });

  it('keeps the win when the deposit invoice fails, and offers the button', async () => {
    const o = (
      await t.post('carla', '/api/opportunities', {
        name: 'Autre',
        accountId: account.id,
        amount: 100,
        expectedCloseOn: plus(5),
        followUp: { dueOn: plus(1), action: 'call' },
      })
    ).body;
    await t.post('carla', `/api/opportunities/${o.id}/quote`, { overrideBlock: true });
    inv.refuseDeposit = true;
    const reasons = (await t.get('alice', '/api/reasons')).body;
    const stages = (await t.get('alice', '/api/pipelines')).body[0].stages;
    const won = await t.post('carla', `/api/opportunities/${o.id}/stage`, {
      stageId: stages.find((s: any) => s.kind === 'won').id,
      reasonId: reasons.win[0].id,
    });
    expect(won.body.status).toBe('won');
    expect(won.body.warnings).toEqual(['deposit-invoice']);
    inv.refuseDeposit = false;
    expect((await t.post('carla', `/api/opportunities/${o.id}/deposit-invoice`)).status).toBe(200);
    const open = (
      await t.post('carla', '/api/opportunities', {
        name: 'Ouverte',
        accountId: account.id,
        amount: 1,
        expectedCloseOn: plus(5),
        followUp: { dueOn: plus(1), action: 'call' },
      })
    ).body;
    expect((await t.post('carla', `/api/opportunities/${open.id}/deposit-invoice`)).status).toBe(409);
  });

  it('proposes the Invoicerr customers that look like an account, and links them', async () => {
    const acc = (await t.post('alice', '/api/accounts', { name: 'Boulangerie Dupain', siren: sirenOf(9) }))
      .body;
    inv.clients.push(
      { id: 'c9', name: 'Boulangerie Du Pain', identifiers: [{ scheme: 'LEGAL_ID', value: sirenOf(9) }] },
      { id: 'c10', name: 'Nouveau Client SAS', identifiers: [] },
    );
    expect((await t.get('alice', '/api/invoicerr/customer-matches')).status).toBe(403);
    const m = await t.get('carla', '/api/invoicerr/customer-matches');
    const c9 = m.body.find((x: any) => x.customerRef === 'c9');
    expect(c9.candidates[0]).toMatchObject({ accountId: acc.id, reason: 'same-siren' });
    expect(m.body.find((x: any) => x.customerRef === 'c10').candidates).toEqual([]);
    expect(m.body.some((x: any) => x.customerRef === 'c1')).toBe(false);
    expect(
      (
        await t.post('carla', '/api/invoicerr/customer-matches/c9/link', {
          accountId: acc.id,
          createAccount: true,
        })
      ).status,
    ).toBe(400);
    const link = await t.post('carla', '/api/invoicerr/customer-matches/c9/link', { accountId: acc.id });
    expect(link.body.invoicerrCustomerRef).toBe('c9');
    expect(
      (await t.post('carla', '/api/invoicerr/customer-matches/c9/link', { createAccount: true })).status,
    ).toBe(409);
    const made = await t.post('carla', '/api/invoicerr/customer-matches/c10/link', { createAccount: true });
    expect(made.body).toMatchObject({
      name: 'Nouveau Client SAS',
      origin: 'invoicerr',
      invoicerrCustomerRef: 'c10',
    });
  });

  it('maps an unreachable Invoicerr to a 502 with its status, never its text', async () => {
    const o = (
      await t.post('alice', '/api/opportunities', {
        name: 'Panne',
        accountId: (
          await t.post('alice', '/api/accounts', { name: 'Compte panne', billingAddress: { line1: '1 rue' } })
        ).body.id,
        amount: 1,
        expectedCloseOn: plus(5),
        followUp: { dueOn: plus(1), action: 'call' },
      })
    ).body;
    t.fakes.invoicerr.offline = true;
    const r = await t.post('alice', `/api/opportunities/${o.id}/quote`);
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: 'upstream', upstream: { app: 'invoicerr', status: 503 } });
    t.fakes.invoicerr.offline = false;
  });
});
