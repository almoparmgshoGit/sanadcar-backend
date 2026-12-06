import { Controller, Get, Global, Module, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { WalletService } from './wallet.service.js';

const pageSchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(500).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});

@Controller('me/wallet')
class WalletController {
  constructor(private readonly wallet: WalletService) {}

  /** Balance + ledger of the signed-in user. Halalas. */
  @Get()
  get(@CurrentUser() user: AuthUser, @Query({ schema: pageSchema }) q: z.infer<typeof pageSchema>) {
    return this.wallet.forUser(user.id, q.page, q.limit);
  }
}

@Global()
@Module({
  controllers: [WalletController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletModule {}
