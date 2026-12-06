import { Body, Controller, Get, Module, Put, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module.js';
import { AuditService } from '../admin/audit.service.js';
import { safeText } from '../common/validation.js';
import { PayoutsService } from './payouts.service.js';
import { CurrentShop, ShopAccess, ShopActivity, type ShopActor } from '../common/auth/shop.js';

const bankAccountSchema = z.strictObject({
  iban: z.string().min(15).max(40),
  accountHolder: safeText(3, 80),
  /** Re-authentication for a money-routing change. */
  password: z.string().min(1).max(128),
});

const revenueQuerySchema = z.strictObject({ period: z.enum(['week', 'month', 'year']).default('month') });

/** The signed-in trader's payout account and payout history. */
@Controller('trader/payouts')
class TraderPayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  @ShopAccess('finance.view')
  @Get()
  get(@CurrentShop() shop: ShopActor) {
    return this.payouts.forTrader(shop.ownerId);
  }

  @ShopAccess('finance.view')
  @Get('revenue')
  revenue(@CurrentShop() shop: ShopActor, @Query({ schema: revenueQuerySchema }) q: z.infer<typeof revenueQuerySchema>) {
    return this.payouts.revenueForTrader(shop.ownerId, q.period);
  }

  // Strict limit: it checks the password (no online guessing through this route).
  @ShopAccess('owner')
  @ShopActivity('bank.update')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Put('bank-account')
  setBankAccount(@CurrentShop() shop: ShopActor, @Body({ schema: bankAccountSchema }) dto: z.infer<typeof bankAccountSchema>) {
    return this.payouts.setBankAccount(shop.ownerId, dto);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [TraderPayoutsController],
  providers: [PayoutsService, AuditService],
  exports: [PayoutsService],
})
export class PayoutsModule {}
