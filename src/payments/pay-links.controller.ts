import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Public } from '../common/auth/decorators.js';
import { PAY_TOKEN_PATTERN } from '../common/random-codes.js';
import { uuidSchema } from '../common/validation.js';
import { PaymentsService } from './payments.service.js';

const GUEST_METHODS = { applepay: 'APPLEPAY', mada: 'MADA', card: 'CARD', tabby: 'TABBY' } as const;

const guestPaySchema = z.strictObject({ method: z.enum(['applepay', 'mada', 'card', 'tabby']) });
const verifySchema = z.strictObject({ abandon: z.boolean().default(false) });
type GuestPayDto = z.infer<typeof guestPaySchema>;

/** A malformed token is a 404 like an unknown one (nothing tells a guess apart from an expired link). */
function checkToken(token: string) {
  if (!PAY_TOKEN_PATTERN.test(token)) throw new NotFoundException('Payment link not found');
  return token;
}

/**
 * Public payment links of guest invoices (customers with no Sanad Car account). The link's 32-byte random
 * secret is the only credential: it shows and pays that one invoice, nothing else. Tightly rate-limited.
 */
@Public()
@Controller('pay-links')
export class PayLinksController {
  constructor(private readonly payments: PaymentsService) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get(':token')
  get(@Param('token') token: string) {
    return this.payments.guestInvoice(checkToken(token));
  }

  /** Requires an `Idempotency-Key: <uuid>` header; retrying with the same key never charges twice. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token/pay')
  @HttpCode(200)
  pay(
    @Param('token') token: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body({ schema: guestPaySchema }) dto: GuestPayDto,
  ) {
    const key = uuidSchema.safeParse(idempotencyKey);
    if (!key.success) throw new BadRequestException('Idempotency-Key header must be a UUID');
    return this.payments.payGuest(checkToken(token), key.data, GUEST_METHODS[dto.method]);
  }

  /** Back from Telr's page: the outcome is read from Telr, never from the browser. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':token/verify')
  @HttpCode(200)
  verify(@Param('token') token: string, @Body({ schema: verifySchema }) dto: z.infer<typeof verifySchema>) {
    return this.payments.verifyGuest(checkToken(token), dto.abandon);
  }
}
