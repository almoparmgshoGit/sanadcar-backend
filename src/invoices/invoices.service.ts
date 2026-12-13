import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { InvoiceStatus, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { paginate } from '../common/validation.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import {
  newInvoiceNumber,
  newPayToken,
  withUniqueRetry,
} from '../common/random-codes.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { SHOP_COVER_PHOTO, withShopCover } from '../common/shop-cover.js';
import type {
  CreateInvoiceDto,
  ListInvoicesQuery,
} from './invoices.schemas.js';

const MAX_INVOICE_SUBTOTAL = 100_000_000; // 1,000,000 SAR in halalas

const INVOICE_SELECT = {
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
  dueDate: true,
  issuedAt: true,
  paidAt: true,
  cancelledAt: true,
  lastReminderAt: true,
  shop: {
    select: { id: true, name: true, vatNumber: true, photos: SHOP_COVER_PHOTO },
  },
  items: {
    orderBy: { sortOrder: 'asc' },
    select: { name: true, unitPrice: true, quantity: true, amount: true },
  },
  payment: { select: { method: true, transactionId: true } },
  refundedAmount: true,
  refunds: {
    orderBy: { createdAt: 'asc' },
    select: { amount: true, reason: true, shopDebt: true, createdAt: true },
  },
} satisfies Prisma.InvoiceSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_SELECT }>;

/** The shop's view adds who the invoice is for: a registered customer or a guest (no account). */
const TRADER_INVOICE_SELECT = {
  ...INVOICE_SELECT,
  customer: { select: { name: true, phone: true } },
  guestPhone: true,
  guestName: true,
  payToken: true,
} satisfies Prisma.InvoiceSelect;

type TraderInvoiceRow = Prisma.InvoiceGetPayload<{
  select: typeof TRADER_INVOICE_SELECT;
}>;

/** Shown to the shop when it didn't type the guest's name. */
const GUEST_LABEL = 'عميل غير مسجّل';

/** Client-facing status. "overdue" is derived from the due date, never stored or client-settable. */
function displayStatus(row: { status: InvoiceStatus; dueDate: Date }) {
  if (row.status === 'UNPAID')
    return row.dueDate < new Date() ? 'overdue' : 'unpaid';
  if (row.status === 'PAID_CASH') return 'paid';
  return row.status.toLowerCase() as 'processing' | 'paid' | 'cancelled';
}

/** Statuses that count as paid for the shop and the customer (online or cash). */
const PAID_STATUSES: InvoiceStatus[] = ['PAID', 'PAID_CASH'];
/** A manual reminder from the shop can be sent at most once per this window (shared with automatic ones). */
const MANUAL_REMINDER_GAP_MS = 24 * 60 * 60 * 1000;

/**
 * The stored file name never leaves the server; clients only learn whether a photo exists.
 * Refunds (to the customer's wallet) are summarised in `refund`; the shop's own deduction is only
 * included for the shop owner (`forShop`), never for the customer.
 */
const toInvoice = <T extends InvoiceRow>(
  { carPhotoFile, refundedAmount, refunds, vatBps, ...row }: T,
  forShop = false,
) => ({
  ...row,
  /** VAT rate the invoice was issued with, in percent (0 = no VAT). */
  vatPct: vatBps / 100,
  shop: withShopCover(row.shop),
  hasCarPhoto: carPhotoFile !== null,
  paidInCash: row.status === 'PAID_CASH',
  status: displayStatus(row),
  refund:
    refundedAmount > 0
      ? {
          /** Halalas refunded to the customer's wallet so far. */
          amount: refundedAmount,
          full: refundedAmount >= row.total,
          items: refunds.map((r) => ({
            amount: r.amount,
            reason: r.reason,
            createdAt: r.createdAt,
          })),
          ...(forShop && {
            shopDeduction: refunds.reduce((sum, r) => sum + r.shopDebt, 0),
          }),
        }
      : null,
});

function statusFilter(
  status: ListInvoicesQuery['status'],
): Prisma.InvoiceWhereInput {
  switch (status) {
    case 'due':
      return { status: { in: ['UNPAID', 'PROCESSING'] } };
    case 'paid':
      return { status: { in: PAID_STATUSES } };
    case 'cancelled':
      return { status: 'CANCELLED' };
    default:
      return {};
  }
}

