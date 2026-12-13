import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { salesTeam, sirenOf, startCrm, type TestCrm } from './helpers';

describe('accounts, contacts, rights', () => {
  let t: TestCrm;
  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
  });
  afterAll(() => t.stop());

  it('answers health and the config of a salesperson', async () => {
    expect((await t.get(null, '/api/health')).body).toEqual({ status: 'ok', app: 'crm' });
    const c = await t.get('alice', '/api/config');
    expect(c.status).toBe(200);
    expect(c.body.role).toBe('sales');
    expect(c.body.teams.map((x: any) => x.id)).toEqual(['sales']);
    expect(c.body.pipelines[0].stages.map((s: any) => s.name)).toEqual([
      'Qualification',
      'Proposition',
      'Négociation',
      'Gagnée',
      'Perdue',
    ]);
    expect(c.body.reasons.loss.length).toBeGreaterThan(0);
    expect(c.body.apps.mail).toBe(true);
    expect((await t.get('nobody', '/api/config')).body.role).toBe('none');
  });

  it('creates an account in the team of its owner, with a Drive folder and tuples', async () => {
    const r = await t.post('alice', '/api/accounts', {
      name: 'Verdier Menuiseries',
      siren: sirenOf(1),
      address: { city: 'Villeurbanne' },
      tags: ['client'],
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: 'Verdier Menuiseries',
      ownerId: 'alice',
      teamId: 'sales',
      canEdit: true,
      city: 'Villeurbanne',
    });
    expect(r.body.driveFolderUrn).toMatch(/drive:folder/);
    const names = [...t.world.folders.values()].map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['Clients', 'Verdier Menuiseries']));
    expect(t.world.shares.some((s) => s.body.teamId === 'sales' && s.body.role === 'editor')).toBe(true);
    expect(await t.fga.check('user:bob', 'viewer', `account:${r.body.id}`)).toBe(true);
    expect(await t.fga.check('user:dan', 'viewer', `account:${r.body.id}`)).toBe(false);

    // The hub's search gets the name, SIREN and city on creation and again when the name changes: nothing about rights.
    const urn = r.body.urn;
    const created = (await t.outbox('app.tunako.crm.account.created')).find((e) => e.subject === urn);
    expect(created?.data).toEqual({
      accountUrn: urn,
      name: 'Verdier Menuiseries',
      ownerId: 'alice',
      siren: sirenOf(1),
      city: 'Villeurbanne',
      refs: [],
    });
    expect((await t.patch('alice', `/api/accounts/${r.body.id}`, { name: 'Verdier et Fils' })).status).toBe(
      200,
    );
    const updated = (await t.outbox('app.tunako.crm.account.updated')).find((e) => e.subject === urn);
    expect(updated?.data).toMatchObject({ name: 'Verdier et Fils', city: 'Villeurbanne' });
    // The next tests of this file read the account under its first name.
    await t.patch('alice', `/api/accounts/${r.body.id}`, { name: 'Verdier Menuiseries' });
  });

  it('refuses a bad SIREN, a reader, and a stranger', async () => {
    expect((await t.post('alice', '/api/accounts', { name: 'X', siren: '123456789' })).status).toBe(400);
    expect((await t.post('alice', '/api/accounts', { name: '' })).status).toBe(400);
    await t.team('lecteurs', 'reader', ['erin']);
    expect((await t.post('erin', '/api/accounts', { name: 'Y' })).status).toBe(403);
    expect((await t.post('nobody', '/api/accounts', { name: 'Y' })).status).toBe(403);
  });

  it('warns about duplicates and lets the person go on', async () => {
    const siren = sirenOf(2);
    await t.post('alice', '/api/accounts', { name: 'Atelier Morel', siren });
    const dup = await t.post('alice', '/api/accounts', { name: 'Atelier Morel SARL', siren });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicates');
    expect(dup.body.matches[0]).toMatchObject({ reason: 'same-siren', name: 'Atelier Morel' });
    const near = await t.post('alice', '/api/duplicates/check', {
      object: 'account',
      name: 'Atelier Morell',
    });
    expect(near.body[0].reason).toBe('similar-name');
    expect(
      (await t.post('alice', '/api/accounts', { name: 'Atelier Morel SARL', siren, ackDuplicates: true }))
        .status,
    ).toBe(201);
  });

  it('keeps one team out of the accounts of another, until they are shared', async () => {
    const a = (await t.post('dan', '/api/accounts', { name: 'Boulangerie du Port' })).body;
    expect(a.teamId).toBe('atelier');
    expect((await t.get('alice', `/api/accounts/${a.id}`)).status).toBe(403);
    const list = await t.get('alice', '/api/accounts?limit=100');
    expect(list.body.items.some((x: any) => x.id === a.id)).toBe(false);
    const sh = await t.put('dan', `/api/accounts/${a.id}/shares`, [
      { kind: 'team', id: 'sales', role: 'reader' },
    ]);
    expect(sh.status).toBe(200);
    expect((await t.get('alice', `/api/accounts/${a.id}`)).status).toBe(200);
    expect((await t.patch('alice', `/api/accounts/${a.id}`, { phone: '0102030405' })).status).toBe(403);
    expect((await t.put('alice', `/api/accounts/${a.id}/shares`, [])).status).toBe(403);
    await t.put('dan', `/api/accounts/${a.id}/shares`, [{ kind: 'team', id: 'sales', role: 'editor' }]);
    expect((await t.patch('alice', `/api/accounts/${a.id}`, { phone: '0102030405' })).status).toBe(200);
  });

  it('lets an organization-wide group be read by everyone', async () => {
    await t.team('direction', 'manager', ['frank'], 'organization');
    await t.seedOrg(['frank', 'gina']);
    await t.team('conseil', 'reader', ['gina']);
    const a = (await t.post('frank', '/api/accounts', { name: 'Compte Direction' })).body;
    expect((await t.get('gina', `/api/accounts/${a.id}`)).status).toBe(200);
  });

  it('creates contacts that follow their account, mirrors them into Mail, and finds duplicates by e-mail', async () => {
    const acc = (await t.post('alice', '/api/accounts', { name: 'Garage Lumière' })).body;
    const c = await t.post('alice', '/api/contacts', {
      firstName: 'Nicolas',
      lastName: 'Verdier',
      accountId: acc.id,
      role: 'decision_maker',
      jobTitle: 'Gérant',
      emails: [{ address: 'n.verdier@verdier.example' }],
      phones: [{ number: '0611223344' }],
    });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({
      name: 'Nicolas Verdier',
      accountName: 'Garage Lumière',
      mailBookSynced: true,
      role: 'decision_maker',
    });
    expect([...t.world.mailContacts.values()][0]).toMatchObject({
      name: 'Nicolas Verdier',
      organization: 'Garage Lumière',
    });
    // Mail's CRM address book takes the service account only, never the person's own token.
    expect(
      t.fakes.mail.calls.filter((x) => x.path === '/api/contacts' && x.method === 'POST').map((x) => x.auth),
    ).toEqual(['Bearer service-token']);
    expect(await t.fga.check('user:bob', 'viewer', `contact:${c.body.id}`)).toBe(true);
    expect(await t.fga.check('user:dan', 'viewer', `contact:${c.body.id}`)).toBe(false);
    const dup = await t.post('alice', '/api/contacts', {
      lastName: 'Autre',
      emails: [{ address: 'N.Verdier@verdier.example' }],
    });
    expect(dup.status).toBe(409);
    expect(dup.body.matches[0].reason).toBe('same-email');
    const list = await t.get('bob', `/api/contacts?accountId=${acc.id}`);
    expect(list.body.items).toHaveLength(1);
    expect((await t.get('dan', `/api/contacts/${c.body.id}`)).status).toBe(403);
    const del = await t.del('alice', `/api/contacts/${c.body.id}`);
    expect(del.status).toBe(403);
    expect((await t.del('carla', `/api/contacts/${c.body.id}`)).status).toBe(204);
    expect(t.world.mailContacts.size).toBe(0);
    expect((await t.outbox('app.tunako.crm.contact.deleted')).length).toBe(1);
  });

  it('keeps custom fields typed, unlimited and per object', async () => {
    const f = await t.post('root', '/api/admin/custom-fields', {
      object: 'account',
      label: 'Essence de bois',
      type: 'list',
      options: ['chêne', 'hêtre'],
      views: { record: true, list: true, mobile: true },
    });
    expect(f.status).toBe(201);
    expect(f.body.key).toBe('essence_de_bois');
    expect(
      (await t.post('alice', '/api/admin/custom-fields', { object: 'account', label: 'x', type: 'text' }))
        .status,
    ).toBe(403);
    for (let i = 0; i < 35; i++)
      expect(
        (
          await t.post('root', '/api/admin/custom-fields', {
            object: 'contact',
            label: `Champ ${i}`,
            type: 'text',
          })
        ).status,
      ).toBe(201);
    const a = await t.post('alice', '/api/accounts', {
      name: 'Scierie',
      customFields: { essence_de_bois: 'chêne' },
    });
    expect(a.body.customFields).toEqual({ essence_de_bois: 'chêne' });
    expect(
      (await t.post('alice', '/api/accounts', { name: 'Scierie 2', customFields: { inconnu: 'x' } })).status,
    ).toBe(400);
    expect(
      (await t.post('alice', '/api/accounts', { name: 'Scierie 3', customFields: { essence_de_bois: 12 } }))
        .status,
    ).toBe(400);
    const gone = await t.del('root', `/api/admin/custom-fields/${f.body.id}`);
    expect(gone.status).toBe(204);
    expect((await t.get('alice', `/api/accounts/${a.body.id}`)).body.customFields).toEqual({});
  });

  it('lists accounts by segment with counts, and saves views', async () => {
    const mine = await t.get('alice', '/api/accounts?segment=mine&limit=100');
    expect(mine.body.items.every((x: any) => x.ownerId === 'alice')).toBe(true);
    expect(mine.body.counts.mine).toBe(mine.body.items.length);
    const tag = await t.get('alice', '/api/accounts?tag=client');
    expect(tag.body.items.map((x: any) => x.name)).toContain('Verdier Menuiseries');
    const v = await t.post('alice', '/api/views', {
      name: 'Clients',
      object: 'account',
      filters: { tag: 'client' },
      columns: ['name', 'owner'],
    });
    expect(v.status).toBe(201);
    expect(v.body.count).toBeGreaterThan(0);
    const viaView = await t.get('alice', `/api/accounts?viewId=${v.body.id}`);
    expect(viaView.body.items.every((x: any) => x.tags.includes('client'))).toBe(true);
    expect((await t.patch('bob', `/api/views/${v.body.id}`, { name: 'x', object: 'account' })).status).toBe(
      403,
    );
    const tags = await t.get('alice', '/api/tags?object=account');
    expect(tags.body).toContainEqual({ tag: 'client', count: expect.any(Number) });
  });

  it('describes records as cards only to those who may view them, and deletes with an event', async () => {
    const a = (await t.post('dan', '/api/accounts', { name: 'Carte secrète' })).body;
    const ok = await t.get('dan', `/api/refs/describe?urn=${encodeURIComponent(a.urn)}`);
    expect(ok.body).toMatchObject({ app: 'crm', type: 'account', title: 'Carte secrète' });
    const no = await t.get('alice', `/api/refs/describe?urn=${encodeURIComponent(a.urn)}`);
    expect(no.status).toBe(403);
    expect(no.body).toEqual({ urn: a.urn, restricted: true });
    expect((await t.del('dan', `/api/accounts/${a.id}`)).status).toBe(403);
    await t.team('chefs', 'manager', ['dan']);
    expect((await t.del('dan', `/api/accounts/${a.id}`)).status).toBe(204);
    expect((await t.outbox('app.tunako.crm.account.deleted')).some((e) => e.subject === a.urn)).toBe(true);
    expect((await t.get('dan', `/api/accounts/${a.id}`)).status).toBe(403);
  });

  it('searches only what the caller may view', async () => {
    const r = await t.get('alice', '/api/search?q=verdier');
    const titles = r.body.map((h: any) => h.title);
    expect(titles).toContain('Verdier Menuiseries');
    expect(r.body.every((h: any) => ['account', 'contact', 'opportunity', 'lead'].includes(h.type))).toBe(
      true,
    );
    expect((await t.get('dan', '/api/search?q=verdier')).body.map((h: any) => h.title)).not.toContain(
      'Verdier Menuiseries',
    );
  });
});
