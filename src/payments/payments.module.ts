import { Module } from '@nestjs/common';
import { PaymentGateway } from './payment-gateway.js';
import { PayLinksController } from './pay-links.controller.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

@Module({
  controllers: [PaymentsController, PayLinksController],
  providers: [PaymentsService, PaymentGateway],
})
export class PaymentsModule {}
