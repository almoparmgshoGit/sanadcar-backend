import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma, ShopStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { shopPhotoUrl } from '../common/constants.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { haversineKm, isOpenNow } from '../common/shop-hours.js';
import { paginate } from '../common/validation.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { AdminListShopsQuery, ListShopsQuery, ReviewDecisionDto, UpsertShopDto } from './shops.schemas.js';

export const MAX_SHOP_PHOTOS = 6;
/** Upper bound of rows a public search may scan (expensive-operation protection). */
const MAX_SEARCH_CANDIDATES = 500;

const PUBLIC_SHOP_SELECT = {
  id: true,
  name: true,
  categoryId: true,
  phone: true,
  about: true,
  latitude: true,
  longitude: true,
  address: true,
  days: true,
  opensAt: true,
  closesAt: true,
  verified: true,
  ratingSum: true,
  reviewsCount: true,
  services: {
    orderBy: { sortOrder: 'asc' },
    select: { id: true, name: true, price: true, priceFrom: true, duration: true },
  },
  photos: { orderBy: { sortOrder: 'asc' }, select: { id: true } },
} satisfies Prisma.ShopSelect;

type PublicShopRow = Prisma.ShopGetPayload<{ select: typeof PUBLIC_SHOP_SELECT }>;

/** Shop data shown to everyone. Owner, CR number, review notes, status, etc. are never exposed. */
function toPublicShop(shop: PublicShopRow, distanceKm?: number) {
  const { ratingSum, photos, ...rest } = shop;
  return {
    ...rest,
    rating: shop.reviewsCount ? Math.round((ratingSum / shop.reviewsCount) * 10) / 10 : 0,
    isOpen: isOpenNow(shop),
    distanceKm: distanceKm === undefined ? undefined : Math.round(distanceKm * 10) / 10,
    photos: photos.map((p) => ({ id: p.id, url: shopPhotoUrl(shop.id, p.id) })),
  };
}

const OWNER_SHOP_SELECT = {
  ...PUBLIC_SHOP_SELECT,
  crNumber: true,
  status: true,
  reviewNote: true,
  attempt: true,
  submittedAt: true,
  reviewedAt: true,
  pausedByOwner: true,
  vatNumber: true,
} satisfies Prisma.ShopSelect;

type OwnerShopRow = Prisma.ShopGetPayload<{ select: typeof OWNER_SHOP_SELECT }>;

function toOwnerShop(shop: OwnerShopRow) {
  const { crNumber, status, reviewNote, attempt, submittedAt, reviewedAt, pausedByOwner, vatNumber, ...publicPart } = shop;
  return {
    ...toPublicShop(publicPart),
    crNumber,
    status,
    reviewNote,
    attempt,
    submittedAt,
    reviewedAt,
    visibleToCustomers: !pausedByOwner,
    vatNumber,
  };
}

/** Statuses in which the trader may edit the shop. PENDING is locked while under review. */
const EDITABLE: ShopStatus[] = ['DRAFT', 'CHANGES_REQUESTED', 'APPROVED'];
const SUBMITTABLE: ShopStatus[] = ['DRAFT', 'CHANGES_REQUESTED'];

