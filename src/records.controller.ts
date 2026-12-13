import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { type AuthUser, CurrentUser, Db } from '@tunako/nest';
import type { Response } from 'express';
import { Access } from './access';
import { Accounts } from './accounts.service';
import { Activities } from './activities.service';
import { Billing } from './billing.service';
import { IdClient } from './clients/id';
import { CrmConfig } from './config.service';
import { Contacts } from './contacts.service';
import { Duplicates } from './duplicates';
import { Enrichment } from './enrichment.service';
import { Leads } from './leads.service';
import { Opportunities } from './opportunities.service';
import { Search } from './search.service';
import { Timeline } from './timeline.service';
import { asBody, bad } from './util';
import { Views } from './views.service';

type Q = Record<string, string | undefined>;

/** Accounts, contacts, leads, the timeline, saved views and search: the records people work on. */
@Controller()
export class RecordsController {
  constructor(
    private readonly cfg: CrmConfig,
    private readonly search: Search,
    private readonly duplicates: Duplicates,
    private readonly accounts: Accounts,
    private readonly contacts: Contacts,
    private readonly leads: Leads,
    private readonly opportunities: Opportunities,
    private readonly billing: Billing,
    private readonly enrichment: Enrichment,
    private readonly timeline: Timeline,
    private readonly activities: Activities,
    private readonly views: Views,
    private readonly id: IdClient,
    private readonly db: Db,
    private readonly access: Access,
  ) {}

  @Get('config')
  config(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string) {
    return this.cfg.get(u.id, auth);
  }

  @Get('search')
  find(@CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('limit') limit?: string) {
    return this.search.find(u.id, q, limit);
  }

  @Post('duplicates/check')
  @HttpCode(200)
  async check(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const b = asBody(body);
    if (b.object === 'account')
      return this.duplicates.forAccount(u.id, {
        name: typeof b.name === 'string' ? b.name : undefined,
        siren: typeof b.siren === 'string' ? b.siren : null,
        vatNumber: typeof b.vatNumber === 'string' ? b.vatNumber : null,
        excludeId: typeof b.excludeId === 'string' ? b.excludeId : undefined,
      });
    if (b.object === 'contact')
      return this.duplicates.forContact(u.id, {
        emails: Array.isArray(b.emails) ? (b.emails as string[]) : [],
        excludeId: typeof b.excludeId === 'string' ? b.excludeId : undefined,
      });
    return bad('object must be account or contact');
  }

  // ---- accounts ----

  @Get('accounts')
  async listAccounts(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.accounts.list(u.id, await this.views.merge(u.id, q));
  }

  @Post('accounts')
  async createAccount(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Body() body: unknown,
  ) {
    const b = asBody(body);
    const { row, after } = await this.accounts.create(u.id, b);
    await after.run();
    if (b.createInvoicerrCustomer === true) await this.billing.ensureCustomer(auth, row.id);
    return this.accounts.get(u.id, row.id);
  }

  @Get('accounts/:id')
  getAccount(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.accounts.get(u.id, id);
  }

  @Patch('accounts/:id')
  async updateAccount(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.accounts.update(u.id, id, asBody(body));
    return this.accounts.get(u.id, id);
  }

  @Delete('accounts/:id')
  @HttpCode(204)
  async deleteAccount(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.accounts.remove(u.id, id, (a) => this.billing.hasInvoices(a));
  }

