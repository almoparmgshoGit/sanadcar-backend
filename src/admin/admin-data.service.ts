import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { InvoiceStatus, Prisma, ShopStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService, commissionOf } from '../settings/settings.service.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ShopsService } from '../shops/shops.service.js';
import { AuditService } from './audit.service.js';

/** Upper bound of rows a single dashboard list returns (filtering happens in the dashboard). */
const LIST_CAP = 1000;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Start of a calendar month in Riyadh time (0 = this month, -1 = last month…), as a UTC instant. */
function monthStart(offset = 0) {
  const local = new Date(Date.now() + RIYADH_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1) - RIYADH_OFFSET_MS);
}

const sar = (halalas: number) => halalas / 100;
/** Percent change, or null when there is no previous value to compare with. */
const change = (current: number, previous: number) =>
  previous === 0 ? null : Math.round(((current - previous) / previous) * 100);
/** Short display code from a UUID, e.g. "SH-4F2A9C". The UUID stays the real identifier. */
const code = (prefix: string, id: string) => `${prefix}-${id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
const formatPhone = (phone: string) => `+966 ${phone.replace(/^(\d{2})(\d{3})(\d{4})$/, '$1 $2 $3')}`;
/** A guest invoice's customer (no Sanad Car account) when the shop didn't type a name. */
const GUEST_LABEL = 'عميل غير مسجّل';

function invoiceStatus(row: { status: InvoiceStatus; dueDate: Date }) {
  if (row.status === 'UNPAID') return row.dueDate < new Date() ? 'overdue' : 'unpaid';
  if (row.status === 'PAID_CASH') return 'paid';
  return row.status.toLowerCase() as 'processing' | 'paid' | 'cancelled';
}

const SHOP_STATUS: Record<ShopStatus, string> = {
  DRAFT: 'draft',
  PENDING: 'pending',
  CHANGES_REQUESTED: 'changes',
  APPROVED: 'active',
  REJECTED: 'rejected',
  SUSPENDED: 'suspended',
};

const INVOICE_SELECT = {
  id: true,
  number: true,
  status: true,
  car: true,
  subtotal: true,
  vat: true,
  vatBps: true,
  total: true,
  dueDate: true,
  issuedAt: true,
  paidAt: true,
  cancelledAt: true,
  shop: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true, phone: true } },
  guestPhone: true,
  guestName: true,
  items: { orderBy: { sortOrder: 'asc' }, select: { name: true, quantity: true, amount: true } },
  payment: { select: { method: true, transactionId: true } },
} satisfies Prisma.InvoiceSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_SELECT }>;

/** Invoice as the dashboard shows it. Amounts in SAR. Only what the staff screens need. */
function toAdminInvoice(row: InvoiceRow, bps: number) {
  const status = invoiceStatus(row);
  const fee = row.status === 'PAID' ? commissionOf(row.total, bps) : 0;
  return {
    id: row.number,
    uuid: row.id,
    shopId: row.shop.id,
    shop: row.shop.name,
    /** Null for a guest invoice (the number has no account): no customer page to open. */
    customerId: row.customer?.id ?? null,
    customer: row.customer?.name ?? row.guestName ?? GUEST_LABEL,
    customerPhone: formatPhone(row.customer?.phone ?? row.guestPhone ?? ''),
    guest: row.customer === null,
    car: row.car,
    amount: sar(row.total),
    subtotal: sar(row.subtotal),
    vat: sar(row.vat),
    vatPct: row.vatBps / 100,
    method: row.status === 'PAID_CASH' ? 'cash' : (row.payment?.method.toLowerCase() ?? null),
    transactionId: row.payment?.transactionId ?? null,
    status,
    issuedAt: row.issuedAt.toISOString(),
    dueDate: row.dueDate.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    platformFee: sar(fee),
    shopPayout: row.status === 'PAID' ? sar(row.total - fee) : 0,
    lines: row.items.map((i) => ({ name: i.quantity > 1 ? `${i.name} × ${i.quantity}` : i.name, amount: sar(i.amount) })),
  };
}

/**
 * Read models and actions for the staff dashboard. Every mutation is written to the audit log.
 * Lists are capped (LIST_CAP) and filtered in the dashboard for now; server-side paging comes with volume.
 */
@Injectable()
export class AdminDataService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly shops: ShopsService,
    private readonly notifications: NotificationsService,
    private readonly files: FileStorageService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ───────────── Overview ─────────────

  async overview() {
    const m0 = monthStart(0);
    const m1 = monthStart(-1);
    const m11 = monthStart(-11);
    const paid = (from: Date, to?: Date) =>
      this.prisma.invoice.aggregate({
        where: { status: 'PAID', paidAt: { gte: from, ...(to && { lt: to }) } },
        _sum: { total: true },
      });

    const bps = await this.settings.commissionBps();
    const [
      activeShops,
      newShops,
      thisMonth,
      lastMonth,
      invoicesThisMonth,
      invoicesLastMonth,
      allPaid,
      shopsWithSales,
      monthly,
      byCategory,
      categories,
      recent,
      requests,
    ] = await Promise.all([
      this.prisma.shop.count({ where: { status: 'APPROVED' } }),
      this.prisma.shop.count({ where: { status: 'APPROVED', reviewedAt: { gte: m0 } } }),
      paid(m0),
      paid(m1, m0),
      this.prisma.invoice.count({ where: { issuedAt: { gte: m0 } } }),
      this.prisma.invoice.count({ where: { issuedAt: { gte: m1, lt: m0 } } }),
      this.prisma.invoice.aggregate({ where: { status: 'PAID', payoutId: null }, _sum: { total: true } }),
      this.prisma.invoice.groupBy({ by: ['shopId'], where: { status: 'PAID', payoutId: null } }),
      // Parameterised tagged template (no string interpolation into SQL).
      this.prisma.$queryRaw<{ month: string; total: bigint }[]>`
        SELECT to_char(date_trunc('month', "paidAt" + interval '3 hours'), 'YYYY-MM') AS month, SUM("total")::bigint AS total
        FROM "Invoice" WHERE "status" = 'PAID' AND "paidAt" >= ${m11}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.shop.groupBy({ by: ['categoryId'], where: { status: 'APPROVED' }, _count: { _all: true } }),
      this.prisma.category.findMany({ select: { id: true, name: true } }),
      this.prisma.invoice.findMany({ orderBy: { issuedAt: 'desc' }, take: 4, select: INVOICE_SELECT }),
      this.prisma.shop.findMany({
        where: { status: 'PENDING' },
        orderBy: { submittedAt: 'desc' },
        take: 4,
        select: { id: true, name: true, submittedAt: true, category: { select: { name: true } }, owner: { select: { governorate: true } } },
      }),
    ]);

    const monthPayments = thisMonth._sum.total ?? 0;
    const lastMonthPayments = lastMonth._sum.total ?? 0;
    const totals = new Map(monthly.map((m) => [m.month, Number(m.total)]));
    const months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(monthStart(i - 11).getTime() + RIYADH_OFFSET_MS);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      return { month: key, amount: sar(totals.get(key) ?? 0) };
    });
    const names = new Map(categories.map((c) => [c.id, c.name]));
    const totalPaid = allPaid._sum.total ?? 0;

    return {
      generatedAt: new Date().toISOString(),
      kpis: {
        activeShops: { value: activeShops, newThisMonth: newShops },
        // Paid invoices not yet settled to the shop, net of commission.
        pendingPayouts: { value: sar(totalPaid - commissionOf(totalPaid, bps)), shops: shopsWithSales.length },
        monthInvoices: { value: invoicesThisMonth, change: change(invoicesThisMonth, invoicesLastMonth) },
        monthPayments: { value: sar(monthPayments), change: change(monthPayments, lastMonthPayments) },
      },
      monthlyPayments: months,
      shopsByCategory: byCategory
        .map((c) => ({ name: names.get(c.categoryId) ?? c.categoryId, count: c._count._all }))
        .sort((a, b) => b.count - a.count),
      recentInvoices: recent.map((r) => toAdminInvoice(r, bps)),
      joinRequests: requests.map((r) => ({
        id: r.id,
        code: code('REQ', r.id),
        shop: r.name,
        category: r.category.name,
        city: r.owner.governorate,
        submittedAt: r.submittedAt?.toISOString() ?? null,
      })),
    };
  }

  // ───────────── Shops ─────────────

  async listShops() {
    const m0 = monthStart(0);
    const [rows, revenue] = await Promise.all([
      this.prisma.shop.findMany({
        orderBy: { createdAt: 'desc' },
        take: LIST_CAP,
        select: {
          id: true,
          name: true,
          crNumber: true,
          status: true,
          verified: true,
          ratingSum: true,
          reviewsCount: true,
          submittedAt: true,
          category: { select: { name: true } },
          owner: { select: { name: true, governorate: true } },
          _count: { select: { invoices: true } },
        },
      }),
      this.prisma.invoice.groupBy({ by: ['shopId'], where: { status: 'PAID', paidAt: { gte: m0 } }, _sum: { total: true } }),
    ]);
    const monthRevenue = new Map(revenue.map((r) => [r.shopId, r._sum.total ?? 0]));
    return rows.map((s) => ({
      id: s.id,
      code: code('SH', s.id),
      name: s.name,
      owner: s.owner.name,
      cr: s.crNumber,
      category: s.category.name,
      city: s.owner.governorate,
      rating: s.reviewsCount ? Math.round((s.ratingSum / s.reviewsCount) * 10) / 10 : null,
      invoices: s._count.invoices,
      monthRevenue: sar(monthRevenue.get(s.id) ?? 0),
      status: SHOP_STATUS[s.status],
      verified: s.verified,
      submittedAt: s.submittedAt?.toISOString() ?? null,
    }));
  }

  async shopDetails(id: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        categoryId: true,
        crNumber: true,
        phone: true,
        address: true,
        about: true,
        days: true,
        opensAt: true,
        closesAt: true,
        reviewNote: true,
        attempt: true,
        submittedAt: true,
        createdAt: true,
        latitude: true,
        longitude: true,
        owner: {
          select: {
            id: true,
            name: true,
            phone: true,
            region: true,
            governorate: true,
            status: true,
            createdAt: true,
            sessions: { where: { revokedAt: null }, orderBy: { lastUsedAt: 'desc' }, take: 1, select: { lastUsedAt: true } },
          },
        },
        services: { orderBy: { sortOrder: 'asc' }, select: { name: true, price: true, priceFrom: true, duration: true } },
        photos: { orderBy: { sortOrder: 'asc' }, select: { id: true } },
      },
    });
    if (!shop) throw new NotFoundException('Shop not found');
    return {
      /** Raw values for the staff editor (phone without +966, prices in SAR). */
      edit: {
        name: shop.name,
        categoryId: shop.categoryId,
        crNumber: shop.crNumber,
        phone: shop.phone,
        about: shop.about,
        address: shop.address,
        latitude: shop.latitude,
        longitude: shop.longitude,
        days: shop.days,
        opensAt: shop.opensAt,
        closesAt: shop.closesAt,
        services: shop.services.map((s) => ({ name: s.name, price: sar(s.price), priceFrom: s.priceFrom, duration: s.duration })),
      },
      owner: {
        name: shop.owner.name,
        phone: shop.owner.phone,
        region: shop.owner.region,
        governorate: shop.owner.governorate,
        suspended: shop.owner.status === 'SUSPENDED',
        lastSeenAt: shop.owner.sessions[0]?.lastUsedAt.toISOString() ?? null,
      },
      id: shop.id,
      phone: formatPhone(shop.phone),
      ownerPhone: formatPhone(shop.owner.phone),
      address: shop.address,
      about: shop.about,
      location: { latitude: shop.latitude, longitude: shop.longitude },
      reviewNote: shop.reviewNote,
      attempt: shop.attempt,
      submittedAt: shop.submittedAt?.toISOString() ?? null,
      registeredAt: shop.owner.createdAt.toISOString(),
      photoIds: shop.photos.map((p) => p.id),
      services: shop.services.map((s) => ({ name: s.name, price: sar(s.price), priceFrom: s.priceFrom })),
    };
  }

  async shopPhotoPath(shopId: string, photoId: string) {
    const photo = await this.prisma.shopPhoto.findFirst({ where: { id: photoId, shopId }, select: { fileName: true } });
    if (!photo) throw new NotFoundException();
    return this.files.pathFor(photo.fileName);
  }

  async reviewShop(
    staff: AuthStaff,
    id: string,
    decision: { decision: 'approve' } | { decision: 'request_changes' | 'reject'; note: string },
    ip?: string,
  ) {
    const shop = await this.prisma.shop.findUnique({ where: { id }, select: { name: true } });
    if (!shop) throw new NotFoundException('Shop not found');
    await this.shops.review(id, decision);
    const verb =
      decision.decision === 'approve' ? 'اعتمد' : decision.decision === 'reject' ? 'رفض طلب انضمام' : 'طلب تعديل طلب انضمام';
    await this.audit.log({
      staffId: staff.id,
      action: `shop.${decision.decision}`,
      summary: `${verb} «${shop.name}»`,
      targetType: 'shop',
      targetId: id,
      ip,
    });
  }

  async setShopSuspended(staff: AuthStaff, id: string, suspended: boolean, note: string | undefined, ip?: string) {
    const shop = await this.prisma.shop.findUnique({ where: { id }, select: { name: true } });
    if (!shop) throw new NotFoundException('Shop not found');
    await this.shops.setSuspended(id, suspended, note);
    await this.audit.log({
      staffId: staff.id,
      action: suspended ? 'shop.suspend' : 'shop.reactivate',
      summary: `${suspended ? 'أوقف' : 'أعاد تفعيل'} محل «${shop.name}»`,
      targetType: 'shop',
      targetId: id,
      ip,
    });
  }

  // ───────────── Customers ─────────────

  async listCustomers() {
    const m0 = monthStart(0);
    const m1 = monthStart(-1);
    const now = new Date();
    const [users, byStatus, overdue, lastSeen, cars, paidThisMonth, paidLastMonth, newThisMonth, newLastMonth, avgPaid] =
      await Promise.all([
        this.prisma.user.findMany({
          where: { role: 'CUSTOMER', phoneVerifiedAt: { not: null }, deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: LIST_CAP,
          select: { id: true, name: true, phone: true, region: true, governorate: true, status: true, createdAt: true },
        }),
        this.prisma.invoice.groupBy({ by: ['customerId', 'status'], _count: { _all: true }, _sum: { total: true } }),
        this.prisma.invoice.groupBy({ by: ['customerId'], where: { status: 'UNPAID', dueDate: { lt: now } } }),
        this.prisma.session.groupBy({ by: ['userId'], _max: { lastUsedAt: true } }),
        this.prisma.invoice.findMany({
          distinct: ['customerId'],
          orderBy: [{ customerId: 'asc' }, { issuedAt: 'desc' }],
          select: { customerId: true, car: true },
        }),
        this.prisma.invoice.groupBy({ by: ['customerId'], where: { status: 'PAID', paidAt: { gte: m0 } } }),
        this.prisma.invoice.groupBy({ by: ['customerId'], where: { status: 'PAID', paidAt: { gte: m1, lt: m0 } } }),
        this.prisma.user.count({ where: { role: 'CUSTOMER', phoneVerifiedAt: { not: null }, createdAt: { gte: m0 } } }),
        this.prisma.user.count({ where: { role: 'CUSTOMER', phoneVerifiedAt: { not: null }, createdAt: { gte: m1, lt: m0 } } }),
        this.prisma.invoice.aggregate({ where: { status: 'PAID' }, _avg: { total: true } }),
      ]);

    const stats = new Map<string, { count: number; paid: number; due: number }>();
    for (const g of byStatus) {
      if (!g.customerId) continue; // guest invoices belong to no customer account
      const s = stats.get(g.customerId) ?? { count: 0, paid: 0, due: 0 };
      s.count += g._count._all;
      if (g.status === 'PAID') s.paid += g._sum.total ?? 0;
      if (g.status === 'UNPAID' || g.status === 'PROCESSING') s.due += g._sum.total ?? 0;
      stats.set(g.customerId, s);
    }
    const overdueSet = new Set(overdue.map((o) => o.customerId));
    const seen = new Map(lastSeen.map((s) => [s.userId, s._max.lastUsedAt]));
    const car = new Map(cars.map((c) => [c.customerId, c.car]));

    return {
      kpis: {
        overdueCustomers: overdueSet.size,
        avgInvoice: sar(Math.round(avgPaid._avg.total ?? 0)),
        paidThisMonth: { value: paidThisMonth.length, change: change(paidThisMonth.length, paidLastMonth.length) },
        newThisMonth: { value: newThisMonth, change: change(newThisMonth, newLastMonth) },
      },
      customers: users.map((u) => {
        const s = stats.get(u.id) ?? { count: 0, paid: 0, due: 0 };
        return {
          id: u.id,
          code: code('C', u.id),
          name: u.name,
          phone: formatPhone(u.phone),
          city: u.governorate,
          district: u.region,
          car: car.get(u.id) ?? '—',
          joinedAt: u.createdAt.toISOString(),
          lastSeenAt: seen.get(u.id)?.toISOString() ?? null,
          invoiceCount: s.count,
          totalPaid: sar(s.paid),
          due: sar(s.due),
          status: u.status === 'SUSPENDED' ? 'suspended' : overdueSet.has(u.id) ? 'overdue' : 'active',
        };
      }),
    };
  }

  /** Suspending signs the customer out everywhere immediately. Staff can't touch traders/admins here. */
  async setCustomerSuspended(staff: AuthStaff, id: string, suspended: boolean, ip?: string) {
    const user = await this.prisma.user.findFirst({ where: { id, role: 'CUSTOMER' }, select: { name: true } });
    if (!user) throw new NotFoundException('Customer not found');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { status: suspended ? 'SUSPENDED' : 'ACTIVE' } });
      if (suspended) {
        await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: now, revokedReason: 'suspended' } });
      }
      await this.audit.log(
        {
          staffId: staff.id,
          action: suspended ? 'customer.suspend' : 'customer.reactivate',
          summary: `${suspended ? 'أوقف' : 'أعاد تفعيل'} حساب العميل «${user.name}»`,
          targetType: 'user',
          targetId: id,
          ip,
        },
        tx,
      );
    });
  }

  async notifyCustomer(staff: AuthStaff, id: string, message: string, ip?: string) {
    const user = await this.prisma.user.findFirst({ where: { id, role: { in: ['CUSTOMER', 'TRADER'] } }, select: { name: true } });
    if (!user) throw new NotFoundException('Customer not found');
    await this.prisma.$transaction(async (tx) => {
      await this.notifications.create(id, { kind: 'ANNOUNCEMENT', title: 'رسالة من فريق سند كار', body: message }, tx);
      await this.audit.log(
        { staffId: staff.id, action: 'customer.notify', summary: `أرسل إشعاراً إلى «${user.name}»`, targetType: 'user', targetId: id, ip },
        tx,
      );
    });
  }

  // ───────────── Invoices ─────────────

  async listInvoices() {
    const bps = await this.settings.commissionBps();
    const m0 = monthStart(0);
    const m1 = monthStart(-1);
    const now = new Date();
    const [rows, paidThis, paidLast, overdue, unpaid] = await Promise.all([
      this.prisma.invoice.findMany({ orderBy: { issuedAt: 'desc' }, take: LIST_CAP, select: INVOICE_SELECT }),
      this.prisma.invoice.aggregate({ where: { status: 'PAID', paidAt: { gte: m0 } }, _sum: { total: true } }),
      this.prisma.invoice.aggregate({ where: { status: 'PAID', paidAt: { gte: m1, lt: m0 } }, _sum: { total: true } }),
      this.prisma.invoice.aggregate({ where: { status: 'UNPAID', dueDate: { lt: now } }, _sum: { total: true }, _count: { _all: true } }),
      this.prisma.invoice.aggregate({ where: { status: 'UNPAID', dueDate: { gte: now } }, _sum: { total: true }, _count: { _all: true } }),
    ]);
    const thisMonth = paidThis._sum.total ?? 0;
    const lastMonth = paidLast._sum.total ?? 0;
    return {
      rates: { commissionPct: bps / 100, vatPct: (await this.settings.vatBps()) / 100 },
      kpis: {
        platformFees: { value: sar(commissionOf(thisMonth, bps)), change: change(commissionOf(thisMonth, bps), commissionOf(lastMonth, bps)) },
        overdue: { value: sar(overdue._sum.total ?? 0), count: overdue._count._all },
        unpaid: { value: sar(unpaid._sum.total ?? 0), count: unpaid._count._all },
        monthPayments: { value: sar(thisMonth), change: change(thisMonth, lastMonth) },
      },
      invoices: rows.map((r) => toAdminInvoice(r, bps)),
    };
  }

  /** Re-sends a payment reminder (unpaid) or the receipt (paid) to the customer as an in-app notification. */
  async sendInvoiceNotice(staff: AuthStaff, number: string, kind: 'reminder' | 'receipt', ip?: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { number },
      select: { id: true, status: true, total: true, customerId: true, shop: { select: { name: true } } },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const { customerId } = invoice;
    if (!customerId) throw new ConflictException('Guest invoice: the customer has no account to notify');
    if (kind === 'reminder' && invoice.status !== 'UNPAID') throw new ConflictException('Invoice is not unpaid');
    if (kind === 'receipt' && invoice.status !== 'PAID') throw new ConflictException('Invoice is not paid');

    const amount = `${(invoice.total / 100).toFixed(2)} ر.س`;
    await this.prisma.$transaction(async (tx) => {
      await this.notifications.create(
        customerId,
        kind === 'reminder'
          ? { kind: 'REMINDER', title: 'تذكير بالدفع', body: `فاتورة ${number} من ${invoice.shop.name} بانتظار الدفع · ${amount}`, target: { invoiceId: invoice.id } }
          : { kind: 'PAID', title: 'إيصال الدفع', body: `تم دفع فاتورة ${number} من ${invoice.shop.name} · ${amount}`, target: { invoiceId: invoice.id } },
        tx,
      );
      await this.audit.log(
        {
          staffId: staff.id,
          action: `invoice.${kind}`,
          summary: kind === 'reminder' ? `أرسل تذكيراً بالدفع للفاتورة ${number}` : `أرسل إيصال الفاتورة ${number}`,
          targetType: 'invoice',
          targetId: invoice.id,
          ip,
        },
        tx,
      );
    });
  }
}
