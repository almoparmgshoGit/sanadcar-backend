import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../admin/audit.service.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { API_PREFIX } from '../common/constants.js';
import {
  MAX_ACTIVE_OFFERS_PER_SHOP,
  MAX_OFFER_DAYS,
  type AdminOfferDecision,
  type OfferDto,
  type OfferUpdateDto,
} from './marketplace.schemas.js';

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** "2026-12-15" → the instant that day ends in Riyadh (exclusive bound). */
function endOfSaudiDay(day: string) {
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + DAY_MS - RIYADH_OFFSET_MS);
}

/** Versioned public photo paths: the stored file name itself never leaves the server. */
const photoPath = (id: string, file: string | null) => (file ? `/${API_PREFIX}/media/offers/${id}?v=${file.slice(0, 8)}` : null);

const OFFER_SELECT = {
  id: true,
  title: true,
  photoFile: true,
  discountPercent: true,
  price: true,
  endsAt: true,
  active: true,
  promotion: true,
  placement: true,
  promotionNote: true,
  createdAt: true,
} satisfies Prisma.OfferSelect;
type OfferRow = Prisma.OfferGetPayload<{ select: typeof OFFER_SELECT }>;
/** Price before the discount, derived for display. */
const originalPrice = (price: number, percent: number) => Math.round(price / (1 - percent / 100));
const toOffer = ({ photoFile, ...o }: OfferRow) => ({
  ...o,
  originalPrice: originalPrice(o.price, o.discountPercent),
  photoUrl: photoPath(o.id, photoFile),
});

/** Customers never see the staff-side promotion fields. */
function toPublicOffer(row: OfferRow) {
  const { id, title, discountPercent, price, endsAt, originalPrice, photoUrl } = toOffer(row);
  return { id, title, discountPercent, price, endsAt, originalPrice, photoUrl };
}