@Injectable()
export class ShopsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStorageService,
    private readonly notifications: NotificationsService,
  ) {}

  // ───────────── Public ─────────────

  async list(q: ListShopsQuery) {
    // Shops their owner paused (holidays) are left out of discovery.
    const where: Prisma.ShopWhereInput = { status: 'APPROVED', pausedByOwner: false };
    if (q.categoryId) where.categoryId = q.categoryId;
    if (q.verified !== undefined) where.verified = q.verified;
    // LIKE wildcards are stripped so a search can't become an expensive pattern.
    const search = q.q?.replace(/[%_\\]/g, '').trim();
    // Matches the shop name or one of its services (the spec asks to search shops AND services).
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { services: { some: { name: { contains: search, mode: 'insensitive' } } } },
      ];
    }

    const origin = q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined;
    if (origin) {
      const dLat = q.radiusKm / 111;
      const dLng = q.radiusKm / (111 * Math.max(0.1, Math.cos((origin.lat * Math.PI) / 180)));
      where.latitude = { gte: origin.lat - dLat, lte: origin.lat + dLat };
      where.longitude = { gte: origin.lng - dLng, lte: origin.lng + dLng };
    }

    const rows = await this.prisma.shop.findMany({
      where,
      select: PUBLIC_SHOP_SELECT,
      orderBy: { reviewsCount: 'desc' },
      take: MAX_SEARCH_CANDIDATES,
    });

    let shops = rows.map((row) => {
      const distance = origin ? haversineKm(origin, { lat: row.latitude, lng: row.longitude }) : undefined;
      return toPublicShop(row, distance);
    });
    if (origin) shops = shops.filter((s) => s.distanceKm! <= q.radiusKm);
    if (q.openNow !== undefined) shops = shops.filter((s) => s.isOpen === q.openNow);
    if (q.minRating !== undefined) shops = shops.filter((s) => s.reviewsCount > 0 && s.rating >= q.minRating!);

    const sort = q.sort ?? (origin ? 'distance' : 'rating');
    if (sort === 'distance') shops.sort((a, b) => a.distanceKm! - b.distanceKm!);
    if (sort === 'rating') shops.sort((a, b) => b.rating - a.rating || b.reviewsCount - a.reviewsCount);
    if (sort === 'reviews') shops.sort((a, b) => b.reviewsCount - a.reviewsCount);

    const { skip, take } = paginate(q.page, q.limit);
    return { items: shops.slice(skip, skip + take), page: q.page, limit: q.limit, total: shops.length };
  }

  /** The user's favorite shops that are still public, most recently added first. */
  async listFavorites(userId: string) {
    const rows = await this.prisma.favorite.findMany({
      where: { userId, shop: { status: 'APPROVED' } },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { shop: { select: PUBLIC_SHOP_SELECT } },
    });
    return rows.map((r) => toPublicShop(r.shop));
  }

  /** Only approved shops are visible; anything else is a plain 404 (no existence oracle). */
  async getPublic(id: string) {
    const shop = await this.prisma.shop.findFirst({ where: { id, status: 'APPROVED' }, select: PUBLIC_SHOP_SELECT });
    if (!shop) throw new NotFoundException('Shop not found');
    return toPublicShop(shop);
  }

  /**
   * Photo access: public for approved shops; otherwise only the owner or an admin.
   * Lookup is by (shopId, photoId) together, so photo IDs can't be swapped across shops.
   */
  async getPhotoFile(shopId: string, photoId: string, viewer?: AuthUser) {
    const photo = await this.prisma.shopPhoto.findFirst({
      where: { id: photoId, shopId },
      select: { fileName: true, shop: { select: { status: true, ownerId: true } } },
    });
    const allowed =
      photo &&
      (photo.shop.status === 'APPROVED' || viewer?.role === 'ADMIN' || viewer?.id === photo.shop.ownerId);
    if (!photo || !allowed) throw new NotFoundException();
    return { path: this.files.pathFor(photo.fileName), isPublic: photo.shop.status === 'APPROVED' };
  }

  // ───────────── Trader (owner) ─────────────

  async getOwn(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId }, select: OWNER_SHOP_SELECT });
    if (!shop) throw new NotFoundException('You have not created a shop yet');
    return toOwnerShop(shop);
  }

  /** VAT registration number printed on the shop's invoices (null clears it). Not a review field. */
  async setOwnVatNumber(ownerId: string, vatNumber: string | null) {
    const updated = await this.prisma.shop.updateMany({ where: { ownerId }, data: { vatNumber } });
    if (updated.count !== 1) throw new NotFoundException('You have not created a shop yet');
    return this.getOwn(ownerId);
  }

  /** Shows or hides the caller's shop in discovery (list, map, search) without touching its review status. */
  async setOwnVisibility(ownerId: string, visible: boolean) {
    const updated = await this.prisma.shop.updateMany({ where: { ownerId }, data: { pausedByOwner: !visible } });
    if (updated.count !== 1) throw new NotFoundException('You have not created a shop yet');
    return this.getOwn(ownerId);
  }

  /**
   * Create or update the caller's shop. The shop is always looked up by ownerId = caller,
   * so a trader can never touch another trader's shop (no BOLA/IDOR: there is no shop id input).
   */
  async upsertOwn(ownerId: string, dto: UpsertShopDto) {
    const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId }, select: { comingSoon: true, visible: true } });
    if (!category || category.comingSoon || !category.visible) throw new BadRequestException('Invalid category');

    const { services, ...fields } = dto;
    const serviceRows = services.map((s, i) => ({ ...s, sortOrder: i }));

    try {
      await this.prisma.$transaction(async (tx) => {
        const current = await this.lockOwnShop(tx, ownerId);
        if (!current) {
          await tx.shop.create({ data: { ...fields, ownerId, status: 'DRAFT', services: { create: serviceRows } } });
          return;
        }
        if (!EDITABLE.includes(current.status)) {
          throw new ConflictException(
            current.status === 'PENDING' ? 'The shop is under review and cannot be edited now' : 'This shop cannot be edited',
          );
        }
        // The identity of an approved shop (name, commercial register, category) is locked: it was verified
        // by the review team, so it can only be changed through support (no bait-and-switch).
        const identityChanged =
          current.name !== fields.name || current.crNumber !== fields.crNumber || current.categoryId !== fields.categoryId;
        if (current.status === 'APPROVED' && identityChanged) {
          throw new ConflictException('The name, commercial register and category of an approved shop cannot be changed');
        }

        await tx.shop.update({ where: { id: current.id }, data: fields });
        await tx.shopService.deleteMany({ where: { shopId: current.id } });
        if (serviceRows.length) {
          await tx.shopService.createMany({ data: serviceRows.map((s) => ({ ...s, shopId: current.id })) });
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This commercial register number is already registered');
      throw error;
    }
    return this.getOwn(ownerId);
  }

  /** Sends the shop for review. Valid only from DRAFT or CHANGES_REQUESTED (workflow can't be skipped). */
  async submitOwn(ownerId: string) {
    await this.prisma.$transaction(async (tx) => {
      const shop = await this.lockOwnShop(tx, ownerId);
      if (!shop) throw new NotFoundException('You have not created a shop yet');
      if (!SUBMITTABLE.includes(shop.status)) throw new ConflictException('The shop cannot be submitted in its current state');

      const [services, photos] = await Promise.all([
        tx.shopService.count({ where: { shopId: shop.id } }),
        tx.shopPhoto.count({ where: { shopId: shop.id } }),
      ]);
      if (services === 0) throw new BadRequestException('Add at least one service');
      if (photos === 0) throw new BadRequestException('Add at least one photo');

      await tx.shop.update({
        where: { id: shop.id },
        data: { status: 'PENDING', attempt: { increment: 1 }, submittedAt: new Date(), reviewNote: null },
      });
    });
    return this.getOwn(ownerId);
  }

  async addPhoto(ownerId: string, file: Buffer) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId }, select: { id: true, status: true } });
    if (!shop) throw new NotFoundException('You have not created a shop yet');
    if (!EDITABLE.includes(shop.status)) throw new ConflictException('This shop cannot be edited now');

    const stored = await this.files.saveImage(file);
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Row lock + count + insert in one transaction: parallel uploads can't exceed the limit (no TOCTOU).
        const locked = await this.lockOwnShop(tx, ownerId);
        if (!locked || !EDITABLE.includes(locked.status)) throw new ConflictException('This shop cannot be edited now');
        const count = await tx.shopPhoto.count({ where: { shopId: locked.id } });
        if (count >= MAX_SHOP_PHOTOS) throw new BadRequestException(`A shop can have at most ${MAX_SHOP_PHOTOS} photos`);

        const photo = await tx.shopPhoto.create({
          data: { shopId: locked.id, ...stored, sortOrder: count },
          select: { id: true },
        });
        return { id: photo.id, url: shopPhotoUrl(locked.id, photo.id) };
      });
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
  }

  async deletePhoto(ownerId: string, photoId: string) {
    const photo = await this.prisma.shopPhoto.findFirst({
      // Ownership is part of the lookup → 404 for anyone else's photo.
      where: { id: photoId, shop: { ownerId } },
      select: { id: true, fileName: true, shop: { select: { status: true } } },
    });
    if (!photo) throw new NotFoundException();
    if (!EDITABLE.includes(photo.shop.status)) throw new ConflictException('This shop cannot be edited now');
    await this.prisma.shopPhoto.delete({ where: { id: photo.id } });
    await this.files.delete(photo.fileName);
  }

  // ───────────── Admin ─────────────

  async adminList(q: AdminListShopsQuery) {
    const where: Prisma.ShopWhereInput = q.status ? { status: q.status } : {};
    const [items, total] = await this.prisma.$transaction([
      this.prisma.shop.findMany({
        where,
        orderBy: { submittedAt: 'asc' },
        ...paginate(q.page, q.limit),
        select: {
          id: true,
          name: true,
          categoryId: true,
          status: true,
          verified: true,
          attempt: true,
          submittedAt: true,
          owner: { select: { id: true, name: true, phone: true } },
        },
      }),
      this.prisma.shop.count({ where }),
    ]);
    return { items, page: q.page, limit: q.limit, total };
  }

  async adminGet(id: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { id },
      select: { ...OWNER_SHOP_SELECT, owner: { select: { id: true, name: true, phone: true } } },
    });
    if (!shop) throw new NotFoundException('Shop not found');
    const { owner, ...rest } = shop;
    return { ...toOwnerShop(rest), owner };
  }

  /** Review decision. Atomic transition from PENDING only (no double review / workflow bypass). */
  async review(id: string, dto: ReviewDecisionDto) {
    const status: ShopStatus =
      dto.decision === 'approve' ? 'APPROVED' : dto.decision === 'reject' ? 'REJECTED' : 'CHANGES_REQUESTED';

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.shop.updateMany({
        where: { id, status: 'PENDING' },
        data: { status, reviewNote: dto.note ?? null, reviewedAt: new Date() },
      });
      if (updated.count !== 1) throw new ConflictException('Only shops pending review can be reviewed');

      const shop = await tx.shop.findUniqueOrThrow({ where: { id }, select: { ownerId: true, name: true } });
      const title =
        status === 'APPROVED' ? 'تم قبول محلك' : status === 'REJECTED' ? 'تم رفض طلب محلك' : 'مطلوب تعديلات على طلب محلك';
      await this.notifications.create(
        shop.ownerId,
        { kind: 'SHOP_REVIEW', title, body: dto.note ?? shop.name, target: { shopId: id } },
        tx,
      );
    });
    return this.adminGet(id);
  }

  async setVerified(id: string, verified: boolean) {
    const updated = await this.prisma.shop.updateMany({ where: { id, status: 'APPROVED' }, data: { verified } });
    if (updated.count !== 1) throw new ConflictException('Only approved shops can be verified');
    return this.adminGet(id);
  }

  async setSuspended(id: string, suspended: boolean, note?: string) {
    const updated = await this.prisma.shop.updateMany({
      where: { id, status: suspended ? 'APPROVED' : 'SUSPENDED' },
      data: { status: suspended ? 'SUSPENDED' : 'APPROVED', reviewNote: note ?? null, reviewedAt: new Date() },
    });
    if (updated.count !== 1) throw new ConflictException('Invalid status transition');
    return this.adminGet(id);
  }

  // ───────────── Internals ─────────────

  /** SELECT … FOR UPDATE on the caller's shop row (parameterised tagged template). */
  private async lockOwnShop(tx: Prisma.TransactionClient, ownerId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Shop" WHERE "ownerId" = ${ownerId}::uuid FOR UPDATE`;
    if (!rows.length) return null;
    return tx.shop.findUniqueOrThrow({
      where: { id: rows[0].id },
      select: { id: true, status: true, name: true, crNumber: true, categoryId: true },
    });
  }
}
