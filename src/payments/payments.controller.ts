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
  /** Where the customer pays: the website (Telr hosted page) or the app (Telr native SDK). */
  channel: z.enum(['web', 'app']).default('app'),
  /** App only: the build includes the Telr native SDK (false → the hosted page in an in-app browser). */
  sdk: z.boolean().default(true),
});
type PayDto = z.infer<typeof paySchema>;

const verifySchema = z.strictObject({
  /** The customer closed or cancelled Telr's page / SDK: give the order up if Telr still has it open. */
  abandon: z.boolean().default(false),
});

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
    return this.payments.pay(user.id, key.data, dto.invoiceIds, METHODS[dto.method], dto.useWallet, dto.channel, dto.sdk);
  }

  /** Back from Telr's page or SDK: the server reads the outcome from Telr (the client's word is never used). */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':id/verify')
  @HttpCode(200)
  verify(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: verifySchema }) dto: z.infer<typeof verifySchema>,
  ) {
    return this.payments.verify(user.id, id, dto.abandon);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    return this.payments.get(user.id, id);
  }
}