/** Public visibility of a shop's catalogue: approved and not paused by its owner. */
const VISIBLE_SHOP = { status: 'APPROVED', pausedByOwner: false } as const;

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStorageService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** The caller's shop; publishing offers requires an approved shop. */
  private async ownShop(ownerId: string, requireApproved = true) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId }, select: { id: true, name: true, status: true } });
    if (!shop) throw new NotFoundException('You have not created a shop yet');
    if (requireApproved && shop.status !== 'APPROVED') throw new ForbiddenException('Only approved shops can do this');
    return shop;
  }

  // ───────────── Offers (owner) ─────────────

  async listOwnOffers(ownerId: string) {
    const shop = await this.ownShop(ownerId, false);
    const rows = await this.prisma.offer.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: 'desc' },
      select: OFFER_SELECT,
    });
    return rows.map(toOffer);
  }

  private checkEndDay(day: string) {
    const endsAt = endOfSaudiDay(day);
    const now = Date.now();
    if (endsAt.getTime() <= now) throw new BadRequestException('The offer must end in the future');
    if (endsAt.getTime() - now > (MAX_OFFER_DAYS + 1) * DAY_MS) {
      throw new BadRequestException(`An offer can run for at most ${MAX_OFFER_DAYS} days`);
    }
    return endsAt;
  }

  async createOffer(ownerId: string, dto: OfferDto) {
    const shop = await this.ownShop(ownerId);
    const live = await this.prisma.offer.count({ where: { shopId: shop.id, active: true, endsAt: { gt: new Date() } } });
    if (live >= MAX_ACTIVE_OFFERS_PER_SHOP) {
      throw new BadRequestException(`A shop can run at most ${MAX_ACTIVE_OFFERS_PER_SHOP} offers at a time`);
    }
    const row = await this.prisma.offer.create({
      data: {
        shopId: shop.id,
        title: dto.title,
        discountPercent: dto.discountPercent,
        price: dto.price,
        endsAt: this.checkEndDay(dto.endsOn),
        promotion: dto.requestPromotion ? 'REQUESTED' : 'NONE',
      },
      select: OFFER_SELECT,
    });
    return toOffer(row);
  }

  /**
   * Edits keep promotion honest: changing what customers see (title, price, discount) on a promoted
   * offer sends it back to the staff queue — no bait-and-switch after approval.
   */
  async updateOffer(ownerId: string, id: string, dto: OfferUpdateDto) {
    const current = await this.prisma.offer.findFirst({
      where: { id, shop: { ownerId } },
      select: { promotion: true, title: true, price: true, discountPercent: true },
    });
    if (!current) throw new NotFoundException('Offer not found');

    const data: Prisma.OfferUpdateInput = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.discountPercent !== undefined) data.discountPercent = dto.discountPercent;
    if (dto.endsOn !== undefined) data.endsAt = this.checkEndDay(dto.endsOn);
    if (dto.active !== undefined) data.active = dto.active;

    const contentChanged =
      (dto.title !== undefined && dto.title !== current.title) ||
      (dto.price !== undefined && dto.price !== current.price) ||
      (dto.discountPercent !== undefined && dto.discountPercent !== current.discountPercent);

    if (dto.requestPromotion === false) {
      Object.assign(data, { promotion: 'NONE', placement: null, promotedAt: null });
    } else if (dto.requestPromotion === true && current.promotion !== 'APPROVED') {
      Object.assign(data, { promotion: 'REQUESTED', promotionNote: null });
    }
    if (contentChanged && current.promotion === 'APPROVED' && dto.requestPromotion !== false) {
      Object.assign(data, { promotion: 'REQUESTED', placement: null, promotedAt: null });
    }

    const row = await this.prisma.offer.update({ where: { id }, data, select: OFFER_SELECT });
    return toOffer(row);
  }

  async deleteOffer(ownerId: string, id: string) {
    const row = await this.prisma.offer.findFirst({ where: { id, shop: { ownerId } }, select: { photoFile: true } });
    if (!row) throw new NotFoundException('Offer not found');
    await this.prisma.offer.delete({ where: { id } });
    if (row.photoFile) await this.files.delete(row.photoFile);
  }

  async setOfferPhoto(ownerId: string, id: string, file: Buffer) {
    const row = await this.prisma.offer.findFirst({ where: { id, shop: { ownerId } }, select: { photoFile: true, promotion: true } });
    if (!row) throw new NotFoundException('Offer not found');
    const stored = await this.files.saveImage(file);
    try {
      await this.prisma.offer.update({
        where: { id },
        // A new picture on a promoted offer goes back to review as well.
        data: {
          photoFile: stored.fileName,
          ...(row.promotion === 'APPROVED' && { promotion: 'REQUESTED', placement: null, promotedAt: null }),
        },
      });
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
    if (row.photoFile) await this.files.delete(row.photoFile);
    return toOffer(await this.prisma.offer.findUniqueOrThrow({ where: { id }, select: OFFER_SELECT }));
  }

  // ───────────── Public ─────────────

  async shopOffers(shopId: string) {
    const rows = await this.prisma.offer.findMany({
      where: { shopId, active: true, endsAt: { gt: new Date() }, shop: VISIBLE_SHOP },
      orderBy: { endsAt: 'asc' },
      select: OFFER_SELECT,
    });
    return rows.map(toPublicOffer);
  }

  /** Offers staff approved for a promoted spot, still running, from visible shops. */
  async featured(placement: 'HOME_BANNER' | 'HOME_OFFERS') {
    const rows = await this.prisma.offer.findMany({
      where: { promotion: 'APPROVED', placement, active: true, endsAt: { gt: new Date() }, shop: VISIBLE_SHOP },
      orderBy: { promotedAt: 'desc' },
      take: 20,
      select: { ...OFFER_SELECT, shop: { select: { id: true, name: true } } },
    });
    return rows.map(({ shop, ...o }) => ({ ...toPublicOffer(o), shop }));
  }

  /** Public photo of an offer of a visible shop. */
  async publicPhoto(id: string) {
    const row = await this.prisma.offer.findFirst({ where: { id, shop: VISIBLE_SHOP }, select: { photoFile: true } });
    if (!row?.photoFile) throw new NotFoundException();
    return this.files.pathFor(row.photoFile);
  }

  /** Owner's own photo (works before approval / while hidden). */
  async ownPhoto(ownerId: string, id: string) {
    const row = await this.prisma.offer.findFirst({ where: { id, shop: { ownerId } }, select: { photoFile: true } });
    if (!row?.photoFile) throw new NotFoundException();
    return this.files.pathFor(row.photoFile);
  }

  // ───────────── Staff ─────────────

  async adminList() {
    const rows = await this.prisma.offer.findMany({
      where: { OR: [{ promotion: { not: 'NONE' } }, { createdAt: { gt: new Date(Date.now() - 30 * DAY_MS) } }] },
      orderBy: [{ updatedAt: 'desc' }],
      take: 500,
      select: { ...OFFER_SELECT, updatedAt: true, promotedAt: true, shop: { select: { id: true, name: true } } },
    });
    const now = Date.now();
    return rows.map(({ shop, ...o }) => ({
      ...toOffer(o),
      updatedAt: o.updatedAt,
      promotedAt: o.promotedAt,
      expired: o.endsAt.getTime() <= now,
      shop,
    }));
  }

  async adminPhoto(id: string) {
    const row = await this.prisma.offer.findUnique({ where: { id }, select: { photoFile: true } });
    if (!row?.photoFile) throw new NotFoundException();
    return this.files.pathFor(row.photoFile);
  }

  /** Staff decide whether (and where) an offer is promoted. Audited; the shop owner is notified. */
  async decide(staff: AuthStaff, id: string, input: AdminOfferDecision, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      const offer = await tx.offer.findUnique({
        where: { id },
        select: { title: true, promotion: true, endsAt: true, active: true, shop: { select: { ownerId: true, name: true } } },
      });
      if (!offer) throw new NotFoundException('Offer not found');

      let data: Prisma.OfferUpdateInput;
      let title: string;
      let body: string;
      if (input.decision === 'approve') {
        if (!offer.active || offer.endsAt.getTime() <= Date.now()) throw new ConflictException('The offer is not running');
        data = { promotion: 'APPROVED', placement: input.placement, promotionNote: null, promotedAt: new Date() };
        title = 'تم اعتماد عرضك للترويج';
        body = `"${offer.title}" يظهر الآن ${input.placement === 'HOME_BANNER' ? 'في البنر الرئيسي' : 'في قسم العروض'} لعملاء سند كار`;
      } else if (input.decision === 'reject') {
        if (offer.promotion !== 'REQUESTED') throw new ConflictException('No pending promotion request');
        data = { promotion: 'REJECTED', placement: null, promotionNote: input.note, promotedAt: null };
        title = 'لم يُعتمد عرضك للترويج';
        body = `"${offer.title}": ${input.note}`;
      } else {
        if (offer.promotion !== 'APPROVED') throw new ConflictException('The offer is not promoted');
        data = { promotion: 'NONE', placement: null, promotionNote: input.note || null, promotedAt: null };
        title = 'تم إيقاف ترويج عرضك';
        body = input.note ? `"${offer.title}": ${input.note}` : `"${offer.title}" لم يعد ضمن العروض الترويجية`;
      }
      await tx.offer.update({ where: { id }, data });
      await this.notifications.notifyShop(offer.shop.ownerId, 'catalog.manage', { kind: 'OFFER', title, body }, tx);
      await this.audit.log(
        {
          staffId: staff.id,
          action: `offer.promotion.${input.decision}`,
          summary: `${offer.shop.name} · ${offer.title}${input.decision === 'approve' ? ` · ${input.placement}` : ''}`,
          targetType: 'offer',
          targetId: id,
          ip,
        },
        tx,
      );
    });
    return { ok: true };
  }
}
