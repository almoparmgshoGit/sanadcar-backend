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
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { z } from 'zod';
import { CurrentUser } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import { ShopsService } from '../shops/shops.service.js';
import { AccountService } from './account.service.js';
import { ProfileService } from './profile.service.js';
import {
  createVehicleSchema,
  updateProfileSchema,
  updateVehicleSchema,
  type CreateVehicleDto,
  type UpdateProfileDto,
  type UpdateVehicleDto,
} from './profile.schemas.js';

const deleteAccountSchema = z.strictObject({ password: z.string().min(1).max(128) });

/** Everything here is the caller's own data: no user id is ever taken from the request. */
@Controller('me')
export class UsersController {
  constructor(
    private readonly profile: ProfileService,
    private readonly account: AccountService,
    private readonly shops: ShopsService,
  ) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.profile.get(user.id);
  }

  @Patch()
  update(@CurrentUser() user: AuthUser, @Body({ schema: updateProfileSchema }) dto: UpdateProfileDto) {
    return this.profile.update(user.id, dto);
  }

  @Get('summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.profile.summary(user.id);
  }

  /** Deletes the account. Re-authenticated with the password; strictly rate-limited. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Delete()
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Body({ schema: deleteAccountSchema }) dto: z.infer<typeof deleteAccountSchema>) {
    await this.account.deleteAccount(user.id, dto.password);
  }

  // ── Profile photo ──

  /** multipart/form-data with a single field "photo". Strict multer limits stop oversized/multi-part abuse. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('avatar')
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    }),
  )
  setAvatar(@CurrentUser() user: AuthUser, @UploadedFile() file: Express.Multer.File | undefined) {
    if (!file?.buffer) throw new BadRequestException('Field "photo" with an image file is required');
    return this.profile.setAvatar(user.id, file.buffer);
  }

  @Delete('avatar')
  @HttpCode(204)
  async removeAvatar(@CurrentUser() user: AuthUser) {
    await this.profile.removeAvatar(user.id);
  }

  /** The caller's own photo only. Private: never stored in shared caches. */
  @Get('avatar')
  async avatar(@CurrentUser() user: AuthUser, @Res() res: Response) {
    const path = await this.profile.avatarPath(user.id);
    res.sendFile(
      path,
      {
        dotfiles: 'deny',
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': 'inline; filename="avatar.jpg"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=86400',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
      },
    );
  }

  // ── Vehicles (سياراتي) ──

  @Get('vehicles')
  vehicles(@CurrentUser() user: AuthUser) {
    return this.profile.listVehicles(user.id);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('vehicles')
  addVehicle(@CurrentUser() user: AuthUser, @Body({ schema: createVehicleSchema }) dto: CreateVehicleDto) {
    return this.profile.createVehicle(user.id, dto);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Patch('vehicles/:vehicleId')
  updateVehicle(
    @CurrentUser() user: AuthUser,
    @Param('vehicleId', { schema: uuidSchema }) vehicleId: string,
    @Body({ schema: updateVehicleSchema }) dto: UpdateVehicleDto,
  ) {
    return this.profile.updateVehicle(user.id, vehicleId, dto);
  }

  @Delete('vehicles/:vehicleId')
  @HttpCode(204)
  async deleteVehicle(@CurrentUser() user: AuthUser, @Param('vehicleId', { schema: uuidSchema }) vehicleId: string) {
    await this.profile.deleteVehicle(user.id, vehicleId);
  }

  // ── Favorites ──

  @Get('favorites')
  favorites(@CurrentUser() user: AuthUser) {
    return this.shops.listFavorites(user.id);
  }

  /** Ids only — lets the app mark hearts without loading full shops. */
  @Get('favorites/ids')
  favoriteIds(@CurrentUser() user: AuthUser) {
    return this.account.favoriteIds(user.id);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Put('favorites/:shopId')
  @HttpCode(204)
  async addFavorite(@CurrentUser() user: AuthUser, @Param('shopId', { schema: uuidSchema }) shopId: string) {
    await this.account.addFavorite(user.id, shopId);
  }

  @Delete('favorites/:shopId')
  @HttpCode(204)
  async removeFavorite(@CurrentUser() user: AuthUser, @Param('shopId', { schema: uuidSchema }) shopId: string) {
    await this.account.removeFavorite(user.id, shopId);
  }
}
