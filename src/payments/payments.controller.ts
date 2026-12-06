import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser, Roles } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { uuidSchema } from '../common/validation.js';
import { PaymentsService } from './payments.service.js';

const METHODS = { applepay: 'APPLEPAY', mada: 'MADA', card: 'CARD', tabby: 'TABBY', wallet: 'WALLET' } as const;

/** No amount field: the server computes it. Max 20 invoices per request (batch abuse). */
const paySchema = z.strictObject({
  invoiceIds: z
    .array(z.uuid())
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate invoice ids'),
  method: z.enum(['applepay', 'mada', 'card', 'tabby', 'wallet']),
  /** Take the wallet balance first and charge only the rest with `method`. */
  useWallet: z.boolean().default(false),
});
type PayDto = z.infer<typeof paySchema>;

@Roles('CUSTOMER', 'TRADER')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /** Requires an `Idempotency-Key: <uuid>` header; retrying with the same key never charges twice. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  @HttpCode(200)
  pay(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body({ schema: paySchema }) dto: PayDto,
  ) {
    const key = uuidSchema.safeParse(idempotencyKey);
    if (!key.success) throw new BadRequestException('Idempotency-Key header must be a UUID');
    return this.payments.pay(user.id, key.data, dto.invoiceIds, METHODS[dto.method], dto.useWallet);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    return this.payments.get(user.id, id);
  }
}
