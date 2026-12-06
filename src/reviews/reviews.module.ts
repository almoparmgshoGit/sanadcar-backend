import { Module } from '@nestjs/common';
import { AuditService } from '../admin/audit.service.js';
import { ReviewReportsService } from './review-reports.service.js';
import { ReviewsController, TraderReviewsController } from './reviews.controller.js';
import { ReviewsService } from './reviews.service.js';

@Module({
  controllers: [ReviewsController, TraderReviewsController],
  providers: [ReviewsService, ReviewReportsService, AuditService],
  exports: [ReviewReportsService],
})
export class ReviewsModule {}
