import { Controller, Get, Injectable, Module } from '@nestjs/common';
import type { AuthUser } from '../common/auth/auth-user.js';
import { CurrentUser } from '../common/auth/decorators.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CurrentShop, ShopAccess, type ShopActor, type ShopPermission } from '../common/auth/shop.js';

/**
 * Counters for the app's tab bar / bell badges, in one cheap request (counts only, no rows).
 * Everything is scoped by the caller's id from the token — no ids in the URL.
 */
@Injectable()
class BadgesService {
  constructor(private readonly prisma: PrismaService) {}

  async forCustomer(userId: string) {
    const [unpaidInvoices, unreadNotifications] = await this.prisma.$transaction([
      // Waiting for payment. PROCESSING (a payment already running) is not counted.
      this.prisma.invoice.count({ where: { customerId: userId, status: 'UNPAID' } }),
      // Personal notifications only: shop notifications are counted in shop mode.
      this.prisma.notification.count({ where: { userId, shopId: null, readAt: null } }),
    ]);
    return { unpaidInvoices, unreadNotifications };
  }

  /** Counts the caller may see: an employee gets only the parts their permissions cover, and their own notifications. */
  async forShop(actor: ShopActor) {
    const shop = { ownerId: actor.ownerId };
    const can = (p: ShopPermission) => actor.permissions.includes(p);
    const [unpaidInvoices, unreadNotifications] = await Promise.all([
      can('invoices.view') ? this.prisma.invoice.count({ where: { shop, status: 'UNPAID' } }) : 0,
      actor.shopId ? this.prisma.notification.count({ where: { userId: actor.userId, shopId: actor.shopId, readAt: null } }) : 0,
    ]);
    return { unpaidInvoices, unreadNotifications };
  }

}

@Controller('me/badges')
class CustomerBadgesController {
  constructor(private readonly badges: BadgesService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.badges.forCustomer(user.id);
  }
}

@Controller('trader/badges')
class ShopBadgesController {
  constructor(private readonly badges: BadgesService) {}

  @ShopAccess('member')
  @Get()
  get(@CurrentShop() shop: ShopActor) {
    return this.badges.forShop(shop);
  }
}

@Module({
  controllers: [CustomerBadgesController, ShopBadgesController],
  providers: [BadgesService],
})
export class BadgesModule {}
