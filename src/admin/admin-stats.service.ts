import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService, commissionOf } from '../settings/settings.service.js';

const sar = (halalas: number) => halalas / 100;

/** Platform report for any period (dates in Riyadh time), plus all-time totals. */
@Injectable()
export class AdminStatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async report(from: Date, to: Date) {
    const bps = await this.settings.commissionBps();
    const paidInRange = { status: 'PAID' as const, paidAt: { gte: from, lt: to } };
    const [
      shopsByStatus,
      customers,
      traders,
      newCustomers,
      newShops,
      issued,
      paid,
      payouts,
      daily,
    ] = await Promise.all([
      this.prisma.shop.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.user.count({ where: { role: 'CUSTOMER', phoneVerifiedAt: { not: null }, deletedAt: null } }),
      this.prisma.user.count({ where: { role: 'TRADER', phoneVerifiedAt: { not: null }, deletedAt: null } }),
      this.prisma.user.count({ where: { role: 'CUSTOMER', phoneVerifiedAt: { not: null }, deletedAt: null, createdAt: { gte: from, lt: to } } }),
      this.prisma.shop.count({ where: { status: 'APPROVED', reviewedAt: { gte: from, lt: to } } }),
      this.prisma.invoice.aggregate({ where: { issuedAt: { gte: from, lt: to } }, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.invoice.aggregate({ where: paidInRange, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.payout.aggregate({ where: { createdAt: { gte: from, lt: to } }, _count: { _all: true }, _sum: { net: true, fee: true } }),
      // Parameterised tagged template (values are bound, never interpolated into SQL).
      this.prisma.$queryRaw<{ day: string; total: bigint; count: bigint }[]>`
        SELECT to_char(date_trunc('day', "paidAt" + interval '3 hours'), 'YYYY-MM-DD') AS day,
               SUM("total")::bigint AS total, COUNT(*)::bigint AS count
        FROM "Invoice" WHERE "status" = 'PAID' AND "paidAt" >= ${from} AND "paidAt" < ${to}
        GROUP BY 1 ORDER BY 1`,
    ]);

    const byStatus = Object.fromEntries(shopsByStatus.map((s) => [s.status, s._count._all]));
    const paidTotal = paid._sum.total ?? 0;
    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      totals: {
        customers,
        traders,
        shops: {
          total: shopsByStatus.reduce((n, s) => n + s._count._all, 0),
          active: byStatus.APPROVED ?? 0,
          pending: byStatus.PENDING ?? 0,
          changesRequested: byStatus.CHANGES_REQUESTED ?? 0,
          suspended: byStatus.SUSPENDED ?? 0,
          rejected: byStatus.REJECTED ?? 0,
          draft: byStatus.DRAFT ?? 0,
        },
      },
      period: {
        newCustomers,
        newShops,
        invoicesIssued: issued._count._all,
        invoicedAmount: sar(issued._sum.total ?? 0),
        invoicesPaid: paid._count._all,
        /** Gross collected from customers (incl. VAT). */
        payments: sar(paidTotal),
        /** Platform revenue at the current commission rate. */
        platformFees: sar(commissionOf(paidTotal, bps)),
        payoutsCount: payouts._count._all,
        payoutsAmount: sar(payouts._sum.net ?? 0),
      },
      daily: daily.map((d) => ({ day: d.day, amount: sar(Number(d.total)), count: Number(d.count) })),
    };
  }
}
