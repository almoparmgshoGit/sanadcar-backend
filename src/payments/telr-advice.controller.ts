import { Body, Controller, HttpCode, Injectable, Logger, Post } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../common/auth/decorators.js';
import { PaymentsService } from './payments.service.js';

/** Telr's transaction advice fields are short strings; anything else is dropped. */
function pickFields(body: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!body || typeof body !== 'object') return out;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (/^(tran|card|bill)_[a-z0-9_]{1,30}$/.test(k) && typeof v === 'string' && v.length <= 500) out[k] = v;
  }
  return out;
}

/**
 * Telr "Transaction advice" (webhook): form-encoded POST from Telr after each transaction.
 * Only a trigger — the outcome is always read back from Telr's API — so a forged call can't mark anything paid.
 * Telr retries 3 times unless it gets HTTP 200.
 */
@Public()
@Controller('payments/telr')
export class TelrAdviceController {
  constructor(private readonly payments: PaymentsService) {}

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('advice')
  @HttpCode(200)
  async advice(@Body() body: unknown) {
    await this.payments.handleAdvice(pickFields(body));
    return 'OK';
  }
}

/** Safety net: settles Telr payments whose customer never came back and whose webhook was missed. */
@Injectable()
export class PaymentsReconciler {
  private readonly logger = new Logger(PaymentsReconciler.name);
  private running = false;

  constructor(private readonly payments: PaymentsService) {}

  @Cron('0 */5 * * * *', { name: 'telr-reconcile' })
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.payments.reconcilePending();
      if (n) this.logger.log(`Reconciled ${n} pending gateway payment(s)`);
    } catch (error) {
      this.logger.error('Gateway reconciliation failed', error instanceof Error ? error.stack : undefined);
    } finally {
      this.running = false;
    }
  }
}
