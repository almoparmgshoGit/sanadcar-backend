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
  Put,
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
import { safeText, uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import { categoryIdSchema } from '../shops/shops.schemas.js';
import { ContentService } from './content.service.js';

const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
/** An end date that has already passed would hide the banner the moment it is saved. */
const futureEnd = isoDate.refine((d) => d.getTime() > Date.now(), "endsAt must be in the future");

const bannerFields = {
  title: safeText(2, 80),
  subtitle: z.union([z.literal(''), safeText(1, 160)]),
  shopId: uuidSchema.nullable(),
  categoryId: categoryIdSchema.nullable(),
  active: z.boolean(),
  startsAt: isoDate.nullable(),
  endsAt: futureEnd.nullable(),
};
const createBannerSchema = z
  .strictObject(bannerFields)
  .refine((v) => !(v.startsAt && v.endsAt) || v.endsAt > v.startsAt, { message: 'endsAt must be after startsAt', path: ['endsAt'] });
const updateBannerSchema = z
  .strictObject({
    title: bannerFields.title.optional(),
    subtitle: bannerFields.subtitle.optional(),
    shopId: bannerFields.shopId.optional(),
    categoryId: bannerFields.categoryId.optional(),
    active: bannerFields.active.optional(),
    startsAt: bannerFields.startsAt.optional(),
    endsAt: bannerFields.endsAt.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
const reorderSchema = z.strictObject({ ids: z.array(uuidSchema).min(1).max(50) });

const createCampaignSchema = z.strictObject({
  title: safeText(3, 120),
  body: safeText(3, 300),
  audience: z.enum(['all', 'customers', 'traders']).transform((a) => a.toUpperCase() as 'ALL' | 'CUSTOMERS' | 'TRADERS'),
  /** Omitted/null = send now. At most 60 days ahead. */
  scheduledAt: isoDate
    .refine((d) => d.getTime() <= Date.now() + 60 * 24 * 3600_000, 'must be within 60 days')
    .nullable()
    .default(null),
});

@Controller('banners')
class PublicBannersController {
  constructor(private readonly content: ContentService) {}

  @Public()
  @Get()
  list() {
    return this.content.publicBanners();
  }

  @Public()
  @Get(':id/image')
  async image(@Param('id', { schema: uuidSchema }) id: string, @Res() res: Response) {
    const path = await this.content.bannerImagePath(id);
    res.sendFile(
      path,
      {
        dotfiles: 'deny',
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': 'inline; filename="banner.jpg"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=86400',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
      },
    );
  }
}

@Controller('admin')
class AdminContentController {
  constructor(private readonly content: ContentService) {}

  // ── Banners ──

  @AdminAccess('banners')
  @Get('banners')
  banners() {
    return this.content.adminBanners();
  }

  @AdminAccess('banners')
  @Post('banners')
  createBanner(@CurrentStaff() s: AuthStaff, @Body({ schema: createBannerSchema }) dto: z.infer<typeof createBannerSchema>, @Req() req: Request) {
    return this.content.createBanner(s, dto, clientMeta(req).ip);
  }

  @AdminAccess('banners')
  @Put('banners/order')
  @HttpCode(204)
  async reorder(@CurrentStaff() s: AuthStaff, @Body({ schema: reorderSchema }) dto: z.infer<typeof reorderSchema>, @Req() req: Request) {
    await this.content.reorderBanners(s, dto.ids, clientMeta(req).ip);
  }

  @AdminAccess('banners')
  @Patch('banners/:id')
  @HttpCode(204)
  async updateBanner(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: updateBannerSchema }) dto: z.infer<typeof updateBannerSchema>,
    @Req() req: Request,
  ) {
    await this.content.updateBanner(s, id, dto, clientMeta(req).ip);
  }

  /** multipart/form-data, single field "image". Re-encoded to JPEG server-side (EXIF and payloads stripped). */
  @AdminAccess('banners')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('banners/:id/image')
  @UseInterceptors(
    FileInterceptor('image', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    }),
  )
  setImage(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    if (!file?.buffer) throw new BadRequestException('Field "image" with an image file is required');
    return this.content.setBannerImage(s, id, file.buffer, clientMeta(req).ip);
  }

  @AdminAccess('banners')
  @Delete('banners/:id')
  @HttpCode(204)
  async deleteBanner(@CurrentStaff() s: AuthStaff, @Param('id', { schema: uuidSchema }) id: string, @Req() req: Request) {
    await this.content.deleteBanner(s, id, clientMeta(req).ip);
  }

  // ── Campaigns (announcements to many users) ──

  @AdminAccess('notifications')
  @Get('campaigns')
  campaigns() {
    return this.content.adminCampaigns();
  }

  @AdminAccess('notifications')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('campaigns')
  createCampaign(@CurrentStaff() s: AuthStaff, @Body({ schema: createCampaignSchema }) dto: z.infer<typeof createCampaignSchema>, @Req() req: Request) {
    return this.content.createCampaign(s, dto, clientMeta(req).ip);
  }

  @AdminAccess('notifications')
  @Post('campaigns/:id/cancel')
  @HttpCode(204)
  async cancelCampaign(@CurrentStaff() s: AuthStaff, @Param('id', { schema: uuidSchema }) id: string, @Req() req: Request) {
    await this.content.cancelCampaign(s, id, clientMeta(req).ip);
  }
}

@Module({
  controllers: [PublicBannersController, AdminContentController],
  providers: [ContentService, AuditService],
})
export class ContentModule {}
