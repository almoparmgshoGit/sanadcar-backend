import { Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { clientMeta } from '../common/client-meta.js';
import { INVOICE_NUMBER_PATTERN } from '../common/random-codes.js';
import { safeMultilineText, uuidSchema } from '../common/validation.js';
import { reviewDecisionSchema, type ReviewDecisionDto } from '../shops/shops.schemas.js';
import { AdminDataService } from './admin-data.service.js';
import { AuditService } from './audit.service.js';

const invoiceNumberSchema = z.string().max(20).regex(INVOICE_NUMBER_PATTERN);
const suspendSchema = z.strictObject({ suspended: z.boolean(), note: safeMultilineText(500).optional() });
const notifySchema = z.strictObject({ message: safeMultilineText(300).pipe(z.string().min(3)) });
const noticeSchema = z.strictObject({ kind: z.enum(['reminder', 'receipt']) });

/**
 * Staff dashboard API. Accepts ONLY staff tokens; each route requires the matching section permission.
 * Responses are tailored read models (no password hashes, tokens or internal fields).
 */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly data: AdminDataService,
    private readonly audit: AuditService,
  ) {}

  @AdminAccess('overview')
  @Get('overview')
  overview() {
    return this.data.overview();
  }

  @AdminAccess('overview')
  @Get('activity')
  activity() {
    return this.audit.recent(20);
  }

  // ── Shops ──

  @AdminAccess('shops')
  @Get('shops')
  shops() {
    return this.data.listShops();
  }

  @AdminAccess('shops')
  @Get('shops/:id')
  shop(@Param('id', { schema: uuidSchema }) id: string) {
    return this.data.shopDetails(id);
  }

  @AdminAccess('shops')
  @Get('shops/:id/photos/:photoId')
  async shopPhoto(
    @Param('id', { schema: uuidSchema }) id: string,
    @Param('photoId', { schema: uuidSchema }) photoId: string,
    @Res() res: Response,
  ) {
    const path = await this.data.shopPhotoPath(id, photoId);
    res.sendFile(
      path,
      { dotfiles: 'deny', headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
      },
    );
  }

  @AdminAccess('shops')
  @Post('shops/:id/review')
  @HttpCode(204)
  async review(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: reviewDecisionSchema }) dto: ReviewDecisionDto,
    @Req() req: Request,
  ) {
    const decision = dto.decision === 'approve' ? { decision: 'approve' as const } : { decision: dto.decision, note: dto.note };
    await this.data.reviewShop(staff, id, decision, clientMeta(req).ip);
  }

  @AdminAccess('shops')
  @Post('shops/:id/suspension')
  @HttpCode(204)
  async suspendShop(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: suspendSchema }) dto: z.infer<typeof suspendSchema>,
    @Req() req: Request,
  ) {
    await this.data.setShopSuspended(staff, id, dto.suspended, dto.note, clientMeta(req).ip);
  }

  // ── Customers ──

  @AdminAccess('customers')
  @Get('customers')
  customers() {
    return this.data.listCustomers();
  }

  @AdminAccess('customers')
  @Post('customers/:id/suspension')
  @HttpCode(204)
  async suspendCustomer(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: suspendSchema }) dto: z.infer<typeof suspendSchema>,
    @Req() req: Request,
  ) {
    await this.data.setCustomerSuspended(staff, id, dto.suspended, clientMeta(req).ip);
  }

  @AdminAccess('customers')
  @Post('customers/:id/notify')
  @HttpCode(204)
  async notifyCustomer(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: notifySchema }) dto: z.infer<typeof notifySchema>,
    @Req() req: Request,
  ) {
    await this.data.notifyCustomer(staff, id, dto.message, clientMeta(req).ip);
  }

  // ── Invoices ──

  @AdminAccess('invoices')
  @Get('invoices')
  invoices() {
    return this.data.listInvoices();
  }

  @AdminAccess('invoices')
  @Post('invoices/:number/notice')
  @HttpCode(204)
  async invoiceNotice(
    @CurrentStaff() staff: AuthStaff,
    @Param('number', { schema: invoiceNumberSchema }) number: string,
    @Body({ schema: noticeSchema }) dto: z.infer<typeof noticeSchema>,
    @Req() req: Request,
  ) {
    await this.data.sendInvoiceNotice(staff, number, dto.kind, clientMeta(req).ip);
  }
}
