import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { paginate } from '../common/validation.js';
import type { CreateReviewDto } from './reviews.controller.js';

/** "سلمى أحمد" → "سلمى أ." — reviewers' full names and phones are never exposed. */
function displayName(name: string) {
  const [first, second] = name.trim().split(/\s+/, 2);
  return second ? `${first} ${second[0]}.` : first;
}

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(shopId: string, page: number, limit: number) {
    // Reviews hidden by moderation are never listed (and are already out of the rating aggregate).
    const where = { shopId, hidden: false, shop: { status: 'APPROVED' as const } };
    const [rows, total, groups] = await this.prisma.$transaction([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(page, limit),
        select: {
          id: true,
          rating: true,
          text: true,
          reply: true,
          repliedAt: true,
          createdAt: true,
          user: { select: { name: true } },
        },
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.groupBy({ by: ['rating'], where, orderBy: { rating: 'desc' }, _count: { _all: true } }),
    ]);
    const counts = new Map(groups.map((g) => [g.rating, (g._count as { _all: number })._all]));
    return {
      items: rows.map(({ user, ...r }) => ({ ...r, author: displayName(user.name) })),
      /** Number of reviews per star (5 → 1), for the rating breakdown bars. */
      distribution: [5, 4, 3, 2, 1].map((stars) => ({ stars, count: counts.get(stars) ?? 0 })),
      page,
      limit,
      total,
    };
  }

  /**
   * Only verified customers can review: the review must reference a PAID invoice of the caller
   * from this shop, and each invoice can be reviewed once (unique constraint) → no fake reviews,
   * no rating manipulation, no review spam.
   */
  async create(userId: string, shopId: string, dto: CreateReviewDto) {
    const invoice = await this.prisma.invoice.findFirst({
      where: {
        customerId: userId,
        shopId,
        status: { in: ['PAID', 'PAID_CASH'] },
        shop: { status: 'APPROVED' },
        ...(dto.invoiceId ? { id: dto.invoiceId } : { review: null }),
      },
      orderBy: { paidAt: 'desc' },
      select: { id: true },
    });
    if (!invoice) {
      if (dto.invoiceId) throw new NotFoundException('Paid invoice not found for this shop');
      throw new BadRequestException('You can only review a shop after paying one of its invoices');
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const review = await tx.review.create({
          data: { shopId, userId, invoiceId: invoice.id, rating: dto.rating, text: dto.text },
          select: { id: true, rating: true, text: true, createdAt: true },
        });
        // Atomic increments keep the aggregate consistent under concurrency.
        const shop = await tx.shop.update({
          where: { id: shopId },
          data: { ratingSum: { increment: dto.rating }, reviewsCount: { increment: 1 } },
          select: { ownerId: true },
        });
        const reviewer = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
        const who = displayName(reviewer.name);
        await this.notifications.notifyShop(
          shop.ownerId,
          'reviews.view',
          {
            kind: 'NEW_REVIEW',
            title: `تقييم جديد ${'★'.repeat(dto.rating)}`,
            body: dto.text ? `${who}: ${dto.text}` : `${who} قيّم خدمتك`,
            target: { reviewId: review.id },
          },
          tx,
          { preference: 'notifyReviews' },
        );
        return review;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This invoice has already been reviewed');
      throw error;
    }
  }

  // ───────────── Shop owner ─────────────

  /**
   * The owner's own reviews (moderated-out ones excluded), with the header numbers:
   * average, count, share of 4–5 stars ("ينصحون بمحلك") and how many still wait for a reply.
   */
  async listForOwner(ownerId: string, filter: OwnerReviewFilter, page: number, limit: number) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId }, select: { id: true } });
    if (!shop) throw new NotFoundException('Shop not found');
    const base = { shopId: shop.id, hidden: false };
    const where = filter === 'unreplied' ? { ...base, reply: null } : filter === 'five' ? { ...base, rating: 5 } : base;
    const [rows, total, stats, positive, unreplied] = await this.prisma.$transaction([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(page, limit),
        select: {
          id: true,
          rating: true,
          text: true,
          reply: true,
          repliedAt: true,
          createdAt: true,
          user: { select: { name: true } },
          invoice: { select: { car: true } },
        },
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.aggregate({ where: base, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.review.count({ where: { ...base, rating: { gte: 4 } } }),
      this.prisma.review.count({ where: { ...base, reply: null } }),
    ]);
    const count = stats._count._all;
    return {
      summary: {
        rating: Math.round((stats._avg.rating ?? 0) * 10) / 10,
        count,
        recommendPercent: count ? Math.round((positive / count) * 100) : 0,
        unreplied,
      },
      items: rows.map(({ user, invoice, ...r }) => ({ ...r, author: displayName(user.name), car: invoice.car })),
      page,
      limit,
      total,
    };
  }

  /**
   * Public answer to a review of the owner's shop (set or edit). The customer is notified the first
   * time only, so editing a reply can't be used to spam them.
   */
  async reply(ownerId: string, reviewId: string, text: string) {
    return this.prisma.$transaction(async (tx) => {
      const review = await tx.review.findFirst({
        where: { id: reviewId, hidden: false, shop: { ownerId } },
        select: { id: true, userId: true, repliedAt: true, shop: { select: { id: true, name: true } } },
      });
      if (!review) throw new NotFoundException('Review not found');
      const updated = await tx.review.update({
        where: { id: review.id },
        data: { reply: text, repliedAt: new Date() },
        select: { id: true, reply: true, repliedAt: true },
      });
      if (!review.repliedAt) {
        await this.notifications.create(
          review.userId,
          { kind: 'REVIEW_REPLY', title: `ردّ ${review.shop.name} على تقييمك`, body: text, target: { shopId: review.shop.id } },
          tx,
        );
      }
      return updated;
    });
  }
}

export type OwnerReviewFilter = 'all' | 'unreplied' | 'five';
