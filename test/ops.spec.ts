import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { salesTeam, sirenOf, startCrm, type TestCrm } from './helpers';

describe('administration, hand-overs and what other apps tell the CRM', () => {
  let t: TestCrm;
  const plus = (n: number) =>
    new Date(Date.parse(t.clock.today()) + n * 86_400_000).toISOString().slice(0, 10);
  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
    await t.team('crmadmins', 'admin', ['root']);
  });
  afterAll(() => t.stop());

  it('lists the ID groups with their CRM role, and a role change applies at once', async () => {
    const teams = await t.get('root', '/api/admin/teams');
    expect(teams.body.find((x: any) => x.id === 'sales')).toMatchObject({
      role: 'sales',
      accountVisibility: 'team',
      members: [{ userId: 'alice' }, { userId: 'bob' }, { userId: 'carla' }],
    });
    expect((await t.get('alice', '/api/admin/teams')).status).toBe(403);
    expect(
      (await t.put('root', '/api/admin/teams/unknown', { role: 'sales', accountVisibility: 'team' })).status,
    ).toBe(404);
    expect(
      (await t.put('root', '/api/admin/teams/atelier', { role: 'boss', accountVisibility: 'team' })).status,
    ).toBe(400);
    const acc = (await t.post('alice', '/api/accounts', { name: 'Compte des ventes' })).body;
    await t.put('root', '/api/admin/teams/sales', { role: 'reader', accountVisibility: 'team' });
    expect((await t.get('bob', `/api/accounts/${acc.id}`)).status).toBe(200);
    expect((await t.patch('bob', `/api/accounts/${acc.id}`, { phone: '1' })).status).toBe(403);
    expect((await t.post('bob', '/api/accounts', { name: 'Refusé' })).status).toBe(403);
    expect((await t.get('bob', '/api/config')).body.role).toBe('reader');
    expect((await t.get('carla', '/api/config')).body.role).toBe('manager');
    await t.put('root', '/api/admin/teams/sales', { role: 'sales', accountVisibility: 'team' });
    expect((await t.patch('bob', `/api/accounts/${acc.id}`, { phone: '1' })).status).toBe(200);
    expect(t.world.teams.get('sales')?.appRoles).toEqual([{ app: 'crm', role: 'sales' }]);
    expect(
      (await t.get('root', '/api/admin/audit?type=team.role.changed')).body.items.length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('applies the roles an ID group gives, from its event', async () => {
    const acc = (await t.post('dan', '/api/accounts', { name: 'Compte atelier' })).body;
    expect((await t.del('dan', `/api/accounts/${acc.id}`)).status).toBe(403);
    await t.publish('app.tunako.id.team.approles.changed', 'urn:tunako:acme:id:team:atelier', {
      teamUrn: 'urn:tunako:acme:id:team:atelier',
      appRoles: [{ app: 'crm', role: 'manager' }],
      refs: [],
    });
    await t.drained();
    expect((await t.get('dan', '/api/config')).body.role).toBe('manager');
    expect((await t.del('dan', `/api/accounts/${acc.id}`)).status).toBe(204);
    await t.publish('app.tunako.id.team.approles.changed', 'urn:tunako:acme:id:team:atelier', {
      teamUrn: 'urn:tunako:acme:id:team:atelier',
      appRoles: [],
      refs: [],
    });
    await t.drained();
    expect((await t.get('dan', '/api/config')).body.role).toBe('none');
  });

  it('validates and journals the settings, and checks the Chat channel', async () => {
    const ok = {
      alerts: { announceWon: true, announceLost: false, channelUrn: 'urn:tunako:acme:chat:channel:ventes' },
      requireFollowUp: true,
      invoicerr: {
        createCustomer: 'on-win',
        reconcile: true,
        unpaidBanner: { enabled: true, afterDays: 15 },
        blockQuotesWhenUnpaid: false,
        depositSharePercent: 40,
      },
      inactiveReviewYears: 3,
    };
    expect((await t.put('alice', '/api/admin/settings', ok)).status).toBe(403);
    expect((await t.get('root', '/api/admin/settings')).body.invoicerr.depositSharePercent).toBe(30);
    expect(
      (
        await t.put('root', '/api/admin/settings', {
          ...ok,
          invoicerr: { ...ok.invoicerr, unpaidBanner: { enabled: true, afterDays: 0 } },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.put('root', '/api/admin/settings', {
          ...ok,
          invoicerr: { ...ok.invoicerr, depositSharePercent: 101 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.put('root', '/api/admin/settings', {
          ...ok,
          alerts: { ...ok.alerts, channelUrn: 'urn:tunako:acme:chat:channel:absent' },
        })
      ).status,
    ).toBe(422);
    const saved = await t.put('root', '/api/admin/settings', ok);
    expect(saved.status).toBe(200);
    expect(saved.body.invoicerr.createCustomer).toBe('on-win');
    expect((await t.get('alice', '/api/config')).body.unpaidBanner).toEqual({ enabled: true, afterDays: 15 });
    const audit = await t.get('root', '/api/admin/audit?type=settings.changed');
    expect(audit.body.items[0].detail.old.invoicerr.depositSharePercent).toBe(30);
    expect(audit.body.items[0].detail.new.invoicerr.depositSharePercent).toBe(40);
    await t.put('root', '/api/admin/settings', {
      ...ok,
      alerts: { ...ok.alerts, channelUrn: null },
      invoicerr: {
        ...ok.invoicerr,
        createCustomer: 'on-proposal',
        blockQuotesWhenUnpaid: true,
        depositSharePercent: 30,
      },
    });
  });

  it('edits pipelines: new, replaced with a stage moved, refused when a stage is still in use', async () => {
    const created = await t.post('root', '/api/admin/pipelines', {
      name: 'Renouvellements',
      stages: [
        { name: 'À contacter', probability: 20, kind: 'open' },
        { name: 'Offre', probability: 60, kind: 'open', followUpTask: { title: 'Relancer', dueInDays: 3 } },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.stages.map((s: any) => [s.name, s.kind, s.probability])).toEqual([
      ['À contacter', 'open', 20],
      ['Offre', 'open', 60],
      ['Gagnée', 'won', 100],
      ['Perdue', 'lost', 0],
    ]);
    expect(created.body.stages[1].followUpTask).toEqual({ title: 'Relancer', dueInDays: 3 });
    expect(
      (await t.post('root', '/api/admin/pipelines', { name: 'x', stages: [{ name: 'a', kind: 'won' }] }))
        .status,
    ).toBe(400);
    expect(
      (
        await t.post('root', '/api/admin/pipelines', {
          name: 'x',
          stages: [{ name: 'a', probability: 101, kind: 'open' }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('root', '/api/admin/pipelines', {
          name: 'x',
          stages: [
            { name: 'a', probability: 1, kind: 'open' },
            { name: 'A', probability: 1, kind: 'open' },
          ],
        })
      ).status,
    ).toBe(400);
    const acc = (await t.post('alice', '/api/accounts', { name: 'Compte pipeline' })).body;
    const [s1, s2] = created.body.stages;
    const o = (
      await t.post('alice', '/api/opportunities', {
        name: 'Renouvellement',
        accountId: acc.id,
        pipelineId: created.body.id,
        stageId: s2.id,
        amount: 10,
        expectedCloseOn: plus(9),
        followUp: { dueOn: plus(1), action: 'mail' },
      })
    ).body;
    const body = {
      name: 'Renouvellements 2027',
      stages: [
        { id: s1.id, name: 'À contacter', probability: 25, kind: 'open' },
        { name: 'Gagnée', kind: 'won', id: created.body.stages[2].id },
        { id: created.body.stages[3].id, name: 'Perdue', kind: 'lost' },
      ],
    };
    const refused = await t.put('root', `/api/admin/pipelines/${created.body.id}`, body);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('stage-in-use');
    const done = await t.put('root', `/api/admin/pipelines/${created.body.id}?moveTo=${s1.id}`, body);
    expect(done.status).toBe(200);
    expect(done.body.name).toBe('Renouvellements 2027');
    expect(done.body.stages[0]).toMatchObject({ id: s1.id, probability: 25 });
    expect((await t.get('alice', `/api/opportunities/${o.id}`)).body).toMatchObject({
      stageName: 'À contacter',
      probability: 25,
    });
    expect((await t.del('root', `/api/admin/pipelines/${created.body.id}`)).status).toBe(409);
    await t.del('carla', `/api/opportunities/${o.id}`);
    expect((await t.del('root', `/api/admin/pipelines/${created.body.id}`)).status).toBe(204);
  });

  it('hands a portfolio over: dry run, then for real with tasks, journal, and the right to do it', async () => {
    const acc = (await t.post('alice', '/api/accounts', { name: 'Portefeuille Alice' })).body;
    const contact = (await t.post('alice', '/api/contacts', { lastName: 'Client', accountId: acc.id })).body;
    const opp = (
      await t.post('alice', '/api/opportunities', {
        name: 'Affaire Alice',
        accountId: acc.id,
        amount: 100,
        expectedCloseOn: plus(20),
        followUp: { dueOn: plus(1), action: 'call' },
      })
    ).body;
    expect(
      (await t.post('alice', '/api/admin/reassignments', { fromUserId: 'alice', toUserId: 'bob' })).status,
    ).toBe(403);
    expect(
      (await t.post('carla', '/api/admin/reassignments', { fromUserId: 'alice', toUserId: 'alice' })).status,
    ).toBe(400);
    expect(
      (await t.post('carla', '/api/admin/reassignments', { fromUserId: 'alice', toUserId: 'nobody' })).status,
    ).toBe(400);
    const dry = await t.post('carla', '/api/admin/reassignments', {
      fromUserId: 'alice',
      toUserId: 'bob',
      dryRun: true,
    });
    expect(dry.status).toBe(201);
    expect(dry.body.dryRun).toBe(true);
    expect(dry.body.counts.accounts).toBeGreaterThanOrEqual(1);
    expect((await t.get('alice', `/api/accounts/${acc.id}`)).body.ownerId).toBe('alice');
    const real = await t.post('carla', '/api/admin/reassignments', { fromUserId: 'alice', toUserId: 'bob' });
    expect(real.body).toMatchObject({
      fromUserId: 'alice',
      toUserId: 'bob',
      by: 'carla',
      reason: 'manual',
      dryRun: false,
    });
    expect(real.body.counts).toMatchObject({ opportunities: expect.any(Number), tasks: expect.any(Number) });
    expect((await t.get('bob', `/api/accounts/${acc.id}`)).body.ownerId).toBe('bob');
    expect((await t.get('bob', `/api/contacts/${contact.id}`)).body.ownerId).toBe('bob');
    const o = (await t.get('bob', `/api/opportunities/${opp.id}`)).body;
    expect(o.ownerId).toBe('bob');
    expect(o.followUp.assigneeId).toBe('bob');
    expect(
      [...t.world.tasks.values()].find((x) => x.externalKey === `crm-followup-${opp.id}`)?.assigneeId,
    ).toBe('bob');
    expect(await t.fga.check('user:bob', 'can_edit', `account:${acc.id}`)).toBe(true);
    expect((await t.get('carla', '/api/admin/reassignments')).body.items.map((x: any) => x.id)).toContain(
      real.body.id,
    );
    const audit = await t.get(
      'root',
      `/api/admin/audit?type=owner.changed&subject=${encodeURIComponent(acc.urn)}`,
    );
    expect(audit.body.items[0].detail).toMatchObject({ from: 'alice', to: 'bob', reason: 'manual' });
  });

  it('hands the portfolio of a leaver to the successor People names, and reports to People', async () => {
    await t.seedOrg(['hugo', 'ines']);
    await t.team('commerce', 'sales', ['hugo', 'ines']);
    const acc = (await t.post('hugo', '/api/accounts', { name: 'Compte Hugo' })).body;
    const employeeUrn = 'urn:tunako:acme:people:employee:e-hugo';
    await t.publish('app.tunako.people.employee.left', employeeUrn, {
      employeeUrn,
      userId: 'hugo',
      endDate: plus(0),
      teamUrns: [],
      successors: { crm: 'ines' },
      refs: [],
    });
    await t.drained();
    expect((await t.get('ines', `/api/accounts/${acc.id}`)).body.ownerId).toBe('ines');
    const ev = (await t.outbox('app.tunako.crm.lifecycle.reported')).find(
      (e) => e.data.phase === 'departure',
    );
    expect(ev?.data).toMatchObject({ employeeUrn, status: 'done', reason: null });
    expect((await t.get('root', '/api/admin/reassignments')).body.items[0]).toMatchObject({
      fromUserId: 'hugo',
      toUserId: 'ines',
      reason: 'departure',
      by: 'system',
    });
    const ine = (await t.post('ines', '/api/accounts', { name: 'Compte Ines' })).body;
    const e2 = 'urn:tunako:acme:people:employee:e-ines';
    await t.publish('app.tunako.people.employee.left', e2, {
      employeeUrn: e2,
      userId: 'ines',
      endDate: plus(0),
      teamUrns: [],
      successors: {},
      refs: [],
    });
    await t.drained();
    const failed = (await t.outbox('app.tunako.crm.lifecycle.reported')).find(
      (e) => e.data.employeeUrn === e2,
    );
    expect(failed?.data).toMatchObject({ status: 'failed', phase: 'departure' });
    expect((await t.get('ines', `/api/accounts/${ine.id}`)).body.ownerId).toBe('ines');
    await t.publish('app.tunako.people.employee.joined', 'urn:tunako:acme:people:employee:e-new', {
      employeeUrn: 'urn:tunako:acme:people:employee:e-new',
      userId: 'zoe',
      name: 'Zoé Nouvelle',
      jobTitle: 'Commerciale',
      teamUrn: null,
      managerId: null,
      startDate: plus(0),
      refs: [],
    });
    await t.drained();
    expect(
      (await t.outbox('app.tunako.crm.lifecycle.reported')).some(
        (e) => e.data.phase === 'arrival' && e.data.status === 'done',
      ),
    ).toBe(true);
    const { rows } = await t.db.query("SELECT name FROM profiles WHERE user_id = 'zoe'");
    expect(rows[0].name).toBe('Zoé Nouvelle');
  });

  it('marks a disabled user inactive and refuses to hand them a portfolio', async () => {
    await t.publish('app.tunako.id.user.disabled', 'urn:tunako:acme:id:user:ines', {
      userUrn: 'urn:tunako:acme:id:user:ines',
      userId: 'ines',
      reason: 'departed',
      refs: [],
    });
    await t.drained();
    expect(
      (
        await t.post('carla', '/api/admin/reassignments', {
          fromUserId: 'bob',
          toUserId: 'ines',
          dryRun: true,
        })
      ).status,
    ).toBe(400);
  });

  it('puts a finished task and a file added to the folder on the timeline', async () => {
    const acc = (await t.post('alice', '/api/accounts', { name: 'Compte événements' })).body;
    const opp = (
      await t.post('alice', '/api/opportunities', {
        name: 'Affaire événements',
        accountId: acc.id,
        amount: 1,
        expectedCloseOn: plus(8),
        followUp: { dueOn: plus(1), action: 'call' },
      })
    ).body;
    const before = (await t.get('alice', `/api/opportunities/${opp.id}`)).body.lastActivityAt;
    await t.publish('app.tunako.tasks.task.completed', 'urn:tunako:acme:tasks:task:t99', {
      taskUrn: 'urn:tunako:acme:tasks:task:t99',
      title: 'Appeler Nicolas',
      completedBy: 'alice',
      sourceUrn: opp.urn,
      refs: [],
    });
    await t.publish('app.tunako.drive.file.created', 'urn:tunako:acme:drive:file:f1', {
      fileUrn: 'urn:tunako:acme:drive:file:f1',
      name: 'Plan atelier.pdf',
      ownerId: 'alice',
      mimeType: 'application/pdf',
      size: 10,
      folderUrn: opp.driveFolderUrn,
      refs: [],
    });
    await t.drained();
    const tl = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(opp.urn)}`);
    expect(tl.body.items.map((i: any) => i.title)).toEqual(
      expect.arrayContaining(['Tâche terminée', 'Fichier ajouté : Plan atelier.pdf']),
    );
    expect(tl.body.items.find((i: any) => i.kind === 'document').subjectUrn).toBe(
      'urn:tunako:acme:drive:file:f1',
    );
    const after = (await t.get('alice', `/api/opportunities/${opp.id}`)).body.lastActivityAt;
    expect(Date.parse(after)).toBeGreaterThanOrEqual(Date.parse(before));
    const accTl = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(acc.urn)}&kinds=task`);
    expect(accTl.body.items).toHaveLength(1);
  });

  it('asks the public register on demand, proposes field by field, and writes only what is ticked', async () => {
    const siren = sirenOf(55);
    const a = (
      await t.post('alice', '/api/accounts', { name: 'Verdier Menuiserie', siren, address: { city: 'Lyon' } })
    ).body;
    t.fakes.register.handler = ({ path, query }) =>
      path === '/search' && query.get('q') === siren
        ? {
            status: 200,
            body: {
              results: [
                {
                  siren,
                  nom_complet: 'VERDIER MENUISERIES SAS',
                  nature_juridique: '5710',
                  activite_principale: '16.23Z',
                  siege: {
                    numero_voie: '4',
                    type_voie: 'RUE',
                    libelle_voie: 'DU BOIS',
                    code_postal: '69100',
                    libelle_commune: 'VILLEURBANNE',
                  },
                },
              ],
            },
          }
        : path === '/search'
          ? { status: 200, body: { results: [] } }
          : undefined;
    expect((await t.post('alice', `/api/accounts/${a.id}/enrichment`)).body.code).toBe('no-connector');
    expect(
      (
        await t.put('root', '/api/admin/connectors/company-register', {
          enabled: true,
          provider: 'custom',
          baseUrl: 'http://example.com',
        })
      ).status,
    ).toBe(400);
    const set = await t.put('root', '/api/admin/connectors/company-register', {
      enabled: true,
      provider: 'custom',
      baseUrl: t.fakes.register.url,
    });
    expect(set.body).toMatchObject({
      enabled: true,
      provider: 'custom',
      baseUrl: t.fakes.register.url,
      apiKeySet: false,
    });
    expect((await t.get('alice', '/api/config')).body.connectors.companyRegister).toBe(true);
    const plain = (await t.post('alice', '/api/accounts', { name: 'Sans SIREN' })).body;
    expect((await t.post('alice', `/api/accounts/${plain.id}/enrichment`)).body.code).toBe('no-siren');
    const unknown = (await t.post('alice', '/api/accounts', { name: 'Inconnue', siren: sirenOf(56) })).body;
    expect((await t.post('alice', `/api/accounts/${unknown.id}/enrichment`)).status).toBe(404);
    expect((await t.post('dan', `/api/accounts/${a.id}/enrichment`)).status).toBe(403);
    const p = await t.post('alice', `/api/accounts/${a.id}/enrichment`);
    expect(p.status).toBe(200);
    expect(p.body.fields.map((f: any) => f.field)).toEqual([
      'name',
      'legalForm',
      'address',
      'sector',
      'vatNumber',
    ]);
    expect(p.body.fields[0]).toMatchObject({
      current: 'Verdier Menuiserie',
      proposed: 'VERDIER MENUISERIES SAS',
    });
    expect(p.body.fields[2].proposed).toMatchObject({
      line1: '4 RUE DU BOIS',
      postalCode: '69100',
      city: 'VILLEURBANNE',
      country: 'FR',
    });
    expect(p.body.source.url).toContain('/search?q=');
    expect((await t.get('alice', `/api/accounts/${a.id}`)).body.name).toBe('Verdier Menuiserie');
    expect(
      (await t.post('alice', `/api/accounts/${a.id}/enrichment/apply`, { fields: ['unproposed'] })).status,
    ).toBe(400);
    const applied = await t.post('alice', `/api/accounts/${a.id}/enrichment/apply`, {
      fields: ['name', 'sector'],
    });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({
      name: 'VERDIER MENUISERIES SAS',
      sector: '16.23Z',
      legalForm: null,
    });
    expect(applied.body.address.city).toBe('Lyon');
    const audit = await t.get('root', '/api/admin/audit?type=enrichment.applied');
    expect(audit.body.items[0].detail).toMatchObject({
      fields: ['name', 'sector'],
      old: { name: 'Verdier Menuiserie' },
    });
    expect(
      (await t.post('alice', `/api/accounts/${a.id}/enrichment/apply`, { fields: ['legalForm'] })).status,
    ).toBe(409);
    t.fakes.register.offline = true;
    const down = await t.post('alice', `/api/accounts/${a.id}/enrichment`);
    expect(down.status).toBe(502);
    t.fakes.register.offline = false;
    expect((await t.post('root', '/api/admin/connectors/company-register/test')).body).toMatchObject({
      ok: false,
    });
  });
});
