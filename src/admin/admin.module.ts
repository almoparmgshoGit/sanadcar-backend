import { PaymentsModule } from '../payments/payments.module.js';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PayoutsModule } from '../payouts/payouts.module.js';
import { ReviewsModule } from '../reviews/reviews.module.js';
import { ShopsModule } from '../shops/shops.module.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { AdminAuthService } from './admin-auth.service.js';
import { AdminController } from './admin.controller.js';
import { AdminDataService } from './admin-data.service.js';
import { AdminEditController } from './admin-edit.controller.js';
import { AdminEditService } from './admin-edit.service.js';
import { AdminManageController } from './admin-manage.controller.js';
import { AdminManageService } from './admin-manage.service.js';
import { AdminStatsService } from './admin-stats.service.js';
import { AuditService } from './audit.service.js';

@Module({
  imports: [AuthModule, ShopsModule, PayoutsModule, ReviewsModule, PaymentsModule],
  controllers: [AdminAuthController, AdminController, AdminManageController, AdminEditController],
  providers: [AdminAuthService, AdminDataService, AdminManageService, AdminEditService, AdminStatsService, AuditService],
})
export class AdminModule {}
