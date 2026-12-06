import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { RemindersService } from './reminders.service.js';

/** Background jobs. Safe to run on every instance: each job claims its work atomically in the DB. */
@Module({
  imports: [ScheduleModule.forRoot()],
  providers: [RemindersService],
})
export class JobsModule {}