@Injectable()
export class InvoicesService {
  private readonly webUrl: string | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly files: FileStorageService,
    private readonly settings: SettingsService,
    config: ConfigService<Env, true>,
  ) {
    this.webUrl = config
      .get('PUBLIC_WEB_URL', { infer: true })
      ?.replace(/\/+$/, '');
  }

  /**
   * The shop's view of an invoice. `customer` is always filled (a guest shows the name the shop typed),
   * `guest` tells them apart, and `payUrl` is the guest's payment link once the shop created it.
   */
  private toTraderInvoice({
    customer,
    guestPhone,
    guestName,
    payToken,
    ...row
  }: TraderInvoiceRow) {
    return {
      ...toInvoice(row, true),
      guest: customer === null,
      customer: customer ?? {
        name: guestName ?? GUEST_LABEL,
        phone: guestPhone ?? '',
      },
      payUrl: payToken && this.webUrl ? `${this.webUrl}/p/${payToken}` : null,
    };
  }

  // ───────────── Customer ─────────────

  listForCustomer(customerId: string, q: ListInvoicesQuery) {
    return this.list({ customerId, ...statusFilter(q.status) }, q);
  }

  /** customerId in the WHERE clause → another user's invoice is a 404 (no IDOR/BOLA). */
  async getForCustomer(customerId: string, id: string) {
    const row = await this.prisma.invoice.findFirst({
      where: { id, customerId },
      select: INVOICE_SELECT,
    });
    if (!row) throw new NotFoundException('Invoice not found');
    return toInvoice(row);
  }

  // ───────────── Trader ─────────────

  listForTrader(ownerId: string, q: ListInvoicesQuery) {
    return this.listForShop({ shop: { ownerId }, ...statusFilter(q.status) }, q);
  }

  /** Dashboard numbers for the trader's own shop (scoped by ownerId; aggregates only). */
  async summaryForTrader(ownerId: string) {
    const now = new Date();
    // Month boundaries in Saudi time (UTC+3, no DST).
    const riyadh = new Date(now.getTime() + 3 * 3600_000);
    const monthStart = new Date(
      Date.UTC(riyadh.getUTCFullYear(), riyadh.getUTCMonth(), 1) - 3 * 3600_000,
    );
    const dayStart = new Date(
      Date.UTC(
        riyadh.getUTCFullYear(),
        riyadh.getUTCMonth(),
        riyadh.getUTCDate(),
      ) -
        3 * 3600_000,
    );
    const shop = { ownerId };
    const [due, overdue, paidMonth, issuedMonth, paidToday] =
      await this.prisma.$transaction([
        this.prisma.invoice.aggregate({
          where: { shop, status: { in: ['UNPAID', 'PROCESSING'] } },
          _sum: { total: true },
          _count: true,
        }),
        this.prisma.invoice.count({
          where: { shop, status: 'UNPAID', dueDate: { lt: now } },
        }),
        this.prisma.invoice.aggregate({
          where: {
            shop,
            status: { in: PAID_STATUSES },
            paidAt: { gte: monthStart },
          },
          _sum: { total: true },
          _count: true,
        }),
        this.prisma.invoice.count({
          where: { shop, issuedAt: { gte: monthStart } },
        }),
        this.prisma.invoice.aggregate({
          where: {
            shop,
            status: { in: PAID_STATUSES },
            paidAt: { gte: dayStart },
          },
          _sum: { total: true },
          _count: true,
        }),
      ]);
    return {
      dueTotal: due._sum.total ?? 0,
      dueCount: due._count,
      overdueCount: overdue,
      paidThisMonth: paidMonth._sum.total ?? 0,
      paidCountThisMonth: paidMonth._count,
      issuedThisMonth: issuedMonth,
      paidToday: paidToday._sum.total ?? 0,
      paidCountToday: paidToday._count,
    };
  }

  /**
   * The customer an approved shop is about to invoice: their name, plus the car from this shop's own
   * last invoice to them (never another shop's data). 404 when no active account has this number.
   */
  async lookupCustomer(ownerId: string, phone: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      select: { id: true, status: true },
    });
    if (!shop || shop.status !== 'APPROVED')
      throw new ForbiddenException('Only approved shops can issue invoices');
    const customer = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true, name: true, status: true, phoneVerifiedAt: true },
    });
    if (
      !customer ||
      !customer.phoneVerifiedAt ||
      customer.status !== 'ACTIVE' ||
      customer.id === ownerId
    ) {
      throw new NotFoundException(
        'No active customer account with this phone number',
      );
    }
    const last = await this.prisma.invoice.findFirst({
      where: { shopId: shop.id, customerId: customer.id },
      orderBy: { issuedAt: 'desc' },
      select: { car: true, carColor: true },
    });
    return {
      name: customer.name,
      lastCar: last?.car ?? null,
      lastCarColor: last?.carColor ?? null,
    };
  }

  async getForTrader(ownerId: string, id: string) {
    const row = await this.prisma.invoice.findFirst({
      where: { id, shop: { ownerId } },
      select: TRADER_INVOICE_SELECT,
    });
    if (!row) throw new NotFoundException('Invoice not found');
    return this.toTraderInvoice(row);
  }

  /**
   * Issues an invoice. With an `idempotencyKey` (Idempotency-Key header), a retry of the same request
   * (e.g. the response was lost on a weak connection) returns the first invoice: `replayed: true`,
   * and the customer is neither billed nor notified twice.
   */
  async create(
    ownerId: string,
    dto: CreateInvoiceDto,
    idempotencyKey?: string,
  ) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      select: { id: true, name: true, status: true },
    });
    if (!shop || shop.status !== 'APPROVED')
      throw new ForbiddenException('Only approved shops can issue invoices');

    // All money math is integer halalas on the server.
    const items = dto.items.map((item, i) => ({
      name: item.name,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      amount: item.unitPrice * item.quantity,
      sortOrder: i,
    }));
    const subtotal = items.reduce((sum, item) => sum + item.amount, 0);
    if (subtotal <= 0 || subtotal > MAX_INVOICE_SUBTOTAL)
      throw new BadRequestException('Invoice total is out of range');
    // The rate in force now (dashboard setting); stored on the invoice so later changes never alter it.
    const vatBps = await this.settings.vatBps();
    const vat = Math.round((subtotal * vatBps) / 10_000);
    const total = subtotal + vat;

    const replay = async () => {
      if (!idempotencyKey) return null;
      const previous = await this.prisma.invoice.findUnique({
        where: { shopId_idempotencyKey: { shopId: shop.id, idempotencyKey } },
        select: {
          id: true,
          subtotal: true,
          guestPhone: true,
          customer: { select: { phone: true } },
        },
      });
      if (!previous) return null;
      // A reused key must describe the same invoice; otherwise it's a client bug, never a silent success.
      if (
        (previous.customer?.phone ?? previous.guestPhone) !==
          dto.customerPhone ||
        // Subtotal, not total: a VAT setting change between retries must not turn a retry into a conflict.
        previous.subtotal !== subtotal
      ) {
        throw new ConflictException(
          'Idempotency-Key was already used for a different invoice',
        );
      }
      return {
        invoice: await this.getForTrader(ownerId, previous.id),
        replayed: true as const,
      };
    };
    const previous = await replay();
    if (previous) return previous;

    const account = await this.prisma.user.findUnique({
      where: { phone: dto.customerPhone },
      select: { id: true, status: true, phoneVerifiedAt: true },
    });
    if (account?.id === ownerId)
      throw new BadRequestException('You cannot invoice yourself');
    const registered =
      account && account.phoneVerifiedAt && account.status === 'ACTIVE'
        ? account
        : null;
    // A guest invoice only for a number with no usable account: never to get around a suspended one.
    const guest =
      !registered && dto.allowGuest && account?.status !== 'SUSPENDED';
    if (!registered && !guest) {
      throw new NotFoundException(
        'No active customer account with this phone number',
      );
    }
    const customer = registered;

    // Random, non-sequential number (unguessable; leaks no volume). Retried on the rare collision.
    let invoice: { id: string };
    try {
      invoice = await withUniqueRetry(
        () =>
          this.prisma.$transaction(async (tx) => {
            const number = newInvoiceNumber();
            const created = await tx.invoice.create({
              data: {
                number,
                shopId: shop.id,
                customerId: customer?.id ?? null,
                guestPhone: customer ? null : dto.customerPhone,
                guestName: customer ? null : (dto.customerName ?? null),
                car: dto.car,
                carColor: dto.carColor ?? null,
                dueDate: dto.dueDate,
                subtotal,
                vat,
                vatBps,
                total,
                idempotencyKey: idempotencyKey ?? null,
                items: { create: items },
              },
              select: { id: true },
            });
            // A guest has no app to notify: the shop shares the payment link (or collects cash).
            if (!customer) return created;
            await this.notifications.create(
              customer.id,
              {
                kind: 'INVOICE',
                title: `فاتورة جديدة من ${shop.name}`,
                body: `${(total / 100).toFixed(2)} ر.س · ${number}`,
                target: { invoiceId: created.id },
              },
              tx,
            );
            return created;
          }),
        isUniqueViolation,
      );
    } catch (error) {
      // The same key sent twice at once: the loser returns the winner's invoice.
      if (isUniqueViolation(error)) {
        const winner = await replay();
        if (winner) return winner;
      }
      throw error;
    }
    return {
      invoice: await this.getForTrader(ownerId, invoice.id),
      replayed: false as const,
    };
  }

  /** Only an UNPAID invoice can be cancelled — atomic, so it can't race a payment in flight. */
  async cancel(ownerId: string, id: string) {
    const updated = await this.prisma.invoice.updateMany({
      where: { id, shop: { ownerId }, status: 'UNPAID' },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    if (updated.count !== 1) {
      const exists = await this.prisma.invoice.count({
        where: { id, shop: { ownerId } },
      });
      if (!exists) throw new NotFoundException('Invoice not found');
      throw new ConflictException('Only unpaid invoices can be cancelled');
    }
    return this.getForTrader(ownerId, id);
  }

  /**
   * "تسجيل دفع نقدي": the customer paid the shop directly. Atomic UNPAID → PAID_CASH, so it can't race an
   * online payment in flight (PROCESSING). Cash never enters payouts or commission (separate status).
   */
  async markPaidInCash(ownerId: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.invoice.updateMany({
        where: { id, shop: { ownerId }, status: 'UNPAID' },
        data: { status: 'PAID_CASH', paidAt: now },
      });
      const row = await tx.invoice.findFirst({
        where: { id, shop: { ownerId } },
        select: {
          number: true,
          total: true,
          customerId: true,
          shop: { select: { name: true } },
        },
      });
      if (!row) throw new NotFoundException('Invoice not found');
      if (count !== 1)
        throw new ConflictException(
          'Only unpaid invoices can be marked as paid',
        );
      if (!row.customerId) return; // a guest has no app to notify
      await this.notifications.create(
        row.customerId,
        {
          kind: 'PAID',
          title: 'تم تسجيل دفع فاتورتك نقداً',
          body: `فاتورة ${row.number} من ${row.shop.name} · ${(row.total / 100).toFixed(2)} ر.س`,
          target: { invoiceId: id },
        },
        tx,
      );
    });
    return this.getForTrader(ownerId, id);
  }

  /**
   * "إرسال تذكير": an in-app reminder to the customer. Claimed atomically on lastReminderAt, so at most
   * one per 24 h per invoice whatever the number of taps or instances.
   */
  async remind(ownerId: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const since = new Date(now.getTime() - MANUAL_REMINDER_GAP_MS);
      const { count } = await tx.invoice.updateMany({
        where: {
          id,
          shop: { ownerId },
          status: 'UNPAID',
          // In-app reminders need an app account: a guest gets the payment link instead.
          customerId: { not: null },
          OR: [{ lastReminderAt: null }, { lastReminderAt: { lt: since } }],
        },
        data: { lastReminderAt: now },
      });
      const row = await tx.invoice.findFirst({
        where: { id, shop: { ownerId } },
        select: {
          number: true,
          total: true,
          status: true,
          customerId: true,
          shop: { select: { name: true } },
        },
      });
      if (!row) throw new NotFoundException('Invoice not found');
      if (!row.customerId) {
        throw new ConflictException(
          'Guest invoices have no in-app reminders: share the payment link',
        );
      }
      if (count !== 1) {
        throw new ConflictException(
          row.status === 'UNPAID'
            ? 'A reminder was sent recently'
            : 'Only unpaid invoices can be reminded',
        );
      }
      await this.notifications.create(
        row.customerId,
        {
          kind: 'REMINDER',
          title: `تذكير من ${row.shop.name}`,
          body: `فاتورة ${row.number} بانتظار الدفع · ${(row.total / 100).toFixed(2)} ر.س`,
          target: { invoiceId: id },
        },
        tx,
      );
    });
    return this.getForTrader(ownerId, id);
  }

  /**
   * The payment link of a guest invoice (customer with no account): a public page on the website where
   * the customer sees the invoice and pays online. Created once (a random 32-byte secret) and reused.
   */
  async createPayLink(ownerId: string, id: string) {
    if (!this.webUrl) {
      throw new ServiceUnavailableException(
        'Payment links are not configured (PUBLIC_WEB_URL)',
      );
    }
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, shop: { ownerId } },
      select: { status: true, customerId: true, payToken: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.customerId) {
      throw new ConflictException(
        'Payment links are for guest invoices: registered customers pay in the app',
      );
    }
    if (invoice.status !== 'UNPAID')
      throw new ConflictException('Only unpaid invoices can be paid by link');
    if (!invoice.payToken) {
      // Claimed atomically (payToken IS NULL): two taps can't create two different links.
      await withUniqueRetry(
        () =>
          this.prisma.invoice.updateMany({
            where: { id, shop: { ownerId }, payToken: null },
            data: { payToken: newPayToken() },
          }),
        isUniqueViolation,
      );
    }
    return this.getForTrader(ownerId, id);
  }

  /**
   * Optional car photo, attached once right after the invoice is created (unpaid only).
   * The claim is atomic (carPhotoFile IS NULL), so two uploads can't both win.
   */
  async setCarPhoto(ownerId: string, id: string, file: Buffer) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, shop: { ownerId } },
      select: { status: true, carPhotoFile: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status !== 'UNPAID' || invoice.carPhotoFile)
      throw new ConflictException('A car photo can no longer be added');

    const stored = await this.files.saveImage(file);
    let claimed: number;
    try {
      ({ count: claimed } = await this.prisma.invoice.updateMany({
        where: { id, shop: { ownerId }, status: 'UNPAID', carPhotoFile: null },
        data: { carPhotoFile: stored.fileName },
      }));
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
    if (claimed !== 1) {
      await this.files.delete(stored.fileName);
      throw new ConflictException('A car photo can no longer be added');
    }
    return this.getForTrader(ownerId, id);
  }

  /** Path of the car photo. `where` scopes it to the invoice's customer or shop owner (404 otherwise). */
  async carPhotoPath(where: Prisma.InvoiceWhereInput) {
    const row = await this.prisma.invoice.findFirst({
      where,
      select: { carPhotoFile: true },
    });
    if (!row?.carPhotoFile) throw new NotFoundException('Photo not found');
    return this.files.pathFor(row.carPhotoFile);
  }

  // ───────────── Internals ─────────────

  private async list(where: Prisma.InvoiceWhereInput, q: ListInvoicesQuery) {
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where,
        orderBy: { issuedAt: 'desc' },
        ...paginate(q.page, q.limit),
        select: INVOICE_SELECT,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return { items: rows.map((r) => toInvoice(r)), page: q.page, limit: q.limit, total };
  }

  private async listForShop(where: Prisma.InvoiceWhereInput, q: ListInvoicesQuery) {
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where,
        orderBy: { issuedAt: 'desc' },
        ...paginate(q.page, q.limit),
        select: TRADER_INVOICE_SELECT,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return {
      items: rows.map((r) => this.toTraderInvoice(r)),
      page: q.page,
      limit: q.limit,
      total,
    };
  }
}
