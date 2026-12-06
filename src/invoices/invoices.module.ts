import { Module } from '@nestjs/common';
import { InvoicesController, TraderInvoicesController } from './invoices.controller.js';
import { InvoicesService } from './invoices.service.js';

@Module({
  controllers: [InvoicesController, TraderInvoicesController],
  providers: [InvoicesService],
})
export class InvoicesModule {}
