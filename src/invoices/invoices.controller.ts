import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { uuidSchema } from '../common/validation.js';
import { MAX_UPLOAD_BYTES } from '../files/file-storage.service.js';
import {
  createInvoiceSchema,
  customerLookupSchema,
  listInvoicesSchema,
  type CreateInvoiceDto,
  type CustomerLookupQuery,
  type ListInvoicesQuery,
} from './invoices.schemas.js';
import { InvoicesService } from './invoices.service.js';
import {
  CurrentShop,
  ShopAccess,
  ShopActivity,
  type ShopActor,
  type ShopRequest,
} from '../common/auth/shop.js';

/** Private photo: only the invoice's customer or shop can load it, and it never sits in shared caches. */
function sendCarPhoto(res: Response, path: string) {
  res.sendFile(
    path,
    {
      dotfiles: 'deny',
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Disposition': 'inline; filename="car.jpg"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=86400',
      },
    },
    (err) => {
      if (err && !res.headersSent)
        res.status(404).json({ statusCode: 404, message: 'Not Found' });
    },
  );
}

/** The signed-in customer's invoices. */
@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query({ schema: listInvoicesSchema }) q: ListInvoicesQuery,
  ) {
    return this.invoices.listForCustomer(user.id, q);
  }

  @Get(':id')
  get(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.getForCustomer(user.id, id);
  }

  @Get(':id/car-photo')
  async carPhoto(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: uuidSchema }) id: string,
    @Res() res: Response,
  ) {
    sendCarPhoto(
      res,
      await this.invoices.carPhotoPath({ id, customerId: user.id }),
    );
  }
}

/** Invoices issued by the signed-in trader's shop. */
@Controller('trader/invoices')
export class TraderInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @ShopAccess('invoices.view')
  @Get()
  list(
    @CurrentShop() shop: ShopActor,
    @Query({ schema: listInvoicesSchema }) q: ListInvoicesQuery,
  ) {
    return this.invoices.listForTrader(shop.ownerId, q);
  }

  /** "عميل مسجّل: …" under the phone field of a new invoice. Throttled so it can't be used to sweep numbers. */
  @ShopAccess('invoices.create')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('customer')
  customer(
    @CurrentShop() shop: ShopActor,
    @Query({ schema: customerLookupSchema }) q: CustomerLookupQuery,
  ) {
    return this.invoices.lookupCustomer(shop.ownerId, q.phone);
  }

  // Declared before ':id' so "summary" isn't parsed as an invoice id.
  @ShopAccess('finance.view')
  @Get('summary')
  summary(@CurrentShop() shop: ShopActor) {
    return this.invoices.summaryForTrader(shop.ownerId);
  }

  @ShopAccess('invoices.view')
  @Get(':id')
  get(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.getForTrader(shop.ownerId, id);
  }

  @ShopAccess('invoices.create')
  @ShopActivity('invoice.create')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  async create(
    @CurrentShop() shop: ShopActor,
    @Req() request: ShopRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body({ schema: createInvoiceSchema }) dto: CreateInvoiceDto,
  ) {
    // Optional (older app versions send none); when sent it must be a UUID. A retry with the same key
    // returns the first invoice, so a lost response never bills the customer twice.
    let key: string | undefined;
    if (idempotencyKey !== undefined) {
      const parsed = uuidSchema.safeParse(idempotencyKey);
      if (!parsed.success)
        throw new BadRequestException('Idempotency-Key header must be a UUID');
      key = parsed.data;
    }
    const { invoice, replayed } = await this.invoices.create(
      shop.ownerId,
      dto,
      key,
    );
    if (replayed) request.skipShopActivity = true;
    return invoice;
  }

  /** Guest invoices: the public payment link (created once, then the same link is returned). */
  @ShopAccess('invoices.collect')
  @ShopActivity('invoice.pay_link')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/pay-link')
  @HttpCode(200)
  payLink(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.createPayLink(shop.ownerId, id);
  }

  @ShopAccess('invoices.collect')
  @ShopActivity('invoice.remind')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/remind')
  @HttpCode(200)
  remind(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.remind(shop.ownerId, id);
  }

  @ShopAccess('invoices.collect')
  @ShopActivity('invoice.cash')
  @Post(':id/cash')
  @HttpCode(200)
  markPaidInCash(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.markPaidInCash(shop.ownerId, id);
  }

  @ShopAccess('invoices.cancel')
  @ShopActivity('invoice.cancel')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
  ) {
    return this.invoices.cancel(shop.ownerId, id);
  }

  /** Optional car photo: multipart/form-data with a single field "photo". Once per invoice. */
  @ShopAccess('invoices.create')
  @ShopActivity('invoice.car_photo')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':id/car-photo')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1,
        fields: 0,
        parts: 1,
        headerPairs: 20,
      },
    }),
  )
  addCarPhoto(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    if (!file?.buffer)
      throw new BadRequestException(
        'Field "photo" with an image file is required',
      );
    return this.invoices.setCarPhoto(shop.ownerId, id, file.buffer);
  }

  @ShopAccess('invoices.view')
  @Get(':id/car-photo')
  async carPhoto(
    @CurrentShop() shop: ShopActor,
    @Param('id', { schema: uuidSchema }) id: string,
    @Res() res: Response,
  ) {
    sendCarPhoto(
      res,
      await this.invoices.carPhotoPath({ id, shop: { ownerId: shop.ownerId } }),
    );
  }
}
