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
import { Access } from './access';
import { AdminService } from './admin.service';
import { asBody } from './util';

type Q = Record<string, string | undefined>;

/**
 * `/api/admin`: the settings, the pipelines, the reasons, the custom fields, the groups, the hand-overs, the
 * connectors and the journal. Everything here needs the CRM `admin` role except the hand-overs (a manager's).
 */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly access: Access,
  ) {}

  private async only(u: AuthUser, role: 'admin' | 'manager' = 'admin') {
    await this.access.requireRole(u.id, role);
  }

  @Get('settings')
  async settings(@CurrentUser() u: AuthUser) {
    await this.only(u);
    return this.admin.getSettings();
  }

  @Put('settings')
  async setSettings(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Body() body: unknown,
  ) {
    await this.only(u);
    return this.admin.setSettings(u.id, auth, asBody(body));
  }

  @Post('pipelines')
  async createPipeline(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    await this.only(u);
    return this.admin.createPipeline(u.id, asBody(body));
  }

  @Put('pipelines/:id')
  async replacePipeline(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('moveTo') moveTo: string | undefined,
    @Body() body: unknown,
  ) {
    await this.only(u);
    return this.admin.replacePipeline(u.id, id, moveTo, asBody(body));
  }

  @Delete('pipelines/:id')
  @HttpCode(204)
  async deletePipeline(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.only(u);
    await this.admin.deletePipeline(u.id, id);
  }

  @Put('reasons')
  async setReasons(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    await this.only(u);
    return this.admin.setReasons(u.id, asBody(body));
  }

  @Post('custom-fields')
  async createField(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    await this.only(u);
    return this.admin.createField(u.id, asBody(body));
  }

  @Patch('custom-fields/:id')
  async updateField(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.only(u);
    return this.admin.updateField(u.id, id, asBody(body));
  }

  @Delete('custom-fields/:id')
  @HttpCode(204)
  async deleteField(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.only(u);
    await this.admin.deleteField(u.id, id);
  }

  @Get('teams')
  async teams(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string) {
    await this.only(u);
    return this.admin.listTeams(auth);
  }

  @Put('teams/:teamId')
  async setTeam(
    @CurrentUser() u: AuthUser,
    @Headers('authorization') auth: string,
    @Param('teamId') teamId: string,
    @Body() body: unknown,
  ) {
    await this.only(u);
    return this.admin.setTeam(u.id, auth, teamId, asBody(body));
  }

  @Get('reassignments')
  async reassignments(@CurrentUser() u: AuthUser, @Query() q: Q) {
    await this.only(u, 'manager');
    return this.admin.listReassignments(q);
  }

  @Post('reassignments')
  async reassign(@CurrentUser() u: AuthUser, @Headers('authorization') auth: string, @Body() body: unknown) {
    await this.only(u, 'manager');
    return this.admin.reassign(u.id, auth, asBody(body));
  }

  @Get('connectors/invoicerr')
  async invoicerr(@CurrentUser() u: AuthUser) {
    await this.only(u);
    return this.admin.getInvoicerr();
  }

  @Put('connectors/invoicerr')
  async setInvoicerr(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    await this.only(u);
    return this.admin.setInvoicerr(u.id, asBody(body));
  }

  @Post('connectors/invoicerr/test')
  @HttpCode(200)
  async testInvoicerr(@CurrentUser() u: AuthUser) {
    await this.only(u);
    return this.admin.testInvoicerr();
  }

  @Get('connectors/company-register')
  async register(@CurrentUser() u: AuthUser) {
    await this.only(u);
    return this.admin.getRegister();
  }

  @Put('connectors/company-register')
  async setRegister(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    await this.only(u);
    return this.admin.setRegister(u.id, asBody(body));
  }

  @Post('connectors/company-register/test')
  @HttpCode(200)
  async testRegister(@CurrentUser() u: AuthUser) {
    await this.only(u);
    return this.admin.testRegister();
  }

  @Get('audit')
  async audit(@CurrentUser() u: AuthUser, @Query() q: Q) {
    await this.only(u);
    return this.admin.listAudit(q);
  }
}
