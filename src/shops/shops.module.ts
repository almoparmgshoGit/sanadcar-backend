import { Module } from '@nestjs/common';
import { ShopsController } from './shops.controller.js';
import { ShopsService } from './shops.service.js';
import { TraderShopController } from './trader-shop.controller.js';

@Module({
  controllers: [ShopsController, TraderShopController],
  providers: [ShopsService],
  exports: [ShopsService],
})
export class ShopsModule {}
