import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Access } from './access';
import { Accounts } from './accounts.service';
import { Activities } from './activities.service';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { Audit } from './audit';
import { Billing } from './billing.service';
import { Catalog } from './catalog';
import { ChatClient } from './clients/chat';
import { DriveClient } from './clients/drive';
import { Peers } from './clients/http';
import { IdClient } from './clients/id';
import { InvoicerrClient } from './clients/invoicerr';
import { MailClient } from './clients/mail';
import { RegisterClient } from './clients/register';
import { SignClient } from './clients/sign';
import { TasksClient } from './clients/tasks';
import { Clock } from './clock';
import { CrmConfig } from './config.service';
import { InboundConsumers } from './consumers';
import { Contacts } from './contacts.service';
import { DealsController } from './deals.controller';
import { Duplicates } from './duplicates';
import { Enrichment } from './enrichment.service';
import { Exports } from './export.service';
import { PeerExceptionFilter } from './filters';
import { Imports } from './imports.service';
import { InsightsController } from './insights.controller';
import { Leads } from './leads.service';
import { Names } from './names';
import { NamesInterceptor } from './names.interceptor';
import { Opportunities } from './opportunities.service';
import { RecordsController } from './records.controller';
import { Reports } from './reports.service';
import { Search } from './search.service';
import { Settings } from './settings';
import { Timeline } from './timeline.service';
import { Todo } from './todo.service';
import { Urns } from './urns';
import { Views } from './views.service';

@Module({
  controllers: [RecordsController, DealsController, InsightsController, AdminController],
  providers: [
    { provide: APP_FILTER, useClass: PeerExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: NamesInterceptor },
    Clock,
    Urns,
    Names,
    Audit,
    Settings,
    Access,
    Catalog,
    Peers,
    TasksClient,
    DriveClient,
    MailClient,
    SignClient,
    ChatClient,
    IdClient,
    InvoicerrClient,
    RegisterClient,
    Duplicates,
    Activities,
    Accounts,
    Contacts,
    Billing,
    Opportunities,
    Leads,
    Timeline,
    Reports,
    Imports,
    Exports,
    Views,
    Search,
    Todo,
    Enrichment,
    CrmConfig,
    AdminService,
    InboundConsumers,
  ],
  exports: [Clock, Access, Settings, Catalog, Billing, Peers],
})
export class CrmModule {}
