import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { CurrentShop, ShopAccess, type ShopActor } from '../common/auth/shop.js';
import { paginationSchema, uuidSchema } from '../common/validation.js';
import { NotificationsService } from './notifications.service.js';
import { PushService } from './push.service.js';
import { EXPO_TOKEN } from './expo-push.client.js';

const listSchema = z.strictObject(paginationSchema);

const deviceSchema = z.strictObject({
  token: z.string().max(200).regex(EXPO_TOKEN),
  platform: z.enum(['ios', 'android']),
});

/** Personal notifications (customer mode, app token). Shop notifications never appear here. */
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly push: PushService,
  ) {}

  /**
   * This phone receives push notifications for the signed-in account (customer and shop ones),
   * as long as the current session lasts. Called on every app start (refreshes the token).
   */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('devices')
  @HttpCode(204)
  async registerDevice(@CurrentUser() user: AuthUser, @Body({ schema: deviceSchema }) body: z.infer<typeof deviceSchema>) {
    await this.push.register(user.id, user.sessionId, body.token, body.platform);
  }

  /** Stop pushes to this phone (only the caller's own session; no id → no IDOR). */
  @Delete('devices/current')
  @HttpCode(204)
  async unregisterDevice(@CurrentUser() user: AuthUser) {
    await this.push.unregister(user.sessionId);
  }

  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    return this.notifications.list(user.id, null, q.page, q.limit);
  }

  @Get('unread-count')
  unreadCount(@CurrentUser() user: AuthUser) {
    return this.notifications.unreadCount(user.id, null);
  }

  @Post('read-all')
  @HttpCode(204)
  async markAllRead(@CurrentUser() user: AuthUser) {
    await this.notifications.markAllRead(user.id, null);
  }

  @Post(':id/read')
  @HttpCode(204)
  async markRead(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    await this.notifications.markRead(user.id, null, id);
  }
}

/**
 * The shop's notifications for the caller (shop mode, shop token): only rows addressed to this
 * account for this shop. An owner who hasn't registered a shop has none.
 */
@Controller('trader/notifications')
export class ShopNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @ShopAccess('member')
  @Get()
  list(@CurrentShop() shop: ShopActor, @Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    if (!shop.shopId) return { items: [], page: q.page, limit: q.limit, total: 0 };
    return this.notifications.list(shop.userId, shop.shopId, q.page, q.limit);
  }

  @ShopAccess('member')
  @Get('unread-count')
  unreadCount(@CurrentShop() shop: ShopActor) {
    if (!shop.shopId) return { count: 0 };
    return this.notifications.unreadCount(shop.userId, shop.shopId);
  }

  @ShopAccess('member')
  @Post('read-all')
  @HttpCode(204)
  async markAllRead(@CurrentShop() shop: ShopActor) {
    if (shop.shopId) await this.notifications.markAllRead(shop.userId, shop.shopId);
  }

  @ShopAccess('member')
  @Post(':id/read')
  @HttpCode(204)
  async markRead(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    if (shop.shopId) await this.notifications.markRead(shop.userId, shop.shopId, id);
  }
}
