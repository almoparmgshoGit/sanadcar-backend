import { Global, Module } from '@nestjs/common';
import { NotificationsController, ShopNotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { PushService } from './push.service.js';
import { ExpoPushClient } from './expo-push.client.js';

@Global()
@Module({
  controllers: [NotificationsController, ShopNotificationsController],
  providers: [NotificationsService, PushService, ExpoPushClient],
  exports: [NotificationsService],
})
export class NotificationsModule {}
