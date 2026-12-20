import { Body, Controller, Get, Module, Param, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../admin/audit.service.js';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { clientMeta } from '../common/client-meta.js';
import { safeMultilineText, safeText, uuidSchema } from '../common/validation.js';
import { AdminFinanceService } from './admin-finance.service.js';
import { PaymentsModule } from '../payments/payments.module.js';

/** Halalas, a positive integer (max 1,000,000 SAR — far above any invoice; the service caps to the invoice). */
const refundSchema = z
  .strictObject({
    amount: z.number().int().positive().max(100_000_000),
    reason: safeText(3, 300),
    /** What the shop bears: its full share, nothing (the platform pays), or `shopAmount` halalas. */
    deduction: z.enum(['full', 'none', 'custom']),
    shopAmount: z.number().int().min(0).max(100_000_000).optional(),
    /** wallet (default) = the customer's wallet; card = back to the card through Telr (guests too). */
    destination: z.enum(['wallet', 'card']).default('wallet'),
  })
  .refine((v) => (v.deduction === 'custom') === (v.shopAmount !== undefined), {
    message: 'shopAmount is required for a custom deduction (and only then)',
    path: ['shopAmount'],
  });

const noteSchema = z
  .strictObject({
    invoiceId: uuidSchema.optional(),
    shopId: uuidSchema.optional(),
    body: safeMultilineText(1000).pipe(z.string().min(3, 'is too short')),
    notifyShop: z.boolean(),
    notifyCustomer: z.boolean(),
  })
  .refine((v) => (v.invoiceId === undefined) !== (v.shopId === undefined), 'send either invoiceId or shopId');

/**
 * Shared "entity" endpoints behind the dashboard's invoice / customer / shop modals. They open from many
 * screens (payouts, invoices, customers, shops), so each accepts any of the sections that show it.
 * Money actions (refunds) stay restricted to finance roles.
 */
@Controller('admin')
class AdminFinanceController {
  constructor(private readonly finance: AdminFinanceService) {}

  @AdminAccess(['invoices', 'payouts', 'customers', 'shops'])
  @Get('invoices/by-id/:id')
  invoice(@Param('id', { schema: uuidSchema }) id: string) {
    return this.finance.invoice(id);
  }

  @AdminAccess(['invoices', 'payouts', 'customers', 'shops'])
  @Get('invoices/by-id/:id/car-photo')
  async carPhoto(@Param('id', { schema: uuidSchema }) id: string, @Res() res: Response) {
    const path = await this.finance.carPhotoPath(id);
    res.sendFile(
      path,
      {
        dotfiles: 'deny',
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': 'inline; filename="car.jpg"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ statusCode: 404, message: 'Not Found' });
      },
    );
  }

  /** Refund to the customer's wallet or card (Telr). Finance only; strictly rate-limited. */
  @AdminAccess('payouts')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('invoices/by-id/:id/refunds')
  refund(
    @CurrentStaff() staff: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: refundSchema }) dto: z.infer<typeof refundSchema>,
    @Req() req: Request,
  ) {
    return this.finance.refund(staff, id, dto, clientMeta(req).ip);
  }

  @AdminAccess(['invoices', 'payouts', 'shops'])
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('notes')
  note(@CurrentStaff() staff: AuthStaff, @Body({ schema: noteSchema }) dto: z.infer<typeof noteSchema>, @Req() req: Request) {
    return this.finance.addNote(staff, dto, clientMeta(req).ip);
  }

  @AdminAccess(['customers', 'invoices', 'payouts'])
  @Get('customers/:id/profile')
  customer(@Param('id', { schema: uuidSchema }) id: string) {
    return this.finance.customer(id);
  }

  @AdminAccess(['shops', 'invoices', 'payouts'])
  @Get('shops/:id/invoices')
  shopInvoices(@Param('id', { schema: uuidSchema }) id: string) {
    return this.finance.shopInvoices(id);
  }
}

@Module({
  // PaymentGateway: card refunds through Telr.
  imports: [PaymentsModule],
  controllers: [AdminFinanceController],
  providers: [AdminFinanceService, AuditService],
})
export class FinanceModule {}
