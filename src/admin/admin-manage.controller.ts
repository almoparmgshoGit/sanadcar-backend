import { Body, ConflictException, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { ADMIN_PERMISSIONS, AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { clientMeta } from '../common/client-meta.js';
import { passwordSchema, safeMultilineText, safeText, uuidSchema } from '../common/validation.js';
import { PayoutsService } from '../payouts/payouts.service.js';
import { ReviewReportsService } from '../reviews/review-reports.service.js';
import { MAPS_PROVIDERS } from '../settings/settings.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminManageService, CATEGORY_ICONS } from './admin-manage.service.js';
import { AdminStatsService } from './admin-stats.service.js';
import { AuditService } from './audit.service.js';

// ── Schemas (strict: unknown fields such as "locked", "status" or "id" are rejected) ──

const roleIdSchema = z.string().min(2).max(32).regex(/^[a-z0-9_]+$/);
const categoryIdSchema = z.string().min(2).max(32).regex(/^[a-z0-9_]+$/);
const emailSchema = z
  .string()
  .max(120)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.email());
/** Staff passwords: the app policy plus a longer minimum (dashboard accounts are high value). */
const staffPasswordSchema = passwordSchema.pipe(z.string().min(12, 'must be at least 12 characters'));
const permissionsSchema = z.array(z.enum(ADMIN_PERMISSIONS)).max(ADMIN_PERMISSIONS.length);

const createStaffSchema = z.strictObject({
  name: safeText(2, 60),
  email: emailSchema,
  roleId: roleIdSchema,
  password: staffPasswordSchema,
});
const updateStaffSchema = z
  .strictObject({ name: safeText(2, 60).optional(), roleId: roleIdSchema.optional() })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
const suspendSchema = z.strictObject({ suspended: z.boolean() });
const resetPasswordSchema = z.strictObject({ password: staffPasswordSchema });
const createRoleSchema = z.strictObject({ name: safeText(2, 60), permissions: permissionsSchema });
const updateRoleSchema = z
  .strictObject({ name: safeText(2, 60).optional(), permissions: permissionsSchema.optional() })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const categoryFields = {
  name: safeText(2, 60),
  nameEn: z.string().max(60).regex(/^[A-Za-z0-9 &'-]*$/, 'English letters only'),
  shortName: safeText(2, 30),
  listTitle: safeText(2, 60),
  icon: z.enum(CATEGORY_ICONS),
  visible: z.boolean(),
  onHome: z.boolean(),
  comingSoon: z.boolean(),
};
const createCategorySchema = z.strictObject(categoryFields);
const updateCategorySchema = z
  .strictObject({
    name: categoryFields.name.optional(),
    nameEn: categoryFields.nameEn.optional(),
    shortName: categoryFields.shortName.optional(),
    listTitle: categoryFields.listTitle.optional(),
    icon: categoryFields.icon.optional(),
    visible: categoryFields.visible.optional(),
    onHome: categoryFields.onHome.optional(),
    comingSoon: categoryFields.comingSoon.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
const reorderSchema = z.strictObject({ ids: z.array(categoryIdSchema).min(1).max(100) });

const httpsUrl = z.union([z.literal(''), z.url({ protocol: /^https$/ }).max(300)]);
const settingsSchema = z
  .strictObject({
    supportEmail: z.union([z.literal(''), emailSchema]).optional(),
    supportPhone: z.string().max(20).regex(/^[+\d ]*$/).optional(),
    supportWhatsapp: z.string().max(20).regex(/^[+\d ]*$/).optional(),
    termsUrl: httpsUrl.optional(),
    privacyUrl: httpsUrl.optional(),
    /** Percent with up to 2 decimals, stored as basis points. Hard cap 30%. */
    commissionPct: z.number().min(0).max(30).multipleOf(0.01).optional(),
    vatEnabled: z.boolean().optional(),
    /** Percent with up to 2 decimals, stored as basis points. */
    vatPct: z.number().min(0).max(100).multipleOf(0.01).optional(),
    payoutCycle: z.enum(['weekly', 'biweekly', 'monthly']).optional(),
    /** SAR. */
    minPayout: z.number().min(0).max(100_000).multipleOf(0.01).optional(),
    defaultDueDays: z.number().int().min(0).max(90).optional(),
    overdueReminders: z.boolean().optional(),
    payApplePay: z.boolean().optional(),
    payMada: z.boolean().optional(),
    payCard: z.boolean().optional(),
    payTabby: z.boolean().optional(),
    otpDevMode: z.boolean().optional(),
    mapsProvider: z.enum(MAPS_PROVIDERS).optional(),
    /** Google Maps browser key ('' removes it). */
    googleMapsKey: z.union([z.literal(''), z.string().trim().regex(/^AIza[\w-]{35}$/, 'invalid key')]).optional(),
    googleMapId: z.union([z.literal(''), z.string().trim().regex(/^[\w-]{1,100}$/, 'invalid map id')]).optional(),
    /** Mapbox public token only: a secret token (sk.) must never reach the browser. */
    mapboxToken: z.union([z.literal(''), z.string().trim().regex(/^pk\.[\w.-]{20,296}$/, 'invalid token')]).optional(),
    mapboxStyle: z.union([z.literal(''), z.string().trim().regex(/^mapbox:\/\/styles\/[\w.-]{1,80}\/[\w.-]{1,80}$/, 'invalid style')]).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const smsProviderSchema = z
  .strictObject({
    /** Write-only: a new key replaces the stored one. Printable ASCII, no spaces. */
    apiKey: z.string().trim().min(10).max(500).regex(/^[\x21-\x7e]+$/, 'invalid key').optional(),
    /** Removes the stored key (sending stops unless development mode is on). */
    clearKey: z.literal(true).optional(),
    templateId: z.number().int().positive().max(1_000_000).nullable().optional(),
    codeLength: z.number().int().min(4).max(8).optional(),
  })
  .refine((v) => !(v.apiKey && v.clearKey), 'apiKey and clearKey together')
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

/** Telr keys: write-only, printable ASCII without spaces. `clear` lists keys to remove. */
const telrKey = z.string().trim().min(6).max(500).regex(/^[\x21-\x7e]+$/, 'invalid key');
/** https://host[:port] with no path (a trailing slash is dropped). http only outside production. */
const publicOrigin = z
  .string()
  .trim()
  .max(200)
  .transform((v) => v.replace(/\/+$/, ''))
  .pipe(z.string().regex(/^https?:\/\/[^/?#\s]+$/, 'must be like https://example.com'))
  .refine((v) => process.env.NODE_ENV !== 'production' || v.startsWith('https://'), 'must use https');
const paymentGatewaySchema = z
  .strictObject({
    storeId: z.union([z.literal(''), z.string().trim().regex(/^\d{1,20}$/, 'invalid store id')]).optional(),
    authKey: telrKey.optional(),
    apiKey: telrKey.optional(),
    remoteKey: telrKey.optional(),
    adviceKey: telrKey.optional(),
    clear: z.array(z.enum(['authKey', 'apiKey', 'remoteKey', 'adviceKey'])).max(4).optional(),
    testMode: z.boolean().optional(),
    cardRefunds: z.boolean().optional(),
    /** telr = real payments, mock = demo, null = the server default (PAYMENT_PROVIDER). */
    provider: z.enum(['mock', 'telr']).nullable().optional(),
    /** Public base URLs (origin only, e.g. https://sanadcar.sa); null = the server default. */
    publicWebUrl: publicOrigin.nullable().optional(),
    publicApiUrl: publicOrigin.nullable().optional(),
  })
  .refine((v) => !(v.clear ?? []).some((k) => v[k] !== undefined), 'a key cannot be set and cleared together')
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const recordPayoutSchema = z.strictObject({
  shopId: uuidSchema,
  /** The net amount (halalas) the staff member saw and is confirming. */
  expectedNet: z.number().int().positive().max(10_000_000_000),
  transferRef: safeText(3, 60),
  note: safeMultilineText(300).default(''),
});
const holdSchema = z.strictObject({ hold: z.boolean(), reason: safeText(3, 300).optional() });
const resolveReportSchema = z.strictObject({ decision: z.enum(['hide', 'keep']) });
const verifiedSchema = z.strictObject({ verified: z.boolean() });

/** YYYY-MM-DD in Riyadh time; 'to' is inclusive. Max range 400 days. */
const riyadhDay = z.iso.date();
const statsQuerySchema = z
  .strictObject({ from: riyadhDay, to: riyadhDay })
  .transform((v) => ({ from: new Date(`${v.from}T00:00:00+03:00`), to: new Date(new Date(`${v.to}T00:00:00+03:00`).getTime() + 86_400_000) }))
  .refine((v) => v.to > v.from && v.to.getTime() - v.from.getTime() <= 400 * 86_400_000, 'invalid range (max 400 days)');

/** Staff, roles, categories, settings, payouts and review moderation. Every mutation is audited. */
@Controller('admin')
export class AdminManageController {
  constructor(
    private readonly manage: AdminManageService,
    private readonly payouts: PayoutsService,
    private readonly reports: ReviewReportsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stats: AdminStatsService,
  ) {}

  // ── Reports ──

  @AdminAccess('overview')
  @Get('stats')
  statsReport(@Query({ schema: statsQuerySchema }) q: z.infer<typeof statsQuerySchema>) {
    return this.stats.report(q.from, q.to);
  }

  // ── Staff & roles ──

  @AdminAccess('staff')
  @Get('staff')
  staff() {
    return this.manage.listStaff();
  }

  @AdminAccess('staff')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('staff')
  createStaff(@CurrentStaff() s: AuthStaff, @Body({ schema: createStaffSchema }) dto: z.infer<typeof createStaffSchema>, @Req() req: Request) {
    return this.manage.createStaff(s, dto, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Patch('staff/:id')
  @HttpCode(204)
  async updateStaff(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: updateStaffSchema }) dto: z.infer<typeof updateStaffSchema>,
    @Req() req: Request,
  ) {
    await this.manage.updateStaff(s, id, dto, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Post('staff/:id/suspension')
  @HttpCode(204)
  async suspendStaff(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: suspendSchema }) dto: z.infer<typeof suspendSchema>,
    @Req() req: Request,
  ) {
    await this.manage.setStaffSuspended(s, id, dto.suspended, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('staff/:id/password')
  @HttpCode(204)
  async resetStaffPassword(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: resetPasswordSchema }) dto: z.infer<typeof resetPasswordSchema>,
    @Req() req: Request,
  ) {
    await this.manage.resetStaffPassword(s, id, dto.password, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Post('roles')
  createRole(@CurrentStaff() s: AuthStaff, @Body({ schema: createRoleSchema }) dto: z.infer<typeof createRoleSchema>, @Req() req: Request) {
    return this.manage.createRole(s, dto, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Patch('roles/:id')
  @HttpCode(204)
  async updateRole(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: roleIdSchema }) id: string,
    @Body({ schema: updateRoleSchema }) dto: z.infer<typeof updateRoleSchema>,
    @Req() req: Request,
  ) {
    await this.manage.updateRole(s, id, dto, clientMeta(req).ip);
  }

  @AdminAccess('staff')
  @Delete('roles/:id')
  @HttpCode(204)
  async deleteRole(@CurrentStaff() s: AuthStaff, @Param('id', { schema: roleIdSchema }) id: string, @Req() req: Request) {
    await this.manage.deleteRole(s, id, clientMeta(req).ip);
  }

  // ── Categories ──

  @AdminAccess('categories')
  @Get('categories')
  categories() {
    return this.manage.listCategories();
  }

  @AdminAccess('categories')
  @Post('categories')
  createCategory(
    @CurrentStaff() s: AuthStaff,
    @Body({ schema: createCategorySchema }) dto: z.infer<typeof createCategorySchema>,
    @Req() req: Request,
  ) {
    return this.manage.createCategory(s, dto, clientMeta(req).ip);
  }

  // Declared before ':id' routes.
  @AdminAccess('categories')
  @Put('categories/order')
  @HttpCode(204)
  async reorderCategories(@CurrentStaff() s: AuthStaff, @Body({ schema: reorderSchema }) dto: z.infer<typeof reorderSchema>, @Req() req: Request) {
    await this.manage.reorderCategories(s, dto.ids, clientMeta(req).ip);
  }

  @AdminAccess('categories')
  @Patch('categories/:id')
  @HttpCode(204)
  async updateCategory(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: categoryIdSchema }) id: string,
    @Body({ schema: updateCategorySchema }) dto: z.infer<typeof updateCategorySchema>,
    @Req() req: Request,
  ) {
    await this.manage.updateCategory(s, id, dto, clientMeta(req).ip);
  }

  @AdminAccess('categories')
  @Delete('categories/:id')
  @HttpCode(204)
  async deleteCategory(@CurrentStaff() s: AuthStaff, @Param('id', { schema: categoryIdSchema }) id: string, @Req() req: Request) {
    await this.manage.deleteCategory(s, id, clientMeta(req).ip);
  }

  // ── Settings ──

  @AdminAccess('settings')
  @Get('settings')
  settings() {
    return this.manage.getSettings();
  }

  @AdminAccess('settings')
  @Patch('settings')
  updateSettings(@CurrentStaff() s: AuthStaff, @Body({ schema: settingsSchema }) dto: z.infer<typeof settingsSchema>, @Req() req: Request) {
    const { commissionPct, vatPct, minPayout, ...rest } = dto;
    return this.manage.updateSettings(
      s,
      {
        ...rest,
        ...(commissionPct !== undefined && { commissionBps: Math.round(commissionPct * 100) }),
        ...(vatPct !== undefined && { vatBps: Math.round(vatPct * 100) }),
        ...(minPayout !== undefined && { minPayout: Math.round(minPayout * 100) }),
      },
      clientMeta(req).ip,
    );
  }

  @AdminAccess('settings')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('settings/sms-provider')
  updateSmsProvider(@CurrentStaff() s: AuthStaff, @Body({ schema: smsProviderSchema }) dto: z.infer<typeof smsProviderSchema>, @Req() req: Request) {
    const { clearKey, apiKey, ...rest } = dto;
    return this.manage.updateSmsProvider(s, { ...rest, ...(clearKey ? { apiKey: null } : apiKey !== undefined && { apiKey }) }, clientMeta(req).ip);
  }

  @AdminAccess('settings')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('settings/sms-provider/test')
  @HttpCode(200)
  testSmsProvider(@CurrentStaff() s: AuthStaff) {
    return this.manage.testSmsProvider(s);
  }

  @AdminAccess('settings')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('settings/payment-gateway')
  updatePaymentGateway(@CurrentStaff() s: AuthStaff, @Body({ schema: paymentGatewaySchema }) dto: z.infer<typeof paymentGatewaySchema>, @Req() req: Request) {
    const { clear, ...rest } = dto;
    const cleared = Object.fromEntries((clear ?? []).map((k) => [k, null]));
    return this.manage.updatePaymentGateway(s, { ...rest, ...cleared }, clientMeta(req).ip);
  }

  @AdminAccess('settings')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('settings/payment-gateway/test')
  @HttpCode(200)
  testPaymentGateway(@CurrentStaff() s: AuthStaff) {
    return this.manage.testPaymentGateway(s);
  }

  // ── Payouts ──

  @AdminAccess('payouts')
  @Get('payouts')
  payoutsDashboard() {
    return this.payouts.dashboard();
  }

  @AdminAccess('payouts')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('payouts/shops/:id/bank')
  bank(@CurrentStaff() s: AuthStaff, @Param('id', { schema: uuidSchema }) id: string, @Req() req: Request) {
    return this.payouts.revealBankAccount(s, id, clientMeta(req).ip);
  }

  @AdminAccess('payouts')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('payouts')
  recordPayout(@CurrentStaff() s: AuthStaff, @Body({ schema: recordPayoutSchema }) dto: z.infer<typeof recordPayoutSchema>, @Req() req: Request) {
    return this.payouts.record(s, dto, clientMeta(req).ip);
  }

  @AdminAccess('payouts')
  @Post('payouts/shops/:id/hold')
  @HttpCode(204)
  async hold(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: holdSchema }) dto: z.infer<typeof holdSchema>,
    @Req() req: Request,
  ) {
    await this.payouts.setHold(s, id, dto.hold, dto.reason, clientMeta(req).ip);
  }

  // ── Review reports ──

  @AdminAccess('reviews')
  @Get('reports')
  reportsList() {
    return this.reports.listForAdmin();
  }

  @AdminAccess('reviews')
  @Post('reports/:id/resolve')
  @HttpCode(204)
  async resolveReport(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: resolveReportSchema }) dto: z.infer<typeof resolveReportSchema>,
    @Req() req: Request,
  ) {
    await this.reports.resolve(s, id, dto.decision, clientMeta(req).ip);
  }

  // ── Shop verification badge ──

  @AdminAccess('shops')
  @Post('shops/:id/verified')
  @HttpCode(204)
  async setVerified(
    @CurrentStaff() s: AuthStaff,
    @Param('id', { schema: uuidSchema }) id: string,
    @Body({ schema: verifiedSchema }) dto: z.infer<typeof verifiedSchema>,
    @Req() req: Request,
  ) {
    const updated = await this.prisma.shop.updateManyAndReturn({
      where: { id, status: 'APPROVED' },
      data: { verified: dto.verified },
      select: { name: true },
    });
    if (updated.length === 0) throw new ConflictException('Only approved shops can be verified');
    await this.audit.log({
      staffId: s.id,
      action: dto.verified ? 'shop.verify' : 'shop.unverify',
      summary: `${dto.verified ? 'وثّق' : 'ألغى توثيق'} محل «${updated[0].name}»`,
      targetType: 'shop',
      targetId: id,
      ip: clientMeta(req).ip,
    });
  }
}
