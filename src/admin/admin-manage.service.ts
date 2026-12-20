import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { ADMIN_PERMISSIONS, type AdminPermission, type AuthStaff } from '../common/auth/admin.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { withUniqueRetry } from '../common/random-codes.js';
import { PasswordService } from '../auth/password.service.js';
import { SmsOtpService } from '../auth/sms-otp.service.js';
import { SettingsService, TELR_KEYS, type SettingsPatch, type SmsProviderPatch, type TelrPatch } from '../settings/settings.service.js';
import { PaymentGateway } from '../payments/payment-gateway.js';
import { AuditService } from './audit.service.js';

/** Random, non-guessable ids for records created from the dashboard (never sequential). */
const randomId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;

export const CATEGORY_ICONS = ['wrench', 'droplets', 'sparkles', 'disc', 'fuel', 'sun', 'battery', 'gem', 'truck'] as const;

type CategoryInput = {
  name: string;
  nameEn: string;
  shortName: string;
  listTitle: string;
  icon: (typeof CATEGORY_ICONS)[number];
  visible: boolean;
  onHome: boolean;
  comingSoon: boolean;
};

/**
 * Staff & roles, categories and platform settings for the dashboard.
 * Privilege rules (no escalation):
 *  - Nobody changes their own role or suspends themselves.
 *  - Only members of the locked (super) role can grant, remove or act on the locked role.
 *  - Others can only create/assign roles whose permissions they already have.
 *  - The last active super admin can't be suspended or demoted.
 */
