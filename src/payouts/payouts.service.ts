import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { FieldCryptoService } from '../common/crypto/field-crypto.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { randomDigits, withUniqueRetry } from '../common/random-codes.js';
import { PasswordService } from '../auth/password.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService, commissionOf } from '../settings/settings.service.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { AuditService } from '../admin/audit.service.js';
import { maskIban, parseSaudiIban } from './iban.js';

/** After a bank account change, payouts wait this long (protects against a hijacked trader session). */
export const BANK_CHANGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;

const newPayoutReference = () => `PO-${randomDigits(12)}`;
const sar = (halalas: number) => halalas / 100;

function monthStart() {
  const local = new Date(Date.now() + RIYADH_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - RIYADH_OFFSET_MS);
}

export type RevenuePeriod = 'week' | 'month' | 'year';

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Period bounds (UTC instants) and bucket start days, in Saudi time (UTC+3, no DST).
 *  - week:  the last 7 days including today, one bucket per day.
 *  - month: the current month, buckets on days 1, 8, 15, 22, 29.
 *  - year:  the current year, one bucket per month.
 */
export function revenueBuckets(period: RevenuePeriod, now: Date) {
  const local = new Date(now.getTime() + RIYADH_OFFSET_MS);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const instant = (year: number, month: number, day: number) => new Date(Date.UTC(year, month, day) - RIYADH_OFFSET_MS);
  const day = (year: number, month: number, dayOfMonth: number) => ymd(new Date(Date.UTC(year, month, dayOfMonth)));
  if (period === 'week') {
    return {
      from: instant(y, m, d - 6),
      to: instant(y, m, d + 1),
      buckets: Array.from({ length: 7 }, (_, i) => day(y, m, d - 6 + i)),
    };
  }
  if (period === 'month') {
    const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return {
      from: instant(y, m, 1),
      to: instant(y, m + 1, 1),
      buckets: [1, 8, 15, 22, 29].filter((start) => start <= days).map((start) => day(y, m, start)),
    };
  }
  return {
    from: instant(y, 0, 1),
    to: instant(y + 1, 0, 1),
    buckets: Array.from({ length: 12 }, (_, i) => day(y, i, 1)),
  };
}

export type DueStatus = 'ready' | 'hold' | 'missing-bank' | 'bank-changed' | 'below-min';

/**
 * Shop payouts. Money rules:
 *  - Only PAID invoices not yet settled (payoutId IS NULL) are due (full totals, commission on them).
 *  - What the shop bears for refunds is a debt recovered (locked + linked) by its next payout.
 *  - Recording a payout locks those invoice rows (SELECT … FOR UPDATE) and links them in the same
 *    transaction → an invoice can never be paid out twice, even with two staff clicking at once.
 *  - The staff member confirms the exact net amount they saw; if anything changed meanwhile → 409.
 *  - Commission uses the rate in force at payout time and is stored on the payout (auditable).
 */
