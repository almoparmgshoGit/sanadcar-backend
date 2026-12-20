import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { InvoiceStatus, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { randomDigits, withUniqueRetry } from '../common/random-codes.js';
import { AuditService } from '../admin/audit.service.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService, commissionOf } from '../settings/settings.service.js';
import { WalletService } from '../wallet/wallet.service.js';
import { PaymentGateway } from '../payments/payment-gateway.js';

type RefundInput = {
  amount: number;
  reason: string;
  deduction: 'full' | 'none' | 'custom';
  shopAmount?: number;
  /** wallet = the customer's Sanad Car wallet; card = back to the card / Apple Pay through Telr. */
  destination?: 'wallet' | 'card';
};

/** Halalas of a gateway payment that can still go back to the card (0 when it can't be refunded there). */
function cardRefundable(p: { provider: string | null; status: string; transactionId: string | null; providerRef: string | null; amount: number; walletAmount: number; cardRefunded: number } | null) {
  // The order ref stands in for a missing transaction ref: Telr's refund needs the real one.
  if (!p || p.provider !== 'telr' || p.status !== 'SUCCEEDED' || !p.transactionId || p.transactionId === p.providerRef) return 0;
  return Math.max(0, p.amount - p.walletAmount - p.cardRefunded);
}

const newRefundReference = () => `RF-${randomDigits(12)}`;
const sar = (halalas: number) => halalas / 100;
const money = (halalas: number) => `${(halalas / 100).toFixed(2)} ر.س`;
const formatPhone = (phone: string) => (/^5\d{8}$/.test(phone) ? `+966 ${phone.replace(/^(\d{2})(\d{3})(\d{4})$/, '$1 $2 $3')}` : '—');
const code = (prefix: string, id: string) => `${prefix}-${id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;

/** Same display statuses as the rest of the dashboard, plus refunds. */
function displayStatus(row: { status: InvoiceStatus; dueDate: Date; total: number; refundedAmount: number }) {
  if (row.status === 'PAID' && row.refundedAmount > 0) return row.refundedAmount >= row.total ? 'refunded' : 'partially_refunded';
  if (row.status === 'UNPAID') return row.dueDate < new Date() ? 'overdue' : 'unpaid';
  if (row.status === 'PAID_CASH') return 'paid';
  return row.status.toLowerCase();
}

const NOTE_SELECT = {
  id: true,
  body: true,
  notifiedShop: true,
  notifiedCustomer: true,
  createdAt: true,
  invoice: { select: { number: true } },
  createdBy: { select: { name: true } },
} satisfies Prisma.StaffNoteSelect;

const toNote = (n: Prisma.StaffNoteGetPayload<{ select: typeof NOTE_SELECT }>) => ({
  id: n.id,
  body: n.body,
  invoiceNumber: n.invoice?.number ?? null,
  notifiedShop: n.notifiedShop,
  notifiedCustomer: n.notifiedCustomer,
  by: n.createdBy?.name ?? '—',
  at: n.createdAt.toISOString(),
});

const LIST_INVOICE_SELECT = {
  id: true,
  number: true,
  status: true,
  car: true,
  carColor: true,
  total: true,
  refundedAmount: true,
  dueDate: true,
  issuedAt: true,
  paidAt: true,
  payoutId: true,
  shop: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true } },
  guestName: true,
  payment: { select: { method: true } },
} satisfies Prisma.InvoiceSelect;

/** A guest invoice's customer (no Sanad Car account) when the shop didn't type a name. */
const GUEST_LABEL = 'عميل غير مسجّل';

const toListInvoice = (r: Prisma.InvoiceGetPayload<{ select: typeof LIST_INVOICE_SELECT }>) => ({
  uuid: r.id,
  number: r.number,
  status: displayStatus(r),
  car: r.car,
  carColor: r.carColor,
  amount: sar(r.total),
  refunded: sar(r.refundedAmount),
  issuedAt: r.issuedAt.toISOString(),
  dueDate: r.dueDate.toISOString(),
  paidAt: r.paidAt?.toISOString() ?? null,
  method: r.status === 'PAID_CASH' ? 'cash' : (r.payment?.method.toLowerCase() ?? null),
  settled: r.payoutId !== null,
  shopId: r.shop.id,
  shop: r.shop.name,
  /** Null for a guest invoice (no account: no customer page). */
  customerId: r.customer?.id ?? null,
  customer: r.customer?.name ?? r.guestName ?? GUEST_LABEL,
  guest: r.customer === null,
});

/** How many invoices a history modal returns (newest first). */
const HISTORY_CAP = 300;

/**
 * Finance tools for the dashboard: refunds to the customer's wallet, staff notes, and the full read
 * models behind the invoice / customer / shop modals. Every mutation is audited in the same transaction.
 */
@Injectable()
export class AdminFinanceService {
  private readonly logger = new Logger(AdminFinanceService.name);

  constructor(
    private readonly gateway: PaymentGateway,
    private readonly prisma: PrismaService,
    private readonly wallet: WalletService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly files: FileStorageService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── Invoice ─────────────

  async invoice(id: string) {
    const [row, bps] = await Promise.all([
      this.prisma.invoice.findUnique({
        where: { id },
        select: {
          id: true,
          number: true,
          status: true,
          car: true,
          carColor: true,
          carPhotoFile: true,
          subtotal: true,
          vat: true,
          vatBps: true,
          total: true,
          refundedAmount: true,
          dueDate: true,
          issuedAt: true,
          paidAt: true,
          cancelledAt: true,
          reminderCount: true,
          lastReminderAt: true,
          items: { orderBy: { sortOrder: 'asc' }, select: { name: true, quantity: true, unitPrice: true, amount: true } },
          shop: { select: { id: true, name: true, phone: true, owner: { select: { name: true, phone: true } } } },
          customer: { select: { id: true, name: true, phone: true, walletBalance: true } },
          guestPhone: true,
          guestName: true,
          payment: {
            select: {
              method: true,
              transactionId: true,
              walletAmount: true,
              amount: true,
              createdAt: true,
              completedAt: true,
              provider: true,
              providerRef: true,
              providerTest: true,
              status: true,
              cardRefunded: true,
            },
          },
          payout: { select: { id: true, reference: true, createdAt: true, commissionBps: true } },
          review: { select: { rating: true, text: true, reply: true, hidden: true } },
          refunds: {
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              reference: true,
              amount: true,
              reason: true,
              afterPayout: true,
              deduction: true,
              shopDebt: true,
              destination: true,
              providerRef: true,
              recoveredInPayout: { select: { reference: true } },
              createdAt: true,
              createdBy: { select: { name: true } },
            },
          },
          staffNotes: { orderBy: { createdAt: 'desc' }, take: 50, select: NOTE_SELECT },
        },
      }),
      this.settings.commissionBps(),
    ]);
    if (!row) throw new NotFoundException('Invoice not found');
    const cardRefundsOn = (await this.settings.get()).telrCardRefunds;

    const rate = row.payout?.commissionBps ?? bps;
    const fee = row.status === 'PAID' ? commissionOf(row.total, rate) : 0;
    const shopBears = row.refunds.reduce((sum, r) => sum + r.shopDebt, 0);
    const remaining = row.total - row.refundedAmount;
    return {
      uuid: row.id,
      number: row.number,
      status: displayStatus(row),
      car: {
        name: row.car,
        color: row.carColor,
        hasPhoto: row.carPhotoFile !== null,
      },
      amounts: {
        subtotal: sar(row.subtotal),
        vat: sar(row.vat),
        vatPct: row.vatBps / 100,
        total: sar(row.total),
        refunded: sar(row.refundedAmount),
        /** Halalas: the most a new refund can be. */
        // Refunds go to the customer's wallet: a guest (no account) is refunded outside the app.
        refundableHalalas: row.status === 'PAID' && row.customer ? remaining : 0,
        /** Halalas: the most a refund to the card (through Telr) can be; 0 = not possible for this invoice. */
        cardRefundableHalalas: row.status === 'PAID' && remaining > 0 ? Math.min(remaining, cardRefundable(row.payment)) : 0,
        /** Card refunds are switched on in the payment gateway settings. */
        cardRefundsEnabled: cardRefundsOn,
        /** Basis points used for this invoice's commission (to preview the shop's share of a refund). */
        commissionBps: rate,
        platformFee: sar(fee),
        /** Refund amounts the shop bears (recovered from its payouts). */
        shopRefunds: sar(shopBears),
        shopShare: row.status === 'PAID' ? sar(row.total - fee - shopBears) : 0,
      },
      lines: row.items.map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: sar(i.unitPrice), amount: sar(i.amount) })),
      times: {
        issuedAt: row.issuedAt.toISOString(),
        dueDate: row.dueDate.toISOString(),
        paidAt: row.paidAt?.toISOString() ?? null,
        cancelledAt: row.cancelledAt?.toISOString() ?? null,
        lastReminderAt: row.lastReminderAt?.toISOString() ?? null,
        reminders: row.reminderCount,
      },
      payment:
        row.status === 'PAID_CASH'
          ? { method: 'cash', transactionId: null, wallet: 0, startedAt: null, completedAt: row.paidAt?.toISOString() ?? null }
          : row.payment
            ? {
                method: row.payment.method.toLowerCase(),
                transactionId: row.payment.transactionId,
                /** SAR paid from the wallet within this payment. */
                wallet: sar(row.payment.walletAmount),
                startedAt: row.payment.createdAt.toISOString(),
                completedAt: row.payment.completedAt?.toISOString() ?? null,
                /** "telr" for a payment through the gateway, null for the wallet / demo provider. */
                gateway: row.payment.provider,
                test: row.payment.providerTest,
                /** SAR already refunded to the card. */
                cardRefunded: sar(row.payment.cardRefunded),
              }
            : null,
      payout: row.payout ? { id: row.payout.id, reference: row.payout.reference, at: row.payout.createdAt.toISOString() } : null,
      shop: {
        id: row.shop.id,
        name: row.shop.name,
        phone: row.shop.phone,
        owner: row.shop.owner.name,
        ownerPhone: formatPhone(row.shop.owner.phone),
      },
      // A guest (no account) has no id or wallet: refunds can't go through the app.
      customer: row.customer
        ? {
            id: row.customer.id,
            name: row.customer.name,
            phone: formatPhone(row.customer.phone),
            wallet: sar(row.customer.walletBalance),
            guest: false,
          }
        : {
            id: null,
            name: row.guestName ?? GUEST_LABEL,
            phone: formatPhone(row.guestPhone ?? ''),
            wallet: null,
            guest: true,
          },
      review: row.review
        ? { rating: row.review.rating, comment: row.review.text || null, reply: row.review.reply, hidden: row.review.hidden }
        : null,
      refunds: row.refunds.map((r) => ({
        id: r.id,
        reference: r.reference,
        amount: sar(r.amount),
        reason: r.reason,
        afterPayout: r.afterPayout,
        deduction: r.deduction.toLowerCase(),
        shopDebt: sar(r.shopDebt),
        platformCovers: sar(r.amount - r.shopDebt),
        recoveredIn: r.recoveredInPayout?.reference ?? null,
        destination: r.destination.toLowerCase(),
        gatewayRef: r.providerRef,
        by: r.createdBy?.name ?? '—',
        at: r.createdAt.toISOString(),
      })),
      notes: row.staffNotes.map(toNote),
    };
  }

  async carPhotoPath(id: string) {
    const row = await this.prisma.invoice.findUnique({ where: { id }, select: { carPhotoFile: true } });
    if (!row?.carPhotoFile) throw new NotFoundException('Photo not found');
    return this.files.pathFor(row.carPhotoFile);
  }

  // ───────────── Refunds ─────────────

  /**
   * Refunds part or all of a PAID invoice to the customer's wallet.
   *  - The invoice row is locked: two refunds (or a refund racing a payout) can't over-refund.
   *  - Staff choose what the shop bears: its full share of the refund (amount minus the commission on it),
   *    nothing (the platform pays), or a set amount up to that share. It becomes a debt recovered from the
   *    shop's next payout — whether the invoice was already paid out or not.
   *  - Cash invoices are never refundable here (the money never went through the platform).
   */
  async refund(staff: AuthStaff, invoiceId: string, input: RefundInput, ip?: string) {
    if (input.destination === 'card') return this.refundToCard(staff, invoiceId, input, ip);
    const { amount, reason, deduction } = input;
    const result = await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<
            { id: string; number: string; status: InvoiceStatus; total: number; refundedAmount: number; payoutId: string | null; customerId: string | null; shopId: string }[]
          >`SELECT "id", "number", "status", "total", "refundedAmount", "payoutId", "customerId", "shopId"
            FROM "Invoice" WHERE "id" = ${invoiceId}::uuid FOR UPDATE`;
          const row = rows[0];
          if (!row) throw new NotFoundException('Invoice not found');
          const { customerId } = row;
          if (!customerId) throw new ConflictException('Guest invoices have no wallet: refund the customer outside the app');
          const inv = { ...row, customerId };
          if (inv.status !== 'PAID') throw new ConflictException('Only invoices paid through the app can be refunded');
          const remaining = Number(inv.total) - Number(inv.refundedAmount);
          if (remaining <= 0) throw new ConflictException('This invoice is already fully refunded');
          if (amount > remaining) throw new BadRequestException('The amount exceeds what is left to refund');

          // The shop's share of this refund, at the commission rate its payout used (or the current one).
          const rate = inv.payoutId
            ? (await tx.payout.findUniqueOrThrow({ where: { id: inv.payoutId }, select: { commissionBps: true } })).commissionBps
            : await this.settings.commissionBps();
          const shopShare = amount - commissionOf(amount, rate);
          const shopDebt = deduction === 'full' ? shopShare : deduction === 'none' ? 0 : (input.shopAmount ?? -1);
          if (!Number.isSafeInteger(shopDebt) || shopDebt < 0 || shopDebt > shopShare) {
            throw new BadRequestException('The shop deduction must be between 0 and the shop share of the refund');
          }

          const refund = await tx.refund.create({
            data: {
              reference: newRefundReference(),
              invoiceId: inv.id,
              customerId: inv.customerId,
              shopId: inv.shopId,
              amount,
              reason,
              afterPayout: inv.payoutId !== null,
              deduction: deduction === 'full' ? 'FULL' : deduction === 'none' ? 'NONE' : 'CUSTOM',
              shopDebt,
              createdById: staff.id,
            },
            select: { id: true, reference: true },
          });
          await tx.invoice.update({ where: { id: inv.id }, data: { refundedAmount: { increment: amount } } });
          const balance = await this.wallet.apply(tx, inv.customerId, amount, { type: 'REFUND', invoiceId: inv.id, refundId: refund.id });

          const shop = await tx.shop.findUniqueOrThrow({ where: { id: inv.shopId }, select: { name: true, ownerId: true } });
          await this.notifications.create(
            inv.customerId,
            {
              kind: 'REFUND',
              title: 'تم استرداد مبلغ إلى محفظتك',
              body: `استرددنا ${money(amount)} من الفاتورة ${inv.number} (${shop.name}). رصيدك الآن ${money(balance)}`,
              target: { invoiceId: inv.id },
            },
            tx,
          );
          await this.notifications.notifyShop(
            shop.ownerId,
            'finance.view',
            {
              kind: 'REFUND',
              title: 'استرداد على إحدى فواتيرك',
              body: shopDebt
                ? `استُرد ${money(amount)} للعميل من الفاتورة ${inv.number}. سيُخصم ${money(shopDebt)} من تحويلك القادم. السبب: ${reason}`
                : `استُرد ${money(amount)} للعميل من الفاتورة ${inv.number} على حساب المنصة، دون خصم من مستحقاتك. السبب: ${reason}`,
              target: { traderInvoiceId: inv.id },
            },
            tx,
          );
          await this.audit.log(
            {
              staffId: staff.id,
              action: 'invoice.refund',
              summary: `استرد ${money(amount)} لمحفظة العميل من الفاتورة ${inv.number} (${refund.reference}) · على المحل ${money(shopDebt)}`,
              targetType: 'invoice',
              targetId: inv.id,
              ip,
            },
            tx,
          );
          return { reference: refund.reference, balance };
        }),
      isUniqueViolation,
    );
    return { reference: result.reference, customerWallet: sar(result.balance) as number | null, destination: 'wallet' as const };
  }

  /**
   * Refunds part or all of a PAID invoice to the card (or Apple Pay) it was paid with, through Telr's Remote API.
   * Works for guests too (no wallet needed). Three steps, so a slow gateway never holds row locks:
   *  1. Reserve (invoice row locked): checks, then count the amount as refunded on the invoice and the payment.
   *  2. Ask Telr to refund.
   *  3. Telr refused → the reservation is undone. Telr refunded → the refund row, notifications and audit.
   * A crash between 2 and 3 leaves the amount counted as refunded without a row: the safe side (no double refund).
   */
  private async refundToCard(staff: AuthStaff, invoiceId: string, input: RefundInput, ip?: string) {
    const { amount, reason, deduction } = input;
    const reserved = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; number: string; status: InvoiceStatus; total: number; refundedAmount: number; payoutId: string | null; customerId: string | null; shopId: string; paymentId: string | null }[]
      >`SELECT "id", "number", "status", "total", "refundedAmount", "payoutId", "customerId", "shopId", "paymentId"
        FROM "Invoice" WHERE "id" = ${invoiceId}::uuid FOR UPDATE`;
      const inv = rows[0];
      if (!inv) throw new NotFoundException('Invoice not found');
      if (inv.status !== 'PAID' || !inv.paymentId) throw new ConflictException('Only invoices paid through the app can be refunded');
      const remaining = Number(inv.total) - Number(inv.refundedAmount);
      if (remaining <= 0) throw new ConflictException('This invoice is already fully refunded');
      if (amount > remaining) throw new BadRequestException('The amount exceeds what is left to refund');
      // The payment row is shared by every invoice it paid: lock it too.
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${inv.paymentId}::uuid FOR UPDATE`;
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: inv.paymentId },
        select: { id: true, provider: true, status: true, transactionId: true, providerRef: true, providerTest: true, amount: true, walletAmount: true, cardRefunded: true },
      });
      const left = cardRefundable(payment);
      if (left <= 0) throw new ConflictException('This payment cannot be refunded to the card (refund it to the wallet instead)');
      if (amount > left) throw new BadRequestException('The amount exceeds what was charged to the card');
      const shopDebt = await this.shopDebtFor(tx, inv.payoutId, amount, deduction, input.shopAmount);
      await tx.invoice.update({ where: { id: inv.id }, data: { refundedAmount: { increment: amount } } });
      await tx.payment.update({ where: { id: payment.id }, data: { cardRefunded: { increment: amount } } });
      return { inv: { ...inv, paymentId: inv.paymentId }, payment: { id: payment.id, transactionRef: payment.transactionId!, test: payment.providerTest }, shopDebt };
    });

    let gatewayRef: string;
    try {
      ({ ref: gatewayRef } = await this.gateway.refundToCard({ transactionRef: reserved.payment.transactionRef, amount, test: reserved.payment.test }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Card refund refused for invoice ${reserved.inv.number}: ${message}`);
      await this.prisma.$transaction(async (tx) => {
        await tx.invoice.update({ where: { id: reserved.inv.id }, data: { refundedAmount: { decrement: amount } } });
        await tx.payment.update({ where: { id: reserved.payment.id }, data: { cardRefunded: { decrement: amount } } });
        await this.audit.log(
          {
            staffId: staff.id,
            action: 'invoice.refund_card_failed',
            summary: `تعذّر استرداد ${money(amount)} إلى البطاقة من الفاتورة ${reserved.inv.number}`,
            targetType: 'invoice',
            targetId: reserved.inv.id,
            ip,
          },
          tx,
        );
      });
      throw new BadGatewayException('The payment gateway refused the refund; nothing was refunded');
    }

    const { inv, shopDebt } = reserved;
    const result = await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          const refund = await tx.refund.create({
            data: {
              reference: newRefundReference(),
              invoiceId: inv.id,
              customerId: inv.customerId,
              shopId: inv.shopId,
              amount,
              reason,
              afterPayout: inv.payoutId !== null,
              deduction: deduction === 'full' ? 'FULL' : deduction === 'none' ? 'NONE' : 'CUSTOM',
              shopDebt,
              destination: 'CARD',
              providerRef: gatewayRef.slice(0, 64),
              createdById: staff.id,
            },
            select: { reference: true },
          });
          const shop = await tx.shop.findUniqueOrThrow({ where: { id: inv.shopId }, select: { name: true, ownerId: true } });
          if (inv.customerId) {
            await this.notifications.create(
              inv.customerId,
              {
                kind: 'REFUND',
                title: 'تم استرداد مبلغ إلى بطاقتك',
                body: `استرددنا ${money(amount)} من الفاتورة ${inv.number} (${shop.name}) إلى وسيلة الدفع التي استخدمتها. قد يستغرق ظهوره في حسابك عدة أيام حسب البنك.`,
                target: { invoiceId: inv.id },
              },
              tx,
            );
          }
          await this.notifications.notifyShop(
            shop.ownerId,
            'finance.view',
            {
              kind: 'REFUND',
              title: 'استرداد على إحدى فواتيرك',
              body: shopDebt
                ? `استُرد ${money(amount)} للعميل من الفاتورة ${inv.number}. سيُخصم ${money(shopDebt)} من تحويلك القادم. السبب: ${reason}`
                : `استُرد ${money(amount)} للعميل من الفاتورة ${inv.number} على حساب المنصة، دون خصم من مستحقاتك. السبب: ${reason}`,
              target: { traderInvoiceId: inv.id },
            },
            tx,
          );
          await this.audit.log(
            {
              staffId: staff.id,
              action: 'invoice.refund',
              summary: `استرد ${money(amount)} إلى بطاقة العميل عبر Telr من الفاتورة ${inv.number} (${refund.reference}) · على المحل ${money(shopDebt)}`,
              targetType: 'invoice',
              targetId: inv.id,
              ip,
            },
            tx,
          );
          return refund;
        }),
      isUniqueViolation,
    );
    return { reference: result.reference, customerWallet: null, destination: 'card' as const };
  }

  /** What the shop bears of a refund: its full share (amount minus the commission on it), nothing, or a set amount. */
  private async shopDebtFor(tx: Prisma.TransactionClient, payoutId: string | null, amount: number, deduction: RefundInput['deduction'], shopAmount?: number) {
    const rate = payoutId
      ? (await tx.payout.findUniqueOrThrow({ where: { id: payoutId }, select: { commissionBps: true } })).commissionBps
      : await this.settings.commissionBps();
    const shopShare = amount - commissionOf(amount, rate);
    const shopDebt = deduction === 'full' ? shopShare : deduction === 'none' ? 0 : (shopAmount ?? -1);
    if (!Number.isSafeInteger(shopDebt) || shopDebt < 0 || shopDebt > shopShare) {
      throw new BadRequestException('The shop deduction must be between 0 and the shop share of the refund');
    }
    return shopDebt;
  }

  // ───────────── Notes ─────────────

  /**
   * A note about an invoice (to the shop owner and/or customer, or internal) or about a shop's dues
   * (to the shop owner, or internal). Stored for staff in every case.
   */
  async addNote(
    staff: AuthStaff,
    input: { invoiceId?: string; shopId?: string; body: string; notifyShop: boolean; notifyCustomer: boolean },
    ip?: string,
  ) {
    const { body, notifyShop, notifyCustomer } = input;
    return this.prisma.$transaction(async (tx) => {
      if (input.invoiceId) {
        const inv = await tx.invoice.findUnique({
          where: { id: input.invoiceId },
          select: { id: true, number: true, customerId: true, shop: { select: { id: true, name: true, ownerId: true } } },
        });
        if (!inv) throw new NotFoundException('Invoice not found');
        // A guest invoice has no account to notify.
        const toCustomer = notifyCustomer ? inv.customerId : null;
        const note = await tx.staffNote.create({
          data: {
            invoiceId: inv.id,
            shopId: inv.shop.id,
            customerId: inv.customerId,
            body,
            notifiedShop: notifyShop,
            notifiedCustomer: toCustomer !== null,
            createdById: staff.id,
          },
          select: NOTE_SELECT,
        });
        if (notifyShop) {
          await this.notifications.notifyShop(
            inv.shop.ownerId,
            'owner',
            { kind: 'NOTE', title: `ملاحظة من فريق سند حول الفاتورة ${inv.number}`, body, target: { traderInvoiceId: inv.id } },
            tx,
          );
        }
        if (toCustomer) {
          await this.notifications.create(
            toCustomer,
            { kind: 'NOTE', title: `ملاحظة حول فاتورتك من ${inv.shop.name}`, body, target: { invoiceId: inv.id } },
            tx,
          );
        }
        await this.audit.log(
          { staffId: staff.id, action: 'note.invoice', summary: `أضاف ملاحظة على الفاتورة ${inv.number}`, targetType: 'invoice', targetId: inv.id, ip },
          tx,
        );
        return toNote(note);
      }

      if (notifyCustomer) throw new BadRequestException('A dues note can only be sent to the shop owner');
      const shop = await tx.shop.findUnique({ where: { id: input.shopId! }, select: { id: true, name: true, ownerId: true } });
      if (!shop) throw new NotFoundException('Shop not found');
      const note = await tx.staffNote.create({
        data: { shopId: shop.id, body, notifiedShop: notifyShop, createdById: staff.id },
        select: NOTE_SELECT,
      });
      if (notifyShop) {
        await this.notifications.notifyShop(shop.ownerId, 'owner', { kind: 'NOTE', title: 'ملاحظة من فريق سند حول مستحقاتك', body }, tx);
      }
      await this.audit.log(
        { staffId: staff.id, action: 'note.shop', summary: `أضاف ملاحظة على مستحقات «${shop.name}»`, targetType: 'shop', targetId: shop.id, ip },
        tx,
      );
      return toNote(note);
    });
  }

  // ───────────── Customer profile ─────────────

  async customer(id: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        status: true,
        region: true,
        governorate: true,
        walletBalance: true,
        createdAt: true,
        vehicles: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }], select: { id: true, make: true, model: true, year: true, plate: true, color: true, nickname: true, isDefault: true } },
      },
    });
    if (!user) throw new NotFoundException('Customer not found');

    const [invoices, paid, unpaid, refunds, walletTx, notes] = await Promise.all([
      this.prisma.invoice.findMany({ where: { customerId: id }, orderBy: { issuedAt: 'desc' }, take: HISTORY_CAP, select: LIST_INVOICE_SELECT }),
      this.prisma.invoice.aggregate({ where: { customerId: id, status: { in: ['PAID', 'PAID_CASH'] } }, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.invoice.aggregate({ where: { customerId: id, status: 'UNPAID' }, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.refund.aggregate({ where: { customerId: id }, _count: { _all: true }, _sum: { amount: true } }),
      this.prisma.walletTransaction.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, type: true, amount: true, balanceAfter: true, createdAt: true, invoice: { select: { id: true, number: true } } },
      }),
      this.prisma.staffNote.findMany({ where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: 30, select: NOTE_SELECT }),
    ]);

    return {
      id: user.id,
      code: code('CU', user.id),
      name: user.name,
      phone: formatPhone(user.phone),
      email: user.email,
      role: user.role.toLowerCase(),
      suspended: user.status === 'SUSPENDED',
      region: user.region,
      governorate: user.governorate,
      joinedAt: user.createdAt.toISOString(),
      wallet: sar(user.walletBalance),
      stats: {
        paidCount: paid._count._all,
        paidTotal: sar(paid._sum.total ?? 0),
        unpaidCount: unpaid._count._all,
        unpaidTotal: sar(unpaid._sum.total ?? 0),
        refundCount: refunds._count._all,
        refundTotal: sar(refunds._sum.amount ?? 0),
      },
      vehicles: user.vehicles,
      invoices: invoices.map(toListInvoice),
      walletHistory: walletTx.map((t) => ({
        id: t.id,
        type: t.type.toLowerCase(),
        amount: sar(t.amount),
        balanceAfter: sar(t.balanceAfter),
        at: t.createdAt.toISOString(),
        invoice: t.invoice,
      })),
      notes: notes.map(toNote),
    };
  }

  // ───────────── Shop invoices & dues ─────────────

  async shopInvoices(id: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { id },
      select: { id: true, name: true, status: true, owner: { select: { id: true, name: true, phone: true } } },
    });
    if (!shop) throw new NotFoundException('Shop not found');

    const [invoices, pendingDebt, notes, bps] = await Promise.all([
      this.prisma.invoice.findMany({ where: { shopId: id }, orderBy: { issuedAt: 'desc' }, take: HISTORY_CAP, select: LIST_INVOICE_SELECT }),
      this.prisma.refund.aggregate({ where: { shopId: id, shopDebt: { gt: 0 }, recoveredInPayoutId: null }, _sum: { shopDebt: true }, _count: { _all: true } }),
      this.prisma.staffNote.findMany({ where: { shopId: id }, orderBy: { createdAt: 'desc' }, take: 50, select: NOTE_SELECT }),
      this.settings.commissionBps(),
    ]);

    const unsettled = invoices.filter((i) => i.status === 'PAID' && i.payoutId === null);
    const gross = unsettled.reduce((s, i) => s + i.total, 0);
    const fee = commissionOf(gross, bps);
    const debt = pendingDebt._sum.shopDebt ?? 0;
    return {
      shop: { id: shop.id, name: shop.name, code: code('SH', shop.id), status: shop.status.toLowerCase() },
      owner: { id: shop.owner.id, name: shop.owner.name, phone: formatPhone(shop.owner.phone) },
      due: {
        invoiceCount: unsettled.length,
        gross: sar(gross),
        fee: sar(fee),
        /** What the shop bears for refunds, recovered from its next payout. */
        refundDebt: sar(debt),
        refundDebtCount: pendingDebt._count._all,
        net: sar(gross - fee - debt),
      },
      invoices: invoices.map(toListInvoice),
      notes: notes.map(toNote),
    };
  }
}
