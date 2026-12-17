import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma, ShopStatus } from '../generated/prisma/client.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { newTempPassword } from '../common/random-codes.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { isValidRegion } from '../common/saudi-regions.js';
import { phoneSchema, safeMultilineText, safeText } from '../common/validation.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PasswordService } from '../auth/password.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_SHOP_PHOTOS } from '../shops/shops.service.js';
import { shopFields } from '../shops/shops.schemas.js';
import { AuditService } from './audit.service.js';

// ── Schemas (strict + partial: staff send only what changed) ──

export const adminShopUpdateSchema = z
  .strictObject({
    name: shopFields.name.optional(),
    categoryId: shopFields.categoryId.optional(),
    crNumber: shopFields.crNumber.optional(),
    phone: shopFields.phone.optional(),
    about: shopFields.about.optional(),
    latitude: shopFields.latitude.optional(),
    longitude: shopFields.longitude.optional(),
    address: shopFields.address.optional(),
    days: shopFields.days.optional(),
    opensAt: shopFields.opensAt.optional(),
    closesAt: shopFields.closesAt.optional(),
    /** Full replacement of the service list when present. */
    services: shopFields.services.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update')
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), { message: 'latitude and longitude go together', path: ['longitude'] });
export type AdminShopUpdate = z.infer<typeof adminShopUpdateSchema>;

/**
 * A shop added by staff. The owner is found by phone: an existing account is made the shop's owner,
 * a new number gets an account with a one-time password (returned once, never stored in clear).
 */
export const adminShopCreateSchema = z
  .strictObject({
    owner: z.strictObject({
      phone: phoneSchema,
      /** Required for a new account; ignored for an existing one (its own name is kept). */
      name: safeText(2, 60).optional(),
      region: safeText(2, 40).optional(),
      governorate: safeText(2, 40).optional(),
    }),
    name: shopFields.name,
    categoryId: shopFields.categoryId,
    crNumber: shopFields.crNumber,
    /** The shop's contact number; defaults to the owner's. */
    phone: shopFields.phone.optional(),
    about: shopFields.about.default(''),
    latitude: shopFields.latitude,
    longitude: shopFields.longitude,
    address: shopFields.address,
    days: shopFields.days,
    opensAt: shopFields.opensAt,
    closesAt: shopFields.closesAt,
    services: shopFields.services.default([]),
  })
  .refine((v) => v.opensAt !== v.closesAt, { message: 'opening and closing times must differ', path: ['closesAt'] })
  .refine((v) => (v.owner.region === undefined) === (v.owner.governorate === undefined), {
    message: 'region and governorate go together',
    path: ['owner', 'governorate'],
  });
export type AdminShopCreate = z.infer<typeof adminShopCreateSchema>;

export type AdminShopCreated = {
  id: string;
  owner: { phone: string; name: string; created: boolean; tempPassword: string | null };
};

export const adminShopStatusSchema = z.strictObject({
  status: z.enum(['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED', 'SUSPENDED']),
  /** Reaches the owner; required when the change needs an explanation (see NOTE_REQUIRED). */
  note: safeMultilineText(500).optional(),
});
export type AdminShopStatus = z.infer<typeof adminShopStatusSchema>;

