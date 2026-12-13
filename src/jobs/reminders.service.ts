import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';

const HOUR = 60 * 60 * 1000;
const BATCH = 200;
/** Overdue reminders: at most this many in total per invoice, spaced by OVERDUE_GAP. */
const MAX_REMINDERS = 4;
const OVERDUE_GAP = 72 * HOUR;

const money = (halalas: number) => `${(halalas / 100).toFixed(2)} ر.س`;

/**
 * Payment reminders, once a day at 10:00 Riyadh time (no night-time notifications).
 *  - "Due soon": unpaid invoices due within 24 h (once, and not for invoices issued in the last 12 h).
 *  - "Overdue": every 3 days, up to 4 reminders in total.
 * Each reminder is CLAIMED with a conditional UPDATE before the notification is written, in one
 * transaction → running on several instances (or twice) can never send duplicates.
 * Can be switched off from the dashboard (settings.overdueReminders).
 */
@Injectable()
export class RemindersService {
  private readonly logger = new Logger(RemindersService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  @Cron('0 0 10 * * *', { name: 'payment-reminders', timeZone: 'Asia/Riyadh' })
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      if (!(await this.settings.get()).overdueReminders) return;
      const dueSoon = await this.sendDueSoon();
      const overdue = await this.sendOverdue();
      if (dueSoon || overdue) this.logger.log(`Payment reminders sent: ${dueSoon} due soon, ${overdue} overdue`);
    } catch (error) {
      this.logger.error('Payment reminders failed', error instanceof Error ? error.stack : undefined);
    } finally {
      this.running = false;
    }
  }

  private async sendDueSoon() {
    const now = new Date();
    const rows = await this.prisma.invoice.findMany({
      where: {
        status: 'UNPAID',
        reminderCount: 0,
        // In-app reminders need an account (guest invoices get the shop's payment link instead).
        customerId: { not: null },
        dueDate: { gte: now, lt: new Date(now.getTime() + 24 * HOUR) },
        issuedAt: { lt: new Date(now.getTime() - 12 * HOUR) },
      },
      take: BATCH,
      select: { id: true, number: true, total: true, customerId: true, shop: { select: { name: true } } },
    });
    let sent = 0;
    for (const inv of rows) {
      if (!inv.customerId) continue;
      const ok = await this.claimAndNotify(inv.id, { reminderCount: 0 }, now, {
        userId: inv.customerId,
        title: 'فاتورة تستحق قريباً',
        body: `فاتورة ${inv.number} من ${inv.shop.name} تستحق خلال يوم · ${money(inv.total)}`,
      });
      if (ok) sent++;
    }
    return sent;
  }

  private async sendOverdue() {
    const now = new Date();
    const gapStart = new Date(now.getTime() - OVERDUE_GAP);
    const rows = await this.prisma.invoice.findMany({
      where: {
        status: 'UNPAID',
        customerId: { not: null },
        dueDate: { lt: now },
        reminderCount: { lt: MAX_REMINDERS },
        OR: [{ lastReminderAt: null }, { lastReminderAt: { lt: gapStart } }],
      },
      orderBy: { dueDate: 'asc' },
      take: BATCH,
      select: { id: true, number: true, total: true, customerId: true, reminderCount: true, shop: { select: { name: true } } },
    });
    let sent = 0;
    for (const inv of rows) {
      if (!inv.customerId) continue;
      const ok = await this.claimAndNotify(
        inv.id,
        { reminderCount: inv.reminderCount, OR: [{ lastReminderAt: null }, { lastReminderAt: { lt: gapStart } }] },
        now,
        {
          userId: inv.customerId,
          title: 'فاتورة متأخرة السداد',
          body: `فاتورة ${inv.number} من ${inv.shop.name} تجاوزت موعد الاستحقاق · ${money(inv.total)}`,
        },
      );
      if (ok) sent++;
    }
    return sent;
  }

  private async claimAndNotify(
    invoiceId: string,
    expected: { reminderCount: number; OR?: object[] },
    now: Date,
    message: { userId: string; title: string; body: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.invoice.updateMany({
        where: { id: invoiceId, status: 'UNPAID', ...expected },
        data: { reminderCount: { increment: 1 }, lastReminderAt: now },
      });
      if (claimed.count !== 1) return false; // paid meanwhile, or another instance got it
      await this.notifications.create(
        message.userId,
        { kind: 'REMINDER', title: message.title, body: message.body, target: { invoiceId } },
        tx,
      );
      return true;
    });
  }
}
