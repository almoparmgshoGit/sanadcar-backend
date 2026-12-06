import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ShopActivityInterceptor } from './common/http/shop-activity.interceptor.js';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthGuard } from './auth/auth.guard.js';
import { AdminModule } from './admin/admin.module.js';
import { AuthModule } from './auth/auth.module.js';
import { CategoriesController } from './categories/categories.controller.js';
import { AllExceptionsFilter } from './common/http/all-exceptions.filter.js';
import { validateEnv } from './config/env.js';
import { FilesModule } from './files/files.module.js';
import { HealthController } from './health.controller.js';
import { InvoicesModule } from './invoices/invoices.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { PayoutsModule } from './payouts/payouts.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { ShopsModule } from './shops/shops.module.js';
import { ContentModule } from './content/content.module.js';
import { UsersModule } from './users/users.module.js';
import { MarketplaceModule } from './marketplace/marketplace.module.js';
import { PoliciesModule } from './policies/policies.module.js';
import { WalletModule } from './wallet/wallet.module.js';
import { FinanceModule } from './finance/finance.module.js';
import { BadgesModule } from './badges/badges.module.js';
import { ShopTeamModule } from './shop-team/shop-team.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    // Global per-IP rate limit; sensitive routes set stricter limits with @Throttle().
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 120 }]),
    PrismaModule,
    SettingsModule,
    FilesModule,
    NotificationsModule,
    AuthModule,
    ShopsModule,
    MarketplaceModule,
    InvoicesModule,
    PaymentsModule,
    ReviewsModule,
    PayoutsModule,
    AdminModule,
    JobsModule,
    UsersModule,
    ContentModule,
    PoliciesModule,
    WalletModule,
    FinanceModule,
    BadgesModule,
    ShopTeamModule,
  ],
  controllers: [HealthController, CategoriesController],
  providers: [
    // Guards run in this order: rate limit first, then authentication/authorization (deny by default).
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: ShopActivityInterceptor },
  ],
})
export class AppModule {}
