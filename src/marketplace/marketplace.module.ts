import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { memoryStorage } from 'multer';
import { z } from 'zod';
import { AuditService } from '../admin/audit.service.js';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { Public } from '../common/auth/decorators.js';
import { clientMeta } from '../common/client-meta.js';
import { uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import { CatalogService } from './catalog.service.js';
import {
  adminOfferDecisionSchema,
  featuredOffersSchema,
  offerSchema,
  offerUpdateSchema,
  type AdminOfferDecision,
  type OfferDto,
  type OfferUpdateDto,
} from './marketplace.schemas.js';
import { CurrentShop, ShopAccess, ShopActivity, type ShopActor } from '../common/auth/shop.js';

/**
 * Shop offers: display only. Customers see them on the home screen and the shop page and
 * contact or visit the shop; there is no booking or buying in the app (invoices only).
 */

/** Single-image upload with strict multer limits (same as shop photos). */
const photoUpload = () =>
  UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    }),
  );

function requireFile(file: Express.Multer.File | undefined) {
  if (!file?.buffer) throw new BadRequestException('Field "photo" with an image file is required');
  return file.buffer;
}

function sendPhoto(res: Response, path: string, isPublic: boolean) {
  res.sendFile(
    path,
    {
      dotfiles: 'deny',
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Disposition': 'inline; filename="photo.jpg"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': isPublic ? 'public, max-age=86400' : 'private, no-store',
      },
    },
    (err) => {
      if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
    },
  );
}

/** Only offers have photos now; the path segment is kept so existing photo URLs stay valid. */
const mediaKind = z.enum(['offers']);

// ───────────── Shop owner ─────────────

/** The caller's offers. Ownership always comes from the token (no shop id in the URL). */
@Controller('trader/offers')
class TraderOffersController {
  constructor(private readonly catalog: CatalogService) {}

  @ShopAccess('catalog.manage')
  @Get()
  list(@CurrentShop() shop: ShopActor) {
    return this.catalog.listOwnOffers(shop.ownerId);
  }

  @ShopAccess('catalog.manage')
  @ShopActivity('offer.create')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post()
  create(@CurrentShop() shop: ShopActor, @Body({ schema: offerSchema }) dto: OfferDto) {
    return this.catalog.createOffer(shop.ownerId, dto);
  }

  @ShopAccess('catalog.manage')
  @ShopActivity('offer.update')
  @Patch(':id')
  update(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string, @Body({ schema: offerUpdateSchema }) dto: OfferUpdateDto) {
    return this.catalog.updateOffer(shop.ownerId, id, dto);
  }

  @ShopAccess('catalog.manage')
  @ShopActivity('offer.delete')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    await this.catalog.deleteOffer(shop.ownerId, id);
  }

  @ShopAccess('catalog.manage')
  @ShopActivity('offer.photo')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/photo')
  @photoUpload()
  photo(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string, @UploadedFile() file: Express.Multer.File | undefined) {
    return this.catalog.setOfferPhoto(shop.ownerId, id, requireFile(file));
  }
}

/** The owner's own offer photos (visible even before approval). */
@Controller('trader/media')
class TraderMediaController {
  constructor(private readonly catalog: CatalogService) {}

  @ShopAccess('member')
  @Get(':kind/:id')
  async photo(
    @CurrentShop() shop: ShopActor,
    @Param('kind', { schema: mediaKind }) _kind: 'offers',
    @Param('id', { schema: uuidSchema }) id: string,
    @Res() res: Response,
  ) {
    sendPhoto(res, await this.catalog.ownPhoto(shop.ownerId, id), false);
  }
}

// ───────────── Customers & public ─────────────

@Controller()
class PublicCatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Public()
  @Get('shops/:shopId/offers')
  offers(@Param('shopId', { schema: uuidSchema }) shopId: string) {
    return this.catalog.shopOffers(shopId);
  }

  @Public()
  @Get('offers/featured')
  featured(@Query({ schema: featuredOffersSchema }) q: z.infer<typeof featuredOffersSchema>) {
    return this.catalog.featured(q.placement);
  }

  @Public()
  @Get('media/:kind/:id')
  async photo(
    @Param('kind', { schema: mediaKind }) _kind: 'offers',
    @Param('id', { schema: uuidSchema }) id: string,
    @Res() res: Response,
  ) {
    sendPhoto(res, await this.catalog.publicPhoto(id), true);
  }
}

// ───────────── Staff ─────────────

/** Offer promotion moderation: staff decide whether and where an offer is promoted. */
@Controller('admin/offers')
class AdminOffersController {
  constructor(private readonly catalog: CatalogService) {}

  @AdminAccess('banners')
  @Get()
  list() {
    return this.catalog.adminList();
  }

  @AdminAccess('banners')
  @Get(':id/photo')
  async photo(@Param('id', { schema: uuidSchema }) id: string, @Res() res: Response) {
    sendPhoto(res, await this.catalog.adminPhoto(id), false);
  }

  @AdminAccess('banners')
  @Post(':id/promotion')
  @HttpCode(200)
  decide(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: adminOfferDecisionSchema }) dto: AdminOfferDecision,
    @Req() req: Request,
  ) {
    return this.catalog.decide(staff, id, dto, clientMeta(req).ip);
  }
}

@Module({
  controllers: [TraderOffersController, TraderMediaController, PublicCatalogController, AdminOffersController],
  providers: [CatalogService, AuditService],
})
export class MarketplaceModule {}
