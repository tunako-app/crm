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
} from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import { Billing } from './billing.service';
import { Opportunities } from './opportunities.service';
import { asBody } from './util';
import { Views } from './views.service';

type Q = Record<string, string | undefined>;

/** Opportunities: the pipeline board, the working screen, the follow-up, and the quote with Invoicerr and Sign. */
@Controller()
export class DealsController {
  constructor(
    private readonly opportunities: Opportunities,
    private readonly billing: Billing,
    private readonly views: Views,
  ) {}

  @Get('opportunities')
  async list(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.opportunities.list(u.id, await this.views.merge(u.id, q));
  }

  @Post('opportunities')
  async create(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string, @Body() body: unknown) {
    const { row, after } = await this.opportunities.create(u.id, auth, asBody(body));
    await after.run();
    return this.opportunities.get(u.id, row.id);
  }

  @Get('pipelines/:id/board')
  async board(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: Q) {
    return this.opportunities.board(u.id, id, await this.views.merge(u.id, q));
  }

  @Get('opportunities/:id')
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.opportunities.get(u.id, id);
  }

  @Patch('opportunities/:id')
  async update(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    await this.opportunities.update(u.id, auth, id, asBody(body));
    return this.opportunities.get(u.id, id);
  }

  @Delete('opportunities/:id')
  @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string, @Param('id') id: string) {
    await this.opportunities.remove(u.id, auth, id);
  }

  @Post('opportunities/:id/stage')
  @HttpCode(200)
  async move(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const warnings = await this.opportunities.move(u.id, auth, id, asBody(body));
    return this.opportunities.get(u.id, id, warnings);
  }

  @Put('opportunities/:id/contacts')
  async setContacts(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.opportunities.setContacts(u.id, id, body);
    return this.opportunities.get(u.id, id);
  }

  @Put('opportunities/:id/follow-up')
  setFollowUp(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.opportunities.setFollowUp(u.id, auth, id, asBody(body));
  }

  @Delete('opportunities/:id/follow-up')
  @HttpCode(204)
  async clearFollowUp(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
  ) {
    await this.opportunities.clearFollowUp(u.id, auth, id);
  }

  @Get('opportunities/:id/merge-data')
  mergeData(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.opportunities.mergeData(u.id, id);
  }

  @Get('opportunities/:id/quote')
  quotePanel(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.billing.quotePanel(u.id, id);
  }

  @Post('opportunities/:id/quote')
  createQuote(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.billing.createQuote(u.id, auth, id, body ? asBody(body) : {});
  }

  @Post('opportunities/:id/quote/validation')
  @HttpCode(200)
  requestValidation(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.billing.requestValidation(u.id, id, body ? asBody(body) : {});
  }

  @Post('opportunities/:id/quote/validation/decision')
  @HttpCode(200)
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.billing.decide(u.id, id, asBody(body));
  }

  @Post('opportunities/:id/quote/signature')
  sendForSignature(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
  ) {
    return this.billing.sendForSignature(u.id, auth, id);
  }

  @Post('opportunities/:id/deposit-invoice')
  @HttpCode(200)
  async deposit(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const d = await this.billing.deposit(u.id, id);
    return { ref: d.ref, number: d.number, url: d.url, total: d.total, currency: d.currency };
  }
}
