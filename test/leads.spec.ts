import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { salesTeam, startCrm, type TestCrm } from './helpers';

describe('leads', () => {
  let t: TestCrm;
  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
  });
  afterAll(() => t.stop());

  it('creates a lead by hand, lists it with counts by source, and keeps it in the team', async () => {
    const r = await t.post('alice', '/api/leads', {
      source: 'manual',
      name: 'Sophie Marchand',
      company: 'Atelier Marchand',
      email: 'sophie@marchand.example',
      message: 'Cherche une cuisine',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      status: 'open',
      source: 'manual',
      sourceLabel: 'Saisie',
      ownerId: 'alice',
      name: 'Sophie Marchand',
    });
    await t.post('alice', '/api/leads', {
      source: 'mail',
      email: 'inconnu@x.example',
      sourceUrn: 'urn:tunako:acme:mail:mailthread:abc',
      message: 'Demande de prix',
    });
    const list = await t.get('bob', '/api/leads');
    expect(list.body.items).toHaveLength(2);
    expect(list.body.counts).toMatchObject({ all: 2, manual: 1, mail: 1, form: 0, booking: 0 });
    expect((await t.get('bob', '/api/leads?source=mail')).body.items).toHaveLength(1);
    expect((await t.get('dan', '/api/leads')).body.items).toHaveLength(0);
    expect((await t.get('dan', `/api/leads/${r.body.id}`)).status).toBe(403);
    expect((await t.post('alice', '/api/leads', { source: 'manual' })).status).toBe(400);
    expect((await t.post('alice', '/api/leads', { source: 'telepathy', name: 'x' })).status).toBe(400);
  });

  it('lets Forms post with its service account, once per idempotency key, mapping answers to custom fields', async () => {
    await t.post('root', '/api/admin/custom-fields', { object: 'lead', label: 'Budget', type: 'number' });
    const forms = await t.token('forms', { kind: 'service' });
    const post = (body: unknown) =>
      fetch(`${t.url}/api/leads`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${forms}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const body = {
      source: 'form',
      sourceLabel: 'Site web via Forms',
      name: 'Léa Roux',
      email: 'lea@roux.example',
      ownerId: 'alice',
      fields: { budget: 4000, autre: 'x' },
      idempotencyKey: 'form-1',
    };
    const first = await post(body);
    expect(first.status).toBe(201);
    const lead = await first.json();
    expect(lead.customFields).toEqual({ budget: 4000 });
    expect(lead.sourceLabel).toBe('Site web via Forms');
    const again = await post(body);
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(lead.id);
    expect((await t.get('alice', `/api/leads/${lead.id}`)).status).toBe(200);
    const nobody = await t.post('erin', '/api/leads', { source: 'manual', name: 'x' });
    expect(nobody.status).toBe(403);
  });

  it('answers with the contact when the address is already one the caller sees', async () => {
    const acc = (await t.post('alice', '/api/accounts', { name: 'Déjà client' })).body;
    const c = (
      await t.post('alice', '/api/contacts', {
        lastName: 'Martin',
        accountId: acc.id,
        emails: [{ address: 'martin@deja.example' }],
      })
    ).body;
    const r = await t.post('alice', '/api/leads', {
      source: 'mail',
      name: 'Martin',
      email: 'MARTIN@deja.example',
    });
    expect(r.status).toBe(200);
    expect(r.body.id).toBe(c.id);
    expect(r.body.urn).toMatch(/crm:contact/);
  });

  it('qualifies a lead into an account, a contact and an opportunity, all or nothing', async () => {
    const lead = (
      await t.post('alice', '/api/leads', {
        source: 'form',
        name: 'Paul Dupont',
        email: 'paul@dupont.example',
        phone: '0699',
        message: 'Besoin urgent',
      })
    ).body;
    const bad = await t.post('alice', `/api/leads/${lead.id}/qualify`, {
      account: { name: 'Dupont SARL' },
      opportunity: { name: 'Affaire Dupont', amount: 5000, stageId: 'unknown' },
    });
    expect(bad.status).toBe(400);
    expect((await t.get('alice', '/api/accounts?q=Dupont SARL')).body.items).toHaveLength(0);
    expect((await t.get('alice', `/api/leads/${lead.id}`)).body.status).toBe('open');
    const ok = await t.post('alice', `/api/leads/${lead.id}/qualify`, {
      account: { name: 'Dupont SARL' },
      opportunity: { name: 'Affaire Dupont', amount: 5000 },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.lead.status).toBe('converted');
    expect(ok.body.account).toMatchObject({ name: 'Dupont SARL', origin: 'lead', teamId: 'sales' });
    expect(ok.body.contact).toMatchObject({ name: 'Paul Dupont', accountName: 'Dupont SARL' });
    expect(ok.body.opportunity).toMatchObject({ name: 'Affaire Dupont', amount: 5000, leadUrn: lead.urn });
    expect(ok.body.lead.convertedTo).toMatchObject({
      accountUrn: ok.body.account.urn,
      contactUrn: ok.body.contact.urn,
      opportunityUrn: ok.body.opportunity.urn,
    });
    expect(
      (await t.post('alice', `/api/leads/${lead.id}/qualify`, { account: { name: 'Autre' } })).status,
    ).toBe(409);
    expect((await t.post('alice', `/api/leads/${lead.id}/dismiss`, {})).status).toBe(409);
    expect((await t.patch('alice', `/api/leads/${lead.id}`, { name: 'x' })).status).toBe(409);
  });

  it('warns about a duplicate account when qualifying, and accepts an existing one', async () => {
    const lead = (await t.post('alice', '/api/leads', { source: 'manual', name: 'Zoé Petit' })).body;
    const dup = await t.post('alice', `/api/leads/${lead.id}/qualify`, { account: { name: 'Dupont SARL' } });
    expect(dup.status).toBe(409);
    expect(dup.body.matches[0].name).toBe('Dupont SARL');
    const existing = dup.body.matches[0].id;
    const ok = await t.post('alice', `/api/leads/${lead.id}/qualify`, {
      account: { accountId: existing },
      createContact: false,
      opportunity: null,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.contact).toBeNull();
    expect(ok.body.opportunity).toBeNull();
    expect(ok.body.account.id).toBe(existing);
  });

  it('dismisses a lead, idempotently, with a reason', async () => {
    const lead = (await t.post('alice', '/api/leads', { source: 'manual', name: 'Spam Bot' })).body;
    const d = await t.post('alice', `/api/leads/${lead.id}/dismiss`, { reason: 'Pas un vrai prospect' });
    expect(d.body).toMatchObject({ status: 'dismissed', dismissedReason: 'Pas un vrai prospect' });
    expect((await t.post('alice', `/api/leads/${lead.id}/dismiss`, {})).body.status).toBe('dismissed');
    expect((await t.get('alice', '/api/leads?status=dismissed')).body.items.map((x: any) => x.id)).toContain(
      lead.id,
    );
  });

  it('makes a lead from a booking, once, and a note when the guest is a contact', async () => {
    const data = {
      eventUrn: 'urn:tunako:acme:mail:event:ev9',
      bookingPageId: 'bp1',
      bookingPageName: 'Démo de 30 minutes',
      hostId: 'bob',
      start: '2026-12-20T10:00:00.000Z',
      end: '2026-12-20T10:30:00.000Z',
      guestName: 'Karim Benali',
      guestEmail: 'karim@benali.example',
      refs: [],
    };
    await t.publish('app.tunako.mail.booking.created', data.eventUrn, data);
    await t.publish('app.tunako.mail.booking.created', data.eventUrn, data);
    await t.drained();
    const leads = await t.get('bob', '/api/leads?source=booking');
    expect(leads.body.items).toHaveLength(1);
    expect(leads.body.items[0]).toMatchObject({
      name: 'Karim Benali',
      ownerId: 'bob',
      sourceLabel: 'Réservation : Démo de 30 minutes',
      appointmentAt: '2026-12-20T10:00:00.000Z',
    });
    const acc = (await t.post('alice', '/api/accounts', { name: 'Benali et fils' })).body;
    const c = (
      await t.post('alice', '/api/contacts', {
        lastName: 'Leroy',
        accountId: acc.id,
        emails: [{ address: 'leroy@benali.example' }],
      })
    ).body;
    await t.publish('app.tunako.mail.booking.created', 'urn:tunako:acme:mail:event:ev10', {
      ...data,
      eventUrn: 'urn:tunako:acme:mail:event:ev10',
      guestEmail: 'leroy@benali.example',
    });
    await t.drained();
    const tl = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(c.urn)}`);
    expect(tl.body.items[0].title).toBe('Rendez-vous réservé : Démo de 30 minutes');
    expect((await t.get('bob', '/api/leads?source=booking')).body.items).toHaveLength(1);
  });
});
