import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import {
  shopVatSchema,
  shopVisibilitySchema,
  upsertShopSchema,
  type ShopVatDto,
  type ShopVisibilityDto,
  type UpsertShopDto,
} from './shops.schemas.js';
import { ShopsService } from './shops.service.js';
import { CurrentShop, ShopAccess, ShopActivity, type ShopActor } from '../common/auth/shop.js';

/** The caller's own shop. There is no shop id in these routes: ownership comes from the token. */
// Shop management is for business (trader) accounts only.
@Controller('trader/shop')
export class TraderShopController {
  constructor(private readonly shops: ShopsService) {}

  @ShopAccess('member')
  @Get()
  get(@CurrentShop() shop: ShopActor) {
    return this.shops.getOwn(shop.ownerId);
  }

  @ShopAccess('owner')
  @ShopActivity('shop.update')
  @Put()
  upsert(@CurrentShop() shop: ShopActor, @Body({ schema: upsertShopSchema }) dto: UpsertShopDto) {
    return this.shops.upsertOwn(shop.ownerId, dto);
  }

  /** "المحل ظاهر للعملاء" switch: pause the shop in discovery during holidays. */
  @ShopAccess('owner')
  @ShopActivity('shop.visibility')
  @Patch('visibility')
  setVisibility(@CurrentShop() shop: ShopActor, @Body({ schema: shopVisibilitySchema }) dto: ShopVisibilityDto) {
    return this.shops.setOwnVisibility(shop.ownerId, dto.visible);
  }

  @ShopAccess('owner')
  @ShopActivity('shop.vat')
  @Patch('vat-number')
  setVatNumber(@CurrentShop() shop: ShopActor, @Body({ schema: shopVatSchema }) dto: ShopVatDto) {
    return this.shops.setOwnVatNumber(shop.ownerId, dto.vatNumber);
  }

  @ShopAccess('owner')
  @ShopActivity('shop.submit')
  @Post('submit')
  @HttpCode(200)
  submit(@CurrentShop() shop: ShopActor) {
    return this.shops.submitOwn(shop.ownerId);
  }

  /** multipart/form-data with a single field "photo". Strict multer limits stop oversized/multi-part abuse. */
  @ShopAccess('owner')
  @ShopActivity('shop.photo_add')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('photos')
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    }),
  )
  addPhoto(@CurrentShop() shop: ShopActor, @UploadedFile() file: Express.Multer.File | undefined) {
    if (!file?.buffer) throw new BadRequestException('Field "photo" with an image file is required');
    return this.shops.addPhoto(shop.ownerId, file.buffer);
  }

  @ShopAccess('owner')
  @ShopActivity('shop.photo_delete')
  @Delete('photos/:photoId')
  @HttpCode(204)
  async deletePhoto(@CurrentShop() shop: ShopActor, @Param('photoId', { schema: uuidSchema }) photoId: string) {
    await this.shops.deletePhoto(shop.ownerId, photoId);
  }
}
