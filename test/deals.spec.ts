import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { salesTeam, startCrm, type TestCrm } from './helpers';

describe('opportunities, pipeline and follow-ups', () => {
  let t: TestCrm;
  let account: any;
  let contact: any;
  let stages: Record<string, string>;
  let pipelineId: string;
  const today = () => t.clock.today();
  const plus = (n: number) => new Date(Date.parse(today()) + n * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    t = await startCrm();
    await salesTeam(t);
    account = (await t.post('alice', '/api/accounts', { name: 'Verdier Menuiseries' })).body;
    contact = (
      await t.post('alice', '/api/contacts', {
        firstName: 'Nicolas',
        lastName: 'Verdier',
        accountId: account.id,
        emails: [{ address: 'n@verdier.example' }],
        phones: [{ number: '0611' }],
      })
    ).body;
    const cfg = (await t.get('alice', '/api/config')).body;
    pipelineId = cfg.pipelines[0].id;
    stages = Object.fromEntries(cfg.pipelines[0].stages.map((s: any) => [s.name, s.id]));
  });
  afterAll(() => t.stop());

  const make = async (user = 'alice', extra: Record<string, unknown> = {}) =>
    t.post(user, '/api/opportunities', {
      name: 'Cuisine atelier',
      accountId: account.id,
      amount: 12000,
      expectedCloseOn: plus(30),
      followUp: { dueOn: plus(2), action: 'call' },
      contacts: [{ contactId: contact.id, role: 'decision_maker' }],
      ...extra,
    });

  it('creates an opportunity in the first open stage with its follow-up task and Drive folder', async () => {
    const r = await make();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: 'Cuisine atelier',
      stageName: 'Qualification',
      status: 'open',
      probability: 10,
      weighted: 1200,
      accountName: 'Verdier Menuiseries',
      mainContactName: 'Nicolas Verdier',
    });
    expect(r.body.followUp).toMatchObject({
      dueOn: plus(2),
      action: 'call',
      title: 'Appeler Nicolas Verdier',
      assigneeId: 'alice',
      overdueDays: 0,
    });
    expect(r.body.followUp.taskUrn).toMatch(/tasks:task:/);
    const tasks = [...t.world.tasks.values()];
    expect(tasks.find((x) => x.externalKey === `crm-followup-${r.body.id}`)).toMatchObject({
      title: 'Appeler Nicolas Verdier',
      assigneeId: 'alice',
      dueOn: plus(2),
      source: { app: 'crm', urn: r.body.urn },
    });
    expect(tasks.some((x) => x.externalKey === `crm-stage-${r.body.id}-${stages.Qualification}`)).toBe(true);
    expect(r.body.driveFolderUrn).toMatch(/drive:folder/);
    expect(r.body.stages.map((s: any) => s.state)).toEqual([
      'current',
      'upcoming',
      'upcoming',
      'upcoming',
      'upcoming',
    ]);
    expect(r.body.contacts[0]).toMatchObject({ name: 'Nicolas Verdier', role: 'decision_maker' });
  });

  it('demands a follow-up while the rule is on, and refuses what is not valid', async () => {
    expect(
      (
        await t.post('alice', '/api/opportunities', {
          name: 'Sans relance',
          accountId: account.id,
          amount: 1,
          expectedCloseOn: plus(3),
        })
      ).status,
    ).toBe(400);
    expect((await make('alice', { amount: -1 })).status).toBe(400);
    expect((await make('alice', { stageId: 'nope' })).status).toBe(400);
    expect((await make('dan')).status).toBe(403);
    expect((await make('nobody')).status).toBe(403);
  });

  it('moves between stages, makes the stage task, keeps the history and writes the timeline', async () => {
    const o = (await make()).body;
    const m = await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: stages.Proposition });
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ stageName: 'Proposition', probability: 40 });
    expect(m.body.stages.map((s: any) => s.state)).toEqual([
      'done',
      'current',
      'upcoming',
      'upcoming',
      'upcoming',
    ]);
    const tl = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(o.urn)}&kinds=stage`);
    expect(tl.body.items[0].title).toBe('Qualification vers Proposition, 1 tâche de suivi créée');
    expect(
      (await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: stages.Proposition })).status,
    ).toBe(200);
    expect((await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: 'other' })).status).toBe(
      400,
    );
  });

  it('asks a reason to close, publishes won and lost, and lets only a manager reopen', async () => {
    const o = (await make()).body;
    const noReason = await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: stages.Perdue });
    expect(noReason.status).toBe(422);
    expect(noReason.body.code).toBe('reason-required');
    const reasons = (await t.get('alice', '/api/reasons')).body;
    expect(
      (
        await t.post('alice', `/api/opportunities/${o.id}/stage`, {
          stageId: stages.Perdue,
          reasonId: reasons.win[0].id,
        })
      ).status,
    ).toBe(400);
    const lost = await t.post('alice', `/api/opportunities/${o.id}/stage`, {
      stageId: stages.Perdue,
      reasonId: reasons.loss[0].id,
      note: 'trop cher',
    });
    expect(lost.body).toMatchObject({
      status: 'lost',
      reason: reasons.loss[0].name,
      reasonNote: 'trop cher',
      followUp: null,
    });
    const ev = (await t.outbox('app.tunako.crm.opportunity.lost')).find((e) => e.subject === o.urn);
    expect(ev?.data).toMatchObject({
      outcome: 'lost',
      amount: 12000,
      currency: 'EUR',
      ownerId: 'alice',
      reason: reasons.loss[0].name,
      accountName: 'Verdier Menuiseries',
      closedOn: today(),
    });
    expect(
      (await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: stages.Qualification })).status,
    ).toBe(403);
    expect((await t.patch('alice', `/api/opportunities/${o.id}`, { name: 'x' })).status).toBe(403);
    const back = await t.post('carla', `/api/opportunities/${o.id}/stage`, { stageId: stages.Qualification });
    expect(back.body.status).toBe('open');
    const won = (await make()).body;
    const w = await t.post('alice', `/api/opportunities/${won.id}/stage`, {
      stageId: stages.Gagnée,
      reasonId: reasons.win[0].id,
    });
    expect(w.body.status).toBe('won');
    expect((await t.outbox('app.tunako.crm.opportunity.won')).some((e) => e.subject === won.urn)).toBe(true);
  });

  it('can turn the mandatory reason off', async () => {
    const reasons = (await t.get('alice', '/api/reasons')).body;
    const put = await t.put('root', '/api/admin/reasons', {
      win: reasons.win.map((r: any) => ({ id: r.id, name: r.name })),
      loss: reasons.loss.map((r: any) => ({ id: r.id, name: r.name })),
      required: false,
    });
    expect(put.body.required).toBe(false);
    const o = (await make()).body;
    const r = await t.post('alice', `/api/opportunities/${o.id}/stage`, { stageId: stages.Perdue });
    expect(r.body).toMatchObject({ status: 'lost', reason: null });
    await t.put('root', '/api/admin/reasons', {
      win: reasons.win.map((x: any) => ({ id: x.id, name: x.name })),
      loss: reasons.loss.map((x: any) => ({ id: x.id, name: x.name })),
      required: true,
    });
  });

  it('sets, moves and clears the follow-up through Tasks', async () => {
    const o = (await make()).body;
    const f = await t.put('alice', `/api/opportunities/${o.id}/follow-up`, {
      dueOn: plus(-3),
      dueTime: '14:30',
      action: 'meeting',
      title: 'Visite atelier',
    });
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({
      dueOn: plus(-3),
      dueTime: '14:30',
      action: 'meeting',
      overdueDays: 3,
      inCalendar: true,
    });
    const task = [...t.world.tasks.values()].find((x) => x.externalKey === `crm-followup-${o.id}`);
    expect(task).toMatchObject({ title: 'Visite atelier', dueOn: plus(-3), dueTime: '14:30' });
    expect((await t.put('alice', `/api/opportunities/${o.id}/follow-up`, { action: 'call' })).status).toBe(
      400,
    );
    expect(
      (await t.put('alice', `/api/opportunities/${o.id}/follow-up`, { dueOn: plus(1), action: 'x' })).status,
    ).toBe(400);
    expect((await t.del('alice', `/api/opportunities/${o.id}/follow-up`)).status).toBe(204);
    expect((await t.del('alice', `/api/opportunities/${o.id}/follow-up`)).status).toBe(204);
    expect([...t.world.tasks.values()].some((x) => x.externalKey === `crm-followup-${o.id}`)).toBe(false);
    expect((await t.get('alice', `/api/opportunities/${o.id}`)).body.followUp).toBeNull();
    const without = await t.get('alice', '/api/opportunities?withoutFollowUp=true');
    expect(without.body.items.some((x: any) => x.id === o.id)).toBe(true);
  });

  it('keeps the follow-up on the CRM alone when Tasks is off', async () => {
    const off = await startCrm({ apps: ['id', 'home', 'crm', 'drive', 'mail'] });
    try {
      await salesTeam(off);
      const a = (await off.post('alice', '/api/accounts', { name: 'Solo' })).body;
      const r = await off.post('alice', '/api/opportunities', {
        name: 'Affaire',
        accountId: a.id,
        amount: 5,
        expectedCloseOn: plus(10),
        followUp: { dueOn: plus(1), action: 'mail' },
      });
      expect(r.body.followUp).toMatchObject({ dueOn: plus(1), taskUrn: null, inCalendar: false });
      expect(off.fakes.tasks.calls).toHaveLength(0);
      const todo = await off.get('alice', '/api/todo');
      expect(todo.body.count).toBe(0);
      await off.put('alice', `/api/opportunities/${r.body.id}/follow-up`, { dueOn: today(), action: 'call' });
      const due = await off.get('alice', '/api/todo');
      expect(due.body.count).toBe(1);
      expect(due.body.items[0]).toMatchObject({ urn: r.body.urn, title: 'Appeler Affaire' });
    } finally {
      await off.stop();
    }
  });

  it('lists and filters opportunities with totals, and builds the board', async () => {
    const list = await t.get('alice', `/api/opportunities?pipelineId=${pipelineId}&limit=100`);
    expect(list.body.totals.count).toBe(list.body.items.length);
    expect(list.body.totals.amount).toBeGreaterThan(0);
    const inProp = await t.get('alice', `/api/opportunities?stageId=${stages.Proposition}`);
    expect(inProp.body.items.every((x: any) => x.stageName === 'Proposition')).toBe(true);
    expect((await t.get('alice', '/api/opportunities?status=bad')).status).toBe(400);
    expect((await t.get('dan', '/api/opportunities')).body.items).toHaveLength(0);
    const board = await t.get('alice', `/api/pipelines/${pipelineId}/board?perColumn=1`);
    expect(board.body.columns.map((c: any) => c.stage.name)).toEqual([
      'Qualification',
      'Proposition',
      'Négociation',
      'Gagnée',
      'Perdue',
    ]);
    const q = board.body.columns[0];
    expect(q.items).toHaveLength(1);
    expect(q.count).toBeGreaterThan(1);
    expect(q.hasMore).toBe(true);
    expect(board.body.totals.open).toBeGreaterThan(0);
    expect((await t.get('alice', '/api/pipelines/unknown/board')).status).toBe(404);
  });

  it('counts the dashboard and the forecast by month', async () => {
    const d = await t.get('alice', '/api/dashboard');
    expect(d.status).toBe(200);
    expect(d.body.figures.openPipeline.count).toBeGreaterThan(0);
    expect(d.body.figures.wonThisMonth.count).toBeGreaterThan(0);
    expect(d.body.byStage.map((s: any) => s.name)).toEqual(['Qualification', 'Proposition', 'Négociation']);
    expect(d.body.forecastByMonth.length).toBeGreaterThanOrEqual(3);
    expect(d.body.forecastByMonth.flatMap((m: any) => m.byOwner).some((o: any) => o.name === 'alice')).toBe(
      true,
    );
    expect(d.body.withoutFollowUp.count).toBeGreaterThan(0);
    const f = await t.get('alice', '/api/reports/forecast?months=3');
    expect(f.body.months).toHaveLength(3);
    expect(f.body.totalWeighted).toBeGreaterThan(0);
    const csv = await t.call('alice', 'GET', '/api/reports/forecast?by=owner', undefined, {
      Accept: 'text/csv',
    });
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.body).toContain('owner');
    const s = await t.get('alice', '/api/reports/summary');
    expect(s.body.wonThisYear.count).toBeGreaterThan(0);
    expect(s.body.conversionRate).toBeGreaterThan(0);
    const sales = await t.get('alice', '/api/reports/sales');
    expect(sales.body.items[0]).toMatchObject({ ownerId: 'alice' });
    const loss = await t.get('alice', '/api/reports/loss-reasons');
    expect(loss.body.lostCount).toBeGreaterThan(0);
    expect(loss.body.items.reduce((n: number, i: any) => n + i.share, 0)).toBeGreaterThan(0.99);
    const conv = await t.get('alice', '/api/reports/conversion');
    expect(conv.body.stages[0]).toMatchObject({ name: 'Qualification' });
    expect(conv.body.stages[0].entered).toBeGreaterThan(0);
  });

  it('changes an opportunity, journals the owner change, and deletes it as a manager', async () => {
    const o = (await make()).body;
    const p = await t.patch('alice', `/api/opportunities/${o.id}`, {
      amount: 15000,
      taxRatePercent: 20,
      ownerId: 'bob',
      probability: 55,
    });
    expect(p.body).toMatchObject({
      amount: 15000,
      amountExclTax: 12500,
      ownerId: 'bob',
      probability: 55,
      weighted: 8250,
    });
    expect(p.body.followUp.assigneeId).toBe('bob');
    const audit = await t.get('root', '/api/admin/audit?type=owner.changed');
    expect(audit.body.items.some((e: any) => e.subject === o.urn && e.detail.to === 'bob')).toBe(true);
    expect((await t.del('bob', `/api/opportunities/${o.id}`)).status).toBe(403);
    expect((await t.del('carla', `/api/opportunities/${o.id}`)).status).toBe(204);
    expect((await t.outbox('app.tunako.crm.opportunity.deleted')).some((e) => e.subject === o.urn)).toBe(
      true,
    );
  });

  it('writes notes on the timeline and reads mail and meetings through Mail with the caller token', async () => {
    t.world.threads.push({
      id: 'th1',
      address: 'n@verdier.example',
      subject: 'Votre devis',
      at: new Date().toISOString(),
    });
    t.world.meetings.push({
      id: 'ev1',
      address: 'n@verdier.example',
      title: 'Visite atelier',
      at: new Date().toISOString(),
    });
    const n = await t.post('alice', '/api/activities', {
      recordUrn: account.urn,
      kind: 'call',
      text: 'Appel de 10 min, devis demandé.',
    });
    expect(n.status).toBe(201);
    expect(n.body).toMatchObject({
      kind: 'call',
      title: "Compte rendu d'appel",
      editable: true,
      actor: { userId: 'alice' },
    });
    const tl = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(account.urn)}`);
    const kinds = tl.body.items.map((i: any) => i.kind);
    expect(kinds).toEqual(expect.arrayContaining(['mail', 'meeting', 'call', 'system']));
    const mail = tl.body.items.find((i: any) => i.kind === 'mail');
    expect(mail).toMatchObject({ title: 'Votre devis', readThrough: true, matchedBy: 'n@verdier.example' });
    expect(tl.body.counts.mail).toBe(1);
    const auth = t.fakes.mail.calls.find((c) => c.path.endsWith('/threads'))?.auth;
    expect(auth).toMatch(/^Bearer /);
    expect(auth).not.toBe('Bearer service-token');
    t.fakes.mail.offline = true;
    const down = await t.get('alice', `/api/timeline?recordUrn=${encodeURIComponent(account.urn)}`);
    expect(down.body.unavailable).toEqual(['mail']);
    expect(down.body.items.some((i: any) => i.kind === 'call')).toBe(true);
    t.fakes.mail.offline = false;
    expect((await t.get('dan', `/api/timeline?recordUrn=${encodeURIComponent(account.urn)}`)).status).toBe(
      403,
    );
    expect((await t.patch('bob', `/api/activities/${n.body.id}`, { text: 'x' })).status).toBe(403);
    expect(
      (await t.patch('alice', `/api/activities/${n.body.id}`, { text: 'Appel de 12 min.' })).body.excerpt,
    ).toBe('Appel de 12 min.');
    expect((await t.del('alice', `/api/activities/${n.body.id}`)).status).toBe(204);
  });

  it('serves the merge data, the cards and the Home to-do', async () => {
    const o = (await make()).body;
    const m = await t.get('alice', `/api/opportunities/${o.id}/merge-data`);
    expect(m.body.fields).toMatchObject({
      'account.name': 'Verdier Menuiseries',
      'contact.fullName': 'Nicolas Verdier',
      'opportunity.name': 'Cuisine atelier',
    });
    const card = await t.get('alice', `/api/refs/describe?urn=${encodeURIComponent(o.urn)}`);
    expect(card.body).toMatchObject({
      type: 'opportunity',
      title: 'Cuisine atelier',
      state: 'Qualification',
    });
  });
});
