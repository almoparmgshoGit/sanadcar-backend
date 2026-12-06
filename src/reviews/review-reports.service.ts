import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ReportReason } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { AuditService } from '../admin/audit.service.js';

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
function monthStart() {
  const local = new Date(Date.now() + RIYADH_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - RIYADH_OFFSET_MS);
}

/** Reporting reviews (app) and moderating them (dashboard). */
@Injectable()
export class ReviewReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Any signed-in user can report a visible review once; authors can't report their own. */
  async report(userId: string, shopId: string, reviewId: string, reason: ReportReason, note: string) {
    const review = await this.prisma.review.findFirst({
      where: { id: reviewId, shopId, hidden: false, shop: { status: 'APPROVED' } },
      select: { userId: true },
    });
    if (!review) throw new NotFoundException('Review not found');
    if (review.userId === userId) throw new ForbiddenException('You cannot report your own review');
    try {
      await this.prisma.reviewReport.create({ data: { reviewId, reporterId: userId, reason, note }, select: { id: true } });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already reported this review');
      throw error;
    }
  }

  async listForAdmin() {
    const m0 = monthStart();
    const [reports, avg, monthReviews, hiddenThisMonth] = await Promise.all([
      this.prisma.reviewReport.findMany({
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: {
          id: true,
          reason: true,
          note: true,
          status: true,
          createdAt: true,
          handledAt: true,
          reporter: { select: { name: true, shop: { select: { id: true } } } },
          handledBy: { select: { name: true } },
          review: {
            select: {
              id: true,
              rating: true,
              text: true,
              createdAt: true,
              shopId: true,
              shop: { select: { name: true } },
              user: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.review.aggregate({ where: { hidden: false }, _avg: { rating: true } }),
      this.prisma.review.count({ where: { createdAt: { gte: m0 } } }),
      // Distinct reviews (a review reported by several users counts once).
      this.prisma.reviewReport.groupBy({ by: ['reviewId'], where: { status: 'HIDDEN', handledAt: { gte: m0 } } }),
    ]);
    return {
      kpis: {
        avgRating: avg._avg.rating ? Math.round(avg._avg.rating * 10) / 10 : null,
        monthReviews,
        hiddenThisMonth: hiddenThisMonth.length,
        open: reports.filter((r) => r.status === 'OPEN').length,
      },
      reports: reports.map((r) => ({
        id: r.id,
        reviewId: r.review.id,
        shopId: r.review.shopId,
        shop: r.review.shop.name,
        customer: r.review.user.name,
        rating: r.review.rating,
        comment: r.review.text,
        reviewedAt: r.review.createdAt.toISOString(),
        reason: r.reason.toLowerCase().replace('_', '-'),
        note: r.note,
        reporter: r.reporter.name,
        /** True when the report came from the reviewed shop's owner. */
        reporterIsShop: r.reporter.shop?.id === r.review.shopId,
        reportedAt: r.createdAt.toISOString(),
        status: r.status.toLowerCase(),
        handledBy: r.handledBy?.name ?? null,
        handledAt: r.handledAt?.toISOString() ?? null,
      })),
    };
  }

  /**
   * Resolves every open report on the review. Hiding removes it from the shop's rating
   * in the same transaction; the conditional update makes a double "hide" harmless.
   */
  async resolve(staff: AuthStaff, reportId: string, decision: 'hide' | 'keep', ip?: string) {
    const report = await this.prisma.reviewReport.findUnique({
      where: { id: reportId },
      select: { reviewId: true, review: { select: { shopId: true, rating: true, shop: { select: { name: true } } } } },
    });
    if (!report) throw new NotFoundException('Report not found');
    const { reviewId, review } = report;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      if (decision === 'hide') {
        const hidden = await tx.review.updateMany({ where: { id: reviewId, hidden: false }, data: { hidden: true } });
        if (hidden.count === 1) {
          await tx.shop.update({
            where: { id: review.shopId },
            data: { ratingSum: { decrement: review.rating }, reviewsCount: { decrement: 1 } },
          });
        }
      }
      const updated = await tx.reviewReport.updateMany({
        where: { reviewId, status: 'OPEN' },
        data: { status: decision === 'hide' ? 'HIDDEN' : 'KEPT', handledById: staff.id, handledAt: now },
      });
      if (updated.count === 0) throw new ConflictException('This report was already handled');
      await this.audit.log(
        {
          staffId: staff.id,
          action: decision === 'hide' ? 'review.hide' : 'review.keep',
          summary: decision === 'hide' ? `أخفى تقييماً مبلَّغاً عنه في «${review.shop.name}»` : `أبقى تقييماً مبلَّغاً عنه في «${review.shop.name}»`,
          targetType: 'review',
          targetId: reviewId,
          ip,
        },
        tx,
      );
    });
  }
}
