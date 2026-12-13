import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { CrmCards } from './cards';
import { CrmModule } from './crm.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'crm',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: CrmCards,
    }),
    CrmModule,
  ],
})
export class AppModule {}
