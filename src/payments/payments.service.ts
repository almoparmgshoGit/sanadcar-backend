import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { PaymentMethod } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { randomDigits } from '../common/random-codes.js';
import { WalletService } from '../wallet/wallet.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { PaymentGateway } from './payment-gateway.js';

/** A payment stuck in PENDING longer than this (e.g. crash mid-charge) releases its invoices. */
const STALE_PENDING_MS = 15 * 60 * 1000;

const PAYMENT_SELECT = {
  id: true,
  status: true,
  method: true,
  amount: true,
  transactionId: true,
  failureReason: true,
  walletAmount: true,
  createdAt: true,
  completedAt: true,
  invoices: { select: { id: true } },
} as const;

/**
 * Payments are a strict state machine guarded by atomic DB updates:
 *   invoice UNPAID ──reserve──▶ PROCESSING ──success──▶ PAID
 *                                   └──────failure──────▶ UNPAID
 *  - The amount is the sum of invoice totals read from the DB (no price manipulation).
 *  - Reservation is a single conditional UPDATE: two concurrent payments for the same invoice
 *    cannot both succeed (no race condition / double payment / TOCTOU).
 *  - The Idempotency-Key makes retries safe (no duplicate transactions / replay).
 *  - Invoices must belong to the caller (customerId in the WHERE clause → no IDOR).
 *  - Wallet: the wallet part is debited inside the reservation transaction (user row locked). If the rest
 *    of the payment fails, the same amount is credited back (PAYMENT_REVERSAL) when the payment is finalised.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: PaymentGateway,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly wallet: WalletService,
  ) {}

  /**
   * `method: WALLET` pays everything from the wallet (refused if the balance is short).
   * `useWallet` with another method takes what the wallet has first and charges the rest with `method`.
   */
  async pay(userId: string, idempotencyKey: string, invoiceIds: string[], method: PaymentMethod, useWallet = false) {
    const previous = await this.findByKey(userId, idempotencyKey);
    if (previous) return this.replay(previous, invoiceIds);

    // Methods can be switched off from the dashboard (e.g. a provider outage).
    if (!(await this.settings.isMethodEnabled(method))) throw new BadRequestException('This payment method is currently unavailable');

    await this.releaseStalePayments(userId);

    let paymentId: string;
    let amount: number;
    let walletAmount: number;
    let chargedMethod: PaymentMethod;
    try {
      ({ paymentId, amount, walletAmount, chargedMethod } = await this.prisma.$transaction(async (tx) => {
        const reserved = await tx.invoice.updateMany({
          where: { id: { in: invoiceIds }, customerId: userId, status: 'UNPAID' },
          data: { status: 'PROCESSING' },
        });
        if (reserved.count !== invoiceIds.length) {
          throw new ConflictException('One or more invoices are not payable (already paid, in progress, or not found)');
        }
        const invoices = await tx.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { total: true } });
        const total = invoices.reduce((sum, i) => sum + i.total, 0);

        let fromWallet = 0;
        if (method === 'WALLET' || useWallet) {
          const [{ walletBalance }] = await tx.$queryRaw<{ walletBalance: number }[]>`
            SELECT "walletBalance" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
          const balance = Number(walletBalance);
          if (method === 'WALLET' && balance < total) throw new BadRequestException('Insufficient wallet balance');
          fromWallet = Math.min(balance, total);
        }
        // Fully covered by the wallet → it's a wallet payment whatever method was picked for the rest.
        const finalMethod: PaymentMethod = fromWallet === total ? 'WALLET' : method;
        if (finalMethod === 'WALLET' && total === 0) throw new BadRequestException('Nothing to pay');

        const payment = await tx.payment.create({
          data: { userId, idempotencyKey, method: finalMethod, amount: total, walletAmount: fromWallet },
          select: { id: true },
        });
        await tx.invoice.updateMany({ where: { id: { in: invoiceIds } }, data: { paymentId: payment.id } });
        if (fromWallet > 0) {
          await this.wallet.apply(tx, userId, -fromWallet, { type: 'PAYMENT', paymentId: payment.id });
        }
        return { paymentId: payment.id, amount: total, walletAmount: fromWallet, chargedMethod: finalMethod };
      }));
    } catch (error) {
      // Same Idempotency-Key sent twice concurrently: the loser returns the winner's result.
      if (isUniqueViolation(error)) {
        const winner = await this.findByKey(userId, idempotencyKey);
        if (winner) return this.replay(winner, invoiceIds);
      }
      throw error;
    }

    let result: Awaited<ReturnType<PaymentGateway['charge']>>;
    try {
      // Only the part not covered by the wallet goes to the provider.
      result =
        chargedMethod === 'WALLET'
          ? { ok: true, transactionId: `WL-${randomDigits(12)}` }
          : await this.gateway.charge({ paymentId, amount: amount - walletAmount, method: chargedMethod });
    } catch (error) {
      this.logger.error(`Gateway error for payment ${paymentId}`, error instanceof Error ? error.stack : undefined);
      result = { ok: false, reason: 'gateway_error' };
    }

    await this.finalize(paymentId, result);
    return this.get(userId, paymentId);
  }

  async get(userId: string, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, userId }, select: PAYMENT_SELECT });
    if (!payment) throw new NotFoundException('Payment not found');
    return this.toResponse(payment);
  }

  // ───────────── Internals ─────────────

  private async finalize(paymentId: string, result: Awaited<ReturnType<PaymentGateway['charge']>>) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Only a PENDING payment can be finalised, exactly once.
      const moved = await tx.payment.updateMany({
        where: { id: paymentId, status: 'PENDING' },
        data: result.ok
          ? { status: 'SUCCEEDED', transactionId: result.transactionId, completedAt: now }
          : { status: 'FAILED', failureReason: result.reason, completedAt: now },
      });
      if (moved.count !== 1) return;

      if (!result.ok) {
        await tx.invoice.updateMany({
          where: { paymentId, status: 'PROCESSING' },
          data: { status: 'UNPAID', paymentId: null },
        });
        // Give back the wallet part taken when the payment started (exactly once: guarded by the PENDING move).
        const held = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { userId: true, walletAmount: true } });
        if (held.walletAmount > 0) {
          await this.wallet.apply(tx, held.userId, held.walletAmount, { type: 'PAYMENT_REVERSAL', paymentId });
        }
        return;
      }

      await tx.invoice.updateMany({ where: { paymentId, status: 'PROCESSING' }, data: { status: 'PAID', paidAt: now } });
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: {
          userId: true,
          amount: true,
          user: { select: { name: true } },
          invoices: { select: { id: true, number: true, total: true, shop: { select: { id: true, name: true, ownerId: true } } } },
        },
      });
      await this.notifications.create(
        payment.userId,
        { kind: 'PAID', title: 'تم الدفع بنجاح', body: `${(payment.amount / 100).toFixed(2)} ر.س` },
        tx,
      );
      // The shop owner learns about each paid invoice (the trader's own invoice screen).
      for (const inv of payment.invoices) {
        await this.notifications.notifyShop(
          inv.shop.ownerId,
          'invoices.view',
          {
            kind: 'PAID',
            title: 'تم دفع فاتورة',
            body: `دفع ${payment.user.name} الفاتورة ${inv.number} · ${(inv.total / 100).toFixed(2)} ر.س`,
            target: { traderInvoiceId: inv.id },
          },
          tx,
          { preference: 'notifyPayments' },
        );
      }
      const shops = new Map(payment.invoices.map((i) => [i.shop.id, i.shop.name]));
      for (const [shopId, shopName] of shops) {
        await this.notifications.create(
          payment.userId,
          { kind: 'RATE', title: 'قيّم تجربتك', body: `كيف كانت خدمة ${shopName}؟`, target: { shopId } },
          tx,
        );
      }
    });
  }

  /** Recovers invoices left in PROCESSING by an interrupted payment attempt. */
  private async releaseStalePayments(userId: string) {
    const stale = await this.prisma.payment.findMany({
      where: { userId, status: 'PENDING', createdAt: { lt: new Date(Date.now() - STALE_PENDING_MS) } },
      select: { id: true },
    });
    for (const p of stale) await this.finalize(p.id, { ok: false, reason: 'timeout' });
  }

  private findByKey(userId: string, idempotencyKey: string) {
    return this.prisma.payment.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      select: PAYMENT_SELECT,
    });
  }

  /** A reused Idempotency-Key must describe the same request; otherwise it's a client bug or an attack. */
  private replay(payment: NonNullable<Awaited<ReturnType<PaymentsService['findByKey']>>>, invoiceIds: string[]) {
    const sameInvoices =
      payment.invoices.length === invoiceIds.length && payment.invoices.every((i) => invoiceIds.includes(i.id));
    if (!sameInvoices && payment.status !== 'FAILED') {
      throw new ConflictException('Idempotency-Key was already used for a different request');
    }
    return this.toResponse(payment);
  }

  private toResponse(payment: NonNullable<Awaited<ReturnType<PaymentsService['findByKey']>>>) {
    const { invoices, ...rest } = payment;
    return { ...rest, status: rest.status.toLowerCase(), method: rest.method.toLowerCase(), invoiceIds: invoices.map((i) => i.id) };
  }
}