@Injectable()
export class PayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly crypto: FieldCryptoService,
    private readonly passwords: PasswordService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── Dashboard ─────────────

  async dashboard() {
    const [bps, minPayout, dues, debts, shops, lastPayouts, history, monthTotals] = await Promise.all([
      this.settings.commissionBps(),
      this.settings.get().then((s) => s.minPayout),
      this.prisma.invoice.groupBy({
        by: ['shopId'],
        where: { status: 'PAID', payoutId: null },
        _sum: { total: true, refundedAmount: true },
        _count: { _all: true },
        _min: { paidAt: true },
      }),
      this.prisma.refund.groupBy({
        by: ['shopId'],
        where: { shopDebt: { gt: 0 }, recoveredInPayoutId: null },
        _sum: { shopDebt: true },
      }),
      this.prisma.shop.findMany({
        where: { invoices: { some: { status: 'PAID', payoutId: null } } },
        select: {
          id: true,
          name: true,
          category: { select: { id: true, name: true } },
          owner: { select: { id: true, name: true, governorate: true } },
          payoutHold: true,
          payoutHoldReason: true,
          bankAccount: { select: { bankName: true, ibanLast4: true, updatedAt: true } },
        },
      }),
      this.prisma.payout.groupBy({ by: ['shopId'], _max: { createdAt: true } }),
      this.prisma.payout.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          id: true,
          reference: true,
          gross: true,
          fee: true,
          net: true,
          recoveredRefunds: true,
          invoiceCount: true,
          bankName: true,
          ibanLast4: true,
          transferRef: true,
          note: true,
          createdAt: true,
          shop: { select: { name: true } },
          createdBy: { select: { name: true } },
        },
      }),
      this.prisma.payout.aggregate({ where: { createdAt: { gte: monthStart() } }, _sum: { net: true, fee: true }, _count: { _all: true } }),
    ]);

    const shopById = new Map(shops.map((s) => [s.id, s]));
    const debtByShop = new Map(debts.map((d) => [d.shopId, d._sum.shopDebt ?? 0]));
    const last = new Map(lastPayouts.map((p) => [p.shopId, p._max.createdAt]));
    const now = Date.now();

    const rows = dues.flatMap((d) => {
      const shop = shopById.get(d.shopId);
      if (!shop) return [];
      const refunded = d._sum.refundedAmount ?? 0;
      const gross = d._sum.total ?? 0;
      const fee = commissionOf(gross, bps);
      const refundDebt = debtByShop.get(d.shopId) ?? 0;
      const net = gross - fee - refundDebt;
      const bank = shop.bankAccount;
      const status: DueStatus = shop.payoutHold
        ? 'hold'
        : !bank
          ? 'missing-bank'
          : now - bank.updatedAt.getTime() < BANK_CHANGE_COOLDOWN_MS
            ? 'bank-changed'
            : net < minPayout
              ? 'below-min'
              : 'ready';
      return [
        {
          shopId: shop.id,
          shop: shop.name,
          city: shop.owner.governorate,
          categoryId: shop.category.id,
          category: shop.category.name,
          ownerId: shop.owner.id,
          owner: shop.owner.name,
          refunded: sar(refunded),
          refundDebt: sar(refundDebt),
          bank: bank?.bankName ?? null,
          iban: bank ? maskIban(bank.ibanLast4) : null,
          invoiceCount: d._count._all,
          oldestPaidAt: d._min.paidAt?.toISOString() ?? null,
          gross: sar(gross),
          fee: sar(fee),
          net: sar(net),
          /** Halalas — sent back unchanged when recording, to confirm the amount. */
          netHalalas: net,
          lastPayout: last.get(shop.id)?.toISOString() ?? null,
          status,
          holdReason: shop.payoutHold ? shop.payoutHoldReason : null,
        },
      ];
    });
    rows.sort((a, b) => b.net - a.net);

    const ready = rows.filter((r) => r.status === 'ready');
    return {
      rates: { commissionPct: bps / 100, minPayout: sar(minPayout) },
      kpis: {
        totalDue: rows.reduce((s, r) => s + r.net, 0),
        readyAmount: ready.reduce((s, r) => s + r.net, 0),
        readyShops: ready.length,
        blockedShops: rows.length - ready.length,
        paidThisMonth: sar(monthTotals._sum.net ?? 0),
        feesThisMonth: sar(monthTotals._sum.fee ?? 0),
        payoutsThisMonth: monthTotals._count._all,
      },
      dues: rows,
      history: history.map((p) => ({
        id: p.id,
        reference: p.reference,
        shop: p.shop.name,
        bank: p.bankName,
        iban: maskIban(p.ibanLast4),
        gross: sar(p.gross),
        fee: sar(p.fee),
        amount: sar(p.net),
        recoveredRefunds: sar(p.recoveredRefunds),
        invoiceCount: p.invoiceCount,
        transferRef: p.transferRef,
        note: p.note,
        date: p.createdAt.toISOString(),
        by: p.createdBy?.name ?? '—',
      })),
    };
  }

  /** Full IBAN for making the transfer. Every view is written to the audit log. */
  async revealBankAccount(staff: AuthStaff, shopId: string, ip?: string) {
    const account = await this.prisma.shopBankAccount.findUnique({
      where: { shopId },
      select: { bankName: true, accountHolder: true, ibanEncrypted: true, shop: { select: { name: true } } },
    });
    if (!account) throw new NotFoundException('No bank account for this shop');
    const iban = this.crypto.decrypt(account.ibanEncrypted, shopId);
    await this.audit.log({
      staffId: staff.id,
      action: 'payout.bank_view',
      summary: `عرض بيانات الحساب البنكي لمحل «${account.shop.name}»`,
      targetType: 'shop',
      targetId: shopId,
      ip,
    });
    return { bankName: account.bankName, accountHolder: account.accountHolder, iban };
  }

  async record(staff: AuthStaff, input: { shopId: string; expectedNet: number; transferRef: string; note: string }, ip?: string) {
    const { shopId, expectedNet, transferRef, note } = input;
    const [bps, minPayout] = await Promise.all([this.settings.commissionBps(), this.settings.get().then((s) => s.minPayout)]);

    const payout = await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          const shop = await tx.shop.findUnique({
            where: { id: shopId },
            select: {
              name: true,
              ownerId: true,
              payoutHold: true,
              bankAccount: { select: { bankName: true, ibanLast4: true, updatedAt: true } },
            },
          });
          if (!shop) throw new NotFoundException('Shop not found');
          if (shop.payoutHold) throw new ConflictException('Payouts to this shop are on hold');
          if (!shop.bankAccount) throw new ConflictException('The shop has no bank account');
          if (Date.now() - shop.bankAccount.updatedAt.getTime() < BANK_CHANGE_COOLDOWN_MS) {
            throw new ConflictException('The bank account was changed recently; payouts are paused for 24 hours');
          }

          // Lock the unsettled paid invoices of this shop. A concurrent payout waits here, then sees none.
          // A refund on one of them waits on the same row locks, so the amount can't change under us.
          const rows = await tx.$queryRaw<{ id: string; total: number; refundedAmount: number }[]>`
            SELECT "id", "total", "refundedAmount" FROM "Invoice"
            WHERE "shopId" = ${shopId}::uuid AND "status" = 'PAID' AND "payoutId" IS NULL
            FOR UPDATE`;
          if (rows.length === 0) throw new ConflictException('Nothing is due to this shop');
          // What the shop bears for refunds: recovered by this payout (locked → recovered exactly once).
          const debts = await tx.$queryRaw<{ id: string; shopDebt: number }[]>`
            SELECT "id", "shopDebt" FROM "Refund"
            WHERE "shopId" = ${shopId}::uuid AND "shopDebt" > 0 AND "recoveredInPayoutId" IS NULL
            FOR UPDATE`;
          const gross = rows.reduce((s, r) => s + Number(r.total), 0);
          const fee = commissionOf(gross, bps);
          const recovered = debts.reduce((s, d) => s + Number(d.shopDebt), 0);
          const net = gross - fee - recovered;
          if (net !== expectedNet) throw new ConflictException('The due amount changed; refresh and try again');
          if (net <= 0 || net < minPayout) throw new BadRequestException('The due amount is below the minimum payout');

          const created = await tx.payout.create({
            data: {
              reference: newPayoutReference(),
              shopId,
              gross,
              fee,
              net,
              commissionBps: bps,
              recoveredRefunds: recovered,
              invoiceCount: rows.length,
              bankName: shop.bankAccount.bankName,
              ibanLast4: shop.bankAccount.ibanLast4,
              transferRef,
              note,
              createdById: staff.id,
            },
            select: { id: true, reference: true, net: true },
          });
          const linked = await tx.invoice.updateMany({
            where: { id: { in: rows.map((r) => r.id) }, payoutId: null },
            data: { payoutId: created.id },
          });
          if (linked.count !== rows.length) throw new ConflictException('Invoices changed during the payout');
          if (debts.length) {
            await tx.refund.updateMany({
              where: { id: { in: debts.map((d) => d.id) }, recoveredInPayoutId: null },
              data: { recoveredInPayoutId: created.id },
            });
          }

          await this.notifications.notifyShop(
            shop.ownerId,
            'owner',
            {
              kind: 'PAYOUT',
              title: 'تم تحويل مستحقاتك',
              body:
                `حوّلنا ${(net / 100).toFixed(2)} ر.س إلى حسابك المنتهي بـ ${shop.bankAccount.ibanLast4} · ${created.reference}` +
                (recovered ? ` (بعد خصم ${(recovered / 100).toFixed(2)} ر.س مبالغ مستردة للعملاء)` : ''),
            },
            tx,
          );
          await this.audit.log(
            {
              staffId: staff.id,
              action: 'payout.record',
              summary: `سجّل تحويل ${(net / 100).toFixed(2)} ر.س لمحل «${shop.name}» (${created.reference})`,
              targetType: 'payout',
              targetId: created.id,
              ip,
            },
            tx,
          );
          return created;
        }),
      isUniqueViolation,
    );
    return { id: payout.id, reference: payout.reference, amount: sar(payout.net) };
  }

  async setHold(staff: AuthStaff, shopId: string, hold: boolean, reason: string | undefined, ip?: string) {
    const shop = await this.prisma.shop.findUnique({ where: { id: shopId }, select: { name: true } });
    if (!shop) throw new NotFoundException('Shop not found');
    if (hold && !reason) throw new BadRequestException('A reason is required');
    await this.prisma.$transaction(async (tx) => {
      await tx.shop.update({ where: { id: shopId }, data: { payoutHold: hold, payoutHoldReason: hold ? reason : null } });
      await this.audit.log(
        {
          staffId: staff.id,
          action: hold ? 'payout.hold' : 'payout.release',
          summary: hold ? `علّق مستحقات «${shop.name}»: ${reason}` : `ألغى تعليق مستحقات «${shop.name}»`,
          targetType: 'shop',
          targetId: shopId,
          ip,
        },
        tx,
      );
    });
  }

  // ───────────── Trader ─────────────

  async forTrader(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      select: {
        id: true,
        payoutHold: true,
        bankAccount: { select: { bankName: true, accountHolder: true, ibanLast4: true, updatedAt: true } },
      },
    });
    if (!shop) throw new NotFoundException('Shop not found');
    const [bps, due, payouts] = await Promise.all([
      this.settings.commissionBps(),
      this.prisma.invoice.aggregate({ where: { shopId: shop.id, status: 'PAID', payoutId: null }, _sum: { total: true }, _count: { _all: true } }),
      this.prisma.payout.findMany({
        where: { shopId: shop.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { id: true, reference: true, gross: true, fee: true, net: true, invoiceCount: true, ibanLast4: true, createdAt: true },
      }),
    ]);
    const gross = due._sum.total ?? 0;
    const fee = commissionOf(gross, bps);
    const bank = shop.bankAccount;
    return {
      /** All amounts in halalas, like the rest of the app API. */
      pending: { gross, fee, net: gross - fee, invoiceCount: due._count._all, commissionBps: bps },
      onHold: shop.payoutHold,
      bankAccount: bank
        ? {
            bankName: bank.bankName,
            accountHolder: bank.accountHolder,
            iban: maskIban(bank.ibanLast4),
            changedAt: bank.updatedAt.toISOString(),
            payoutsResumeAt:
              Date.now() - bank.updatedAt.getTime() < BANK_CHANGE_COOLDOWN_MS
                ? new Date(bank.updatedAt.getTime() + BANK_CHANGE_COOLDOWN_MS).toISOString()
                : null,
          }
        : null,
      payouts: payouts.map((p) => ({ ...p, iban: maskIban(p.ibanLast4), createdAt: p.createdAt.toISOString() })),
    };
  }

  /**
   * Revenue screen (9.8) for one period in Saudi time: paid amounts per bucket (day / week of month /
   * month), online vs cash, the platform fee on online payments (current rate, an estimate until the
   * payout is recorded), what was transferred in the period, and what is still due.
   */
  async revenueForTrader(ownerId: string, period: RevenuePeriod) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      select: { id: true, payoutHold: true, bankAccount: { select: { updatedAt: true } } },
    });
    if (!shop) throw new NotFoundException('Shop not found');

    const { from, to, buckets } = revenueBuckets(period, new Date());
    const [bps, minPayout, rows, paidOut, due] = await Promise.all([
      this.settings.commissionBps(),
      this.settings.get().then((s) => s.minPayout),
      this.prisma.$queryRaw<{ day: string; status: 'PAID' | 'PAID_CASH'; total: bigint }[]>`
        SELECT to_char("paidAt" + interval '3 hours', 'YYYY-MM-DD') AS "day", "status", SUM("total")::bigint AS "total"
        FROM "Invoice"
        WHERE "shopId" = ${shop.id}::uuid AND "status" IN ('PAID', 'PAID_CASH') AND "paidAt" >= ${from} AND "paidAt" < ${to}
        GROUP BY 1, 2`,
      this.prisma.payout.aggregate({ where: { shopId: shop.id, createdAt: { gte: from, lt: to } }, _sum: { net: true } }),
      this.prisma.invoice.aggregate({ where: { shopId: shop.id, status: 'PAID', payoutId: null }, _sum: { total: true }, _count: { _all: true } }),
    ]);

    let online = 0;
    let cash = 0;
    const totals = buckets.map(() => 0);
    for (const row of rows) {
      const amount = Number(row.total);
      if (row.status === 'PAID_CASH') cash += amount;
      else online += amount;
      // Buckets are sorted by start day; the row belongs to the last one starting on or before it.
      let index = -1;
      for (let i = 0; i < buckets.length; i++) if (buckets[i] <= row.day) index = i;
      if (index >= 0) totals[index] += amount;
    }
    const fee = commissionOf(online, bps);
    const dueGross = due._sum.total ?? 0;
    const dueFee = commissionOf(dueGross, bps);
    const bank = shop.bankAccount;
    return {
      period,
      from: from.toISOString(),
      to: to.toISOString(),
      /** start = first Saudi calendar day of the bucket ("YYYY-MM-DD"). Amounts in halalas. */
      buckets: buckets.map((start, i) => ({ start, total: totals[i] })),
      total: online + cash,
      online,
      cash,
      fee,
      commissionBps: bps,
      paidOut: paidOut._sum.net ?? 0,
      pending: { net: dueGross - dueFee, invoiceCount: due._count._all },
      minPayout,
      onHold: shop.payoutHold,
      hasBankAccount: bank !== null,
      payoutsResumeAt:
        bank && Date.now() - bank.updatedAt.getTime() < BANK_CHANGE_COOLDOWN_MS
          ? new Date(bank.updatedAt.getTime() + BANK_CHANGE_COOLDOWN_MS).toISOString()
          : null,
    };
  }

  /**
   * Sets the payout account. Requires the account password (re-authentication): a stolen session
   * alone can't redirect the shop's money. Payouts then pause for 24 h and the owner is notified.
   */
  async setBankAccount(ownerId: string, input: { iban: string; accountHolder: string; password: string }) {
    const [user, shop] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: ownerId }, select: { passwordHash: true } }),
      this.prisma.shop.findUnique({ where: { ownerId }, select: { id: true } }),
    ]);
    if (!(await this.passwords.verify(user.passwordHash, input.password))) {
      throw new BadRequestException('Password is incorrect');
    }
    if (!shop) throw new NotFoundException('Shop not found');
    const parsed = parseSaudiIban(input.iban);
    if (!parsed) throw new BadRequestException('iban: invalid Saudi IBAN');

    const data = {
      bankName: parsed.bankName,
      accountHolder: input.accountHolder,
      ibanEncrypted: this.crypto.encrypt(parsed.iban, shop.id),
      ibanLast4: parsed.last4,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.shopBankAccount.upsert({ where: { shopId: shop.id }, create: { shopId: shop.id, ...data }, update: data });
      await this.notifications.notifyShop(
        ownerId,
        'owner',
        {
          kind: 'ANNOUNCEMENT',
          title: 'تم تحديث الحساب البنكي',
          body: `أصبح حساب التحويل المنتهي بـ ${parsed.last4}. إذا لم تقم بهذا التغيير تواصل مع الدعم فوراً.`,
        },
        tx,
      );
    });
    return this.forTrader(ownerId);
  }
}