  @Post('accounts/:id/duplicate-dismissals')
  @HttpCode(204)
  async dismissDuplicate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.accounts.dismiss(u.id, id, asBody(body).otherId);
  }

  @Get('accounts/:id/shares')
  shares(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.accounts.shares(u.id, id);
  }

  @Put('accounts/:id/shares')
  setShares(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.accounts.setShares(u.id, id, body, async (kind, subject) => {
      if (kind === 'team') return (await this.id.team(auth, subject).catch(() => null)) !== null;
      return (await this.id.userName(auth, subject)) !== null;
    });
  }

  @Get('accounts/:id/billing')
  billingPanel(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('refresh') refresh?: string) {
    return this.billing.panel(u.id, id, refresh === 'true');
  }

  @Post('accounts/:id/invoicerr-customer')
  @HttpCode(200)
  invoicerrCustomer(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.billing.customerFor(u.id, id, body ? asBody(body) : {});
  }

  @Post('accounts/:id/enrichment')
  @HttpCode(200)
  propose(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.enrichment.propose(u.id, id);
  }

  @Post('accounts/:id/enrichment/apply')
  @HttpCode(200)
  apply(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.enrichment.apply(u.id, id, asBody(body));
  }

  // ---- contacts ----

  @Get('contacts')
  async listContacts(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.contacts.list(u.id, await this.views.merge(u.id, q));
  }

  @Post('contacts')
  async createContact(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Body() body: unknown,
  ) {
    const { row, after } = await this.contacts.create(u.id, asBody(body), (o, t) =>
      this.accounts.resolveTeam(u.id, o, t),
    );
    await after.run();
    const account = row.account_id ? await this.accounts.row(row.account_id) : null;
    await this.contacts.mirror(auth, row, account?.name ?? null);
    return this.contacts.get(u.id, row.id);
  }

  @Get('contacts/:id')
  getContact(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.contacts.get(u.id, id);
  }

  @Patch('contacts/:id')
  async updateContact(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const row = await this.contacts.update(u.id, id, asBody(body));
    const account = row.account_id ? await this.accounts.row(row.account_id) : null;
    await this.contacts.mirror(auth, row, account?.name ?? null);
    return this.contacts.get(u.id, id);
  }

  @Delete('contacts/:id')
  @HttpCode(204)
  async deleteContact(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
  ) {
    await this.contacts.remove(u.id, auth, id);
  }

  @Get('contacts/:id/export')
  exportContact(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.contacts.exportData(u.id, id);
  }

  @Get('tags')
  async tags(@CurrentUser() u: AuthUser, @Query('object') object?: string) {
    if (object !== 'account' && object !== 'contact') bad('object must be account or contact');
    const ids = await this.access.viewableIds(u.id, object as 'account');
    const { rows } = await this.db.query<{ tag: string; count: string }>(
      `SELECT t AS tag, count(*) AS count FROM ${object}s, unnest(tags) AS t WHERE id = ANY($1) GROUP BY t ORDER BY count(*) DESC, t`,
      [ids],
    );
    return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
  }

  // ---- saved views ----

  @Get('views')
  listViews(@CurrentUser() u: AuthUser, @Query('object') object?: string) {
    return this.views.list(u.id, object);
  }

  @Post('views')
  createView(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.views.create(u.id, asBody(body));
  }

  @Patch('views/:id')
  updateView(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.views.update(u.id, id, asBody(body));
  }

  @Delete('views/:id')
  @HttpCode(204)
  async deleteView(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.views.remove(u.id, id);
  }

  // ---- leads ----

  @Get('leads')
  listLeads(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.leads.list(u.id, q);
  }

  @Post('leads')
  async createLead(
    @CurrentUser() u: AuthUser,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    const r = await this.leads.create(u.id, u.kind === 'service', asBody(body));
    if (r.lead) {
      res.status(201);
      return this.leads.out(r.lead);
    }
    res.status(200);
    if (r.contact) return this.contacts.get(u.id, (r.existing as { id: string }).id);
    return this.leads.out(r.existing as never);
  }

  @Get('leads/:id')
  getLead(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.leads.get(u.id, id);
  }

  @Patch('leads/:id')
  async updateLead(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.leads.out(await this.leads.update(u.id, id, asBody(body)));
  }

  @Post('leads/:id/qualify')
  @HttpCode(200)
  async qualify(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const made = await this.leads.qualify(u.id, auth, id, asBody(body));
    return {
      lead: await this.leads.get(u.id, id),
      account: await this.accounts.get(u.id, made.account.id),
      contact: made.contact ? await this.contacts.get(u.id, made.contact.id) : null,
      opportunity: made.opportunity ? await this.opportunities.get(u.id, made.opportunity.id) : null,
    };
  }

  @Post('leads/:id/dismiss')
  @HttpCode(200)
  dismissLead(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.leads.dismiss(u.id, id, body ? asBody(body).reason : undefined);
  }

  // ---- timeline ----

  @Get('timeline')
  getTimeline(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string, @Query() q: Q) {
    return this.timeline.get(u.id, auth, q);
  }

  @Post('activities')
  async createActivity(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.activities.entry(u.id, await this.activities.create(u.id, asBody(body)));
  }

  @Patch('activities/:id')
  async updateActivity(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.activities.update(u.id, id, asBody(body));
    return this.activities.entry(u.id, id);
  }

  @Delete('activities/:id')
  @HttpCode(204)
  async deleteActivity(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.activities.remove(u.id, id);
  }
}
