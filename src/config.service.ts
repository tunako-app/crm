import { Injectable } from '@nestjs/common';
import { Access } from './access';
import { Catalog } from './catalog';
import { Peers } from './clients/http';
import { IdClient } from './clients/id';
import { InvoicerrClient } from './clients/invoicerr';
import { RegisterClient } from './clients/register';
import { Settings } from './settings';

/** `GET /api/config`: what the screens need in one call, so the board and the forms make no second one. */
@Injectable()
export class CrmConfig {
  constructor(
    private readonly access: Access,
    private readonly catalog: Catalog,
    private readonly settings: Settings,
    private readonly invoicerr: InvoicerrClient,
    private readonly register: RegisterClient,
    private readonly id: IdClient,
    private readonly peers: Peers,
  ) {}

  async get(userId: string, auth: string) {
    const [role, teams, pipelines, reasons, customFields, s, inv, reg] = await Promise.all([
      this.access.roleOf(userId),
      this.access.teamsOf(userId),
      this.catalog.pipelines(),
      this.catalog.reasons(),
      this.catalog.customFields(),
      this.settings.admin(),
      this.invoicerr.conn(),
      this.register.configured(),
    ]);
    const named = await Promise.all(
      teams.map(async (t) => ({
        id: t.id,
        name: (await this.id.team(auth, t.id).catch(() => null))?.name ?? t.id,
        role: t.role,
      })),
    );
    return {
      role,
      teams: named,
      pipelines,
      reasons,
      customFields,
      requireFollowUp: s.requireFollowUp,
      unpaidBanner: s.invoicerr.unpaidBanner,
      connectors: { invoicerr: inv !== null, companyRegister: reg },
      apps: {
        mail: this.peers.on('mail'),
        tasks: this.peers.on('tasks'),
        sign: this.peers.on('sign'),
        chat: this.peers.on('chat'),
        docs: this.peers.on('docs'),
        drive: this.peers.on('drive'),
      },
    };
  }
}
