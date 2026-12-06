import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { OptionalUser, Public } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { uuidSchema } from '../common/validation.js';
import { listShopsSchema, type ListShopsQuery } from './shops.schemas.js';
import { ShopsService } from './shops.service.js';

@Controller('shops')
export class ShopsController {
  constructor(private readonly shops: ShopsService) {}

  @Public()
  @Get()
  list(@Query({ schema: listShopsSchema }) q: ListShopsQuery) {
    return this.shops.list(q);
  }

  @Public()
  @Get(':id')
  get(@Param('id', { schema: uuidSchema }) id: string) {
    return this.shops.getPublic(id);
  }

  @Public()
  @Get(':id/photos/:photoId')
  async photo(
    @Param('id', { schema: uuidSchema }) id: string,
    @Param('photoId', { schema: uuidSchema }) photoId: string,
    @OptionalUser() viewer: AuthUser | undefined,
    @Res() res: Response,
  ) {
    const file = await this.shops.getPhotoFile(id, photoId, viewer);
    res.sendFile(
      file.path,
      {
        dotfiles: 'deny',
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': 'inline; filename="photo.jpg"',
          'X-Content-Type-Options': 'nosniff',
          // Non-public photos must never sit in shared caches.
          'Cache-Control': file.isPublic ? 'public, max-age=86400' : 'private, no-store',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
      },
    );
  }
}
