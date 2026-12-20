import { Module } from '@nestjs/common';
import { PaymentGateway } from './payment-gateway.js';
import { PayLinksController } from './pay-links.controller.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { PaymentsReconciler, TelrAdviceController } from './telr-advice.controller.js';
import { TelrClient } from './telr.client.js';

@Module({
  // The webhook controller is registered before PaymentsController so "telr/advice" never hits ":id" routes.
  controllers: [TelrAdviceController, PaymentsController, PayLinksController],
  providers: [PaymentsService, PaymentGateway, TelrClient, PaymentsReconciler],
  exports: [PaymentGateway],
})
export class PaymentsModule {}