export const adminUserUpdateSchema = z
  .strictObject({
    name: safeText(2, 60).optional(),
    phone: phoneSchema.optional(),
    region: safeText(2, 40).optional(),
    governorate: safeText(2, 40).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update')
  .refine((v) => (v.region === undefined) === (v.governorate === undefined), { message: 'region and governorate go together', path: ['governorate'] });
export type AdminUserUpdate = z.infer<typeof adminUserUpdateSchema>;

/** Statuses the owner must be told the reason for. */
const NOTE_REQUIRED: ShopStatus[] = ['CHANGES_REQUESTED', 'REJECTED', 'SUSPENDED'];

const STATUS_NOTICE: Partial<Record<ShopStatus, string>> = {
  APPROVED: 'تم تفعيل محلك',
  CHANGES_REQUESTED: 'مطلوب تعديلات على بيانات محلك',
  REJECTED: 'تم رفض طلب محلك',
  SUSPENDED: 'تم إيقاف محلك مؤقتاً',
};

const STATUS_LABEL: Record<ShopStatus, string> = {
  DRAFT: 'مسودة',
  PENDING: 'قيد المراجعة',
  CHANGES_REQUESTED: 'بانتظار تعديلات',
  APPROVED: 'نشط',
  REJECTED: 'مرفوض',
  SUSPENDED: 'موقوف',
};

const SHOP_FIELD_LABEL: Record<keyof AdminShopUpdate, string> = {
  name: 'الاسم',
  categoryId: 'القسم',
  crNumber: 'السجل التجاري',
  phone: 'الجوال',
  about: 'النبذة',
  latitude: 'الموقع',
  longitude: 'الموقع',
  address: 'العنوان',
  days: 'أيام العمل',
  opensAt: 'ساعات العمل',
  closesAt: 'ساعات العمل',
  services: 'الخدمات',
};

const USER_FIELD_LABEL: Record<keyof AdminUserUpdate, string> = {
  name: 'الاسم',
  phone: 'الجوال',
  region: 'المنطقة',
  governorate: 'المنطقة',
};

const changedLabels = <K extends string>(dto: Partial<Record<K, unknown>>, labels: Record<K, string>) =>
  [...new Set((Object.keys(dto) as K[]).map((k) => labels[k]))].join('، ');

/**
 * Full staff control over shops and app accounts: edit any field, override the workflow status,
 * manage photos, edit the owner/customer account and sign them out everywhere.
 * Unlike trader edits, staff edits never bounce an approved shop back to review.
 * Every change is audited, and the owner is notified of status changes.
 */
@Injectable()
export class AdminEditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStorageService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly passwords: PasswordService,
  ) {}

  // ───────────── Shops ─────────────

  async shopOptions() {
    const categories = await this.prisma.category.findMany({ orderBy: { sortOrder: 'asc' }, select: { id: true, name: true } });
    return { categories };
  }

  /**
   * Adds an active shop for an owner phone. The owner may be:
   *  - a new number: an account is created (verified, shop owner) with a one-time password;
   *  - an unfinished registration (code never verified): taken over the same way;
   *  - an existing account (customer or owner without a shop): becomes the owner, keeps its password.
   * Refused when the number already owns a shop, works in another shop, or belongs to a deleted account.
   */
  async createShop(staff: AuthStaff, dto: AdminShopCreate, ip?: string): Promise<AdminShopCreated> {
    const { owner, services, phone, ...fields } = dto;
    if (owner.region !== undefined && !isValidRegion(owner.region, owner.governorate!)) {
      throw new BadRequestException('owner.governorate: invalid region or governorate');
    }
    const category = await this.prisma.category.findUnique({ where: { id: fields.categoryId }, select: { id: true } });
    if (!category) throw new BadRequestException('Invalid category');

    const tempPassword = newTempPassword();
    const passwordHash = await this.passwords.hash(tempPassword);

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Serialises concurrent adds for the same number (the phone is unique, this just gives clear errors).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-shop-owner:${owner.phone}`}))`;
        const existing = await tx.user.findUnique({
          where: { phone: owner.phone },
          select: {
            id: true,
            name: true,
            phoneVerifiedAt: true,
            deletedAt: true,
            shop: { select: { id: true } },
            shopMemberships: { where: { status: { in: ['ACTIVE', 'SUSPENDED'] } }, select: { id: true }, take: 1 },
          },
        });
        if (existing?.deletedAt) throw new ConflictException('owner.phone: this number belongs to a deleted account');
        if (existing?.shop) throw new ConflictException('owner.phone: this number already owns a shop');
        if (existing?.shopMemberships.length) throw new ConflictException('owner.phone: this number works as an employee in another shop');

        const fresh = !existing?.phoneVerifiedAt;
        if (fresh && !owner.name) throw new BadRequestException('owner.name: required for a new account');
        const region = owner.region ?? 'الرياض';
        const governorate = owner.governorate ?? 'الرياض';

        let ownerId: string;
        let ownerName: string;
        if (!existing) {
          const created = await tx.user.create({
            data: {
              phone: owner.phone,
              name: owner.name!,
              accountType: 'BUSINESS',
              role: 'TRADER',
              region,
              governorate,
              passwordHash,
              phoneVerifiedAt: new Date(),
            },
            select: { id: true, name: true },
          });
          ({ id: ownerId, name: ownerName } = created);
        } else if (fresh) {
          // Unfinished registration: nobody proved this number yet, so staff take it over.
          const updated = await tx.user.update({
            where: { id: existing.id },
            data: {
              name: owner.name!,
              accountType: 'BUSINESS',
              role: 'TRADER',
              region,
              governorate,
              passwordHash,
              passwordChangedAt: new Date(),
              phoneVerifiedAt: new Date(),
              failedLoginCount: 0,
              lockedUntil: null,
            },
            select: { id: true, name: true },
          });
          ({ id: ownerId, name: ownerName } = updated);
        } else {
          await tx.user.update({ where: { id: existing.id }, data: { accountType: 'BUSINESS', role: 'TRADER' } });
          ({ id: ownerId, name: ownerName } = existing);
        }

        const shop = await tx.shop.create({
          data: {
            ...fields,
            phone: phone ?? owner.phone,
            ownerId,
            status: 'APPROVED',
            submittedAt: new Date(),
            reviewedAt: new Date(),
            services: { create: services.map((s, i) => ({ ...s, sortOrder: i })) },
          },
          select: { id: true },
        });

        await this.audit.log(
          {
            staffId: staff.id,
            action: 'shop.create',
            summary: `أضاف محل «${fields.name}» لـ«${ownerName}» (${fresh ? 'حساب جديد' : 'حساب موجود'})`,
            targetType: 'shop',
            targetId: shop.id,
            ip,
          },
          tx,
        );

        return { id: shop.id, owner: { phone: owner.phone, name: ownerName, created: fresh, tempPassword: fresh ? tempPassword : null } };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('crNumber: this commercial register number is already registered');
      throw error;
    }
  }

  async updateShop(staff: AuthStaff, id: string, dto: AdminShopUpdate, ip?: string) {
    if (dto.categoryId) {
      // Staff may place a shop in a hidden or coming-soon category; it only has to exist.
      const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId }, select: { id: true } });
      if (!category) throw new BadRequestException('Invalid category');
    }

    const { services, ...fields } = dto;
    try {
      await this.prisma.$transaction(async (tx) => {
        const shop = await this.lockShop(tx, id);
        const opensAt = fields.opensAt ?? shop.opensAt;
        const closesAt = fields.closesAt ?? shop.closesAt;
        if (opensAt === closesAt) throw new BadRequestException('opening and closing times must differ');

        if (Object.keys(fields).length) await tx.shop.update({ where: { id }, data: fields });
        if (services) {
          await tx.shopService.deleteMany({ where: { shopId: id } });
          if (services.length) {
            await tx.shopService.createMany({ data: services.map((s, i) => ({ ...s, shopId: id, sortOrder: i })) });
          }
        }
        await this.audit.log(
          {
            staffId: staff.id,
            action: 'shop.edit',
            summary: `عدّل بيانات محل «${fields.name ?? shop.name}» (${changedLabels(dto, SHOP_FIELD_LABEL)})`,
            targetType: 'shop',
            targetId: id,
            ip,
          },
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This commercial register number is already registered');
      throw error;
    }
  }

  /** Moves the shop to any status (staff override of the review workflow). */
  async setShopStatus(staff: AuthStaff, id: string, dto: AdminShopStatus, ip?: string) {
    const note = dto.note?.trim() || null;
    if (NOTE_REQUIRED.includes(dto.status) && (!note || note.length < 3)) {
      throw new BadRequestException('note: a reason is required for this status');
    }

    await this.prisma.$transaction(async (tx) => {
      const shop = await this.lockShop(tx, id);
      if (shop.status === dto.status) throw new ConflictException('The shop already has this status');

      const now = new Date();
      await tx.shop.update({
        where: { id },
        data: {
          status: dto.status,
          reviewNote: note,
          ...(dto.status === 'PENDING' ? { submittedAt: now } : { reviewedAt: now }),
          // The badge only means something on a live shop.
          ...(dto.status !== 'APPROVED' && { verified: false }),
        },
      });

      const title = STATUS_NOTICE[dto.status];
      if (title) {
        await this.notifications.create(shop.ownerId, { kind: 'SHOP_REVIEW', title, body: note ?? shop.name, target: { shopId: id } }, tx);
      }
      await this.audit.log(
        {
          staffId: staff.id,
          action: 'shop.status',
          summary: `غيّر حالة محل «${shop.name}» من ${STATUS_LABEL[shop.status]} إلى ${STATUS_LABEL[dto.status]}`,
          targetType: 'shop',
          targetId: id,
          ip,
        },
        tx,
      );
    });
  }

  async addShopPhoto(staff: AuthStaff, id: string, file: Buffer, ip?: string) {
    const exists = await this.prisma.shop.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Shop not found');

    const stored = await this.files.saveImage(file);
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Row lock + count + insert together: parallel uploads can't exceed the limit.
        const shop = await this.lockShop(tx, id);
        const count = await tx.shopPhoto.count({ where: { shopId: id } });
        if (count >= MAX_SHOP_PHOTOS) throw new BadRequestException(`A shop can have at most ${MAX_SHOP_PHOTOS} photos`);
        const photo = await tx.shopPhoto.create({ data: { shopId: id, ...stored, sortOrder: count }, select: { id: true } });
        await this.audit.log(
          { staffId: staff.id, action: 'shop.photo.add', summary: `أضاف صورة لمحل «${shop.name}»`, targetType: 'shop', targetId: id, ip },
          tx,
        );
        return { id: photo.id };
      });
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
  }

  async deleteShopPhoto(staff: AuthStaff, id: string, photoId: string, ip?: string) {
    // Looked up by (photo, shop) together, so a photo id from another shop is a 404.
    const photo = await this.prisma.shopPhoto.findFirst({
      where: { id: photoId, shopId: id },
      select: { id: true, fileName: true, shop: { select: { name: true } } },
    });
    if (!photo) throw new NotFoundException();
    await this.prisma.$transaction(async (tx) => {
      await tx.shopPhoto.delete({ where: { id: photo.id } });
      await this.audit.log(
        { staffId: staff.id, action: 'shop.photo.delete', summary: `حذف صورة من محل «${photo.shop.name}»`, targetType: 'shop', targetId: id, ip },
        tx,
      );
    });
    await this.files.delete(photo.fileName);
  }

  /** The shop's owner account id (owner routes are addressed through the shop). */
  async shopOwnerId(id: string) {
    const shop = await this.prisma.shop.findUnique({ where: { id }, select: { ownerId: true } });
    if (!shop) throw new NotFoundException('Shop not found');
    return shop.ownerId;
  }

  // ───────────── App accounts (customers and shop owners) ─────────────

  async updateUser(staff: AuthStaff, userId: string, role: 'CUSTOMER' | 'TRADER', dto: AdminUserUpdate, ip?: string) {
    if (dto.region !== undefined && !isValidRegion(dto.region, dto.governorate!)) {
      throw new BadRequestException('governorate: invalid region or governorate');
    }
    const user = await this.prisma.user.findFirst({ where: { id: userId, role }, select: { name: true } });
    if (!user) throw new NotFoundException('User not found');
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: dto });
        await this.audit.log(
          {
            staffId: staff.id,
            action: role === 'TRADER' ? 'owner.edit' : 'customer.edit',
            summary: `عدّل بيانات ${role === 'TRADER' ? 'صاحب المحل' : 'العميل'} «${dto.name ?? user.name}» (${changedLabels(dto, USER_FIELD_LABEL)})`,
            targetType: 'user',
            targetId: userId,
            ip,
          },
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This phone number is already registered');
      throw error;
    }
  }

  /** Revokes every session: the account is signed out on all devices at once (access tokens included). */
  async signOutEverywhere(staff: AuthStaff, userId: string, role: 'CUSTOMER' | 'TRADER', ip?: string) {
    const user = await this.prisma.user.findFirst({ where: { id: userId, role }, select: { name: true } });
    if (!user) throw new NotFoundException('User not found');
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'staff_signout' },
      });
      await this.audit.log(
        {
          staffId: staff.id,
          action: 'user.signout',
          summary: `سجّل خروج «${user.name}» من كل الأجهزة (${count})`,
          targetType: 'user',
          targetId: userId,
          ip,
        },
        tx,
      );
    });
  }

  // ───────────── Internals ─────────────

  /** SELECT … FOR UPDATE on one shop row (parameterised tagged template), then its current values. */
  private async lockShop(tx: Prisma.TransactionClient, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Shop" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('Shop not found');
    return tx.shop.findUniqueOrThrow({
      where: { id },
      select: { name: true, status: true, ownerId: true, opensAt: true, closesAt: true },
    });
  }
}
