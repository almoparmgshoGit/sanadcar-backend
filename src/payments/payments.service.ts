import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { PaymentMethod, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { randomDigits } from '../common/random-codes.js';
import { WalletService } from '../wallet/wallet.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { PaymentGateway, type ChargeResult, type Checkout, type PaymentChannel, type StartInput } from './payment-gateway.js';
import type { TelrCustomer } from './telr.client.js';
import { SHOP_COVER_PHOTO, withShopCover } from '../common/shop-cover.js';

/** Online methods open to a guest (payment link): no wallet (no account). */
export type GuestPaymentMethod = Extract<PaymentMethod, 'APPLEPAY' | 'MADA' | 'CARD' | 'TABBY'>;

/** A payment stuck in PENDING before it reached the gateway (e.g. crash mid-start) releases its invoices after this. */
const STALE_PENDING_MS = 15 * 60 * 1000;
/**
 * A gateway payment Telr still reports as pending after this is given up (Telr orders expire well before:
 * 30 minutes for the Payments API). "Held" (authorised) payments are never given up automatically.
 */
const GATEWAY_EXPIRY_MS = 60 * 60 * 1000;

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
  checkout: true,
  invoices: { select: { id: true } },
} as const satisfies Prisma.PaymentSelect;

const RECONCILE_SELECT = {
  id: true,
  status: true,
  provider: true,
  providerRef: true,
  providerTest: true,
  checkout: true,
  amount: true,
  walletAmount: true,
  createdAt: true,
} as const satisfies Prisma.PaymentSelect;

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
 *  - Telr: the payment stays PENDING while the customer pays on Telr's page / SDK. It is settled only from
 *    Telr's own answer (server-to-server), triggered by the client returning, Telr's webhook, a retry,
 *    or the background reconciliation — whichever comes first; `finalize` runs exactly once.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly webUrl: string | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: PaymentGateway,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly wallet: WalletService,
    config: ConfigService<Env, true>,
  ) {
    const web = config.get('PUBLIC_WEB_URL', { infer: true });
    this.webUrl = web ? web.replace(/\/+$/, '') : null;
  }

  /**
   * `method: WALLET` pays everything from the wallet (refused if the balance is short).
   * `useWallet` with another method takes what the wallet has first and charges the rest with `method`.
   * With Telr the answer is `pending` with a `checkout` (hosted page URL or SDK links) to complete.
   */
  async pay(
    userId: string,
    idempotencyKey: string,
    invoiceIds: string[],
    method: PaymentMethod,
    useWallet = false,
    channel: PaymentChannel = 'app',
    appHasSdk = true,
  ) {
    const previous = await this.findByKey(userId, idempotencyKey);
    if (previous) return this.replay(previous, invoiceIds);

    // Methods can be switched off from the dashboard (e.g. a provider outage).
    if (!(await this.settings.isMethodEnabled(method))) throw new BadRequestException('This payment method is currently unavailable');
    if (method !== 'WALLET') await this.gateway.ensureReady(channel, method, appHasSdk);

    await this.releaseStalePayments({ userId });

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

    if (chargedMethod === 'WALLET') {
      await this.finalize(paymentId, { ok: true, transactionId: `WL-${randomDigits(12)}` });
    } else {
      // Only the part not covered by the wallet goes to the provider.
      const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true, phone: true, governorate: true } });
      await this.startGateway({
        paymentId,
        amount: amount - walletAmount,
        method: chargedMethod,
        channel,
        appHasSdk,
        customer: { name: user.name, email: user.email, phone: `966${user.phone}`, city: user.governorate },
        returnUrl: `${this.webUrl}/pay/return?payment=${paymentId}${channel === 'app' ? '&app=1' : ''}`,
      });
    }
    return this.get(userId, paymentId);
  }

  /**
   * Settles a pending payment from Telr's answer (the client calls this when the customer is back from
   * Telr's page or SDK). Never trusts what the client says about the outcome.
   * `abandon`: the customer closed or cancelled Telr's page / SDK — if Telr still has the order open, it is
   * given up now so the invoices can be paid again (a paid or declined order is settled as Telr says).
   */
  async verify(userId: string, paymentId: string, abandon = false) {
    const owned = await this.prisma.payment.findFirst({ where: { id: paymentId, userId }, select: { id: true } });
    if (!owned) throw new NotFoundException('Payment not found');
    await this.reconcile(paymentId, { giveUpPending: abandon });
    return this.get(userId, paymentId);
  }

  // ───────────── Guest invoices: the public payment link ─────────────

  /**
   * What the payment page shows. The link's secret is the only credential, so this returns just the invoice
   * (shop, items, amounts, status) and the name the shop typed — never the phone or anything else.
   */
  async guestInvoice(token: string) {
    await this.releaseStalePayments({ token });
    const invoice = await this.prisma.invoice.findUnique({
      where: { payToken: token },
      select: {
        number: true,
        status: true,
        car: true,
        carColor: true,
        subtotal: true,
        vat: true,
        vatBps: true,
        total: true,
        dueDate: true,
        issuedAt: true,
        paidAt: true,
        guestName: true,
        shop: { select: { id: true, name: true, photos: SHOP_COVER_PHOTO } },
        items: { orderBy: { sortOrder: 'asc' }, select: { name: true, unitPrice: true, quantity: true, amount: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Payment link not found');
    const { vatBps, guestName, shop, status, ...rest } = invoice;
    const s = await this.settings.get();
    return {
      ...rest,
      customerName: guestName,
      vatPct: vatBps / 100,
      shop: withShopCover(shop),
      status:
        status === 'UNPAID'
          ? invoice.dueDate < new Date()
            ? 'overdue'
            : 'unpaid'
          : status === 'PAID_CASH'
            ? 'paid'
            : status.toLowerCase(),
      paidInCash: status === 'PAID_CASH',
      /** Online methods a guest can use (no wallet: no account). Tabby only through the real gateway. */
      paymentMethods: [
        s.payApplePay && 'applepay',
        s.payMada && 'mada',
        s.payCard && 'card',
        s.payTabby && this.gateway.provider === 'telr' && 'tabby',
      ].filter(Boolean) as string[],
    };
  }

  /**
   * A guest pays the invoice behind a payment link. Same state machine as `pay` (atomic UNPAID → PROCESSING
   * reservation, amount from the DB, Idempotency-Key replays), with no user and no wallet. Always the website.
   */
  async payGuest(token: string, idempotencyKey: string, method: GuestPaymentMethod) {
    const previous = await this.findGuestByKey(idempotencyKey);
    if (previous) return this.replayGuest(previous, token);

    if (!(await this.settings.isMethodEnabled(method))) throw new BadRequestException('This payment method is currently unavailable');
    if (method === 'TABBY' && this.gateway.provider !== 'telr') throw new BadRequestException('This payment method is currently unavailable');
    await this.gateway.ensureReady('web', method);
    await this.releaseStalePayments({ token });

    let paymentId: string;
    let amount: number;
    let invoiceInfo: { guestName: string | null; guestPhone: string | null };
    try {
      ({ paymentId, amount, invoiceInfo } = await this.prisma.$transaction(async (tx) => {
        const invoice = await tx.invoice.findUnique({ where: { payToken: token }, select: { id: true, total: true, guestName: true, guestPhone: true } });
        if (!invoice) throw new NotFoundException('Payment link not found');
        const reserved = await tx.invoice.updateMany({
          where: { id: invoice.id, payToken: token, customerId: null, status: 'UNPAID' },
          data: { status: 'PROCESSING' },
        });
        if (reserved.count !== 1) throw new ConflictException('This invoice is not payable (already paid, in progress, or cancelled)');
        const payment = await tx.payment.create({
          data: { userId: null, idempotencyKey, method, amount: invoice.total, walletAmount: 0 },
          select: { id: true },
        });
        await tx.invoice.update({ where: { id: invoice.id }, data: { paymentId: payment.id } });
        return { paymentId: payment.id, amount: invoice.total, invoiceInfo: { guestName: invoice.guestName, guestPhone: invoice.guestPhone } };
      }));
    } catch (error) {
      // Same Idempotency-Key sent twice concurrently: the loser returns the winner's result.
      if (isUniqueViolation(error)) {
        const winner = await this.findGuestByKey(idempotencyKey);
        if (winner) return this.replayGuest(winner, token);
      }
      throw error;
    }

    await this.startGateway({
      paymentId,
      amount,
      method,
      channel: 'web',
      appHasSdk: false,
      customer: {
        name: invoiceInfo.guestName,
        email: null,
        phone: invoiceInfo.guestPhone ? `966${invoiceInfo.guestPhone}` : null,
        city: null,
      },
      returnUrl: `${this.webUrl}/p/${token}`,
    });
    const payment = await this.prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: PAYMENT_SELECT });
    return this.toGuestResponse(payment);
  }

  /** The guest is back from Telr's page: settle the link's pending payment from Telr's answer. */
  async verifyGuest(token: string, abandon = false) {
    const payments = await this.prisma.payment.findMany({
      where: { userId: null, invoices: { some: { payToken: token } } },
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: { id: true },
    });
    if (!payments.length) throw new NotFoundException('Payment not found');
    await this.reconcile(payments[0].id, { giveUpPending: abandon });
    const payment = await this.prisma.payment.findUniqueOrThrow({ where: { id: payments[0].id }, select: PAYMENT_SELECT });
    return this.toGuestResponse(payment);
  }

  private findGuestByKey(idempotencyKey: string) {
    return this.prisma.payment.findFirst({
      where: { userId: null, idempotencyKey },
      select: { ...PAYMENT_SELECT, invoices: { select: { id: true, payToken: true } } },
    });
  }

  /** A reused key must be for the same payment link; otherwise it's a client bug or an attack. */
  private replayGuest(payment: NonNullable<Awaited<ReturnType<PaymentsService['findGuestByKey']>>>, token: string) {
    if (!payment.invoices.some((i) => i.payToken === token)) {
      throw new ConflictException('Idempotency-Key was already used for a different request');
    }
    return this.toGuestResponse(payment);
  }

  /** The guest learns the outcome only (and where to pay while pending): no ids of other records. */
  private toGuestResponse(payment: {
    status: string;
    method: string;
    amount: number;
    transactionId: string | null;
    failureReason: string | null;
    completedAt: Date | null;
    checkout: Prisma.JsonValue;
  }) {
    return {
      status: payment.status.toLowerCase(),
      method: payment.method.toLowerCase(),
      amount: payment.amount,
      transactionId: payment.transactionId,
      failureReason: payment.failureReason,
      completedAt: payment.completedAt,
      checkout: payment.status === 'PENDING' ? ((payment.checkout as Checkout | null) ?? null) : null,
    };
  }

  async get(userId: string, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({ where: { id: paymentId, userId }, select: PAYMENT_SELECT });
    if (!payment) throw new NotFoundException('Payment not found');
    return this.toResponse(payment);
  }

  // ───────────── Gateway ─────────────

  /** Creates the Telr order (or charges the mock) for a reserved payment. Any failure releases the invoices. */
  private async startGateway(input: Omit<StartInput, 'description'> & { customer: TelrCustomer }) {
    let started: Awaited<ReturnType<PaymentGateway['start']>>;
    try {
      const numbers = await this.prisma.invoice.findMany({ where: { paymentId: input.paymentId }, select: { number: true } });
      started = await this.gateway.start({ ...input, description: `Sanad Car ${numbers.map((n) => n.number).join(' ')}` });
    } catch (error) {
      this.logger.error(`Gateway error for payment ${input.paymentId}: ${error instanceof Error ? error.message : String(error)}`);
      await this.finalize(input.paymentId, { ok: false, reason: 'gateway_error' });
      return;
    }
    if (started.kind === 'done') {
      await this.finalize(input.paymentId, started.result);
      return;
    }
    await this.prisma.payment.updateMany({
      where: { id: input.paymentId, status: 'PENDING' },
      data: {
        provider: started.provider,
        providerRef: started.ref,
        providerTest: started.test,
        channel: input.channel,
        checkout: started.checkout,
      },
    });
  }

  /**
   * Reads a pending gateway payment's outcome from Telr and settles it. Safe to call any number of times,
   * from anywhere: Telr unreachable → left pending; finalize moves a PENDING payment exactly once.
   */
  async reconcile(paymentId: string, opts: { giveUpPending?: boolean } = {}) {
    const p = await this.prisma.payment.findUnique({ where: { id: paymentId }, select: RECONCILE_SELECT });
    if (!p || p.status !== 'PENDING' || !p.provider || !p.providerRef) return;
    let status: Awaited<ReturnType<PaymentGateway['status']>>;
    try {
      status = await this.gateway.status({ ...p, providerRef: p.providerRef });
    } catch (error) {
      this.logger.warn(`Telr status check failed for payment ${p.id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (status.kind === 'final') {
      await this.finalize(p.id, status.result);
    } else if (status.kind === 'pending' && (opts.giveUpPending || Date.now() - p.createdAt.getTime() > GATEWAY_EXPIRY_MS)) {
      await this.finalize(p.id, { ok: false, reason: 'expired' });
    } else if (status.kind === 'held') {
      this.logger.warn(`Telr payment ${p.id} is authorised but on hold; waiting for capture`);
    }
  }

  /**
   * Telr's transaction advice (webhook). It only triggers a status check with Telr — the callback itself is
   * never trusted for the outcome. A correctly signed advice also supplies the transaction reference that
   * card refunds need, when Telr's order check didn't include it.
   */
  async handleAdvice(fields: Record<string, string | undefined>) {
    const cartId = fields.tran_cartid ?? '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cartId)) return;
    const signed = await this.gateway.verifyAdvice(fields);
    if (!signed) this.logger.warn(`Telr advice for ${cartId} has no valid signature: used only as a trigger`);
    await this.reconcile(cartId);
    await this.flagLatePayment(cartId);

    const tranRef = fields.tran_ref ?? '';
    const isCharge = !/refund|void|release/i.test(fields.tran_type ?? '');
    if (signed && isCharge && (fields.tran_status === 'A') && /^[A-Za-z0-9-]{1,64}$/.test(tranRef)) {
      const p = await this.prisma.payment.findUnique({ where: { id: cartId }, select: { status: true, providerRef: true, transactionId: true, amount: true, walletAmount: true } });
      const amountOk = p && fields.tran_amount !== undefined && Math.round(Number(fields.tran_amount) * 100) === p.amount - p.walletAmount;
      if (p?.status === 'SUCCEEDED' && p.transactionId === p.providerRef && amountOk) {
        await this.prisma.payment.updateMany({ where: { id: cartId, transactionId: p.providerRef }, data: { transactionId: tranRef } }).catch((error: unknown) => {
          if (!isUniqueViolation(error)) throw error;
        });
      }
    }
  }

  /**
   * A payment given up (customer abandoned / expired) that Telr later reports as paid: the money was taken but
   * the invoices were released. Never re-applied automatically (the invoice may have been paid again since):
   * logged as an error for staff to refund in Telr.
   */
  private async flagLatePayment(paymentId: string) {
    const p = await this.prisma.payment.findUnique({ where: { id: paymentId }, select: RECONCILE_SELECT });
    if (!p || p.status !== 'FAILED' || !p.providerRef) return;
    try {
      const status = await this.gateway.status({ ...p, providerRef: p.providerRef });
      if (status.kind === 'final' && status.result.ok) {
        this.logger.error(`Telr reports payment ${p.id} (order ${p.providerRef}) as PAID after it was given up: refund it from Telr`);
      }
    } catch {
      // Best effort only.
    }
  }

  /** Background safety net: settles gateway payments whose customer never came back. */
  async reconcilePending(limit = 50) {
    const rows = await this.prisma.payment.findMany({
      where: { status: 'PENDING', provider: { not: null }, createdAt: { lt: new Date(Date.now() - 2 * 60 * 1000) } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    for (const r of rows) await this.reconcile(r.id);
    return rows.length;
  }

  // ───────────── Internals ─────────────

  private async finalize(paymentId: string, result: ChargeResult) {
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
        if (held.userId && held.walletAmount > 0) {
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
          invoices: {
            select: { id: true, number: true, total: true, guestName: true, shop: { select: { id: true, name: true, ownerId: true } } },
          },
        },
      });
      if (payment.userId) {
        await this.notifications.create(
          payment.userId,
          { kind: 'PAID', title: 'تم الدفع بنجاح', body: `${(payment.amount / 100).toFixed(2)} ر.س` },
          tx,
        );
      }
      // The shop owner learns about each paid invoice (the trader's own invoice screen).
      for (const inv of payment.invoices) {
        const payer = payment.user?.name ?? inv.guestName ?? 'العميل';
        await this.notifications.notifyShop(
          inv.shop.ownerId,
          'invoices.view',
          {
            kind: 'PAID',
            title: 'تم دفع فاتورة',
            body: `دفع ${payer} الفاتورة ${inv.number} · ${(inv.total / 100).toFixed(2)} ر.س`,
            target: { traderInvoiceId: inv.id },
          },
          tx,
          { preference: 'notifyPayments' },
        );
      }
      // Guests have no account to rate with.
      const { userId } = payment;
      if (!userId) return;
      const shops = new Map(payment.invoices.map((i) => [i.shop.id, i.shop.name]));
      for (const [shopId, shopName] of shops) {
        await this.notifications.create(
          userId,
          { kind: 'RATE', title: 'قيّم تجربتك', body: `كيف كانت خدمة ${shopName}؟`, target: { shopId } },
          tx,
        );
      }
    });
  }

  /**
   * Recovers invoices left in PROCESSING by an interrupted attempt (a user's, or a payment link's).
   *  - Never reached the gateway (crash mid-start): failed after 15 minutes.
   *  - Gateway payments: asked to Telr first — a payment the customer completed is never released.
   */
  private async releaseStalePayments(scope: { userId: string } | { token: string }) {
    const stale = await this.prisma.payment.findMany({
      where: {
        ...('userId' in scope ? { userId: scope.userId } : { userId: null, invoices: { some: { payToken: scope.token } } }),
        status: 'PENDING',
        createdAt: { lt: new Date(Date.now() - 2 * 60 * 1000) },
      },
      select: { id: true, provider: true, createdAt: true },
    });
    for (const p of stale) {
      if (p.provider) await this.reconcile(p.id);
      else if (Date.now() - p.createdAt.getTime() > STALE_PENDING_MS) await this.finalize(p.id, { ok: false, reason: 'timeout' });
    }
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
    const { invoices, checkout, ...rest } = payment;
    return {
      ...rest,
      status: rest.status.toLowerCase(),
      method: rest.method.toLowerCase(),
      invoiceIds: invoices.map((i) => i.id),
      /** While pending with Telr: where the customer completes the payment (hosted page URL or SDK links). */
      checkout: rest.status === 'PENDING' ? ((checkout as Checkout | null) ?? null) : null,
    };
  }
}
