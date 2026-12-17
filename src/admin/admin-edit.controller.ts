import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { memoryStorage } from 'multer';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { clientMeta } from '../common/client-meta.js';
import { uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import {
  AdminEditService,
  adminShopCreateSchema,
  adminShopStatusSchema,
  adminShopUpdateSchema,
  adminUserUpdateSchema,
  type AdminShopCreate,
  type AdminShopStatus,
  type AdminShopUpdate,
  type AdminUserUpdate,
} from './admin-edit.service.js';

/**
 * Staff editing of shops, shop owners and customers. Shop and owner routes need the "shops"
 * section, customer routes the "customers" section. Every mutation is audited by the service.
 */
@Controller('admin')
export class AdminEditController {
  constructor(private readonly edit: AdminEditService) {}

  // ── Shops ──

  /** Category choices for the shop editor (id + name only; full category management needs 'categories'). */
  @AdminAccess('shops')
  @Get('shop-options')
  shopOptions() {
    return this.edit.shopOptions();
  }

  /** Adds an active shop (and, for a new number, its owner account; the one-time password comes back once). */
  @AdminAccess('shops')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('shops')
  @Header('Cache-Control', 'no-store')
  createShop(@CurrentStaff() staff: AuthStaff, @Body({ schema: adminShopCreateSchema }) dto: AdminShopCreate, @Req() req: Request) {
    return this.edit.createShop(staff, dto, clientMeta(req).ip);
  }

  @AdminAccess('shops')
  @Patch('shops/:id')
  @HttpCode(204)
  async updateShop(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: adminShopUpdateSchema }) dto: AdminShopUpdate,
    @Req() req: Request,
  ) {
    await this.edit.updateShop(staff, id, dto, clientMeta(req).ip);
  }

  @AdminAccess('shops')
  @Post('shops/:id/status')
  @HttpCode(204)
  async setStatus(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: adminShopStatusSchema }) dto: AdminShopStatus,
    @Req() req: Request,
  ) {
    await this.edit.setShopStatus(staff, id, dto, clientMeta(req).ip);
  }

  /** multipart/form-data with a single field "photo" (same limits as the trader upload). */
  @AdminAccess('shops')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('shops/:id/photos')
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    }),
  )
  addPhoto(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    if (!file?.buffer) throw new BadRequestException('Field "photo" with an image file is required');
    return this.edit.addShopPhoto(staff, id, file.buffer, clientMeta(req).ip);
  }

  @AdminAccess('shops')
  @Delete('shops/:id/photos/:photoId')
  @HttpCode(204)
  async deletePhoto(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Param('photoId', { schema: uuidSchema }) photoId: string,
    @Req() req: Request,
  ) {
    await this.edit.deleteShopPhoto(staff, id, photoId, clientMeta(req).ip);
  }

  // ── Shop owner account ──

  @AdminAccess('shops')
  @Patch('shops/:id/owner')
  @HttpCode(204)
  async updateOwner(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: adminUserUpdateSchema }) dto: AdminUserUpdate,
    @Req() req: Request,
  ) {
    await this.edit.updateUser(staff, await this.edit.shopOwnerId(id), 'TRADER', dto, clientMeta(req).ip);
  }

  @AdminAccess('shops')
  @Post('shops/:id/owner/sign-out')
  @HttpCode(204)
  async signOutOwner(@CurrentStaff() staff: AuthStaff, @Param('id', { schema: uuidSchema }) id: string, @Req() req: Request) {
    await this.edit.signOutEverywhere(staff, await this.edit.shopOwnerId(id), 'TRADER', clientMeta(req).ip);
  }

  // ── Customers ──

  @AdminAccess('customers')
  @Patch('customers/:id')
  @HttpCode(204)
  async updateCustomer(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: adminUserUpdateSchema }) dto: AdminUserUpdate,
    @Req() req: Request,
  ) {
    await this.edit.updateUser(staff, id, 'CUSTOMER', dto, clientMeta(req).ip);
  }

  @AdminAccess('customers')
  @Post('customers/:id/sign-out')
  @HttpCode(204)
  async signOutCustomer(@CurrentStaff() staff: AuthStaff, @Param('id', { schema: uuidSchema }) id: string, @Req() req: Request) {
    await this.edit.signOutEverywhere(staff, id, 'CUSTOMER', clientMeta(req).ip);
  }
}
