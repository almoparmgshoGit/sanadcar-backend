import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser, Public, Roles } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { paginationSchema, safeMultilineText, uuidSchema } from '../common/validation.js';
import type { ReportReason } from '../generated/prisma/client.js';
import { ReviewReportsService } from './review-reports.service.js';
import { ReviewsService } from './reviews.service.js';
import { CurrentShop, ShopAccess, ShopActivity, type ShopActor } from '../common/auth/shop.js';

const listSchema = z.strictObject(paginationSchema);

export const createReviewSchema = z.strictObject({
  /** Optional: defaults to the caller's latest paid, not-yet-reviewed invoice from this shop. */
  invoiceId: z.uuid().optional(),
  rating: z.number().int().min(1).max(5),
  text: safeMultilineText(500).default(''),
});
export type CreateReviewDto = z.infer<typeof createReviewSchema>;

const reportSchema = z.strictObject({
  reason: z.enum(['abuse', 'fake', 'competitor', 'off-topic']).transform((r) => r.toUpperCase().replace('-', '_') as ReportReason),
  note: safeMultilineText(300).default(''),
});

const ownerListSchema = z.strictObject({
  ...paginationSchema,
  filter: z.enum(['all', 'unreplied', 'five']).default('all'),
});
const replySchema = z.strictObject({ text: safeMultilineText(500).pipe(z.string().trim().min(2)) });

/** The signed-in owner's shop reviews and replies. The shop comes from the token, never the URL. */
@Controller('trader/reviews')
export class TraderReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @ShopAccess('reviews.view')
  @Get()
  list(@CurrentShop() shop: ShopActor, @Query({ schema: ownerListSchema }) q: z.infer<typeof ownerListSchema>) {
    return this.reviews.listForOwner(shop.ownerId, q.filter, q.page, q.limit);
  }

  @ShopAccess('reviews.reply')
  @ShopActivity('review.reply')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Put(':reviewId/reply')
  reply(
    @CurrentShop() shop: ShopActor,
    @Param('reviewId', { schema: uuidSchema }) reviewId: string,
    @Body({ schema: replySchema }) dto: z.infer<typeof replySchema>,
  ) {
    return this.reviews.reply(shop.ownerId, reviewId, dto.text);
  }
}

@Controller('shops/:shopId/reviews')
export class ReviewsController {
  constructor(
    private readonly reviews: ReviewsService,
    private readonly reports: ReviewReportsService,
  ) {}

  @Roles('CUSTOMER', 'TRADER')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':reviewId/report')
  @HttpCode(204)
  async report(
    @CurrentUser() user: AuthUser,
    @Param('shopId', { schema: uuidSchema }) shopId: string,
    @Param('reviewId', { schema: uuidSchema }) reviewId: string,
    @Body({ schema: reportSchema }) dto: z.infer<typeof reportSchema>,
  ) {
    await this.reports.report(user.id, shopId, reviewId, dto.reason, dto.note);
  }

  @Public()
  @Get()
  list(@Param('shopId', { schema: uuidSchema }) shopId: string, @Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    return this.reviews.list(shopId, q.page, q.limit);
  }

  @Roles('CUSTOMER', 'TRADER')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Param('shopId', { schema: uuidSchema }) shopId: string,
    @Body({ schema: createReviewSchema }) dto: CreateReviewDto,
  ) {
    return this.reviews.create(user.id, shopId, dto);
  }
}
