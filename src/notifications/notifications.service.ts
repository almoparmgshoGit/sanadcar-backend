import { Injectable } from '@nestjs/common';
import type { NotificationKind, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { paginate } from '../common/validation.js';
import type { ShopPermission } from '../common/auth/shop.js';

type Db = PrismaService | Prisma.TransactionClient;

/** Navigation target in the app. traderInvoiceId opens the issuing shop's view of the invoice. */
export type NotificationTarget =
  | { invoiceId: string }
  | { traderInvoiceId: string }
  | { shopId: string }
  /** Shop owner: one of their shop's reviews (opens the reviews screen). */
  | { reviewId: string }
  /** Shop staff: an invitation or a change to the employee's job (opens "my job"). */
  | { shopJobId: string }
  /** Shop owner: an employee accepted, declined or left (opens the employee). */
  | { shopMemberId: string };

/** Per-type switches a user can turn off (shop owner settings). */
export type NotificationPreference = 'notifyPayments' | 'notifyReviews';

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Server-generated notifications only; there is no endpoint for clients to create them.
   * With `preference`, nothing is created when the recipient switched that type off.
   */
  async create(
    userId: string,
    data: { kind: NotificationKind; title: string; body: string; target?: NotificationTarget },
    db: Db = this.prisma,
    options: { preference?: NotificationPreference } = {},
  ) {
    if (options.preference) {
      const prefs = await db.user.findUnique({
        where: { id: userId },
        select: { notifyPayments: true, notifyReviews: true },
      });
      if (prefs && !prefs[options.preference]) return null;
    }
    return db.notification.create({
      data: { userId, kind: data.kind, title: data.title.slice(0, 120), body: data.body.slice(0, 300), target: data.target },
      select: { id: true },
    });
  }

  /**
   * A notification about a shop: to the owner, and to each ACTIVE employee whose permissions cover it
   * (`audience`). Each recipient gets their own row, tagged with the shop, so it shows only in shop mode.
   * `preference` (owner settings) applies to the owner only.
   */
  async notifyShop(
    ownerId: string,
    audience: ShopPermission | 'owner',
    data: { kind: NotificationKind; title: string; body: string; target?: NotificationTarget },
    db: Db = this.prisma,
    options: { preference?: NotificationPreference } = {},
  ) {
    const shop = await db.shop.findUnique({
      where: { ownerId },
      select: {
        id: true,
        owner: { select: { notifyPayments: true, notifyReviews: true } },
        members: audience === 'owner' ? false : { where: { status: 'ACTIVE', userId: { not: null }, permissions: { has: audience } }, select: { userId: true } },
      },
    });
    if (!shop) return;
    const recipients = new Set<string>();
    if (!options.preference || shop.owner[options.preference]) recipients.add(ownerId);
    for (const m of shop.members ?? []) if (m.userId) recipients.add(m.userId);
    if (recipients.size === 0) return;
    await db.notification.createMany({
      data: [...recipients].map((userId) => ({
        userId,
        shopId: shop.id,
        kind: data.kind,
        title: data.title.slice(0, 120),
        body: data.body.slice(0, 300),
        target: data.target,
      })),
    });
  }

  /** `shopId` null = the personal (customer mode) list; a shop id = that shop's list (shop mode). */
  async list(userId: string, shopId: string | null, page: number, limit: number) {
    const where = { userId, shopId };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(page, limit),
        select: { id: true, kind: true, title: true, body: true, target: true, readAt: true, createdAt: true },
      }),
      this.prisma.notification.count({ where }),
    ]);
    return { items, page, limit, total };
  }

  async unreadCount(userId: string, shopId: string | null) {
    return { count: await this.prisma.notification.count({ where: { userId, shopId, readAt: null } }) };
  }

  /** userId (and the scope) in the WHERE clause: marking someone else's notification is a silent no-op (no IDOR). */
  async markRead(userId: string, shopId: string | null, id: string) {
    await this.prisma.notification.updateMany({ where: { id, userId, shopId, readAt: null }, data: { readAt: new Date() } });
  }

  async markAllRead(userId: string, shopId: string | null) {
    await this.prisma.notification.updateMany({ where: { userId, shopId, readAt: null }, data: { readAt: new Date() } });
  }
}