@Injectable()
export class AdminManageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly settings: SettingsService,
    private readonly smsOtp: SmsOtpService,
    private readonly audit: AuditService,
    private readonly gateway: PaymentGateway,
  ) {}

  // ───────────── Staff ─────────────

  async listStaff() {
    const [staff, roles, activity] = await Promise.all([
      this.prisma.staff.findMany({
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, email: true, roleId: true, status: true, lastActiveAt: true, createdAt: true },
      }),
      this.prisma.staffRole.findMany({
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, permissions: true, locked: true, _count: { select: { staff: true } } },
      }),
      this.audit.recent(30),
    ]);
    return {
      permissions: ADMIN_PERMISSIONS,
      staff: staff.map((s) => ({
        ...s,
        status: s.status === 'ACTIVE' ? 'active' : 'suspended',
        lastActiveAt: s.lastActiveAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
      })),
      roles: roles.map((r) => ({
        id: r.id,
        name: r.name,
        locked: r.locked,
        permissions: r.locked ? [...ADMIN_PERMISSIONS] : r.permissions,
        staffCount: r._count.staff,
      })),
      activity: activity.map((a) => ({ id: a.id, who: a.who, action: a.summary, at: a.createdAt.toISOString() })),
    };
  }

  async createStaff(actor: AuthStaff, input: { name: string; email: string; roleId: string; password: string }, ip?: string) {
    const role = await this.assignableRole(actor, input.roleId);
    const passwordHash = await this.passwords.hash(input.password);
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const staff = await tx.staff.create({
          data: { name: input.name, email: input.email, roleId: role.id, passwordHash },
          select: { id: true },
        });
        await this.audit.log(
          { staffId: actor.id, action: 'staff.create', summary: `أضاف الموظف «${input.name}» بدور «${role.name}»`, targetType: 'staff', targetId: staff.id, ip },
          tx,
        );
        return staff;
      });
      return { id: created.id };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('A staff member with this email already exists');
      throw error;
    }
  }

  async updateStaff(actor: AuthStaff, id: string, input: { name?: string; roleId?: string }, ip?: string) {
    const target = await this.targetStaff(actor, id);
    if (input.roleId !== undefined && input.roleId !== target.roleId) {
      if (id === actor.id) throw new ForbiddenException('You cannot change your own role');
      const role = await this.assignableRole(actor, input.roleId);
      if (target.role.locked && !role.locked) await this.ensureAnotherActiveSuper(id);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.staff.update({ where: { id }, data: { name: input.name, roleId: input.roleId } });
      await this.audit.log(
        { staffId: actor.id, action: 'staff.update', summary: `عدّل بيانات الموظف «${input.name ?? target.name}»`, targetType: 'staff', targetId: id, ip },
        tx,
      );
    });
  }

  /** Suspending revokes every dashboard session of that staff member immediately. */
  async setStaffSuspended(actor: AuthStaff, id: string, suspended: boolean, ip?: string) {
    if (id === actor.id) throw new ForbiddenException('You cannot suspend your own account');
    const target = await this.targetStaff(actor, id);
    if (suspended && target.role.locked) await this.ensureAnotherActiveSuper(id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.staff.update({ where: { id }, data: { status: suspended ? 'SUSPENDED' : 'ACTIVE' } });
      if (suspended) {
        await tx.staffSession.updateMany({ where: { staffId: id, revokedAt: null }, data: { revokedAt: now, revokedReason: 'suspended' } });
      }
      await this.audit.log(
        {
          staffId: actor.id,
          action: suspended ? 'staff.suspend' : 'staff.reactivate',
          summary: `${suspended ? 'أوقف' : 'أعاد تفعيل'} حساب الموظف «${target.name}»`,
          targetType: 'staff',
          targetId: id,
          ip,
        },
        tx,
      );
    });
  }

  /** Sets a new password chosen by the admin and signs the staff member out everywhere. */
  async resetStaffPassword(actor: AuthStaff, id: string, password: string, ip?: string) {
    if (id === actor.id) throw new ForbiddenException('Use the change-password flow for your own account');
    const target = await this.targetStaff(actor, id);
    const passwordHash = await this.passwords.hash(password);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.staff.update({ where: { id }, data: { passwordHash, failedLoginCount: 0, lockedUntil: null } });
      await tx.staffSession.updateMany({ where: { staffId: id, revokedAt: null }, data: { revokedAt: now, revokedReason: 'password_reset' } });
      await this.audit.log(
        { staffId: actor.id, action: 'staff.password_reset', summary: `أعاد تعيين كلمة مرور «${target.name}»`, targetType: 'staff', targetId: id, ip },
        tx,
      );
    });
  }

  // ───────────── Roles ─────────────

  async createRole(actor: AuthStaff, input: { name: string; permissions: AdminPermission[] }, ip?: string) {
    this.ensureCanGrant(actor, input.permissions);
    const role = await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          const created = await tx.staffRole.create({
            data: { id: randomId('r'), name: input.name, permissions: [...new Set(input.permissions)] },
            select: { id: true },
          });
          await this.audit.log(
            { staffId: actor.id, action: 'role.create', summary: `أنشأ الدور «${input.name}»`, targetType: 'role', targetId: created.id, ip },
            tx,
          );
          return created;
        }),
      isUniqueViolation,
    );
    return { id: role.id };
  }

  async updateRole(actor: AuthStaff, id: string, input: { name?: string; permissions?: AdminPermission[] }, ip?: string) {
    const role = await this.prisma.staffRole.findUnique({ where: { id }, select: { name: true, locked: true, permissions: true } });
    if (!role) throw new NotFoundException('Role not found');
    if (role.locked) throw new ForbiddenException('The system administrator role cannot be edited');
    if (id === actor.roleId) throw new ForbiddenException('You cannot edit your own role');
    // Changing a role's permissions also requires holding the permissions it already has.
    this.ensureCanGrant(actor, [...(role.permissions as AdminPermission[]), ...(input.permissions ?? [])]);
    await this.prisma.$transaction(async (tx) => {
      await tx.staffRole.update({
        where: { id },
        data: { name: input.name, permissions: input.permissions ? [...new Set(input.permissions)] : undefined },
      });
      await this.audit.log(
        { staffId: actor.id, action: 'role.update', summary: `عدّل صلاحيات الدور «${input.name ?? role.name}»`, targetType: 'role', targetId: id, ip },
        tx,
      );
    });
  }

  async deleteRole(actor: AuthStaff, id: string, ip?: string) {
    const role = await this.prisma.staffRole.findUnique({
      where: { id },
      select: { name: true, locked: true, permissions: true, _count: { select: { staff: true } } },
    });
    if (!role) throw new NotFoundException('Role not found');
    if (role.locked) throw new ForbiddenException('The system administrator role cannot be deleted');
    if (role._count.staff > 0) throw new ConflictException('Move the staff members to another role first');
    this.ensureCanGrant(actor, role.permissions as AdminPermission[]);
    await this.prisma.$transaction(async (tx) => {
      await tx.staffRole.delete({ where: { id } });
      await this.audit.log({ staffId: actor.id, action: 'role.delete', summary: `حذف الدور «${role.name}»`, targetType: 'role', targetId: id, ip }, tx);
    });
  }

  // ───────────── Categories ─────────────

  async listCategories() {
    const [categories, shops, services] = await Promise.all([
      this.prisma.category.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.shop.groupBy({ by: ['categoryId'], where: { status: 'APPROVED' }, _count: { _all: true } }),
      this.prisma.$queryRaw<{ categoryId: string; count: bigint }[]>`
        SELECT s."categoryId", COUNT(*)::bigint AS count FROM "ShopService" ss
        JOIN "Shop" s ON s."id" = ss."shopId" WHERE s."status" = 'APPROVED' GROUP BY 1`,
    ]);
    const shopCount = new Map(shops.map((s) => [s.categoryId, s._count._all]));
    const serviceCount = new Map(services.map((s) => [s.categoryId, Number(s.count)]));
    return {
      icons: CATEGORY_ICONS,
      categories: categories.map((c) => ({
        ...c,
        shops: shopCount.get(c.id) ?? 0,
        services: serviceCount.get(c.id) ?? 0,
      })),
    };
  }

  async createCategory(actor: AuthStaff, input: CategoryInput, ip?: string) {
    const last = await this.prisma.category.aggregate({ _max: { sortOrder: true } });
    const created = await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          const category = await tx.category.create({
            data: { id: randomId('c'), ...input, sortOrder: (last._max.sortOrder ?? 0) + 1 },
            select: { id: true },
          });
          await this.audit.log(
            { staffId: actor.id, action: 'category.create', summary: `أضاف القسم «${input.name}»`, targetType: 'category', targetId: category.id, ip },
            tx,
          );
          return category;
        }),
      isUniqueViolation,
    );
    return { id: created.id };
  }

  async updateCategory(actor: AuthStaff, id: string, input: Partial<CategoryInput>, ip?: string) {
    const category = await this.prisma.category.findUnique({ where: { id }, select: { name: true } });
    if (!category) throw new NotFoundException('Category not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.category.update({ where: { id }, data: input });
      await this.audit.log(
        { staffId: actor.id, action: 'category.update', summary: `عدّل القسم «${input.name ?? category.name}»`, targetType: 'category', targetId: id, ip },
        tx,
      );
    });
  }

  async reorderCategories(actor: AuthStaff, ids: string[], ip?: string) {
    const existing = await this.prisma.category.findMany({ select: { id: true } });
    const known = new Set(existing.map((c) => c.id));
    if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
      throw new BadRequestException('ids must list every category exactly once');
    }
    await this.prisma.$transaction([
      ...ids.map((id, i) => this.prisma.category.update({ where: { id }, data: { sortOrder: i } })),
      this.prisma.auditLog.create({
        data: { staffId: actor.id, action: 'category.reorder', summary: 'أعاد ترتيب الأقسام', ip: ip?.slice(0, 64) },
      }),
    ]);
  }

  async deleteCategory(actor: AuthStaff, id: string, ip?: string) {
    const category = await this.prisma.category.findUnique({ where: { id }, select: { name: true, _count: { select: { shops: true } } } });
    if (!category) throw new NotFoundException('Category not found');
    if (category._count.shops > 0) throw new ConflictException('The category has shops; hide it instead');
    await this.prisma.$transaction(async (tx) => {
      await tx.category.delete({ where: { id } });
      await this.audit.log({ staffId: actor.id, action: 'category.delete', summary: `حذف القسم «${category.name}»`, targetType: 'category', targetId: id, ip }, tx);
    });
  }

  // ───────────── Settings ─────────────

  async getSettings() {
    // getPublic() has no encrypted key; the provider fields are regrouped below.
    const {
      updatedById: _ignored,
      smsApiKeyLast4,
      smsTemplateId,
      smsCodeLength,
      telrStoreId,
      telrAuthKeyLast4,
      telrApiKeyLast4,
      telrRemoteKeyLast4,
      telrAdviceKeyLast4,
      telrTestMode,
      telrCardRefunds,
      paymentProvider: mode,
      publicWebUrl,
      publicApiUrl,
      ...s
    } = await this.settings.getPublic();
    return {
      ...s,
      updatedAt: s.updatedAt.toISOString(),
      // "SMS verification" section. The key itself is never returned: only whether it is set and its last 4 characters.
      sms: {
        provider: 'authentica' as const,
        configured: smsApiKeyLast4 !== null,
        keyLast4: smsApiKeyLast4,
        templateId: smsTemplateId,
        codeLength: smsCodeLength,
        devModeAllowed: this.smsOtp.devModeAllowed,
      },
      // "Payment gateway" section (Telr). Keys are write-only: only whether each is set and its last 4 characters.
      gateway: {
        provider: 'telr' as const,
        /** Payments go through Telr (dashboard choice, else PAYMENT_PROVIDER); otherwise the demo provider. */
        active: (await this.gateway.provider()) === 'telr',
        /** The dashboard choice: null = the server default below. */
        mode: mode as 'mock' | 'telr' | null,
        /** The demo provider may run on this server (development, or ALLOW_MOCK_PROVIDERS). */
        mockAllowed: this.settings.mockAllowed,
        /** Website and API public URLs set in the dashboard (null = the server default). */
        publicWebUrl,
        publicApiUrl,
        defaults: this.settings.envDefaults(),
        storeId: telrStoreId,
        authKeyLast4: telrAuthKeyLast4,
        apiKeyLast4: telrApiKeyLast4,
        remoteKeyLast4: telrRemoteKeyLast4,
        adviceKeyLast4: telrAdviceKeyLast4,
        testMode: telrTestMode,
        cardRefunds: telrCardRefunds,
        /** To paste in Telr's "Transaction advice" settings (null when PUBLIC_API_URL isn't set). */
        adviceUrl: await this.gateway.adviceUrl(),
      },
    };
  }

  /**
   * SMS provider key and template. System administrators only (the built-in locked role), on top of
   * the "settings" permission: whoever holds this key can send messages billed to Sanad.
   * The audit log records what changed, never the key.
   */
  async updateSmsProvider(actor: AuthStaff, patch: SmsProviderPatch, ip?: string) {
    if (!(await this.isSuper(actor))) throw new ForbiddenException('Only a system administrator can change the SMS provider');
    await this.settings.updateSmsProvider(patch, actor.id);
    const changes = [
      patch.apiKey === null ? 'حذف مفتاح الربط' : patch.apiKey !== undefined ? `مفتاح جديد ينتهي بـ ${patch.apiKey.slice(-4)}` : null,
      patch.templateId !== undefined ? `القالب ${patch.templateId ?? 'الافتراضي'}` : null,
      patch.codeLength !== undefined ? `طول الرمز ${patch.codeLength}` : null,
    ].filter(Boolean);
    await this.audit.log({
      staffId: actor.id,
      action: 'settings.sms_provider',
      summary: `عدّل ربط رسائل التحقق (${changes.join('، ')})`.slice(0, 300),
      targetType: 'settings',
      ip,
    });
    return this.getSettings();
  }

  /**
   * Telr store ID, keys, test mode and card refunds. System administrators only (on top of the "settings"
   * permission): these keys move money. The audit log records what changed, never a key.
   */
  async updatePaymentGateway(actor: AuthStaff, patch: TelrPatch, ip?: string) {
    if (!(await this.isSuper(actor))) throw new ForbiddenException('Only a system administrator can change the payment gateway');
    if (patch.cardRefunds === true) {
      const current = await this.settings.telrConfig();
      if (!(patch.remoteKey ?? (patch.remoteKey === null ? null : current.remoteKey))) {
        throw new BadRequestException({ message: 'gateway_incomplete', fields: ['remoteKey'] });
      }
    }
    if (patch.provider === 'mock' && !this.settings.mockAllowed) {
      throw new BadRequestException({ message: 'mock_not_allowed' });
    }
    if (patch.provider === 'telr') {
      // Switching on real payments needs what Telr uses: the store ID, a key, and the website (return pages).
      const c = await this.settings.telrConfig();
      const urls = await this.settings.publicUrls();
      const after = <T>(value: T | null | undefined, current: T | null) => (value === undefined ? current : value);
      const missing = [
        !after(patch.storeId, c.storeId) && 'storeId',
        !after(patch.authKey, c.authKey) && !after(patch.apiKey, c.apiKey) && 'authKey',
        !after(patch.publicWebUrl, urls.web) && 'publicWebUrl',
      ].filter(Boolean);
      if (missing.length) throw new BadRequestException({ message: 'gateway_not_ready', fields: missing });
    }
    await this.settings.updateTelr(patch, actor.id);
    const labels: Record<string, string> = { authKey: 'مفتاح صفحة الدفع', apiKey: 'مفتاح API للتطبيق', remoteKey: 'مفتاح الاسترجاع', adviceKey: 'مفتاح الإشعارات' };
    const changes = [
      patch.storeId !== undefined ? `رقم المتجر ${patch.storeId || 'محذوف'}` : null,
      ...TELR_KEYS.map((k) => (patch[k] === null ? `حذف ${labels[k]}` : patch[k] !== undefined ? `${labels[k]} جديد ينتهي بـ ${patch[k]!.slice(-4)}` : null)),
      patch.testMode !== undefined ? (patch.testMode ? 'تفعيل الوضع التجريبي' : 'إيقاف الوضع التجريبي (دفع حقيقي)') : null,
      patch.cardRefunds !== undefined ? (patch.cardRefunds ? 'تفعيل الاسترجاع للبطاقة' : 'إيقاف الاسترجاع للبطاقة') : null,
      patch.provider !== undefined ? `البوابة: ${patch.provider === 'telr' ? 'Telr' : patch.provider === 'mock' ? 'تجريبية' : 'الافتراضي'}` : null,
      patch.publicWebUrl !== undefined ? `رابط الموقع ${patch.publicWebUrl ?? 'الافتراضي'}` : null,
      patch.publicApiUrl !== undefined ? `رابط الـ API ${patch.publicApiUrl ?? 'الافتراضي'}` : null,
    ].filter(Boolean);
    await this.audit.log({
      staffId: actor.id,
      action: 'settings.payment_gateway',
      summary: `عدّل بوابة الدفع Telr (${changes.join('، ')})`.slice(0, 300),
      targetType: 'settings',
      ip,
    });
    return this.getSettings();
  }

  /** Creates a 1 SAR order in Telr test mode with each key (nothing is charged). */
  async testPaymentGateway(actor: AuthStaff) {
    if (!(await this.isSuper(actor))) throw new ForbiddenException('Only a system administrator can test the payment gateway');
    return this.gateway.testConnection();
  }

  /** Checks the stored key against the provider (balance call). Sends nothing. */
  async testSmsProvider(actor: AuthStaff) {
    if (!(await this.isSuper(actor))) throw new ForbiddenException('Only a system administrator can test the SMS provider');
    return this.smsOtp.testConnection();
  }

  async updateSettings(actor: AuthStaff, patch: SettingsPatch, ip?: string) {
    await this.settings.update(patch, actor.id);
    await this.audit.log({
      staffId: actor.id,
      action: 'settings.update',
      summary: `عدّل الإعدادات العامة (${Object.keys(patch).join('، ')})`.slice(0, 300),
      targetType: 'settings',
      ip,
    });
    return this.getSettings();
  }

  // ───────────── Internals ─────────────

  private async targetStaff(actor: AuthStaff, id: string) {
    const target = await this.prisma.staff.findUnique({
      where: { id },
      select: { name: true, roleId: true, role: { select: { locked: true } } },
    });
    if (!target) throw new NotFoundException('Staff member not found');
    if (target.role.locked && !(await this.isSuper(actor))) {
      throw new ForbiddenException('Only a system administrator can manage this account');
    }
    return target;
  }

  private async assignableRole(actor: AuthStaff, roleId: string) {
    const role = await this.prisma.staffRole.findUnique({ where: { id: roleId }, select: { id: true, name: true, locked: true, permissions: true } });
    if (!role) throw new BadRequestException('roleId: unknown role');
    if (role.locked && !(await this.isSuper(actor))) throw new ForbiddenException('Only a system administrator can assign this role');
    if (!role.locked) this.ensureCanGrant(actor, role.permissions as AdminPermission[]);
    return role;
  }

  /** A non-super staff member can only hand out permissions they hold themselves. */
  private ensureCanGrant(actor: AuthStaff, permissions: AdminPermission[]) {
    const missing = permissions.filter((p) => !actor.permissions.includes(p));
    if (missing.length) throw new ForbiddenException('You cannot grant permissions you do not have');
  }

  private async isSuper(actor: AuthStaff) {
    const role = await this.prisma.staffRole.findUnique({ where: { id: actor.roleId }, select: { locked: true } });
    return !!role?.locked;
  }

  private async ensureAnotherActiveSuper(excludeId: string) {
    const others = await this.prisma.staff.count({ where: { id: { not: excludeId }, status: 'ACTIVE', role: { locked: true } } });
    if (others === 0) throw new ConflictException('At least one active system administrator is required');
  }
}
