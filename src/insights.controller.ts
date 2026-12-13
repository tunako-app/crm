import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import type { Response } from 'express';
import { Accounts } from './accounts.service';
import { Billing } from './billing.service';
import { Catalog } from './catalog';
import { Exports } from './export.service';
import { Imports } from './imports.service';
import { Reports } from './reports.service';
import { Todo } from './todo.service';
import { asBody, bad } from './util';
import { Views } from './views.service';

type Q = Record<string, string | undefined>;

/** The dashboard and reports, imports and exports, the lists the screens read, and Home's to-do. */
@Controller()
export class InsightsController {
  constructor(
    private readonly reports: Reports,
    private readonly imports: Imports,
    private readonly exports: Exports,
    private readonly catalog: Catalog,
    private readonly billing: Billing,
    private readonly todo: Todo,
    private readonly views: Views,
    private readonly accounts: Accounts,
  ) {}

  // ---- configuration lists ----

  @Get('pipelines')
  pipelines() {
    return this.catalog.pipelines();
  }

  @Get('reasons')
  reasons() {
    return this.catalog.reasons();
  }

  @Get('custom-fields')
  customFields(@Query('object') object?: string) {
    return this.catalog.customFields(object);
  }

  // ---- dashboard and reports ----

  @Get('dashboard')
  dashboard(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.reports.dashboard(u.id, q);
  }

  /** A report as JSON, or as CSV when the caller asks for `text/csv`. */
  private reply<T>(res: Response, accept: string | undefined, data: T, csv: (d: T) => string): T | undefined {
    if (!accept?.includes('text/csv')) return data;
    res.type('text/csv').send(`﻿${csv(data)}\n`);
    return undefined;
  }

  @Get('reports/summary')
  async summary(
    @CurrentUser() u: AuthUser,
    @Query() q: Q,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.reply(res, accept, await this.reports.summary(u.id, q), (d) => this.reports.summaryCsv(d));
  }

  @Get('reports/forecast')
  async forecast(
    @CurrentUser() u: AuthUser,
    @Query() q: Q,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.reply(res, accept, await this.reports.forecast(u.id, q), (d) => this.reports.forecastCsv(d));
  }

  @Get('reports/sales')
  async sales(
    @CurrentUser() u: AuthUser,
    @Query() q: Q,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.reply(res, accept, await this.reports.sales(u.id, q), (d) => this.reports.salesCsv(d));
  }

  @Get('reports/loss-reasons')
  async loss(
    @CurrentUser() u: AuthUser,
    @Query() q: Q,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.reply(res, accept, await this.reports.lossReasons(u.id, q), (d) => this.reports.lossCsv(d));
  }

  @Get('reports/conversion')
  async conversion(
    @CurrentUser() u: AuthUser,
    @Query() q: Q,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.reply(res, accept, await this.reports.conversion(u.id, q), (d) =>
      this.reports.conversionCsv(d),
    );
  }

  // ---- import and export ----

  @Get('imports')
  listImports(@CurrentUser() u: AuthUser) {
    return this.imports.list(u.id);
  }

  @Post('imports')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 11 * 1024 * 1024 } }))
  startImport(
    @CurrentUser() u: AuthUser,
    @UploadedFile() file: { originalname: string; buffer: Buffer; size: number } | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.imports.start(u.id, file, body?.type);
  }

  @Get('imports/:id')
  getImport(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.imports.get(u.id, id);
  }

  @Delete('imports/:id')
  @HttpCode(204)
  async cancelImport(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.imports.cancel(u.id, id);
  }

  @Put('imports/:id/mapping')
  setMapping(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.imports.setMapping(u.id, id, asBody(body));
  }

  @Post('imports/:id/duplicates')
  @HttpCode(200)
  findDuplicates(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.imports.findDuplicates(u.id, id);
  }

  @Put('imports/:id/decisions')
  setDecisions(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.imports.setDecisions(u.id, id, asBody(body));
  }

  @Post('imports/:id/run')
  async run(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.imports.run(u.id, auth, id);
    res.status(r.started ? 202 : 200);
    return r.import;
  }

  @Get('imports/:id/errors')
  async errors(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res() res: Response) {
    res.type('text/csv').send(`﻿${await this.imports.errors(u.id, id)}`);
  }

  @Get('export/:object')
  async export(
    @CurrentUser() u: AuthUser,
    @Param('object') object: string,
    @Query() q: Q,
    @Res() res: Response,
  ) {
    const f = await this.views.merge(u.id, q);
    res
      .type('text/csv')
      .setHeader('Content-Disposition', `attachment; filename="crm-${object}.csv"`)
      .send(await this.exports.csv(u.id, object, f));
  }

  // ---- reconciliation of Invoicerr customers ----

  @Get('invoicerr/customer-matches')
  customerMatches(@CurrentUser() u: AuthUser) {
    return this.billing.customerMatches(u.id);
  }

  @Post('invoicerr/customer-matches/:customerRef/link')
  @HttpCode(200)
  async link(@CurrentUser() u: AuthUser, @Param('customerRef') ref: string, @Body() body: unknown) {
    if (!body) bad('a body is required');
    return this.accounts.get(u.id, await this.billing.linkCustomer(u.id, ref, asBody(body)));
  }

  // ---- Home ----

  @Get('todo')
  todoList(@CurrentUser() u: AuthUser, @Query('limit') limit?: string) {
    return this.todo.list(u.id, Math.min(100, Math.max(1, Number(limit ?? 20) || 20)));
  }
}
