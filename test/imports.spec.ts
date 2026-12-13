import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { salesTeam, sirenOf, startCrm, type TestCrm, waitFor } from './helpers';

describe('CSV import and export', () => {
  let t: TestCrm;
  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
    await t.team('crmadmins', 'admin', ['root']);
    await t.post('alice', '/api/accounts', { name: 'Verdier Menuiseries', phone: '' });
  });
  afterAll(() => t.stop());

  const upload = async (user: string, csv: string | Buffer, type: string, name = 'clients.csv') => {
    const form = new FormData();
    form.set('type', type);
    form.set(
      'file',
      new Blob([new Uint8Array(Buffer.from(csv as string, 'latin1'))], { type: 'text/csv' }),
      name,
    );
    return t.call(user, 'POST', '/api/imports', form);
  };

  const CSV = [
    'Société;SIRET;Ville;Email;Nom du contact;Propriétaire;Essence',
    `Boulangerie Martin;${sirenOf(31)}00012;Lyon;martin@bm.example;Paul Martin;alice;chêne`,
    'Verdier Menuiseries;;Villeurbanne;nverdier@v.example;Nicolas Verdier;;',
    'Mauvais Siren;123;Paris;;;;',
    `Café Zoé;${sirenOf(32)};Nantes;zoe@cafe.example;Zoé Petit;bob;`,
  ].join('\n');

  it('reads a Windows-1252 file with semicolons and suggests the mapping', async () => {
    const r = await upload('alice', CSV, 'accounts-contacts');
    expect(r.status).toBe(403);
    const ok = await upload('carla', CSV, 'accounts-contacts');
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({
      status: 'uploaded',
      rows: 4,
      delimiter: ';',
      encoding: 'windows-1252',
      fileName: 'clients.csv',
    });
    const by = Object.fromEntries(ok.body.columns.map((c: any) => [c.header, c]));
    expect(by['Société']).toMatchObject({
      target: 'account.name',
      suggested: true,
      example: 'Boulangerie Martin',
    });
    expect(by.SIRET.target).toBe('account.siren');
    expect(by.Ville.target).toBe('account.address.city');
    expect(by['Propriétaire'].target).toBe('account.owner');
    expect(by['Nom du contact'].state).toBe('unknown');
    expect((await upload('carla', 'a;b', 'nonsense')).status).toBe(400);
    expect((await upload('carla', '', 'accounts')).status).toBe(400);
  });

  it('maps, finds the duplicates, runs in the background, and reports every row', async () => {
    await t.post('root', '/api/admin/custom-fields', { object: 'account', label: 'Essence', type: 'text' });
    const up = (await upload('carla', CSV, 'accounts-contacts')).body;
    const idx = (h: string) => up.columns.find((c: any) => c.header === h).index;
    const map = (cols: any[]) =>
      t.put('carla', `/api/imports/${up.id}/mapping`, { columns: cols, remember: true });
    expect(
      (
        await map([
          { index: idx('Société'), target: 'account.name' },
          { index: idx('SIRET'), target: 'account.name' },
        ])
      ).status,
    ).toBe(400);
    expect((await map([{ index: idx('Ville'), target: 'account.address.city' }])).status).toBe(400);
    expect(
      (
        await map([
          { index: idx('Société'), target: 'account.name' },
          { index: 99, target: 'ignore' },
        ])
      ).status,
    ).toBe(400);
    const mapped = await map([
      { index: idx('Société'), target: 'account.name' },
      { index: idx('SIRET'), target: 'account.siren' },
      { index: idx('Ville'), target: 'account.address.city' },
      { index: idx('Email'), target: 'contact.email' },
      { index: idx('Nom du contact'), target: 'contact.name' },
      { index: idx('Propriétaire'), target: 'account.owner' },
      { index: idx('Essence'), target: 'custom.essence' },
    ]);
    expect(mapped.status).toBe(200);
    expect(mapped.body.status).toBe('mapped');
    expect(mapped.body.preview[0]).toMatchObject({
      'account.name': 'Boulangerie Martin',
      'contact.email': 'martin@bm.example',
    });
    expect((await t.post('carla', `/api/imports/${up.id}/run`)).status).toBe(409);
    const dups = await t.post('carla', `/api/imports/${up.id}/duplicates`);
    expect(dups.body.status).toBe('checked');
    expect(dups.body.duplicates).toHaveLength(1);
    expect(dups.body.duplicates[0]).toMatchObject({
      row: 2,
      object: 'account',
      reason: 'similar-name',
      decision: 'keep-existing',
      existing: { name: 'Verdier Menuiseries' },
    });
    const run = await t.post('carla', `/api/imports/${up.id}/run`);
    expect(run.status).toBe(202);
    await waitFor(async () => (await t.get('carla', `/api/imports/${up.id}`)).body.status === 'done');
    const done = (await t.get('carla', `/api/imports/${up.id}`)).body;
    expect(done.report).toMatchObject({ created: 4, updated: 0, skipped: 1, errors: 1 });
    expect(done.report.rows.find((r: any) => r.row === 3)).toMatchObject({ result: 'error' });
    expect(done.report.rows.find((r: any) => r.row === 2)).toMatchObject({
      object: 'account',
      result: 'skipped',
    });
    expect((await t.post('carla', `/api/imports/${up.id}/run`)).status).toBe(200);
    const imported = await t.get('alice', `/api/accounts?importId=${up.id}`);
    expect(imported.body.items.map((a: any) => a.name).sort()).toEqual(['Boulangerie Martin', 'Café Zoé']);
    const martin = imported.body.items.find((a: any) => a.name === 'Boulangerie Martin');
    expect(martin).toMatchObject({
      siren: sirenOf(31),
      city: 'Lyon',
      origin: 'import',
      ownerId: 'alice',
      contactCount: 1,
    });
    expect(martin.customFields).toEqual({ essence: 'chêne' });
    expect(imported.body.items.find((a: any) => a.name === 'Café Zoé').ownerId).toBe('bob');
    expect(t.world.mailContacts.size).toBe(2);
    const errors = await t.call('carla', 'GET', `/api/imports/${up.id}/errors`);
    expect(errors.body).toContain('Mauvais Siren');
    expect(errors.body).toContain('error');
    const audit = await t.get('root', '/api/admin/audit?type=import.run');
    expect(audit.body.items[0].detail).toMatchObject({ created: 4, errors: 1, file: 'clients.csv' });
    expect((await t.del('carla', `/api/imports/${up.id}`)).status).toBe(409);
    expect((await t.get('carla', '/api/imports')).body[0].id).toBe(up.id);
  });

  it('remembers the mapping, updates empty fields on request, and creates the unknown ones', async () => {
    const csv = [
      'Société;SIRET;Ville;Email;Nom du contact;Mystère',
      `Verdier Menuiseries;${sirenOf(40)};Lyon;nv@v.example;Nicolas Verdier;x`,
    ].join('\n');
    const up = (await upload('carla', csv, 'accounts-contacts')).body;
    expect(up.columns.find((c: any) => c.header === 'Nom du contact')).toMatchObject({
      target: 'contact.name',
      suggested: true,
    });
    const idx = (h: string) => up.columns.find((c: any) => c.header === h).index;
    const cols = [
      { index: idx('Société'), target: 'account.name' },
      { index: idx('SIRET'), target: 'account.siren' },
      { index: idx('Ville'), target: 'account.address.city' },
      { index: idx('Email'), target: 'contact.email' },
      { index: idx('Nom du contact'), target: 'contact.name' },
      { index: idx('Mystère'), target: 'new-custom-field', newField: { label: 'Mystère', type: 'text' } },
    ];
    expect((await t.put('carla', `/api/imports/${up.id}/mapping`, { columns: cols })).status).toBe(403);
    expect((await t.put('root', `/api/imports/${up.id}/mapping`, { columns: cols })).status).toBe(200);
    expect((await t.get('alice', '/api/custom-fields?object=account')).body.map((f: any) => f.key)).toContain(
      'mystere',
    );
    await t.post('root', `/api/imports/${up.id}/duplicates`);
    await t.put('root', `/api/imports/${up.id}/decisions`, { defaultDecision: 'update-existing' });
    expect(
      (await t.put('root', `/api/imports/${up.id}/decisions`, { defaultDecision: 'merge' })).status,
    ).toBe(400);
    await t.post('root', `/api/imports/${up.id}/run`);
    await waitFor(async () => (await t.get('root', `/api/imports/${up.id}`)).body.status === 'done');
    const r = (await t.get('root', `/api/imports/${up.id}`)).body.report;
    expect(r).toMatchObject({ created: 1, updated: 1 });
    const accounts = (await t.get('alice', '/api/accounts?q=Verdier')).body.items;
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ siren: sirenOf(40), city: 'Lyon' });
  });

  it('imports opportunities with a stage by name and an owner, linking or making the account', async () => {
    const csv = [
      'Opportunité;Société;Montant;Étape;Date de clôture;Propriétaire',
      'Cuisine pro;Boulangerie Martin;12 500,50;Proposition;31/01/2027;bob',
      'Terrasse;Nouvelle Société;3000;Inconnue;;',
    ].join('\n');
    const up = (await upload('carla', csv, 'opportunities')).body;
    expect(up.columns.map((c: any) => c.target)).toEqual([
      'opportunity.name',
      'account.name',
      'opportunity.amount',
      'opportunity.stage',
      'opportunity.expectedCloseOn',
      'account.owner',
    ]);
    const idx = (h: string) => up.columns.find((c: any) => c.header === h).index;
    await t.put('carla', `/api/imports/${up.id}/mapping`, {
      columns: [
        { index: idx('Opportunité'), target: 'opportunity.name' },
        { index: idx('Société'), target: 'account.name' },
        { index: idx('Montant'), target: 'opportunity.amount' },
        { index: idx('Étape'), target: 'opportunity.stage' },
        { index: idx('Date de clôture'), target: 'opportunity.expectedCloseOn' },
        { index: idx('Propriétaire'), target: 'opportunity.owner' },
      ],
    });
    await t.post('carla', `/api/imports/${up.id}/duplicates`);
    await t.post('carla', `/api/imports/${up.id}/run`);
    await waitFor(async () => (await t.get('carla', `/api/imports/${up.id}`)).body.status === 'done');
    const rep = (await t.get('carla', `/api/imports/${up.id}`)).body.report;
    expect(rep).toMatchObject({ created: 1, errors: 1 });
    const o = (await t.get('alice', '/api/opportunities?q=Cuisine pro')).body.items[0];
    expect(o).toMatchObject({
      amount: 12500.5,
      stageName: 'Proposition',
      ownerId: 'bob',
      accountName: 'Boulangerie Martin',
      expectedCloseOn: '2027-01-31',
    });
  });

  it('exports CSV with stable identifiers, as a manager, with only what is viewable', async () => {
    expect((await t.call('alice', 'GET', '/api/export/accounts')).status).toBe(403);
    const r = await t.call('carla', 'GET', '/api/export/accounts');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/csv');
    const raw = Buffer.from(
      await (
        await fetch(`${t.url}/api/export/accounts`, {
          headers: { Authorization: `Bearer ${await t.token('carla')}` },
        })
      ).arrayBuffer(),
    );
    expect([raw[0], raw[1], raw[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = (r.body as string).trim().split('\n');
    expect(lines[0].startsWith('id;urn;name;siren')).toBe(true);
    expect(lines.slice(1).every((l) => /^[0-9a-f-]{36};urn:tunako:acme:crm:account:/.test(l))).toBe(true);
    expect(lines.some((l) => l.includes('Boulangerie Martin'))).toBe(true);
    const opp = await t.call('carla', 'GET', '/api/export/opportunities');
    expect(opp.body).toContain('Cuisine pro');
    expect((await t.call('carla', 'GET', '/api/export/nothing')).status).toBe(400);
    const audit = await t.get('root', '/api/admin/audit?type=export.csv');
    expect(audit.body.items.length).toBeGreaterThanOrEqual(2);
  });
});
