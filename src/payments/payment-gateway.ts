import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { PaymentMethod } from '../generated/prisma/client.js';

export type ChargeResult = { ok: true; transactionId: string } | { ok: false; reason: string };

/**
 * Payment provider boundary. Only a MOCK exists until a real gateway (e.g. Moyasar/HyperPay/Tap) is chosen;
 * env validation refuses the mock in production unless ALLOW_MOCK_PROVIDERS=true.
 *
 * When integrating a real provider:
 *  - The amount sent to the provider is the server-computed amount from the DB, never the client's.
 *  - Payment status comes ONLY from the provider (server-to-server verify or a webhook whose signature
 *    is verified, with amount + currency + our payment id re-checked) — never from the mobile app.
 *  - Use our payment id as the provider's idempotency key / reference.
 */
@Injectable()
export class PaymentGateway {
  async charge(input: { paymentId: string; amount: number; method: PaymentMethod }): Promise<ChargeResult> {
    await new Promise((resolve) => setTimeout(resolve, 300));
    // DEMO parity with the mobile app's mock: the credit card method always fails.
    if (input.method === 'CARD') return { ok: false, reason: 'card_declined' };
    return { ok: true, transactionId: `TX-${randomInt(1_000_000, 10_000_000)}` };
  }
}
